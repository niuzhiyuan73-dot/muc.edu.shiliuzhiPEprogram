// 入口限流按 openId 每秒计数，这些用例用同一身份连打（申请→审核→转校），
// 属于压测式调用而非真实交互，故跑测试时关掉（生产默认开启）。
process.env.RATE_LIMIT = 'off';
/**
 * 评级冗余档案字段（gender / memberStatus）的写入与同步
 * ============================================================
 * 方案 A 只增加两个字段，但这两个字段必须**永远与权威表一致**，
 * 否则清单会出错：性别错了 → 项目筛错；状态错了 → 已转出的人还挂在榜上。
 *
 * 这里按「谁在什么时机改它」分三组钉住：
 *   1. 建档（首次结算）：起点分按性别算，同时把性别与 active 落库；
 *   2. 已有评级：副本带性别时直接信任、不读账号（账号性别注册后不可改）；
 *      只有副本缺性别的历史文档才读账号补齐；
 *   3. 会籍变更：入会通过 → active，转校通过 → 原校各协会标 transferred。
 * ============================================================
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { createMemoryRepo } = require('./helpers/memory-repo');
const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { handleSchoolRequest } = require('../cloudfunctions/data/src/core/school-request');
const {
  computeSettlement, materializeRatings, settleMatchInTransaction, buildRatingDoc,
  syncRatingProfileInTransaction,
} = require('../src/server/services/school-rating-service');
const {
  memberRatingKey, schoolMemberKey, SCHOOL_MEMBER_STATUS,
} = require('../src/shared/utils/school');
const { RATING_POOL } = require('../src/shared/utils/constants');

const SCOPE = { schoolId: 'muc', association: 'pkb' };
const NOW = new Date('2026-10-23T02:00:00Z');

/* ------------------------------------------------ 1. 纯函数：结算刷新性别 */

describe('结算路径刷新冗余 gender', () => {
  const match = {
    _id: 'm1', ...SCOPE, matchType: 1, pool: RATING_POOL.SINGLES,
    teamA: ['u1'], teamB: ['u2'], winner: 'A',
    matchTime: '2026-10-22T02:00:00.000Z', status: 1, competition: 'personal',
  };

  /** 两份已有评级（模拟历史文档或首次建档带入的性别）。 */
  function ratingsView() {
    const ratings = new Map([
      ['u1', buildRatingDoc({ userId: 'u1', pool: RATING_POOL.SINGLES, scope: SCOPE, startElo: 1450, gender: 'F', now: NOW })],
      ['u2', buildRatingDoc({ userId: 'u2', pool: RATING_POOL.SINGLES, scope: SCOPE, startElo: 1300, gender: 'M', now: NOW })],
    ]);
    ratings.get('u1').elo = 1600;
    ratings.get('u2').elo = 1500;
    return ratings;
  }

  test('显式传入账号档案时：评级文档的 gender 按档案覆盖（新建档 / 缺性别补齐口径）', () => {
    const profileByUser = new Map([['u1', { gender: 'M' }], ['u2', { gender: 'F' }]]);
    const { ratingDocs } = computeSettlement({
      match, eventLevel: undefined, ratingsByUser: ratingsView(), seq: 1, settledAt: NOW, profileByUser,
    });
    const byUser = new Map(ratingDocs.map(row => [row.userId, row.doc]));
    assert.equal(byUser.get('u1').gender, 'M');
    assert.equal(byUser.get('u2').gender, 'F');
  });

  test('没给账号档案（纯函数单测口径）：保留原值，不写空串', () => {
    const { ratingDocs } = computeSettlement({
      match, eventLevel: undefined, ratingsByUser: ratingsView(), seq: 1, settledAt: NOW,
    });
    const byUser = new Map(ratingDocs.map(row => [row.userId, row.doc]));
    assert.equal(byUser.get('u1').gender, 'F', '没有权威值时不猜');
    assert.equal(byUser.get('u2').gender, 'M');
  });

  test('memberStatus 不在结算路径改写——补录旧比赛不能把已转出的人改回 active', () => {
    const ratings = ratingsView();
    ratings.get('u1').memberStatus = SCHOOL_MEMBER_STATUS.TRANSFERRED;
    const { ratingDocs } = computeSettlement({
      match, eventLevel: undefined, ratingsByUser: ratings, seq: 1, settledAt: NOW,
      profileByUser: new Map([['u1', { gender: 'M' }], ['u2', { gender: 'F' }]]),
    });
    const u1 = ratingDocs.find(row => row.userId === 'u1').doc;
    assert.equal(u1.memberStatus, SCHOOL_MEMBER_STATUS.TRANSFERRED);
  });
});

