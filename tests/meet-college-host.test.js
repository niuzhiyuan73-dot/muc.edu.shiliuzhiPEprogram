const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { buildMeetContext } = require('../src/server/services/meet-context.js');
const meetService = require('../src/server/services/meet-service.js');
const regService = require('../src/server/services/meet-registration-service.js');
const advanceService = require('../src/server/services/meet-advance-service.js');
const scheduleService = require('../src/server/services/meet-schedule-service.js');
const scoreService = require('../src/server/services/meet-score-service.js');
const standingService = require('../src/server/services/meet-standing-service.js');
const leadService = require('../src/server/services/meet-college-lead-service.js');
const { schoolMemberKey } = require('../src/shared/utils/school.js');
const {
  meetCollegeLeadKey, COLLEGE_LEAD_ROLE, COLLEGE_LEAD_SCOPE,
  MEET_LEVEL, MEET_REGISTRATION_MODE, MEET_UNIT_MODE, MEET_VISIBILITY,
  MEET_ENTRY_STATUS, meetParticipantCounterKey,
} = require('../src/shared/utils/meet-scope.js');

const HANDLERS = {
  ...meetService,
  ...regService,
  ...advanceService,
  ...scheduleService,
  ...scoreService,
  ...standingService,
  ...leadService,
};

const NOW = new Date('2026-10-10T08:00:00.000Z');
const OPEN_AT = '2026-10-01T00:00';
const CLOSE_AT = '2026-10-30T23:59';

function fixture() {
  const seed = createSchoolDemoSeed();
  const addUser = (id, collegeId, gender = 'M') => {
    seed.users.push({
      _id: id, openId: `oid_${id}`, nickName: id, realName: id, gender,
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc',
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, 'muc'), userId: id, schoolId: 'muc',
      collegeId, studentId: `S_${id}`, status: 'active',
    });
  };
  addUser('dir_c01', 'c01', 'M');
  addUser('asst_c01', 'c01', 'F');
  addUser('nohost_c01', 'c01', 'M');
  addUser('dir_c02', 'c02', 'M');
  addUser('stu_c01_m1', 'c01', 'M');
  addUser('stu_c01_m2', 'c01', 'M');
  addUser('stu_c01_f1', 'c01', 'F');
  addUser('stu_c02_m1', 'c02', 'M');
  addUser('judge_1', 'c01', 'M');

  seed.sportsMeetCollegeLeads = seed.sportsMeetCollegeLeads || [];
  // c01 部长：具备 college_host
  seed.sportsMeetCollegeLeads.push({
    _id: meetCollegeLeadKey('muc', 'c01', 'dir_c01'),
    schoolId: 'muc', collegeId: 'c01', userId: 'dir_c01',
    leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
    scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.CUP, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
    status: 'active',
  });
  // c01 协管（由 dir_c01 任命）：具备 college_host
  seed.sportsMeetCollegeLeads.push({
    _id: meetCollegeLeadKey('muc', 'c01', 'asst_c01'),
    schoolId: 'muc', collegeId: 'c01', userId: 'asst_c01',
    leadRole: COLLEGE_LEAD_ROLE.ASSISTANT,
    appointedBy: 'dir_c01',
    scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
    status: 'active',
  });
  // c01 部长：无 college_host
  seed.sportsMeetCollegeLeads.push({
    _id: meetCollegeLeadKey('muc', 'c01', 'nohost_c01'),
    schoolId: 'muc', collegeId: 'c01', userId: 'nohost_c01',
    leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
    scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.CUP],
    status: 'active',
  });
  // c02 部长：具备 college_host（不能管 c01）
  seed.sportsMeetCollegeLeads.push({
    _id: meetCollegeLeadKey('muc', 'c02', 'dir_c02'),
    schoolId: 'muc', collegeId: 'c02', userId: 'dir_c02',
    leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
    scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
    status: 'active',
  });

  return createSchoolMemoryRepo(seed);
}

async function call(repo, action, payload = {}, { actor = 'dir_c01', meetId = '', now = NOW } = {}) {
  const ctx = await buildMeetContext({
    repo, actorId: actor, scope: { schoolId: 'muc', ...(meetId ? { meetId } : {}) }, now,
  });
  const res = await HANDLERS[action](payload, ctx);
  return res && res.data !== undefined ? res.data : res;
}

const baseMeet = (extra = {}) => ({
  name: '计科院秋季运动会',
  year: 2026,
  startDate: '2026-11-10',
  endDate: '2026-11-11',
  location: '学院田径场',
  level: MEET_LEVEL.COLLEGE,
  registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
  unitMode: MEET_UNIT_MODE.CUSTOM,
  visibility: MEET_VISIBILITY.SCHOOL,
  ...extra,
});

test('院级运动会权限：college_host 部长/协管可办本院赛，无权限/跨院/校级被拒，任命人撤权立即失效', async () => {
  const repo = fixture();

  // 无 college_host 的部长不能发起院级运动会
  const deniedNoScope = await call(repo, 'createSportsMeet', baseMeet(), { actor: 'nohost_c01' });
  assert.equal(deniedNoScope.ok, false);
  assert.match(deniedNoScope.message, /院级办赛权限/);

  // 具备 college_host 的 c01 部长不能发起校级运动会，也不能发起 c02 院级运动会
  const deniedSchool = await call(repo, 'createSportsMeet', { ...baseMeet(), level: MEET_LEVEL.SCHOOL }, { actor: 'dir_c01' });
  assert.equal(deniedSchool.ok, false);
  const deniedCrossCollege = await call(repo, 'createSportsMeet', baseMeet({ hostCollegeId: 'c02' }), { actor: 'dir_c01' });
  assert.equal(deniedCrossCollege.ok, false);

  // c01 部长成功发起
  const created = await call(repo, 'createSportsMeet', baseMeet({ units: [{ name: '24级1班' }, { name: '24级2班' }] }), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  assert.equal(created.meet.level, 'college');
  assert.equal(created.meet.hostCollegeId, 'c01');
  assert.equal(created.meet.unitCount, 2);
  const meetId = created.meet.meetId;

  // c01 协管（带 college_host）可配置项目
  const configured = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'asst_c01', meetId });
  assert.equal(configured.ok, true, configured.message);

  // c02 部长不能管理 c01 的院级运动会
  const deniedOtherHost = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-200m', group: 'male', perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'dir_c02', meetId });
  assert.equal(deniedOtherHost.ok, false);

  // 读时双保险：撤销任命人 dir_c01 后，协管 asst_c01 立即失去管理权
  const dirKey = meetCollegeLeadKey('muc', 'c01', 'dir_c01');
  const dirDoc = await repo.sportsMeetCollegeLeads.getById(dirKey);
  await repo.sportsMeetCollegeLeads.set(dirKey, { ...dirDoc, status: 'revoked' });
  const ghostAttempt = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-400m', group: 'male', perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'asst_c01', meetId });
  assert.equal(ghostAttempt.ok, false);
});

