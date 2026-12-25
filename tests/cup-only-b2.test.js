/**
 * B2：无协会石榴籽杯闭环（GenericTeamAdapter + 全院选人池 + 共用学院部长名单）
 * ============================================================
 * 验证：
 *   1. 运动会学院部长共用名单（scopes）：
 *      - 存量无 scopes 记录默认仅 ['meet']，不能报 cup_only；
 *      - 显式授权 ['meet', 'cup'] 后，可报 cup_only，但仍不可越权常设协会（如 bk / pkb）；
 *      - 仅授权 ['cup'] 时，不能操作运动会；
 *      - 撤权或缩小 scopes 后事务内立即生效；
 *   2. candidateSource = 'school' 全院选人池：
 *      - 没有任何协会 membership 的本院在册同学可直接入池与报名，外院/停用账号被拒，支持关键词搜人；
 *   3. GenericTeamAdapter：
 *      - 比分制（含允许平局的循环赛）与局分制（sets + setScores）全链路（建赛→报名→锁名单→抽签→录分→发布→结算）；
 *      - teamConfig.entryMin/entryMax 真实约束报名人数；cup_only 禁止自由建队与申请入队。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { handleSchoolRequest } = require('../cloudfunctions/data/src/core/school-request.js');
const {
  schoolMemberKey, schoolRoleKey, collegeTeamKey,
} = require('../src/shared/utils/school.js');
const { meetCollegeLeadKey } = require('../src/shared/utils/meet-scope.js');
const { ASSOCIATION_KIND, ASSOCIATION_ENGINE } = require('../src/shared/associations/custom.js');

const NOW = new Date('2026-10-26T10:00:00Z');

function setupRepo() {
  const seed = createSchoolDemoSeed();
  const add = (id, collegeId, name, extra = {}) => {
    seed.users.push({
      _id: id, openId: `oid_${id}`, nickName: name, realName: name,
      platformStatus: extra.platformStatus || 'active',
      platformRole: 'member', primarySchoolId: 'muc', simulated: true,
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, 'muc'), userId: id, schoolId: 'muc', collegeId,
      studentId: extra.studentId || `2026_${id}`, status: 'active', simulated: true,
    });
  };

  add('muc_admin', 'c01', '校管理员');
  seed.schoolRoles.push({
    _id: schoolRoleKey('muc_admin', 'muc'), userId: 'muc_admin', schoolId: 'muc', role: 'admin', status: 'active',
  });

  // c01 与 c02 的总领队及普通在册同学（均未加入任何协会 memberships）
  add('lead_c01', 'c01', '一院总领队');
  add('lead_c02', 'c02', '二院总领队');
  for (let i = 1; i <= 4; i += 1) add(`c01_u${i}`, 'c01', `一院队员${i}`, { studentId: `2026010${i}` });
  for (let i = 1; i <= 4; i += 1) add(`c02_u${i}`, 'c02', `二院队员${i}`, { studentId: `2026020${i}` });
  add('c01_disabled', 'c01', '停用同学', { platformStatus: 'disabled' });

  // 存量无 scopes 的运动会学院部长（模拟历史数据，只应管运动会）
  seed.sportsMeetCollegeLeads = [{
    _id: meetCollegeLeadKey('muc', 'c01', 'lead_c01'),
    schoolId: 'muc', collegeId: 'c01', userId: 'lead_c01',
    status: 'active', grantedBy: 'muc_admin', grantedAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
  }];

  return createSchoolMemoryRepo(seed);
}

let seqMs = 0;
async function req(repo, { openId = 'oid_muc_admin', association = 'pkb', action, payload = {}, meetId = '' }) {
  seqMs += 1000;
  const res = await handleSchoolRequest(
    { protocolVersion: 2, schoolId: 'muc', association, meetId, action, payload },
    { repo, openId, now: new Date(NOW.getTime() + seqMs) },
  );
  assert.equal(res.ok, true, res.message);
  return res.data;
}

test('共用学院部长名单 scopes 精准隔离 + 全院选人池 + GenericTeamAdapter 局分制闭环', async () => {
  const repo = setupRepo();

  // 1. 校管新建 cup_only 拔河（局分制、每队 3-5 人）
  const created = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'cup_tug_1', slug: 'tug', kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM, name: '拔河石榴籽杯', sportName: '拔河',
      teamConfig: { scoringMode: 'sets', bestOfSets: 3, entryMin: 3, entryMax: 5, teamMin: 1, teamMax: 30 },
    },
  });
  assert.equal(created.ok, true);
  const assoc = created.association.id;

  // cup_only 禁止自由建队
  const freeTeamDenied = await req(repo, {
    openId: 'oid_c01_u1', association: assoc, action: 'createTeamApplication',
    payload: { name: '自由拔河队', requestId: 'ft_1' },
  });
  assert.equal(freeTeamDenied.ok, false);
  assert.match(freeTeamDenied.message, /仅支持学院代表队/);

  // 2. 建赛（局分制 sets）
  const ev = await req(repo, {
    association: assoc, action: 'createTeamEvent',
    payload: { name: '2026 拔河杯', format: 'single_elim', presetKey: 'sets', requestId: 'ev_tug_1' },
  });
  assert.equal(ev.ok, true, ev.message);
  const eventId = ev.eventId;

  const c01TeamId = collegeTeamKey('c01', { schoolId: 'muc', association: assoc });
  const c02TeamId = collegeTeamKey('c02', { schoolId: 'muc', association: assoc });

  // 3. 存量无 scopes 的 lead_c01 不能替 c01 报 cup_only
  const legacyDenied = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'submitTeamEntry',
    payload: {
      eventId, teamId: c01TeamId,
      roster: [{ userId: 'c01_u1' }, { userId: 'c01_u2' }, { userId: 'c01_u3' }],
    },
  });
  assert.equal(legacyDenied.ok, false);

  // 4. 显式授权 c01 为 ['meet', 'cup']，授权 c02 为 ['cup']（仅石榴籽杯）
  const grantC01 = await req(repo, {
    action: 'grantMeetCollegeLead',
    payload: { collegeId: 'c01', userId: 'lead_c01', scopes: ['meet', 'cup'] },
  });
  assert.equal(grantC01.ok, true);
  assert.deepEqual(grantC01.lead.scopes, ['meet', 'cup']);

  const grantC02 = await req(repo, {
    action: 'grantMeetCollegeLead',
    payload: { collegeId: 'c02', userId: 'lead_c02', scopes: ['cup'] },
  });
  assert.equal(grantC02.ok, true);
  assert.deepEqual(grantC02.lead.scopes, ['cup']);

  // 仅 ['cup'] 的 lead_c02 不能操作运动会（无 meet 权限）；['meet', 'cup'] 的 lead_c01 可以
  const meetCreate = await req(repo, {
    action: 'createSportsMeet',
    payload: { name: '2026校运会', year: 2026, startDate: '2026-10-28', endDate: '2026-10-30', requestId: 'm_1' },
  });
  assert.equal(meetCreate.ok, true, meetCreate.message);
  const meetId = meetCreate.meet.meetId;
  const c02MeetCheck = await req(repo, {
    openId: 'oid_lead_c02', action: 'getMyMeetCollegeLead', meetId, payload: {},
  });
  assert.equal(c02MeetCheck.collegeId, '', '仅 cup scope 不得借权进入运动会');
  const c01MeetCheck = await req(repo, {
    openId: 'oid_lead_c01', action: 'getMyMeetCollegeLead', meetId, payload: {},
  });
  assert.equal(c01MeetCheck.collegeId, 'c01', '同时授予 meet 与 cup 应保留运动会学院部长身份');

  // 具备 ['meet', 'cup'] 的 lead_c01 可以管理常设协会（如 bk）本院院队并提交石榴籽杯报名，但仍不可越权 c02
  const bkEvent = await req(repo, {
    association: 'bk', action: 'createTeamEvent',
    payload: { name: '篮球学院杯', format: 'single_elim', cupMode: 'college', requestId: 'bk_1' },
  });
  const bkTeamId = collegeTeamKey('c01', { schoolId: 'muc', association: 'bk' });
  const bkOtherTeamId = collegeTeamKey('c02', { schoolId: 'muc', association: 'bk' });
  const bkAllowed = await req(repo, {
    openId: 'oid_lead_c01', association: 'bk', action: 'getTeamEvent', payload: { eventId: bkEvent.eventId },
  });
  assert.equal(bkAllowed.entryPanel.mode, 'college_staff', '具备 cup scope 的学院部长应可管理常设协会本院报名');
  const bkCrossDenied = await req(repo, {
    openId: 'oid_lead_c01', association: 'bk', action: 'submitTeamEntry',
    payload: { eventId: bkEvent.eventId, teamId: bkOtherTeamId, roster: [] },
  });
  assert.equal(bkCrossDenied.ok, false, '学院部长不得越权替外院报名常设协会杯赛');
  // 仅授权 ['meet'] 的账号不得进入常设协会或 cup_only 石榴籽杯
  await req(repo, {
    action: 'grantMeetCollegeLead',
    payload: { collegeId: 'c01', userId: 'c01_u4', leadRole: 'assistant', scopes: ['meet'] },
  });
  const meetOnlyBk = await req(repo, {
    openId: 'oid_c01_u4', association: 'bk', action: 'getTeamEvent', payload: { eventId: bkEvent.eventId },
  });
  assert.equal(meetOnlyBk.entryPanel.mode, 'member', '仅 meet scope 不得借权管理常设协会院队');
  const meetOnlySubmit = await req(repo, {
    openId: 'oid_c01_u4', association: 'bk', action: 'submitTeamEntry',
    payload: { eventId: bkEvent.eventId, teamId: bkTeamId, roster: [] },
  });
  assert.equal(meetOnlySubmit.ok, false);

  // 5. lead_c01 打开全院选人面板（无需入会），支持关键词搜学号/姓名，排除停用账号
  const rosterPanel = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'getTeamEntryRoster',
    payload: { eventId, teamId: c01TeamId, keyword: '20260102' },
  });
  assert.equal(rosterPanel.ok, true, rosterPanel.message);
  assert.equal(rosterPanel.canEdit, true);
  assert.deepEqual(rosterPanel.members.map(m => m.userId), ['c01_u2']);

  const fullPanel = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'getTeamEntryRoster',
    payload: { eventId, teamId: c01TeamId },
  });
  assert.equal(fullPanel.members.some(m => m.userId === 'c01_disabled'), false, '停用账号不得出现在候选池');
  assert.ok(fullPanel.members.some(m => m.userId === 'c01_u1'));

  // teamConfig.entryMin = 3 拦截 2 人报名
  const tooFew = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'submitTeamEntry',
    payload: { eventId, teamId: c01TeamId, roster: [{ userId: 'c01_u1' }, { userId: 'c01_u2' }] },
  });
  assert.equal(tooFew.ok, false);
  assert.match(tooFew.message, /至少需要 3 人/);

  // 外院队员被拒
  const crossCollege = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'submitTeamEntry',
    payload: {
      eventId, teamId: c01TeamId,
      roster: [{ userId: 'c01_u1' }, { userId: 'c01_u2' }, { userId: 'c02_u1' }],
    },
  });
  assert.equal(crossCollege.ok, false);

  // c01 与 c02 各自正常提交报名
  const sub1 = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'submitTeamEntry',
    payload: {
      eventId, teamId: c01TeamId,
      roster: [{ userId: 'c01_u1' }, { userId: 'c01_u2' }, { userId: 'c01_u3' }],
    },
  });
  assert.equal(sub1.ok, true, sub1.message);

  const sub2 = await req(repo, {
    openId: 'oid_lead_c02', association: assoc, action: 'submitTeamEntry',
    payload: {
      eventId, teamId: c02TeamId,
      roster: [{ userId: 'c02_u1' }, { userId: 'c02_u2' }, { userId: 'c02_u3' }],
    },
  });
  assert.equal(sub2.ok, true, sub2.message);

  // 缩窄 c01 scopes 为 ['meet'] 后立即无法再改报
  await req(repo, {
    action: 'grantMeetCollegeLead',
    payload: { collegeId: 'c01', userId: 'lead_c01', scopes: ['meet'] },
  });
  const revokedCup = await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'submitTeamEntry',
    payload: {
      eventId, teamId: c01TeamId,
      roster: [{ userId: 'c01_u1' }, { userId: 'c01_u2' }, { userId: 'c01_u4' }],
    },
  });
  assert.equal(revokedCup.ok, false);

  // 6. 审核 → 锁名单 → 抽签 → 录局分 → 发布 → 结算名次
  await req(repo, { association: assoc, action: 'reviewTeamEntry', payload: { eventId, teamId: c01TeamId, approve: true } });
  await req(repo, { association: assoc, action: 'reviewTeamEntry', payload: { eventId, teamId: c02TeamId, approve: true } });
  await req(repo, { association: assoc, action: 'lockTeamEntries', payload: { eventId } });
  await req(repo, { association: assoc, action: 'drawTeamEvent', payload: { eventId } });

  const matchList = await req(repo, { association: assoc, action: 'listTeamMatches', payload: { eventId } });
  assert.equal(matchList.matches.length, 1);
  const match = matchList.matches[0];

  const recorded = await req(repo, {
    association: assoc, action: 'recordTeamMatch',
    payload: { matchId: match.matchId, scoreA: 2, scoreB: 1, setScores: [[15, 12], [11, 15], [15, 9]] },
  });
  assert.equal(recorded.ok, true, recorded.message);

  // 管理员发布比分并结算赛事
  const pub = await req(repo, {
    association: assoc, action: 'publishTeamMatch',
    payload: { matchId: match.matchId, approve: true },
  });
  assert.equal(pub.ok, true, pub.message);

  const detail = await req(repo, { association: assoc, action: 'getTeamEvent', payload: { eventId } });
  assert.deepEqual(detail.matches[0].setScores, [[15, 12], [11, 15], [15, 9]]);

  const settled = await req(repo, { association: assoc, action: 'settleTeamEvent', payload: { eventId } });
  assert.equal(settled.ok, true, settled.message);
  assert.equal(settled.placements.length, 2);
});

test('GenericTeamAdapter 比分制允许循环赛平局并正常算积分榜', async () => {
  const repo = setupRepo();
  const created = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'cup_frisbee_draw', slug: 'ultimate', kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM, name: '飞盘杯', sportName: '飞盘',
      teamConfig: { scoringMode: 'score', allowDraw: true, entryMin: 3, entryMax: 10 },
    },
  });
  const assoc = created.association.id;
  await req(repo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c01', userId: 'lead_c01', scopes: ['cup'] } });
  await req(repo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c02', userId: 'lead_c02', scopes: ['cup'] } });

  const ev = await req(repo, {
    association: assoc, action: 'createTeamEvent',
    payload: { name: '飞盘循环赛', format: 'round_robin', presetKey: 'score', requestId: 'rr_1' },
  });
  const c01TeamId = collegeTeamKey('c01', { schoolId: 'muc', association: assoc });
  const c02TeamId = collegeTeamKey('c02', { schoolId: 'muc', association: assoc });
  await req(repo, {
    openId: 'oid_lead_c01', association: assoc, action: 'submitTeamEntry',
    payload: { eventId: ev.eventId, teamId: c01TeamId, roster: [{ userId: 'c01_u1' }, { userId: 'c01_u2' }, { userId: 'c01_u3' }] },
  });
  await req(repo, {
    openId: 'oid_lead_c02', association: assoc, action: 'submitTeamEntry',
    payload: { eventId: ev.eventId, teamId: c02TeamId, roster: [{ userId: 'c02_u1' }, { userId: 'c02_u2' }, { userId: 'c02_u3' }] },
  });
  await req(repo, { association: assoc, action: 'reviewTeamEntry', payload: { eventId: ev.eventId, teamId: c01TeamId, approve: true } });
  await req(repo, { association: assoc, action: 'reviewTeamEntry', payload: { eventId: ev.eventId, teamId: c02TeamId, approve: true } });
  await req(repo, { association: assoc, action: 'lockTeamEntries', payload: { eventId: ev.eventId } });
  await req(repo, { association: assoc, action: 'drawTeamEvent', payload: { eventId: ev.eventId } });

  const matches = (await req(repo, { association: assoc, action: 'listTeamMatches', payload: { eventId: ev.eventId } })).matches;
  const rec = await req(repo, {
    association: assoc, action: 'recordTeamMatch',
    payload: { matchId: matches[0].matchId, scoreA: 7, scoreB: 7 },
  });
  assert.equal(rec.ok, true, rec.message);
  assert.equal(rec.winner, null);
  await req(repo, { association: assoc, action: 'publishTeamMatch', payload: { matchId: matches[0].matchId, approve: true } });
  const settled = await req(repo, { association: assoc, action: 'settleTeamEvent', payload: { eventId: ev.eventId } });
  assert.equal(settled.ok, true, settled.message);
});
