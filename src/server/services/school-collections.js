/**
 * 学校维度仓储的集合清单（两端唯一来源）。
 * ============================================================
 * 云端 `cloudfunctions/data/src/school-repository.js` 与本地模拟仓储
 * `miniprogram/services/school-memory-repo.js` 原先各自维护一份集合名数组，
 * 注释里互相写着「与另一端一致」，靠人工比对。清单一旦漂移，症状是
 * 「本地全绿、云端某集合没有范围校验 / 没有方法」——最危险的一类静默失败。
 *
 * 这里收口成一份：新增集合只改这里与 `repository.js` 的 COLLECTIONS，
 * 两端同时生效。`tools/sync-cloud-lib.js` 会把本文件镜像到云端 lib。
 */

/** 运动会集合清单（meet-scope 里的定义是范围键的一部分，这里只做再导出）。 */
const { MEET_COLLECTIONS } = require('../../shared/utils/meet-scope.js');

/** 只按 schoolId 判归属：学院目录 / 身份 / 校级角色 / 学院部长 / 全校公告。 */
const SCHOOL_ONLY = ['colleges', 'schoolMembers', 'schoolRoles', 'sportsMeetCollegeLeads', 'announcements'];

/** 带 eventId 的从属集合：按赛事取子集走条件查询，不整表读后内存过滤。 */
const EVENT_SCOPED = ['matches', 'eventSignups', 'collegeEntries', 'ties', 'lineups',
  'teamEventEntries', 'teamMatches', 'teamMatchStats'];

/** 需要注入 schoolId（+ association）归属、写入前复查的集合。 */
const SCOPED_COLLECTIONS = [
  'exchangeEvents', 'exchangeInvitations', 'exchangeSignups', 'exchangeMatches',
  ...SCHOOL_ONLY, 'schoolAssociations', 'memberships',
  'matches', 'events', 'eventSignups', 'collegeEvents', 'collegeEntries',
  'ties', 'lineups', 'liveScores', 'seasons',
  'associationGroups', 'associationGroupMembers',
  'associationNotices', 'associationTrainings', 'trainingRegistrations',
  'pairCounts', 'memberRatings', 'ratingCounters', 'ratingAdjustments',
  'teams', 'teamMembers', 'teamEvents', 'teamEventEntries', 'teamMatches', 'teamMatchStats',
];

/** 顶层就挂在学校仓储上的集合（含运动会）；其余基础集合由各适配器补齐。 */
const SCHOOL_COLLECTIONS = ['schools', 'schoolAssociations', 'colleges', 'schoolMembers', 'schoolRoles',
  'studentIdClaims', 'exchangeEvents', 'exchangeInvitations', 'exchangeSignups', 'exchangeMatches',
  'associationGroups', 'associationGroupMembers', 'associationNotices', 'associationTrainings',
  'trainingRegistrations', 'pairCounts', 'memberRatings', 'ratingCounters', 'ratingAdjustments',
  'teams', 'teamMembers', 'teamEvents', 'teamEventEntries', 'teamMatches', 'teamMatchStats',
  ...MEET_COLLECTIONS, 'sportsMeetCollegeLeads'];

/** 内存仓储要建 Map 的全部集合：上面两组 + 平台级账号与审计。 */
const ALL_COLLECTIONS = [...new Set([
  ...SCHOOL_COLLECTIONS, ...SCOPED_COLLECTIONS, 'users', 'auditLogs',
])];

/**
 * 归属字段白名单。
 *
 * 仓储原语的查询条件只允许这三类键。把 `eventId` 之类的业务键混进范围对象，
 * 会让「按编号批读」变成完全没有归属条件的查询——2026-11-27 复核发现的
 * `requireScopeFields` 就是只查了「值非空」、没查「键对不对」。
 */
const SCOPE_KEYS = ['schoolId', 'association', 'meetId'];

/**
 * 某集合按归属口径必须带哪些范围键。
 *
 * - 运动会集合：`schoolId` + `meetId`（每届一份）；
 * - 校级集合：只有 `schoolId`（一人一行，不分协会）；
 * - 其余受范围集合：`schoolId` + `association`。
 *
 * @param {string} key 逻辑集合名（repository.js 的 COLLECTIONS 键）
 * @returns {string[]}
 */
function scopeKeysOf(key) {
  if (MEET_COLLECTIONS.includes(key)) return ['schoolId', 'meetId'];
  if (SCHOOL_ONLY.includes(key)) return ['schoolId'];
  return ['schoolId', 'association'];
}

/**
 * 校验并裁剪调用方传入的范围条件。
 *
 * 【为什么必须显式传】顶层仓储没有上下文，推不出 schoolId/association；缺参时
 * 直接抛错，让调用方改用 `forScope(...)` 的受范围方法，而不是静默返回别校数据。
 *
 * 【为什么还要校验键名】只查「值是非空字符串」的话，`{ eventId: 'e1' }` 也能
 * 过闸——它同样是「非空字符串」，但它不是归属字段，查询会退化成跨校读。这里
 * 要求：① 必需键齐全且非空；② 不允许出现白名单以外的键；③ 返回值只保留必需键，
 * 免得调用方多塞的条件被当成过滤条件（静默变空列表）。
 *
 * @param {string} key 逻辑集合名
 * @param {*} input 调用方传入的范围对象
 * @param {string} [label] 报错用的人类可读名
 * @returns {{[field:string]: string}}
 */
function requireScope(key, input, label = key) {
  return pickScope(scopeKeysOf(key), input, label);
}

/** 协会级读取的范围守卫（`schoolId` + `association`），供 listByEvent 使用。 */
function requireAssociationScope(input, label = 'listByEvent') {
  return pickScope(['schoolId', 'association'], input, label);
}

function pickScope(required, input, label) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  const keys = value ? Object.keys(value) : [];
  const unknown = keys.filter((key) => !SCOPE_KEYS.includes(key));
  const missing = required.filter((key) => !value || typeof value[key] !== 'string' || !value[key]);
  if (!value || unknown.length || missing.length) {
    const detail = unknown.length
      ? `不允许的范围键 ${unknown.join(' / ')}`
      : `缺少 ${missing.join(' / ')}`;
    const err = new Error(`按范围读取 ${label} 必须显式传 { ${required.join(', ')} }：${detail}`);
    err.code = 'SCOPE_REQUIRED';
    throw err;
  }
  const picked = {};
  for (const key of required) picked[key] = value[key];
  return picked;
}

module.exports = {
  SCHOOL_ONLY, EVENT_SCOPED, SCOPED_COLLECTIONS, SCHOOL_COLLECTIONS, ALL_COLLECTIONS,
  SCOPE_KEYS, scopeKeysOf, requireScope, requireAssociationScope,
};
