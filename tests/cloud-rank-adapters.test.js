/**
 * 云侧榜单/运动会计数适配器的下推契约。
 *
 * 这些适配器只在云端执行，内存仓储测试覆盖不到；这里用严格校验算子签名、
 * 拒绝裸 MongoDB `$` 操作符的假聚合器钉住最容易在真云静默出错的事：
 *   1. 聚合 sort 只能下推 1/-1（云开发不接受 'asc'/'desc'）；
 *   2. 首屏无名次歧义时不再跑条件聚合；没取满时总数即页长、不再 count，取满才 count；
 *   3. 获奖人数只统计正式发布快照（published 且 official !== false），且显式带 limit(1000)；
 *   4. `strLenCP`/`toLower`/`size` 等单目算子绝不能错传数组；
 *   5. 全阶段禁止裸 `$gt`/`$or`/`$expr`/`$sum` 等原生 MongoDB 操作符键混入 SDK 管道。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const {
  readRatingPage, readRatingByUser, readPointsPage, readPointsPosition, readPointsByUsers,
} = require('../cloudfunctions/data/src/adapters/rank-page.js');
const {
  COLLEGE_COUNT_LIMIT, readMeetAwardeeCounts, readMeetParticipantCounts, readMeetOfficialCount,
} = require('../cloudfunctions/data/src/adapters/meet-standing-counts.js');
const {
  memoryMeetAwardeeCounts, memoryMeetParticipantCounts,
} = require('../src/server/services/meet-standing-query.js');

const scope = { schoolId: 'muc', association: 'pkb' };
const meetScope = { schoolId: 'muc', meetId: 'meet-1' };

const UNARY_AGG_OPS = new Set(['strLenCP', 'toLower', 'size', 'sum', 'addToSet', 'first', 'isArray', 'trunc']);
const ANY_SINGLE_AGG_OPS = new Set(['literal']);
const ARRAY_AGG_OPS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'and', 'or', 'not', 'in',
  'ifNull', 'add', 'subtract', 'multiply', 'divide', 'concat', 'indexOfCP', 'substrCP', 'arrayElemAt',
]);
const OBJECT_AGG_OPS = new Set(['cond', 'switch', 'dateFromString', 'filter']);
const RAW_MONGO_KEYS = new Set([
  '$gt', '$lt', '$gte', '$lte', '$ne', '$in', '$nin', '$exists',
  '$or', '$and', '$expr', '$sum', '$cond', '$addToSet', '$size', '$type', '$not',
]);

/** 严格模拟 wx-server-sdk 的 db.command 与 db.command.aggregate，校验参数签名。 */
function strictCommand() {
  const makePipeline = () => {
    const stages = [];
    const pipe = new Proxy({}, {
      get(_target, method) {
        if (method === 'done') return () => stages;
        return (...args) => { stages.push([method, ...args]); return pipe; };
      },
    });
    return pipe;
  };
  const aggregate = new Proxy({}, {
    get(_target, key) {
      if (key === 'pipeline') return () => makePipeline();
      return (arg, ...rest) => {
        if (rest.length > 0) throw new Error(`聚合算子 ${String(key)} 只接受单个参数`);
        if (ANY_SINGLE_AGG_OPS.has(key)) {
          return { op: key, args: [arg] };
        }
        if (UNARY_AGG_OPS.has(key)) {
          if (Array.isArray(arg)) throw new Error(`单目聚合算子 ${String(key)} 禁止传入数组`);
          return { op: key, args: [arg] };
        }
        if (ARRAY_AGG_OPS.has(key)) {
          if (!Array.isArray(arg)) throw new Error(`聚合算子 ${String(key)} 必须传入数组参数`);
          return { op: key, args: arg };
        }
        if (OBJECT_AGG_OPS.has(key)) {
          if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
            throw new Error(`聚合算子 ${String(key)} 必须传入对象参数`);
          }
          return { op: key, args: [arg] };
        }
        throw new Error(`未登记的聚合算子：${String(key)}`);
      };
    },
  });
  const command = {
    aggregate,
    and: (list) => {
      if (!Array.isArray(list)) throw new Error('command.and 必须传入数组');
      return { cmd: 'and', args: list };
    },
    or: (list) => {
      if (!Array.isArray(list)) throw new Error('command.or 必须传入数组');
      return { cmd: 'or', args: list };
    },
    in: (list) => {
      if (!Array.isArray(list)) throw new Error('command.in 必须传入数组');
      return { cmd: 'in', args: list };
    },
    nin: (list) => {
      if (!Array.isArray(list)) throw new Error('command.nin 必须传入数组');
      return { cmd: 'nin', args: list };
    },
  };
  for (const op of ['expr', 'gt', 'gte', 'lt', 'lte', 'neq', 'exists']) {
    command[op] = (arg) => ({ cmd: op, args: [arg] });
  }
  return command;
}

