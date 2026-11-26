const { COLLECTIONS } = require('../repository.js');
const { normalizeKeyword, decodeCursor, encodeCursor, sortKey } = require('../../lib/server/services/association-member.js');
const { directorySortText } = require('../../lib/server/services/account-directory.js');

function safeString($, expr) {
  return $.cond({
    if: $.and([$.gte([expr, '']), $.lt([expr, $.literal({})])]),
    then: expr,
    else: '',
  });
}

function memberBase(db, scope, query = {}) {
  return db.collection(COLLECTIONS.schoolMembers).aggregate()
    .match({ schoolId: scope.schoolId, status: 'active',
      ...(typeof query.collegeId === 'string' && query.collegeId ? { collegeId: query.collegeId } : {}) })
    .lookup({ from: COLLECTIONS.users, localField: 'userId', foreignField: '_id', as: 'account' })
    .unwind('$account')
    .match({ 'account.platformStatus': 'active', 'account.primarySchoolId': scope.schoolId });
}

function memberReadyExpr($) {
  return $.and([$.eq(['$account.directoryVersion', 1]), ...[
    'directoryNickName', 'directoryRealName', 'directoryNickSort', 'directoryRealSort',
  ].map(field => $.neq([$.ifNull([`$account.${field}`, null]), null]))]);
}

/**
 * 「本校在册会员 + 账号」的聚合分页查询骨架。
 * 学籍 active × 账号 active × 账号归属本校 × 可选学院 × 可选关键词。
 */
function memberQuery(db, command, scope, query = {}) {
  const $ = command.aggregate;
  const keyword = normalizeKeyword(query.keyword);
  const cursor = decodeCursor(query.cursor);
  const after = cursor && [cursor[0], directorySortText(cursor[1]), directorySortText(cursor[2]), cursor[3]];
  const ready = memberReadyExpr($);
  let page = memberBase(db, scope, query).project({ _id: 0, userId: 1, collegeId: $.ifNull(['$collegeId', '']),
    nickName: $.ifNull(['$account.nickName', '']), realName: $.ifNull(['$account.realName', '']),
    avatarUrl: $.ifNull(['$account.avatarUrl', '']),
    invalid: $.cond({ if: ready, then: 0, else: 1 }),
    searchNick: safeString($, '$account.directoryNickName'), searchReal: safeString($, '$account.directoryRealName'),
    sortNick: safeString($, '$account.directoryNickSort'), sortReal: safeString($, '$account.directoryRealSort') })
    // 目录字段未回填的账号不参与排序与检索：它们没有 sortNick/sortReal，
    // 放进来会永远排在最前，且任意关键词都能命中。这里与计数共用同一段过滤，
    // 首页「会员数」才等于名录真正能翻到的行数；回填由账号目录迁移脚本负责。
    .match({ invalid: 0 });
  if (keyword) {
    page = page.addFields({ nickIndex: $.indexOfCP(['$searchNick', $.literal(keyword)]),
      realIndex: $.indexOfCP(['$searchReal', $.literal(keyword)]) })
      .match(command.or([{ nickIndex: command.gte(0) }, { realIndex: command.gte(0) }]))
      .addFields({ prefixRank: $.cond({ if: $.or([$.eq(['$nickIndex', 0]), $.eq(['$realIndex', 0])]), then: 0, else: 1 }) });
  } else page = page.addFields({ prefixRank: $.literal(0) });
  const fields = ['prefixRank', 'sortNick', 'sortReal', 'userId'];
  if (after) page = page.match(command.or(fields.map((field, index) => Object.fromEntries([
    ...fields.slice(0, index).map((earlier, i) => [earlier, after[i]]), [field, command.gt(after[index])],
  ]))));
  return { page, keyword };
}

const rowsOf = result => result.list || result.data || [];

/** Database-side join and pagination. Only the current page leaves the database. */
async function readMemberPage(db, command, scope, query = {}) {
  const limit = Math.max(1, Math.min(Number(query.limit) || 20, 50));
  const { page, keyword } = memberQuery(db, command, scope, query);
  const rows = rowsOf(await page.sort({ prefixRank: 1, sortNick: 1, sortReal: 1, userId: 1 })
    .limit(limit + 1).project({ _id: 0, userId: 1, nickName: 1, realName: 1, avatarUrl: 1, collegeId: 1 }).end());
  // invalid 行已在聚合里过滤，这里不需要再抛错中断整个分页。
  const members = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return { members, hasMore, keyword,
    nextCursor: hasMore ? encodeCursor(sortKey(members[members.length - 1], keyword)) : '' };
}

/**
 * 同一套过滤条件下的**总数**（聚合计数，精简投影且不把文档读出来）。
 *
 * 与 `readMemberPage` 使用同一段联表与目录准入过滤，但不投影昵称/头像/十六进制排序键。
 */
async function readMemberCount(db, command, scope, query = {}) {
  const $ = command.aggregate;
  const keyword = normalizeKeyword(query.keyword);
  const ready = memberReadyExpr($);
  let counted = memberBase(db, scope, query).project({
    _id: 0,
    invalid: $.cond({ if: ready, then: 0, else: 1 }),
    ...(keyword ? {
      searchNick: safeString($, '$account.directoryNickName'),
      searchReal: safeString($, '$account.directoryRealName'),
    } : {}),
  }).match({ invalid: 0 });
  if (keyword) {
    counted = counted.addFields({
      nickIndex: $.indexOfCP(['$searchNick', $.literal(keyword)]),
      realIndex: $.indexOfCP(['$searchReal', $.literal(keyword)]),
    }).match(command.or([{ nickIndex: command.gte(0) }, { realIndex: command.gte(0) }]));
  }
  const rows = rowsOf(await counted.count('total').end());
  return Number(rows.length ? rows[0].total : 0) || 0;
}

module.exports = { readMemberPage, readMemberCount };
