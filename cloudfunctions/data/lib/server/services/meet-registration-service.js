const { parseMeetTime } = require('./meet-time.js');
/**
 * 运动会报名主链（B5）
 * ============================================================
 * 学生提交参赛意向 → 学院部长从申请人里选人 → 按项目组别提交正式名单 →
 * 校管理员审核生效。四条裁决贯穿全文件：
 *
 *   D10 双层：意向不是正式报名，绝不占正式名额；
 *   D14 只能从已提交意向的人里选（部长不能凭空加人）；
 *   D16 学院取学籍快照，提交时冻结，客户端传什么都不采信；
 *   D25 一旦本院本项目提交了正式名单，该院该项目的意向入口关闭。
 *
 * 【为什么每个提交都要占「预占」而不是「已用」】
 * D21 要求校级审核。若提交时不预占，两个学院（或同一学院的两次提交）可以
 * 同时越过上限，等审核时才发现超额。所以提交即 pending+1，通过时 pending-1
 * 且 used+1，驳回/撤回只回退 pending。上限判断看 used+pending。
 *
 * 【为什么兼项要一份计数文档】
 * 云开发事务内不能查询，「这个人已经报了几个个人项目」无法用集合扫描回答。
 * 于是每人每届一份计数文档（在 claims 集合里以 kind='counter' 区分），
 * 提交前批读计数，以届次 entriesRevision 校验快照；正式名单与计数同事务递增。
 *
 * 【为什么整院提交不是一次事务】
 * 一个学院可能报 120 个项目组别，单事务写不完（仓内预算 200 写）。
 * 本模块**按项目组别**提交：一次调用只写一个项目组别的一条名单，
 * 页面负责逐项调用并把失败项列出来——不做「整批要么全成」的假承诺。
 * ============================================================
 */

const {
  MEET_STATUS, MEET_INTEREST_STATUS, MEET_ENTRY_STATUS, MEET_ENTRY_MAX_MEMBERS,
  MEET_INVITE_CODE_ALPHABET, MEET_INVITE_CODE_LENGTH, normalizeMeetInviteCode, meetSelfTeamKey,
  MEET_REGISTRATION_MODE, MEET_UNIT_MODE, isCollegeMeet, meetRegistrationModeOf, meetUnitModeOf,
  meetEventKey, meetInterestKey, meetEntryKey, meetQuotaKey, meetClaimKey,
  meetParticipantCounterKey, meetCollegeKey, listAliveEvents, meetEntrySlot,
} = require('../../shared/utils/meet-scope.js');
const { schoolMemberKey, collegeKey, SCHOOL_MEMBER_STATUS } = require('../../shared/utils/school.js');
const { maskPublicNickName, maskRealName } = require('../../shared/utils/privacy-mask.js');
const { buildMeetContext, freshMeetContext } = require('./meet-context.js');
const {
  meetReadable, canManageMeet, canViewMeet, isLocalActiveMember,
  isSchoolOrPlatformAdmin, canPublishMeetResult, canLeadCollegeMeet,
  findCollegeLeadDoc, isActiveCollegeDirector,
} = require('./meet-permission.js');
const { normalizeCollegeLeadScopes } = require('../../shared/utils/meet-scope.js');
const { countsTowardPersonalQuota } = require('../../shared/services/meet-measure.js');
const { GENDER } = require('../../shared/utils/constants.js');

// DTO 补 ok:true，与其余三域同形（见 meet-service.js 的说明）。
const ok = (data) => ({ ok: true, data: { ...data, ok: data.ok === undefined ? true : data.ok } });
const refused = (message, extra = {}) => ({ ok: false, message, ...extra });

/** 4.2 默认：个人项目每人最多 2 项（D35），团体与接力不计入 */
const PERSONAL_LIMIT = 2;

/**
 * 单条正式名单的人数上限 —— 数字本身在 `utils/meet-scope.js`，与
 * `meet-service.js` 配置侧共用一处（见那里的说明）。
 *
 * 【为什么必须有上限】（2026-10-22 第二轮审查 B-1）
 * 云数据库事务的操作预算约 100（`cloud-repo.js` 的 TX_OPERATION_BUDGET）。
 * 原实现在**事务内**按人做身份校验 + 声明 + 计数 + 意向四处读写：每人约 9 个
 * 操作，固定开销 ≈ 14，于是 `100 - 14` 只够 **9~10 人**。而配置侧允许把团体
 * 项目配到 200 人、模板里「入场式展示」默认就是 20 人 —— 管理员照默认值配一个
 * 20 人项目，学院部长点提交只会看到「事务读写总操作预算不足：请缩小本次处理
 * 范围」，这句话是给开发者看的，部长无从下手。
 *
 * 满员时事务内每人读取账号、学籍，最多写入声明和个人计数各一次。
 * 兼项与重复报名的批读快照由届次 entriesRevision 保护；意向撤回会推进项目版本。
 */

/**
 * 报名序号探测的最大次数。
 *
 * 撤回 / 驳回只改状态、不释放 `_id`（`releaseEntry`），所以连续号段可能被历史
 * 名单占满。原实现是 `while (await getById(key))` 无上限，占满时会一路探测到
 * 事务预算耗尽，最终报「事务读写总操作预算不足」——把"序号排满"这个真实原因
 * 完全掩盖掉（2026-10-22 第二轮审查 B-2）。
 */
const SLOT_PROBE_MAX = 50;

/**
 * 申请人池一次最多返回多少人。
 *
 * 这个页面是"学院部长从申请人里挑人"的选人器，一屏最多也就看几十个；
 * 而报名人数没有上限（同一学院可以给一个项目报几百人）。不封顶时，
 * 一次列表要把所有人的学籍与账号都读出来才凑得出一张表
 * （2026-10-22 第二轮审查 P-5）。
 */
const APPLICANT_POOL_MAX = 500;

const { touchEvent, liveMeet } = require('./meet-consistency.js');

const isActiveInterest = (doc) => Boolean(doc && doc.status === MEET_INTEREST_STATUS.PENDING);
/**
 * 可以进入正式名单的意向：待选拔，或已经被选入（后者用于给出「已报名」这种准确提示，
 * 而不是把它误报成「没交过意向」）。
 */
const isPendingOrSelected = (doc) => Boolean(doc && (
  doc.status === MEET_INTEREST_STATUS.PENDING || doc.status === MEET_INTEREST_STATUS.SELECTED));
const isLiveEntry = (doc) => Boolean(doc && (
  doc.status === MEET_ENTRY_STATUS.PENDING_REVIEW || doc.status === MEET_ENTRY_STATUS.APPROVED));

function isFormingDoc(doc) {
  return Boolean(doc && (doc.kind === 'forming' || doc.status === MEET_ENTRY_STATUS.FORMING));
}

function generateMeetInviteCode() {
  let code = '';
  for (let i = 0; i < MEET_INVITE_CODE_LENGTH; i += 1) {
    const idx = Math.floor(Math.random() * MEET_INVITE_CODE_ALPHABET.length);
    code += MEET_INVITE_CODE_ALPHABET[idx];
  }
  return code;
}

function displayMemberName(user) {
  if (!user) return '同学';
  const masked = maskPublicNickName(user.nickName || '', user.realName || '');
  if (masked) return masked;
  return maskRealName(user.realName || '') || '同学';
}

function sameUserList(a, b) {
  const arrA = Array.isArray(a) ? a : [];
  const arrB = Array.isArray(b) ? b : [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) return false;
  }
  return true;
}

function toIso(now) {
  return now instanceof Date ? now.toISOString() : String(now);
}

/**
 * 此刻允许报名吗？
 * 正常窗口：meet.status=registration 且 now 落在 registration 区间内。
 * 补报窗口（D27）：校管理员开的 lateWindow 覆盖同一判断，仍由部长提交。
 */
function registrationStillOpen(meet, now, { includeLate = true } = {}) {
  if (!meet || ['deleted', 'draft', 'finished', 'archived'].includes(meet.status)) return false;
  const nowMs = now instanceof Date ? now.getTime() : parseMeetTime(now);
  const hasTime = window => window && parseMeetTime(window.closeAt) >= nowMs;
  return Boolean((meet.status === MEET_STATUS.REGISTRATION && hasTime(meet.registration)) || (includeLate && hasTime(meet.lateWindow)));
}

function registrationWindow(meet, now) {
  if (!meet || ['deleted', 'finished', 'draft'].includes(meet.status)) return { open: false, late: false };
  const at = now instanceof Date ? now.getTime() : parseMeetTime(now);
  const within = (window) => {
    if (!window || !window.openAt || !window.closeAt) return false;
    const open = parseMeetTime(window.openAt);
    const close = parseMeetTime(window.closeAt);
    if (!Number.isFinite(open) || !Number.isFinite(close)) return false;
    return at >= open && at <= close;
  };
  if (within(meet.lateWindow)) return { open: true, late: true };
  if (meet.status !== MEET_STATUS.REGISTRATION) return { open: false, late: false };
  return { open: within(meet.registration), late: false };
}

/** 该学院在本次项目组别上的额度（缺省视为 0/0） */
async function quotaOf(tx, meetId, eventKey, collegeId) {
  const doc = await tx.sportsMeetQuotaUsage.getById(meetQuotaKey(meetId, eventKey, collegeId));
  return { used: Number((doc && doc.used) || 0), pending: Number((doc && doc.pending) || 0), doc };
}

/** 兼项计数（每人每届一份） */
async function counterOf(tx, meetId, userId) {
  const doc = await tx.sportsMeetParticipantClaims.getById(meetParticipantCounterKey(meetId, userId));
  return {
    personal: Number((doc && doc.personal) || 0),
    team: Number((doc && doc.team) || 0),
    unitId: String((doc && doc.unitId) || ''),
    doc,
  };
}

/** 取当前操作者在指定学院的授权记录（非事务内优先复用上下文已读取的 hostCollegeLead）。 */
async function leadOf(ctx, collegeId) {
  if (!collegeId) return null;
  if (!(ctx.repo && ctx.repo.inTx)
    && ctx.meet && isCollegeMeet(ctx.meet) && ctx.meet.hostCollegeId === collegeId
    && ctx.hostCollegeLead !== undefined) {
    return ctx.hostCollegeLead;
  }
  return findCollegeLeadDoc(
    ctx.repo.sportsMeetCollegeLeads,
    ctx.schoolId,
    collegeId,
    ctx.actorId,
  );
}

/** 当前操作者在某届运动会里负责的学院：部长取授权学院，管理员或总裁判可代报指定学院（D13）。 */
async function resolveCollege(ctx, payload = {}) {
  const requested = String((payload && payload.collegeId) || '').trim();
  const member = ctx.schoolMember;
  const ownCollege = member && member.collegeId ? member.collegeId : '';
  let ownLead = null;
  let isOwnLead = false;
  if (ownCollege) {
    ownLead = await leadOf(ctx, ownCollege);
    isOwnLead = canLeadCollegeMeet(ctx, ownLead, ownCollege);
  }
  const canProxy = canPublishMeetResult(ctx);
  if (requested && canProxy && (!isOwnLead || requested !== ownCollege)) {
    return { ok: true, collegeId: requested, byAdmin: true, ownLead };
  }
  if (isOwnLead) {
    return { ok: true, collegeId: ownCollege, byAdmin: false, ownLead };
  }
  if (canProxy) {
    if (!requested) return { ok: false, message: '请指定要代报的学院' };
    return { ok: true, collegeId: requested, byAdmin: true, ownLead };
  }
  return { ok: false, message: '只有学院部长可以提交正式报名' };
}

/** 项目组别文档：必须属于本届 */
async function loadEvent(tx, ctx, eventKey) {
  const key = String(eventKey || '').trim();
  if (!key) return { ok: false, message: '请选择项目组别' };
  const doc = await tx.sportsMeetEvents.getById(key);
  if (!doc || doc.status === 'deleted' || doc.meetId !== ctx.meetId || doc.schoolId !== ctx.schoolId) {
    return { ok: false, message: '项目组别不存在或不属于本届运动会' };
  }
  return { ok: true, doc };
}