/** 递归断言任何聚合阶段与子管道都不包含裸 MongoDB `$` 操作符键。 */
function assertNoRawMongoOperators(node, path = 'root') {
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertNoRawMongoOperators(item, `${path}[${index}]`));
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    assert.ok(!RAW_MONGO_KEYS.has(key), `发现裸 MongoDB 操作符 ${key} 于 ${path}`);
    assertNoRawMongoOperators(value, `${path}.${key}`);
  }
}

/** 只记录阶段的聚合链：end 永远返回空页，不执行表达式。 */
function recordingDb() {
  const calls = [];
  const command = strictCommand();
  const makeChain = () => {
    const chain = new Proxy({}, {
      get(_target, method) {
        if (method === 'end') return async () => ({ list: [] });
        return (...args) => { calls.push([method, ...args]); return chain; };
      },
    });
    return chain;
  };
  return { calls, command, db: { command, collection: () => ({ aggregate: () => makeChain() }) } };
}

test('等级榜首屏：sort 只下推 1/-1；未取满时总数即页长，取满才多跑一趟 count，且不跑条件聚合', async () => {
  const row = { userId: 'u1', elo: 1800, wins: 2, losses: 1, sortLast: '2026-01-01T00:00:00.000Z' };
  const short = queuedDb([[row]]);
  const result = await readRatingPage(short.db, strictCommand(), scope, { pool: 'singles', limit: 20 });

  const sortCall = short.calls.find(call => call[0] === 'sort');
  assert.ok(sortCall, '必须下推排序');
  assert.deepEqual(sortCall[1], { sortElo: -1, sortWinRate: -1, sortWins: -1, sortLast: 1, userId: 1 });
  for (const direction of Object.values(sortCall[1])) {
    assert.ok(direction === 1 || direction === -1, `排序方向必须是 1/-1，实际 ${direction}`);
  }
  assert.ok(!short.calls.some(call => call[0] === 'group'), '首屏名次即页内序号，不应再跑条件聚合');
  assert.ok(!short.calls.some(call => call[0] === 'count'), '没取满时这一页就是全部命中行，不必再 count');
  assertNoRawMongoOperators(short.calls);
  assert.equal(result.total, 1);
  assert.equal(result.rows[0].rank, 1);
  assert.equal(result.hasMore, false);

  // 取满一页（多取的那条存在）时页长已不等于总数，必须仍然 count。
  const full = queuedDb([[row, { ...row, userId: 'u2' }], [{ total: 9 }]]);
  const paged = await readRatingPage(full.db, strictCommand(), scope, { pool: 'singles', limit: 1 });
  assert.ok(full.calls.some(call => call[0] === 'count'), '取满时总数仍需 count');
  assert.equal(paged.total, 9);
  assert.equal(paged.hasMore, true);
});

test('等级榜关键词搜索：关键词下推 _.expr，非空页保留原名次计数（无裸 $ 操作符）', async () => {
  const row = { userId: 'u1', elo: 1800, wins: 2, losses: 1, sortLast: '2026-01-01T00:00:00.000Z' };
  const { db, calls } = queuedDb([[row], [{ total: 1, r0: 0 }]]);
  const result = await readRatingPage(db, strictCommand(), scope, { pool: 'singles', keyword: '张', limit: 20 });

  assert.ok(calls.some(call => call[0] === 'match' && call[1] && call[1].cmd === 'expr'), '关键词必须通过 command.expr 下推');
  assert.ok(calls.some(call => call[0] === 'group'), '搜索非空页需要条件计数给出原榜名次');
  assert.equal(result.rows[0].rank, 1);
  assertNoRawMongoOperators(calls);
});

test('积分榜排序：points 降序、userId 升序，均使用数字方向且无裸 $ 操作符', async () => {
  const { db, command, calls } = recordingDb();
  await readPointsPage(db, command, scope, { limit: 20 });

  const sortCall = calls.find(call => call[0] === 'sort');
  assert.deepEqual(sortCall[1], { points: -1, userId: 1 });
  assert.ok(!calls.some(call => call[0] === 'group'), '首屏不应再跑条件聚合');
  assertNoRawMongoOperators(calls);
});

