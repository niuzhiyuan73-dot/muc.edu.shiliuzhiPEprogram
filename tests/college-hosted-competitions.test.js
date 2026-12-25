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
const { schoolMemberKey, schoolMembershipKey, collegeTeamKey, schoolAssociationKey } = require('../src/shared/utils/school.js');
const {
  meetCollegeLeadKey, COLLEGE_LEAD_ROLE, COLLEGE_LEAD_SCOPE,
} = require('../src/shared/utils/meet-scope.js');
const {
  MATCH_TYPE, EVENT_HOST_SCOPE, EVENT_VISIBILITY, EXCLUSION_REASON,
  TEAM_TYPE, TEAM_STATUS, TEAM_EVENT_STATUS, TEAM_ENTRY_STATUS, TEAM_MATCH_STATUS,
  TEAM_STAT_INTEGRITY,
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

test('P1-3, P1-4 & P1-7 回归：仅 college_host 个人赛录分权限、listTeamEvents 分页不死循环、listTeams 可见待审分队', async () => {
  const repo = fixture();
  const PKB = { association: 'pkb' };
  const BK = { association: 'bk' };

  // 仅持 college_host（无 cup）的院级主办方在自己举办的个人赛中应有 canRecord / canConfirm / canForfeit 且可录分
  await repo.sportsMeetCollegeLeads.set(meetCollegeLeadKey('muc', 'c01', 'host_only_c01'), {
    schoolId: 'muc', collegeId: 'c01', userId: 'host_only_c01',
    leadRole: COLLEGE_LEAD_ROLE.DIRECTOR, scopes: [COLLEGE_LEAD_SCOPE.COLLEGE_HOST], status: 'active',
  });
  const seed = createSchoolDemoSeed();
  await repo.users.set('host_only_c01', {
    _id: 'host_only_c01', openId: 'oid_host_only_c01', nickName: 'host_only_c01', realName: 'host_only_c01',
    gender: 'M', platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc',
  });
  await repo.schoolMembers.set(schoolMemberKey('host_only_c01', 'muc'), {
    _id: schoolMemberKey('host_only_c01', 'muc'), userId: 'host_only_c01', schoolId: 'muc',
    collegeId: 'c01', studentId: 'S_host_only', status: 'active',
  });
  await repo.memberships.set(schoolMembershipKey('host_only_c01', { schoolId: 'muc', association: 'pkb' }), {
    _id: schoolMembershipKey('host_only_c01', { schoolId: 'muc', association: 'pkb' }),
    userId: 'host_only_c01', schoolId: 'muc', association: 'pkb', collegeId: 'c01', role: 'member', status: 'active',
  });
  assert.ok(seed);

  const ev = await call(repo, eventHandlers, 'publishSchoolEvent', validPersonalEvent({
    title: '计科仅办赛单打', requestId: 'p1_host_only_ev',
  }), { actor: 'host_only_c01', ...PKB });
  assert.equal(ev.ok, true, ev.message);
  await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId: ev.event.eventId }, { actor: 'c01_p1', ...PKB });
  await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId: ev.event.eventId }, { actor: 'c01_p2', ...PKB });
  await call(repo, eventHandlers, 'drawSchoolEvent', { eventId: ev.event.eventId }, { actor: 'host_only_c01', ...PKB });
  const started = await call(repo, eventHandlers, 'startSchoolEvent', { eventId: ev.event.eventId }, { actor: 'host_only_c01', ...PKB });
  assert.equal(started.ok, true, started.message);
  const listRes = await call(repo, matchHandlers, 'listSchoolMatches', { eventId: ev.event.eventId }, { actor: 'host_only_c01', ...PKB });
  assert.equal(listRes.matches[0].canRecord, true);
  assert.equal(listRes.matches[0].canSubmitScore, true);
  const scored = await call(repo, matchHandlers, 'submitSchoolMatch', {
    matchId: listRes.matches[0].matchId, scoreA: [11, 11], scoreB: [6, 7],
  }, { actor: 'host_only_c01', ...PKB });
  assert.equal(scored.ok, true, scored.message);

  // listTeamEvents：前两场为 c01 college_only，第 3 场为公开赛事；c02 学生 limit=1 不死循环且能直接拿到公开赛事
  const pubEv = await call(repo, teamEventHandlers, 'createTeamEvent', {
    name: '全校公开赛', format: 'single_elim', presetKey: 'campus-2x20', requestId: 'p1_pub_bk',
  }, { actor: 'demo_muc_admin', ...BK });
  assert.equal(pubEv.ok, true, pubEv.message);
  for (const tag of ['h1', 'h2']) {
    const hid = await call(repo, teamEventHandlers, 'createTeamEvent', {
      name: `计科私密_${tag}`, format: 'single_elim', presetKey: 'campus-2x20',
      hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
      requestId: `p1_hid_${tag}`,
    }, { actor: 'dir_c01', ...BK, now: new Date(NOW.getTime() + 60000 * (tag === 'h1' ? 1 : 2)) });
    assert.equal(hid.ok, true, hid.message);
  }
  const page1 = await call(repo, teamEventHandlers, 'listTeamEvents', { offset: 0, limit: 1 }, { actor: 'c02_p1', ...BK });
  assert.equal(page1.ok, true, page1.message);
  assert.ok(page1.events.some(e => e.eventId === pubEv.eventId), '应穿透隐藏的 college_only 赛事直接翻到公开赛事');
  assert.equal(page1.nextOffset === 0 && page1.hasMore, false, '不得在 offset=0 死循环');

  // listTeams：c01 主办方应能看到本院待审核 college_unit 球队且 canManage=true
  const pendingUnit = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科待审分队', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'p1_pend_u',
  }, { actor: 'c01_p1', ...BK });
  assert.equal(pendingUnit.ok, true, pendingUnit.message);
  const hostList = await call(repo, teamHandlers, 'listTeams', {}, { actor: 'dir_c01', ...BK });
  const row = hostList.teams.find(t => t.teamId === pendingUnit.teamId);
  assert.ok(row, '主办方应在 listTeams 中看到本院待审分队');
  assert.equal(row.canManage, true);
});