/**
 * 落下「本届学院范围」的一行（D82）。
 *
 * 【为什么报名动作要顺带写这个】
 * 决策文档 §8 把 sportsMeetColleges 定义为「本届学院范围及当届名称快照」，
 * 用来做两件事：总榜按参与范围展示（报了名就算参与，未得分显示 0），
 * 以及列表页按学院筛选。B9 整体验收时发现**没有任何服务写这个集合**——
 * 总榜因此只会显示原始学院编号，学院筛选也永远筛不出东西。
 *
 * 【为什么学院名要快照】
 * 学院改名不应让历史榜单跟着漂移（12.4）。所以这里存的是写入那一刻的
 * 学院名，之后 colleges 里怎么改都不影响已产生的榜单。
 *
 * 幂等：同一学院第二次报名不重写（保留首次快照时间）。
 */
async function touchCollegeScope(tx, { schoolId, meetId, collegeId, now }) {
  if (!collegeId) return;
  const key = meetCollegeKey(meetId, collegeId);
  const current = await tx.sportsMeetColleges.getById(key);
  if (current && current.schoolId === schoolId) return;
  const college = await tx.colleges.getById(collegeKey(schoolId, collegeId));
  await tx.sportsMeetColleges.set(key, {
    schoolId, meetId, collegeId,
    name: (college && college.name) || collegeId,
    at: now,
  });
}

/** 声明和兼项计数的所有增减都随 entriesRevision 提交，先读版本，再批读事实。 */
async function registrationSnapshot(ctx, event, userIds) {
  const scoped = ctx.repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId });
  // 【为什么这里要点读一次，而不是复用 ctx.meet】（2026-12-13 复核）
  // 这份快照的用途是「事务外读到的 entriesRevision / rosterRevision」，事务内要拿它判
  // 有没有人在窗口里改过报名或名册。ctx.meet 是**请求开头**读的那一份：只要同一个 ctx
  // 服务了不止一次写（并发用例 g3 就用一个 ctx 连做 20 次报名），它就会比实际旧，
  // 事务内比对恒定失配，用户拿到的是「报名或意向已变化，请刷新后重试」这种
  // 假冲突。这一读买的就是「快照时刻 = 本次调用时刻」，不能省。
  const [meet, school] = await Promise.all([
    ctx.repo.sportsMeets.getById(ctx.meetId),
    ctx.repo.schools.getById(ctx.schoolId),
  ]);
  const personal = countsTowardPersonalQuota(event.entryForm);
  const needCounter = personal || (isCollegeMeet(meet) && meetUnitModeOf(meet) === MEET_UNIT_MODE.CUSTOM);
  const cancelled = personal ? (meet?.cancelledPersonalEvents || []) : [];
  const keys = userIds.flatMap(userId => [
    meetClaimKey(ctx.meetId, event._id, userId),
    ...(needCounter ? [meetParticipantCounterKey(ctx.meetId, userId)] : []),
    ...cancelled.map(key => meetClaimKey(ctx.meetId, key, userId)),
  ]);
  const memberKeys = userIds.map(userId => schoolMemberKey(userId, ctx.schoolId));
  const [docs, interests, users, members] = await Promise.all([
    scoped.sportsMeetParticipantClaims.listClaimsByIds(keys),
    scoped.sportsMeetInterests.listByProject(event._id),
    ctx.repo.users.listByIds(userIds),
    ctx.repo.schoolMembers.listByIdsInSchool(ctx.schoolId, memberKeys),
  ]);
  const cancelledUses = new Map();
  for (const doc of docs) {
    if (doc.status === 'active' && cancelled.includes(doc.eventKey)) {
      cancelledUses.set(doc.userId, (cancelledUses.get(doc.userId) || 0) + 1);
    }
  }
  return {
    entriesRevision: Number(meet?.entriesRevision || 0),
    rosterRevision: Number(school?.rosterRevision || 0),
    cancelled,
    cancelledUses,
    byKey: new Map(docs.map(doc => [doc._id, doc])),
    interests: new Map(interests.map(doc => [doc.userId, doc])),
    usersById: new Map(users.map(u => [u._id, u])),
    membersByUserId: new Map(members.map(m => [m.userId, m])),
  };
}

/**
 * 把入选者的意向标成「已选入」。
 *
 * 【为什么独立成事务，而不是并进提交名单那一个】
 * 意向状态是**展示态**：名额占用靠 entry / quota，重复报名靠 claim，两者都在
 * 主事务里；意向只是让申请人池不再把这个人列成「待选」。为这个人多付 2 个
 * 事务操作会直接把 20 人名单顶出预算，所以拆到主事务之后，按 20 人一批提交。
 *
 * 【失败为什么不回滚】
 * 名单已经落库（claim 已占），此时因为"展示态没写上"就把整次提交判失败，
 * 会让部长重试时撞上「已在本项目报名」——比脏一个展示字段难解释得多。
 * 因此这里吞掉错误，只让申请人池多显示一条待选。
 *
 * @param {Object} ctx
 * @param {string} eventKey
 * @param {Array<string>} userIds
 * @param {string} entryKey 名单主键，用于回填到意向文档
 * @param {string} nowIso 写入时间（与主事务同一个 `now`，避免两处时间不一致）
 * @returns {Promise<void>}
 */
async function markInterestsSelected(ctx, eventKey, userIds, entryKey, nowIso) {
  const CHUNK = 20;
  for (let i = 0; i < userIds.length; i += CHUNK) {
    const chunk = userIds.slice(i, i + CHUNK);
    await ctx.repo.transaction(async (tx) => {
      const pending = [];
      for (const userId of chunk) {
        const key = meetInterestKey(ctx.meetId, eventKey, userId);
        const interest = await tx.sportsMeetInterests.getById(key);
        const claim = await tx.sportsMeetParticipantClaims.getById(meetClaimKey(ctx.meetId, eventKey, userId));
        if (!interest || interest.status === MEET_INTEREST_STATUS.WITHDRAWN
          || claim?.status !== 'active' || claim.entryKey !== entryKey) continue;
        if (interest.status === MEET_INTEREST_STATUS.SELECTED && interest.entryKey === entryKey) continue;
        pending.push({ key, interest });
      }
      for (const { key, interest } of pending) {
        await tx.sportsMeetInterests.set(key, {
          ...interest, status: MEET_INTEREST_STATUS.SELECTED, entryKey, updatedAt: nowIso,
        });
      }
      return null;
    });
  }
}

/**
 * 把撤回/驳回名单里的成员意向落回「待选拔」。
 *
 * 【为什么也独立成事务】（2026-11-23 第 23 轮复验）
 * 20 人「多人协作组」在释放名单时，主事务已要读写额度、声明与兼项计数；
 * 再把 20 条意向的读与写塞进去，总数正好越过 100 次预算（读 49 / 写 52）。
 * 意向是**展示态**：名额、声明与计数才是权威事实。按提交侧同一套做法，
 * 拆到主事务之后按 20 人一批提交，主事务回落到约 60 次。
 *
 * 【失败为什么不回滚】
 * 名单已经撤回/驳回并已释放名额；此时把整次操作判失败，会让部长无法重试
 * （名单已不是待审/待撤状态）。失败只影响申请人池的展示，学生重新点一次
 * 「提交意向」即可把这条旧意向覆盖回待选拔。
 */
async function markInterestsPending(ctx, eventKey, userIds, entryKey, nowIso) {
  const CHUNK = 20;
  for (let i = 0; i < userIds.length; i += CHUNK) {
    const chunk = userIds.slice(i, i + CHUNK);
    await ctx.repo.transaction(async (tx) => {
      const pending = [];
      for (const userId of chunk) {
        const key = meetInterestKey(ctx.meetId, eventKey, userId);
        const interest = await tx.sportsMeetInterests.getById(key);
        const claim = await tx.sportsMeetParticipantClaims.getById(meetClaimKey(ctx.meetId, eventKey, userId));
        if (!interest || interest.status === MEET_INTEREST_STATUS.WITHDRAWN
          || claim?.status !== 'released' || claim.entryKey !== entryKey) continue;
        if (interest.status === MEET_INTEREST_STATUS.PENDING && !interest.entryKey) continue;
        pending.push({ key, interest });
      }
      for (const { key, interest } of pending) {
        // 驳回/撤回落回「待选拔」，该院该项目的意向入口随之重新打开（B5）
        await tx.sportsMeetInterests.set(key, {
          ...interest, status: MEET_INTEREST_STATUS.PENDING, entryKey: '', updatedAt: nowIso,
        });
      }
      return null;
    });
  }
}

// ---------------------------------------------------------------- 学生端

/** 学生提交参赛意向（不占名额，D10） */
async function submitMeetInterest(payload = {}, ctx) {
  if (!meetReadable(ctx)) return refused('请先登录');
  if (!ctx.meetId) return refused('请指定运动会');
  if (!ctx.actorId) return refused('请先登录');

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const meet = fresh.meet;
    if (!meet || meet.schoolId !== fresh.schoolId || meet.status === MEET_STATUS.DELETED) {
      return refused('运动会不存在或已删除');
    }
    if (isCollegeMeet(meet)) {
      if (meetRegistrationModeOf(meet) !== MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
        return refused('该院级运动会采用自助报名，请直接提交报名');
      }
      if (!fresh.schoolMember || fresh.schoolMember.collegeId !== meet.hostCollegeId) {
        return refused('仅主办学院成员可报名本院运动会');
      }
    }
    const window = registrationWindow(meet, fresh.now);
    if (!window.open) return refused('当前不在报名时间内');

    const event = await loadEvent(tx, fresh, payload.eventKey);
    if (!event.ok) return refused(event.message);
    // 抽签之后不再收新意向：正式名单已提交不了，收进来只会堆一批永远处理不了的记录
    if (event.doc.entriesLocked) return refused('该项目已录分或发布，报名已截止');
    if (event.doc.heatDraw || event.doc.bracket) return refused('该项目已经抽签，报名已截止');

    // D17：没有本院学籍不能报名
    const member = fresh.schoolMember;
    if (!member || member.status !== SCHOOL_MEMBER_STATUS.ACTIVE || !member.collegeId) {
      return refused('请先完善学院归属后再报名');
    }

    // D25：本院本项目已提交正式名单后，意向入口关闭
    const quota = await quotaOf(tx, fresh.meetId, event.doc._id, member.collegeId);
    if (quota.used + quota.pending > 0) return refused('本院该项目已提交正式名单，不能再提交意向');

    const key = meetInterestKey(fresh.meetId, event.doc._id, fresh.actorId);
    const current = await tx.sportsMeetInterests.getById(key);
    if (isActiveInterest(current)) {
      return ok({ interest: current, created: false }); // 重复提交幂等
    }

    const now = toIso(fresh.now);
    const doc = {
      schoolId: fresh.schoolId,
      meetId: fresh.meetId,
      eventKey: event.doc._id,
      userId: fresh.actorId,
      collegeId: member.collegeId, // D16：提交时冻结学院
      status: MEET_INTEREST_STATUS.PENDING,
      createdAt: current ? (current.createdAt || now) : now,
      updatedAt: now,
    };
    await tx.sportsMeetInterests.set(key, doc);
    // D82：只要报名了一个人就算参与——本届学院范围从这里落下第一行
    await touchCollegeScope(tx, {
      schoolId: fresh.schoolId, meetId: fresh.meetId, collegeId: member.collegeId, now,
    });
    return ok({ interest: doc, created: true });
  });
}