test('已证明为空的积分榜不查询学校会员，事实重建按本页用户过滤', async () => {
  const { db, command, calls } = recordingDb();
  const season = { version: 0, pointsSettledVersion: 0, pointsSchemaVersion: 3, pointsKnownEmpty: true };
  assert.deepEqual(await readPointsPage(db, command, scope, { season }), {
    rows: [], total: 0, hasMore: false, nextCursor: '',
  });
  assert.equal(await readPointsPosition(db, command, scope, { season, userId: 'u1' }), null);
  assert.deepEqual(calls, []);

  const userIds = ['u1', 'u2'];
  await readPointsByUsers(db, command, scope, { season, userIds });
  const inUsers = { cmd: 'in', args: userIds };
  assert.deepEqual(calls[0], ['match', { schoolId: 'muc', userId: inUsers }]);
  assert.equal(calls.filter(stage => stage[0] === 'lookup').length, 2);
  const events = calls.find(stage => stage[0] === 'lookup' && stage[1].from === 'events');
  const signIns = calls.find(stage => stage[0] === 'lookup' && stage[1].from === 'training_registrations');
  assert.deepEqual(events[1].pipeline[0][1]['results.userId'], inUsers);
  assert.deepEqual(signIns[1].pipeline[0][1].userId, inUsers);
  assertNoRawMongoOperators(calls);
});

test('运动会获奖人数：只统计正式发布快照，显式 limit(1000) 且无裸 $ 操作符', async () => {
  const { db, command, calls } = recordingDb();
  await readMeetAwardeeCounts(db, meetScope, command);

  const firstMatch = calls.find(call => call[0] === 'match');
  assert.equal(firstMatch[1].status, 'published');
  assert.deepEqual(firstMatch[1].official, { cmd: 'neq', args: [false] });
  const limitCall = calls.find(call => call[0] === 'limit');
  assert.deepEqual(limitCall, ['limit', COLLEGE_COUNT_LIMIT]);
  assert.equal(COLLEGE_COUNT_LIMIT, 1000);
  assertNoRawMongoOperators(calls);
});

test('运动会参赛人数：只统计通过审核的报名，显式 limit(1000) 且无裸 $ 操作符', async () => {
  const { db, command, calls } = recordingDb();
  await readMeetParticipantCounts(db, meetScope, command);

  const firstMatch = calls.find(call => call[0] === 'match');
  assert.equal(firstMatch[1].cmd, 'and');
  assert.equal(firstMatch[1].args[0].status, 'approved');
  const limitCall = calls.find(call => call[0] === 'limit');
  assert.deepEqual(limitCall, ['limit', COLLEGE_COUNT_LIMIT]);
  assertNoRawMongoOperators(calls);
});

test('运动会正式成绩计数：使用 command.neq 且无裸 $ 操作符', async () => {
  const { db, command, calls } = recordingDb();
  await readMeetOfficialCount(db, meetScope, command);
  assert.ok(calls.some(call => call[0] === 'count'));
  assertNoRawMongoOperators(calls);
});

test('内存获奖人数与云端同口径：草稿与非正式快照不计入', () => {
  const events = [{ _id: 'e1', ...meetScope, status: 'active' }];
  const publications = [
    { _id: 'draft', ...meetScope, eventKey: 'e1', status: 'draft', official: true,
      rows: [{ collegeId: 'c1', rank: 1, userIds: ['u1'] }] },
    { _id: 'heat', ...meetScope, eventKey: 'e1', status: 'published', official: false,
      rows: [{ collegeId: 'c1', rank: 1, userIds: ['u2'] }] },
    // official 缺省按正式处理（旧数据兼容），与云端 $ne:false 一致
    { _id: 'legacy', ...meetScope, eventKey: 'e1', status: 'published',
      rows: [{ collegeId: 'c1', rank: 2, userIds: ['u3'] }] },
    { _id: 'official', ...meetScope, eventKey: 'e1', status: 'published', official: true,
      rows: [{ collegeId: 'c1', rank: 2, userIds: ['u4'] }] },
    { _id: 'deleted-event', ...meetScope, eventKey: 'e2', status: 'published', official: true,
      rows: [{ collegeId: 'c1', rank: 1, userIds: ['u5'] }] },
  ];
  assert.deepEqual(memoryMeetAwardeeCounts(publications, events, meetScope), { c1: 2 });
  assert.deepEqual(memoryMeetParticipantCounts([], events, meetScope), {});
});

/** 按调用次序返回预设页，用来走到「游标边界校验」这条只在真实翻页时触发的分支。 */
function queuedDb(responses) {
  let index = 0;
  const calls = [];
  const chain = new Proxy({}, {
    get(_target, method) {
      if (method === 'end') return async () => ({ list: responses[index++] || [] });
      return (...args) => { calls.push([method, ...args]); return chain; };
    },
  });
  return { calls, db: { collection: () => ({ aggregate: () => chain }) } };
}

