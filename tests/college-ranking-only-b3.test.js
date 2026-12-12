/**
 * B3：轻量名次公示型 (ranking_only) 与复用上次配置
 * ============================================================
 * 验证：
 *   1. ranking_only 项目发布学院赛无需小项序列 / 胜负算法 / 场地数；
 *   2. 学院总领队提交名单 → 校管审核 → 抽签被拒 → 直接开始赛事（0 ties）；
 *   3. 录入名次与成绩备注 scoreText 结赛公示，详情视图正确透传；
 *   4. cloneCollegeEventDraft 复制规则与人数配置并清空标题与时间；
 *   5. college-event-edit 与 cup-home 页面层集成验证。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { handleSchoolRequest } = require('../cloudfunctions/data/src/core/school-request.js');
const { schoolMemberKey, schoolRoleKey } = require('../src/shared/utils/school.js');
const { ASSOCIATION_KIND, ASSOCIATION_ENGINE } = require('../src/shared/associations/custom.js');
const { cloneCollegeEventDraft } = require('../src/shared/services/college-event.js');
const { EVENT_FORMAT } = require('../src/shared/utils/constants.js');
const { instantiate, loadPage, withApi, withWx } = require('./helpers/page-harness.js');

const NOW = new Date('2026-10-27T10:00:00Z');
const FUTURE = '2026-11-15T06:00:00.000Z';

function setupRepo() {
  const seed = createSchoolDemoSeed();
  const add = (id, collegeId, name) => {
    seed.users.push({
      _id: id, openId: `oid_${id}`, nickName: name, realName: name,
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc', simulated: true,
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, 'muc'), userId: id, schoolId: 'muc', collegeId,
      studentId: `2026_${id}`, status: 'active', simulated: true,
    });
  };
  add('muc_admin', 'c01', '校管理员');
  seed.schoolRoles.push({
    _id: schoolRoleKey('muc_admin', 'muc'), userId: 'muc_admin', schoolId: 'muc', role: 'admin', status: 'active',
  });
  add('lead_c01', 'c01', '一院总领队');
  add('lead_c02', 'c02', '二院总领队');
  add('c01_p1', 'c01', '一院选手1');
  add('c01_p2', 'c01', '一院选手2');
  add('c02_p1', 'c02', '二院选手1');
  add('c02_p2', 'c02', '二院选手2');
  return createSchoolMemoryRepo(seed);
}

let seqMs = 0;
async function req(repo, { openId = 'oid_muc_admin', association = 'pkb', action, payload = {} }) {
  seqMs += 1000;
  const res = await handleSchoolRequest(
    { protocolVersion: 2, schoolId: 'muc', association, action, payload },
    { repo, openId, now: new Date(NOW.getTime() + seqMs) },
  );
  assert.equal(res.ok, true, res.message);
  return res.data;
}

test('ranking_only 全链路：发布（免小项/场地）→ 总领队报名 → 审核 → 拒抽签 → 直接开赛 → 录名次与成绩备注结赛', async () => {
  const repo = setupRepo();

  const created = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'cup_rope_1', slug: 'rope_skip', kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.RANKING_ONLY, name: '集体跳绳石榴籽杯', sportName: '跳绳',
    },
  });
  assert.equal(created.ok, true);
  const assoc = created.association.id;

  await req(repo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c01', userId: 'lead_c01', scopes: ['cup'] } });
  await req(repo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c02', userId: 'lead_c02', scopes: ['cup'] } });

  // 1. 发布 ranking_only 赛事（不传 legPlan / courtCount / tieAlgo）
  const pub = await req(repo, {
    association: assoc, action: 'publishCollegeEvent',
    payload: {
      requestId: 'pub_rope_1',
      title: '2026 集体跳绳大赛',
      rosterMin: 2,
      rosterMax: 10,
      startTime: FUTURE,
      location: '东田径场',
      description: '3 分钟 8 字集体跳绳计时',
    },
  });
  assert.equal(pub.ok, true, pub.message);
  assert.equal(pub.event.format, EVENT_FORMAT.RANKING_ONLY);
  assert.equal(pub.event.isRankingOnly, true);
  assert.equal(pub.event.legPlanText, '名次公示（无需小项排阵）');
  const eventId = pub.event.eventId;

  // 2. 总领队提交两院名单（无协会 membership）
  const sub1 = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'submitCollegeEntry',
    payload: { eventId, collegeId: 'c01', memberIds: ['c01_p1', 'c01_p2'] },
  });
  assert.equal(sub1.ok, true, sub1.message);
  const sub2 = await req(repo, {
    openId: 'oid_lead_c02', association: assoc, action: 'submitCollegeEntry',
    payload: { eventId, collegeId: 'c02', memberIds: ['c02_p1', 'c02_p2'] },
  });
  assert.equal(sub2.ok, true, sub2.message);

  // 未审核前直接开赛被拒
  const earlyStart = await req(repo, {
    association: assoc, action: 'startCollegeEvent', payload: { eventId },
  });
  assert.equal(earlyStart.ok, false);
  assert.match(earlyStart.message, /至少需要 1 个已通过审核/);

  // 3. 审核通过两院
  const rev1 = await req(repo, { association: assoc, action: 'reviewCollegeEntry', payload: { eventId, collegeId: 'c01', action: 'approve' } });
  assert.equal(rev1.ok, true, rev1.message);
  const rev2 = await req(repo, { association: assoc, action: 'reviewCollegeEntry', payload: { eventId, collegeId: 'c02', action: 'approve' } });
  assert.equal(rev2.ok, true, rev2.message);

  // 4. 抽签明确拒绝
  const drawDenied = await req(repo, {
    association: assoc, action: 'drawCollegeEvent', payload: { eventId },
  });
  assert.equal(drawDenied.ok, false);
  assert.match(drawDenied.message, /无需抽签/);

  // 5. 直接开赛（0 ties）
  const started = await req(repo, {
    association: assoc, action: 'startCollegeEvent', payload: { eventId },
  });
  assert.equal(started.ok, true, started.message);
  assert.equal(started.event.isOngoing, true);
  assert.deepEqual(started.ties, []);
  const forScope = repo.forScope;
  repo.forScope = scope => {
    const scoped = forScope(scope);
    scoped.ties.listByEvent = async () => assert.fail('公示赛没有大场，结赛不应查询');
    return scoped;
  };

  // 6. 录入名次 + scoreText 结赛
  const col1 = sub1.entry.college;
  const col2 = sub2.entry.college;

  // 超长 scoreText 拦截
  const badScoreText = await req(repo, {
    association: assoc, action: 'finishCollegeEvent',
    payload: { eventId, results: [{ college: col1, placement: 1, scoreText: 'a'.repeat(41) }] },
  });
  assert.equal(badScoreText.ok, false);

  const finished = await req(repo, {
    association: assoc, action: 'finishCollegeEvent',
    payload: {
      eventId,
      results: [
        { college: col1, placement: 1, scoreText: '286 个' },
        { college: col2, placement: 2, scoreText: '254 个' },
      ],
    },
  });
  assert.equal(finished.ok, true, finished.message);
  assert.equal(finished.event.isFinished, true);
  assert.equal(finished.results[0].scoreText, '286 个');
});

test('cloneCollegeEventDraft 复用上次配置并清空标题与开赛时间', () => {
  const draft = cloneCollegeEventDraft({
    format: EVENT_FORMAT.SINGLE_ELIM,
    title: '2025 匹克球杯',
    description: '老规程',
    legPlan: ['ms', 'ws', 'xd'],
    allowMultiEntry: false,
    rosterMin: 5,
    rosterMax: 16,
    tieAlgo: 'first_to_n',
    tieNetMode: 'point_diff',
    location: '新体育馆',
    courtCount: 4,
    startTime: '2025-10-01T10:00:00Z',
  });
  assert.equal(draft.title, '');
  assert.equal(draft.startTime, null);
  assert.equal(draft.description, '老规程');
  assert.deepEqual(draft.legPlan, ['ms', 'ws', 'xd']);
  assert.equal(draft.allowMultiEntry, false);
  assert.equal(draft.rosterMin, 5);
  assert.equal(draft.rosterMax, 16);
  assert.equal(draft.courtCount, '4');
  assert.equal(draft.location, '新体育馆');
});

test('cup-home 复用入口与 college-placement 成绩备注页面层行为正确', async () => {
  await withApi({
    listCollegeEvents: () => ({
      ok: true,
      canManage: true,
      total: 1,
      hasMore: false,
      events: [{
        eventId: 'cev_prev_1',
        title: '2025 跳绳杯',
        status: 0,
        statusLabel: '报名中',
        legPlanText: '名次公示（无需小项排阵）',
        rosterText: '2–10 人',
      }],
    }),
  }, async () => {
    const cup = instantiate(loadPage('cup-home'));
    await cup.onLoad({ projectId: 'pkb' });
    await withWx(({ navigations }) => {
      cup.onReuseLast();
      assert.match(navigations[0], /college-event-edit\?projectId=pkb&reuseEventId=cev_prev_1/);
    });
  });

  const placement = instantiate(loadPage('college-placement'));
  placement.setData({
    view: {
      canSubmit: true,
      isRankingOnly: true,
      rows: [
        { college: '法学院', placementText: '1', scoreText: '' },
        { college: '信息工程学院', placementText: '2', scoreText: '240 个' },
      ],
    },
  });
  placement.onInputScoreText({ currentTarget: { dataset: { index: 0 } }, detail: { value: '275 个' } });
  const collected = placement.collectResults();
  assert.equal(collected.error, '');
  assert.deepEqual(collected.results, [
    { college: '法学院', placement: 1, scoreText: '275 个' },
    { college: '信息工程学院', placement: 2, scoreText: '240 个' },
  ]);
});
