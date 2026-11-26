/**
 * 云侧榜单/运动会计数适配器的下推契约。
 *
 * 这些适配器只在云端执行，内存仓储测试覆盖不到；这里用「只记录阶段、不执行」
 * 的假聚合器钉住三件最容易静默出错的事：
 *   1. 聚合 sort 只能下推 1/-1（云开发不接受 'asc'/'desc'）；
 *   2. 首屏无名次歧义时不再跑条件聚合，总数用 count；
 *   3. 获奖人数只统计正式发布快照（published 且 official !== false）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const {
  readRatingPage, readPointsPage,
} = require('../cloudfunctions/data/src/adapters/rank-page.js');
const {
  readMeetAwardeeCounts, readMeetParticipantCounts,
} = require('../cloudfunctions/data/src/adapters/meet-standing-counts.js');
const {
  memoryMeetAwardeeCounts, memoryMeetParticipantCounts,
} = require('../src/server/services/meet-standing-query.js');

const scope = { schoolId: 'muc', association: 'pkb' };
const meetScope = { schoolId: 'muc', meetId: 'meet-1' };

/** 表达式构造器：只保留操作名与参数，供适配器静默构建管道。 */
function aggregateCommand() {
  const makePipeline = () => {
    const stages = [];
    const pipe = new Proxy({}, {
      get(_target, method) {
        if (method === 'done') return () => stages;
        return (...args) => { stages.push([method, args]); return pipe; };
      },
    });
    return pipe;
  };
  return new Proxy({}, {
    get(_target, key) {
      if (key === 'pipeline') return () => makePipeline();
      return (...args) => ({ op: key, args });
    },
  });
}

/** 只记录阶段的聚合链：end 永远返回空页，不执行表达式。 */
function recordingDb() {
  const calls = [];
  const makeChain = () => {
    const chain = new Proxy({}, {
      get(_target, method) {
        if (method === 'end') return async () => ({ list: [] });
        return (...args) => { calls.push([method, ...args]); return chain; };
      },
    });
    return chain;
  };
  return { calls, db: { collection: () => ({ aggregate: () => makeChain() }) } };
}

test('等级榜首屏：sort 只下推 1/-1，且不再跑条件聚合', async () => {
  const { db, calls } = recordingDb();
  const result = await readRatingPage(db, { aggregate: aggregateCommand() }, scope, { pool: 'singles', limit: 20 });

  const sortCall = calls.find(call => call[0] === 'sort');
  assert.ok(sortCall, '必须下推排序');
  assert.deepEqual(sortCall[1], { sortElo: -1, sortWinRate: -1, sortWins: -1, sortLast: 1, userId: 1 });
  for (const direction of Object.values(sortCall[1])) {
    assert.ok(direction === 1 || direction === -1, `排序方向必须是 1/-1，实际 ${direction}`);
  }
  assert.ok(!calls.some(call => call[0] === 'group'), '首屏名次即页内序号，不应再跑条件聚合');
  assert.ok(calls.some(call => call[0] === 'count'), '首屏总数用 count');
  assert.equal(result.total, 0);
  assert.deepEqual(result.rows, []);
});

test('等级榜关键词搜索：关键词下推 $expr，并保留原名次计数', async () => {
  const { db, calls } = recordingDb();
  await readRatingPage(db, { aggregate: aggregateCommand() }, scope, { pool: 'singles', keyword: '张', limit: 20 });

  assert.ok(calls.some(call => call[0] === 'match' && call[1] && call[1].$expr), '关键词必须下推为 $expr');
  assert.ok(calls.some(call => call[0] === 'group'), '搜索页需要条件计数给出原榜名次');
});

test('积分榜排序：points 降序、userId 升序，均使用数字方向', async () => {
  const { db, calls } = recordingDb();
  await readPointsPage(db, { aggregate: aggregateCommand() }, scope, { limit: 20 });

  const sortCall = calls.find(call => call[0] === 'sort');
  assert.deepEqual(sortCall[1], { points: -1, userId: 1 });
  assert.ok(!calls.some(call => call[0] === 'group'), '首屏不应再跑条件聚合');
});

test('运动会获奖人数：只统计正式发布快照', async () => {
  const { db, calls } = recordingDb();
  await readMeetAwardeeCounts(db, meetScope);

  const firstMatch = calls.find(call => call[0] === 'match');
  assert.equal(firstMatch[1].status, 'published');
  assert.deepEqual(firstMatch[1].official, { $ne: false });
});