/** 学生撤回意向（D19：正式入选前可撤回） */
async function withdrawMeetInterest(payload = {}, ctx) {
  if (!meetReadable(ctx)) return refused('请先登录');
  if (!ctx.meetId || !ctx.actorId) return refused('请指定运动会');

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!meetReadable(fresh) || !fresh.actorId) return refused('请先登录');
    // freshMeetContext 已在同一事务里点读本届运动会，直接复用。
    const meet = fresh.meet;
    if (!meet || meet.schoolId !== fresh.schoolId || meet.status === MEET_STATUS.DELETED) {
      return refused('运动会不存在或已删除');
    }
    if (meet.status === MEET_STATUS.FINISHED || meet.status === MEET_STATUS.ARCHIVED) {
      return refused('运动会已结束');
    }

    const event = await loadEvent(tx, fresh, payload.eventKey);
    if (!event.ok) return refused(event.message);

    const key = meetInterestKey(fresh.meetId, event.doc._id, fresh.actorId);
    const current = await tx.sportsMeetInterests.getById(key);
    // 名单提交和意向展示回写之间，以同事务提交的占用声明决定能否撤回。
    const claim = await tx.sportsMeetParticipantClaims.getById(meetClaimKey(fresh.meetId, event.doc._id, fresh.actorId));
    if (claim?.status === 'active') return refused('已被选入正式名单，请联系学院部长');
    if (!isPendingOrSelected(current)) return refused('没有可撤回的参赛意向');

    await tx.sportsMeetInterests.set(key, {
      ...current, entryKey: '', status: MEET_INTEREST_STATUS.WITHDRAWN, updatedAt: toIso(fresh.now),
    });
    await touchEvent(tx, event.doc._id);
    return ok({ eventKey: event.doc._id });
  });
}

/** 我的参与情况：意向状态 + 正式名单状态（页面区分「待选拔/已入选/已报名」） */
async function getMyMeetParticipation(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId || !ctx.actorId) return refused('请先登录');
  if (!liveMeet(ctx)) return refused('运动会不存在或已删除');
  if (!canViewMeet(ctx, ctx.meet)) return refused('该院级运动会仅限主办学院成员查看');

  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  const scoped = ctx.repo.forMeet(scope);
  // 按人下推（2026-10-23 第三轮 X-9）：一届的意向与名单是「项目 × 学院 × 名额」，
  // 报名旺季数千条 = 30~50 页 RPC，而这一页只显示本人的那几条。
  //
  // 取回后**不再**按 userId 复筛：这一层若还留着过滤，原语写错（比如漏掉 meetId）
  // 就会被它悄悄盖住，测试也就照不出来。
  const [interests, entries, events, meetColleges] = await Promise.all([
    scoped.sportsMeetInterests.listByUser(ctx.actorId),
    scoped.sportsMeetEntries.listByUser(ctx.actorId),
    listAliveEvents(scoped.sportsMeetEvents),
    meetUnitModeOf(ctx.meet) === MEET_UNIT_MODE.CUSTOM
      ? scoped.sportsMeetColleges.list()
      : Promise.resolve([]),
  ]);
  const eventOf = new Map(events.map((doc) => [doc._id, doc]));
  const unitNameOf = new Map((meetColleges || [])
    .filter((doc) => doc && doc.schoolId === ctx.schoolId && doc.collegeId)
    .map((doc) => [doc.collegeId, doc.name || doc.collegeId]));
  const describe = (eventKey) => {
    const event = eventOf.get(eventKey);
    return event
      ? { name: event.name, group: event.group, entryForm: event.entryForm, members: Number(event.members || 0) }
      : { name: '', group: '', entryForm: 'single', members: 1 };
  };

  const mine = interests.filter(doc => eventOf.has(doc.eventKey)).map((doc) => ({
    eventKey: doc.eventKey,
    ...describe(doc.eventKey),
    status: doc.status,
    collegeId: doc.collegeId,
  }));

  const visibleEntries = entries
    .filter((doc) => eventOf.has(doc.eventKey)
      && doc.status !== MEET_ENTRY_STATUS.WITHDRAWN
      && doc.status !== MEET_ENTRY_STATUS.SUBMITTED);
  const needNamesIds = [...new Set(
    visibleEntries
      .filter((doc) => isFormingDoc(doc) || (Array.isArray(doc.userIds) && doc.userIds.length > 1))
      .flatMap((doc) => doc.userIds || []),
  )];
  const users = needNamesIds.length > 0 ? await ctx.repo.users.listByIds(needNamesIds) : [];
  const userNameOf = new Map((users || []).map((user) => [user._id, displayMemberName(user)]));

  const joined = visibleEntries.map((doc) => {
    const evInfo = describe(doc.eventKey);
    const userIds = Array.isArray(doc.userIds) ? doc.userIds : [];
    const captainId = doc.captainId || doc.submittedBy || '';
    const isMulti = isFormingDoc(doc) || evInfo.entryForm !== 'single' || userIds.length > 1;
    return {
      entryKey: doc._id,
      eventKey: doc.eventKey,
      name: evInfo.name,
      group: evInfo.group,
      entryForm: evInfo.entryForm,
      status: doc.status,
      collegeId: doc.collegeId,
      unitId: doc.collegeId,
      unitName: unitNameOf.get(doc.collegeId) || '',
      selfRegistered: Boolean(doc.selfRegistered),
      inviteCode: doc.inviteCode || '',
      captainId,
      isCaptain: captainId === ctx.actorId,
      userIds,
      members: userIds.length || Number(doc.members || 0),
      expectedMembers: doc.expectedMembers !== undefined ? Number(doc.expectedMembers || 0) : evInfo.members,
      memberNames: isMulti ? userIds.map((uid) => userNameOf.get(uid) || '同学') : [],
    };
  });

  return ok({ interests: mine, entries: joined });
}

// ---------------------------------------------------------------- 学院端

/**
 * 学院报名工作台：每个项目组别的「已报 / 上限 / 待审 / 意向人数」。
 * 只给部长或管理员；学生看不到别院进度。
 */
async function listMeetCollegeEvents(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId) return refused('请先登录');
  if (!liveMeet(ctx)) return refused('运动会不存在或已删除');
  if (!canViewMeet(ctx, ctx.meet)) return refused(ctx.meet.status === MEET_STATUS.DRAFT ? '运动会尚未发布' : '该运动会仅限主办学院查看');
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };

  const resolved = await resolveCollege(ctx, payload);
  if (!resolved.ok) return refused(resolved.message);
  const collegeId = resolved.collegeId;

  const [events, entries, interests, collegeDoc] = await Promise.all([
    listAliveEvents(ctx.repo.forMeet(scope).sportsMeetEvents),
    ctx.repo.forMeet(scope).sportsMeetEntries.list(),
    ctx.repo.forMeet(scope).sportsMeetInterests.list(),
    ctx.repo.colleges.getById(collegeKey(ctx.schoolId, collegeId)),
  ]);
  const collegeName = (collegeDoc && collegeDoc.name) || collegeId;

  const rows = events.map((event) => {
    const mine = entries.filter((row) => row.eventKey === event._id
      && row.collegeId === collegeId && isLiveEntry(row));
    const applicants = interests.filter((doc) => doc.eventKey === event._id
      && doc.collegeId === collegeId && isActiveInterest(doc));
    return {
      eventKey: event._id,
      name: event.name,
      group: event.group,
      entryForm: event.entryForm,
      members: event.members,
      limit: event.perCollegeLimit,
      used: mine.filter((row) => row.status === MEET_ENTRY_STATUS.APPROVED).length,
      pending: mine.filter((row) => row.status === MEET_ENTRY_STATUS.PENDING_REVIEW).length,
      applicants: applicants.length,
      closed: mine.length > 0,
      scored: event.scored,
    };
  });

  const ownCollege = ctx.schoolMember && ctx.schoolMember.collegeId ? ctx.schoolMember.collegeId : '';
  const ownLead = ownCollege && ownCollege === collegeId ? resolved.ownLead : null;
  const canManage = isSchoolOrPlatformAdmin(ctx);
  const canProxy = isCollegeMeet(ctx.meet) ? isSchoolOrPlatformAdmin(ctx) : canPublishMeetResult(ctx);
  const canManageAssistants = isSchoolOrPlatformAdmin(ctx) || isActiveCollegeDirector(ctx, ownLead, collegeId);
  const myLeadScopes = ownLead && ownLead.status === 'active'
    ? (normalizeCollegeLeadScopes(ownLead.scopes) || ['meet'])
    : [];

  return ok({
    collegeId,
    collegeName,
    byAdmin: resolved.byAdmin,
    canProxy,
    canManage,
    canManageAssistants,
    myLeadScopes,
    meetStatus: ctx.meet.status,
    registration: registrationWindow(ctx.meet, ctx.now),
    items: rows,
  });
}

/** 某项目组别的申请人（D14：只能从这里选人） */
async function getMeetApplicantPool(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId) return refused('请先登录');
  if (!liveMeet(ctx)) return refused('运动会不存在或已删除');
  if (!canViewMeet(ctx, ctx.meet)) return refused(ctx.meet.status === MEET_STATUS.DRAFT ? '运动会尚未发布' : '该运动会仅限主办学院查看');
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };

  const event = await loadEvent(ctx.repo.forMeet(scope), ctx, payload.eventKey);
  if (!event.ok) return refused(event.message);

  const resolved = await resolveCollege(ctx, payload);
  if (!resolved.ok) return refused(resolved.message);

  // 只取本项目的意向（2026-10-26 第五轮 B）：报名旺季一届意向数千条，
  // 而这里只要「本项目、本院、还有效」的那几条。
  const interests = (await ctx.repo.forMeet(scope).sportsMeetInterests.listByProject(event.doc._id))
    .filter((doc) => doc.collegeId === resolved.collegeId && isActiveInterest(doc))
    .slice(0, APPLICANT_POOL_MAX);

  // 【为什么不再逐人点读两次】（2026-10-22 第二轮审查 P-5）
  // 原实现 `Promise.all(interests.map(async ...))` 里每人两次 `getById`：
  // 热门项目（800 米、入场式）一个学院几百人报名就是上千次点读，`Promise.all`
  // 只是并发、不减少总量，读配额照付。
  // 现在：账号按这批人**批读**（`users.listByIds`，每 100 个一批），2000 人的学校
  // 从 2N 次降到约 20 次。原先那次全校学籍范围读只为取性别，而学籍文档不写性别
  // （性别按设计只留在平台账号上），已经连同下面的口径一起去掉。
  const userIds = interests.map((doc) => doc.userId);
  const userRows = userIds.length > 0 ? await ctx.repo.users.listByIds(userIds) : [];
  const userById = new Map(userRows.map((user) => [user._id, user]));

  const members = interests.map((doc) => {
    const user = userById.get(doc.userId);
    return {
      userId: doc.userId,
      // 账号姓名在 nickName / realName 上；只读 name 会让整张申请人池都是「未命名」
      name: (user && (user.realName || user.nickName || user.name)) || '未命名',
      // 与提交名单的资格校验同源：性别只认平台账号（'M' / 'F'）。读学籍副本会让
      // 部长看到一个空性别、提交时才被拒。
      gender: (user && user.gender) || '',
    };
  });

  return ok({ collegeId: resolved.collegeId, event: { eventKey: event.doc._id, name: event.doc.name, group: event.doc.group, members: event.doc.members, entryForm: event.doc.entryForm }, items: members });
}

/**
 * 提交一条正式名单（一个项目组别一条）。
 *
 * 入参：`{ eventKey, userIds, collegeId? }`。collegeId 仅管理员代报时使用（D13）。
 */