test('P1-3 回归：院级足球赛（fb）主办方排期、录赛报与审核发布权限放行，跨院拦截', async () => {
  const footballMatch = require('../src/server/services/football-match-service.js');
  const footballSchedule = require('../src/server/services/football-schedule-service.js');
  const repo = fixture();
  const FB = { association: 'fb' };
  const scoped = repo.forScope({ schoolId: 'muc', association: 'fb' });
  await scoped.schoolAssociations.set('muc:fb', {
    _id: 'muc:fb', schoolId: 'muc', association: 'fb', status: 'active', sportScheduleRevision: 0, sportScheduleRequests: [],
  });
  await scoped.memberships.set(schoolMembershipKey('dir_c01', { schoolId: 'muc', association: 'fb' }), {
    _id: schoolMembershipKey('dir_c01', { schoolId: 'muc', association: 'fb' }),
    userId: 'dir_c01', schoolId: 'muc', association: 'fb', collegeId: 'c01', role: 'member', status: 'active',
  });
  await scoped.memberships.set(schoolMembershipKey('dir_c02', { schoolId: 'muc', association: 'fb' }), {
    _id: schoolMembershipKey('dir_c02', { schoolId: 'muc', association: 'fb' }),
    userId: 'dir_c02', schoolId: 'muc', association: 'fb', collegeId: 'c02', role: 'member', status: 'active',
  });
  const evId = 'ev_fb_c01';
  await scoped.teamEvents.set(evId, {
    _id: evId, schoolId: 'muc', association: 'fb', name: '计科院级足球赛',
    sportFormat: 'football11', format: 'single_elim', status: 'scheduled', revision: 1,
    hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
    rules: { matchMinutes: 90, extraTimeMinutes: 30, shootout: true, matchRosterMax: 18, maxSubs: 5 },
  });
  await scoped.teams.set('fb_t1', { _id: 'fb_t1', schoolId: 'muc', association: 'fb', name: '计科1队', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', status: 'active', captainId: 'c01_p1' });
  await scoped.teams.set('fb_t2', { _id: 'fb_t2', schoolId: 'muc', association: 'fb', name: '计科2队', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', status: 'active', captainId: 'c01_p2' });
  await scoped.teamEventEntries.set(`ten:${evId}:fb_t1`, { _id: `ten:${evId}:fb_t1`, schoolId: 'muc', association: 'fb', eventId: evId, teamId: 'fb_t1', status: 'locked', roster: [] });
  await scoped.teamEventEntries.set(`ten:${evId}:fb_t2`, { _id: `ten:${evId}:fb_t2`, schoolId: 'muc', association: 'fb', eventId: evId, teamId: 'fb_t2', status: 'locked', roster: [] });
  const mId = 'fb_m1';
  await scoped.teamMatches.set(mId, {
    _id: mId, schoolId: 'muc', association: 'fb', eventId: evId, round: 1, stage: 'main',
    sportFormat: 'football11', teamA: 'fb_t1', teamB: 'fb_t2', status: 'scheduled', revision: 1,
  });

  // 跨院主办方排期被拒
  const crossSched = await call(repo, footballSchedule, 'updateTeamMatchSchedule', {
    matchId: mId, location: '足球场1号', expectRevision: 1, requestId: 'fb_s_bad',
  }, { actor: 'dir_c02', ...FB });
  assert.equal(crossSched.ok, false);

  // 本院主办方排期成功
  const okSched = await call(repo, footballSchedule, 'updateTeamMatchSchedule', {
    matchId: mId, location: '足球场1号', expectRevision: 1, requestId: 'fb_s_ok',
  }, { actor: 'dir_c01', ...FB });
  assert.equal(okSched.ok, true, okSched.message);

  // 本院主办方可查看未发布名单，跨院被拒
  const crossLineup = await call(repo, footballMatch, 'getTeamMatchLineup', { matchId: mId }, { actor: 'dir_c02', ...FB });
  assert.equal(crossLineup.ok, false);
  const okLineup = await call(repo, footballMatch, 'getTeamMatchLineup', { matchId: mId }, { actor: 'dir_c01', ...FB });
  assert.equal(okLineup.ok, true, okLineup.message);

  // 跨院审核发布被拒
  const crossPub = await call(repo, footballMatch, 'publishTeamMatch', {
    matchId: mId, approve: true, expectRevision: 2, requestId: 'fb_p_bad',
  }, { actor: 'dir_c02', ...FB });
  assert.equal(crossPub.ok, false);
});

test('P2-5 回归：getTeamEvent 不向院级主办方暴露他人自由队；reviewTeamMember 复核学籍与学院', async () => {
  const repo = fixture();
  const BK = { association: 'bk' };
  const tev = await call(repo, teamEventHandlers, 'createTeamEvent', {
    name: '计科院内候选测试赛', format: 'single_elim', presetKey: 'campus-2x20',
    hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', visibility: EVENT_VISIBILITY.SCHOOL,
    requestId: 'p2_cand_ev',
  }, { actor: 'dir_c01', ...BK });
  assert.equal(tev.ok, true, tev.message);

  // c02 的自由队不应出现在 dir_c01 的 submitCandidates 里
  const freeC02 = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '信工自由队', requestId: 'p2_free_c02',
  }, { actor: 'c02_p1', ...BK });
  await call(repo, teamHandlers, 'reviewTeamApplication', { teamId: freeC02.teamId, approve: true }, { actor: 'demo_muc_admin', ...BK });
  const detail = await call(repo, teamEventHandlers, 'getTeamEvent', { eventId: tev.eventId }, { actor: 'dir_c01', ...BK });
  assert.equal(detail.submitCandidates.some(t => t.teamId === freeC02.teamId), false);

  // reviewTeamMember：待审入队后申请人转离本院，审核通过必须被拒
  const unitC01 = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科核验分队', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'p2_unit_c01',
  }, { actor: 'dir_c01', ...BK });
  await call(repo, teamHandlers, 'applyToJoinTeam', { teamId: unitC01.teamId }, { actor: 'c01_p1', ...BK });
  const memKey = schoolMemberKey('c01_p1', 'muc');
  const memDoc = await repo.schoolMembers.getById(memKey);
  await repo.schoolMembers.set(memKey, { ...memDoc, collegeId: 'c02' });
  const revAfterMove = await call(repo, teamHandlers, 'reviewTeamMember', {
    teamId: unitC01.teamId, userId: 'c01_p1', approve: true,
  }, { actor: 'dir_c01', ...BK });
  assert.equal(revAfterMove.ok, false);
});