function boundaryCursor(sig, key, row) {
  const b = createHash('sha256')
    .update(JSON.stringify([row.nickName || '', row.realName || ''])).digest('hex').slice(0, 16);
  return encodeURIComponent(JSON.stringify({ v: 1, q: sig, k: key, b }));
}

test('云端等级榜与积分榜仅用当前权限可见的姓名生成游标', async () => {
  const boundary = {
    userId: 'u1', nickName: '张小三', realName: '张小三', points: 100,
    elo: 1800, wins: 1, losses: 1, sortLast: '2026-01-01T00:00:00.000Z',
  };
  const renamed = { ...boundary, nickName: '张大三', realName: '张大三' };
  const next = { ...boundary, userId: 'u2', points: 50, elo: 1500 };
  for (const readPage of [readRatingPage, readPointsPage]) {
    const command = strictCommand();
    const options = { pool: 'singles', limit: 1, viewerId: 'viewer' };
    const first = await readPage(queuedDb([[boundary, next], [{ total: 2 }]]).db, command, scope, options);
    const cursor = JSON.parse(decodeURIComponent(first.nextCursor));
    const visibleHash = createHash('sha256').update(JSON.stringify(['张*三', '张*三'])).digest('hex').slice(0, 16);
    assert.equal(cursor.b, visibleHash);
    const second = await readPage(queuedDb([[renamed], [next], [{ total: 2, before: 1 }]]).db,
      command, scope, { ...options, cursor: first.nextCursor });
    assert.equal(second.rows[0].userId, 'u2');

    const self = await readPage(queuedDb([[boundary, next], [{ total: 2 }]]).db,
      command, scope, { ...options, viewerId: 'u1' });
    assert.notEqual(JSON.parse(decodeURIComponent(self.nextCursor)).b, visibleHash);
  }
});

test('等级榜带游标翻页：边界键校验不引用未定义变量且无裸 $ 操作符', async () => {
  const boundary = {
    userId: 'u1', nickName: '张三', realName: '张三',
    elo: 1800, wins: 1, losses: 1, sortLast: '2026-01-01T00:00:00.000Z',
  };
  const cursor = boundaryCursor(
    JSON.stringify([scope.schoolId, scope.association, 'singles', '', '']),
    [1800, 5e11, 1, '2026-01-01T00:00:00.000Z', 'u1'], { nickName: '张*', realName: '张*' },
  );
  const { db, calls } = queuedDb([[boundary], [boundary], []]);
  const result = await readRatingPage(db, strictCommand(), scope,
    { pool: 'singles', cursor, limit: 20 });
  assert.ok(!result.invalidCursor && !result.resetRequired, JSON.stringify(result));
  assert.equal(result.rows.length, 1);
  // 无关键词仅带游标翻页走 2 路聚合，不再展开 51 路条件 group。
  const groupCall = calls.find(call => call[0] === 'group');
  assert.ok(groupCall, '续页需要 2 路条件聚合给出起始名次与总数');
  assert.deepEqual(Object.keys(groupCall[1]).sort(), ['_id', 'before', 'total']);
  assertNoRawMongoOperators(calls);
});

test('积分榜带游标翻页：边界键校验、2 路续页计数与空页短路均无裸 $ 操作符', async () => {
  const boundary = { userId: 'u1', points: 100, nickName: '张三', realName: '张三' };
  const cursor = boundaryCursor(
    JSON.stringify([scope.schoolId, scope.association, '', 0, -1, '']),
    [100, 'u1'], { nickName: '张*', realName: '张*' },
  );
  const { db, calls } = queuedDb([[boundary], [boundary], [{ total: 10, before: 5 }]]);
  const result = await readPointsPage(db, strictCommand(), scope,
    { cursor, limit: 20 });
  assert.ok(!result.invalidCursor && !result.resetRequired, JSON.stringify(result));
  assert.equal(result.rows[0].rank, 6);
  const groupCall = calls.find(call => call[0] === 'group');
  assert.deepEqual(Object.keys(groupCall[1]).sort(), ['_id', 'before', 'total']);
  assertNoRawMongoOperators(calls);

  const empty = recordingDb();
  const emptyRes = await readRatingPage(empty.db, empty.command, scope, { pool: 'singles', keyword: '不存在' });
  assert.deepEqual(emptyRes, { rows: [], total: 0, hasMore: false, nextCursor: '' });
  assert.equal(empty.calls.some(call => call[0] === 'group'), false, '空页短路不跑二次聚合');
});