async function submitMeetCollegeEntry(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId) return refused('请先登录');
  const userIds = Array.isArray(payload.userIds) ? payload.userIds.map((id) => String(id).trim()).filter(Boolean) : [];
  if (userIds.length === 0) return refused('请选择参赛学生');
  if (new Set(userIds).size !== userIds.length) return refused('同一名学生不能重复选择');
  // 人数上限放在最前：它是配置层面的硬边界，先于任何一次数据库读就拒掉，
  // 免得"注定失败"的请求先花掉 3×N 次点读（见 MEET_ENTRY_MAX_MEMBERS）。
  if (userIds.length > MEET_ENTRY_MAX_MEMBERS) {
    return refused(`单条名单最多 ${MEET_ENTRY_MAX_MEMBERS} 人，当前 ${userIds.length} 人：请拆成多条提交，或让各学院分别报名`);
  }

  // 【判权在取数之前】（2026-10-23 第三轮审查 X-5）
  // 下面要按人做候选人快照（每人 3 次读，上限 20 人 ≈ 60 次），而「你是不是这个
  // 学院的部长」只依赖上下文与一条学院部长授权记录。原来这道判断放在事务里，
  // 等于任何登录账号都能先用 60 次读换一句「只有学院部长可以提交正式报名」。
  // 事务内仍会用 fresh 再判一次——这里只是提前拦掉注定失败的请求。
  const earlyCollege = await resolveCollege(ctx, payload);
  if (!earlyCollege.ok) return refused(earlyCollege.message);

  // 先读项目版本再取意向快照，撤回意向、锁单以及名单变化均会推进版本。
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  const preEvent = await loadEvent(ctx.repo.forMeet(scope), ctx, payload.eventKey);
  if (!preEvent.ok) return refused(preEvent.message);
  const snapshot = await registrationSnapshot(ctx, preEvent.doc, userIds);

  // 事务内的写入时间，供事务后的意向回写复用（两处时间必须一致）
  let writtenAt = '';
  const result = await ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const meet = fresh.meet;
    if (!meet || meet.schoolId !== fresh.schoolId || meet.status === MEET_STATUS.DELETED) {
      return refused('运动会不存在或已删除');
    }
    const window = registrationWindow(meet, fresh.now);
    if (!window.open) return refused('当前不在报名时间内');

    const event = await loadEvent(tx, fresh, payload.eventKey);
    if (!event.ok) return refused(event.message);

    if (event.doc.entriesLocked) return refused('该项目已录分或发布，不能新增名单');
    if (event.doc.heatDraw || event.doc.bracket) return refused('该项目已经抽签，请在抽签前完成正式报名');
    if (Number(event.doc.revision || 0) !== Number(preEvent.doc.revision || 0)
      || Number(meet.entriesRevision || 0) !== snapshot.entriesRevision) {
      return refused('报名或意向已变化，请刷新后重试');
    }
    // 学籍/账号资格在事务外批读，事务内只比对校级名册版本锚点（freshMeetContext 已读 fresh.school，零额外读）。
    if (Number((fresh.school && fresh.school.rosterRevision) || 0) !== snapshot.rosterRevision) {
      return refused('名单成员资格已变化，请刷新后重试');
    }
    const resolved = await resolveCollege(fresh, payload);
    if (!resolved.ok) return refused(resolved.message);
    const collegeId = resolved.collegeId;

    // 人数：单人 1 人；多人协作组/队伍必须与创建时设定的人数一致（D39，无替补 D40）。
    // members = 0 表示「人数不限」（入场式展示这类项目），此时只要求至少 1 人。
    const expected = event.doc.entryForm === 'single' ? 1 : Number(event.doc.members || 0);
    if (expected > 0 && userIds.length !== expected) {
      return refused(`该项目每组需 ${expected} 人，当前选了 ${userIds.length} 人`);
    }

    const requiredGender = event.doc.group === 'male' ? GENDER.MALE
      : event.doc.group === 'female' ? GENDER.FEMALE : null;
    // 成员资格：必须本学院在册，且提交过意向（D14／D16）。
    for (const userId of userIds) {
      const member = snapshot.membersByUserId.get(userId);
      const user = snapshot.usersById.get(userId);
      if (!member || member.status !== SCHOOL_MEMBER_STATUS.ACTIVE) return refused('名单包含非本校在册学生');
      if (!user || user.platformStatus !== 'active' || user.primarySchoolId !== fresh.schoolId) {
        return refused('名单包含账号已停用或已转校的学生');
      }
      if (member.collegeId !== collegeId) return refused('名单包含其他学院的学生');
      // 性别属于平台账号，不能用学籍副本或客户端字段替代；混合组不设性别限制。
      if (requiredGender && user.gender !== requiredGender) {
        return refused(`该项目为${event.doc.group === 'male' ? '男子' : '女子'}组，名单包含性别不符或未完善性别的学生`);
      }
      const claim = snapshot.byKey.get(meetClaimKey(fresh.meetId, event.doc._id, userId));
      if (claim?.status === 'active') return refused('名单中有学生已在本项目报名');
      const interest = snapshot.interests.get(userId);
      if (!isPendingOrSelected(interest) || interest.collegeId !== collegeId) {
        return refused('名单中有学生未提交参赛意向或意向学院已变化，不能直接选入');
      }
    }

    // 额度（D29／D32）：used + pending 不能达到上限。
    // perCollegeLimit = 0 表示「不限」，跳过额度判断（展示类项目常常不限队数）。
    const quota = await quotaOf(tx, fresh.meetId, event.doc._id, collegeId);
    const cap = Number(event.doc.perCollegeLimit || 0);
    if (cap > 0 && quota.used + quota.pending >= cap) {
      return refused('本院该项目名额已满');
    }

    // 兼项（D35）：个人项与多人协作组计入个人额度，团体/接力不计
    const countsPersonal = countsTowardPersonalQuota(event.doc.entryForm);
    const counters = new Map();
    if (countsPersonal) {
      const cancelledKeys = snapshot.cancelled;
      const cancelledNow = Array.isArray(meet.cancelledPersonalEvents) ? meet.cancelledPersonalEvents : [];
      if (cancelledNow.length !== cancelledKeys.length
        || cancelledNow.some((key, index) => key !== cancelledKeys[index])) {
        return refused('项目取消状态已变化，请重试报名');
      }
      for (const userId of userIds) {
        const doc = snapshot.byKey.get(meetParticipantCounterKey(fresh.meetId, userId));
        const counter = { personal: Number(doc?.personal || 0), team: Number(doc?.team || 0) };
        counters.set(userId, counter);
        if (counter.personal - (snapshot.cancelledUses.get(userId) || 0) >= PERSONAL_LIMIT) return refused(`名单中有学生已达到个人项目 ${PERSONAL_LIMIT} 项上限`);
      }
    }

    let serial = Math.max(Number(quota.doc && quota.doc.lastSlot || 0), quota.used + quota.pending) + 1;
    let slot = meetEntrySlot(event.doc.entryForm, serial);
    let key = meetEntryKey(fresh.meetId, event.doc._id, collegeId, slot);
    // 序号探测必须有上限：撤回 / 驳回只改状态、不释放 _id，连续被占用的号段
    // 会让这个循环一路探测到事务预算耗尽，报错却是「预算不足」而非真实原因。
    for (let probes = 0; await tx.sportsMeetEntries.getById(key); probes += 1) {
      if (probes >= SLOT_PROBE_MAX) {
        return refused(`本院该项目报名序号已排满（连续 ${SLOT_PROBE_MAX} 个），请联系管理员处理`);
      }
      serial += 1;
      slot = meetEntrySlot(event.doc.entryForm, serial);
      key = meetEntryKey(fresh.meetId, event.doc._id, collegeId, slot);
    }
    const now = toIso(fresh.now);

    const entry = {
      _id: key, // 与主键一致：返回值要能直接拿去审核/撤回，而不是让页面再猜
      schoolId: fresh.schoolId,
      meetId: fresh.meetId,
      eventKey: event.doc._id,
      collegeId,
      slot,
      userIds,
      members: userIds.length,
      status: MEET_ENTRY_STATUS.PENDING_REVIEW,
      submittedBy: fresh.actorId,
      submittedByAdmin: resolved.byAdmin,
      submittedAt: now,
      reviewedBy: '',
      reviewedAt: '',
      rejectReason: '',
      updatedAt: now,
    };
    await touchEvent(tx, event.doc._id, { bumpEntries: true });
    await tx.sportsMeetEntries.set(key, entry);
    await tx.sportsMeetQuotaUsage.set(meetQuotaKey(fresh.meetId, event.doc._id, collegeId), {
      schoolId: fresh.schoolId, meetId: fresh.meetId, eventKey: event.doc._id, collegeId,
      used: quota.used, pending: quota.pending + 1, lastSlot: serial, updatedAt: now,
    });

    for (const userId of userIds) {
      await tx.sportsMeetParticipantClaims.set(meetClaimKey(fresh.meetId, event.doc._id, userId), {
        kind: 'claim',
        schoolId: fresh.schoolId, meetId: fresh.meetId, eventKey: event.doc._id,
        userId, entryKey: key, collegeId, status: 'active', updatedAt: now,
      });
      // 兼项计数只对「计入个人额度」的项目组别维护。
      // 【为什么团体项不再写 team 计数】`team` 这个数**从未被任何地方读取**
      // （只有 personal 参与 PERSONAL_LIMIT 判定），却是每人 2 个事务操作，
      // 正好把 10~20 人的团体名单顶出预算。团体人数看 entry.userIds 即可。
      if (countsPersonal) {
        const counter = counters.get(userId);
        await tx.sportsMeetParticipantClaims.set(meetParticipantCounterKey(fresh.meetId, userId), {
          kind: 'counter',
          schoolId: fresh.schoolId, meetId: fresh.meetId, userId,
          personal: counter.personal + 1,
          team: counter.team,
          updatedAt: now,
        });
      }
    }

    // 正式名单也要落学院范围：代报路径下部长可能没交过意向，
    // 只靠意向 Hook 会漏掉「第一个动作就是提交名单」的学院。
    await touchCollegeScope(tx, {
      schoolId: fresh.schoolId, meetId: fresh.meetId, collegeId, now,
    });

    writtenAt = now;
    return ok({ entry, collegeId, byAdmin: resolved.byAdmin });
  });

  // 意向转「已选入」：展示态，独立事务、失败不回滚（见 markInterestsSelected）。
  if (result && result.ok && result.data && result.data.entry) {
    const applied = result.data;
    try {
      await markInterestsSelected(ctx, applied.entry.eventKey, userIds, applied.entry._id, writtenAt);
    } catch (err) {
      // 有意忽略：claim 已占用，名单事实成立；意向状态只影响申请人池的展示。
      console.warn('[meet] 意向状态回写失败', err && (err.message || err));
    }
    return ok({ entry: applied.entry, collegeId: applied.collegeId, byAdmin: applied.byAdmin });
  }
  return result;
}

/** 撤回/取消一条名单（截止前部长可改，D26；截止后需管理员窗口，D27） */
async function withdrawMeetCollegeEntry(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');

  let released = null;
  const result = await ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const key = String(payload.entryKey || '').trim();
    if (!key) return refused('请指定要撤回的名单');
    const entry = await tx.sportsMeetEntries.getById(key);
    if (!entry || entry.meetId !== fresh.meetId || entry.schoolId !== fresh.schoolId) {
      return refused('名单不存在或不属于本届运动会');
    }
    if (!isLiveEntry(entry)) return refused('该名单已撤回或驳回');

    // 抽签之后正式名单已进入赛程，撤回会让签表与名单脱节；与提交侧同一道闸。
    const event = await tx.sportsMeetEvents.getById(entry.eventKey);
    if (!event || event.status === 'deleted') return refused('该项目已取消');
    if (event.entriesLocked && entry.status === MEET_ENTRY_STATUS.APPROVED) return refused('该项目已录分或发布，不能撤回正式名单');
    if (event.heatDraw || event.bracket) return refused('该项目已抽签，名单不能再撤回');

    const resolved = await resolveCollege(fresh, { collegeId: entry.collegeId });
    if (!resolved.ok) return refused(resolved.message);
    if (resolved.collegeId !== entry.collegeId) return refused('只能撤回本学院的名单');

    const meet = fresh.meet;
    if (isCollegeMeet(meet) && (entry.selfRegistered || meetRegistrationModeOf(meet) !== MEET_REGISTRATION_MODE.COLLEGE_LEAD)) {
      if (!canManageMeet(fresh)) {
        return refused('只有主办学院办赛管理员或校级管理员可以撤回自助报名名单');
      }
    }
    const window = registrationWindow(meet, fresh.now);
    if (!window.open) return refused('当前不在报名时间内');

    released = { entryKey: entry._id, eventKey: entry.eventKey, userIds: Array.isArray(entry.userIds) ? [...entry.userIds] : [] };
    await releaseEntry(tx, fresh, entry, MEET_ENTRY_STATUS.WITHDRAWN);
    return ok({ entryKey: key });
  });
  if (released && result && result.ok) {
    try {
      await markInterestsPending(ctx, released.eventKey, released.userIds, released.entryKey, toIso(ctx.now));
    } catch (err) {
      // 名单与名额已释放；意向只是申请人池的展示态，失败不回滚（见 markInterestsPending）
      console.warn('[meet] 意向状态回写失败', err && (err.message || err));
    }
  }
  return result;
}

