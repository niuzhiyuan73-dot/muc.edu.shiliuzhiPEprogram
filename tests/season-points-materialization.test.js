/**
 * 赛季积分物化到会员行（2026-10-29 第十三轮）
 * ============================================================
 * 积分原来每次读都要把 `events` + `associationTrainings` +
 * `trainingRegistrations` 读回来重算。物化之后：
 *
 *   · 写路径（赛事结算 / 签到确认 / 撤销 / 取消训练）在事务里推
 *     `seasons.version`，事务外重算并把分写到 `schoolMembers` 行上；
 *   · 读路径（榜单、成绩行、个人事实）先看 `pointsSettledVersion === version`，
 *     相等就用行上的值（**零额外读**），不等就回退实时聚合。
 *
 * 这条测试盯四件事：
 *   1. 结算后会员行上真有分，且榜单读不再碰三份事实；
 *   2. 代际落后时回退实时聚合，分数仍然正确（宁可慢，不可错）；
 *   3. 重算只写变化的人（不变化就一次写都不发）；
 *   4. 重算用 update 合并，不覆盖学籍字段；跨赛季能把旧分清掉。
 * ============================================================
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { buildSchoolContext } = require('../src/server/services/school-context');
const trainingHandlers = require('../src/server/services/association-training-service');
const rankHandlers = require('../src/server/services/school-rank-service');
const eventHandlers = require('../src/server/services/school-event-service');
const seasonPoints = require('../src/server/services/season-points');
const { schoolMemberKey, scopeKey, memberRatingKey, trainingRegistrationKey } = require('../src/shared/utils/school');
const { EVENT_STATUS, MATCH_TYPE } = require('../src/shared/utils/constants');

const HANDLERS = { ...trainingHandlers, ...rankHandlers, ...eventHandlers };
const NOW = new Date('2026-10-13T10:00:00Z');
const HOUR = 3600000;
const SCOPE = { schoolId: 'muc', association: 'pkb' };
const at = (ms) => new Date(NOW.getTime() + ms).toISOString();

function fixture() {
  const seed = createSchoolDemoSeed();
  seed.users.push({
    _id: 'demo_platform_admin', openId: 'mock_openid_platform_admin',
    nickName: '平台管理员', platformStatus: 'active', platformRole: 'admin', simulated: true,
  });
  return createSchoolMemoryRepo(seed);
}

async function call(repo, action, payload = {}, opts = {}) {
  const { actor = 'demo_muc_admin', schoolId = 'muc', association = 'pkb', now = NOW } = opts;
  const ctx = await buildSchoolContext({ repo, actorId: actor, scope: { schoolId, association }, now });
  return (await HANDLERS[action](payload, ctx)).data;
}

async function ctxOf(repo, opts = {}) {
  const { actor = 'demo_muc_admin', schoolId = 'muc', association = 'pkb', now = NOW } = opts;
  return buildSchoolContext({ repo, actorId: actor, scope: { schoolId, association }, now });
}

/** 直写事实后补一次代际：真实写路径在事务里做这一步，测试播种要自己补。 */
async function bumpPointsVersion(repo) {
  await repo.transaction(tx => seasonPoints.bumpSeasonVersion(tx, SCOPE, NOW));
}

/** 数各集合的整表读次数：用来钉「物化命中后不再读三份事实」。 */
function trackReads(repo) {
  const counts = { events: 0, trainings: 0, registrations: 0, memberRows: 0 };
  const map = [['events', 'events'], ['associationTrainings', 'trainings'],
    ['trainingRegistrations', 'registrations'], ['schoolMembers', 'memberRows']];
  for (const [key, field] of map) {
    const original = repo[key].list.bind(repo[key]);
    repo[key].list = async (...args) => {
      counts[field] += 1;
      return original(...args);
    };
  }
  return counts;
}

/**
 * 记录评级集合走了哪条路：整表 `list` 还是按编号 `listByIds`。
 * 与 `tests/rank-read-budget.test.js` 同一手法——包装 forScope 返回的集合面。
 */