test('积分榜名次与游标翻页前置下推：keyset 条件落在 $lookup(users) 之前', async () => {
  const season = { version: 2, pointsSettledVersion: 2, pointsSchemaVersion: 3, resetTime: '' };
  const boundary = { userId: 'u1', points: 100, nickName: '张三', realName: '张三' };
  const cursor = boundaryCursor(
    JSON.stringify([scope.schoolId, scope.association, '', 2, 2, '']),
    [100, 'u1'], { nickName: '张*', realName: '张*' },
  );
  const pageDb = queuedDb([[boundary], [boundary], [{ total: 10, before: 5 }]]);
  await readPointsPage(pageDb.db, strictCommand(), scope, { season, cursor, limit: 20 });
  const pageLookups = pageDb.calls.map((call, index) => [call, index])
    .filter(([call]) => call[0] === 'lookup' && call[1] && call[1].from === 'users');
  assert.ok(pageLookups.length >= 2);
  const pagePre = pageDb.calls[pageLookups[1][1] - 1];
  assert.equal(pagePre[0], 'match');
  assert.equal(pagePre[1] && pagePre[1].cmd, 'or', '游标分页条件应前置在 users lookup 之前');

  const posDb = queuedDb([[boundary], [{ total: 5 }]]);
  await readPointsPosition(posDb.db, strictCommand(), scope, { season, userId: 'u1' });
  const posLookups = posDb.calls.map((call, index) => [call, index])
    .filter(([call]) => call[0] === 'lookup' && call[1] && call[1].from === 'users');
  assert.ok(posLookups.length >= 2);
  const posPre = posDb.calls[posLookups[1][1] - 1];
  assert.equal(posPre[0], 'match');
  assert.equal(posPre[1] && posPre[1].cmd, 'or', '名次计数条件应前置在 users lookup 之前');
  assertNoRawMongoOperators(pageDb.calls);
  assertNoRawMongoOperators(posDb.calls);
});

test('云端仓储 forScope 与 forMeet 的七个新适配器方法均传入合法数据库句柄并可执行', async () => {
  const { createRepo } = require('../cloudfunctions/data/src/adapters/cloud-repo.js');
  const { db, command, calls } = recordingDb();
  const repo = createRepo(db);
  const scoped = repo.forScope(scope);
  const meetScoped = repo.forMeet(meetScope);

  await scoped.memberRatings.listEffectivePage({ pool: 'singles', limit: 10 });
  await scoped.memberRatings.getEffectiveRating({ userId: 'u1', pool: 'singles' });
  await scoped.schoolMembers.listPointsPage({ season: { version: 0 }, association: 'pkb', limit: 10 });
  await scoped.schoolMembers.getPointsPosition({ season: { version: 0 }, association: 'pkb', userId: 'u1' });
  await meetScoped.sportsMeetEntries.participantCountsByCollege();
  await meetScoped.sportsMeetPublications.awardeeCountsByCollege();
  await meetScoped.sportsMeetPublications.countOfficial();
  assert.ok(calls.length > 0);
  assertNoRawMongoOperators(calls);
  assert.equal(command.aggregate.size('$x').args[0], '$x');
});

test('等级榜表达式：仅关键词时投影脱敏检索串，学籍复查走 userId 索引 + $filter，sortWinRate 整数化', async () => {
  const { db, command, calls } = recordingDb();
  await readRatingPage(db, command, scope,
    { pool: 'singles', viewerId: '', keyword: '张', limit: 10 });
  const projectCall = calls.find(call => call[0] === 'project' && call[1] && call[1].searchNick);
  assert.ok(projectCall);
  const serialized = JSON.stringify(projectCall[1]);
  assert.match(serialized, /"\$account\.directoryVersion"/);
  assert.match(serialized, /"\$account\.directoryNickName"/);
  assert.doesNotMatch(serialized, /"account\.directoryVersion"/);
  assert.match(JSON.stringify(projectCall[1].sortLast), /9999-12-31T23:59:59\.999Z/);
  assert.match(JSON.stringify(projectCall[1].sortWinRate), /"op":"trunc"/);
  assert.ok(projectCall[1].sortElo, 'ratingBase.project 必须保留 sortElo，不可在 project 阶段丢弃');
  assert.doesNotMatch(JSON.stringify(projectCall[1].searchReal), /"op":"or","args":\[\{"op":"literal","args":\[false\]\},""\]/);
  assert.match(JSON.stringify(projectCall[1].searchReal), /"op":"literal","args":\[false\]/);
  assert.doesNotMatch(JSON.stringify(projectCall[1].searchNick), /"op":"not"/);
  const memberLookup = calls.find(call => call[0] === 'lookup' && call[1] && call[1].from === 'school_members');
  assert.ok(memberLookup, '仍需按学籍表做权威复查');
  assert.equal(memberLookup[1].localField, 'userId');
  assert.equal(memberLookup[1].foreignField, 'userId');
  assert.equal(memberLookup[1].pipeline, undefined, '不应再用 let/$expr 子管道');
  const membershipProject = calls.find(call => call[0] === 'project' && call[1] && call[1].activeMembershipCount);
  assert.ok(membershipProject, '用 $filter + size 只留本校在册行');
  assert.match(JSON.stringify(membershipProject[1].activeMembershipCount), /"op":"size"/);
  assert.match(JSON.stringify(membershipProject[1].activeMembershipCount), /"op":"filter"/);
  assertNoRawMongoOperators(calls);

  const noKeyword = recordingDb();
  await readRatingPage(noKeyword.db, noKeyword.command, scope, { pool: 'singles', limit: 10 });
  const noKwProject = noKeyword.calls.find(call => call[0] === 'project' && call[1] && call[1].sortWinRate);
  assert.equal('searchNick' in noKwProject[1], false, '无关键词时不计算脱敏搜索字段');

  const single = recordingDb();
  await readRatingByUser(single.db, single.command, scope, { pool: 'singles', userId: 'u1' });
  const firstMatch = single.calls.find(call => call[0] === 'match');
  assert.equal(firstMatch[1].userId, 'u1', '单人名次查询应在首阶段 match 限定 userId');
  assertNoRawMongoOperators(single.calls);
});