test('自定义班级/分队：草稿期未添单位不能发布；报名期禁删可增改', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet(), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;

  await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'dir_c01', meetId });

  // 0 个自定义单位时拒绝发布
  const failPub = await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });
  assert.equal(failPub.ok, false);
  assert.match(failPub.message, /参赛班级|分队/);

  // 保存 2 个单位后可发布
  const saved = await call(repo, 'saveMeetUnits', { units: [{ name: '一班' }, { name: '二班' }] }, { actor: 'dir_c01', meetId });
  assert.equal(saved.ok, true, saved.message);
  assert.equal(saved.unitCount, 2);

  const pub = await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });
  assert.equal(pub.ok, true, pub.message);

  // 报名期禁止删除已有单位，允许新增与改名
  const [u1, u2] = saved.units;
  const delInReg = await call(repo, 'saveMeetUnits', { units: [{ unitId: u1.unitId, name: '一班' }] }, { actor: 'dir_c01', meetId });
  assert.equal(delInReg.ok, false);
  assert.match(delInReg.message, /不能删除/);

  const renameAndAdd = await call(repo, 'saveMeetUnits', {
    units: [{ unitId: u1.unitId, name: '一班（改）' }, { unitId: u2.unitId, name: '二班' }, { name: '三班' }],
  }, { actor: 'dir_c01', meetId });
  assert.equal(renameAndAdd.ok, true, renameAndAdd.message);
  assert.equal(renameAndAdd.unitCount, 3);
});