function spyRatings(repo) {
  const calls = [];
  const raw = repo.forScope;
  repo.forScope = (input) => {
    const surface = raw(input);
    const collection = surface.memberRatings;
    if (collection) {
      for (const method of ['list', 'listByIds']) {
        if (typeof collection[method] !== 'function') continue;
        const original = collection[method];
        collection[method] = (...args) => {
          calls.push(method);
          return original.apply(collection, args);
        };
      }
    }
    return surface;
  };
  return calls;
}

/** 数会员行写入次数：用来钉「只写变化的人」。 */
function trackMemberWrites(repo) {
  let count = 0;
  // 受范围仓储的 update 最终落到集合的 set（读-合并-写），所以盯 set 就够。
  const original = repo.schoolMembers.set.bind(repo.schoolMembers);
  repo.schoolMembers.set = async (...args) => {
    count += 1;
    return original(...args);
  };
  return () => count;
}

/** 发布 + 报名 + 提交 + 负责人确认，返回 trainingId。 */
async function confirmedCheckIn(repo, token, { startAt, now } = {}) {
  const pub = await call(repo, 'publishTraining',
    { requestId: token, title: '周末训练', description: '常规训练', location: '综合体育馆', startAt });
  assert.equal(pub.ok, true, pub.message);
  const trainingId = pub.training.trainingId;
  const confirmNow = now || new Date(pub.training.startAt);
  await call(repo, 'registerTraining', { trainingId }, { actor: 'demo_muc_member' });
  await call(repo, 'requestTrainingCheckIn', { trainingId }, { actor: 'demo_muc_member', now: confirmNow });
  const confirmed = await call(repo, 'confirmTrainingCheckIn',
    { trainingId, userId: 'demo_muc_member' }, { now: confirmNow });
  assert.equal(confirmed.ok, true, confirmed.message);
  return trainingId;
}

const memberRow = async (repo) => repo.schoolMembers.getById(schoolMemberKey('demo_muc_member', 'muc'));

test('首次空积分榜只探测积分来源，随后按已结算零分返回', async () => {
  const repo = fixture();
  const counts = trackReads(repo);
  const raw = repo.forScope;
  let probes = 0;
  repo.forScope = (scope) => {
    const scoped = raw(scope);
    for (const [collection, method] of [['events', 'hasFinished'], ['trainingRegistrations', 'hasConfirmed']]) {
      const original = scoped[collection][method];
      scoped[collection][method] = (...args) => { probes += 1; return original(...args); };
    }
    return scoped;
  };
  const first = await call(repo, 'getSchoolMemberStats', { top: 5 });
  const second = await call(repo, 'getSchoolMemberStats', { top: 5 });
  assert.equal(first.total, 0);
  assert.deepEqual(first, second);
  assert.equal(probes, 2);
  assert.deepEqual(counts, { events: 0, trainings: 0, registrations: 0, memberRows: 0 });
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(season.pointsKnownEmpty, true);
  assert.equal(season.pointsSettledVersion, season.version);
  await confirmedCheckIn(repo, 'empty-first', { startAt: at(HOUR) });
  assert.equal((await call(repo, 'getSchoolMemberStats', { top: 5 })).top[0].points, 1);
});