test('P1-B 回归：院级主办方直接调 submitTeamEntry 代他人自由队报名被拒', async () => {
  const repo = fixture();
  const BK = { association: 'bk' };
  const created = await call(repo, teamEventHandlers, 'createTeamEvent', {
    name: '计科班赛报名权限校验', format: 'single_elim', presetKey: 'campus-2x20',
    hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01',
    visibility: EVENT_VISIBILITY.SCHOOL, requestId: 'p1b_ev',
  }, { actor: 'dir_c01', ...BK });
  assert.equal(created.ok, true, created.message);
  const eventId = created.eventId;

  const freeTeam = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '他人自由队', requestId: 'p1b_free',
  }, { actor: 'c02_p1', ...BK });
  assert.equal(freeTeam.ok, true, freeTeam.message);
  await call(repo, teamHandlers, 'reviewTeamApplication',
    { teamId: freeTeam.teamId, approve: true }, { actor: 'demo_muc_admin', ...BK });
  for (const uid of ['c01_p1', 'c01_p2', 'c01_p3', 'c01_p4']) {
    await call(repo, teamHandlers, 'applyToJoinTeam', { teamId: freeTeam.teamId }, { actor: uid, ...BK });
    await call(repo, teamHandlers, 'reviewTeamMember',
      { teamId: freeTeam.teamId, userId: uid, approve: true }, { actor: 'c02_p1', ...BK });
  }
  const hijack = await call(repo, teamEventHandlers, 'submitTeamEntry',
    { eventId, teamId: freeTeam.teamId }, { actor: 'dir_c01', ...BK });
  assert.equal(hijack.ok, false);
  assert.match(hijack.message, /队长/);

  // 本院 college_unit 分队由主办方代报仍应放行
  const unit = await call(repo, teamHandlers, 'createTeamApplication', {
    name: '计科本院分队', type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', requestId: 'p1b_unit',
  }, { actor: 'dir_c01', ...BK });
  assert.equal(unit.ok, true, unit.message);
  for (const uid of ['c01_q1', 'c01_q2', 'c01_q3', 'c01_q4']) {
    await call(repo, teamHandlers, 'applyToJoinTeam', { teamId: unit.teamId }, { actor: uid, ...BK });
    await call(repo, teamHandlers, 'reviewTeamMember',
      { teamId: unit.teamId, userId: uid, approve: true }, { actor: 'dir_c01', ...BK });
  }
  const own = await call(repo, teamEventHandlers, 'submitTeamEntry',
    { eventId, teamId: unit.teamId }, { actor: 'dir_c01', ...BK });
  assert.equal(own.ok, true, own.message);
});