/**
 * 释放一条名单占用的额度、声明与兼项计数。
 * 撤回与驳回共用一份逻辑：两处各写一遍必然漏掉其中一项（最常见是漏减 personal）。
 *
 * 【意向状态不在这里写】（2026-11-23 第 23 轮复验）
 * 20 人「多人协作组」逐人读写意向会让本事务越过 100 次预算；意向是展示态，
 * 由调用方在主事务提交后走 `markInterestsPending` 分批回写。这里的额度、
 * 声明与计数仍是原子事实。
 */
async function releaseEntry(tx, ctx, entry, nextStatus, extra = null) {
  const userIds = entry.userIds || [];
  const quota = await quotaOf(tx, ctx.meetId, entry.eventKey, entry.collegeId);
  const event = await tx.sportsMeetEvents.getById(entry.eventKey);
  const personal = event ? countsTowardPersonalQuota(event.entryForm) : true;
  const counters = new Map();
  if (personal || entry.selfRegistered) {
    for (const userId of userIds) counters.set(userId, await counterOf(tx, ctx.meetId, userId));
  }

  await touchEvent(tx, entry.eventKey, { bumpEntries: true });
  const now = toIso(ctx.now);
  await tx.sportsMeetEntries.set(entry._id, {
    ...entry, status: nextStatus, ...(extra || {}), updatedAt: now,
  });

  const wasApproved = entry.status === MEET_ENTRY_STATUS.APPROVED;
  await tx.sportsMeetQuotaUsage.set(meetQuotaKey(ctx.meetId, entry.eventKey, entry.collegeId), {
    schoolId: ctx.schoolId, meetId: ctx.meetId, eventKey: entry.eventKey, collegeId: entry.collegeId,
    lastSlot: Number(quota.doc && quota.doc.lastSlot || 0),
    used: Math.max(0, quota.used - (wasApproved ? 1 : 0)),
    pending: Math.max(0, quota.pending - (wasApproved ? 0 : 1)),
    updatedAt: now,
  });

  for (const userId of userIds) {
    await tx.sportsMeetParticipantClaims.set(meetClaimKey(ctx.meetId, entry.eventKey, userId), {
      kind: 'claim', schoolId: ctx.schoolId, meetId: ctx.meetId, eventKey: entry.eventKey,
      userId, entryKey: entry._id, collegeId: entry.collegeId, status: 'released', updatedAt: now,
    });
    if (personal || entry.selfRegistered) {
      const counter = counters.get(userId);
      const nextPersonal = Math.max(0, counter.personal - (personal ? 1 : 0));
      const nextTeam = Math.max(0, counter.team - (personal ? 0 : 1));
      await tx.sportsMeetParticipantClaims.set(meetParticipantCounterKey(ctx.meetId, userId), {
        kind: 'counter', schoolId: ctx.schoolId, meetId: ctx.meetId, userId,
        personal: nextPersonal,
        team: nextTeam,
        ...(counter.unitId ? { unitId: nextPersonal + nextTeam > 0 ? counter.unitId : '' } : {}),
        updatedAt: now,
      });
    }
  }
}

// ---------------------------------------------------------------- 管理员端

/** 审核：通过则 pending→used；驳回则释放（D21／D26／B5） */
async function reviewMeetEntry(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  const decision = String(payload.decision || '');
  if (!['approve', 'reject'].includes(decision)) return refused('请选择通过或驳回');

  let released = null;
  const result = await ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以审核名单');
    if (!fresh.meet || ['deleted','finished'].includes(fresh.meet.status)) return refused('运动会已结束或不存在，不能审核名单');

    const key = String(payload.entryKey || '').trim();
    const entry = await tx.sportsMeetEntries.getById(key);
    if (!entry || entry.meetId !== fresh.meetId || entry.schoolId !== fresh.schoolId) {
      return refused('名单不存在或不属于本届运动会');
    }
    if (entry.status !== MEET_ENTRY_STATUS.PENDING_REVIEW) return refused('该名单不在待审核状态');
    const liveEvent = await loadEvent(tx, fresh, entry.eventKey);
    if (!liveEvent.ok) return refused(liveEvent.message);
    if (decision === 'approve' && (liveEvent.doc.entriesLocked || liveEvent.doc.heatDraw || liveEvent.doc.bracket)) {
      return refused('项目名单已锁定，不能再通过报名');
    }

    const now = toIso(fresh.now);
    if (decision === 'reject') {
      released = { entryKey: entry._id, eventKey: entry.eventKey, userIds: Array.isArray(entry.userIds) ? [...entry.userIds] : [] };
      await releaseEntry(tx, fresh, entry, MEET_ENTRY_STATUS.REJECTED, {
        rejectReason: String(payload.reason || '').slice(0, 100),
        reviewedBy: fresh.actorId,
        reviewedAt: now,
      });
      return ok({ entryKey: key, status: MEET_ENTRY_STATUS.REJECTED });
    }

    await touchEvent(tx, entry.eventKey, { bumpEntries: true });
    const quota = await quotaOf(tx, fresh.meetId, entry.eventKey, entry.collegeId);
    await tx.sportsMeetQuotaUsage.set(meetQuotaKey(fresh.meetId, entry.eventKey, entry.collegeId), {
      schoolId: fresh.schoolId, meetId: fresh.meetId, eventKey: entry.eventKey, collegeId: entry.collegeId,
      lastSlot: Number(quota.doc && quota.doc.lastSlot || 0),
      used: quota.used + 1, pending: Math.max(0, quota.pending - 1), updatedAt: now,
    });
    await tx.sportsMeetEntries.set(key, {
      ...entry, status: MEET_ENTRY_STATUS.APPROVED, reviewedBy: fresh.actorId, reviewedAt: now, updatedAt: now,
    });
    return ok({ entryKey: key, status: MEET_ENTRY_STATUS.APPROVED });
  });
  if (released && result && result.ok) {
    try {
      await markInterestsPending(ctx, released.eventKey, released.userIds, released.entryKey, toIso(ctx.now));
    } catch (err) {
      // 名单与名额已释放；意向只是申请人池的展示态，失败不回滚（见 markInterestsPending）
      console.warn('[meet] 意向状态回写失败', err && (err.message || err));
    }
  }
  return result;
}

/** 管理员开补报窗口（D27）：覆盖报名时间判断，仍由部长提交 */
async function openMeetLateWindow(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  const openAt = String(payload.openAt || '').trim();
  const closeAt = String(payload.closeAt || '').trim();
  if (!openAt || !closeAt) return refused('请填写补报窗口的开始与结束时间');
  if (!Number.isFinite(parseMeetTime(openAt)) || !Number.isFinite(parseMeetTime(closeAt))) return refused('请填写有效的补报开始与结束时间');
  if (parseMeetTime(closeAt) <= parseMeetTime(openAt)) return refused('补报结束必须晚于开始');

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以开放补报');
    const meet = fresh.meet;
    if (!meet || meet.status === MEET_STATUS.DELETED) return refused('运动会不存在或已删除');
    if (meet.status === MEET_STATUS.DRAFT) return refused('运动会尚未发布报名，不能开放补报');
    if (meet.status === MEET_STATUS.FINISHED || meet.status === MEET_STATUS.ARCHIVED) {
      return refused('运动会已结束，不能开放补报');
    }

    const now = toIso(fresh.now);
    await tx.sportsMeets.set(fresh.meetId, {
      ...meet, lateWindow: { openAt, closeAt, openedBy: fresh.actorId, openedAt: now }, updatedAt: now,
    });
    return ok({ lateWindow: { openAt, closeAt } });
  });
}

/** 名单列表：管理员看全届进度；部长只看本院 */
async function listMeetEntries(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId) return refused('请先登录');
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  if (!liveMeet(ctx)) return refused('运动会不存在或已删除');
  if (!canViewMeet(ctx, ctx.meet)) return refused(ctx.meet.status === MEET_STATUS.DRAFT ? '运动会尚未发布' : '该运动会仅限主办学院查看');
  const isAdmin = canManageMeet(ctx);
  if (!isAdmin) {
    const resolved = await resolveCollege(ctx, payload);
    if (!resolved.ok) {
      return refused(canPublishMeetResult(ctx) && !payload.collegeId ? '请指定要查看的学院' : resolved.message);
    }
    payload = { ...payload, collegeId: resolved.collegeId };
  }
  const collegeId = isAdmin ? String(payload.collegeId || '').trim() : payload.collegeId;

  const [entries, events, meetColleges] = await Promise.all([
    ctx.repo.forMeet(scope).sportsMeetEntries.list(),
    listAliveEvents(ctx.repo.forMeet(scope).sportsMeetEvents),
    ctx.repo.forMeet(scope).sportsMeetColleges.list(),
  ]);
  const eventOf = new Map(events.map((doc) => [doc._id, doc]));
  const unitNameOf = new Map((meetColleges || [])
    .filter((doc) => doc && doc.schoolId === ctx.schoolId && doc.collegeId)
    .map((doc) => [doc.collegeId, doc.name || doc.collegeId]));

  const items = entries
    .filter((doc) => eventOf.has(doc.eventKey) && (!collegeId || doc.collegeId === collegeId))
    .filter((doc) => doc.kind !== 'forming'
      && doc.status !== MEET_ENTRY_STATUS.FORMING
      && doc.status !== MEET_ENTRY_STATUS.SUBMITTED
      && doc.status !== MEET_ENTRY_STATUS.WITHDRAWN)
    .map((doc) => {
      const event = eventOf.get(doc.eventKey);
      return {
        entryKey: doc._id,
        eventKey: doc.eventKey,
        name: event ? event.name : '',
        group: event ? event.group : '',
        collegeId: doc.collegeId,
        collegeName: unitNameOf.get(doc.collegeId) || doc.collegeId,
        slot: doc.slot,
        userIds: doc.userIds,
        members: doc.members,
        status: doc.status,
        submittedByAdmin: Boolean(doc.submittedByAdmin),
        submittedAt: doc.submittedAt,
      };
    });

  // 名单可能上百条（一个学院一届的全部项目），按页返回并明确 hasMore，
  // 页面不必靠数组长度猜「是不是被截断了」。
  const total = items.length;
  const offset = Math.max(0, Number(payload.offset) || 0);
  // 默认 500 保持「一次能看全」的旧行为；超过时靠 hasMore 续读。
  const limit = Math.min(500, Math.max(1, Number(payload.limit) || 500));
  const page = items.slice(offset, offset + limit);
  const hasMore = offset + page.length < total;
  return ok({ total, offset, limit, hasMore, nextOffset: hasMore ? offset + page.length : null, items: page });
}