test('无赛季文档但已有事实的榜单保留重建进度，第一页面仍按事实显示', async () => {
  const repo = fixture();
  for (let i = 0; i < 26; i += 1) {
    const userId = `aaa_${String(i).padStart(2, '0')}`;
    const memberId = schoolMemberKey(userId, SCOPE.schoolId);
    await repo.schoolMembers.set(memberId, { _id: memberId, schoolId: SCOPE.schoolId, userId, status: 'active' });
  }
  await repo.events.set('ev_existing', {
    _id: 'ev_existing', ...SCOPE, status: EVENT_STATUS.FINISHED, matchType: MATCH_TYPE.SINGLES,
    level: 3, finishedAt: at(-HOUR), results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  const first = await call(repo, 'getSchoolMemberStats', { top: 5 });
  assert.equal(first.top[0].points, 22);
  const pending = await repo.seasons.getById(scopeKey(SCOPE));
  assert.ok(pending.pointsRebuild.afterId);
  assert.notEqual(pending.pointsSettledVersion, pending.version);
  assert.deepEqual(await call(repo, 'getSchoolMemberStats', { top: 5 }), first);
  const finished = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(finished.pointsRebuild, null);
  assert.equal(finished.pointsSettledVersion, finished.version);
});

test('取消大训练只撤一页签到，重复取消不推进，积分榜继续剩余的页', async () => {
  const repo = fixture();
  const trainingId = await confirmedCheckIn(repo, 'cancel-many', { startAt: at(HOUR) });
  const memberIds = [];
  for (let i = 0; i < 26; i += 1) {
    const userId = `cancel_bulk_${String(i).padStart(2, '0')}`;
    memberIds.push(userId);
    const memberId = schoolMemberKey(userId, SCOPE.schoolId);
    await repo.schoolMembers.set(memberId, { _id: memberId, schoolId: SCOPE.schoolId, userId, status: 'active' });
    const regId = trainingRegistrationKey(trainingId, userId, SCOPE);
    await repo.trainingRegistrations.set(regId, {
      _id: regId, ...SCOPE, trainingId, userId, signupStatus: 'registered', attendanceStatus: 'confirmed',
    });
  }
  await bumpPointsVersion(repo);
  await seasonPoints.refreshAssociationPoints(await ctxOf(repo));
  const counts = trackReads(repo);
  assert.equal((await call(repo, 'cancelTraining', { trainingId })).ok, true);
  const pending = await repo.associationTrainings.getById(trainingId);
  assert.ok(pending.pointsCancellation.afterId);
  assert.equal((await call(repo, 'cancelTraining', { trainingId })).ok, true);
  assert.deepEqual(await repo.associationTrainings.getById(trainingId), pending);
  assert.deepEqual(counts, { events: 0, trainings: 0, registrations: 0, memberRows: 0 });
  assert.equal((await call(repo, 'getSchoolMemberStats', { top: 5 })).total, 0);
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(season.pointsSettledVersion, season.version);
  for (const userId of memberIds) {
    const row = await repo.schoolMembers.getById(schoolMemberKey(userId, SCOPE.schoolId));
    assert.equal(row.seasonPointsByAssociation.pkb, 0);
  }
});

test('取消未结算赛季的训练后，由积分榜续做事实重建', async () => {
  const repo = fixture();
  const trainingId = await confirmedCheckIn(repo, 'cancel-dirty', { startAt: at(HOUR) });
  await bumpPointsVersion(repo);
  const counts = trackReads(repo);
  assert.equal((await call(repo, 'cancelTraining', { trainingId })).ok, true);
  assert.deepEqual(counts, { events: 0, trainings: 0, registrations: 0, memberRows: 0 });
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 1);
  assert.equal((await call(repo, 'getSchoolMemberStats', { top: 5 })).total, 0);
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 0);
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(season.pointsSettledVersion, season.version);
  assert.equal(season.pointsRebuild, null);
});

test('签到确认后积分落到会员行，榜单命中物化值且不再读三份事实', async () => {
  const repo = fixture();
  await confirmedCheckIn(repo, 'r1', { startAt: at(HOUR) });

  const row = await memberRow(repo);
  assert.equal(row.seasonPointsByAssociation.pkb, 1, '会员行上带着本赛季积分');
  assert.equal(row.pointsAnchorByAssociation.pkb, '', '从未重置时锚点为空串');
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(season.pointsSettledVersion, season.version, '物化已对齐代际');

  const counts = trackReads(repo);
  const stats = await call(repo, 'getSchoolMemberStats', { top: 5 }, { actor: 'demo_muc_member' });
  const mine = stats.top.find(m => m.userId === 'demo_muc_member');
  assert.equal(mine.points, 1, '榜单读到物化值');
  assert.deepEqual([counts.events, counts.trainings, counts.registrations], [0, 0, 0],
    '物化命中后不读赛事 / 训练 / 签到');
  assert.ok(counts.memberRows >= 1, '会员行照常读（积分是顺带的）');
});

test('代际落后时回退实时聚合：分数仍正确，且确实读了三份事实', async () => {
  const repo = fixture();
  await confirmedCheckIn(repo, 'r1', { startAt: at(HOUR) });

  // 把代际推到物化之前（模拟「事实变了但还没重算」）
  const id = scopeKey(SCOPE);
  const season = await repo.seasons.getById(id);
  await repo.seasons.set(id, { ...season, version: season.version + 1 });

  const counts = trackReads(repo);
  const stats = await call(repo, 'getSchoolMemberStats', { top: 5 }, { actor: 'demo_muc_member' });
  const mine = stats.top.find(m => m.userId === 'demo_muc_member');
  assert.equal(mine.points, 1, '回退实时聚合后分数不变');
  assert.ok(counts.trainings >= 1 && counts.registrations >= 1, '回退时确实读了训练与签到');
});