test('院级直报全链路：一步报名、院际隔离、性别校验、撤回释放名额、发分产出班级总榜与个人荣誉', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    units: [{ name: '计科1班' }, { name: '计科2班' }],
  }), { actor: 'dir_c01' });
  const meetId = created.meet.meetId;
  const evRes = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 1, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  const eventKey = evRes.event.eventKey;
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  const unitsRes = await call(repo, 'listMeetUnits', {}, { actor: 'stu_c01_m1', meetId });
  assert.equal(unitsRes.ok, true);
  const [unit1, unit2] = unitsRes.units;

  // 直报模式下拒绝走旧意向入口
  const interestDenied = await call(repo, 'submitMeetInterest', { eventKey }, { actor: 'stu_c01_m1', meetId });
  assert.equal(interestDenied.ok, false);
  assert.match(interestDenied.message, /自助报名/);

  // 外院学生不能报名
  const otherCollege = await call(repo, 'submitMeetSelfEntry', { eventKey, unitId: unit1.unitId }, { actor: 'stu_c02_m1', meetId });
  assert.equal(otherCollege.ok, false);
  assert.match(otherCollege.message, /主办学院/);

  // 性别不符不能报名女子/男子项目
  const wrongGender = await call(repo, 'submitMeetSelfEntry', { eventKey, unitId: unit1.unitId }, { actor: 'stu_c01_f1', meetId });
  assert.equal(wrongGender.ok, false);
  assert.match(wrongGender.message, /性别/);

  // 本院学生直报一步生效（APPROVED）
  const e1 = await call(repo, 'submitMeetSelfEntry', { eventKey, unitId: unit1.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(e1.ok, true, e1.message);
  assert.equal(e1.directApproved, true);
  assert.equal(e1.entry.status, MEET_ENTRY_STATUS.APPROVED);

  // 同单位限额 1 人：第二人报同班被拒，报另一班成功
  const quotaFull = await call(repo, 'submitMeetSelfEntry', { eventKey, unitId: unit1.unitId }, { actor: 'stu_c01_m2', meetId });
  assert.equal(quotaFull.ok, false);
  assert.match(quotaFull.message, /名额已满/);

  // 撤回释放名额后，stu_c01_m2 可以报 unit1
  const wd = await call(repo, 'withdrawMeetSelfEntry', { entryKey: e1.entry._id }, { actor: 'stu_c01_m1', meetId });
  assert.equal(wd.ok, true, wd.message);
  const e2 = await call(repo, 'submitMeetSelfEntry', { eventKey, unitId: unit1.unitId }, { actor: 'stu_c01_m2', meetId });
  assert.equal(e2.ok, true, e2.message);
  // stu_c01_m1 改报 unit2
  const e3 = await call(repo, 'submitMeetSelfEntry', { eventKey, unitId: unit2.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(e3.ok, true, e3.message);

  // 报名截止后发布赛程 → 指派裁判 → 开赛 → 录分 → 发布 → 班级总榜与个人荣誉
  const AFTER_REG = new Date('2026-11-01T00:00:00.000Z');
  const savedSession = await call(repo, 'saveMeetSession', {
    eventKey, round: 'final', index: 1, startAt: '2026-11-10T09:00', venue: '学院田径场',
  }, { actor: 'dir_c01', meetId, now: AFTER_REG });
  assert.equal(savedSession.ok, true, savedSession.message);
  const sessionKey = savedSession.session._id || savedSession.session.sessionKey;
  const pubSched = await call(repo, 'publishMeetSchedule', {}, { actor: 'dir_c01', meetId, now: AFTER_REG });
  assert.equal(pubSched.ok, true, pubSched.message);
  const assign = await call(repo, 'assignMeetJudge', { sessionKey, judgeId: 'judge_1' }, { actor: 'dir_c01', meetId, now: AFTER_REG });
  assert.equal(assign.ok, true, assign.message);
  const startEv = await call(repo, 'startMeetEvent', { sessionKey }, { actor: 'dir_c01', meetId, now: AFTER_REG });
  assert.equal(startEv.ok, true, startEv.message);

  for (const [ek, rawText] of [[e2.entry._id, '12.10'], [e3.entry._id, '12.50']]) {
    const draft = await call(repo, 'saveMeetJudgeScore', { sessionKey, entryKey: ek, rawText }, { actor: 'judge_1', meetId, now: AFTER_REG });
    assert.equal(draft.ok, true, draft.message);
    const sub = await call(repo, 'submitMeetJudgeScore', { sessionKey, entryKey: ek }, { actor: 'judge_1', meetId, now: AFTER_REG });
    assert.equal(sub.ok, true, sub.message);
  }

  const pubRes = await call(repo, 'publishMeetResults', { eventKey, sessionKey }, { actor: 'dir_c01', meetId, now: AFTER_REG });
  assert.equal(pubRes.ok, true, pubRes.message);

  const board = await call(repo, 'getMeetStandings', {}, { actor: 'stu_c01_m2', meetId });
  assert.equal(board.ok, true, board.message);
  assert.equal(board.level, 'college');
  assert.equal(board.unitLabel, '班级 / 分队');
  assert.equal(board.items.length, 2);
  assert.equal(board.items[0].collegeName, '计科1班');
  assert.equal(board.items[0].rank, 1);

  const honors = await call(repo, 'getMyMeetHonors', {}, { actor: 'stu_c01_m2', meetId });
  assert.equal(honors.ok, true, honors.message);
  assert.equal(honors.summary.gold, 1);
});

test('self_review 审核模式与 college_only 可见范围隔离', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_REVIEW,
    unitMode: MEET_UNIT_MODE.NONE,
    visibility: MEET_VISIBILITY.COLLEGE_ONLY,
  }), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;
  const evRes = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  // college_only：外院学生在列表 / 详情 / 总榜均不可见；本院学生与校管可见
  const otherList = await call(repo, 'listSportsMeets', {}, { actor: 'stu_c02_m1' });
  assert.equal(otherList.items.some((m) => m.meetId === meetId), false);
  const otherDetail = await call(repo, 'getSportsMeet', { meetId }, { actor: 'stu_c02_m1' });
  assert.equal(otherDetail.ok, false);
  const otherStanding = await call(repo, 'getMeetStandings', {}, { actor: 'stu_c02_m1', meetId });
  assert.equal(otherStanding.ok, false);

  const ownList = await call(repo, 'listSportsMeets', {}, { actor: 'stu_c01_m1' });
  assert.equal(ownList.items.some((m) => m.meetId === meetId), true);
  const adminList = await call(repo, 'listSportsMeets', {}, { actor: 'demo_muc_admin' });
  assert.equal(adminList.items.some((m) => m.meetId === meetId), true);

  // self_review：报名进入 PENDING_REVIEW，主办方审核通过后变成 APPROVED
  const entryRes = await call(repo, 'submitMeetSelfEntry', {
    eventKey: evRes.event.eventKey,
  }, { actor: 'stu_c01_m1', meetId });
  assert.equal(entryRes.ok, true, entryRes.message);
  assert.equal(entryRes.directApproved, false);
  assert.equal(entryRes.entry.status, MEET_ENTRY_STATUS.PENDING_REVIEW);

  const reviewed = await call(repo, 'reviewMeetEntry', {
    entryKey: entryRes.entry._id, decision: 'approve',
  }, { actor: 'dir_c01', meetId });
  assert.equal(reviewed.ok, true, reviewed.message);
  assert.equal(reviewed.status, MEET_ENTRY_STATUS.APPROVED);
});

test('P0-1 回归：院级协管传本院 meetId 不能提权为全校学院授权管理员，也不能拉取他院裁判候选', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
    unitMode: MEET_UNIT_MODE.NONE,
    visibility: MEET_VISIBILITY.COLLEGE_ONLY,
  }), { actor: 'asst_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;

  // 四处校级授权接口即便携带本院院级运动会 meetId 也必须拒绝协管
  const grantSelf = await call(repo, 'grantMeetCollegeLead', {
    collegeId: 'c01', userId: 'asst_c01', leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
    scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.CUP, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
  }, { actor: 'asst_c01', meetId });
  assert.equal(grantSelf.ok, false);

  const grantOther = await call(repo, 'grantMeetCollegeLead', {
    collegeId: 'c02', userId: 'stu_c02_m1', leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
    scopes: [COLLEGE_LEAD_SCOPE.MEET],
  }, { actor: 'asst_c01', meetId });
  assert.equal(grantOther.ok, false);

  const revokeOther = await call(repo, 'revokeMeetCollegeLead', {
    collegeId: 'c02', userId: 'dir_c02',
  }, { actor: 'asst_c01', meetId });
  assert.equal(revokeOther.ok, false);

  const cancelOther = await call(repo, 'cancelMeetCollegeDirectorTransfer', {
    collegeId: 'c02', toUserId: 'stu_c02_m1',
  }, { actor: 'asst_c01', meetId });
  assert.equal(cancelOther.ok, false);

  const listAll = await call(repo, 'listMeetCollegeLeads', {}, { actor: 'asst_c01', meetId });
  assert.equal(listAll.ok, false);

  // 裁判候选仅返回本院成员，不泄露外院实名
  const candidates = await call(repo, 'listMeetJudgeCandidates', {}, { actor: 'asst_c01', meetId });
  assert.equal(candidates.ok, true, candidates.message);
  assert.ok(candidates.items.length > 0);
  assert.equal(candidates.items.some(item => item.collegeId !== 'c01'), false);

  // 删除运动会后，协管不能再借已删 meetId 获取管理权或裁判候选
  const del = await call(repo, 'deleteSportsMeet', { confirmText: created.meet.name }, { actor: 'asst_c01', meetId });
  assert.equal(del.ok, true, del.message);
  const deletedCandidates = await call(repo, 'listMeetJudgeCandidates', {}, { actor: 'asst_c01', meetId });
  assert.equal(deletedCandidates.ok, false);
});