/** 事务内校验单人/全员自助报名资格与版本快照（供单人报名与组队转正共用）。 */
function checkSelfMembersAgainstSnapshot({ fresh, meet, eventDoc, snapshot, userIds, unitId, unitMode, countsPersonal }) {
  const requiredGender = eventDoc.group === 'male' ? GENDER.MALE
    : eventDoc.group === 'female' ? GENDER.FEMALE : null;
  const counters = new Map();
  for (const userId of userIds) {
    const member = snapshot.membersByUserId.get(userId);
    const user = snapshot.usersById.get(userId);
    if (!member || member.status !== SCHOOL_MEMBER_STATUS.ACTIVE) return { ok: false, message: '名单包含非本校在册学生' };
    if (!user || user.platformStatus !== 'active' || user.primarySchoolId !== fresh.schoolId) {
      return { ok: false, message: '名单包含账号已停用或已转校的学生' };
    }
    if (member.collegeId !== meet.hostCollegeId) return { ok: false, message: '仅主办学院成员可报名本院运动会' };
    if (requiredGender && user.gender !== requiredGender) {
      return { ok: false, message: `该项目为${eventDoc.group === 'male' ? '男子' : '女子'}组，性别不符或尚未完善性别` };
    }
    const claim = snapshot.byKey.get(meetClaimKey(fresh.meetId, eventDoc._id, userId));
    if (claim?.status === 'active') return { ok: false, message: '你或队友已报名本项目' };

    const doc = snapshot.byKey.get(meetParticipantCounterKey(fresh.meetId, userId));
    const counter = {
      personal: Number(doc?.personal || 0),
      team: Number(doc?.team || 0),
      unitId: (doc && doc.unitId) || '',
    };
    if (unitMode === MEET_UNIT_MODE.CUSTOM && counter.personal + counter.team > 0 && counter.unitId && counter.unitId !== unitId) {
      return { ok: false, message: '名单中有学生在本届运动会已代表其他班级/分队报名，不能跨单位参赛' };
    }
    counters.set(userId, counter);
  }
  if (countsPersonal) {
    const cancelledKeys = snapshot.cancelled;
    const cancelledNow = Array.isArray(meet.cancelledPersonalEvents) ? meet.cancelledPersonalEvents : [];
    if (cancelledNow.length !== cancelledKeys.length
      || cancelledNow.some((k, idx) => k !== cancelledKeys[idx])) {
      return { ok: false, message: '项目取消状态已变化，请重试报名' };
    }
    for (const userId of userIds) {
      const counter = counters.get(userId);
      if (counter.personal - (snapshot.cancelledUses.get(userId) || 0) >= PERSONAL_LIMIT) {
        return { ok: false, message: `名单中有学生已达到个人项目 ${PERSONAL_LIMIT} 项上限` };
      }
    }
  }
  return { ok: true, counters };
}

/** 事务内统一提交自助报名单（单人直报与组队转正共用，严格先读后写）。 */
async function commitSelfEntryInTx({
  tx, fresh, meet, eventDoc, preEventRevision, snapshot, userIds, unitId, captainId,
  formDocToFinalize = null,
}) {
  const regMode = meetRegistrationModeOf(meet);
  const unitMode = meetUnitModeOf(meet);
  if (eventDoc.entriesLocked) return refused('该项目已录分或发布，不能新增报名');
  if (eventDoc.heatDraw || eventDoc.bracket) return refused('该项目已经抽签，报名已截止');
  if (Number(eventDoc.revision || 0) !== Number(preEventRevision || 0)
    || Number(meet.entriesRevision || 0) !== snapshot.entriesRevision) {
    return refused('报名状态已变化，请刷新后重试');
  }
  if (Number((fresh.school && fresh.school.rosterRevision) || 0) !== snapshot.rosterRevision) {
    return refused('名单成员资格已变化，请刷新后重试');
  }

  let resolvedUnitId = meet.hostCollegeId;
  if (unitMode === MEET_UNIT_MODE.CUSTOM) {
    resolvedUnitId = String(unitId || '').trim();
    if (!resolvedUnitId) return refused('请选择所属班级/分队');
    if (resolvedUnitId.includes(':')) return refused('所选班级/分队编号无效');
    const unitDoc = await tx.sportsMeetColleges.getById(meetCollegeKey(fresh.meetId, resolvedUnitId));
    if (!unitDoc || unitDoc.schoolId !== fresh.schoolId || unitDoc.meetId !== fresh.meetId || unitDoc.active === false) {
      return refused('所选班级/分队不存在或已停用');
    }
  }

  const countsPersonal = countsTowardPersonalQuota(eventDoc.entryForm);
  const memberCheck = checkSelfMembersAgainstSnapshot({
    fresh, meet, eventDoc, snapshot, userIds, unitId: resolvedUnitId, unitMode, countsPersonal,
  });
  if (!memberCheck.ok) return refused(memberCheck.message);
  const counters = memberCheck.counters;

  const quota = await quotaOf(tx, fresh.meetId, eventDoc._id, resolvedUnitId);
  const cap = Number(eventDoc.perCollegeLimit || 0);
  if (cap > 0 && quota.used + quota.pending >= cap) {
    return refused('该单位本项目名额已满');
  }

  // 在任何 sportsMeetEntries 写入前完成 slot 探测（云开发事务同集合先读后写）。
  let serial = Math.max(Number(quota.doc && quota.doc.lastSlot || 0), quota.used + quota.pending) + 1;
  let slot = meetEntrySlot(eventDoc.entryForm, serial);
  let key = meetEntryKey(fresh.meetId, eventDoc._id, resolvedUnitId, slot);
  for (let probes = 0; await tx.sportsMeetEntries.getById(key); probes += 1) {
    if (probes >= SLOT_PROBE_MAX) {
      return refused(`该单位本项目报名序号已排满（连续 ${SLOT_PROBE_MAX} 个），请联系主办方处理`);
    }
    serial += 1;
    slot = meetEntrySlot(eventDoc.entryForm, serial);
    key = meetEntryKey(fresh.meetId, eventDoc._id, resolvedUnitId, slot);
  }

  const now = toIso(fresh.now);
  const directApproved = regMode === MEET_REGISTRATION_MODE.SELF_DIRECT;
  const ownerId = captainId || fresh.actorId;
  const entry = {
    _id: key,
    schoolId: fresh.schoolId,
    meetId: fresh.meetId,
    eventKey: eventDoc._id,
    collegeId: resolvedUnitId,
    hostCollegeId: meet.hostCollegeId,
    slot,
    userIds,
    members: userIds.length,
    status: directApproved ? MEET_ENTRY_STATUS.APPROVED : MEET_ENTRY_STATUS.PENDING_REVIEW,
    selfRegistered: true,
    captainId: ownerId,
    submittedBy: ownerId,
    submittedByAdmin: false,
    submittedAt: now,
    reviewedBy: directApproved ? 'self_direct' : '',
    reviewedAt: directApproved ? now : '',
    rejectReason: '',
    ...(formDocToFinalize ? { inviteCode: formDocToFinalize.doc.inviteCode || '', formKey: formDocToFinalize.key } : {}),
    updatedAt: now,
  };

  await touchEvent(tx, eventDoc._id, { bumpEntries: true });
  if (formDocToFinalize) {
    await tx.sportsMeetEntries.set(formDocToFinalize.key, {
      ...formDocToFinalize.doc,
      userIds,
      members: userIds.length,
      status: MEET_ENTRY_STATUS.SUBMITTED,
      entryKey: key,
      submittedAt: now,
      updatedAt: now,
    });
  }
  await tx.sportsMeetEntries.set(key, entry);
  await tx.sportsMeetQuotaUsage.set(meetQuotaKey(fresh.meetId, eventDoc._id, resolvedUnitId), {
    schoolId: fresh.schoolId, meetId: fresh.meetId, eventKey: eventDoc._id, collegeId: resolvedUnitId,
    used: quota.used + (directApproved ? 1 : 0),
    pending: quota.pending + (directApproved ? 0 : 1),
    lastSlot: serial,
    updatedAt: now,
  });
  for (const userId of userIds) {
    await tx.sportsMeetParticipantClaims.set(meetClaimKey(fresh.meetId, eventDoc._id, userId), {
      kind: 'claim', schoolId: fresh.schoolId, meetId: fresh.meetId, eventKey: eventDoc._id,
      userId, entryKey: key, collegeId: resolvedUnitId, status: 'active', updatedAt: now,
    });
    if (countsPersonal || unitMode === MEET_UNIT_MODE.CUSTOM) {
      const counter = counters.get(userId);
      await tx.sportsMeetParticipantClaims.set(meetParticipantCounterKey(fresh.meetId, userId), {
        kind: 'counter', schoolId: fresh.schoolId, meetId: fresh.meetId, userId,
        personal: counter.personal + (countsPersonal ? 1 : 0),
        team: counter.team + (countsPersonal ? 0 : 1),
        ...(unitMode === MEET_UNIT_MODE.CUSTOM ? { unitId: resolvedUnitId } : (counter.unitId ? { unitId: counter.unitId } : {})),
        updatedAt: now,
      });
    }
  }
  if (unitMode === MEET_UNIT_MODE.NONE) {
    await touchCollegeScope(tx, {
      schoolId: fresh.schoolId, meetId: fresh.meetId, collegeId: resolvedUnitId, now,
    });
  }
  return ok({ entry, unitId: resolvedUnitId, directApproved });
}

/** 学生在院级运动会上自助报名（self_direct 直接生效 / self_review 进入待审）。 */
async function submitMeetSelfEntry(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId || !ctx.actorId) return refused('请先登录');
  if (!isLocalActiveMember(ctx)) return refused('请先完善本校在册身份后再报名');
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  const preMeet = ctx.meet || await ctx.repo.sportsMeets.getById(ctx.meetId);
  if (!preMeet || preMeet.schoolId !== ctx.schoolId || preMeet.status === MEET_STATUS.DELETED) {
    return refused('运动会不存在或已删除');
  }
  if (!isCollegeMeet(preMeet)) return refused('校级运动会请先提交参赛意向，由学院统一选拔');
  const preMode = meetRegistrationModeOf(preMeet);
  if (preMode === MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
    return refused('本院运动会采用统一选拔，请先提交参赛意向');
  }
  if (!ctx.schoolMember.collegeId || ctx.schoolMember.collegeId !== preMeet.hostCollegeId) {
    return refused('仅主办学院成员可报名本院运动会');
  }

  const preEvent = await loadEvent(ctx.repo.forMeet(scope), ctx, payload.eventKey);
  if (!preEvent.ok) return refused(preEvent.message);
  const userIds = preEvent.doc.entryForm === 'single'
    ? [ctx.actorId]
    : [...new Set([
      ctx.actorId,
      ...(Array.isArray(payload.teammateIds) ? payload.teammateIds.map((id) => String(id).trim()).filter(Boolean) : []),
    ])];
  if (userIds.length > MEET_ENTRY_MAX_MEMBERS) {
    return refused(`单条名单最多 ${MEET_ENTRY_MAX_MEMBERS} 人`);
  }
  const snapshot = await registrationSnapshot(ctx, preEvent.doc, userIds);

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const meet = fresh.meet;
    if (!meet || meet.schoolId !== fresh.schoolId || meet.status === MEET_STATUS.DELETED) {
      return refused('运动会不存在或已删除');
    }
    if (!isCollegeMeet(meet)) return refused('校级运动会请走参赛意向流程');
    const regMode = meetRegistrationModeOf(meet);
    if (regMode === MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
      return refused('本院运动会采用统一选拔，请先提交参赛意向');
    }
    if (!registrationWindow(meet, fresh.now).open) return refused('当前不在报名时间内');
    if (!isLocalActiveMember(fresh) || fresh.schoolMember.collegeId !== meet.hostCollegeId) {
      return refused('仅主办学院成员可报名本院运动会');
    }

    const event = await loadEvent(tx, fresh, payload.eventKey);
    if (!event.ok) return refused(event.message);
    const expected = event.doc.entryForm === 'single' ? 1 : Number(event.doc.members || 0);
    if (event.doc.entryForm !== 'single' && userIds.some((id) => id !== fresh.actorId) && !canManageMeet(fresh)) {
      return refused('多人/接力项目请先点击「发起组队」并邀请队友加入');
    }
    if (expected > 0 && userIds.length !== expected) {
      return refused(`该项目每组需 ${expected} 人，当前选了 ${userIds.length} 人`);
    }

    return commitSelfEntryInTx({
      tx, fresh, meet, eventDoc: event.doc, preEventRevision: preEvent.doc.revision,
      snapshot, userIds, unitId: payload.unitId, captainId: fresh.actorId,
    });
  });
}

