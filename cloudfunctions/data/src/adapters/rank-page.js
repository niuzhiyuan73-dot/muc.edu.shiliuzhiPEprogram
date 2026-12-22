/**
 * 榜单 / 积分搜索的数据库聚合分页。
 *
 * 有效评级先按评级行的 `memberStatus` 过滤，再按 `userId` 关联学籍表做一次
 * 权威复查（历史脏行的副本可能停在 active），同时用账号的 `platformStatus`
 * 与 `primarySchoolId` 做身份复查；账号的其余字段只用于展示。应用层只拿到
 * 当前页（多取一条）、总数和名次计数。游标携带完整排序键与边界姓名快照，
 * 边界改名或失效时要求重置。
 *
 * 【资格复查为什么还留着】榜单以学籍表为权威，`memberStatus` 只是会籍状态的
 * 物化副本；历史脏行（会籍已失效、副本还停在 active）必须被排除，这是既有测试
 * 钉住的行为。这里把关联改成 `schoolMembers.userId` 单列索引 + `$filter` 只留
 * 本校 `status:'active'` 的行：每条评级一次索引点查（转校会留原校行，故必须
 * 过滤），不再用 `let/$expr` 子管道逐条扫本校在册集合。
 */
const { COLLECTIONS } = require('../repository.js');
const { rankBoundaryHash } = require('../../lib/server/services/rank-read-query.js');
const { isSettled } = require('../../lib/server/services/season-points.js');
const {
  EVENT_STATUS, EVENT_HOST_SCOPE, MATCH_TYPE, RATING_POOL, TRAINING_SIGNUP_STATUS, TRAINING_STATUS,
} = require('../../lib/shared/utils/constants.js');
const { ATTENDANCE_STATUS } = require('../../lib/server/services/training-points.js');
const {
  WIN_RATE_SCALE, LAST_MATCH_SENTINEL, RATING_SORT_FIELDS, ratingSortKey,
} = require('../../lib/shared/utils/rating-sort.js');

// LAST_MATCH_SENTINEL / WIN_RATE_SCALE / RATING_SORT_FIELDS / ratingSortKey 均已收口到
// shared/utils/rating-sort.js，保证写路径物化键与聚合/内存读端口径完全一致。
const RATING_FIELDS = RATING_SORT_FIELDS;
const POINTS_FIELDS = [
  { field: 'points', direction: 'desc' },
  { field: 'userId', direction: 'asc' },
];
const PLACEHOLDERS = ['会员', '已注销用户', '匿名用户', '游客'];
const STARS = '************************************************************************************************';

const rowsOf = result => result.list || result.data || [];
const num = value => Number.isFinite(Number(value)) ? Number(value) : 0;

function normalizeKeyword(value) {
  const text = String(value || '').trim().slice(0, 80);
  return typeof text.normalize === 'function' ? text.normalize('NFKC').toLowerCase() : text.toLowerCase();
}

function keywordVariants(keyword) {
  const out = [keyword];
  const full = Array.from(keyword, (char) => {
    const code = char.charCodeAt(0);
    return code >= 0x21 && code <= 0x7e ? String.fromCharCode(code + 0xfee0) : char;
  }).join('');
  const half = Array.from(keyword, (char) => {
    const code = char.charCodeAt(0);
    return code >= 0xff01 && code <= 0xff5e ? String.fromCharCode(code - 0xfee0) : char;
  }).join('');
  for (const candidate of [full, half]) if (candidate && !out.includes(candidate)) out.push(candidate);
  return out;
}

function signature(scope, kind, options) {
  if (kind === 'rating') {
    return JSON.stringify([scope.schoolId, scope.association, options.pool, options.gender || '', options.keyword || '']);
  }
  const season = options.season || {};
  return JSON.stringify([scope.schoolId, scope.association, options.keyword || '',
    Number(season.version || 0), season.pointsSettledVersion === undefined ? -1 : season.pointsSettledVersion,
    season.resetTime || '']);
}

function encodeCursor({ sig, key, boundary }, options) {
  return encodeURIComponent(JSON.stringify({ v: 1, q: sig, k: key, b: rankBoundaryHash(boundary, options) }));
}

