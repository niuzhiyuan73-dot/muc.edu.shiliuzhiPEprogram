/**
 * 榜单与积分搜索的内存同构实现。
 *
 * 云端适配器只把当前页和计数带回应用层；内存端用同一套排序键、游标与资格过滤
 * 模拟聚合结果。搜索名优先使用账号目录派生字段，历史账号缺字段时回退原始字段，
 * 不能像名录页那样把 invalid 行直接过滤掉。
 */
const { createHash } = require('crypto');
const { compareCode } = require('../../shared/utils/text-order.js');
const { maskPublicNickName, maskRealName } = require('../../shared/utils/privacy-mask.js');
const { SCHOOL_MEMBER_STATUS, PLATFORM_STATUS } = require('../../shared/utils/school.js');
const { aggregatePoints } = require('./school-points-service.js');
const { isSettled, settledPointsOf } = require('./season-points.js');

const RATING_KEY_DIRECTIONS = [-1, -1, -1, 1, 1];
const POINTS_KEY_DIRECTIONS = [-1, 1];
const MAX_KEYWORD = 80;
const WIN_RATE_SCALE = 1e12;

function normalizeRankKeyword(value) {
  const text = String(value || '').trim().slice(0, MAX_KEYWORD);
  return typeof text.normalize === 'function' ? text.normalize('NFKC').toLowerCase() : text.toLowerCase();
}

/** 目录字段缺失时的兼容宽度回退；不能静默丢掉历史账号。 */
function keywordVariants(keyword) {
  const out = [keyword];
  const toFull = text => Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code >= 0x21 && code <= 0x7e ? String.fromCharCode(code + 0xfee0) : char;
  }).join('');
  const toHalf = text => Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code >= 0xff01 && code <= 0xff5e ? String.fromCharCode(code - 0xfee0) : char;
  }).join('');
  for (const candidate of [toFull(keyword), toHalf(keyword)]) {
    if (candidate && !out.includes(candidate)) out.push(candidate);
  }
  return out;
}

function normalizedAccountName(user, field) {
  const derived = field === 'nickName' ? 'directoryNickName' : 'directoryRealName';
  if (user && user.directoryVersion === 1 && typeof user[derived] === 'string') return user[derived];
  // 云端没有通用 NFKC 表达式；历史行回退为数据库可执行的大小写折叠。
  return String(user && user[field] || '').toLowerCase();
}

function searchNames(user, viewerId, canSeeAllRealNames, privacyMaskEnabled = true) {
  const userId = user && user._id;
  const full = privacyMaskEnabled === false || canSeeAllRealNames === true || (viewerId && userId === viewerId);
  const nick = normalizedAccountName(user, 'nickName');
  const real = normalizedAccountName(user, 'realName');
  return {
    nickName: full ? nick : maskPublicNickName(nick, real, { canSeeFull: false, enabled: privacyMaskEnabled !== false }),
    realName: full ? real : maskRealName(real, { enabled: privacyMaskEnabled !== false }),
  };
}

function matchesSearchNames(names, keyword) {
  if (!keyword) return true;
  return keywordVariants(keyword).some((variant) => names.nickName.includes(variant) || names.realName.includes(variant));
}

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function lastMatchKey(value) {
  return value ? String(value) : '9999-12-31T23:59:59.999Z';
}

function ratingKey(row) {
  const wins = numberOrZero(row.wins);
  const losses = numberOrZero(row.losses);
  const played = wins + losses;
  return [
    numberOrZero(row.elo),
    played > 0 ? Math.trunc((wins / played) * WIN_RATE_SCALE) : 0,
    wins,
    lastMatchKey(row.lastMatchTime),
    String(row.userId || ''),
  ];
}

function pointsKey(row) {
  return [numberOrZero(row.points), String(row.userId || '')];
}

function compareKeys(left, right, directions) {
  for (let index = 0; index < directions.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    const diff = typeof a === 'number' && typeof b === 'number'
      ? a - b
      : compareCode(a, b);
    return diff * directions[index];
  }
  return 0;
}

function querySignature(scope, kind, options) {
  if (kind === 'rating') {
    return JSON.stringify([scope.schoolId, scope.association, options.pool, options.gender || '', options.keyword || '']);
  }
  const season = options.season || {};
  return JSON.stringify([scope.schoolId, scope.association, options.keyword || '',
    Number(season.version || 0), season.pointsSettledVersion === undefined ? -1 : season.pointsSettledVersion,
    season.resetTime || '']);
}