/** 构造前端可直接渲染的组队视图（脱敏姓名）。 */
function buildSelfTeamView(formDoc, { eventDoc = null, unitName = '', usersById = new Map(), viewerId = '' } = {}) {
  const userIds = Array.isArray(formDoc.userIds) ? formDoc.userIds : [];
  const captainId = formDoc.captainId || formDoc.submittedBy || '';
  return {
    entryKey: formDoc._id,
    inviteCode: formDoc.inviteCode || '',
    eventKey: formDoc.eventKey,
    eventName: eventDoc ? eventDoc.name : '',
    group: eventDoc ? eventDoc.group : '',
    entryForm: eventDoc ? eventDoc.entryForm : 'group',
    expectedMembers: formDoc.expectedMembers !== undefined ? Number(formDoc.expectedMembers || 0) : Number(eventDoc?.members || 0),
    maxMembers: MEET_ENTRY_MAX_MEMBERS,
    unitId: formDoc.collegeId,
    unitName,
    status: formDoc.status,
    submittedEntryKey: formDoc.entryKey || '',
    captainId,
    isCaptain: Boolean(viewerId && captainId === viewerId),
    joined: Boolean(viewerId && userIds.includes(viewerId)),
    members: userIds.map((uid) => ({
      userId: uid,
      name: displayMemberName(usersById.get(uid)),
      isCaptain: uid === captainId,
    })),
  };
}

/** 学生发起院级运动会自助多人组队（forming 阶段不占正式名额、不扣个人额度）。 */
async function createMeetSelfTeam(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId || !ctx.actorId) return refused('请先登录');
  if (!isLocalActiveMember(ctx)) return refused('请先完善本校在册身份后再组队');
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  const preMeet = ctx.meet || await ctx.repo.sportsMeets.getById(ctx.meetId);
  if (!preMeet || preMeet.schoolId !== ctx.schoolId || preMeet.status === MEET_STATUS.DELETED) {
    return refused('运动会不存在或已删除');
  }
  if (!isCollegeMeet(preMeet)) return refused('校级运动会请先提交参赛意向，由学院统一选拔');
  if (meetRegistrationModeOf(preMeet) === MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
    return refused('本院运动会采用统一选拔，请先提交参赛意向');
  }
  if (!ctx.schoolMember.collegeId || ctx.schoolMember.collegeId !== preMeet.hostCollegeId) {
    return refused('仅主办学院成员可报名本院运动会');
  }

  const scoped = ctx.repo.forMeet(scope);
  const [preEvent, preMine] = await Promise.all([
    loadEvent(scoped, ctx, payload.eventKey),
    scoped.sportsMeetEntries.listByUser(ctx.actorId),
  ]);
  if (!preEvent.ok) return refused(preEvent.message);
  if (preEvent.doc.entryForm === 'single') return refused('单人项目请直接点击「立即报名」');
  if ((preMine || []).some((doc) => isFormingDoc(doc) && doc.eventKey === preEvent.doc._id)) {
    return refused('你已在该项目的组队中，请直接查看或先退出');
  }

  const snapshot = await registrationSnapshot(ctx, preEvent.doc, [ctx.actorId]);

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const meet = fresh.meet;
    if (!meet || meet.schoolId !== fresh.schoolId || meet.status === MEET_STATUS.DELETED) {
      return refused('运动会不存在或已删除');
    }
    if (!isCollegeMeet(meet) || meetRegistrationModeOf(meet) === MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
      return refused('当前运动会不支持自助组队');
    }
    if (!registrationWindow(meet, fresh.now).open) return refused('当前不在报名时间内');
    if (!isLocalActiveMember(fresh) || fresh.schoolMember.collegeId !== meet.hostCollegeId) {
      return refused('仅主办学院成员可报名本院运动会');
    }

    const event = await loadEvent(tx, fresh, payload.eventKey);
    if (!event.ok) return refused(event.message);
    if (event.doc.entryForm === 'single') return refused('单人项目请直接点击「立即报名」');
    if (event.doc.entriesLocked) return refused('该项目已录分或发布，不能发起组队');
    if (event.doc.heatDraw || event.doc.bracket) return refused('该项目已经抽签，报名已截止');

    const unitMode = meetUnitModeOf(meet);
    let unitId = meet.hostCollegeId;
    let unitName = '';
    if (unitMode === MEET_UNIT_MODE.CUSTOM) {
      unitId = String(payload.unitId || '').trim();
      if (!unitId) return refused('请选择所属班级/分队');
      if (unitId.includes(':')) return refused('所选班级/分队编号无效');
      const unitDoc = await tx.sportsMeetColleges.getById(meetCollegeKey(fresh.meetId, unitId));
      if (!unitDoc || unitDoc.schoolId !== fresh.schoolId || unitDoc.meetId !== fresh.meetId || unitDoc.active === false) {
        return refused('所选班级/分队不存在或已停用');
      }
      unitName = unitDoc.name || unitId;
    }

    const countsPersonal = countsTowardPersonalQuota(event.doc.entryForm);
    const check = checkSelfMembersAgainstSnapshot({
      fresh, meet, eventDoc: event.doc, snapshot, userIds: [fresh.actorId], unitId, unitMode, countsPersonal,
    });
    if (!check.ok) return refused(check.message);

    const quota = await quotaOf(tx, fresh.meetId, event.doc._id, unitId);
    const cap = Number(event.doc.perCollegeLimit || 0);
    if (cap > 0 && quota.used + quota.pending >= cap) {
      return refused('该单位本项目名额已满');
    }

    let code = '';
    let formKey = '';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateMeetInviteCode();
      const key = meetSelfTeamKey(fresh.meetId, candidate);
      if (!(await tx.sportsMeetEntries.getById(key))) {
        code = candidate;
        formKey = key;
        break;
      }
    }
    if (!code) return refused('组队码生成繁忙，请重试');

    const now = toIso(fresh.now);
    const formDoc = {
      _id: formKey,
      kind: 'forming',
      schoolId: fresh.schoolId,
      meetId: fresh.meetId,
      eventKey: event.doc._id,
      collegeId: unitId,
      hostCollegeId: meet.hostCollegeId,
      inviteCode: code,
      captainId: fresh.actorId,
      submittedBy: fresh.actorId,
      selfRegistered: true,
      userIds: [fresh.actorId],
      members: 1,
      expectedMembers: Number(event.doc.members || 0),
      status: MEET_ENTRY_STATUS.FORMING,
      createdAt: now,
      updatedAt: now,
    };
    await tx.sportsMeetEntries.set(formKey, formDoc);

    const usersById = snapshot.usersById;
    return ok({
      entryKey: formKey,
      inviteCode: code,
      unitId,
      team: buildSelfTeamView(formDoc, {
        eventDoc: event.doc, unitName, usersById, viewerId: fresh.actorId,
      }),
    });
  });
}

/** 按 6 位组队码读取组队信息（供转发卡片点开与手输码加入确认）。 */
async function getMeetSelfTeam(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId || !ctx.actorId) return refused('请先登录');
  if (!liveMeet(ctx)) return refused('运动会不存在或已删除');
  if (!canViewMeet(ctx, ctx.meet)) return refused('该院级运动会仅限主办学院成员查看');
  const isHostMember = isLocalActiveMember(ctx) && ctx.schoolMember.collegeId === ctx.meet.hostCollegeId;
  if (!isHostMember && !canManageMeet(ctx)) return refused('仅主办学院成员可查看该组队');

  const code = normalizeMeetInviteCode(payload.inviteCode);
  if (!code) return refused('请输入有效的 6 位组队码');
  const scoped = ctx.repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId });
  const formDoc = await scoped.sportsMeetEntries.getById(meetSelfTeamKey(ctx.meetId, code));
  if (!formDoc || formDoc.schoolId !== ctx.schoolId || formDoc.meetId !== ctx.meetId || formDoc.kind !== 'forming') {
    return refused('组队码无效或队伍不存在');
  }

  const [eventDoc, unitDoc, users] = await Promise.all([
    scoped.sportsMeetEvents.getById(formDoc.eventKey),
    meetUnitModeOf(ctx.meet) === MEET_UNIT_MODE.CUSTOM
      ? scoped.sportsMeetColleges.getById(meetCollegeKey(ctx.meetId, formDoc.collegeId))
      : Promise.resolve(null),
    ctx.repo.users.listByIds(formDoc.userIds || []),
  ]);
  const usersById = new Map((users || []).map((user) => [user._id, user]));
  return ok({
    team: buildSelfTeamView(formDoc, {
      eventDoc,
      unitName: (unitDoc && unitDoc.name) || '',
      usersById,
      viewerId: ctx.actorId,
    }),
  });
}

