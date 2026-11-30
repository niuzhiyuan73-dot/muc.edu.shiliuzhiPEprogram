const {
  normalizeText, normalizeKeyword, matchesKeyword, searchMemberPage, encodeCursor, decodeCursor,
} = require('./association-member.js');
const { maskRealName, maskPublicNickName } = require('../../shared/utils/privacy-mask.js');

/** ASCII UTF-16 keys preserve the existing JavaScript ordering even for emoji. */
function directorySortText(value) {
  const text = String(value || '');
  let key = '';
  for (let index = 0; index < text.length; index++) key += text.charCodeAt(index).toString(16).padStart(4, '0');
  return key;
}
function accountDirectoryFields(user) {
  return { directoryVersion: 1,
    directoryNickName: normalizeText(user.nickName || ''),
    directoryRealName: normalizeText(user.realName || ''),
    directoryNickSort: directorySortText(user.nickName), directoryRealSort: directorySortText(user.realName) };
}

/**
 * 本校在册会员的目录行（学籍 active × 账号 active × 账号归属本校 × 可选学院）。
 *
 * 分页与计数共用这一处过滤，云端 `member-page.js` 的聚合是同一条口径——
 * 「首页会员数」与「名录可翻到的行数」必须相等（2026-10-29 第十一轮审计 P2-9）。
 */
function directoryRows(members, users, scope, query) {
  const userById = new Map(users.map(user => [user._id, user]));
  const rows = [];
  for (const member of members) {
    if (member.schoolId !== scope.schoolId || member.status !== 'active') continue;
    if (query && query.collegeId && member.collegeId !== query.collegeId) continue;
    const user = userById.get(member.userId);
    if (!user || user.platformStatus !== 'active' || user.primarySchoolId !== scope.schoolId) continue;
    rows.push({ userId: user._id, nickName: user.nickName || '', realName: user.realName || '',
      avatarUrl: user.avatarUrl || '', collegeId: member.collegeId || '' });
  }
  return rows;
}

function compareCodePoint(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left === right) return 0;
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const ca = left.codePointAt(i);
    const cb = right.codePointAt(j);
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return i < left.length ? 1 : -1;
}

function isFullDirectoryAccess(query) {
  return Boolean(query && (query.privacyMaskEnabled === false || query.canSeeAllRealNames === true));
}

function maskedDirectoryEntry(row, query, keyword) {
  const isSelf = Boolean(query && query.viewerId && row.userId === query.viewerId);
  const nickName = isSelf
    ? (row.nickName || '')
    : maskPublicNickName(row.nickName || '', row.realName || '', { canSeeFull: false, enabled: true });
  const realName = isSelf
    ? (row.realName || '')
    : maskRealName(row.realName || '', { enabled: true });
  const normNick = normalizeText(row.nickName || '');
  const normReal = normalizeText(row.realName || '');
  const searchNick = isSelf
    ? normNick
    : maskPublicNickName(normNick, normReal, { canSeeFull: false, enabled: true });
  const searchReal = isSelf
    ? normReal
    : maskRealName(normReal, { enabled: true });
  const prefixRank = !keyword
    ? 0
    : ((searchNick.startsWith(keyword) || searchReal.startsWith(keyword)) ? 0 : 1);
  return {
    member: { ...row, nickName, realName },
    searchNick,
    searchReal,
    key: [prefixRank, nickName, row.userId],
  };
}

function compareMaskedKey(left, right) {
  if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
  return compareCodePoint(left[1], right[1]) || compareCodePoint(left[2], right[2]);
}

function memoryDirectoryPage(members, users, scope, query = {}) {
  const rows = directoryRows(members, users, scope, query);
  if (isFullDirectoryAccess(query)) {
    return searchMemberPage(rows, query);
  }
  const keyword = normalizeKeyword(query.keyword);
  const limit = Number.isInteger(query.limit) && query.limit > 0 ? query.limit : 20;
  const decoded = decodeCursor(query.cursor);
  const after = decoded ? [decoded[0], decoded[1], decoded[3]] : null;
  const matched = rows
    .map(row => maskedDirectoryEntry(row, query, keyword))
    .filter(item => !keyword || item.searchNick.includes(keyword) || item.searchReal.includes(keyword))
    .sort((a, b) => compareMaskedKey(a.key, b.key));
  const remaining = after ? matched.filter(item => compareMaskedKey(item.key, after) > 0) : matched;
  const page = remaining.slice(0, limit);
  const hasMore = remaining.length > limit;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last
    ? encodeCursor([last.key[0], last.key[1], '', last.key[2]])
    : '';
  return { members: page.map(item => item.member), nextCursor, hasMore, keyword };
}

/** 与 memoryDirectoryPage 同一套过滤（含关键词）的总数；不切页，直接数长度。 */
function memoryDirectoryCount(members, users, scope, query = {}) {
  const keyword = normalizeKeyword(query && query.keyword);
  const rows = directoryRows(members, users, scope, query);
  if (!keyword || isFullDirectoryAccess(query)) {
    return rows.filter(row => matchesKeyword(row, keyword)).length;
  }
  return rows
    .map(row => maskedDirectoryEntry(row, query, keyword))
    .filter(item => item.searchNick.includes(keyword) || item.searchReal.includes(keyword))
    .length;
}

module.exports = {
  accountDirectoryFields, directorySortText, directoryRows, memoryDirectoryPage, memoryDirectoryCount,
};