test('P0-1 & P0-5 回归：college_only 院级运动会的关联读接口拒绝外院访问，且协管 canManageAssistants 为 false', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
    unitMode: MEET_UNIT_MODE.NONE,
    visibility: MEET_VISIBILITY.COLLEGE_ONLY,
  }), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;
  const evRes = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  const eventKey = evRes.event.eventKey;
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  const collegeEvents = await call(repo, 'listMeetCollegeEvents', { collegeId: 'c01' }, { actor: 'asst_c01', meetId });
  assert.equal(collegeEvents.ok, true, collegeEvents.message);
  assert.equal(collegeEvents.canManageAssistants, false);

  for (const [action, payload] of [
    ['getMeetSchedule', {}],
    ['listMeetEventSessions', { eventKey }],
    ['getPublishedResults', { eventKey }],
    ['listMeetPublishedResults', {}],
    ['getMeetBracket', { eventKey }],
    ['listMeetCollegeEvents', { collegeId: 'c02' }],
    ['getMeetApplicantPool', { eventKey, collegeId: 'c02' }],
    ['listMeetEntries', { collegeId: 'c01' }],
  ]) {
    const res = await call(repo, action, payload, { actor: 'stu_c02_m1', meetId });
    assert.equal(res.ok, false, `${action} 应拒绝外院访问 college_only 院级运动会`);
  }
});

test('P1-5 & P1-6 回归：saveMeetUnits 校验与预算、禁 college_lead+custom、多人自报禁强拉、无 college_host 禁撤自报', async () => {
  const repo = fixture();
  // college_lead + custom 组合被拒
  const badCombo = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.COLLEGE_LEAD,
    unitMode: MEET_UNIT_MODE.CUSTOM,
  }), { actor: 'dir_c01' });
  assert.equal(badCombo.ok, false);

  // saveMeetUnits 重复 unitId、超大数字后缀均被拒
  const created = await call(repo, 'createSportsMeet', baseMeet(), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;
  const dupId = await call(repo, 'saveMeetUnits', {
    units: [{ unitId: 'u1', name: '甲班' }, { unitId: 'u1', name: '乙班' }],
  }, { actor: 'dir_c01', meetId });
  assert.equal(dupId.ok, false);
  const hugeId = await call(repo, 'saveMeetUnits', {
    units: [{ unitId: 'u999999999999999999999', name: '甲班' }],
  }, { actor: 'dir_c01', meetId });
  assert.equal(hugeId.ok, false);

  // 40 个单位分批保存不超 100 操作预算
  const batch40 = Array.from({ length: 40 }, (_, i) => ({ name: `第${i + 1}班` }));
  const saved40 = await call(repo, 'saveMeetUnits', { units: batch40 }, { actor: 'dir_c01', meetId });
  assert.equal(saved40.ok, true, saved40.message);
  assert.equal(saved40.unitCount, 40);

  // 院级直报 + unitMode: none：普通学生强拉队友报多人项被拒；仅持 meet 的领队不能撤回学生自报
  const m2 = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
    unitMode: MEET_UNIT_MODE.NONE,
    visibility: MEET_VISIBILITY.SCHOOL,
  }), { actor: 'dir_c01', now: new Date(NOW.getTime() + 5000) });
  const meetId2 = m2.meet.meetId;
  const singleEv = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final',
  }, { actor: 'dir_c01', meetId: meetId2 });
  const relayEv = await call(repo, 'configureMeetEvent', {
    templateId: 'relay-4x100', group: 'male', perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'dir_c01', meetId: meetId2 });
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId: meetId2 });

  const forceTeam = await call(repo, 'submitMeetSelfEntry', {
    eventKey: relayEv.event.eventKey,
    teammateIds: ['stu_c01_m2', 'nohost_c01', 'judge_1'],
  }, { actor: 'stu_c01_m1', meetId: meetId2 });
  assert.equal(forceTeam.ok, false);

  const selfOk = await call(repo, 'submitMeetSelfEntry', {
    eventKey: singleEv.event.eventKey,
  }, { actor: 'stu_c01_m1', meetId: meetId2 });
  assert.equal(selfOk.ok, true, selfOk.message);
  // 临时给 nohost_c01 仅 meet 范围（无 college_host），应无法撤回学生自报
  await repo.sportsMeetCollegeLeads.set(meetCollegeLeadKey('muc', 'c01', 'nohost_c01'), {
    schoolId: 'muc', collegeId: 'c01', userId: 'nohost_c01',
    leadRole: COLLEGE_LEAD_ROLE.DIRECTOR, scopes: [COLLEGE_LEAD_SCOPE.MEET], status: 'active',
  });
  const unauthorizedWithdraw = await call(repo, 'withdrawMeetCollegeEntry', {
    entryKey: selfOk.entry._id,
  }, { actor: 'nohost_c01', meetId: meetId2 });
  assert.equal(unauthorizedWithdraw.ok, false);
});

