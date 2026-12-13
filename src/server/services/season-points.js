/**
 * 赛季积分的物化（2026-10-29 第十三轮：物化到会员行）
 * ============================================================
 * 【要解决什么】
 * 赛季积分是 `events`（已结束赛事的录取名次）+ `associationTrainings` +
 * `trainingRegistrations`（有效签到）三份数据的运行时聚合。聚合本身没错，
 * 问题在**读的频率**：榜单、赛事面板、成绩页每打开一次就把三份集合读回来重算。
 * 一个开了三年的协会是「几百场赛事 + 几百场训练 + 几千条签到」，而页面要的
 * 往往只是「前 10 名」或者「我这个人的分」。
 *
 * 【物化到哪里】
 * 写进 `schoolMembers` 会员行本身（字段 `seasonPointsByAssociation` /
 * `pointsAnchorByAssociation`），不是另开一张积分表。理由是读端的形状：榜单与
 * 成绩页本来就要读会员行（名字、学院、在册状态），积分长在行上等于**零额外读**；
 * 另建一张每人一行的表反而多一次整表读（人数越多越贵），且多一个集合、一套
 * 归属校验。
 *
 * 【为什么字段按协会分键，而不是一个 `seasonPoints` 数字】
 * 会员行是**学校级**的（`sm:<school>:<user>`，一人一行），而赛季积分是
 * 「学校 × 协会」口径（`seasons` 的主键含 association）。一个学校启用多个协会时，
 * 单个数字会被后写入的协会覆盖，读取端还会因为「本协会代际已对齐」而认账——
 * 甲协会的榜单显示乙协会的分。所以两个字段都是 map：`{ pkb: 22, tt: 82 }`，
 * 写只改自己那一个 key，读只取 `ctx.association` 那一个 key。
 *
 * 【兼容老数据：格式版本】
 * 上一版把分写在单字段 `seasonPoints` 上。`pointsSchemaVersion` 就是给这件事
 * 留的开关：没有这个版本号的赛季一律按「未物化」处理（回退实时聚合），
 * 下一次写动作重算时自动升到当前版本。**不要**用 `pointsSettledVersion` 兼任，
 * 它已经存在且会被旧数据带上，分辨不出格式。
 *
 * 【正确性怎么保证：宁可慢，不可错】
 * 任何影响积分事实的写都会在同一事务里把 `seasons.version` +1（见写路径的
 * `bumpSeasonVersion`）。读取端先看 `pointsSettledVersion === version`：
 *   · 相等 → 直接用行上的物化值；
 *   · 不等（含首次上线、上次重算失败、并发写）→ **一律回退实时聚合**。
 * 另外两条同源的保险：
 *   · 重算时只要有一行写失败，就**不**对齐代际（否则读端会信任半新半旧的值）；
 *   · 代际对齐只在「读到的 version 仍是本次快照」时才写（并发写会把它推高）。
 * 因此物化最多让读变慢（回到改造前的样子），不会让读出错分。
 *
 * 【行级校验只在「行已经在手上」时做】（2026-12-13 B1）
 * 读整批会员行的路径（成员面板 / 成绩页）用 `settledPointsOf` 逐行核对：行版本
 * 比代际新、或锚点跨赛季，就整批回退。这些行本来就要读，校验不额外付读。
 * 云端**分页**读（积分榜、搜索、个人名次）不再为这件事扫一遍 `schoolMembers`：
 * 那笔聚合的过滤字段都不在索引里，没有脏行时 `limit(1)` 也短路不了，等于每次
 * 打开都把本校在册会员逐条取出来再丢 0 行；而它能防的只剩手改/导入（重算失败
 * 不会写代际，增量写的行与代际同事务）。分页读只比代际，行级巡检改为显式诊断：
 * `auditPointsDrift`，入口是 `getSchoolRanking({ diagnose: true })` 与
 * `node tools/backfill-season-points.js --school=<id> --verify`。
 *
 * 【为什么重算不放在读取里】
 * 读请求写库会把「一次慢读」变成「一次慢读 + N 次写」，并发下还会互相覆盖。
 * 批次重建由积分写入或积分榜推进，单次请求只处理一页，最后再发布代际。
 *
 * 【为什么只写变化的人】
 * 一次结算若把所有行都重写一遍，就是几百次写。行上**不存版本号**（版本只在
 * 赛季文档上比一次），逐行比本协会的 `points` 与 `anchor`：分数没变、赛季没换
 * 的人一个字段都不写。0 分且从未物化过的行也不写——否则首次上线要写全校。
 *
 * 【已知边界】
 * 会员行是在上一次重算之后才建出来的（离校又返校、审批刚通过），行上没有
 * 物化值，读到的是 0，直到下一次事实写入触发重算。换算口径：这类人要么
 * 本来就没分，要么分在别的学校（跨校积分事实留在原校区，见
 * school-membership-service）。下一次赛事结算或签到确认即自动对齐。
 * ============================================================
 */

const { schoolMemberKey, scopeKey, SCHOOL_MEMBER_STATUS } = require('../../shared/utils/school.js');
const { TRAINING_STATUS } = require('../../shared/utils/constants.js');
const { collectEventPointFacts } = require('./school-points-service.js');
const { buildTrainingPointFacts, factsInSeason } = require('./training-points.js');
const { runVersionedBatchJob } = require('./versioned-batch-job.js');