/** 队友通过 6 位组队码加入；固定人数凑齐时同事务自动转正提交报名。 */
async function joinMeetSelfTeam(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId || !ctx.actorId) return refused('请先登录');
  if (!isLocalActiveMember(ctx)) return refused('请先完善本校在册身份后再加入组队');
  const code = normalizeMeetInviteCode(payload.inviteCode);
  if (!code) return refused('请输入有效的 6 位组队码');

  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  const preMeet = ctx.meet || await ctx.repo.sportsMeets.getById(ctx.meetId);
  if (!preMeet || preMeet.schoolId !== ctx.schoolId || preMeet.status === MEET_STATUS.DELETED) {
    return refused('运动会不存在或已删除');
  }
  if (!isCollegeMeet(preMeet) || meetRegistrationModeOf(preMeet) === MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
    return refused('当前运动会不支持自助组队');
  }
  if (!ctx.schoolMember.collegeId || ctx.schoolMember.collegeId !== preMeet.hostCollegeId) {
    return refused('仅主办学院成员可加入本院组队');
  }

  const scoped = ctx.repo.forMeet(scope);
  const formKey = meetSelfTeamKey(ctx.meetId, code);
  const [preForm, preMine] = await Promise.all([
    scoped.sportsMeetEntries.getById(formKey),
    scoped.sportsMeetEntries.listByUser(ctx.actorId),
  ]);
  if (!preForm || preForm.schoolId !== ctx.schoolId || preForm.meetId !== ctx.meetId || preForm.kind !== 'forming') {
    return refused('组队码无效或队伍不存在');
  }
  if (preForm.status === MEET_ENTRY_STATUS.SUBMITTED) return refused('该队伍已完成报名');
  if (preForm.status !== MEET_ENTRY_STATUS.FORMING) return refused('该组队已解散或失效');
  const preUserIds = Array.isArray(preForm.userIds) ? preForm.userIds : [];
  if (preUserIds.includes(ctx.actorId)) return refused('你已在这支队伍中');

  const preEvent = await loadEvent(scoped, ctx, preForm.eventKey);
  if (!preEvent.ok) return refused(preEvent.message);
  const expected = Number(preEvent.doc.members || 0);
  const maxAllowed = expected > 0 ? expected : MEET_ENTRY_MAX_MEMBERS;
  if (preUserIds.length >= maxAllowed) return refused('该队伍人数已满');
  if ((preMine || []).some((doc) => isFormingDoc(doc) && doc.eventKey === preForm.eventKey && doc._id !== formKey)) {
    return refused('你已在该项目的其他组队中，请先退出后再加入');
  }

  const nextUserIds = [...preUserIds, ctx.actorId];
  const willFinalize = expected > 0 && nextUserIds.length === expected;
  const snapshot = await registrationSnapshot(ctx, preEvent.doc, willFinalize ? nextUserIds : [ctx.actorId]);

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const meet = fresh.meet;
    if (!meet || meet.schoolId !== fresh.schoolId || meet.status === MEET_STATUS.DELETED) {
      return refused('运动会不存在或已删除');
    }
    if (!isCollegeMeet(meet) || meetRegistrationModeOf(meet) === MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
      return refused('当前运动会不支持自助组队');
    }
    if (!registrationWindow(meet, fresh.now).open) return refused('当前不在报名时间内');
    if (!isLocalActiveMember(fresh) || fresh.schoolMember.collegeId !== meet.hostCollegeId) {
      return refused('仅主办学院成员可加入本院组队');
    }

    const formDoc = await tx.sportsMeetEntries.getById(formKey);
    if (!formDoc || formDoc.schoolId !== fresh.schoolId || formDoc.meetId !== fresh.meetId || formDoc.kind !== 'forming') {
      return refused('组队码无效或队伍不存在');
    }
    if (formDoc.status === MEET_ENTRY_STATUS.SUBMITTED) return refused('该队伍已完成报名');
    if (formDoc.status !== MEET_ENTRY_STATUS.FORMING) return refused('该组队已解散或失效');
    const currentUserIds = Array.isArray(formDoc.userIds) ? formDoc.userIds : [];
    if (currentUserIds.includes(fresh.actorId)) return refused('你已在这支队伍中');
    if (!sameUserList(currentUserIds, preUserIds)) {
      return refused('队伍成员已变化，请刷新后重试');
    }

    const event = await loadEvent(tx, fresh, formDoc.eventKey);
    if (!event.ok) return refused(event.message);
    if (event.doc.entriesLocked) return refused('该项目已录分或发布，不能加入组队');
    if (event.doc.heatDraw || event.doc.bracket) return refused('该项目已经抽签，报名已截止');

    const latestExpected = Number(event.doc.members || 0);
    const latestMax = latestExpected > 0 ? latestExpected : MEET_ENTRY_MAX_MEMBERS;
    if (nextUserIds.length > latestMax) return refused('该队伍人数已满');

    if (latestExpected > 0 && nextUserIds.length === latestExpected) {
      const committed = await commitSelfEntryInTx({
        tx, fresh, meet, eventDoc: event.doc, preEventRevision: preEvent.doc.revision,
        snapshot, userIds: nextUserIds, unitId: formDoc.collegeId,
        captainId: formDoc.captainId || formDoc.submittedBy,
        formDocToFinalize: { key: formKey, doc: formDoc },
      });
      if (!committed.ok) return committed;
      return ok({
        finalized: true,
        directApproved: committed.data.directApproved,
        entry: committed.data.entry,
        entryKey: committed.data.entry._id,
        inviteCode: formDoc.inviteCode,
        unitId: committed.data.unitId,
      });
    }

    const unitMode = meetUnitModeOf(meet);
    if (unitMode === MEET_UNIT_MODE.CUSTOM) {
      const unitDoc = await tx.sportsMeetColleges.getById(meetCollegeKey(fresh.meetId, formDoc.collegeId));
      if (!unitDoc || unitDoc.schoolId !== fresh.schoolId || unitDoc.meetId !== fresh.meetId || unitDoc.active === false) {
        return refused('该队伍所属班级/分队已停用');
      }
    }
    const countsPersonal = countsTowardPersonalQuota(event.doc.entryForm);
    const check = checkSelfMembersAgainstSnapshot({
      fresh, meet, eventDoc: event.doc, snapshot, userIds: [fresh.actorId],
      unitId: formDoc.collegeId, unitMode, countsPersonal,
    });
    if (!check.ok) return refused(check.message);

    const now = toIso(fresh.now);
    await tx.sportsMeetEntries.set(formKey, {
      ...formDoc,
      userIds: nextUserIds,
      members: nextUserIds.length,
      updatedAt: now,
    });
    return ok({
      finalized: false,
      entryKey: formKey,
      inviteCode: formDoc.inviteCode,
      members: nextUserIds.length,
      expectedMembers: latestExpected,
      unitId: formDoc.collegeId,
    });
  });
}

/** 队长手动确认提交组队（主要用于不限人数项目 members === 0）。 */
async function confirmMeetSelfTeam(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId || !ctx.actorId) return refused('请先登录');
  if (!isLocalActiveMember(ctx)) return refused('请先完善本校在册身份');

  const rawCode = normalizeMeetInviteCode(payload.inviteCode);
  const rawKey = String(payload.entryKey || '').trim();
  const formKey = rawCode ? meetSelfTeamKey(ctx.meetId, rawCode) : rawKey;
  if (!formKey || !formKey.startsWith(`mform:${ctx.meetId}:`)) {
    return refused('请提供有效的组队码');
  }

  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  const scoped = ctx.repo.forMeet(scope);
  const preForm = await scoped.sportsMeetEntries.getById(formKey);
  if (!preForm || preForm.schoolId !== ctx.schoolId || preForm.meetId !== ctx.meetId || preForm.kind !== 'forming') {
    return refused('组队码无效或队伍不存在');
  }
  if (preForm.status === MEET_ENTRY_STATUS.SUBMITTED) return refused('该队伍已完成报名');
  if (preForm.status !== MEET_ENTRY_STATUS.FORMING) return refused('该组队已解散或失效');
  if ((preForm.captainId || preForm.submittedBy) !== ctx.actorId) {
    return refused('只有队长可以确认提交报名');
  }

  const preUserIds = Array.isArray(preForm.userIds) ? preForm.userIds : [];
  if (preUserIds.length < 1) return refused('队伍至少需要 1 名成员');
  if (preUserIds.length > MEET_ENTRY_MAX_MEMBERS) return refused(`单条名单最多 ${MEET_ENTRY_MAX_MEMBERS} 人`);

  const preEvent = await loadEvent(scoped, ctx, preForm.eventKey);
  if (!preEvent.ok) return refused(preEvent.message);
  const preExpected = Number(preEvent.doc.members || 0);
  if (preExpected > 0 && preUserIds.length < preExpected) {
    return refused(`还差 ${preExpected - preUserIds.length} 人才能提交报名`);
  }

  const snapshot = await registrationSnapshot(ctx, preEvent.doc, preUserIds);

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const meet = fresh.meet;
    if (!meet || meet.schoolId !== fresh.schoolId || meet.status === MEET_STATUS.DELETED) {
      return refused('运动会不存在或已删除');
    }
    if (!isCollegeMeet(meet) || meetRegistrationModeOf(meet) === MEET_REGISTRATION_MODE.COLLEGE_LEAD) {
      return refused('当前运动会不支持自助组队');
    }
    if (!registrationWindow(meet, fresh.now).open) return refused('当前不在报名时间内');
    if (!isLocalActiveMember(fresh) || fresh.schoolMember.collegeId !== meet.hostCollegeId) {
      return refused('仅主办学院成员可提交本院报名');
    }

    const formDoc = await tx.sportsMeetEntries.getById(formKey);
    if (!formDoc || formDoc.schoolId !== fresh.schoolId || formDoc.meetId !== fresh.meetId || formDoc.kind !== 'forming') {
      return refused('组队码无效或队伍不存在');
    }
    if (formDoc.status === MEET_ENTRY_STATUS.SUBMITTED) return refused('该队伍已完成报名');
    if (formDoc.status !== MEET_ENTRY_STATUS.FORMING) return refused('该组队已解散或失效');
    if ((formDoc.captainId || formDoc.submittedBy) !== fresh.actorId) {
      return refused('只有队长可以确认提交报名');
    }
    const currentUserIds = Array.isArray(formDoc.userIds) ? formDoc.userIds : [];
    if (!sameUserList(currentUserIds, preUserIds)) {
      return refused('队伍成员已变化，请刷新后重试');
    }

    const event = await loadEvent(tx, fresh, formDoc.eventKey);
    if (!event.ok) return refused(event.message);
    const expected = Number(event.doc.members || 0);
    if (expected > 0 && currentUserIds.length < expected) {
      return refused(`还差 ${expected - currentUserIds.length} 人才能提交报名`);
    }

    const committed = await commitSelfEntryInTx({
      tx, fresh, meet, eventDoc: event.doc, preEventRevision: preEvent.doc.revision,
      snapshot, userIds: currentUserIds, unitId: formDoc.collegeId,
      captainId: formDoc.captainId || formDoc.submittedBy,
      formDocToFinalize: { key: formKey, doc: formDoc },
    });
    if (!committed.ok) return committed;
    return ok({
      finalized: true,
      directApproved: committed.data.directApproved,
      entry: committed.data.entry,
      entryKey: committed.data.entry._id,
      inviteCode: formDoc.inviteCode,
      unitId: committed.data.unitId,
    });
  });
}

/** 学生退出/解散自助组队，或撤回自己的院级运动会自助报名（多人正式单仅队长可撤回整队）。 */
async function withdrawMeetSelfEntry(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId || !ctx.actorId) return refused('请先登录');
  const key = String(payload.entryKey || '').trim();
  if (!key) return refused('请指定要撤回的报名');

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!meetReadable(fresh) || !isLocalActiveMember(fresh)) {
      return refused('账号或本校在册身份已失效');
    }
    const entry = await tx.sportsMeetEntries.getById(key);
    if (!entry || entry.meetId !== fresh.meetId || entry.schoolId !== fresh.schoolId) {
      return refused('报名记录不存在或不属于本届运动会');
    }

    // 分支 A：组队草稿（未占任何正式名额，队长退出即解散，队友退出仅移除自己）。
    if (isFormingDoc(entry)) {
      if (entry.status !== MEET_ENTRY_STATUS.FORMING) return refused('该组队已解散或已提交');
      const userIds = Array.isArray(entry.userIds) ? entry.userIds : [];
      const captainId = entry.captainId || entry.submittedBy || '';
      const isCaptain = captainId === fresh.actorId;
      if (!isCaptain && !userIds.includes(fresh.actorId)) {
        return refused('你不在该组队中');
      }
      const now = toIso(fresh.now);
      if (isCaptain || userIds.length <= 1) {
        await tx.sportsMeetEntries.set(key, {
          ...entry,
          status: MEET_ENTRY_STATUS.WITHDRAWN,
          updatedAt: now,
        });
        return ok({ entryKey: key, disbanded: true });
      }
      const nextUserIds = userIds.filter((uid) => uid !== fresh.actorId);
      await tx.sportsMeetEntries.set(key, {
        ...entry,
        userIds: nextUserIds,
        members: nextUserIds.length,
        updatedAt: now,
      });
      return ok({ entryKey: key, left: true });
    }

    // 分支 B：已正式提交的自助报名单。
    if (!entry.selfRegistered) return refused('非自助报名记录请由学院部长撤回');
    if (!isLiveEntry(entry)) return refused('该报名已撤回或驳回');
    const userIds = Array.isArray(entry.userIds) ? entry.userIds : [];
    const captainId = entry.captainId || entry.submittedBy || '';
    const isMulti = userIds.length > 1;
    if (isMulti) {
      if (captainId !== fresh.actorId) return refused('多人项目报名需由队长撤回整支队伍');
    } else {
      const isOwner = entry.submittedBy === fresh.actorId || userIds.includes(fresh.actorId);
      if (!isOwner) return refused('只能撤回本人的报名');
    }

    const event = await tx.sportsMeetEvents.getById(entry.eventKey);
    if (!event || event.status === 'deleted') return refused('该项目已取消');
    if (event.entriesLocked && entry.status === MEET_ENTRY_STATUS.APPROVED) {
      return refused('该项目已录分或发布，不能撤回报名');
    }
    if (event.heatDraw || event.bracket) return refused('该项目已抽签，不能撤回报名');
    if (!registrationWindow(fresh.meet, fresh.now).open) return refused('当前不在报名时间内');

    await releaseEntry(tx, fresh, entry, MEET_ENTRY_STATUS.WITHDRAWN);
    return ok({ entryKey: key });
  });
}

module.exports = {
  registrationWindow, registrationStillOpen,
  submitMeetInterest,
  withdrawMeetInterest,
  submitMeetSelfEntry,
  withdrawMeetSelfEntry,
  createMeetSelfTeam,
  getMeetSelfTeam,
  joinMeetSelfTeam,
  confirmMeetSelfTeam,
  getMyMeetParticipation,
  listMeetCollegeEvents,
  getMeetApplicantPool,
  submitMeetCollegeEntry,
  withdrawMeetCollegeEntry,
  reviewMeetEntry,
  openMeetLateWindow,
  listMeetEntries,
};