test('重算只写变化的人：同一事实重算两次，第二次一次写都不发', async () => {
  const repo = fixture();
  await confirmedCheckIn(repo, 'r1', { startAt: at(HOUR) });
  const ctx = await ctxOf(repo);
  const writes = trackMemberWrites(repo);

  const again = await seasonPoints.refreshAssociationPoints(ctx);
  assert.equal(again.written, 0, '分数没变的人不写');
  assert.equal(writes(), 0, '一次写请求都没发');
  assert.equal(again.stale, false, '代际一致');
});

test('重算用 update 合并：学籍字段不被覆盖', async () => {
  const repo = fixture();
  await confirmedCheckIn(repo, 'r1', { startAt: at(HOUR) });
  const row = await memberRow(repo);
  assert.equal(row.collegeId, 'c01');
  assert.equal(row.studentId, 'TEST002', '学号仍在');
  assert.equal(row.status, 'active', '在册状态仍在');
});

test('撤销确认把会员行清零；取消训练让该训练的分整体失效', async () => {
  const repo = fixture();
  const trainingId = await confirmedCheckIn(repo, 'r1', { startAt: at(HOUR) });
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 1);

  const revoked = await call(repo, 'revokeTrainingCheckIn',
    { trainingId, userId: 'demo_muc_member', reason: '录错了' }, { now: new Date(at(2 * HOUR)) });
  assert.equal(revoked.ok, true, revoked.message);
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 0, '撤销后行上归零');

  // 再确认一次，然后取消整场训练：分同样清零
  await call(repo, 'requestTrainingCheckIn', { trainingId },
    { actor: 'demo_muc_member', now: new Date(at(2 * HOUR)) });
  await call(repo, 'confirmTrainingCheckIn', { trainingId, userId: 'demo_muc_member' },
    { now: new Date(at(2 * HOUR)) });
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 1);

  const canceled = await call(repo, 'cancelTraining', { trainingId, reason: '场地临时关闭' },
    { now: new Date(at(3 * HOUR)) });
  assert.equal(canceled.ok, true, canceled.message);
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 0, '取消训练后该训练不再计分');
});

test('确认签到走增量维护：不整份重算，代际与行上的值同步前进', async () => {
  const repo = fixture();
  const pub = await call(repo, 'publishTraining',
    { requestId: 'r9', title: '周末训练', description: '常规训练', location: '综合体育馆', startAt: at(HOUR) });
  const trainingId = pub.training.trainingId;
  const startAt = pub.training.startAt;
  await call(repo, 'registerTraining', { trainingId }, { actor: 'demo_muc_member' });
  await call(repo, 'requestTrainingCheckIn', { trainingId },
    { actor: 'demo_muc_member', now: new Date(startAt) });
  // 先把「还没有确认」的状态物化一次，让代际处于已结算
  await seasonPoints.refreshAssociationPoints(await ctxOf(repo));

  const counts = trackReads(repo);
  const confirmed = await call(repo, 'confirmTrainingCheckIn',
    { trainingId, userId: 'demo_muc_member' }, { now: new Date(startAt) });
  assert.equal(confirmed.ok, true, confirmed.message);

  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 1, '行上 +1');
  assert.deepEqual([counts.events, counts.trainings, counts.registrations], [0, 0, 0],
    '高频动作不重算：不读赛事 / 训练 / 签到');
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(season.pointsSettledVersion, season.version, '代际与物化值同步前进');
});