/**
 * 一个事务里最多写几行会员行。
 *
 * 【为什么按事务分批，而不是一行一个事务】一次结算要更新的人数可能上百
 * （176 人的双打签表就是 176 行）。一行一个事务在云开发上是「一行一次
 * 独立事务」：往返 100 多次，请求很容易撞到 3 秒超时。事务内每行是
 * 「读快照 + 读当前 + 写」3 个操作，预算 100（见 cloud-repo 的
 * TX_OPERATION_BUDGET），取 25 行 = 75 操作，另加一次赛季版本读取。
 *
 * 【为什么每行要读两次】第一次读（`getById`）拿本事务快照，用来在
 * `seasonPointsByAssociation` 这份 map 上只改**本协会**那一个 key；第二次是
 * `update` 自己在事务内重读-合并。少读那一次就得用手上的旧 map 整份覆盖，
 * 卡在两个协会同时结算的窗口上会把对方刚写的分数抹掉——正是本轮要修的 P0。
 */
const TX_ROWS = 25;

/**
 * 一次重算最多分页扫多少条签到。
 *
 * 【为什么不是 1 万】签到是唯一会随年份线性增长的集合，而云端 `list()` 有
 * 1 万条硬上限（`READ_CAP_EXCEEDED`）。一旦撞上，重算永远失败、代际永远对不齐，
 * 于是每一次签到确认都要再赔一次注定失败的全量读（2026-11-28 复核）。
 * 这里改成分页扫描：内存只留一页，上限抬到 3 万——按「50 人 × 每周 2 次 ×
 * 30 周」估算，够一所学校用十年。真要更大，用环境变量抬高并在离线回填里跑。
 */
const REFRESH_FACT_MAX = (() => {
  // 与 patch-utils 同一写法：小程序运行时没有 `process`，共享模块不能裸取。
  if (typeof process === 'undefined' || !process || !process.env) return 30000;
  const raw = Number(process.env.REFRESH_FACT_MAX);
  return Math.max(1000, Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 30000);
})();

/** 会员行上的物化字段。抽成常量，免得读写两头各写一份字符串。 */
// 按协会分键的积分：{ pkb: 22, tt: 82 }。**不能**退回单个数字，理由见文件头。
const POINTS_MAP_FIELD = 'seasonPointsByAssociation';
// 按协会分键的赛季锚点：与积分同一把尺子，跨赛季残留靠它识别。
const ANCHOR_MAP_FIELD = 'pointsAnchorByAssociation';
// 最后一次写入时间（与协会无关，只用于排查「这行是什么时候被写过」）。
const UPDATED_FIELD = 'pointsUpdatedAt';
// 每个协会独立记录最近更新版本，未变化的行允许保留较早版本。
const VERSION_FIELD = 'pointsVersionByAssociation';

/**
 * 物化格式版本。老数据（单字段 `seasonPoints`）没有它，读端一律按未物化处理。
 * 改字段结构时必须 +1，这是一次性的失效开关，不是计数器。
 */
const POINTS_SCHEMA = 3;
const CANCELLATION_BATCH = 24;

/** 赛季文档的写计数器（积分代际）。 */
function seasonVersionOf(season) {
  return Number(season && season.version) || 0;
}

/**
 * 物化值对应的代际。缺省 -1（从未结算）——**不能**缺省成 0：
 * 新赛季文档的 version 正好是 0，缺省 0 会让「从未物化」被误判成「已物化」，
 * 于是所有人读到 0 分。
 */
function settledVersionOf(season) {
  if (!season || season.pointsSettledVersion === undefined || season.pointsSettledVersion === null) return -1;
  return Number(season.pointsSettledVersion);
}

/** 赛季分界点（写进会员行，用于识别跨赛季的残留值）。 */
function anchorOf(season) {
  return season && season.resetTime ? String(season.resetTime) : '';
}

/**
 * 物化值是否跟得上事实。
 *
 * 两个条件缺一不可：格式版本对得上（老数据回退）、代际对得上（事实没变过）。
 */
function isSettled(season) {
  if (!season || Number(season.pointsSchemaVersion) !== POINTS_SCHEMA) return false;
  return settledVersionOf(season) === seasonVersionOf(season);
}