test('P2-2, P2-3 & P2-4 回归：updateMeetDraft 切换 unitMode 清理旧单位；listMeetEntries 带单位名；禁跨分队参赛与冒号 unitId', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    units: [{ name: '计科1班' }, { name: '计科2班' }],
  }), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;
  const units = await call(repo, 'listMeetUnits', {}, { actor: 'dir_c01', meetId });
  const [u1, u2] = units.units;

  // custom -> none 停用旧自定义单位，unitCount=1
  const toNone = await call(repo, 'updateMeetDraft', { unitMode: MEET_UNIT_MODE.NONE }, { actor: 'dir_c01', meetId });
  assert.equal(toNone.ok, true, toNone.message);
  assert.equal(toNone.meet.unitCount, 1);
  const activeAfterNone = (await repo.forMeet({ schoolId: 'muc', meetId }).sportsMeetColleges.list())
    .filter(row => row.active !== false);
  assert.equal(activeAfterNone.length, 1);
  assert.equal(activeAfterNone[0].kind, 'host_college');

  // none -> custom 停用 host_college，当前活跃 custom_unit 为 0
  const toCustom = await call(repo, 'updateMeetDraft', { unitMode: MEET_UNIT_MODE.CUSTOM }, { actor: 'dir_c01', meetId });
  assert.equal(toCustom.ok, true, toCustom.message);
  assert.equal(toCustom.meet.unitCount, 0);

  // 保存自定义单位并发布报名，校验冒号 unitId 业务拒绝、跨分队报名被拒、listMeetEntries 返回 collegeName
  const resaved = await call(repo, 'saveMeetUnits', { units: [{ unitId: u1.unitId, name: '计科1班' }, { unitId: u2.unitId, name: '计科2班' }] }, { actor: 'dir_c01', meetId });
  assert.equal(resaved.ok, true, resaved.message);
  assert.equal(resaved.unitCount, 2);
  const ev1 = await call(repo, 'configureMeetEvent', { templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final' }, { actor: 'dir_c01', meetId });
  const ev2 = await call(repo, 'configureMeetEvent', { templateId: 'sprint-200m', group: 'male', perCollegeLimit: 5, rounds: 'final' }, { actor: 'dir_c01', meetId });
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  const colonRes = await call(repo, 'submitMeetSelfEntry', { eventKey: ev1.event.eventKey, unitId: 'bad:id' }, { actor: 'stu_c01_m1', meetId });
  assert.equal(colonRes.ok, false);
  assert.match(colonRes.message, /无效/);

  const ok1 = await call(repo, 'submitMeetSelfEntry', { eventKey: ev1.event.eventKey, unitId: u1.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(ok1.ok, true, ok1.message);
  const crossUnit = await call(repo, 'submitMeetSelfEntry', { eventKey: ev2.event.eventKey, unitId: u2.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(crossUnit.ok, false);
  assert.match(crossUnit.message, /跨单位/);

  const entriesRes = await call(repo, 'listMeetEntries', {}, { actor: 'dir_c01', meetId });
  assert.equal(entriesRes.ok, true, entriesRes.message);
  assert.equal(entriesRes.items[0].collegeName, '计科1班');
});

test('P1-A 回归：自助报2项撤回1项后保留单位锁定，再跨分队报名被拒', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    units: [{ name: '计科1班' }, { name: '计科2班' }],
  }), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;
  const units = await call(repo, 'listMeetUnits', {}, { actor: 'dir_c01', meetId });
  const [u1, u2] = units.units;
  const ev1 = await call(repo, 'configureMeetEvent', { templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final' }, { actor: 'dir_c01', meetId });
  const ev2 = await call(repo, 'configureMeetEvent', { templateId: 'sprint-200m', group: 'male', perCollegeLimit: 5, rounds: 'final' }, { actor: 'dir_c01', meetId });
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  const first = await call(repo, 'submitMeetSelfEntry', { eventKey: ev1.event.eventKey, unitId: u1.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(first.ok, true, first.message);
  const second = await call(repo, 'submitMeetSelfEntry', { eventKey: ev2.event.eventKey, unitId: u1.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(second.ok, true, second.message);

  const withdrawn = await call(repo, 'withdrawMeetSelfEntry', { entryKey: second.entry._id }, { actor: 'stu_c01_m1', meetId });
  assert.equal(withdrawn.ok, true, withdrawn.message);
  const counter = await repo.forMeet({ schoolId: 'muc', meetId })
    .sportsMeetParticipantClaims.getById(meetParticipantCounterKey(meetId, 'stu_c01_m1'));
  assert.equal(counter.unitId, u1.unitId, '撤回一项后计数文档不得擦除 unitId');

  const crossUnit = await call(repo, 'submitMeetSelfEntry', { eventKey: ev2.event.eventKey, unitId: u2.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(crossUnit.ok, false);
  assert.match(crossUnit.message, /跨单位/);
});

test('复核修复 2：saveMeetUnits 分批写后 unitCount 与实际活跃单位一致', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    units: [{ name: '初始班' }],
  }), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;

  // 40 个单位超过单事务 100 次预算，拆两批提交；每批提交的 unitCount 都应与该批后活跃集合一致
  const units = await call(repo, 'listMeetUnits', {}, { actor: 'dir_c01', meetId });
  const initialId = units.units[0].unitId;
  const next = Array.from({ length: 40 }, (_, i) => ({ name: `新增班${i + 1}` }));
  const saved = await call(repo, 'saveMeetUnits', { units: next }, { actor: 'dir_c01', meetId });
  assert.equal(saved.ok, true, saved.message);
  assert.equal(saved.unitCount, 40);
  const active = (await repo.forMeet({ schoolId: 'muc', meetId }).sportsMeetColleges.list())
    .filter(row => row.active !== false);
  assert.equal(active.length, 40);
  assert.equal((await repo.sportsMeets.getById(meetId)).unitCount, 40);
  assert.equal(active.some(row => row.collegeId === initialId), false, '草稿期删除的旧单位应停用');

  // 报名期删减会增加 ops（改名 + 停用），unitCount 仍与活跃集合一致
  const cfg = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  assert.equal(cfg.ok, true, cfg.message);
  const published = await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });
  assert.equal(published.ok, true, published.message);
  const keep = saved.units.slice(0, 30).map(row => ({ unitId: row.unitId, name: row.name }));
  const trimmed = await call(repo, 'saveMeetUnits', { units: keep }, { actor: 'dir_c01', meetId });
  assert.equal(trimmed.ok, false, '报名期不允许删除已有单位');
  const renamed = await call(repo, 'saveMeetUnits', {
    units: saved.units.map((row, i) => ({ unitId: row.unitId, name: `${row.name}改` })),
  }, { actor: 'dir_c01', meetId });
  assert.equal(renamed.ok, true, renamed.message);
  assert.equal(renamed.unitCount, 40);
  assert.equal((await repo.sportsMeets.getById(meetId)).unitCount, 40);
});

test('复核修复 3：自助报名 + 自定义分队放开多人/接力项目配置，统一选拔仍互斥自定义分队', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
    unitMode: MEET_UNIT_MODE.CUSTOM,
    units: [{ name: '计科1班' }, { name: '计科2班' }],
  }), { actor: 'dir_c01' });
  assert.equal(created.ok, true, created.message);
  const meetId = created.meet.meetId;

  const singleOk = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  assert.equal(singleOk.ok, true, singleOk.message);
  const relayOk = await call(repo, 'configureMeetEvent', {
    templateId: 'relay-4x100', group: 'male', perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  assert.equal(relayOk.ok, true, relayOk.message);

  // 统一选拔仍不可配自定义分队
  const toCollegeLead = await call(repo, 'updateMeetDraft', { registrationMode: MEET_REGISTRATION_MODE.COLLEGE_LEAD }, { actor: 'dir_c01', meetId });
  assert.equal(toCollegeLead.ok, false);
  assert.match(toCollegeLead.message, /统一选拔模式不支持自定义班级\/分队/);

  // 切「无分队」后可切统一选拔
  const toNone = await call(repo, 'updateMeetDraft', { unitMode: MEET_UNIT_MODE.NONE }, { actor: 'dir_c01', meetId });
  assert.equal(toNone.ok, true, toNone.message);
  const leadOk = await call(repo, 'updateMeetDraft', { registrationMode: MEET_REGISTRATION_MODE.COLLEGE_LEAD }, { actor: 'dir_c01', meetId });
  assert.equal(leadOk.ok, true, leadOk.message);
});

test('自助拉队友 1：self_direct + none 固定人数凑齐自动转正，仅队长可整队撤回', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
    unitMode: MEET_UNIT_MODE.NONE,
  }), { actor: 'dir_c01' });
  const meetId = created.meet.meetId;
  const ev = await call(repo, 'configureMeetEvent', {
    templateId: 'fun-three-leg', group: 'male', perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  assert.equal(ev.ok, true, ev.message);
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  // 发起组队
  const t1 = await call(repo, 'createMeetSelfTeam', { eventKey: ev.event.eventKey }, { actor: 'stu_c01_m1', meetId });
  assert.equal(t1.ok, true, t1.message);
  assert.match(t1.inviteCode, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);

  // 外院不能查看/加入
  const extView = await call(repo, 'getMeetSelfTeam', { inviteCode: t1.inviteCode }, { actor: 'stu_c02_m1', meetId });
  assert.equal(extView.ok, false);
  const extJoin = await call(repo, 'joinMeetSelfTeam', { inviteCode: t1.inviteCode }, { actor: 'stu_c02_m1', meetId });
  assert.equal(extJoin.ok, false);

  // 性别不符不能加入
  const wrongGender = await call(repo, 'joinMeetSelfTeam', { inviteCode: t1.inviteCode }, { actor: 'stu_c01_f1', meetId });
  assert.equal(wrongGender.ok, false);

  // 组队中本人列表可见且不占正式名额
  const mineBefore = await call(repo, 'getMyMeetParticipation', {}, { actor: 'stu_c01_m1', meetId });
  assert.equal(mineBefore.entries.length, 1);
  assert.equal(mineBefore.entries[0].status, MEET_ENTRY_STATUS.FORMING);
  assert.equal(mineBefore.entries[0].inviteCode, t1.inviteCode);
  const entriesBefore = await call(repo, 'listMeetEntries', {}, { actor: 'dir_c01', meetId });
  assert.equal(entriesBefore.items.length, 0);

  // 第 2 人加入 → 凑齐 2 人自动转正 approved
  const joined = await call(repo, 'joinMeetSelfTeam', { inviteCode: t1.inviteCode }, { actor: 'stu_c01_m2', meetId });
  assert.equal(joined.ok, true, joined.message);
  assert.equal(joined.finalized, true);
  assert.equal(joined.directApproved, true);
  assert.equal(joined.entry.status, MEET_ENTRY_STATUS.APPROVED);

  // 已提交队伍不可再加入
  const rejoin = await call(repo, 'joinMeetSelfTeam', { inviteCode: t1.inviteCode }, { actor: 'nohost_c01', meetId });
  assert.equal(rejoin.ok, false);
  assert.match(rejoin.message, /已完成报名/);

  // 非队长不能撤回正式多人队
  const memberWithdraw = await call(repo, 'withdrawMeetSelfEntry', { entryKey: joined.entryKey }, { actor: 'stu_c01_m2', meetId });
  assert.equal(memberWithdraw.ok, false);
  assert.match(memberWithdraw.message, /队长/);

  // 队长撤回整队，释放全员名额/声明/计数
  const capWithdraw = await call(repo, 'withdrawMeetSelfEntry', { entryKey: joined.entryKey }, { actor: 'stu_c01_m1', meetId });
  assert.equal(capWithdraw.ok, true, capWithdraw.message);
  const entriesAfter = await call(repo, 'listMeetEntries', {}, { actor: 'dir_c01', meetId });
  assert.equal(entriesAfter.items.length, 0);
  const counterM1 = await repo.forMeet({ schoolId: 'muc', meetId })
    .sportsMeetParticipantClaims.getById(meetParticipantCounterKey(meetId, 'stu_c01_m1'));
  const counterM2 = await repo.forMeet({ schoolId: 'muc', meetId })
    .sportsMeetParticipantClaims.getById(meetParticipantCounterKey(meetId, 'stu_c01_m2'));
  assert.equal(counterM1.personal, 0);
  assert.equal(counterM2.personal, 0);
});