test('积分榜表达式：已结算只比代际不再扫会员行、未物化用 dateFromString 与 $unwind 前过滤、兼容字符串名次并排除小数名次', async () => {
  const { db, command, calls } = recordingDb();
  await readPointsPage(db, command, scope, {
    season: { version: 2, pointsSettledVersion: 2, pointsSchemaVersion: 3, resetTime: '' },
    limit: 10,
  });
  const serialized = JSON.stringify(calls);
  assert.doesNotMatch(serialized, /undefined/, '缺省 options.association 不得拼出 undefined');
  // 2026-12-13 B1：代际已对齐即信任物化值。原来这里还要跑一次 schoolMembers 聚合找脏行，
  // 过滤字段不在索引里、没有脏行时 limit(1) 短路不了，等于每次打开都把全校在册会员
  // 逐条取出来再丢 0 行。行级巡检改走 diagnose（auditPointsDrift）。
  assert.equal(calls.some(call => call[0] === 'match' && call[1] && call[1].cmd === 'and'), false,
    '已结算的代际不应再跑会员行巡检');
  const pointsMatch = calls.find(call => call[0] === 'match' && call[1] && call[1]['seasonPointsByAssociation.pkb']);
  assert.ok(pointsMatch, '物化分页仍按 seasonPoints 下推正分');
  assert.deepEqual(pointsMatch[1]['seasonPointsByAssociation.pkb'], { cmd: 'gt', args: [0] }, '物化值仍只取正分');
  assertNoRawMongoOperators(calls);

  const unmaterialized = recordingDb();
  await readPointsPage(unmaterialized.db, unmaterialized.command, scope, {
    season: { version: 2, pointsSettledVersion: 1, resetTime: '2026-01-01T00:00:00.000Z' },
    keyword: '张',
    limit: 10,
  });
  const unmatText = JSON.stringify(unmaterialized.calls);
  assert.match(unmatText, /"\$startTime"/);
  assert.doesNotMatch(unmatText, /"\$startAt"/);
  assert.match(unmatText, /"dateFromString"/);
  assert.match(unmatText, /9999-12-31T23:59:59\.999Z/);
  assert.match(unmatText, /\[5,6,7,8,"5","6","7","8"\]/);
  const eventsLookup = unmaterialized.calls.find(call => call[0] === 'lookup' && call[1] && call[1].from === 'events');
  const firstEventUnwindIdx = eventsLookup[1].pipeline.findIndex(st => st[0] === 'unwind');
  const firstEventFilterIdx = eventsLookup[1].pipeline.findIndex(st => st[0] === 'match' && st[1] && st[1].cmd === 'expr');
  assert.ok(firstEventFilterIdx > 0 && firstEventFilterIdx < firstEventUnwindIdx, 'events 应在 $unwind 前先按 resetTime 与参与人过滤');
  // 特别钉住 $.size('$trainingFacts') 必须传字符串路径而非 ['$trainingFacts']
  const addPoints = unmaterialized.calls.find(call => call[0] === 'addFields' && call[1] && call[1].points);
  assert.deepEqual(addPoints[1].points.args[1], { op: 'size', args: ['$trainingFacts'] });
  assertNoRawMongoOperators(unmaterialized.calls);

  const single = recordingDb();
  await readPointsPosition(single.db, single.command, scope, {
    season: { version: 0 }, userId: 'u1',
  });
  const firstMatch = single.calls.find(call => call[0] === 'match' && call[1] && call[1].status === 'active');
  assert.equal(firstMatch[1].userId, 'u1');
  assertNoRawMongoOperators(single.calls);
});