function decodeCursor(cursor, sig, length, stringIndexes = []) {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 1800) return null;
  try {
    const value = JSON.parse(decodeURIComponent(cursor));
    if (!value || value.v !== 1 || value.q !== sig || !Array.isArray(value.k) || value.k.length !== length
      || typeof value.b !== 'string' || !/^[a-f0-9]{16}$/.test(value.b)) return null;
    if (value.k.some((part, index) => stringIndexes.includes(index)
      ? typeof part !== 'string'
      : typeof part !== 'number' || !Number.isFinite(part))) return null;
    return value;
  } catch {
    return null;
  }
}

function ratingKey(row) {
  return ratingSortKey(row);
}

function pointsKey(row) {
  return [num(row.points), String(row.userId || '')];
}

function compareQueryKey(key, cursorKey, fields) {
  if (key.every((part, index) => part === cursorKey[index])) return 0;
  for (let index = 0; index < fields.length; index += 1) {
    if (key[index] === cursorKey[index]) continue;
    const direction = fields[index].direction === 'desc' ? -1 : 1;
    return (key[index] < cursorKey[index] ? -1 : 1) * direction;
  }
  return 0;
}

/** 生成字典序游标条件；前序字段严格相等，当前字段按排序方向比较。 */
function keysetQuery(command, key, fields, before) {
  const _ = command;
  const conditions = fields.map(({ field, direction }, index) => {
    const condition = {};
    for (let earlier = 0; earlier < index; earlier += 1) condition[fields[earlier].field] = key[earlier];
    const isGt = before === (direction === 'desc');
    condition[field] = isGt ? _.gt(key[index]) : _.lt(key[index]);
    return condition;
  });
  return _.or(conditions);
}

function compileKeysetExpression($, key, fields, before) {
  return $.or(fields.map(({ field, direction }, index) => {
    const parts = [];
    for (let earlier = 0; earlier < index; earlier += 1) parts.push($.eq(['$' + fields[earlier].field, key[earlier]]));
    parts.push(before === (direction === 'desc')
      ? $.gt(['$' + field, key[index]])
      : $.lt(['$' + field, key[index]]));
    return $.and(parts);
  }));
}

function keywordExpression($, keyword) {
  if (!keyword) return $.literal(true);
  return $.or(keywordVariants(keyword).flatMap((variant) => [
    $.gte([$.indexOfCP(['$searchNick', $.literal(variant)]), 0]),
    $.gte([$.indexOfCP(['$searchReal', $.literal(variant)]), 0]),
  ]));
}

function nonEmpty($, ...values) {
  const fallback = values[values.length - 1];
  return values.slice(0, -1).reduceRight((acc, expr) => {
    const val = $.ifNull([expr, '']);
    return $.cond({ if: $.neq([val, '']), then: expr, else: acc });
  }, fallback);
}

function safeString($, expr) {
  return $.cond({
    if: $.and([$.gte([expr, '']), $.lt([expr, $.literal({})])]),
    then: expr,
    else: '',
  });
}

function afterResetExpr($, expr, resetTime) {
  const resetDate = $.dateFromString({ dateString: $.literal(resetTime) });
  const maxDate = $.dateFromString({ dateString: $.literal(LAST_MATCH_SENTINEL) });
  const directDateOk = $.and([$.gte([expr, resetDate]), $.lte([expr, maxDate])]);
  const rawStr = safeString($, expr);
  const parsed = $.cond({
    if: $.eq([rawStr, '']),
    then: null,
    else: $.dateFromString({
      dateString: rawStr,
      onError: null,
      onNull: null,
    }),
  });
  return $.or([
    directDateOk,
    $.and([$.neq([parsed, null]), $.gte([parsed, resetDate])]),
  ]);
}

