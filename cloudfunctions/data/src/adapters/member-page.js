const { COLLECTIONS } = require('../repository.js');
const { normalizeKeyword, decodeCursor, encodeCursor, sortKey } = require('../../lib/server/services/association-member.js');
const { directorySortText } = require('../../lib/server/services/account-directory.js');

const PLACEHOLDERS = ['会员', '已注销用户', '匿名用户', '游客'];
const STARS = '************************************************************************************************';

function safeString($, expr) {
  return $.cond({
    if: $.and([$.gte([expr, '']), $.lt([expr, $.literal({})])]),
    then: expr,
    else: '',
  });
}

function maskRealExpression($, value, full) {
  const length = $.strLenCP(value);
  const unchanged = $.or([
    $.eq([value, '']),
    $.gte([$.indexOfCP([value, '*']), 0]),
    $.in([value, $.literal(PLACEHOLDERS)]),
  ]);
  const masked = $.cond({
    if: $.eq([length, 1]),
    then: '*',
    else: $.cond({
      if: $.eq([length, 2]),
      then: $.concat([$.substrCP([value, 0, 1]), '*']),
      else: $.concat([
        $.substrCP([value, 0, 1]),
        $.substrCP([$.literal(STARS), 0, $.subtract([length, 2])]),
        $.substrCP([value, $.subtract([length, 1]), 1]),
      ]),
    }),
  });
  return $.cond({ if: $.or([full, unchanged]), then: value, else: masked });
}

function sameNameExpression($, nick, real) {
  const nickLength = $.strLenCP(nick);
  const realLength = $.strLenCP(real);
  return $.or([
    $.eq([nick, real]),
    $.and([
      $.gte([nickLength, 2]),
      $.lt([nickLength, realLength]),
      $.eq([$.indexOfCP([real, nick]), 0]),
    ]),
  ]);
}

function isFullAccess(query = {}) {
  return query.privacyMaskEnabled === false || query.canSeeAllRealNames === true;
}

function selfExpr($, query = {}) {
  return query.viewerId ? $.eq(['$userId', $.literal(String(query.viewerId))]) : $.literal(false);
}

function maskedSearchExpressions($, query = {}) {
  const full = selfExpr($, query);
  const nick = safeString($, '$account.directoryNickName');
  const real = safeString($, '$account.directoryRealName');
  const rawNick = safeString($, '$account.nickName');
  const rawReal = safeString($, '$account.realName');
  const searchNick = $.cond({
    if: $.and([$.neq([rawReal, '']), sameNameExpression($, rawNick, rawReal)]),
    then: maskRealExpression($, nick, full),
    else: nick,
  });
  const searchReal = maskRealExpression($, real, full);
  return { searchNick, searchReal };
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
  const fullAccess = isFullAccess(query);
  const cursor = decodeCursor(query.cursor);
  const after = cursor && (fullAccess
    ? [cursor[0], directorySortText(cursor[1]), directorySortText(cursor[2]), cursor[3]]
    : [cursor[0], cursor[1], cursor[3]]);
  const ready = memberReadyExpr($);

  const rawNick = safeString($, '$account.nickName');
  const rawReal = safeString($, '$account.realName');
  const isSelf = selfExpr($, query);
  const visibleNick = fullAccess
    ? rawNick
    : $.cond({
      if: $.and([$.neq([rawReal, '']), sameNameExpression($, rawNick, rawReal)]),
      then: maskRealExpression($, rawNick, isSelf),
      else: rawNick,
    });
  const visibleReal = fullAccess ? rawReal : maskRealExpression($, rawReal, isSelf);
  const searchExprs = fullAccess
    ? {
      searchNick: safeString($, '$account.directoryNickName'),
      searchReal: safeString($, '$account.directoryRealName'),
    }
    : maskedSearchExpressions($, query);

  let page = memberBase(db, scope, query).project({ _id: 0, userId: 1, collegeId: $.ifNull(['$collegeId', '']),
    nickName: visibleNick, realName: visibleReal,
    avatarUrl: $.ifNull(['$account.avatarUrl', '']),
    invalid: $.cond({ if: ready, then: 0, else: 1 }),
    ...searchExprs,
    ...(fullAccess
      ? {
        sortNick: safeString($, '$account.directoryNickSort'),
        sortReal: safeString($, '$account.directoryRealSort'),
      }
      : { visibleNick }) })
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
  const fields = fullAccess ? ['prefixRank', 'sortNick', 'sortReal', 'userId'] : ['prefixRank', 'visibleNick', 'userId'];
  if (after) page = page.match(command.or(fields.map((field, index) => Object.fromEntries([
    ...fields.slice(0, index).map((earlier, i) => [earlier, after[i]]), [field, command.gt(after[index])],
  ]))));
  return { page, keyword, fullAccess };
}

const rowsOf = result => result.list || result.data || [];

/** Database-side join and pagination. Only the current page leaves the database. */
async function readMemberPage(db, command, scope, query = {}) {
  const limit = Math.max(1, Math.min(Number(query.limit) || 20, 50));
  const { page, keyword, fullAccess } = memberQuery(db, command, scope, query);
  const sortSpec = fullAccess
    ? { prefixRank: 1, sortNick: 1, sortReal: 1, userId: 1 }
    : { prefixRank: 1, visibleNick: 1, userId: 1 };
  const rows = rowsOf(await page.sort(sortSpec)
    .limit(limit + 1)
    .project({
      _id: 0, userId: 1, nickName: 1, realName: 1, avatarUrl: 1, collegeId: 1,
      ...(fullAccess ? {} : { prefixRank: 1, visibleNick: 1 }),
    })
    .end());
  // invalid 行已在聚合里过滤，这里不需要再抛错中断整个分页。
  const slice = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = slice[slice.length - 1];
  const nextCursor = hasMore && last
    ? (fullAccess
      ? encodeCursor(sortKey(last, keyword))
      : encodeCursor([last.prefixRank || 0, String(last.visibleNick || ''), '', String(last.userId || '')]))
    : '';
  const members = fullAccess
    ? slice
    : slice.map(({ prefixRank, visibleNick, ...member }) => member);
  return { members, hasMore, keyword, nextCursor };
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
  const fullAccess = isFullAccess(query);
  const searchExprs = keyword
    ? (fullAccess
      ? {
        searchNick: safeString($, '$account.directoryNickName'),
        searchReal: safeString($, '$account.directoryRealName'),
      }
      : maskedSearchExpressions($, query))
    : {};
  let counted = memberBase(db, scope, query).project({
    _id: 0,
    invalid: $.cond({ if: ready, then: 0, else: 1 }),
    ...searchExprs,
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