function boundaryHash(row) {
  return createHash('sha256').update(JSON.stringify([row.nickName || '', row.realName || ''])).digest('hex').slice(0, 16);
}

function encodeCursor({ signature, key, boundary }) {
  return encodeURIComponent(JSON.stringify({ v: 1, q: signature, k: key, b: boundaryHash(boundary) }));
}

function decodeCursor(cursor, signature, keyLength, stringIndexes = []) {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 1800) return null;
  try {
    const value = JSON.parse(decodeURIComponent(cursor));
    if (!value || value.v !== 1 || value.q !== signature || !Array.isArray(value.k) || value.k.length !== keyLength
      || typeof value.b !== 'string' || !/^[a-f0-9]{16}$/.test(value.b)) return null;
    if (value.k.some((part, index) => stringIndexes.includes(index)
      ? typeof part !== 'string'
      : typeof part !== 'number' || !Number.isFinite(part))) return null;
    return value;
  } catch {
    return null;
  }
}

function validRatingRows(ratings, users, members, scope, options) {
  const userById = new Map((users || []).map((user) => [user._id, user]));
  const activeIds = new Set((members || []).filter((member) => member.schoolId === scope.schoolId
    && member.status === SCHOOL_MEMBER_STATUS.ACTIVE).map((member) => member.userId));
  return (ratings || []).filter((rating) => {
    const user = userById.get(rating.userId);
    return rating.schoolId === scope.schoolId && rating.association === scope.association
      && rating.pool === options.pool && (!options.gender || rating.gender === options.gender)
      && rating.memberStatus === SCHOOL_MEMBER_STATUS.ACTIVE && numberOrZero(rating.matchCount) > 0
      && activeIds.has(rating.userId) && user && user.platformStatus === PLATFORM_STATUS.ACTIVE
      && user.primarySchoolId === scope.schoolId;
  }).map((rating) => {
    const user = userById.get(rating.userId);
    return {
      ...rating,
      userId: rating.userId,
      nickName: user.nickName || '',
      realName: user.realName || '',
      avatarUrl: user.avatarUrl || '',
      gender: rating.gender || user.gender || '',
      names: searchNames(user, options.viewerId, options.canSeeAllRealNames, options.privacyMaskEnabled),
      sortKey: ratingKey(rating),
    };
  });
}

function pageRows(rows, options, kind) {
  const directions = kind === 'rating' ? RATING_KEY_DIRECTIONS : POINTS_KEY_DIRECTIONS;
  const signature = querySignature(options.scope, kind, options);
  const cursor = decodeCursor(options.cursor, signature, directions.length,
    kind === 'rating' ? [3, 4] : [1]);
  if (options.cursor && !cursor) return { invalidCursor: true, rows: [], total: 0, hasMore: false, nextCursor: '' };
  if (cursor) {
    const boundary = rows.find((row) => row.userId === cursor.k[cursor.k.length - 1]);
    if (!boundary || boundaryHash(boundary) !== cursor.b || compareKeys(boundary.sortKey, cursor.k, directions) !== 0) {
      return { resetRequired: true, rows: [], total: 0, hasMore: false, nextCursor: '' };
    }
  }
  const matched = rows.filter((row) => matchesSearchNames(row.names, options.keyword));
  const sorted = [...matched].sort((a, b) => compareKeys(a.sortKey, b.sortKey, directions));
  const remaining = cursor ? sorted.filter((row) => compareKeys(row.sortKey, cursor.k, directions) > 0) : sorted;
  const limit = Math.max(1, Math.min(Number(options.limit) || 20, 50));
  const fetched = remaining.slice(0, limit + 1);
  const page = fetched.slice(0, limit);
  const hasMore = fetched.length > limit;
  const ranked = new Map([...rows].sort((a, b) => compareKeys(a.sortKey, b.sortKey, directions))
    .map((row, index) => [row.userId, index + 1]));
  return {
    rows: page.map((row) => ({ ...row, rank: ranked.get(row.userId) })),
    total: matched.length,
    hasMore,
    nextCursor: hasMore && page.length
      ? encodeCursor({ signature, key: page[page.length - 1].sortKey, boundary: page[page.length - 1] })
      : '',
  };
}