/** 会员行上本协会的积分（缺字段按 0；脏值不往下传）。 */
function pointsOfRow(row, association) {
  const map = row && row[POINTS_MAP_FIELD];
  if (!map || typeof map !== 'object') return 0;
  const value = Number(map[String(association)]);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** 会员行上本协会的物化锚点（从未物化过是空串）。 */
function anchorOfRow(row, association) {
  const map = row && row[ANCHOR_MAP_FIELD];
  if (!map || typeof map !== 'object') return '';
  const value = map[String(association)];
  return typeof value === 'string' ? value : '';
}

/**
 * 读本协会赛季文档（不写库，缺省按「从未重置」处理）。
 * @param {Object} ctx
 * @returns {Promise<Object>}
 */
async function readSeason(ctx) {
  const id = scopeKey({ schoolId: ctx.schoolId, association: ctx.association });
  const doc = await ctx.repo.seasons.getById(id);
  return doc && doc.schoolId === ctx.schoolId ? doc : { _id: id, schoolId: ctx.schoolId,
    association: ctx.association, resetTime: null, version: 0, pointsSettledVersion: -1 };
}

/** 无赛季文档时先探测两类积分来源，已有事实则登记可续做的重建。 */
async function initializePointsSeason(ctx, season) {
  const id = scopeKey(ctx);
  const empty = await hasNoPointSources(ctx);
  return ctx.repo.transaction(async tx => {
    // 所有正常积分事实写操作都会同时写赛季文档。它一旦出现，采用事务内读到的版本。
    const current = await tx.seasons.getById(id);
    if (current) return current;
    const next = empty ? emptyPointsSeason(ctx) : {
      ...season, pointsSettledVersion: -1, pointsRebuild: { afterId: '' },
    };
    await tx.seasons.set(id, next);
    return next;
  });
}

async function hasNoPointSources(ctx) {
  const scope = ctx.repo.forScope(ctx);
  const [hasEvents, hasTraining] = await Promise.all([
    scope.events.hasFinished(), scope.trainingRegistrations.hasConfirmed(),
  ]);
  return !hasEvents && !hasTraining;
}

async function proveEmptyPointsBeforeWrite(ctx) {
  try {
    const doc = await ctx.repo.seasons.getById(scopeKey(ctx));
    return !doc && await hasNoPointSources(ctx);
  } catch (err) {
    console.error('[season-points] 无法证明首次赛季为空', err && err.message);
    return false;
  }
}

function emptyPointsSeason(ctx) {
  return {
    _id: scopeKey(ctx), schoolId: ctx.schoolId, association: ctx.association,
    anchorTime: null, resetTime: null, seasonNumber: 1, version: 0,
    pointsSchemaVersion: POINTS_SCHEMA, pointsSettledVersion: 0, pointsKnownEmpty: true,
  };
}

async function queueTrainingCancellation(tx, ctx, trainingId) {
  const id = scopeKey(ctx);
  const doc = await tx.seasons.getById(id);
  const season = doc || {
    _id: id, schoolId: ctx.schoolId, association: ctx.association,
    anchorTime: null, resetTime: null, seasonNumber: 1, version: 0, pointsSettledVersion: -1,
  };
  const version = seasonVersionOf(season) + 1;
  const updatedAt = new Date(ctx.now).toISOString();
  if (isSettled(season) && season.pointsKnownEmpty) return { queued: false, previous: '' };
  if (isSettled(season) || season.pointsCancellation) {
    const previous = season.pointsCancellation || '';
    await tx.seasons.set(id, { ...season, version, pointsCancellation: trainingId, updatedAt });
    return { queued: true, previous };
  }
  await tx.seasons.set(id, {
    ...season, version, pointsKnownEmpty: false, pointsRebuild: { afterId: '' }, updatedAt,
  });
  return { queued: false, previous: '' };
}

/** 只修一页已被取消的训练签到。进度与积分在同一事务内写入。 */
async function resumeTrainingCancellation(ctx, season) {
  const scope = ctx.repo.forScope(ctx);
  const trainingId = season.pointsCancellation;
  const training = await scope.associationTrainings.getById(trainingId);
  if (!training || !training.pointsCancellation) return season;
  const { afterId, previous } = training.pointsCancellation;
  const page = await scope.trainingRegistrations.confirmedPage(trainingId, afterId, CANCELLATION_BATCH + 1);
  const rows = page.slice(0, CANCELLATION_BATCH);
  const facts = factsInSeason(buildTrainingPointFacts({
    trainings: [{ ...training, status: TRAINING_STATUS.FINISHED }], registrations: rows,
  }), season.resetTime);
  const id = scopeKey(ctx);
  const version = seasonVersionOf(season);
  const association = String(ctx.association);
  return ctx.repo.transaction(async tx => {
    const latest = await tx.seasons.getById(id);
    if (!latest || latest.pointsCancellation !== trainingId || seasonVersionOf(latest) !== version) return latest || season;
    const scoped = tx.forScope(ctx);
    const current = await scoped.associationTrainings.getById(trainingId);
    if (!current?.pointsCancellation || current.pointsCancellation.afterId !== afterId) return latest;
    const nowIso = new Date(ctx.now).toISOString();
    const writes = [];
    for (const fact of facts) {
      const key = schoolMemberKey(fact.userId, ctx.schoolId);
      const row = await scoped.schoolMembers.getById(key);
      if (row && pointsOfRow(row, association) > 0 && anchorOfRow(row, association) === anchorOf(latest)) {
        writes.push({ key, row, points: pointsOfRow(row, association) - fact.amount });
      }
    }
    for (const { key, row, points } of writes) {
      await tx.schoolMembers.set(key, pointsPatch(row, association, points, anchorOf(latest), version, nowIso));
    }
    const hasMore = page.length > CANCELLATION_BATCH;
    const pending = hasMore ? trainingId : previous;
    await tx.associationTrainings.set(trainingId, {
      ...current, pointsCancellation: hasMore ? { previous, afterId: rows[rows.length - 1]._id } : null,
    });
    if (hasMore) return latest;
    const next = { ...latest, pointsCancellation: pending, updatedAt: nowIso };
    if (!pending) next.pointsSettledVersion = version;
    await tx.seasons.set(id, next);
    return next;
  });
}

function pointsPatch(row, association, points, anchor, version, nowIso) {
  return {
    ...row,
    [POINTS_MAP_FIELD]: { ...((row && row[POINTS_MAP_FIELD]) || {}), [association]: Math.max(0, points) },
    [ANCHOR_MAP_FIELD]: { ...((row && row[ANCHOR_MAP_FIELD]) || {}), [association]: anchor },
    [VERSION_FIELD]: { ...((row && row[VERSION_FIELD]) || {}), [association]: version },
    [UPDATED_FIELD]: nowIso,
  };
}

/** 脏赛季分批按会员重建，完成最后一页后才允许榜单采用物化值。 */
async function resumePointsRebuild(ctx, season) {
  const { afterId } = season.pointsRebuild;
  const scope = ctx.repo.forScope(ctx);
  const page = await scope.schoolMembers.pointsRebuildPage(afterId, CANCELLATION_BATCH + 1);
  const rows = page.slice(0, CANCELLATION_BATCH);
  const facts = await scope.schoolMembers.readPointsByUsers(season, rows.map(row => row.userId).filter(Boolean));
  const totals = new Map(facts.map(row => [row.userId, row.points]));
  const id = scopeKey(ctx);
  const version = seasonVersionOf(season);
  const association = String(ctx.association);
  return ctx.repo.transaction(async tx => {
    const latest = await tx.seasons.getById(id);
    if (!latest || latest.pointsRebuild?.afterId !== afterId || seasonVersionOf(latest) !== version) return latest || season;
    const scoped = tx.forScope(ctx);
    const writes = [];
    const anchor = anchorOf(latest);
    for (const planned of rows) {
      const row = await scoped.schoolMembers.getById(planned._id);
      if (!row || !row.userId) continue;
      const points = totals.get(row.userId) || 0;
      if (points > 0 || pointsOfRow(row, association) > 0 || anchorOfRow(row, association)) {
        if (points !== pointsOfRow(row, association) || anchor !== anchorOfRow(row, association)) {
          writes.push({ row, points });
        }
      }
    }
    const nowIso = new Date(ctx.now).toISOString();
    for (const { row, points } of writes) {
      await tx.schoolMembers.set(row._id, pointsPatch(row, association, points, anchor, version, nowIso));
    }
    const hasMore = page.length > CANCELLATION_BATCH;
    const next = {
      ...latest, pointsRebuild: hasMore ? { afterId: rows[rows.length - 1]._id } : null, updatedAt: nowIso,
    };
    if (!hasMore) {
      next.pointsSettledVersion = version;
      next.pointsSchemaVersion = POINTS_SCHEMA;
    }
    await tx.seasons.set(id, next);
    return next;
  });
}

async function resumePointsMaintenance(ctx, season) {
  try {
    const current = season || await readSeason(ctx);
    if (current.pointsCancellation) return await resumeTrainingCancellation(ctx, current);
    if (current.pointsRebuild) return await resumePointsRebuild(ctx, current);
    return current;
  } catch (err) {
    console.error('[season-points] 积分续做失败，保留进度并继续读取积分事实', err && err.message);
  }
  return season;
}

/**
 * 从**已经读出来的**会员行里取积分表（零额外读）。
 *
 * 这是读路径的主入口：榜单视图、成绩页都已经拿到会员行了，直接把这批行喂进来。
 * 未结算（或没有行）返回 null，调用方据此回退实时聚合。
 *
 * `association` 必须显式传：会员行是学校级的，行上按协会分键存放，
 * 漏传就会取到别的协会的分（本轮 P0）。
 *
 * @param {Object} season 赛季文档
 * @param {Array<Object>} rows 会员行（`schoolMembers` 文档）
 * @param {string} association 当前协会
 * @returns {Map<string, number>|null}
 */
function settledPointsOf(season, rows, association) {
  if (!isSettled(season) || !Array.isArray(rows)) return null;
  const generation = settledVersionOf(season);
  const map = new Map();
  for (const row of rows) {
    if (!row || typeof row.userId !== 'string' || !row.userId) continue;
    // 每批重算在事务内核对事实版本，旧任务不能覆盖新版本。
    // 未变化的行可保留较早版本，读到较新版本则回退到事实聚合。
    const marked = row[VERSION_FIELD] && row[VERSION_FIELD][String(association)];
    if (marked !== undefined && Number(marked) > generation) return null;
    if (pointsOfRow(row, association) > 0 && anchorOfRow(row, association) !== anchorOf(season)) return null;
    map.set(row.userId, pointsOfRow(row, association));
  }
  return map;
}

/**
 * 行级一致性巡检（**只给诊断用，不在读路径上**）。
 *
 * 【为什么从读路径搬到这里】（2026-12-13 B1）
 * 云端分页读（积分榜、搜索、个人名次）原来在取页之前跑一次会员行聚合，找
 * 「行版本比代际新」或「有分但锚点不是本赛季」的脏行。那笔聚合的过滤字段都不在
 * 索引里，没有脏行时 `limit(1)` 短路不了 —— 每次打开都要把本校全部在册会员
 * 逐条取出来、再返回 0 行（云端按取回的文档计费）。
 *
 * 而它能防的只剩「手改库 / 外部导入」：重算失败不会写 `pointsSettledVersion`
 * （`isSettled` 已经是 false），增量写的行与代际在同一事务，读整批会员行的路径
 * （成员面板 / 成绩页）仍由 `settledPointsOf` 逐行校验（行已在内存，零额外读）。
 * 所以热路径只比代际，行级巡检改成显式诊断。
 *
 * 口径与 `settledPointsOf` / 原云端探针有两点刻意差异：
 *   · 只统计 ACTIVE 行；`settledPointsOf` 不筛 status，遇到脏行整批回退（更保守）；
 *   · 缺锚点（空串）的有分行在这里也计脏；`settledPointsOf` 遇到这种行直接
 *     整批回退，不再逐行判定。原云端探针用 `_.neq(anchor)`，同样命中空锚点。
 *   · 行上本协会版本 > 已发布代际 → 脏（有更新的代际没发布，或手改）；
 *   · 行上有分但锚点不等于本赛季锚点（含空串）→ 脏（跨赛季残留）。
 * 脏类型（版本不是数字、锚点不是字符串）不再纳入口径：写路径不产出，且这种行
 * 连「本协会的分」都无法确定。
 *
 * @param {Object} ctx { repo, schoolId, association }
 * @param {Object} season 赛季文档
 * @param {Array<Object>} [preloadedRows] 已读好的全校会员行（CLI 多协会巡检时复用）
 * @returns {Promise<number|null>} 脏行数；未结算（谈不上漂移）返回 null
 */
async function auditPointsDrift(ctx, season, preloadedRows) {
  if (!isSettled(season)) return null;
  const association = String(ctx.association);
  const generation = settledVersionOf(season);
  const anchor = anchorOf(season);
  const rows = Array.isArray(preloadedRows)
    ? preloadedRows
    : await ctx.repo.schoolMembers.listBySchool(ctx.schoolId);
  let drift = 0;
  for (const row of rows) {
    if (!row || row.status !== SCHOOL_MEMBER_STATUS.ACTIVE) continue;
    const marked = row[VERSION_FIELD] && row[VERSION_FIELD][association];
    if (marked !== undefined && Number(marked) > generation) {
      drift += 1;
      continue;
    }
    const rowAnchor = anchorOfRow(row, association);
    if (pointsOfRow(row, association) > 0 && rowAnchor !== anchor) drift += 1;
  }
  return drift;
}

/**
 * 重算本协会的赛季积分并写回会员行。
 *
 * 只会写「分数变了 / 换了赛季」的行（判据见文件头「为什么只写变化的人」）。
 * 最后把 `pointsSettledVersion` 对齐到本次读到的事实代际；若期间有别的写把
 * `version` 推高了，就不写这个标记（让下一次读继续回退实时），避免用旧快照
 * 冒充已结算。
 *
 * @param {Object} ctx
 * @param {{season?:Object}} [options] 调用方已读过赛季时可传入，省一次点读
 * @returns {Promise<{ok:boolean, version:number, written:number, cleared:number, failed:number, stale:boolean, total:number}>}
 */
async function refreshAssociationPoints(ctx, options = {}) {
  const scope = ctx.repo.forScope(ctx);
  const association = String(ctx.association);
  let season = options.season || await readSeason(ctx);
  if (season.pointsCancellation && !options.dryRun) {
    season = await ctx.repo.transaction(async tx => {
      const id = scopeKey(ctx);
      const latest = await tx.seasons.getById(id);
      if (!latest?.pointsCancellation) return latest || season;
      const next = {
        ...latest, version: seasonVersionOf(latest) + 1, pointsCancellation: '', pointsRebuild: { afterId: '' },
      };
      await tx.seasons.set(id, next);
      return next;
    });
  }
  const version = seasonVersionOf(season);
  const anchor = anchorOf(season);

  // 两份小事实整表读；签到与会员行另行分页扫描（避免累计会员/签到超 1 万撞 READ_CAP_EXCEEDED）。
  // 这笔读原来发生在**每一次**打开榜单/成绩页，现在挪到写路径（结算、签到确认）。
  const [events, trainings] = await Promise.all([
    scope.events.list(),
    scope.associationTrainings.list(),
  ]);
  const pointsByUser = new Map();
  const addPoints = (userId, amount) => {
    if (typeof userId !== 'string' || !userId) return;
    const value = Number(amount) || 0;
    if (!value) return;
    pointsByUser.set(userId, (pointsByUser.get(userId) || 0) + value);
  };
  for (const fact of collectEventPointFacts({ events, resetTime: season.resetTime })) {
    addPoints(fact.userId, fact.amount);
  }
  // 签到是唯一会随年份线性增长的集合：分页扫描、逐页累加。内存只留一页，
  // 不再要求「一次把整张表读进内存」，也就不会撞上 list() 的 1 万条硬上限。
  const seen = new Set();
  await scope.trainingRegistrations.scan((page) => {
    const facts = factsInSeason(
      buildTrainingPointFacts({ trainings, registrations: page, seen }),
      season.resetTime,
    );
    for (const fact of facts) addPoints(fact.userId, fact.amount);
  }, { pageSize: 100, maxRows: REFRESH_FACT_MAX });

  const nowIso = new Date(ctx.now || Date.now()).toISOString();
  const writes = [];
  await scope.schoolMembers.scan((page) => {
    for (const row of page) {
      const userId = row && row.userId;
      if (typeof userId !== 'string' || !userId) continue;
      const current = pointsOfRow(row, association);
      const rowAnchor = anchorOfRow(row, association);
      const computed = Number(pointsByUser.get(userId)) || 0;
      const wanted = computed > 0 ? computed : 0;
      if (wanted === 0) {
        // 归零：只有「本协会本来有分」或「带着别的赛季锚点」的行才需要写。
        // 从未物化过的 0 分行一个都不写——否则首次上线要把全校会员写一遍。
        // 注意只看**本协会**这两个 key：别的协会的分与本协会无关，不能顺手清零。
        if (!(current > 0 || (rowAnchor && rowAnchor !== anchor))) continue;
      } else if (current === wanted && rowAnchor === anchor) {
        continue;
      }
      writes.push({ userId, points: wanted });
    }
  }, { pageSize: 100, maxRows: REFRESH_FACT_MAX });

  // 回填/演练：只算不写，给部署脚本一个「先看清影响面」的入口。
  // 这里仍会读全部事实（与正式重算同一份输入），但不会产生任何写与代际变更。
  if (options.dryRun) {
    return {
      ok: true, version, written: 0, cleared: writes.filter(item => item.points === 0).length,
      failed: 0, skipped: 0, stale: false, total: pointsByUser.size, planned: writes.length,
    };
  }

  /**
   * 只改本协会的两个 key，其余协会原样保留。
   *
   * 【为什么必须在事务内按「当前行」算 map】update 的合并粒度是整字段：
   * 若用手上（可能几百毫秒前读到的）旧 map 整份写回，卡在另一个协会刚结算完
   * 的窗口上就会把对方那一格抹掉——这正是本轮要修的跨协会覆盖。
   */
  const patchFor = (row, points) => ({
    [POINTS_MAP_FIELD]: { ...((row && row[POINTS_MAP_FIELD]) || {}), [association]: points },
    [ANCHOR_MAP_FIELD]: { ...((row && row[ANCHOR_MAP_FIELD]) || {}), [association]: anchor },
    [VERSION_FIELD]: { ...((row && row[VERSION_FIELD]) || {}), [association]: version },
    [UPDATED_FIELD]: nowIso,
  });

  let written = 0;
  let failed = 0;
  let skipped = 0;
  await runVersionedBatchJob({
    items: writes,
    opsPerItem: 2,
    fixedOps: 2,
    maxItemsPerBatch: TX_ROWS,
    maxOpsPerBatch: 60,
    runBatch: async ({ slice: batch }) => {
      try {
        const done = await ctx.repo.transaction(async (tx) => {
          const scoped = tx.forScope(ctx);
          const currentSeason = await tx.seasons.getById(scopeKey(ctx));
          if (seasonVersionOf(currentSeason) !== version) throw new Error('积分事实已变化，请重算');
          const rows = [];
          for (const item of batch) {
            const key = schoolMemberKey(item.userId, ctx.schoolId);
            const current = await scoped.schoolMembers.getById(key);
            // 行被并发删掉（转出）：没有可写的对象，也不算失败——他本来就不在榜上
            if (current) rows.push({ key, item, current });
          }
          let count = 0;
          for (const { key, item, current } of rows) {
            await scoped.schoolMembers.update(key, patchFor(current, item.points));
            count += 1;
          }
          return count;
        });
        written += done;
        skipped += batch.length - done;
      } catch (err) {
        failed += batch.length;
        console.error('[season-points] 会员行积分批量写入失败', batch.length, err && err.message);
      }
      // 某批失败仍继续尝试其余批（并置 failed > 0 使代际不对齐、读端安全回退实时聚合）
      return { ok: true };
    },
  });

  // 收尾在同一事务里重读并发布代际，避免读写之间发生新的事实变更。
  //
  // 【为什么有失败就不写标记】只要有一行没写进去，行上就是「半新半旧」。
  // 此时对齐代际等于告诉读端「这份是准的」，读到的是旧分且不报错——
  // 2026-11-07 审查的 P1 就是这条路径。宁可让它退回实时聚合（慢，但对）。
  let stale = false;
  const id = scopeKey({ schoolId: ctx.schoolId, association: ctx.association });
  if (failed > 0) stale = true;
  else await ctx.repo.transaction(async tx => {
    const latest = await tx.seasons.getById(id);
    if (seasonVersionOf(latest) !== version) {
      stale = true;
      return;
    }
    await tx.seasons.set(id, {
      ...(latest || { _id: id, schoolId: ctx.schoolId, association: ctx.association,
        resetTime: null, anchorTime: null, seasonNumber: 1, version: 0 }),
      pointsSettledVersion: version, pointsSchemaVersion: POINTS_SCHEMA, updatedAt: nowIso,
      pointsRebuild: null,
    });
  });
  return { ok: true, version, written, cleared: writes.filter(item => item.points === 0).length,
    failed, skipped, stale, total: pointsByUser.size };
}

/**
 * 单条训练积分事实的增量维护（2026-10-29 第十三轮 P1）。
 * ============================================================
 * 【为什么需要它】确认签到是**高频道**动作：一场 50 人的训练要确认 50 次。
 * 每次确认都整份重算，等于 50 次「读全部赛事 + 训练 + 全部签到 + 全部会员行」，
 * 比改造前还贵——把读放大从读请求挪到了写请求，总量没变甚至更多。
 *
 * 但训练签到的积分口径是最简单的一种：一条事实固定 ±1，且归属赛季只看
 * `pointEffectiveAt`（确认时从 training.startAt 复制）。所以只要物化值是
 * 干净的（`pointsSettledVersion === version`），就能**精确地**在第 1 格上
 * 加减，不需要重算——数学上等价于重算后那个人那一格。
 *
 * 【什么时候必须退回整次重算】
 *   · 赛季还没物化（首次上线 / 重置后 / 上次重算失败）——行上的值不可信；
 *   · 行上锚点与当前赛季不一致（跨赛季残留、或会员行刚建）；
 *   · 会员行不存在（已转出）。
 * 三种情况都在事务内推进事实版本并返回 `needsRefresh`，调用方随后重算。
 *
 * 增量成功时，本函数在**同一个事务**里把
 * `version` 与 `pointsSettledVersion` 一起 +1：事实、行上的值、代际三者
 * 原子地同时前进，读取端不会看到「分变了但还说是已结算」的中间态。
 *
 * @param {Object} tx 事务仓储
 * @param {Object} ctx
 * @param {{userId:string, delta:number, effectiveAt:(string|null)}} params
 * @returns {Promise<{applied:boolean, needsRefresh:boolean}>}
 */
async function applyTrainingFactDelta(tx, ctx, { userId, delta, effectiveAt, emptyBeforeWrite } = {}) {
  const amount = Number(delta) || 0;
  if (typeof userId !== 'string' || !userId || amount === 0) {
    return { applied: false, needsRefresh: false };
  }
  const id = scopeKey({ schoolId: ctx.schoolId, association: ctx.association });
  const doc = await tx.seasons.getById(id);
  const season = doc && doc.schoolId === ctx.schoolId ? doc : (!doc && emptyBeforeWrite ? emptyPointsSeason(ctx) : null);
  if (!season || !isSettled(season)) {
    await bumpSeasonVersion(tx, ctx, new Date(ctx.now || Date.now()));
    return { applied: false, needsRefresh: true };
  }

  // 不在本赛季的事实不改变本赛季的分（与 factsInSeason 同一把尺子）
  const resetMs = season.resetTime ? new Date(season.resetTime).getTime() : NaN;
  if (Number.isFinite(resetMs)) {
    const atMs = new Date(effectiveAt).getTime();
    if (!Number.isFinite(atMs) || atMs < resetMs) return { applied: false, needsRefresh: false };
  }

  const anchor = anchorOf(season);
  const association = String(ctx.association);
  const key = schoolMemberKey(userId, ctx.schoolId);
  const row = await tx.schoolMembers.getById(key);
  const points = pointsOfRow(row, association);
  const rowAnchor = anchorOfRow(row, association);
  const marked = row && row[VERSION_FIELD] && row[VERSION_FIELD][association];
  const isUnmaterializedZero = points === 0 && rowAnchor === '';
  if (!row || (rowAnchor !== anchor && !isUnmaterializedZero)
      || marked !== undefined && Number(marked) > seasonVersionOf(season)) {
    await bumpSeasonVersion(tx, ctx, new Date(ctx.now || Date.now()));
    return { applied: false, needsRefresh: true };
  }

  const nowIso = new Date(ctx.now || Date.now()).toISOString();
  const next = Math.max(0, points + amount);
  await tx.schoolMembers.set(key, {
    ...row,
    // 只改本协会那两格，别的协会原样带回（会员行是学校级的，见文件头）
    [POINTS_MAP_FIELD]: { ...((row[POINTS_MAP_FIELD]) || {}), [association]: next },
    [ANCHOR_MAP_FIELD]: { ...((row[ANCHOR_MAP_FIELD]) || {}), [association]: anchor },
    [VERSION_FIELD]: { ...(row[VERSION_FIELD] || {}), [association]: seasonVersionOf(season) + 1 },
    [UPDATED_FIELD]: nowIso,
  });
  const version = seasonVersionOf(season) + 1;
  await tx.seasons.set(id, {
    ...season, version, pointsSettledVersion: version,
    pointsSchemaVersion: POINTS_SCHEMA, pointsKnownEmpty: false, updatedAt: nowIso,
  });
  return { applied: true, needsRefresh: false };
}

/**
 * 单场赛事结算的积分增量维护（G4）：
 * 当赛季已物化且本场获奖人数 ≤ TX_ROWS（25）时，先读后写直接更新获奖者积分并
 * 原子推进代际，避免 finishSchoolEvent 每次整表重读 events/trainings/registrations/schoolMembers。
 */
async function applyEventFactDelta(tx, ctx, eventDoc, emptyBeforeWrite = false) {
  const id = scopeKey({ schoolId: ctx.schoolId, association: ctx.association });
  const doc = await tx.seasons.getById(id);
  const season = doc && doc.schoolId === ctx.schoolId ? doc : (!doc && emptyBeforeWrite ? emptyPointsSeason(ctx) : null);
  const now = new Date(ctx.now || Date.now());
  if (!season || !isSettled(season)) {
    await bumpSeasonVersion(tx, ctx, now);
    return { applied: false, needsRefresh: true, updated: 0 };
  }

  const facts = collectEventPointFacts({ events: [eventDoc], resetTime: season.resetTime });
  const deltas = new Map();
  for (const fact of facts) {
    if (!fact || !fact.userId || !(fact.amount > 0)) continue;
    deltas.set(fact.userId, (deltas.get(fact.userId) || 0) + Number(fact.amount));
  }

  const nowIso = now.toISOString();
  const nextVersion = seasonVersionOf(season) + 1;
  if (deltas.size === 0) {
    await tx.seasons.set(id, {
      ...season,
      version: nextVersion,
      pointsSettledVersion: nextVersion,
      pointsSchemaVersion: POINTS_SCHEMA,
      updatedAt: nowIso,
    });
    return { applied: true, needsRefresh: false, updated: 0 };
  }

  if (deltas.size > TX_ROWS) {
    await bumpSeasonVersion(tx, ctx, now);
    return { applied: false, needsRefresh: true, updated: 0 };
  }

  const anchor = anchorOf(season);
  const association = String(ctx.association);
  const currVersion = seasonVersionOf(season);
  const pendingWrites = [];

  // 先读后写，严格遵守事务内同集合先读再写约定
  for (const [userId, amount] of deltas.entries()) {
    const key = schoolMemberKey(userId, ctx.schoolId);
    const row = await tx.schoolMembers.getById(key);
    const points = pointsOfRow(row, association);
    const rowAnchor = anchorOfRow(row, association);
    const marked = row && row[VERSION_FIELD] && row[VERSION_FIELD][association];
    const isUnmaterializedZero = points === 0 && rowAnchor === '';
    if (!row || (rowAnchor !== anchor && !isUnmaterializedZero)
      || (marked !== undefined && Number(marked) > currVersion)) {
      await bumpSeasonVersion(tx, ctx, now);
      return { applied: false, needsRefresh: true, updated: 0 };
    }
    pendingWrites.push({
      key,
      nextDoc: {
        ...row,
        [POINTS_MAP_FIELD]: { ...(row[POINTS_MAP_FIELD] || {}), [association]: Math.max(0, points + amount) },
        [ANCHOR_MAP_FIELD]: { ...(row[ANCHOR_MAP_FIELD] || {}), [association]: anchor },
        [VERSION_FIELD]: { ...(row[VERSION_FIELD] || {}), [association]: nextVersion },
        [UPDATED_FIELD]: nowIso,
      },
    });
  }

  for (const item of pendingWrites) {
    await tx.schoolMembers.set(item.key, item.nextDoc);
  }
  await tx.seasons.set(id, {
    ...season,
    version: nextVersion,
    pointsSettledVersion: nextVersion,
    pointsSchemaVersion: POINTS_SCHEMA, pointsKnownEmpty: false,
    updatedAt: nowIso,
  });
  return { applied: true, needsRefresh: false, updated: pendingWrites.length };
}

/**
 * 在事务内把赛季的积分代际 +1。
 *
 * 【为什么放在事务里】「事实变了」与「代际变了」必须原子：先写事实再单独推代际，
 * 中间失败就是「分变了但读取端还以为是物化的」。反过来先推代际再写事实失败，
 * 只是让读取端多跑一次实时聚合（慢，但不脏）。
 *
 * 【谁必须调用】任何改变积分事实的写：赛事结算（名次落库）、签到确认 / 撤销、
 * 取消训练、赛季重置。漏一处的后果是「读到旧分且不报错」——这是本机制唯一
 * 的错误面，改动积分口径时先搜这个函数名。
 *
 * @param {Object} tx 事务仓储
 * @param {Object} ctx
 * @param {Date} [now]
 * @returns {Promise<number>} 递增后的代际
 */
async function bumpSeasonVersion(tx, ctx, now = new Date()) {
  const id = scopeKey({ schoolId: ctx.schoolId, association: ctx.association });
  const doc = await tx.seasons.getById(id);
  const base = doc && doc.schoolId === ctx.schoolId ? doc : {
    _id: id, schoolId: ctx.schoolId, association: ctx.association,
    anchorTime: null, resetTime: null, seasonNumber: 1, version: 0, pointsSettledVersion: -1,
  };
  const next = (Number(base.version) || 0) + 1;
  await tx.seasons.set(id, {
    ...base, version: next, pointsKnownEmpty: false, pointsCancellation: '',
    pointsRebuild: { afterId: '' },
    updatedAt: now.toISOString(),
  });
  return next;
}

/**
 * 写动作收尾：推进一页物化积分。
 *
 * 失败**不影响**主流程（事实已经写进库了），只记日志——读取端会因为代际不等而
 * 回退实时聚合，分数仍然正确。下一次写动作或积分榜继续处理。
 *
 * @param {Object} ctx
 * @returns {Promise<Object|null>}
 */
async function refreshAfterWrite(ctx) {
  return resumePointsMaintenance(ctx);
}

module.exports = {
  TX_ROWS,
  POINTS_SCHEMA,
  POINTS_MAP_FIELD,
  ANCHOR_MAP_FIELD,
  UPDATED_FIELD,
  VERSION_FIELD,
  seasonVersionOf,
  settledVersionOf,
  anchorOf,
  isSettled,
  pointsOfRow,
  anchorOfRow,
  readSeason,
  initializePointsSeason,
  proveEmptyPointsBeforeWrite,
  queueTrainingCancellation,
  resumePointsMaintenance,
  settledPointsOf,
  auditPointsDrift,
  refreshAssociationPoints,
  applyTrainingFactDelta,
  applyEventFactDelta,
  bumpSeasonVersion,
  refreshAfterWrite,
};