/* ---------------------------------------- 2. 事务：建档与结算落库的字段 */

describe('结算落库带上冗余档案字段', () => {
  function repo() {
    return createSchoolMemoryRepo({
      users: [
        { _id: 'u1', gender: 'M' },
        { _id: 'u2', gender: 'F' },
      ],
    });
  }
  const match = {
    _id: 'm2', ...SCOPE, matchType: 1, pool: RATING_POOL.SINGLES,
    teamA: ['u1'], teamB: ['u2'], winner: 'A',
    matchTime: '2026-10-22T02:00:00.000Z', status: 1, competition: 'personal',
  };

  test('首次结算建档：gender 与状态一次落齐', async () => {
    const repoRef = repo();
    await repoRef.transaction(async (tx) => {
      await settleMatchInTransaction(tx, { ...SCOPE, now: NOW }, match, {});
    });
    const doc = await repoRef.memberRatings.getById(memberRatingKey('u1', RATING_POOL.SINGLES, SCOPE));
    assert.equal(doc.gender, 'M');
    assert.equal(doc.memberStatus, SCHOOL_MEMBER_STATUS.ACTIVE);
    const female = await repoRef.memberRatings.getById(memberRatingKey('u2', RATING_POOL.SINGLES, SCOPE));
    assert.equal(female.gender, 'F');
    assert.equal(female.startElo, 1300, '起点分仍按性别取，性别冗余不影响定级');
  });

  test('已有评级且副本带性别：结算不读账号、不改写副本性别', async () => {
    const repoRef = repo();
    await repoRef.transaction(async (tx) => {
      for (const [userId, gender] of [['u1', 'F'], ['u2', 'M']]) {
        const doc = buildRatingDoc({
          userId, pool: RATING_POOL.SINGLES, scope: SCOPE, startElo: 1450, gender, now: NOW,
        });
        await tx.memberRatings.set(doc._id, doc);
      }
    });
    let userReads = 0;
    await repoRef.transaction(async (tx) => {
      const original = tx.users.getById.bind(tx.users);
      tx.users.getById = async (id) => { userReads += 1; return original(id); };
      await settleMatchInTransaction(tx, { ...SCOPE, now: NOW }, match, {});
    });
    assert.equal(userReads, 0, '已有评级且副本带性别时不再点读 users');
    const doc = await repoRef.memberRatings.getById(memberRatingKey('u1', RATING_POOL.SINGLES, SCOPE));
    assert.equal(doc.gender, 'F', '账号性别注册后不可改，已有非空副本直接信任');
    assert.equal(doc.matchCount, 1);
  });

  test('历史文档副本缺性别：结算读取账号补齐一次', async () => {
    const repoRef = repo();
    await repoRef.transaction(async (tx) => {
      const doc = buildRatingDoc({
        userId: 'u1', pool: RATING_POOL.SINGLES, scope: SCOPE, startElo: 1450, gender: '', now: NOW,
      });
      await tx.memberRatings.set(doc._id, doc);
    });
    await repoRef.transaction(async (tx) => {
      await settleMatchInTransaction(tx, { ...SCOPE, now: NOW }, match, {});
    });
    const doc = await repoRef.memberRatings.getById(memberRatingKey('u1', RATING_POOL.SINGLES, SCOPE));
    assert.equal(doc.gender, 'M', '缺性别的历史副本由账号补齐');
  });
});

/* --------------------------------------- 3. 同步函数本身（幂等与只写变化） */