test('运动会参赛与获奖聚合排除 null 与空学院编号', async () => {
  const participant = recordingDb();
  await readMeetParticipantCounts(participant.db, meetScope, participant.command);
  assert.equal(participant.calls[0][1].cmd, 'and');
  assert.deepEqual(participant.calls[0][1].args[1], { collegeId: { cmd: 'exists', args: [true] } });
  assert.deepEqual(participant.calls[0][1].args[2], { collegeId: { cmd: 'nin', args: ['', null] } });

  const awardee = recordingDb();
  await readMeetAwardeeCounts(awardee.db, meetScope, awardee.command);
  const collegeMatch = awardee.calls.find(call => call[0] === 'match' && call[1] && call[1].cmd === 'and'
    && call[1].args.some(part => part['rows.collegeId']));
  assert.ok(collegeMatch, '获奖聚合应使用 command.and 排除空学院编号');
  assert.deepEqual(collegeMatch[1].args[0], { 'rows.collegeId': { cmd: 'exists', args: [true] } });
  assert.deepEqual(collegeMatch[1].args[1], { 'rows.collegeId': { cmd: 'nin', args: ['', null] } });
  const rankMatch = awardee.calls.find(call => call[0] === 'match' && call[1] && call[1]['rows.rank']);
  assert.deepEqual(rankMatch && rankMatch[1]['rows.rank'], {
    cmd: 'in',
    args: [1, 2, 3, 4, 5, 6, 7, 8, '1', '2', '3', '4', '5', '6', '7', '8'],
  });
  assertNoRawMongoOperators(awardee.calls);
});

test('个人名次：分母取全池，名次与总数由同一趟聚合给出（不再分两趟 count）', async () => {
  const row = { userId: 'u1', elo: 1800, wins: 2, losses: 1, sortLast: '2026-01-01T00:00:00.000Z' };
  // 两条管道：取本人一行，然后一趟 $group 同时给出 before 与 total。
  const { db, calls } = queuedDb([[row], [{ total: 60, before: 7 }]]);
  const result = await readRatingByUser(db, strictCommand(), scope, { pool: 'singles', userId: 'u1' });

  assert.equal(result.rank, 8);
  assert.equal(result.total, 60, 'total 必须是全池，而不是只有本人');
  const groupCall = calls.find(call => call[0] === 'group');
  assert.ok(groupCall, '名次与总数合并成一趟聚合');
  assert.deepEqual(Object.keys(groupCall[1]).sort(), ['_id', 'before', 'total']);
  assert.ok(!calls.some(call => call[0] === 'count'), '不再额外跑 count 管道');
  const userLookups = calls.map((call, index) => [call, index])
    .filter(([call]) => call[0] === 'lookup' && call[1] && call[1].from === 'users');
  assert.equal(userLookups.length, 2, '取本人一行 + 一趟统计管道');
  const statsPreLookup = calls[userLookups[1][1] - 1];
  assert.equal(statsPreLookup[0], 'match');
  assert.equal(statsPreLookup[1] && statsPreLookup[1].userId, undefined, '统计管道的基础 match 不得再带 userId');
  assertNoRawMongoOperators(calls);

  // skipTotal=true（榜单「我的名次」热路径）只要名次：保留 keysetBefore 前置下推的
  // 单趟 count，联表范围仍是「排在本人之前的行」，不退化成全池 $group。
  const skipTotalDb = queuedDb([[row], [{ total: 4 }]]);
  const skipped = await readRatingByUser(skipTotalDb.db, strictCommand(), scope,
    { pool: 'singles', userId: 'u1', skipTotal: true });
  assert.equal(skipped.rank, 5);
  assert.equal(skipped.total, 0);
  const skipLookups = skipTotalDb.calls.map((call, index) => [call, index])
    .filter(([call]) => call[0] === 'lookup' && call[1] && call[1].from === 'users');
  assert.equal(skipLookups.length, 2, '取本人一行 + 一趟 keyset count 统计管道');
  const skipKeyset = skipTotalDb.calls[skipLookups[1][1] - 1];
  assert.equal(skipKeyset[0], 'match');
  assert.equal(skipKeyset[1] && skipKeyset[1].cmd, 'or', 'skipTotal 的 keyset 条件应前置在 users lookup 之前');
  assert.ok(!skipTotalDb.calls.some(call => call[0] === 'group'), 'skipTotal 不应跑全池 $group');
  assert.ok(skipTotalDb.calls.some(call => call[0] === 'count'), 'skipTotal 用 keyset count 数排在前面的人');
  assertNoRawMongoOperators(skipTotalDb.calls);
});