test('P1-C 回归：getMyTeamProfile 普通团队与足球分支均按 college_only 可见 eventId 裁剪', async () => {
  const footballMatch = require('../src/server/services/football-match-service.js');
  const { teamMemberKey } = require('../src/shared/utils/school.js');
  const repo = fixture();
  const BK = { association: 'bk' };
  const FB = { association: 'fb' };
  const bkScope = repo.forScope({ schoolId: 'muc', association: 'bk' });
  const fbScope = repo.forScope({ schoolId: 'muc', association: 'fb' });
  await fbScope.schoolAssociations.set('muc:fb', {
    _id: 'muc:fb', schoolId: 'muc', association: 'fb', status: 'active',
    sportScheduleRevision: 0, sportScheduleRequests: [],
  });
  for (const [uid, collegeId] of [['c01_p1', 'c01'], ['c02_p1', 'c02']]) {
    for (const association of ['bk', 'fb']) {
      const mbKey = schoolMembershipKey(uid, { schoolId: 'muc', association });
      await repo.forScope({ schoolId: 'muc', association }).memberships.set(mbKey, {
        _id: mbKey, userId: uid, schoolId: 'muc', association,
        collegeId, role: 'member', status: 'active',
      });
    }
  }
  const seedBranch = async (scope, association, prefix, sportFormat, goalsOfHidden) => {
    const hiddenId = `${prefix}_hidden`;
    const publicId = `${prefix}_public`;
    for (const [eventId, extra] of [
      [hiddenId, { hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', visibility: EVENT_VISIBILITY.COLLEGE_ONLY }],
      [publicId, { hostScope: EVENT_HOST_SCOPE.SCHOOL, visibility: EVENT_VISIBILITY.SCHOOL }],
    ]) {
      await scope.teamEvents.set(eventId, {
        _id: eventId, schoolId: 'muc', association, name: eventId, sportFormat,
        format: 'single_elim', status: TEAM_EVENT_STATUS.FINISHED, revision: 1,
        ...extra,
      });
    }
    for (const [teamId, captain] of [[`${prefix}_t1`, 'c01_p1'], [`${prefix}_t2`, 'c01_p2']]) {
      await scope.teams.set(teamId, {
        _id: teamId, schoolId: 'muc', association, name: teamId, type: TEAM_TYPE.COLLEGE_UNIT,
        collegeId: 'c01', status: TEAM_STATUS.ACTIVE, captainId: captain,
      });
      for (const uid of ['c01_p1', 'c02_p1']) {
        const memKey = teamMemberKey(teamId, uid);
        await scope.teamMembers.set(memKey, {
          _id: memKey, teamId, userId: uid, status: 'active',
        });
      }
    }
    for (const [eventId, teamId] of [[hiddenId, `${prefix}_t1`], [publicId, `${prefix}_t2`]]) {
      await scope.teamEventEntries.set(`ten:${eventId}:${teamId}`, {
        _id: `ten:${eventId}:${teamId}`, schoolId: 'muc', association,
        eventId, teamId, status: 'locked', roster: [{ userId: 'c01_p1' }, { userId: 'c02_p1' }],
      });
      const matchId = `m_${eventId}`;
      await scope.teamMatches.set(matchId, {
        _id: matchId, schoolId: 'muc', association, eventId, sportFormat, round: 1, stage: 'main',
        teamA: teamId, teamB: teamId === `${prefix}_t1` ? `${prefix}_t2` : `${prefix}_t1`,
        status: TEAM_MATCH_STATUS.PUBLISHED, revision: 1,
        ...(sportFormat === 'football11' ? {
          sportPublished: {
            result: { scoreA: 1, scoreB: 0 },
            sides: {
              A: { players: ['c01_p1', 'c02_p1'].map(uid => ({ userId: uid, name: uid, appeared: true, goals: eventId === hiddenId ? goalsOfHidden : 1 })) },
              B: { players: [] },
            },
          },
        } : {}),
      });
    }
    return { hiddenId, publicId };
  };
  const bkIds = await seedBranch(bkScope, 'bk', 'bkp', 'basketball');
  const fbIds = await seedBranch(fbScope, 'fb', 'fbp', 'football11', 2);
  await bkScope.teamMatchStats.set('stat_bkp_hidden', {
    _id: 'stat_bkp_hidden', schoolId: 'muc', association: 'bk',
    eventId: bkIds.hiddenId, matchId: `m_${bkIds.hiddenId}`, userId: 'c01_p1',
    published: {
      integrity: TEAM_STAT_INTEGRITY.FULL, mode: 'simple',
      players: [{ userId: 'c01_p1', points: 10 }, { userId: 'c02_p1', points: 10 }],
    },
  });

  // 普通团队分支：外院看不到 college_only 的参赛经历、个人统计与总战绩
  const bkOut = await call(repo, teamEventHandlers, 'getMyTeamProfile', {}, { actor: 'c02_p1', ...BK });
  assert.equal(bkOut.ok, true, bkOut.message);
  assert.deepEqual(bkOut.events.map(e => e.eventId), [bkIds.publicId]);
  assert.equal(bkOut.statEvents.some(e => e.eventId === bkIds.hiddenId), false);
  assert.equal(bkOut.totals.pointsText, '—');
  const bkIn = await call(repo, teamEventHandlers, 'getMyTeamProfile', {}, { actor: 'c01_p1', ...BK });
  assert.equal(bkIn.ok, true, bkIn.message);
  assert.equal(bkIn.events.length, 2);
  assert.equal(bkIn.statEvents.some(e => e.eventId === bkIds.hiddenId), true);

  // 足球分支：外院看不到 college_only 的赛事行与进球统计
  const fbOut = await call(repo, footballMatch, 'getMyTeamProfile', {}, { actor: 'c02_p1', ...FB });
  assert.equal(fbOut.ok, true, fbOut.message);
  assert.deepEqual(fbOut.events.map(e => e.eventId), [fbIds.publicId]);
  assert.equal(fbOut.totals.goalsText, '1');
  const fbIn = await call(repo, footballMatch, 'getMyTeamProfile', {}, { actor: 'c01_p1', ...FB });
  assert.equal(fbIn.ok, true, fbIn.message);
  assert.equal(fbIn.events.length, 2);
  assert.equal(fbIn.totals.goalsText, '3');
});

test('P2-C 回归：listTeamEvents 无筛选路径恰好满页时 hasMore 为 false', async () => {
  const repo = fixture();
  const BK = { association: 'bk' };
  for (const tag of ['p2c_1', 'p2c_2']) {
    const created = await call(repo, teamEventHandlers, 'createTeamEvent', {
      name: `满页校验赛_${tag}`, format: 'single_elim', presetKey: 'campus-2x20',
      requestId: `p2c_ev_${tag}`,
    }, { actor: 'demo_muc_admin', ...BK });
    assert.equal(created.ok, true, created.message);
  }
  const page = await call(repo, teamEventHandlers, 'listTeamEvents',
    { offset: 0, limit: 2 }, { actor: 'demo_muc_admin', ...BK });
  assert.equal(page.ok, true, page.message);
  assert.equal(page.events.length, 2);
  assert.equal(page.total, 2);
  assert.equal(page.hasMore, false, '恰好满页且无更多数据时 hasMore 必须为 false');
  assert.equal(page.nextOffset, null);
});

test('批次 1 修复：排球(school名册)可指派普通在册学生为裁判/记录员，队长仍禁执法', async () => {
  const repo = fixture();
  const VB = { association: 'custom_vb' };
  const vbAssocKey = schoolAssociationKey({ schoolId: 'muc', association: 'custom_vb' });
  const vbScope = repo.forScope({ schoolId: 'muc', association: 'custom_vb' });
  await repo.schoolAssociations.set(vbAssocKey, {
    _id: vbAssocKey, schoolId: 'muc', association: 'custom_vb', status: 'active',
    kind: 'association', engineType: 'generic_team', sportType: 'team',
    name: '排球协会', shortName: '排球', sportName: '排球',
    scoringMode: 'sets', bestOfSets: 3, teamMinSize: 6, teamMaxSize: 12,
  });
  await vbScope.teamEvents.set('vb_ev1', {
    _id: 'vb_ev1', schoolId: 'muc', association: 'custom_vb', name: '排球院级赛',
    format: 'single_elim', status: TEAM_EVENT_STATUS.ONGOING, revision: 1,
    hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01',
    visibility: EVENT_VISIBILITY.SCHOOL,
  });
  await vbScope.teams.set('vb_t1', {
    _id: 'vb_t1', schoolId: 'muc', association: 'custom_vb', name: '排球A队',
    type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', status: TEAM_STATUS.ACTIVE, captainId: 'c01_p1',
  });
  await vbScope.teams.set('vb_t2', {
    _id: 'vb_t2', schoolId: 'muc', association: 'custom_vb', name: '排球B队',
    type: TEAM_TYPE.COLLEGE_UNIT, collegeId: 'c01', status: TEAM_STATUS.ACTIVE, captainId: 'c01_p2',
  });
  await vbScope.teamMatches.set('vb_m1', {
    _id: 'vb_m1', schoolId: 'muc', association: 'custom_vb', eventId: 'vb_ev1',
    round: 1, stage: 'main', teamA: 'vb_t1', teamB: 'vb_t2',
    status: TEAM_MATCH_STATUS.SCHEDULED, revision: 1,
  });

  // c01_p3 没有 memberships 记录，但属于本校在册学生
  const okAssign = await call(repo, teamEventHandlers, 'updateTeamMatchSchedule', {
    matchId: 'vb_m1', refereeId: 'c01_p3', recorderId: 'c01_p4', expectRevision: 1,
  }, { actor: 'dir_c01', ...VB });
  assert.equal(okAssign.ok, true, okAssign.message);
  assert.equal(okAssign.match.refereeId, 'c01_p3');
  assert.equal(okAssign.match.recorderId, 'c01_p4');

  // 参赛队队长仍不能执法自己队的比赛
  const capRef = await call(repo, teamEventHandlers, 'updateTeamMatchSchedule', {
    matchId: 'vb_m1', refereeId: 'c01_p1',
  }, { actor: 'dir_c01', ...VB });
  assert.equal(capRef.ok, false);
  assert.match(capRef.message, /队长/);
});

test('批次 1 修复：院级个人赛主办方可见未脱敏实名；finishSchoolEvent 短路不写 seasons.version', async () => {
  const repo = fixture();
  const PKB = { association: 'pkb' };
  const pkbScope = repo.forScope({ schoolId: 'muc', association: 'pkb' });
  const c01User = await repo.users.getById('c01_p1');
  await repo.users.set('c01_p1', { ...c01User, realName: '张三丰', nickName: '张三丰' });
  const c01User2 = await repo.users.getById('c01_p2');
  await repo.users.set('c01_p2', { ...c01User2, realName: '李四海', nickName: '李四海' });

  const created = await call(repo, eventHandlers, 'publishSchoolEvent', {
    requestId: 'batch1_realname_ev',
    ...validPersonalEvent({ title: '计科实名签到与结算隔离赛' }),
  }, { actor: 'dir_c01', ...PKB });
  assert.equal(created.ok, true, created.message);
  const eventId = created.event.eventId;

  await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId }, { actor: 'c01_p1', ...PKB });
  await call(repo, eventHandlers, 'signUpSchoolEvent', { eventId }, { actor: 'c01_p2', ...PKB });

  // 院级主办方可见实名，普通选手只看脱敏名
  const hostList = await call(repo, eventHandlers, 'listSchoolEventSignups', { eventId }, { actor: 'dir_c01', ...PKB });
  assert.equal(hostList.ok, true, hostList.message);
  assert.equal(hostList.signups.find(r => r.userId === 'c01_p1').realName, '张三丰');
  const peerList = await call(repo, eventHandlers, 'listSchoolEventSignups', { eventId }, { actor: 'c01_p2', ...PKB });
  assert.notEqual(peerList.signups.find(r => r.userId === 'c01_p1').realName, '张三丰');

  // 预置已物化赛季文档，校验 finishSchoolEvent 不推进 seasons.version
  await pkbScope.seasons.set('muc:pkb', {
    _id: 'muc:pkb', schoolId: 'muc', association: 'pkb',
    version: 7, pointsSettledVersion: 7, pointsSchemaVersion: 2,
    resetTime: '2026-09-01T00:00:00.000Z',
  });
  await call(repo, eventHandlers, 'drawSchoolEvent', { eventId }, { actor: 'dir_c01', ...PKB });
  await call(repo, eventHandlers, 'startSchoolEvent', { eventId }, { actor: 'dir_c01', ...PKB });
  const finished = await call(repo, eventHandlers, 'finishSchoolEvent', {
    eventId, allowUnfinished: true,
    results: [{ userId: 'c01_p1', placement: 1 }, { userId: 'c01_p2', placement: 2 }],
  }, { actor: 'dir_c01', ...PKB });
  assert.equal(finished.ok, true, finished.message);
  const seasonAfter = await pkbScope.seasons.getById('muc:pkb');
  assert.equal(seasonAfter.version, 7, '院级不计分赛事结束不应推进 seasons.version');
  assert.equal(seasonAfter.pointsSettledVersion, 7);
});
