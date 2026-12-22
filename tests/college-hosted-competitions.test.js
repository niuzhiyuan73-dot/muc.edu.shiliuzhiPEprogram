/**
 * P2 院级个人赛 / 双打赛 / 团队赛端到端测试
 *
 * 覆盖：
 * 1. 院级个人赛：college_host 部长与协管全生命周期、无权限/跨院拦截、跨院报名拦截、
 *    college_only 可见性隔离、严格零 Elo 等级分、严格零赛季积分。
 * 2. 院级团队赛与院内分队（college_unit）：部长建队自动生效、学生建队待审由本院审核、
 *    跨院加队被拒、院级团队赛建赛/报名/审核/锁定/抽签/排期/录分/发布/结算全流程、
 *    自由队跨院球员报名被拒、跨院部长拦截、college_only 隔离。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { buildSchoolContext } = require('../src/server/services/school-context.js');
const eventHandlers = require('../src/server/services/school-event-service.js');
const matchHandlers = require('../src/server/services/school-match-service.js');
const teamHandlers = require('../src/server/services/team-service.js');
const teamEventHandlers = require('../src/server/services/team-event-service.js');
const { decideSettlement } = require('../src/server/services/school-rating-service.js');
const { collectEventPointFacts } = require('../src/server/services/school-points-service.js');
const { schoolMemberKey, schoolMembershipKey, collegeTeamKey } = require('../src/shared/utils/school.js');
const {
  meetCollegeLeadKey, COLLEGE_LEAD_ROLE, COLLEGE_LEAD_SCOPE,
} = require('../src/shared/utils/meet-scope.js');
const {
  MATCH_TYPE, EVENT_HOST_SCOPE, EVENT_VISIBILITY, EXCLUSION_REASON,
  TEAM_TYPE, TEAM_STATUS, TEAM_EVENT_STATUS, TEAM_ENTRY_STATUS, TEAM_MATCH_STATUS,
} = require('../src/shared/utils/constants.js');

const NOW = new Date('2026-10-15T10:00:00.000Z');
const FUTURE_START = new Date(NOW.getTime() + 24 * 60 * 60 * 1000).toISOString();
const PAST_MATCH_TIME = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();

function fixture() {
  const seed = createSchoolDemoSeed();
  const addUser = (id, collegeId, gender = 'M', associations = ['pkb', 'bk']) => {
    seed.users.push({
      _id: id, openId: `oid_${id}`, nickName: id, realName: id, gender,
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc',
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, 'muc'), userId: id, schoolId: 'muc',
      collegeId, studentId: `S_${id}`, status: 'active',
    });
    for (const association of associations) {
      seed.memberships.push({
        _id: schoolMembershipKey(id, { schoolId: 'muc', association }),
        userId: id, schoolId: 'muc', association,
        collegeId, role: 'member', status: 'active',
      });
    }
  };

  addUser('dir_c01', 'c01', 'M');
  addUser('asst_c01', 'c01', 'F');
  addUser('nohost_c01', 'c01', 'M');
  addUser('dir_c02', 'c02', 'M');
  addUser('ref_c01', 'c01', 'M');

  for (let i = 1; i <= 6; i += 1) {
    addUser(`c01_p${i}`, 'c01', 'M');
  }
  for (let i = 1; i <= 5; i += 1) {
    addUser(`c01_q${i}`, 'c01', 'M');
  }
  addUser('c02_p1', 'c02', 'M');

  seed.sportsMeetCollegeLeads = seed.sportsMeetCollegeLeads || [];
  seed.sportsMeetCollegeLeads.push(
    {
      _id: meetCollegeLeadKey('muc', 'c01', 'dir_c01'),
      schoolId: 'muc', collegeId: 'c01', userId: 'dir_c01',
      leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
      scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.CUP, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
      status: 'active',
    },
    {
      _id: meetCollegeLeadKey('muc', 'c01', 'asst_c01'),
      schoolId: 'muc', collegeId: 'c01', userId: 'asst_c01',
      leadRole: COLLEGE_LEAD_ROLE.ASSISTANT,
      appointedBy: 'dir_c01',
      scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
      status: 'active',
    },
    {
      _id: meetCollegeLeadKey('muc', 'c01', 'nohost_c01'),
      schoolId: 'muc', collegeId: 'c01', userId: 'nohost_c01',
      leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
      scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.CUP],
      status: 'active',
    },
    {
      _id: meetCollegeLeadKey('muc', 'c02', 'dir_c02'),
      schoolId: 'muc', collegeId: 'c02', userId: 'dir_c02',
      leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
      scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
      status: 'active',
    },
  );

  return createSchoolMemoryRepo(seed);
}

async function call(repo, handlers, action, payload = {}, {
  actor = 'dir_c01', association = 'pkb', now = NOW,
} = {}) {
  const ctx = await buildSchoolContext({
    repo, actorId: actor, scope: { schoolId: 'muc', association }, now,
  });
  const res = await handlers[action](payload, ctx);
  return res && res.data !== undefined ? res.data : res;
}

const validPersonalEvent = (extra = {}) => ({
  title: '计科院院内单打赛',
  description: '院内交流赛',
  matchType: MATCH_TYPE.SINGLES,
  level: 3,
  format: 'single_elim',
  bronzeMode: 'tied',
  seedMode: 'elo',
  seedCount: 2,
  startTime: FUTURE_START,
  courtCount: 2,
  hostScope: EVENT_HOST_SCOPE.COLLEGE,
  hostCollegeId: 'c01',
  visibility: EVENT_VISIBILITY.SCHOOL,
  ...extra,
});

test('院级个人赛：权限与隔离、全生命周期、零 Elo 与零赛季积分', async () => {
  const repo = fixture();

  // 无 college_host 权限被拒
  const noScope = await call(repo, eventHandlers, 'publishSchoolEvent', {
    requestId: 'cevt_noscope', ...validPersonalEvent(),
  }, { actor: 'nohost_c01' });
  assert.equal(noScope.ok, false);

  // 跨学院部长被拒
  const crossHost = await call(repo, eventHandlers, 'publishSchoolEvent', {
    requestId: 'cevt_cross', ...validPersonalEvent(),
  }, { actor: 'dir_c02' });
  assert.equal(crossHost.ok, false);

  // 本院部长发布（强制 unrated + pointsEnabled: false）
  const published = await call(repo, eventHandlers, 'publishSchoolEvent', {
    requestId: 'cevt_ok', ...validPersonalEvent({ visibility: EVENT_VISIBILITY.COLLEGE_ONLY }),
  }, { actor: 'dir_c01' });
  assert.equal(published.ok, true, published.message);
  const eventId = published.event.eventId;
  assert.equal(published.event.hostScope, EVENT_HOST_SCOPE.COLLEGE);
  assert.equal(published.event.hostCollegeId, 'c01');
  assert.equal(published.event.rated, false);
  assert.equal(published.event.pointsEnabled, false);

  // college_only 可见性隔离：外院看不见列表也打不开详情
  const listOther = await call(repo, eventHandlers, 'listSchoolEvents', {}, { actor: 'c02_p1' });
  assert.equal(listOther.ok, true);
  assert.equal(listOther.events.some(e => e.eventId === eventId), false);

  const detailOther = await call(repo, eventHandlers, 'getSchoolEvent', { eventId }, { actor: 'c02_p1' });
  assert.equal(detailOther.ok, false);

  // 本院学生可见，列表返回院级元数据
  const listOwn = await call(repo, eventHandlers, 'listSchoolEvents', {}, { actor: 'c01_p1' });
  assert.equal(listOwn.ok, true);
  const row = listOwn.events.find(e => e.eventId === eventId);
  assert.ok(row);
  assert.equal(row.hostScope, EVENT_HOST_SCOPE.COLLEGE);
  assert.equal(row.rated, false);

  // 外院学生即使直接调报名也被拒
  const signupOther = await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId }, { actor: 'c02_p1' });
  assert.equal(signupOther.ok, false);

  // 本院 2 人报名
  const s1 = await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId }, { actor: 'c01_p1' });
  const s2 = await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId }, { actor: 'c01_p2' });
  assert.equal(s1.ok, true, s1.message);
  assert.equal(s2.ok, true, s2.message);

  // 协管抽签、开赛、代签、指派裁判
  const drawn = await call(repo, eventHandlers, 'drawSchoolEvent', { eventId, seedValue: 7 }, { actor: 'asst_c01' });
  assert.equal(drawn.ok, true, drawn.message);
  assert.equal(drawn.matchIds.length, 1);
  const matchId = drawn.matchIds[0];

  const matchDoc = await repo.matches.getById(matchId);
  assert.equal(matchDoc.rated, false);
  assert.equal(matchDoc.hostScope, EVENT_HOST_SCOPE.COLLEGE);
  assert.equal(matchDoc.hostCollegeId, 'c01');

  const started = await call(repo, eventHandlers, 'startSchoolEvent', { eventId }, { actor: 'asst_c01' });
  assert.equal(started.ok, true, started.message);

  const checkIn = await call(repo, eventHandlers, 'checkInSchoolEvent', {
    eventId, userId: 'c01_p1',
  }, { actor: 'asst_c01' });
  assert.equal(checkIn.ok, true, checkIn.message);

  const assigned = await call(repo, matchHandlers, 'assignSchoolMatchReferee', {
    matchId, refereeId: 'ref_c01',
  }, { actor: 'asst_c01' });
  assert.equal(assigned.ok, true, assigned.message);

  // 跨院部长不能操作本院比赛
  const crossRef = await call(repo, matchHandlers, 'forfeitSchoolMatch', {
    matchId, forfeitBy: 'c01_p2',
  }, { actor: 'dir_c02' });
  assert.equal(crossRef.ok, false);

  // 记录前检查 Elo 计数与评分快照
  const ratingsBefore = await repo.memberRatings.list();
  const countersBefore = await repo.ratingCounters.list();

  // 协管判负（走结算路径），确认严格不计 Elo
  const forfeited = await call(repo, matchHandlers, 'forfeitSchoolMatch', {
    matchId, forfeitBy: 'c01_p2',
  }, { actor: 'asst_c01' });
  assert.equal(forfeited.ok, true, forfeited.message);

  const settledMatch = await repo.matches.getById(matchId);
  const eventDoc = await repo.events.getById(eventId);
  const decisionForfeit = decideSettlement(settledMatch, eventDoc);
  assert.equal(decisionForfeit.rated, false);
  assert.equal(decisionForfeit.exclusionReason, EXCLUSION_REASON.FORFEIT);
  const decisionNormal = decideSettlement(
    { ...settledMatch, outcome: 'normal', rated: false },
    eventDoc,
  );
  assert.equal(decisionNormal.rated, false);
  assert.equal(decisionNormal.exclusionReason, EXCLUSION_REASON.UNRATED_EVENT);
  assert.equal((await repo.memberRatings.list()).length, ratingsBefore.length);
  assert.equal((await repo.ratingCounters.list()).length, countersBefore.length);

  // 完赛
  const finished = await call(repo, eventHandlers, 'finishSchoolEvent', {
    eventId,
    results: [
      { userId: 'c01_p1', placement: 1 },
      { userId: 'c01_p2', placement: 2 },
    ],
  }, { actor: 'dir_c01' });
  assert.equal(finished.ok, true, finished.message);

  // 严格零赛季积分
  const finishedEvent = await repo.events.getById(eventId);
  const facts = collectEventPointFacts(finishedEvent);
  assert.deepEqual(facts, []);
});

test('院内分队（college_unit）与院级团队赛：全生命周期与隔离校验', async () => {
  const repo = fixture();
  const BK = { association: 'bk' };

  // 部长建 college_unit 自动生效
  const hostTeamRes = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科一班', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'unit_1',
  }, { actor: 'dir_c01', ...BK });
  assert.equal(hostTeamRes.ok, true, hostTeamRes.message);
  const team1Id = hostTeamRes.teamId;
  const team1 = await repo.teams.getById(team1Id);
  assert.equal(team1.status, TEAM_STATUS.ACTIVE);
  assert.equal(team1.type, TEAM_TYPE.COLLEGE_UNIT);

  // 学生建 college_unit 需审核，由本院部长通过
  const stuTeamRes = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科二班', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'unit_2',
  }, { actor: 'c01_q1', ...BK });
  assert.equal(stuTeamRes.ok, true, stuTeamRes.message);
  const team2Id = stuTeamRes.teamId;
  assert.equal((await repo.teams.getById(team2Id)).status, TEAM_STATUS.PENDING);

  // 跨院部长不能审批
  const badReview = await call(repo, teamHandlers, 'reviewTeamApplication', {
    teamId: team2Id, approve: true,
  }, { actor: 'dir_c02', ...BK });
  assert.equal(badReview.ok, false);

  const okReview = await call(repo, teamHandlers, 'reviewTeamApplication', {
    teamId: team2Id, approve: true,
  }, { actor: 'dir_c01', ...BK });
  assert.equal(okReview.ok, true, okReview.message);
  assert.equal((await repo.teams.getById(team2Id)).status, TEAM_STATUS.ACTIVE);

  // 外院学生不能加入本院分队
  const crossJoin = await call(repo, teamHandlers, 'applyToJoinTeam', {
    teamId: team1Id,
  }, { actor: 'c02_p1', ...BK });
  assert.equal(crossJoin.ok, false);

  // 凑齐两队 5 人名单
  for (let i = 1; i <= 4; i += 1) {
    const uid = `c01_p${i}`;
    await call(repo, teamHandlers, 'applyToJoinTeam', { teamId: team1Id }, { actor: uid, ...BK });
    await call(repo, teamHandlers, 'reviewTeamMember', { teamId: team1Id, userId: uid, approve: true }, { actor: 'dir_c01', ...BK });
  }
  for (let i = 2; i <= 5; i += 1) {
    const uid = `c01_q${i}`;
    await call(repo, teamHandlers, 'applyToJoinTeam', { teamId: team2Id }, { actor: uid, ...BK });
    await call(repo, teamHandlers, 'reviewTeamMember', { teamId: team2Id, userId: uid, approve: true }, { actor: 'c01_q1', ...BK });
  }

  // 跨院部长不能建 c01 院级团队赛
  const crossCreate = await call(repo, teamEventHandlers, 'createTeamEvent', {
    name: '计科班际篮球赛',
    format: 'single_elim',
    presetKey: 'campus-2x20',
    requestId: 'ctev_cross',
    hostScope: EVENT_HOST_SCOPE.COLLEGE,
    hostCollegeId: 'c01',
    visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
  }, { actor: 'dir_c02', ...BK });
  assert.equal(crossCreate.ok, false);

  // 本院部长创建院级团队赛（college_only）
  const created = await call(repo, teamEventHandlers, 'createTeamEvent', {
    name: '计科班际篮球赛',
    format: 'single_elim',
    presetKey: 'campus-2x20',
    requestId: 'ctev_ok',
    hostScope: EVENT_HOST_SCOPE.COLLEGE,
    hostCollegeId: 'c01',
    visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
  }, { actor: 'dir_c01', ...BK });
  assert.equal(created.ok, true, created.message);
  const eventId = created.eventId;

  // 外院看不见 college_only 团队赛
  const otherList = await call(repo, teamEventHandlers, 'listTeamEvents', {}, { actor: 'c02_p1', ...BK });
  assert.equal(otherList.ok, true);
  assert.equal(otherList.events.some(e => e.eventId === eventId), false);
  const otherDetail = await call(repo, teamEventHandlers, 'getTeamEvent', { eventId }, { actor: 'c02_p1', ...BK });
  assert.equal(otherDetail.ok, false);

  // 自由队包含外院球员时报名被拒
  const freeTeamRes = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '混编自由队', requestId: 'free_mix',
  }, { actor: 'c01_p5', ...BK });
  assert.equal(freeTeamRes.ok, true, freeTeamRes.message);
  const freeId = freeTeamRes.teamId;
  await call(repo, teamHandlers, 'reviewTeamApplication', { teamId: freeId, approve: true }, { actor: 'demo_muc_admin', ...BK });
  for (const uid of ['c01_p1', 'c01_p2', 'c01_p3', 'c02_p1']) {
    await call(repo, teamHandlers, 'applyToJoinTeam', { teamId: freeId }, { actor: uid, ...BK });
    await call(repo, teamHandlers, 'reviewTeamMember', { teamId: freeId, userId: uid, approve: true }, { actor: 'c01_p5', ...BK });
  }
  const mixedSubmit = await call(repo, teamEventHandlers, 'submitTeamEntry', {
    eventId, teamId: freeId,
  }, { actor: 'c01_p5', ...BK });
  assert.equal(mixedSubmit.ok, false);

  // 两支本院分队报名、协管审核、锁定、抽签
  const sub1 = await call(repo, teamEventHandlers, 'submitTeamEntry', { eventId, teamId: team1Id }, { actor: 'dir_c01', ...BK });
  const sub2 = await call(repo, teamEventHandlers, 'submitTeamEntry', { eventId, teamId: team2Id }, { actor: 'c01_q1', ...BK });
  assert.equal(sub1.ok, true, sub1.message);
  assert.equal(sub2.ok, true, sub2.message);

  // 跨院部长审核被拒
  const crossApprove = await call(repo, teamEventHandlers, 'reviewTeamEntry', {
    eventId, teamId: team1Id, approve: true,
  }, { actor: 'dir_c02', ...BK });
  assert.equal(crossApprove.ok, false);

  const app1 = await call(repo, teamEventHandlers, 'reviewTeamEntry', { eventId, teamId: team1Id, approve: true }, { actor: 'asst_c01', ...BK });
  const app2 = await call(repo, teamEventHandlers, 'reviewTeamEntry', { eventId, teamId: team2Id, approve: true }, { actor: 'asst_c01', ...BK });
  assert.equal(app1.ok, true, app1.message);
  assert.equal(app2.ok, true, app2.message);
  assert.equal(app1.status, TEAM_ENTRY_STATUS.APPROVED);

  const locked = await call(repo, teamEventHandlers, 'lockTeamEntries', { eventId }, { actor: 'asst_c01', ...BK });
  assert.equal(locked.ok, true, locked.message);

  const drawn = await call(repo, teamEventHandlers, 'drawTeamEvent', { eventId }, { actor: 'asst_c01', ...BK });
  assert.equal(drawn.ok, true, drawn.message);
  assert.equal(drawn.matchCount, 1);

  const matches = await repo.forScope({ schoolId: 'muc', association: 'bk' }).teamMatches.listByEvent(eventId);
  assert.equal(matches.length, 1);
  const match = matches[0];

  // 排期
  const scheduled = await call(repo, teamEventHandlers, 'updateTeamMatchSchedule', {
    matchId: match._id, matchTime: PAST_MATCH_TIME, location: '一号篮球场',
  }, { actor: 'asst_c01', ...BK });
  assert.equal(scheduled.ok, true, scheduled.message);

  // 录分（验证协管非队长也能录分）、发布、结算
  const recorded = await call(repo, teamEventHandlers, 'recordTeamMatch', {
    matchId: match._id, scoreA: 60, scoreB: 52,
  }, { actor: 'asst_c01', ...BK });
  assert.equal(recorded.ok, true, recorded.message);

  const pub = await call(repo, teamEventHandlers, 'publishTeamMatch', {
    matchId: match._id, approve: true,
  }, { actor: 'dir_c01', ...BK });
  assert.equal(pub.ok, true, pub.message);
  assert.equal((await repo.teamMatches.getById(match._id)).status, TEAM_MATCH_STATUS.PUBLISHED);

  const settled = await call(repo, teamEventHandlers, 'settleTeamEvent', { eventId }, { actor: 'dir_c01', ...BK });
  assert.equal(settled.ok, true, settled.message);
  assert.equal((await repo.teamEvents.getById(eventId)).status, TEAM_EVENT_STATUS.FINISHED);
});

test('P0-2 回归：getTeamEntryRoster 拦截院级主办方越权读取他院院队 / 他院分队 / 他人自由队名单', async () => {
  const repo = fixture();
  const BK = { association: 'bk' };
  const created = await call(repo, teamEventHandlers, 'createTeamEvent', {
    name: '计科班赛',
    format: 'single_elim',
    presetKey: 'campus-2x20',
    hostScope: EVENT_HOST_SCOPE.COLLEGE,
    hostCollegeId: 'c01',
    visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
    requestId: 'p0_roster_ev',
  }, { actor: 'dir_c01', ...BK });
  assert.equal(created.ok, true, created.message);
  const eventId = created.eventId;

  const unitC01 = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科本院队', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'p0_u_c01',
  }, { actor: 'dir_c01', ...BK });
  assert.equal(unitC01.ok, true, unitC01.message);

  const unitC02 = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '信工外院队', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c02', requestId: 'p0_u_c02',
  }, { actor: 'dir_c02', ...BK });
  assert.equal(unitC02.ok, true, unitC02.message);

  const freeTeam = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '校内自由队', requestId: 'p0_free_other',
  }, { actor: 'c02_p1', ...BK });
  assert.equal(freeTeam.ok, true, freeTeam.message);
  await call(repo, teamHandlers, 'reviewTeamApplication', { teamId: freeTeam.teamId, approve: true }, { actor: 'demo_muc_admin', ...BK });

  // 本院 college_unit 队放行
  const ownRoster = await call(repo, teamEventHandlers, 'getTeamEntryRoster', {
    eventId, teamId: unitC01.teamId,
  }, { actor: 'dir_c01', ...BK });
  assert.equal(ownRoster.ok, true, ownRoster.message);

  // 他院官方代表队、他院分队、他人自由队一律拒绝
  const otherCollegeCupTeam = collegeTeamKey('c02', { schoolId: 'muc', association: 'bk' });
  for (const [label, teamId] of [
    ['他院官方代表队', otherCollegeCupTeam],
    ['他院分队', unitC02.teamId],
    ['他人自由队', freeTeam.teamId],
  ]) {
    const blocked = await call(repo, teamEventHandlers, 'getTeamEntryRoster', {
      eventId, teamId,
    }, { actor: 'dir_c01', ...BK });
    assert.equal(blocked.ok, false, `院级主办方不应能读取${label}名单`);
  }
});

test('P0-5 回归：college_only 个人赛与团队赛关联只读接口拒绝外院访问', async () => {
  const repo = fixture();
  const BK = { association: 'bk' };
  const PKB = { association: 'pkb' };
  const ev = await call(repo, eventHandlers, 'publishSchoolEvent', validPersonalEvent({
    title: '计科私密单打',
    location: '1号台',
    quota: 8,
    level: 1,
    hostScope: EVENT_HOST_SCOPE.COLLEGE,
    hostCollegeId: 'c01',
    visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
    requestId: 'p0_priv_ind',
  }), { actor: 'dir_c01', ...PKB });
  assert.equal(ev.ok, true, ev.message);
  await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId: ev.event.eventId }, { actor: 'c01_p1', ...PKB });
  await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId: ev.event.eventId }, { actor: 'c01_p2', ...PKB });
  await call(repo, eventHandlers, 'drawSchoolEvent', { eventId: ev.event.eventId }, { actor: 'dir_c01', ...PKB });

  const hostMatches = await call(repo, matchHandlers, 'listSchoolMatches', { eventId: ev.event.eventId }, { actor: 'dir_c01', ...PKB });
  assert.equal(hostMatches.ok, true, hostMatches.message);
  assert.ok(hostMatches.matches.length > 0);
  const matchId = hostMatches.matches[0].matchId;

  const otherListAll = await call(repo, matchHandlers, 'listSchoolMatches', {}, { actor: 'c02_p1', ...PKB });
  assert.equal(otherListAll.matches.some(m => m.matchId === matchId), false);
  const otherListByEvent = await call(repo, matchHandlers, 'listSchoolMatches', { eventId: ev.event.eventId }, { actor: 'c02_p1', ...PKB });
  assert.equal(otherListByEvent.ok, false);
  const otherMatchDetail = await call(repo, matchHandlers, 'getSchoolMatch', { matchId }, { actor: 'c02_p1', ...PKB });
  assert.equal(otherMatchDetail.ok, false);

  // 团队赛关联只读接口拦截
  const tev = await call(repo, teamEventHandlers, 'createTeamEvent', {
    name: '计科私密篮球赛',
    format: 'single_elim',
    presetKey: 'campus-2x20',
    hostScope: EVENT_HOST_SCOPE.COLLEGE,
    hostCollegeId: 'c01',
    visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
    requestId: 'p0_priv_team',
  }, { actor: 'dir_c01', ...BK });
  assert.equal(tev.ok, true, tev.message);
  const t1 = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科甲', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'p0_t1',
  }, { actor: 'dir_c01', ...BK });
  const t2 = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科乙', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'p0_t2',
  }, { actor: 'dir_c01', ...BK });
  for (const [tid, uids] of [
    [t1.teamId, ['c01_p1', 'c01_p2', 'c01_p3', 'c01_p4']],
    [t2.teamId, ['c01_q1', 'c01_q2', 'c01_q3', 'c01_q4', 'c01_q5']],
  ]) {
    for (const uid of uids) {
      await call(repo, teamHandlers, 'applyToJoinTeam', { teamId: tid }, { actor: uid, ...BK });
      await call(repo, teamHandlers, 'reviewTeamMember', { teamId: tid, userId: uid, approve: true }, { actor: 'dir_c01', ...BK });
    }
    const sub = await call(repo, teamEventHandlers, 'submitTeamEntry', { eventId: tev.eventId, teamId: tid }, { actor: 'dir_c01', ...BK });
    assert.equal(sub.ok, true, sub.message);
    const rev = await call(repo, teamEventHandlers, 'reviewTeamEntry', { eventId: tev.eventId, teamId: tid, approve: true }, { actor: 'dir_c01', ...BK });
    assert.equal(rev.ok, true, rev.message);
  }
  const locked = await call(repo, teamEventHandlers, 'lockTeamEntries', { eventId: tev.eventId }, { actor: 'dir_c01', ...BK });
  assert.equal(locked.ok, true, locked.message);
  const drawn = await call(repo, teamEventHandlers, 'drawTeamEvent', { eventId: tev.eventId }, { actor: 'dir_c01', ...BK });
  assert.equal(drawn.ok, true, drawn.message);
  const teamMatches = await repo.forScope({ schoolId: 'muc', association: 'bk' }).teamMatches.listByEvent(tev.eventId);
  const tMatchId = teamMatches[0]._id;

  const otherStats = await call(repo, teamEventHandlers, 'getTeamMatchStats', { matchId: tMatchId }, { actor: 'c02_p1', ...BK });
  assert.equal(otherStats.ok, false);
  const otherPlayerStats = await call(repo, teamEventHandlers, 'getTeamEventPlayerStats', { eventId: tev.eventId }, { actor: 'c02_p1', ...BK });
  assert.equal(otherPlayerStats.ok, false);
  const otherLive = await call(repo, teamEventHandlers, 'getTeamLiveScores', { matchIds: [tMatchId] }, { actor: 'c02_p1', ...BK });
  assert.equal(otherLive.scores.length, 0);
  const otherRecord = await call(repo, teamEventHandlers, 'getTeamRecord', { teamId: t1.teamId }, { actor: 'c02_p1', ...BK });
  assert.equal(otherRecord.seasons.some(s => s.eventId === tev.eventId), false);
});