describe('syncRatingProfileInTransaction', () => {
  test('只点读已有的本人评级，重复同步不写，空清单不扫池', async () => {
    const repoRef = createSchoolMemoryRepo({ users: [{ _id: 'u1', gender: 'M' }] });
    // 只有 pkb 有两条评级，其余项目不产生点读，也不补建档。
    for (const pool of [RATING_POOL.SINGLES, RATING_POOL.DOUBLES]) {
      const doc = buildRatingDoc({ userId: 'u1', pool, scope: SCOPE, startElo: 1450, gender: 'M', now: NOW });
      await repoRef.memberRatings.set(doc._id, doc);
    }
    const rows = await repoRef.memberRatings.listForProfile('muc', 'u1', ['pkb', 'tt', 'bd', 'tn']);
    const ratingIds = rows.map(row => row._id);
    const first = await repoRef.transaction(async (tx) => syncRatingProfileInTransaction(tx, {
      ratingIds,
      userId: 'u1', schoolId: 'muc', gender: 'M',
      memberStatus: SCHOOL_MEMBER_STATUS.TRANSFERRED, now: NOW,
    }));
    assert.equal(first.scanned, 2);
    assert.equal(first.updated, 2, '只有 pkb 的两条存在');
    assert.equal(first.missing, 0);
    const empty = await repoRef.transaction(tx => syncRatingProfileInTransaction(tx, {
      userId: 'u1', schoolId: 'muc', ratingIds: [], memberStatus: SCHOOL_MEMBER_STATUS.LEFT,
    }));
    assert.equal(empty.scanned, 0);

    const second = await repoRef.transaction(async (tx) => syncRatingProfileInTransaction(tx, {
      ratingIds,
      userId: 'u1', schoolId: 'muc', gender: 'M',
      memberStatus: SCHOOL_MEMBER_STATUS.TRANSFERRED, now: NOW,
    }));
    assert.equal(second.updated, 0, '状态已是目标值，重复调用不产生写');
  });

  test('不允许写入未知的在册状态', async () => {
    const repoRef = createSchoolMemoryRepo({ users: [] });
    await assert.rejects(
      () => repoRef.transaction(async (tx) => syncRatingProfileInTransaction(tx, {
        userId: 'u1', schoolId: 'muc', memberStatus: 'ghost',
      })),
      /未知的在册状态/,
    );
  });
});

/* ------------------------------------------------- 4. 会籍路径的接入（集成） */

function seededRepo() {
  const seed = createSchoolDemoSeed();
  seed.users.push(...['new1', 'new2'].map(id => ({ _id: id, openId: id, platformStatus: 'active', platformRole: 'member' })));
  return createMemoryRepo(seed);
}
const request = (repo, action, payload = {}, openId = 'new1', schoolId = 'muc') => handleSchoolRequest({
  protocolVersion: 2, schoolId, association: 'pkb', action, payload,
}, { repo, openId, now: new Date('2026-10-23T02:00:00Z') });

/** 预置一条「历史评级」，用来验证会籍变更会不会把它带上。 */
async function seedRating(repo, userId, {
  association = 'pkb', pool = RATING_POOL.SINGLES,
  memberStatus = SCHOOL_MEMBER_STATUS.ACTIVE, gender = 'M',
} = {}) {
  const scope = { schoolId: 'muc', association };
  const doc = buildRatingDoc({ userId, pool, scope, startElo: 1450, gender, now: NOW });
  doc.memberStatus = memberStatus;
  await repo.memberRatings.set(doc._id, doc);
  return doc._id;
}

async function join(repo, user, schoolId, studentId) {
  const applied = (await request(repo, 'applySchoolMembership', { collegeId: 'c01', studentId }, user, schoolId)).data;
  assert.equal(applied.ok, true, applied.message);
  const res = await request(repo, 'reviewSchoolMembership',
    { userId: user, decision: 'approve', revision: applied.account.revision },
    `mock_openid_${schoolId}_admin`, schoolId);
  assert.equal(res.data.ok, true, res.data.message);
}