test('运动会参赛人数：只统计通过审核的报名', async () => {
  const { db, calls } = recordingDb();
  await readMeetParticipantCounts(db, meetScope);

  const firstMatch = calls.find(call => call[0] === 'match');
  assert.equal(firstMatch[1].status, 'approved');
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
  const chain = new Proxy({}, {
    get(_target, method) {
      if (method === 'end') return async () => ({ list: responses[index++] || [] });
      return () => chain;
    },
  });
  return { db: { collection: () => ({ aggregate: () => chain }) } };
}

function boundaryCursor(sig, key, row) {
  const b = createHash('sha256')
    .update(JSON.stringify([row.nickName || '', row.realName || ''])).digest('hex').slice(0, 16);
  return encodeURIComponent(JSON.stringify({ v: 1, q: sig, k: key, b }));
}

test('等级榜带游标翻页：边界键校验不引用未定义变量', async () => {
  const boundary = {
    userId: 'u1', nickName: '张三', realName: '张三',
    elo: 1800, wins: 1, losses: 1, sortLast: '2026-01-01T00:00:00.000Z',
  };
  const cursor = boundaryCursor(
    JSON.stringify([scope.schoolId, scope.association, 'singles', '', '']),
    [1800, 0.5, 1, '2026-01-01T00:00:00.000Z', 'u1'], boundary,
  );
  const { db } = queuedDb([[boundary], [], []]);
  const result = await readRatingPage(db, { aggregate: aggregateCommand() }, scope,
    { pool: 'singles', cursor, limit: 20 });
  assert.ok(!result.invalidCursor && !result.resetRequired, JSON.stringify(result));
});

test('积分榜带游标翻页：边界键校验不引用未定义变量', async () => {
  const boundary = { userId: 'u1', points: 100, nickName: '张三', realName: '张三' };
  const cursor = boundaryCursor(
    JSON.stringify([scope.schoolId, scope.association, '', 0, -1, '']),
    [100, 'u1'], boundary,
  );
  const { db } = queuedDb([[boundary], [], []]);
  const result = await readPointsPage(db, { aggregate: aggregateCommand() }, scope,
    { cursor, limit: 20 });
  assert.ok(!result.invalidCursor && !result.resetRequired, JSON.stringify(result));
});

test('云端仓储 forScope 与 forMeet 的七个新适配器方法均传入合法数据库句柄并可执行', async () => {
  const { createRepo } = require('../cloudfunctions/data/src/adapters/cloud-repo.js');
  const { calls, db } = recordingDb();
  db.command = { aggregate: aggregateCommand(), in: v => v, gt: v => v, gte: v => v, and: v => v, exists: v => v };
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
});

test('等级榜表达式：directory 字段带 $ 前缀，空 viewerId 不绕过脱敏，sortLast 回退空串', async () => {
  const { readRatingByUser } = require('../cloudfunctions/data/src/adapters/rank-page.js');
  const { db, calls } = recordingDb();
  await readRatingPage(db, { aggregate: aggregateCommand() }, scope,
    { pool: 'singles', viewerId: '', limit: 10 });
  const projectCall = calls.find(call => call[0] === 'project' && call[1] && call[1].searchNick);
  assert.ok(projectCall);
  const serialized = JSON.stringify(projectCall[1]);
  assert.match(serialized, /"\$account\.directoryVersion"/);
  assert.match(serialized, /"\$account\.directoryNickName"/);
  assert.doesNotMatch(serialized, /"account\.directoryVersion"/);
  assert.match(JSON.stringify(projectCall[1].sortLast), /9999-12-31T23:59:59\.999Z/);
  assert.doesNotMatch(JSON.stringify(projectCall[1].searchReal), /"op":"or","args":\[\{"op":"literal","args":\[false\]\},""\]/);
  assert.match(JSON.stringify(projectCall[1].searchReal), /"op":"literal","args":\[false\]/);

  const single = recordingDb();
  await readRatingByUser(single.db, { aggregate: aggregateCommand() }, scope, { pool: 'singles', userId: 'u1' });
  const firstMatch = single.calls.find(call => call[0] === 'match');
  assert.equal(firstMatch[1].userId, 'u1', '单人名次查询应在首阶段 match 限定 userId');
});

test('积分榜表达式：缺省 association 回落 scope，赛事用 startTime，训练带范围守卫，空 anchor 用 $nin', async () => {
  const { readPointsPosition } = require('../cloudfunctions/data/src/adapters/rank-page.js');
  const { db, calls } = recordingDb();
  await readPointsPage(db, { aggregate: aggregateCommand() }, scope, {
    season: { version: 2, pointsSettledVersion: 2, pointsSchemaVersion: 3, resetTime: '' },
    limit: 10,
  });
  const serialized = JSON.stringify(calls);
  assert.doesNotMatch(serialized, /undefined/, '缺省 options.association 不得拼出 undefined');
  const freshnessMatch = calls.find(call => call[0] === 'match' && call[1] && call[1].$or);
  assert.deepEqual(freshnessMatch[1].$or[1]['seasonPointsByAssociation.pkb'], { $gt: 0 });
  assert.deepEqual(freshnessMatch[1].$or[1]['pointsAnchorByAssociation.pkb'], { $exists: true, $nin: ['', null] });

  const unmaterialized = recordingDb();
  await readPointsPage(unmaterialized.db, { aggregate: aggregateCommand() }, scope, {
    season: { version: 2, pointsSettledVersion: 1, resetTime: '2026-01-01T00:00:00.000Z' },
    limit: 10,
  });
  const unmatText = JSON.stringify(unmaterialized.calls);
  assert.match(unmatText, /"\$startTime"/);
  assert.doesNotMatch(unmatText, /"\$startAt"/);
  assert.match(unmatText, /"training\.schoolId":"muc"/);
  assert.match(unmatText, /"training\.association":"pkb"/);

  const single = recordingDb();
  await readPointsPosition(single.db, { aggregate: aggregateCommand() }, scope, {
    season: { version: 0 }, userId: 'u1',
  });
  const firstMatch = single.calls.find(call => call[0] === 'match' && call[1] && call[1].status === 'active');
  assert.equal(firstMatch[1].userId, 'u1');
});

test('运动会参赛与获奖聚合排除 null 与空学院编号', async () => {
  const participant = recordingDb();
  await readMeetParticipantCounts(participant.db, meetScope);
  assert.deepEqual(participant.calls[0][1].collegeId, { $exists: true, $nin: ['', null] });

  const awardee = recordingDb();
  await readMeetAwardeeCounts(awardee.db, meetScope);
  const collegeMatch = awardee.calls.find(call => call[0] === 'match' && call[1] && call[1]['rows.collegeId']);
  assert.deepEqual(collegeMatch[1]['rows.collegeId'], { $exists: true, $nin: ['', null] });
});