test('等级榜游标翻页前置下推：keysetAfter 落在 $lookup 之前', async () => {
  const boundary = {
    userId: 'u1', nickName: '张三', realName: '张三',
    elo: 1800, wins: 1, losses: 1, sortLast: '2026-01-01T00:00:00.000Z',
  };
  const cursor = boundaryCursor(
    JSON.stringify([scope.schoolId, scope.association, 'singles', '', '']),
    [1800, 5e11, 1, '2026-01-01T00:00:00.000Z', 'u1'], { nickName: '张*', realName: '张*' },
  );
  const { db, calls } = queuedDb([[boundary], [boundary], []]);
  await readRatingPage(db, strictCommand(), scope, { pool: 'singles', cursor, limit: 20 });
  const userLookups = calls.map((call, index) => [call, index])
    .filter(([call]) => call[0] === 'lookup' && call[1] && call[1].from === 'users');
  assert.ok(userLookups.length >= 2);
  const pagePreLookupStage = calls[userLookups[1][1] - 1];
  assert.equal(pagePreLookupStage[0], 'match');
  assert.equal(pagePreLookupStage[1] && pagePreLookupStage[1].cmd, 'or', '游标分页条件应前置在 $lookup 之前');
});

test('物化排序键与读端口径一致：写路径产物即为 keyset 使用的五段键，null 与非法日期安全兜底', () => {
  const { materializeSortKeys, ratingSortKey, RATING_SORT_FIELDS } = require('../src/shared/utils/rating-sort.js');
  const doc = {
    userId: 'u1', elo: 1800, wins: 3, losses: 1,
    lastMatchTime: '2026-01-01T00:00:00.000Z',
  };
  const keys = materializeSortKeys(doc);
  // 读端 ratingSortKey 既接受物化字段（sort*），也接受原始字段，两者必须同值。
  assert.deepEqual(ratingSortKey(keys), ratingSortKey(doc));
  assert.deepEqual(ratingSortKey(keys), [1800, 75e10, 3, doc.lastMatchTime, 'u1']);
  assert.equal(RATING_SORT_FIELDS.length, 5, '五段键字段定义完整');
  assert.equal(RATING_SORT_FIELDS[4].field, 'userId');
  // sortLast 缺失或非法日期时用哨兵，保证升序排最后且不抛 RangeError。
  assert.equal(materializeSortKeys({ ...doc, lastMatchTime: null }).sortLast,
    '9999-12-31T23:59:59.999Z');
  assert.equal(materializeSortKeys({ ...doc, lastMatchTime: new Date('invalid') }).sortLast,
    '9999-12-31T23:59:59.999Z');
  // 老文档或半残文档含 null 排序字段时，ratingSortKey 应回退原始字段而不是塌缩成 0。
  assert.deepEqual(
    ratingSortKey({ ...doc, sortElo: null, sortWinRate: null, sortWins: null, sortLast: null }),
    [1800, 75e10, 3, doc.lastMatchTime, 'u1'],
  );
});

test('云端积分页与个人名次均使用绑定协会，忽略参数覆盖', async () => {
  for (const read of [readPointsPage, readPointsPosition]) {
    const { db, command, calls } = recordingDb();
    await read(db, command, scope, { association: 'bk', userId: 'u', season: { version: 1, pointsSettledVersion: -1 } });
    assert.doesNotMatch(JSON.stringify(calls), /"association":"bk"|ByAssociation\.bk/);
    assert.match(JSON.stringify(calls), /"association":"pkb"/);
  }
});

test('P0-3 回归：云端积分聚合 eventMatch 排除院级赛事与禁用积分赛事，且不含裸 Mongo 操作符', async () => {
  for (const [name, fn] of [
    ['readPointsPage', (db, command) => readPointsPage(db, command, scope, { season: { version: 1, pointsSettledVersion: -1 } })],
    ['readPointsByUsers', (db, command) => readPointsByUsers(db, command, scope, { userIds: ['u1'], season: { version: 1, pointsSettledVersion: -1 } })],
  ]) {
    const { db, command, calls } = recordingDb();
    await fn(db, command);
    assertNoRawMongoOperators(calls);
    const serialized = JSON.stringify(calls);
    assert.match(serialized, /"hostScope":\{"cmd":"neq","args":\["college"\]\}/, `${name} 应排除 hostScope='college'`);
    assert.match(serialized, /"pointsEnabled":\{"cmd":"neq","args":\[false\]\}/, `${name} 应排除 pointsEnabled=false`);
  }
});