describe('会籍变更把状态同步进评级表', () => {
  test('转校通过：原校各协会的评级一律标 transferred', async () => {
    const repo = seededRepo();
    await join(repo, 'new1', 'muc', 'MUC001');
    const singles = await seedRating(repo, 'new1');
    const doublesOtherAssociation = await seedRating(repo, 'new1', {
      association: 'bk', pool: RATING_POOL.DOUBLES,
    });
    const applied = (await request(repo, 'applySchoolTransfer',
      { collegeId: 'c01', studentId: 'BUAA001' }, 'new1', 'buaa')).data;
    assert.equal(applied.ok, true, applied.message);
    const approved = (await request(repo, 'reviewSchoolTransfer',
      { userId: 'new1', decision: 'approve', revision: applied.account.revision },
      'mock_openid_buaa_admin', 'buaa')).data;
    assert.equal(approved.ok, true, approved.message);

    for (const id of [singles, doublesOtherAssociation]) {
      const doc = await repo.memberRatings.getById(id);
      assert.equal(doc.memberStatus, SCHOOL_MEMBER_STATUS.TRANSFERRED,
        '不标 transferred，原校榜单会把转走的人算进排名');
      assert.equal(doc.elo, 1450, '只改档案字段，分不动');
    }
  });

  test('入会通过：把上次留下的评级文档恢复为 active', async () => {
    const repo = seededRepo();
    // 模拟「曾转出、现在重新入校」：名册是已驳回态，评级还停在 transferred
    await repo.schoolMembers.set(schoolMemberKey('new2', 'muc'), {
      _id: schoolMemberKey('new2', 'muc'), userId: 'new2', schoolId: 'muc',
      collegeId: 'c01', studentId: 'OLD002', status: SCHOOL_MEMBER_STATUS.REJECTED, revision: 2,
    });
    const ratingId = await seedRating(repo, 'new2', { memberStatus: SCHOOL_MEMBER_STATUS.TRANSFERRED });

    await join(repo, 'new2', 'muc', 'NEW002');
    const doc = await repo.memberRatings.getById(ratingId);
    assert.equal(doc.memberStatus, SCHOOL_MEMBER_STATUS.ACTIVE);
  });

  test('驳回入会不动评级：状态没变就不该产生写', async () => {
    const repo = seededRepo();
    await repo.schoolMembers.set(schoolMemberKey('new2', 'muc'), {
      _id: schoolMemberKey('new2', 'muc'), userId: 'new2', schoolId: 'muc',
      collegeId: 'c01', studentId: 'OLD002', status: SCHOOL_MEMBER_STATUS.REJECTED, revision: 2,
    });
    const ratingId = await seedRating(repo, 'new2', { memberStatus: SCHOOL_MEMBER_STATUS.TRANSFERRED });
    const applied = (await request(repo, 'applySchoolMembership',
      { collegeId: 'c01', studentId: 'NEW002' }, 'new2', 'muc')).data;
    const rejected = (await request(repo, 'reviewSchoolMembership',
      { userId: 'new2', decision: 'reject', reason: '材料不全', revision: applied.account.revision },
      'mock_openid_muc_admin', 'muc')).data;
    assert.equal(rejected.ok, true, rejected.message);
    const doc = await repo.memberRatings.getById(ratingId);
    assert.equal(doc.memberStatus, SCHOOL_MEMBER_STATUS.TRANSFERRED, '驳回不改变在册状态');
  });
});

test('转校往返保留原校多个协会的赛季物化列，积分留在各自学校', async () => {
  const repo = seededRepo();
  const userId = 'new1';
  await join(repo, userId, 'muc', 'MUC001');
  const key = schoolMemberKey(userId, 'muc');
  const points = {
    seasonPointsByAssociation: { pkb: 9, bk: 3 },
    pointsAnchorByAssociation: { pkb: '2026-10-01', bk: '' },
    pointsVersionByAssociation: { pkb: 7, bk: 2 }, pointsUpdatedAt: NOW.toISOString(),
  };
  await repo.schoolMembers.set(key, { ...await repo.schoolMembers.getById(key), ...points });
  for (const [schoolId, studentId] of [['buaa', 'BUAA001'], ['muc', 'MUC001']]) {
    const applied = (await request(repo, 'applySchoolTransfer', { collegeId: 'c01', studentId }, userId, schoolId)).data;
    assert.equal(applied.ok, true, applied.message);
    const approved = (await request(repo, 'reviewSchoolTransfer', {
      userId, decision: 'approve', revision: applied.account.revision,
    }, 'mock_openid_' + schoolId + '_admin', schoolId)).data;
    assert.equal(approved.ok, true, approved.message);
    if (schoolId === 'buaa') assert.equal(approved.account.seasonPointsByAssociation, undefined);
  }
  const row = await repo.schoolMembers.getById(key);
  assert.equal(row.status, SCHOOL_MEMBER_STATUS.ACTIVE);
  for (const [field, value] of Object.entries(points)) assert.deepEqual(row[field], value, field);
});