test('重算按事务分批：45 个有分的人只开 2 次事务，而不是 45 次', async () => {
  const repo = fixture();
  const ids = [];
  for (let i = 0; i < 45; i += 1) {
    const id = `bulk_${String(i).padStart(2, '0')}`;
    ids.push(id);
    await repo.users.set(id, {
      _id: id, openId: `o_${id}`, nickName: id, gender: 'M',
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc',
    });
    await repo.schoolMembers.set(schoolMemberKey(id, 'muc'), {
      _id: schoolMemberKey(id, 'muc'), schoolId: 'muc', userId: id,
      collegeId: 'c01', studentId: id, status: 'active',
    });
  }
  await repo.events.set('ev_bulk', {
    _id: 'ev_bulk', schoolId: 'muc', association: 'pkb', title: '大名单赛',
    status: EVENT_STATUS.FINISHED, matchType: MATCH_TYPE.SINGLES, pool: 1, level: 3,
    startTime: at(-3 * 24 * HOUR), finishedAt: at(-2 * 24 * HOUR),
    results: ids.map((userId, index) => ({ userId, placement: index + 1 })),
  });
  await bumpPointsVersion(repo);

  const original = repo.transaction.bind(repo);
  let txs = 0;
  repo.transaction = (fn) => { txs += 1; return original(fn); };

  const result = await seasonPoints.refreshAssociationPoints(await ctxOf(repo));
  assert.equal(result.written, 45, '45 行都要写');
  assert.equal(txs, 3, '45 行分两批写入，再用一个事务核对并发布版本');
  const rows = await Promise.all(ids.slice(0, 2).map(id => repo.schoolMembers.getById(schoolMemberKey(id, 'muc'))));
  assert.ok(rows.every(row => row.seasonPointsByAssociation.pkb > 0), '每行都拿到分');
});

test('赛事结算走真实写路径：会员行立刻有分，旧赛季锚点被换掉', async () => {
  const repo = fixture();
  // 先把赛季分界划到过去，再结算一场本学期的赛事
  const reset = await call(repo, 'resetSchoolSeason', { resetTime: at(-10 * 24 * HOUR) });
  assert.equal(reset.ok, true, reset.message);

  const ctx = await ctxOf(repo);
  const eventId = 'ev_finished';
  await ctx.repo.forScope(ctx).events.set(eventId, {
    _id: eventId, schoolId: 'muc', association: 'pkb', title: '春季杯', format: 'single_elim',
    status: EVENT_STATUS.ONGOING, matchType: MATCH_TYPE.SINGLES, pool: 1, level: 3,
    startTime: at(-3 * 24 * HOUR), signupCount: 2, revision: 1,
  });
  for (const userId of ['demo_muc_member', 'demo_muc_member_2']) {
    await ctx.repo.forScope(ctx).eventSignups.set(`${eventId}_${userId}`, {
      _id: `${eventId}_${userId}`, schoolId: 'muc', association: 'pkb', eventId,
      userId, status: 'active', revision: 1,
    });
  }

  const finished = await call(repo, 'finishSchoolEvent', {
    allowUnfinished: true, eventId,
    results: [{ userId: 'demo_muc_member', placement: 1 }, { userId: 'demo_muc_member_2', placement: 2 }],
  });
  assert.equal(finished.ok, true, finished.message);

  const row = await memberRow(repo);
  assert.ok(row.seasonPointsByAssociation.pkb > 0, '结算后会员行立刻有分');
  assert.equal(row.pointsAnchorByAssociation.pkb, new Date(at(-10 * 24 * HOUR)).toISOString(), '锚点跟着赛季走');
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(season.pointsSettledVersion, season.version, '结算事务与重算对上了代际');

  // 只认本赛季：把分界推到这场赛事之后（结算时间是 NOW，分界取 NOW+1h），
  // 重算应当把分与锚点一起换掉
  await repo.seasons.set(scopeKey(SCOPE), {
    ...season, resetTime: at(HOUR), version: season.version + 1,
  });
  const refreshed = await seasonPoints.refreshAssociationPoints(await ctxOf(repo));
  assert.ok(refreshed.cleared >= 1, '跨赛季的旧分被清掉');
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 0, '本赛季不再计这场');
});