function memoryRatingPage({ ratings, users, members, scope, options = {} }) {
  const query = { ...options, scope, keyword: normalizeRankKeyword(options.keyword) };
  return pageRows(validRatingRows(ratings, users, members, scope, query), query, 'rating');
}

function memoryRatingByUser({ ratings, users, members, scope, options = {} }) {
  const query = { ...options, scope, keyword: '' };
  const rows = validRatingRows(ratings, users, members, scope, query)
    .sort((a, b) => compareKeys(a.sortKey, b.sortKey, RATING_KEY_DIRECTIONS));
  const index = rows.findIndex((row) => row.userId === options.userId);
  return index < 0 ? null : { ...rows[index], rank: index + 1 };
}

function memoryRatingCountBefore({ ratings, users, members, scope, options = {} }) {
  const query = { ...options, scope, keyword: '' };
  const signature = querySignature(scope, 'rating', query);
  const cursor = options.cursor ? decodeCursor(options.cursor, signature, RATING_KEY_DIRECTIONS.length, [3, 4]) : null;
  if (options.cursor && !cursor) return 0;
  const key = cursor ? cursor.k : options.key;
  if (!Array.isArray(key) || key.length !== RATING_KEY_DIRECTIONS.length) return 0;
  return validRatingRows(ratings, users, members, scope, query)
    .filter((row) => compareKeys(row.sortKey, key, RATING_KEY_DIRECTIONS) < 0).length;
}

async function validPointsRows({ members, users, events, trainings, registrations, scope, options }) {
  const resolve = async (value) => typeof value === 'function' ? await value() : value;
  const memberRows = (await resolve(members)) || [];
  const userRows = (await resolve(users)) || [];
  const userById = new Map(userRows.map((user) => [user._id, user]));
  const activeMembers = memberRows.filter((member) => member.schoolId === scope.schoolId
    && member.status === SCHOOL_MEMBER_STATUS.ACTIVE);
  const settled = settledPointsOf(options.season, memberRows, options.association);
  const eventRows = settled ? [] : ((await resolve(events)) || []);
  const trainingRows = settled ? [] : ((await resolve(trainings)) || []);
  const registrationRows = settled ? [] : ((await resolve(registrations)) || []);
  const pointsByUser = settled || aggregatePoints({
    events: eventRows,
    trainings: trainingRows,
    trainingRegistrations: registrationRows,
    resetTime: options.season && options.season.resetTime,
    members: activeMembers.map((member) => ({ userId: member.userId })),
  });
  const rows = [];
  for (const member of activeMembers) {
    const user = userById.get(member.userId);
    if (!user || user.platformStatus !== PLATFORM_STATUS.ACTIVE || user.primarySchoolId !== scope.schoolId) continue;
    const points = numberOrZero(pointsByUser.get(member.userId));
    if (!(points > 0)) continue;
    rows.push({
      userId: member.userId,
      nickName: user.nickName || '',
      realName: user.realName || '',
      avatarUrl: user.avatarUrl || '',
      gender: user.gender || '',
      points,
      names: searchNames(user, options.viewerId, options.canSeeAllRealNames, options.privacyMaskEnabled),
      sortKey: pointsKey({ userId: member.userId, points }),
    });
  }
  return rows;
}

async function memoryPointsPage(source) {
  const options = { ...source.options, scope: source.scope, keyword: normalizeRankKeyword(source.options.keyword) };
  return pageRows(await validPointsRows({ ...source, options }), options, 'points');
}

async function memoryPointsPosition(source) {
  const options = { ...source.options, scope: source.scope, keyword: '' };
  const rows = (await validPointsRows({ ...source, options }))
    .sort((a, b) => compareKeys(a.sortKey, b.sortKey, POINTS_KEY_DIRECTIONS));
  const index = rows.findIndex((row) => row.userId === options.userId);
  return index < 0 ? null : { ...rows[index], rank: index + 1 };
}

module.exports = {
  normalizeRankKeyword,
  ratingKey,
  pointsKey,
  compareKeys,
  memoryRatingPage,
  memoryRatingByUser,
  memoryRatingCountBefore,
  memoryPointsPage,
  memoryPointsPosition,
};