test('自助拉队友 2：self_review + custom 分队禁跨单位，team 项保留个人计数，listMeetEntries 过滤草稿', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_REVIEW,
    unitMode: MEET_UNIT_MODE.CUSTOM,
    units: [{ name: '计科1班' }, { name: '计科2班' }],
  }), { actor: 'dir_c01' });
  const meetId = created.meet.meetId;
  const units = await call(repo, 'listMeetUnits', {}, { actor: 'dir_c01', meetId });
  const [u1, u2] = units.units;

  const singleEv = await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 5, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  const teamEv = await call(repo, 'configureMeetEvent', {
    templateId: 'relay-4x100', group: 'male', members: 2, perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  // m1 先在 u1 报单人（personal=1, unitId=u1），m2 先在 u2 报单人（personal=1, unitId=u2）
  await call(repo, 'submitMeetSelfEntry', { eventKey: singleEv.event.eventKey, unitId: u1.unitId }, { actor: 'stu_c01_m1', meetId });
  await call(repo, 'submitMeetSelfEntry', { eventKey: singleEv.event.eventKey, unitId: u2.unitId }, { actor: 'stu_c01_m2', meetId });

  // m1 在 u1 发起接力（team 类）
  const t = await call(repo, 'createMeetSelfTeam', { eventKey: teamEv.event.eventKey, unitId: u1.unitId }, { actor: 'stu_c01_m1', meetId });
  assert.equal(t.ok, true, t.message);

  // m2 已在 u2 参赛，不能加入 u1 队伍
  const crossUnit = await call(repo, 'joinMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: 'stu_c01_m2', meetId });
  assert.equal(crossUnit.ok, false);
  assert.match(crossUnit.message, /跨单位/);

  // 同院未跨班的 nohost_c01 加入 → 自动转正 pending_review
  const joined = await call(repo, 'joinMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: 'nohost_c01', meetId });
  assert.equal(joined.ok, true, joined.message);
  assert.equal(joined.finalized, true);
  assert.equal(joined.directApproved, false);
  assert.equal(joined.entry.status, MEET_ENTRY_STATUS.PENDING_REVIEW);

  // listMeetEntries 只含 3 条正式记录（2 单人 + 1 接力），不含 mform 草稿/已提交记录
  const entries = await call(repo, 'listMeetEntries', {}, { actor: 'dir_c01', meetId });
  assert.equal(entries.items.length, 3);

  // 验证 m1 的 personal 计数未被 team 项目写回 0，且 unitId 保持 u1
  const c1 = await repo.forMeet({ schoolId: 'muc', meetId })
    .sportsMeetParticipantClaims.getById(meetParticipantCounterKey(meetId, 'stu_c01_m1'));
  assert.equal(c1.personal, 1);
  assert.equal(c1.team, 1);
  assert.equal(c1.unitId, u1.unitId);

  // 审核通过
  const approved = await call(repo, 'reviewMeetEntry', { entryKey: joined.entryKey, decision: 'approve' }, { actor: 'dir_c01', meetId });
  assert.equal(approved.ok, true, approved.message);
});

test('自助拉队友 3：组队中退出/解散，以及不限人数项目由队长手动确认提交', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
    unitMode: MEET_UNIT_MODE.NONE,
  }), { actor: 'dir_c01' });
  const meetId = created.meet.meetId;
  const ev = await call(repo, 'configureMeetEvent', {
    templateId: 'show-parade', group: 'mixed', members: 0, perCollegeLimit: 2, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  assert.equal(ev.ok, true, ev.message);
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  const t = await call(repo, 'createMeetSelfTeam', { eventKey: ev.event.eventKey }, { actor: 'stu_c01_m1', meetId });
  assert.equal(t.ok, true, t.message);

  // 队员加入（不限人数不会自动转正）
  const j1 = await call(repo, 'joinMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: 'stu_c01_m2', meetId });
  assert.equal(j1.ok, true, j1.message);
  assert.equal(j1.finalized, false);

  // 队员退出仅移除自己
  const left = await call(repo, 'withdrawMeetSelfEntry', { entryKey: t.entryKey }, { actor: 'stu_c01_m2', meetId });
  assert.equal(left.ok, true, left.message);
  assert.equal(left.left, true);

  // 再加入一位队友，非队长不能确认提交
  const j2 = await call(repo, 'joinMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: 'stu_c01_f1', meetId });
  assert.equal(j2.ok, true, j2.message);
  const nonCapConfirm = await call(repo, 'confirmMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: 'stu_c01_f1', meetId });
  assert.equal(nonCapConfirm.ok, false);
  assert.match(nonCapConfirm.message, /队长/);

  // 队长确认提交
  const confirmed = await call(repo, 'confirmMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: 'stu_c01_m1', meetId });
  assert.equal(confirmed.ok, true, confirmed.message);
  assert.equal(confirmed.finalized, true);
  assert.equal(confirmed.entry.members, 2);

  // 另一支队队长解散
  const t2 = await call(repo, 'createMeetSelfTeam', { eventKey: ev.event.eventKey }, { actor: 'nohost_c01', meetId });
  assert.equal(t2.ok, true, t2.message);
  const disbanded = await call(repo, 'withdrawMeetSelfEntry', { entryKey: t2.entryKey }, { actor: 'nohost_c01', meetId });
  assert.equal(disbanded.ok, true, disbanded.message);
  assert.equal(disbanded.disbanded, true);
});

test('自助拉队友 4：20 人满编组队转正事务操作数在 100 预算以内', async () => {
  const seed = createSchoolDemoSeed();
  const memberIds = [];
  for (let i = 1; i <= 20; i += 1) {
    const id = `stu_b_${i}`;
    memberIds.push(id);
    seed.users.push({
      _id: id, openId: `oid_${id}`, nickName: id, realName: id, gender: 'M',
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc',
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, 'muc'), userId: id, schoolId: 'muc',
      collegeId: 'c01', studentId: `SB${i}`, status: 'active',
    });
  }
  seed.users.push({
    _id: 'dir_b', openId: 'oid_dir_b', nickName: 'dir_b', realName: 'dir_b', gender: 'M',
    platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc',
  });
  seed.schoolMembers.push({
    _id: schoolMemberKey('dir_b', 'muc'), userId: 'dir_b', schoolId: 'muc',
    collegeId: 'c01', studentId: 'SBDIR', status: 'active',
  });
  seed.sportsMeetCollegeLeads = seed.sportsMeetCollegeLeads || [];
  seed.sportsMeetCollegeLeads.push({
    _id: meetCollegeLeadKey('muc', 'c01', 'dir_b'),
    schoolId: 'muc', collegeId: 'c01', userId: 'dir_b',
    leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
    scopes: [COLLEGE_LEAD_SCOPE.MEET, COLLEGE_LEAD_SCOPE.COLLEGE_HOST],
    status: 'active',
  });
  const repo = createSchoolMemoryRepo(seed);
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.SELF_DIRECT,
    unitMode: MEET_UNIT_MODE.CUSTOM,
    units: [{ name: '计科大班' }],
  }), { actor: 'dir_b' });
  const meetId = created.meet.meetId;
  const units = await call(repo, 'listMeetUnits', {}, { actor: 'dir_b', meetId });
  const ev = await call(repo, 'configureMeetEvent', {
    templateId: 'show-parade', group: 'mixed', members: 20, perCollegeLimit: 1, rounds: 'final',
  }, { actor: 'dir_b', meetId });
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_b', meetId });

  const t = await call(repo, 'createMeetSelfTeam', {
    eventKey: ev.event.eventKey, unitId: units.units[0].unitId,
  }, { actor: memberIds[0], meetId });
  assert.equal(t.ok, true, t.message);

  for (let i = 1; i < 19; i += 1) {
    const step = await call(repo, 'joinMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: memberIds[i], meetId });
    assert.equal(step.ok, true, step.message);
    assert.equal(step.finalized, false);
  }
  const origTx = repo.transaction;
  let lastOps = 0;
  repo.transaction = (fn) => origTx(async (tx) => {
    const wrapped = new Proxy(tx, {
      get(target, prop) {
        const val = target[prop];
        if (!val || typeof val !== 'object') return val;
        return new Proxy(val, {
          get(col, method) {
            const fn2 = col[method];
            if (typeof fn2 !== 'function') return fn2;
            return (...args) => { lastOps += 1; return fn2.apply(col, args); };
          },
        });
      },
    });
    return fn(wrapped);
  });
  const finalized = await call(repo, 'joinMeetSelfTeam', { inviteCode: t.inviteCode }, { actor: memberIds[19], meetId });
  assert.equal(finalized.ok, true, finalized.message);
  assert.equal(finalized.finalized, true);
  assert.equal(finalized.entry.members, 20);
  assert.ok(lastOps <= 100, `20 人满编转正事务操作数应 <= 100，实测 ${lastOps}`);
});

test('批次 1 修复：listMeetCollegeEvents 区分校管与院级主办方并返回中文学院名', async () => {
  const repo = fixture();
  const created = await call(repo, 'createSportsMeet', baseMeet({
    registrationMode: MEET_REGISTRATION_MODE.COLLEGE_LEAD,
    unitMode: MEET_UNIT_MODE.NONE,
  }), { actor: 'dir_c01' });
  const meetId = created.meet.meetId;
  await call(repo, 'configureMeetEvent', {
    templateId: 'sprint-100m', group: 'male', perCollegeLimit: 3, rounds: 'final',
  }, { actor: 'dir_c01', meetId });
  await call(repo, 'publishMeetRegistration', { openAt: OPEN_AT, closeAt: CLOSE_AT }, { actor: 'dir_c01', meetId });

  const dirBoard = await call(repo, 'listMeetCollegeEvents', {}, { actor: 'dir_c01', meetId });
  assert.equal(dirBoard.ok, true, dirBoard.message);
  assert.equal(dirBoard.canManage, false, '本院部长不是校级管理员');
  assert.equal(dirBoard.canManageAssistants, true);
  assert.equal(dirBoard.canProxy, false, '院级运动会不对本院部长开放切换学院');
  assert.ok(dirBoard.collegeName && dirBoard.collegeName !== 'c01', `应返回中文学院名，实测 ${dirBoard.collegeName}`);

  const asstBoard = await call(repo, 'listMeetCollegeEvents', {}, { actor: 'asst_c01', meetId });
  assert.equal(asstBoard.ok, true, asstBoard.message);
  assert.equal(asstBoard.canManage, false);
  assert.equal(asstBoard.canManageAssistants, false);
  assert.equal(asstBoard.canProxy, false);

  const adminBoard = await call(repo, 'listMeetCollegeEvents', { collegeId: 'c01' }, { actor: 'demo_muc_admin', meetId });
  assert.equal(adminBoard.ok, true, adminBoard.message);
  assert.equal(adminBoard.canManage, true);
  assert.equal(adminBoard.canProxy, true);
});