test('同一学校两个协会各自物化：互不覆盖，也互不清零', async () => {
  const repo = fixture();
  const finished = (association, id, level) => ({
    _id: id, schoolId: 'muc', association, title: id, status: EVENT_STATUS.FINISHED,
    matchType: MATCH_TYPE.SINGLES, pool: 1, level,
    startTime: at(-2 * HOUR), finishedAt: at(-HOUR),
    results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  await repo.events.set('p_pkb', finished('pkb', 'p_pkb', 3)); // 三级 = 22
  await repo.events.set('p_tt', finished('tt', 'p_tt', 1));    // 一级 = 82

  const pkbCtx = await ctxOf(repo, { actor: 'demo_platform_admin', association: 'pkb' });
  const ttCtx = await ctxOf(repo, { actor: 'demo_platform_admin', association: 'tt' });
  await seasonPoints.refreshAssociationPoints(pkbCtx);
  await seasonPoints.refreshAssociationPoints(ttCtx);

  const row = await memberRow(repo);
  assert.deepEqual(row.seasonPointsByAssociation, { pkb: 22, tt: 82 },
    '两个协会各占一格，后写的不覆盖先写的');
  assert.deepEqual(row.pointsAnchorByAssociation, { pkb: '', tt: '' });

  const board = async (association) => {
    const result = await call(repo, 'getSchoolMemberStats', { top: 5 },
      { actor: 'demo_platform_admin', association });
    return (result.top || []).find(item => item.userId === 'demo_muc_member');
  };
  assert.equal((await board('pkb')).points, 22, '匹克球榜读自己那格');
  assert.equal((await board('tt')).points, 82, '羽毛球榜读自己那格');

  // 再给羽毛球结算一场：匹克球那一格既不被覆盖，也不被清零
  await repo.events.set('p_tt2', finished('tt', 'p_tt2', 3));
  await seasonPoints.refreshAssociationPoints(ttCtx);
  const after = await memberRow(repo);
  assert.equal(after.seasonPointsByAssociation.pkb, 22, '另一协会的分不受影响');
  assert.equal(after.seasonPointsByAssociation.tt, 104, '本协会继续累加（82 + 22）');
  assert.equal((await board('pkb')).points, 22);
});

test('有会员行写失败时不对齐代际：读端回退实时聚合拿到正确值', async () => {
  const repo = fixture();
  const finished = (id) => ({
    _id: id, schoolId: 'muc', association: 'pkb', title: id, status: EVENT_STATUS.FINISHED,
    matchType: MATCH_TYPE.SINGLES, pool: 1, level: 1,
    startTime: at(-2 * HOUR), finishedAt: at(-HOUR),
    results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  await repo.events.set('e1', finished('e1'));
  const ctx = await ctxOf(repo);
  await seasonPoints.refreshAssociationPoints(ctx);
  assert.equal((await memberRow(repo)).seasonPointsByAssociation.pkb, 82, '先物化一场');

  // 事实变了（第二场），写路径会推代际；这里模拟「重算时批量写事务失败」
  await repo.events.set('e2', finished('e2'));
  await bumpPointsVersion(repo);

  const originalTx = repo.transaction;
  repo.transaction = async () => { throw new Error('模拟批量写事务失败'); };
  let result;
  try {
    result = await seasonPoints.refreshAssociationPoints(ctx);
  } finally {
    repo.transaction = originalTx;
  }

  assert.ok(result.failed > 0, '失败行数要如实回报');
  assert.equal(result.stale, true, '有失败就不算结算完成');
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.notEqual(season.pointsSettledVersion, season.version, '代际没有被对齐');

  const stats = await call(repo, 'getSchoolMemberStats', { top: 5 }, { actor: 'demo_muc_member' });
  const mine = (stats.top || []).find(item => item.userId === 'demo_muc_member');
  assert.equal(mine.points, 164, '回退实时聚合：两场一级赛都要算进去，不能停在旧的 82');
});

test('旧的单字段物化数据不被信任：缺格式版本一律回退', async () => {
  const repo = fixture();
  await repo.events.set('legacy_ev', {
    _id: 'legacy_ev', schoolId: 'muc', association: 'pkb', title: '旧赛', status: EVENT_STATUS.FINISHED,
    matchType: MATCH_TYPE.SINGLES, pool: 1, level: 1,
    startTime: at(-2 * HOUR), finishedAt: at(-HOUR),
    results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  // 手写一份「上一版」的赛季与会员行：代际对齐、但没有 pointsSchemaVersion
  const id = scopeKey(SCOPE);
  await repo.seasons.set(id, {
    _id: id, schoolId: 'muc', association: 'pkb',
    resetTime: null, anchorTime: null, seasonNumber: 1, version: 0, pointsSettledVersion: 0,
  });
  await repo.schoolMembers.update(schoolMemberKey('demo_muc_member', 'muc'), {
    seasonPoints: 999, pointsAnchor: '',
  });

  const stats = await call(repo, 'getSchoolMemberStats', { top: 5 }, { actor: 'demo_muc_member' });
  const mine = (stats.top || []).find(item => item.userId === 'demo_muc_member');
  assert.equal(mine.points, 82, '旧字段的数字不被采信，按事实重算');
});

test('会员行出现尚未发布的较新版本时回退实时聚合', async () => {
  const repo = fixture();
  await repo.events.set('e1', {
    _id: 'e1', schoolId: 'muc', association: 'pkb', title: 'e1', status: EVENT_STATUS.FINISHED,
    matchType: MATCH_TYPE.SINGLES, pool: 1, level: 1,
    startTime: at(-2 * HOUR), finishedAt: at(-HOUR),
    results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  const ctx = await ctxOf(repo);
  await seasonPoints.refreshAssociationPoints(ctx);
  const season = await repo.seasons.getById(scopeKey(SCOPE));

  // 正常情况下：命中物化，不读赛事
  const clean = trackReads(repo);
  await call(repo, 'getSchoolMemberStats', { top: 5 }, { actor: 'demo_muc_member' });
  assert.equal(clean.events, 0, '代际一致时不读赛事');

  // 模拟「并发重算里慢的那份后落盘」：这一行还停在上一代
  await repo.schoolMembers.update(schoolMemberKey('demo_muc_member', 'muc'), {
    pointsVersionByAssociation: { pkb: Number(season.pointsSettledVersion) + 1 },
  });
  const dirty = trackReads(repo);
  const stats = await call(repo, 'getSchoolMemberStats', { top: 5 }, { actor: 'demo_muc_member' });
  const mine = (stats.top || []).find(item => item.userId === 'demo_muc_member');
  assert.ok(dirty.events >= 1, '有未发布的新版本就回退实时聚合（读赛事）');
  assert.equal(mine.points, 82, '回退后分数仍正确');
});

test('按编号取成绩有数量上限：超过 200 人走业务拒绝', async () => {
  const repo = fixture();
  const tooMany = Array.from({ length: 201 }, (_, i) => `u${i}`);
  const refused = await call(repo, 'getSchoolMemberStats', { userIds: tooMany }, { actor: 'demo_muc_member' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /最多查询 200 名会员/);

  const allowed = await call(repo, 'getSchoolMemberStats',
    { userIds: tooMany.slice(0, 200) }, { actor: 'demo_muc_member' });
  assert.equal(allowed.ok, true, '正好 200 人放行');
});

test('积分面板不整表读评级：只在选中的人上补', async () => {
  const repo = fixture();
  await repo.events.set('e1', {
    _id: 'e1', schoolId: 'muc', association: 'pkb', title: 'e1', status: EVENT_STATUS.FINISHED,
    matchType: MATCH_TYPE.SINGLES, pool: 1, level: 1,
    startTime: at(-2 * HOUR), finishedAt: at(-HOUR),
    results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  // 一条真实的评级（不是按性别兜底的展示值）
  await repo.memberRatings.set(memberRatingKey('demo_muc_member', 'singles', SCOPE), {
    _id: memberRatingKey('demo_muc_member', 'singles', SCOPE),
    schoolId: 'muc', association: 'pkb', userId: 'demo_muc_member', pool: 'singles',
    elo: 1666, matchCount: 7, wins: 5, losses: 2,
  });
  await seasonPoints.refreshAssociationPoints(await ctxOf(repo));

  const calls = spyRatings(repo);
  const stats = await call(repo, 'getSchoolMemberStats', { top: 5 }, { actor: 'demo_muc_member' });
  const mine = (stats.top || []).find(item => item.userId === 'demo_muc_member');
  assert.ok(!calls.includes('list'), '不再整表读评级');
  assert.ok(calls.includes('listByIds'), '改为按编号批读');
  assert.equal(mine.ratings.singles.elo, 1666, '前 N 的评级仍是真实值');
  assert.equal(mine.ratings.singles.matchCount, 7);
});

test('物化回填 dry-run 只算不写，代际与会员行都不变', async () => {
  const repo = fixture();
  await repo.events.set('e_dry', {
    _id: 'e_dry', schoolId: 'muc', association: 'pkb', title: 'dry', status: EVENT_STATUS.FINISHED,
    matchType: MATCH_TYPE.SINGLES, pool: 1, level: 1,
    startTime: at(-2 * HOUR), finishedAt: at(-HOUR),
    results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  const seasonBefore = await repo.seasons.getById(scopeKey(SCOPE));
  const rowBefore = await repo.schoolMembers.getById(schoolMemberKey('demo_muc_member', 'muc'));

  const result = await seasonPoints.refreshAssociationPoints(await ctxOf(repo), { dryRun: true });
  assert.equal(result.ok, true);
  assert.ok(result.planned > 0, '应算出待写行');
  assert.equal(result.written, 0, 'dry-run 不写');

  const seasonAfter = await repo.seasons.getById(scopeKey(SCOPE));
  const rowAfter = await repo.schoolMembers.getById(schoolMemberKey('demo_muc_member', 'muc'));
  assert.deepEqual(seasonAfter, seasonBefore, 'dry-run 不改赛季代际');
  assert.deepEqual(rowAfter, rowBefore, 'dry-run 不改会员行');
});

test('行级一致性只由诊断触发：巡检抓得到超代际与跨赛季锚点，默认读路径不再扫会员行', async () => {
  const repo = fixture();
  await repo.events.set('e_audit', {
    _id: 'e_audit', schoolId: 'muc', association: 'pkb', title: 'audit', status: EVENT_STATUS.FINISHED,
    matchType: MATCH_TYPE.SINGLES, pool: 1, level: 1,
    startTime: at(-2 * HOUR), finishedAt: at(-HOUR),
    results: [{ userId: 'demo_muc_member', placement: 1 }],
  });
  const ctx = await ctxOf(repo);
  await seasonPoints.refreshAssociationPoints(ctx);
  const season = await repo.seasons.getById(scopeKey(SCOPE));
  assert.equal(await seasonPoints.auditPointsDrift(ctx, season), 0, '刚重算完应干净');

  const key = schoolMemberKey('demo_muc_member', 'muc');
  // ① 行版本比已发布代际更新（手改 / 外部导入才会出现）
  await repo.schoolMembers.update(key, {
    pointsVersionByAssociation: { pkb: Number(season.pointsSettledVersion) + 1 },
  });
  assert.equal(await seasonPoints.auditPointsDrift(await ctxOf(repo), season), 1, '超代际要被巡检抓到');

  // ② 有分、但锚点还是上一赛季（跨赛季残留）
  await repo.schoolMembers.update(key, {
    pointsVersionByAssociation: { pkb: season.pointsSettledVersion },
    pointsAnchorByAssociation: { pkb: '1999-01-01T00:00:00.000Z' },
  });
  assert.equal(await seasonPoints.auditPointsDrift(await ctxOf(repo), season), 1, '跨赛季锚点要被抓到');

  // ③ 赛季已重置、有分但锚点缺失（空串）：原云端探针与 settledPointsOf 都判脏，巡检不能放过
  const resetSeason = { ...season, resetTime: '2026-09-01T00:00:00.000Z' };
  await repo.seasons.set(scopeKey(SCOPE), resetSeason);
  await repo.schoolMembers.update(key, {
    pointsVersionByAssociation: { pkb: season.pointsSettledVersion },
    pointsAnchorByAssociation: { pkb: '' },
  });
  assert.equal(await seasonPoints.auditPointsDrift(await ctxOf(repo), resetSeason), 1, '缺锚点的有分行要被抓到');

  // 未结算谈不上漂移：返回 null（不是 0），因为没有代际可比，读端本来就回退实时聚合
  assert.equal(await seasonPoints.auditPointsDrift(ctx, { ...season, pointsSettledVersion: season.version - 1 }), null);

  // 诊断通道端到端：同一处方漂移在 diagnose 里回报 1，默认读不出现诊断字段
  const diagnosed = await call(repo, 'getSchoolRanking', { diagnose: true });
  assert.equal(diagnosed.diagnostics.pointsDrift, 1, 'diagnose 必须回报积分行级漂移');
  assert.equal((await call(repo, 'getSchoolRanking', {})).diagnostics, undefined, '默认读路径不付巡检');
});