function normalizedName($, userPath, rawField, derivedField) {
  const rawSafe = safeString($, '$' + userPath + '.' + rawField);
  const derivedSafe = safeString($, '$' + userPath + '.' + derivedField);
  const ready = $.and([
    $.eq(['$' + userPath + '.directoryVersion', 1]),
    $.neq([$.ifNull(['$' + userPath + '.' + derivedField, null]), null]),
  ]);
  return $.cond({
    if: ready,
    then: derivedSafe,
    else: $.toLower(rawSafe),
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

function searchNameExpressions($, options) {
  const nick = normalizedName($, 'account', 'nickName', 'directoryNickName');
  const real = normalizedName($, 'account', 'realName', 'directoryRealName');
  const rawNick = safeString($, '$account.nickName');
  const rawReal = safeString($, '$account.realName');
  const full = (options.privacyMaskEnabled === false || options.canSeeAllRealNames === true)
    ? $.literal(true)
    : (options.viewerId ? $.eq(['$userId', $.literal(String(options.viewerId))]) : $.literal(false));
  const nickLength = $.strLenCP(rawNick);
  const realLength = $.strLenCP(rawReal);
  const sameName = $.or([
    $.eq([rawNick, rawReal]),
    $.and([
      $.gte([nickLength, 2]),
      $.lt([nickLength, realLength]),
      $.eq([$.indexOfCP([rawReal, rawNick]), 0]),
    ]),
  ]);
  const searchNick = $.cond({
    if: $.and([$.neq([rawReal, '']), sameName]),
    then: maskRealExpression($, nick, full),
    else: nick,
  });
  const searchReal = maskRealExpression($, real, full);
  return { searchNick, searchReal };
}

function ratingBase(db, command, scope, options) {
  const _ = command;
  const $ = command.aggregate;
  const match = {
    schoolId: scope.schoolId,
    association: scope.association,
    pool: options.pool,
    memberStatus: 'active',
    matchCount: _.gt(0),
  };
  if (options.gender) match.gender = options.gender;
  if (options.onlyUserId) match.userId = options.onlyUserId;
  const wins = $.ifNull(['$wins', 0]);
  const losses = $.ifNull(['$losses', 0]);
  const played = $.add([wins, losses]);
  const names = options.keyword ? searchNameExpressions($, options) : null;
  const projectSpec = {
    _id: 0,
    userId: 1,
    pool: 1,
    gender: nonEmpty($, '$gender', '$account.gender', ''),
    elo: $.ifNull(['$elo', 0]),
    wins,
    losses,
    matchCount: 1,
    lastMatchTime: 1,
    nickName: $.ifNull(['$account.nickName', '']),
    realName: $.ifNull(['$account.realName', '']),
    avatarUrl: $.ifNull(['$account.avatarUrl', '']),
    ...(names ? { searchNick: names.searchNick, searchReal: names.searchReal } : {}),
    // 优先用写路径物化的排序键（C 路线）：命中时直接投影文档字段；
    // 老文档缺字段时回退到现算，保证历史数据仍可读（不依赖回填完成）。
    sortElo: $.ifNull(['$sortElo', $.ifNull(['$elo', 0])]),
    sortWinRate: $.ifNull(['$sortWinRate', $.cond({
      if: $.gt([played, 0]),
      then: $.trunc($.multiply([$.divide([wins, played]), WIN_RATE_SCALE])),
      else: 0,
    })]),
    sortWins: $.ifNull(['$sortWins', wins]),
    sortLast: $.ifNull(['$sortLast', nonEmpty($, '$lastMatchTime', LAST_MATCH_SENTINEL)]),
  };
  // 只留本校在册那一条：转校会保留原校的 transferred 行，不过滤会一评多行。
  // 用 size 计数而不是 unwind：既天然去重，也不把整条 school_members 文档
  // （studentId / seasonPointsByAssociation 等）拖进后续 $sort 的缓冲区。
  const activeMembership = $.filter({
    input: '$memberships',
    as: 'member',
    cond: $.and([
      $.eq(['$$member.schoolId', $.literal(scope.schoolId)]),
      $.eq(['$$member.status', 'active']),
    ]),
  });
  let pipe = db.collection(COLLECTIONS.memberRatings).aggregate()
    .match(match);
  if (options.keysetBefore) {
    pipe = pipe.match(keysetQuery(command, options.keysetBefore, RATING_FIELDS, true));
  }
  if (options.keysetAfter) {
    pipe = pipe.match(keysetQuery(command, options.keysetAfter, RATING_FIELDS, false));
  }
  return pipe
    .lookup({ from: COLLECTIONS.users, localField: 'userId', foreignField: '_id', as: 'account' })
    .unwind('$account')
    .match({ 'account.platformStatus': 'active', 'account.primarySchoolId': scope.schoolId })
    .lookup({ from: COLLECTIONS.schoolMembers, localField: 'userId', foreignField: 'userId', as: 'memberships' })
    .project({ ...projectSpec, activeMembershipCount: $.size(activeMembership) })
    .match({ activeMembershipCount: _.gt(0) });
}

const RATING_OUTPUT = {
  _id: 0, userId: 1, pool: 1, gender: 1, elo: 1, wins: 1, losses: 1, matchCount: 1,
  lastMatchTime: 1, nickName: 1, realName: 1, avatarUrl: 1, sortWinRate: 1, sortWins: 1, sortLast: 1, sortElo: 1,
};

async function readRatingByUser(db, command, scope, options = {}) {
  if (typeof options.userId !== 'string' || !options.userId) return null;
  // 取本人这一行时限定 userId；算分母/名次时必须去掉 onlyUserId，否则 total 恒为 1。
  const rowQuery = { ...options, keyword: '', onlyUserId: options.userId };
  const rows = rowsOf(await ratingBase(db, command, scope, rowQuery)
    .match({ userId: options.userId }).limit(1).project(RATING_OUTPUT).end());
  const row = rows[0];
  if (!row) return null;
  // 【物化排序键下推】（2026-11-29 C 路线）：ratingBase 的 project 已产出五段现算键
  // （sortElo/sortWinRate/sortWins/sortLast/userId），与评级文档上物化的同名字段同口径。
  // 【名次与总数合并成一趟】（2026-12-13 复核）原来拆成两趟 count：一趟按
  // keysetBefore 数「之前多少人」，一趟数全池。合并成一次 `$group` 的两个累加器，
  // 日常个人档案页（skipTotal 不为 true）每打开一次少一趟全池聚合。
  // 但榜单「我的名次」热路径传 skipTotal: true，只要名次：此时必须保留
  // keysetBefore 前置下推到两次 $lookup 之前，只对排在本人之前的行做联表；
  // 否则联表范围从「之前的行」放大到全池，RPC 次数没省、数据库侧开销反而翻倍。
  // 资格复查（账号 active/本校 + 会籍 active）仍在 ratingBase 的两次 lookup 里保留。
  const countQuery = { ...options, keyword: '' };
  delete countQuery.onlyUserId;
  const key = ratingKey(row);
  if (options.skipTotal === true) {
    const beforeRows = rowsOf(await ratingBase(db, command, scope,
      { ...countQuery, keysetBefore: key }).count('total').end());
    return { ...row, rank: num(beforeRows.length ? beforeRows[0].total : 0) + 1, total: 0 };
  }
  const $ = command.aggregate;
  const counts = rowsOf(await ratingBase(db, command, scope, countQuery).group({
    _id: null,
    total: $.sum(1),
    before: $.sum($.cond({
      if: compileKeysetExpression($, key, RATING_FIELDS, true), then: 1, else: 0,
    })),
  }).end());
  const count = counts[0] || {};
  return {
    ...row,
    rank: num(count.before) + 1,
    total: num(count.total),
  };
}

function ratingRankGroup($, rows, keyword) {
  const spec = { _id: null, total: $.sum($.cond({ if: keywordExpression($, keyword), then: 1, else: 0 })) };
  rows.forEach((row, index) => {
    spec['r' + index] = $.sum($.cond({ if: compileKeysetExpression($, ratingKey(row), RATING_FIELDS, true), then: 1, else: 0 }));
  });
  return spec;
}

async function readRatingPage(db, command, scope, options = {}) {
  const query = { ...options, keyword: normalizeKeyword(options.keyword) };
  const sig = signature(scope, 'rating', query);
  const cursor = query.cursor ? decodeCursor(query.cursor, sig, RATING_FIELDS.length, [3, 4]) : null;
  if (query.cursor && !cursor) return { invalidCursor: true, rows: [], total: 0, hasMore: false, nextCursor: '' };
  if (cursor) {
    const boundaryRows = rowsOf(await ratingBase(db, command, scope,
      { ...query, onlyUserId: cursor.k[cursor.k.length - 1] })
      .match({ userId: cursor.k[cursor.k.length - 1] }).limit(1).project(RATING_OUTPUT).end());
    const boundary = boundaryRows[0];
    if (!boundary || rankBoundaryHash(boundary, query) !== cursor.b
      || compareQueryKey(ratingKey(boundary), cursor.k, RATING_FIELDS) !== 0) {
      return { resetRequired: true, rows: [], total: 0, hasMore: false, nextCursor: '' };
    }
  }
  let pageQuery = ratingBase(db, command, scope, cursor ? { ...query, keysetAfter: cursor.k } : query);
  if (query.keyword) pageQuery = pageQuery.match(command.expr(keywordExpression(command.aggregate, query.keyword)));
  const limit = Math.max(1, Math.min(Number(query.limit) || 20, 50));
  // 云开发聚合 sort 只接受 1/-1；'desc'/'asc' 是排序键的方向语义，不能直接下推。
  const sortSpec = Object.fromEntries(RATING_FIELDS.map(({ field, direction }) => [field, direction === 'desc' ? -1 : 1]));
  const fetched = rowsOf(await pageQuery.sort(sortSpec)
    .limit(limit + 1).project(RATING_OUTPUT).end());
  const page = fetched.slice(0, limit);
  const hasMore = fetched.length > limit;
  const nextCursor = hasMore && page.length
    ? encodeCursor({ sig, key: ratingKey(page[page.length - 1]), boundary: page[page.length - 1] }, query)
    : '';
  if (page.length === 0) {
    if (!cursor) return { rows: [], total: 0, hasMore: false, nextCursor: '' };
    let emptyTotalQuery = ratingBase(db, command, scope, query);
    if (query.keyword) emptyTotalQuery = emptyTotalQuery.match(command.expr(keywordExpression(command.aggregate, query.keyword)));
    const counted = rowsOf(await emptyTotalQuery.count('total').end());
    return { rows: [], total: num(counted.length ? counted[0].total : 0), hasMore: false, nextCursor: '' };
  }
  // 首屏没有关键词与游标时，这一页就是从榜首开始的前 N 名：名次即页内序号。
  // 多取的那一条已回答「有没有下一页」：没取满就说明这一页含全部命中行，total 即页长，
  // 不必再跑一趟计数聚合；取满（hasMore）时才需要 count。
  // 另：不为名次再跑一遍 51 路条件聚合（真云上最贵的一段）。
  if (!query.keyword && !cursor) {
    const rows = page.map((row, index) => ({ ...row, rank: index + 1 }));
    if (!hasMore) return { rows, total: page.length, hasMore, nextCursor };
    const counted = rowsOf(await ratingBase(db, command, scope, query).count('total').end());
    return { rows, total: num(counted.length ? counted[0].total : 0), hasMore, nextCursor };
  }
  // 仅游标翻页（无关键词）时只需 2 路条件聚合：首条之前人数 + 总数，页内名次依次递增。
  if (!query.keyword && cursor) {
    const $ = command.aggregate;
    const counts = rowsOf(await ratingBase(db, command, scope, query).group({
      _id: null,
      total: $.sum(1),
      before: $.sum($.cond({ if: compileKeysetExpression($, ratingKey(page[0]), RATING_FIELDS, true), then: 1, else: 0 })),
    }).end());
    const count = counts[0] || {};
    const firstRank = num(count.before) + 1;
    return {
      rows: page.map((row, index) => ({ ...row, rank: firstRank + index })),
      total: num(count.total),
      hasMore,
      nextCursor,
    };
  }
  const counts = rowsOf(await ratingBase(db, command, scope, query)
    .group(ratingRankGroup(command.aggregate, page, query.keyword)).end());
  const count = counts[0] || {};
  const resultRows = page.map((row, index) => ({ ...row, rank: num(count['r' + index]) + 1 }));
  return {
    rows: resultRows,
    total: num(count.total),
    hasMore,
    nextCursor,
  };
}

function eventAmountExpression($) {
  const placement = '$results.placement';
  const base = $.switch({
    branches: [
      { case: $.in([placement, $.literal([1, '1'])]), then: 20 },
      { case: $.in([placement, $.literal([2, '2'])]), then: 14 },
      { case: $.in([placement, $.literal([3, '3'])]), then: 10 },
      { case: $.in([placement, $.literal([4, '4'])]), then: 7 },
      { case: $.in([placement, $.literal([5, 6, 7, 8, '5', '6', '7', '8'])]), then: 4 },
    ],
    default: 0,
  });
  const multiplier = $.switch({
    branches: [
      { case: $.in(['$level', $.literal([1, '1'])]), then: 4 },
      { case: $.in(['$level', $.literal([2, '2'])]), then: 2 },
    ],
    default: 1,
  });
  return $.add([2, $.multiply([base, multiplier])]);
}

function validResetTime(value) {
  return value && Number.isFinite(new Date(value).getTime());
}

function pointsBase(db, command, scope, options, materialized) {
  const _ = command;
  const $ = command.aggregate;
  const association = scope.association;
  const match = { schoolId: scope.schoolId, status: 'active' };
  if (options.onlyUserId) match.userId = options.onlyUserId;
  if (options.userIds) {
    delete match.status;
    match.userId = _.in(options.userIds);
  }
  const pointsPath = 'seasonPointsByAssociation.' + association;
  if (materialized) match[pointsPath] = _.gt(0);
  // keyset 条件（名次计数 / 游标翻页）在物化分支下压到 $lookup(users) 之前：
  // 先按积分边界缩小行集，再只对命中的行做账号联表与资格复查。
  const applyKeyset = (query) => {
    let next = query;
    if (options.keysetBefore) next = next.match(keysetQuery(command, options.keysetBefore, POINTS_FIELDS, true));
    if (options.keysetAfter) next = next.match(keysetQuery(command, options.keysetAfter, POINTS_FIELDS, false));
    return next;
  };
  let query = db.collection(COLLECTIONS.schoolMembers).aggregate().match(match);
  if (materialized) {
    query = applyKeyset(query.addFields({ points: '$' + pointsPath }));
  }
  if (!options.userIds) {
    query = query.lookup({ from: COLLECTIONS.users, localField: 'userId', foreignField: '_id', as: 'account' })
      .unwind('$account')
      .match({ 'account.platformStatus': 'active', 'account.primarySchoolId': scope.schoolId });
  }
  if (!materialized) {
    const resetTime = validResetTime(options.season && options.season.resetTime)
      ? new Date(options.season.resetTime).toISOString()
      : '';
    const eventMatch = {
      schoolId: scope.schoolId,
      association,
      status: EVENT_STATUS.FINISHED,
      matchType: _.neq(MATCH_TYPE.DOUBLES),
      pool: _.neq(RATING_POOL.DOUBLES),
      hostScope: _.neq(EVENT_HOST_SCOPE.COLLEGE),
      pointsEnabled: _.neq(false),
    };
    if (options.onlyUserId) eventMatch['results.userId'] = options.onlyUserId;
    if (options.userIds) eventMatch['results.userId'] = _.in(options.userIds);
    let events = $.pipeline().match(eventMatch);
    if (resetTime) {
      events = events
        .addFields({ endedAt: nonEmpty($, '$finishedAt', '$endTime', '$startTime', '') })
        .match(_.expr(afterResetExpr($, '$endedAt', resetTime)));
    }
    if (!options.onlyUserId) {
      events = events.match(_.expr($.in([
        '$$userId',
        $.cond({ if: $.isArray('$results'), then: '$results.userId', else: $.literal([]) }),
      ])));
    }
    events = events
      .unwind('$results')
      .match(_.expr($.eq(['$results.userId', '$$userId'])))
      .project({ _id: 0, amount: eventAmountExpression($) })
      .group({ _id: null, total: $.sum('$amount') });

    const regMatch = {
      schoolId: scope.schoolId,
      association,
      signupStatus: TRAINING_SIGNUP_STATUS.REGISTERED,
      attendanceStatus: ATTENDANCE_STATUS.CONFIRMED,
    };
    if (options.onlyUserId) regMatch.userId = options.onlyUserId;
    if (options.userIds) regMatch.userId = _.in(options.userIds);
    let registrations = $.pipeline().match(regMatch);
    if (!options.onlyUserId) {
      registrations = registrations.match(_.expr($.eq(['$userId', '$$userId'])));
    }
    const trainingPipe = $.pipeline()
      .match({
        schoolId: scope.schoolId,
        association,
        status: _.neq(TRAINING_STATUS.CANCELED),
      })
      .match(_.expr($.eq(['$_id', '$$tid'])))
      .limit(1)
      .project({ _id: 1, startAt: 1 });
    registrations = registrations
      .lookup({
        from: COLLECTIONS.associationTrainings,
        let: { tid: '$trainingId' },
        pipeline: trainingPipe.done(),
        as: 'training',
      })
      .unwind('$training')
      .addFields({ effectiveAt: nonEmpty($, '$pointEffectiveAt', '$training.startAt', '') });
    if (resetTime) {
      registrations = registrations.match(_.expr(afterResetExpr($, '$effectiveAt', resetTime)));
    }
    registrations = registrations.group({ _id: '$trainingId' }).project({ _id: 1 });
    query = query
      .lookup({ from: COLLECTIONS.events, let: { userId: '$userId' }, pipeline: events.done(), as: 'eventPoint' })
      .lookup({ from: COLLECTIONS.trainingRegistrations, let: { userId: '$userId' }, pipeline: registrations.done(), as: 'trainingFacts' })
      .addFields({ points: $.add([
        $.ifNull([$.arrayElemAt(['$eventPoint.total', 0]), 0]),
        $.size('$trainingFacts'),
      ]) });
    // 未物化分支的 points 是现算字段，keyset 必须排在 addFields 之后。
    query = applyKeyset(query);
  }
  if (options.userIds) return query.project({ _id: 0, userId: 1, points: 1 });
  // 物化分支首阶段已按 seasonPoints>0 过滤（addFields 后 points 即该值），不再重复 match。
  if (!materialized) query = query.match({ points: _.gt(0) });
  const names = options.keyword ? searchNameExpressions($, options) : null;
  return query
    .project({
      _id: 0, userId: 1, points: 1,
      nickName: $.ifNull(['$account.nickName', '']),
      realName: $.ifNull(['$account.realName', '']),
      avatarUrl: $.ifNull(['$account.avatarUrl', '']),
      gender: $.ifNull(['$account.gender', '']),
      ...(names ? { searchNick: names.searchNick, searchReal: names.searchReal } : {}),
    });
}

const POINTS_OUTPUT = { _id: 0, userId: 1, points: 1, nickName: 1, realName: 1, avatarUrl: 1, gender: 1 };

function pointsRankGroup($, rows, keyword) {
  const spec = { _id: null, total: $.sum($.cond({ if: keywordExpression($, keyword), then: 1, else: 0 })) };
  rows.forEach((row, index) => {
    spec['r' + index] = $.sum($.cond({ if: compileKeysetExpression($, pointsKey(row), POINTS_FIELDS, true), then: 1, else: 0 }));
  });
  return spec;
}

/**
 * 本协会的积分是否可以直接用会员行上的物化值。
 *
 * 【为什么只信代际，不再逐行巡检】（2026-12-13 B1）
 * 原实现在这里跑一次 `schoolMembers` 聚合，找「行版本比代际新」或「有分但锚点
 * 不是本赛季」的脏行。那条查询的过滤字段都不在索引里，正常（没有脏行）时
 * `limit(1)` 短路不了，等于**每次打开积分榜/搜索/个人名次都把本校全部在册会员
 * 逐条取出来再丢 0 行**。而它真正能防的只剩「手改库/外部导入」：
 *   · 重算中途失败 → 不写 `pointsSettledVersion`，这里 `isSettled` 已经是 false；
 *   · 增量写（签到/结算）→ 行上的值与代际在同一事务里推进；
 *   · 读整批会员行的路径（成绩页/成员面板）→ 仍由 `settledPointsOf` 逐行校验，
 *     那份行本来就在内存里，校验不额外付读。
 * 所以行级巡检收到诊断通道（`getSchoolRanking` 的 `diagnose`，见 school-rank-service
 * 的 `auditPointsDrift`），热路径只比代际。
 */
function pointsMaterialized(season) {
  return isSettled(season || {});
}

async function readPointsPosition(db, command, scope, options = {}) {
  if (options.season?.pointsKnownEmpty && isSettled(options.season)) return null;
  const query = { ...options, keyword: '' };
  const materialized = pointsMaterialized(query.season);
  const fetched = rowsOf(await pointsBase(db, command, scope,
    { ...query, onlyUserId: options.userId }, materialized)
    .limit(1).project(POINTS_OUTPUT).end());
  const row = fetched[0];
  if (!row) return null;
  const counts = rowsOf(await pointsBase(db, command, scope,
    { ...query, keysetBefore: pointsKey(row) }, materialized).count('total').end());
  return { ...row, rank: num(counts.length ? counts[0].total : 0) + 1 };
}

async function readPointsPage(db, command, scope, options = {}) {
  const query = { ...options, keyword: normalizeKeyword(options.keyword) };
  const sig = signature(scope, 'points', query);
  const cursor = query.cursor ? decodeCursor(query.cursor, sig, POINTS_FIELDS.length, [1]) : null;
  if (query.cursor && !cursor) return { invalidCursor: true, rows: [], total: 0, hasMore: false, nextCursor: '' };
  if (query.season?.pointsKnownEmpty && isSettled(query.season)) {
    return { ...(cursor ? { resetRequired: true } : {}), rows: [], total: 0, hasMore: false, nextCursor: '' };
  }
  const materialized = pointsMaterialized(query.season);
  if (cursor) {
    const boundaryRows = rowsOf(await pointsBase(db, command, scope,
      { ...query, onlyUserId: cursor.k[1] }, materialized)
      .limit(1).project(POINTS_OUTPUT).end());
    const boundary = boundaryRows[0];
    if (!boundary || rankBoundaryHash(boundary, query) !== cursor.b
      || compareQueryKey(pointsKey(boundary), cursor.k, POINTS_FIELDS) !== 0) {
      return { resetRequired: true, rows: [], total: 0, hasMore: false, nextCursor: '' };
    }
  }
  let pageQuery = pointsBase(db, command, scope,
    cursor ? { ...query, keysetAfter: cursor.k } : query, materialized);
  if (query.keyword) pageQuery = pageQuery.match(command.expr(keywordExpression(command.aggregate, query.keyword)));
  const limit = Math.max(1, Math.min(Number(query.limit) || 20, 50));
  const fetched = rowsOf(await pageQuery.sort({ points: -1, userId: 1 })
    .limit(limit + 1).project(POINTS_OUTPUT).end());
  const page = fetched.slice(0, limit);
  const hasMore = fetched.length > limit;
  const nextCursor = hasMore && page.length
    ? encodeCursor({ sig, key: pointsKey(page[page.length - 1]), boundary: page[page.length - 1] }, query)
    : '';
  if (page.length === 0) {
    if (!cursor) return { rows: [], total: 0, hasMore: false, nextCursor: '' };
    let emptyTotalQuery = pointsBase(db, command, scope, query, materialized);
    if (query.keyword) emptyTotalQuery = emptyTotalQuery.match(command.expr(keywordExpression(command.aggregate, query.keyword)));
    const counted = rowsOf(await emptyTotalQuery.count('total').end());
    return { rows: [], total: num(counted.length ? counted[0].total : 0), hasMore: false, nextCursor: '' };
  }
  // 与等级榜同一取舍：首屏无名次歧义，序号即名次；没取满时总数即页长，
  // 只有取满（hasMore）才多跑一趟 count。
  if (!query.keyword && !cursor) {
    const rows = page.map((row, index) => ({ ...row, rank: index + 1 }));
    if (!hasMore) return { rows, total: page.length, hasMore, nextCursor };
    const counted = rowsOf(await pointsBase(db, command, scope, query, materialized).count('total').end());
    return { rows, total: num(counted.length ? counted[0].total : 0), hasMore, nextCursor };
  }
  if (!query.keyword && cursor) {
    const $ = command.aggregate;
    const counts = rowsOf(await pointsBase(db, command, scope, query, materialized).group({
      _id: null,
      total: $.sum(1),
      before: $.sum($.cond({ if: compileKeysetExpression($, pointsKey(page[0]), POINTS_FIELDS, true), then: 1, else: 0 })),
    }).end());
    const count = counts[0] || {};
    const firstRank = num(count.before) + 1;
    return {
      rows: page.map((row, index) => ({ ...row, rank: firstRank + index })),
      total: num(count.total),
      hasMore,
      nextCursor,
    };
  }
  const counts = rowsOf(await pointsBase(db, command, scope, query, materialized)
    .group(pointsRankGroup(command.aggregate, page, query.keyword)).end());
  const count = counts[0] || {};
  return {
    rows: page.map((row, index) => ({ ...row, rank: num(count['r' + index]) + 1 })),
    total: num(count.total),
    hasMore,
    nextCursor,
  };
}

module.exports = {
  readRatingPage,
  readRatingByUser,
  readPointsPage,
  readPointsPosition,
  readPointsByUsers: async (db, command, scope, options) => {
    if (!options.userIds.length) return [];
    return rowsOf(await pointsBase(db, command, scope, options, false).end());
  },
};
