/**
 * P0：学院体育部长（多人）与学院协管授权与权限判定
 * ============================================================
 * 覆盖核心不变量：
 *   ① 运动会上下文不含协会，协会负责人不得借 manageCollege 管运动会；
 *   ② 同院可任命多名部长（≤5 人）与多名协管（≤20 人），超限拒绝；
 *   ③ 部长可任免本院协管（受限于自身 scopes、不能改自己/动其他部长/跨院）；
 *   ④ 协管业务权限与部长完全一致，但不能任免任何部长或协管；
 *   ⑤ 撤权立刻生效，记录保留（status=revoked）不物理删除；
 *   ⑥ 兼容历史 2 段旧键（读取、重授自动迁移、单人省略 userId 撤销）。
 * ============================================================
 */

const test = require('node:test');
const assert = require('node:assert');

const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { buildMeetContext } = require('../src/server/services/meet-context.js');
const {
  canManageMeet, canLeadCollegeMeet, canHostCollegeMeet,
  isPlatformAdminCtx, isSchoolAdminCtx, isActiveCollegeDirector,
} = require('../src/server/services/meet-permission.js');
const {
  grantMeetCollegeLead, revokeMeetCollegeLead, listMeetCollegeLeads, getMyMeetCollegeLead,
  requestMeetCollegeDirectorTransfer, respondMeetCollegeDirectorTransfer, cancelMeetCollegeDirectorTransfer,
} = require('../src/server/services/meet-college-lead-service.js');
const {
  meetCollegeLeadKey, meetCollegeTransferKey, MEET_COLLEGE_LEAD_STATUS, MEET_TRANSFER_STATUS,
  COLLEGE_DIRECTOR_MAX, COLLEGE_ASSISTANT_MAX,
} = require('../src/shared/utils/meet-scope.js');
const { collegeKey, schoolMemberKey, schoolRoleKey } = require('../src/shared/utils/school.js');

const SCHOOL = 'muc';

const users = [
  { _id: 'u_admin', openId: 'o_admin', name: '校管理员', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL },
  { _id: 'u_lead', openId: 'o_lead', name: '信息工程学院部长', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL },
  { _id: 'u_lead2', openId: 'o_lead2', name: '同院第二人', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL },
  { _id: 'u_asst', openId: 'o_asst', name: '同院协管', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL },
  { _id: 'u_asst2', openId: 'o_asst2', name: '同院协管2', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL },
  { _id: 'u_stu', openId: 'o_stu', name: '普通学生', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL },
  { _id: 'u_other', openId: 'o_other', name: '体育学院学生', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL },
  { _id: 'u_plat', openId: 'o_plat', name: '平台管理员', platformStatus: 'active', platformRole: 'admin', primarySchoolId: SCHOOL },
];

const colleges = [
  { _id: collegeKey(SCHOOL, 'c01'), schoolId: SCHOOL, collegeId: 'c01', name: '信息工程学院', status: 'active' },
  { _id: collegeKey(SCHOOL, 'c02'), schoolId: SCHOOL, collegeId: 'c02', name: '体育学院', status: 'active' },
];

const members = [
  { _id: schoolMemberKey('u_lead', SCHOOL), schoolId: SCHOOL, userId: 'u_lead', collegeId: 'c01', status: 'active', gender: 'male' },
  { _id: schoolMemberKey('u_lead2', SCHOOL), schoolId: SCHOOL, userId: 'u_lead2', collegeId: 'c01', status: 'active', gender: 'female' },
  { _id: schoolMemberKey('u_asst', SCHOOL), schoolId: SCHOOL, userId: 'u_asst', collegeId: 'c01', status: 'active', gender: 'male' },
  { _id: schoolMemberKey('u_asst2', SCHOOL), schoolId: SCHOOL, userId: 'u_asst2', collegeId: 'c01', status: 'active', gender: 'female' },
  { _id: schoolMemberKey('u_stu', SCHOOL), schoolId: SCHOOL, userId: 'u_stu', collegeId: 'c01', status: 'active', gender: 'male' },
  { _id: schoolMemberKey('u_other', SCHOOL), schoolId: SCHOOL, userId: 'u_other', collegeId: 'c02', status: 'active', gender: 'female' },
  { _id: schoolMemberKey('u_admin', SCHOOL), schoolId: SCHOOL, userId: 'u_admin', collegeId: 'c01', status: 'active', gender: 'male' },
];

const roles = [
  { _id: schoolRoleKey('u_admin', SCHOOL), schoolId: SCHOOL, userId: 'u_admin', role: 'admin', status: 'active' },
];

/** 协会负责人身份：用来验证它**不能**借 manageCollege 拿到运动会报名权。 */
const memberships = [
  {
    _id: `mem:${SCHOOL}:pkb:u_stu`, schoolId: SCHOOL, association: 'pkb', userId: 'u_stu',
    role: 'leader', status: 'active', collegeId: 'c01',
  },
];

function makeRepo(extraUsers = [], extraMembers = [], extraLeads = []) {
  return createSchoolMemoryRepo({
    schools: [{ _id: SCHOOL, schoolId: SCHOOL, name: '中央民族大学', status: 'active' }],
    users: [...users, ...extraUsers],
    colleges,
    schoolMembers: [...members, ...extraMembers],
    schoolRoles: roles,
    memberships,
    sportsMeetCollegeLeads: extraLeads,
  });
}

const ctxOf = (repo, actorId) => buildMeetContext({
  repo, actorId, scope: { schoolId: SCHOOL }, now: new Date('2026-10-17T10:00:00Z'),
});

const readLead = (repo, collegeId, userId) => repo.sportsMeetCollegeLeads.getById(meetCollegeLeadKey(SCHOOL, collegeId, userId));

test('运动会上下文不含协会，结构上无法借协会权限', async () => {
  const repo = makeRepo();
  const ctx = await ctxOf(repo, 'u_stu');
  assert.equal(ctx.schoolId, SCHOOL);
  assert.equal(ctx.association, undefined);
  assert.equal(ctx.membership, undefined);
  assert.equal(ctx.schoolAssociation, undefined);
});

test('校管理员可以任命本院的学院体育部长（新 3 段主键）', async () => {
  const repo = makeRepo();
  const result = await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, await ctxOf(repo, 'u_admin'));
  assert.equal(result.ok, true);
  assert.equal(result.data.created, true);
  assert.equal(result.data.lead.leadRole, 'director');

  const lead = await readLead(repo, 'c01', 'u_lead');
  assert.equal(lead.userId, 'u_lead');
  assert.equal(lead.status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);
  assert.equal(lead.schoolId, SCHOOL);
  assert.equal(lead.leadRole, 'director');
  assert.equal(lead.grantedBy, 'u_admin');
});

test('普通学生不能任命学院部长', async () => {
  const repo = makeRepo();
  const result = await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_stu' }, await ctxOf(repo, 'u_stu'));
  assert.equal(result.ok, false);
  assert.match(result.message, /校级管理员及以上/);
  assert.equal(await readLead(repo, 'c01', 'u_stu'), null);
});

test('协会负责人身份不能借 manageCollege 任命（§7.2 红线）', async () => {
  const repo = makeRepo();
  const ctx = await ctxOf(repo, 'u_stu');
  assert.equal(ctx.membership, undefined, '运动会上下文不应读到协会身份');

  const result = await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, ctx);
  assert.equal(result.ok, false);
  assert.equal(await readLead(repo, 'c01', 'u_lead'), null);
});

test('不能把外院成员任命为本院部长', async () => {
  const repo = makeRepo();
  const result = await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_other' }, await ctxOf(repo, 'u_admin'));
  assert.equal(result.ok, false);
  assert.match(result.message, /不是本学院在册会员/);
});

test('同院支持多名部长（上限 5 人），同一人重复任命是幂等的', async () => {
  const extraUsers = [];
  const extraMembers = [];
  for (let i = 1; i <= 6; i += 1) {
    const id = `u_dir_${i}`;
    extraUsers.push({ _id: id, openId: `o_${id}`, name: `部长${i}`, platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL });
    extraMembers.push({ _id: schoolMemberKey(id, SCHOOL), schoolId: SCHOOL, userId: id, collegeId: 'c01', status: 'active', gender: 'male' });
  }
  const repo = makeRepo(extraUsers, extraMembers);
  const admin = await ctxOf(repo, 'u_admin');

  for (let i = 1; i <= COLLEGE_DIRECTOR_MAX; i += 1) {
    const res = await grantMeetCollegeLead({ collegeId: 'c01', userId: `u_dir_${i}`, leadRole: 'director' }, admin);
    assert.equal(res.ok, true, res.message);
    assert.equal(res.data.created, true);
  }

  // 重复任命幂等
  const again = await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_dir_1', leadRole: 'director' }, admin);
  assert.equal(again.ok, true);
  assert.equal(again.data.created, false);

  // 第 6 名部长被拒绝
  const overflow = await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_dir_6', leadRole: 'director' }, admin);
  assert.equal(overflow.ok, false);
  assert.match(overflow.message, /已达 5 人上限/);
});

test('同院协管上限 20 人，超限被拒绝', async () => {
  const extraUsers = [];
  const extraMembers = [];
  for (let i = 1; i <= COLLEGE_ASSISTANT_MAX + 1; i += 1) {
    const id = `u_a_${i}`;
    extraUsers.push({ _id: id, openId: `o_${id}`, name: `协管${i}`, platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL });
    extraMembers.push({ _id: schoolMemberKey(id, SCHOOL), schoolId: SCHOOL, userId: id, collegeId: 'c01', status: 'active', gender: 'female' });
  }
  const repo = makeRepo(extraUsers, extraMembers);
  const admin = await ctxOf(repo, 'u_admin');

  for (let i = 1; i <= COLLEGE_ASSISTANT_MAX; i += 1) {
    const res = await grantMeetCollegeLead({ collegeId: 'c01', userId: `u_a_${i}`, leadRole: 'assistant' }, admin);
    assert.equal(res.ok, true, res.message);
  }
  const overflow = await grantMeetCollegeLead({ collegeId: 'c01', userId: `u_a_${COLLEGE_ASSISTANT_MAX + 1}`, leadRole: 'assistant' }, admin);
  assert.equal(overflow.ok, false);
  assert.match(overflow.message, /已达 20 人上限/);
});

test('部长可任免本院协管（受自身范围约束），协管业务权限一致但不可任免他人', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_lead', leadRole: 'director', scopes: ['meet', 'cup'],
  }, admin);
  await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_lead2', leadRole: 'director', scopes: ['meet', 'cup', 'college_host'],
  }, admin);

  const dirCtx = await ctxOf(repo, 'u_lead');
  assert.equal(isActiveCollegeDirector(dirCtx, await readLead(repo, 'c01', 'u_lead'), 'c01'), true);

  // 部长不能任命 director
  const appointDir = await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_stu', leadRole: 'director', scopes: ['meet'],
  }, dirCtx);
  assert.equal(appointDir.ok, false);
  assert.match(appointDir.message, /校级管理员/);

  // 部长不能授予超出自身 scopes 的权限（college_host）
  const escalateScope = await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant', scopes: ['meet', 'college_host'],
  }, dirCtx);
  assert.equal(escalateScope.ok, false);
  assert.match(escalateScope.message, /超出本人范围/);

  // 部长不能修改自己或其他部长
  const selfEdit = await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_lead', leadRole: 'assistant', scopes: ['meet'],
  }, dirCtx);
  assert.equal(selfEdit.ok, false);
  const editOtherDir = await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_lead2', leadRole: 'assistant', scopes: ['meet'],
  }, dirCtx);
  assert.equal(editOtherDir.ok, false);
  const revokeOtherDir = await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead2' }, dirCtx);
  assert.equal(revokeOtherDir.ok, false);

  // 部长不能跨院任命协管
  const crossCollege = await grantMeetCollegeLead({
    collegeId: 'c02', userId: 'u_other', leadRole: 'assistant', scopes: ['meet'],
  }, dirCtx);
  assert.equal(crossCollege.ok, false);

  // 部长正常任命本院协管（缺省继承部长 scopes）
  const okAsst = await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant',
  }, dirCtx);
  assert.equal(okAsst.ok, true, okAsst.message);
  assert.deepEqual(okAsst.data.lead.scopes, ['meet', 'cup']);
  assert.equal(okAsst.data.lead.leadRole, 'assistant');

  // 协管享有与部长相同的业务判定权限（meet / college_host），但不可任免/查看管理名单
  const asstDoc = await readLead(repo, 'c01', 'u_asst');
  const asstCtx = await ctxOf(repo, 'u_asst');
  assert.equal(canLeadCollegeMeet(asstCtx, asstDoc, 'c01'), true);
  assert.equal(isActiveCollegeDirector(asstCtx, asstDoc, 'c01'), false);
  assert.equal((await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst2', leadRole: 'assistant' }, asstCtx)).ok, false);
  assert.equal((await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst' }, asstCtx)).ok, false);
  assert.equal((await listMeetCollegeLeads({ collegeId: 'c01' }, asstCtx)).ok, false);

  // 拥有 college_host 的部长任命的协管也具备 canHostCollegeMeet
  const dir2Ctx = await ctxOf(repo, 'u_lead2');
  await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_asst2', leadRole: 'assistant', scopes: ['college_host'],
  }, dir2Ctx);
  const asst2Doc = await readLead(repo, 'c01', 'u_asst2');
  const asst2Ctx = await ctxOf(repo, 'u_asst2');
  assert.equal(canHostCollegeMeet(asst2Ctx, asst2Doc, 'c01'), true);
  assert.equal(canLeadCollegeMeet(asst2Ctx, asst2Doc, 'c01'), false);

  // 部长可查询本院名单，但不能查外院
  const dirList = await listMeetCollegeLeads({ collegeId: 'c01' }, dirCtx);
  assert.equal(dirList.ok, true);
  assert.equal(dirList.data.items.length, 4);
  assert.equal((await listMeetCollegeLeads({ collegeId: 'c02' }, dirCtx)).ok, false);

  // 部长可撤销本院协管
  const revoked = await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst' }, dirCtx);
  assert.equal(revoked.ok, true);
  assert.equal((await readLead(repo, 'c01', 'u_asst')).status, MEET_COLLEGE_LEAD_STATUS.REVOKED);
});

test('撤权后旧部长立即失去报名权，记录保留；多人时省略 userId 撤销被拒', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);

  const beforeCtx = await ctxOf(repo, 'u_lead');
  assert.equal(canLeadCollegeMeet(beforeCtx, await readLead(repo, 'c01', 'u_lead'), 'c01'), true);

  // 仅 1 人时兼容省略 userId
  const revoked = await revokeMeetCollegeLead({ collegeId: 'c01' }, admin);
  assert.equal(revoked.ok, true);

  const afterCtx = await ctxOf(repo, 'u_lead');
  const lead = await readLead(repo, 'c01', 'u_lead');
  assert.equal(lead.status, MEET_COLLEGE_LEAD_STATUS.REVOKED);
  assert.equal(canLeadCollegeMeet(afterCtx, lead, 'c01'), false, '撤权后仍能报名');
  assert.equal(lead.userId, 'u_lead', '记录被删除了，应保留');

  // 2 人时省略 userId 被拒绝
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead2' }, admin);
  const ambiguous = await revokeMeetCollegeLead({ collegeId: 'c01' }, admin);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.message, /指定要撤销/);
});

test('历史 2 段旧键记录兼容读取、重授自动迁移且列表不重复', async () => {
  const legacyKey = meetCollegeLeadKey(SCHOOL, 'c01');
  const repo = makeRepo([], [], [{
    _id: legacyKey,
    schoolId: SCHOOL,
    collegeId: 'c01',
    userId: 'u_lead',
    status: MEET_COLLEGE_LEAD_STATUS.ACTIVE,
    grantedBy: 'u_admin',
    grantedAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  }]);

  const mineBefore = await getMyMeetCollegeLead({}, await ctxOf(repo, 'u_lead'));
  assert.equal(mineBefore.data.collegeId, 'c01');
  assert.equal(mineBefore.data.lead.leadRole, 'director');
  assert.equal(mineBefore.data.lead.canManageAssistants, true);

  // 管理员更新 scopes → 自动迁移到新键并把旧键标 revoked
  const admin = await ctxOf(repo, 'u_admin');
  const migrated = await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_lead', scopes: ['meet', 'cup'],
  }, admin);
  assert.equal(migrated.ok, true);
  assert.equal((await repo.sportsMeetCollegeLeads.getById(legacyKey)).status, MEET_COLLEGE_LEAD_STATUS.REVOKED);
  assert.equal((await readLead(repo, 'c01', 'u_lead')).status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);

  const list = await listMeetCollegeLeads({ collegeId: 'c01' }, admin);
  assert.equal(list.data.items.length, 1);
  assert.deepEqual(list.data.items[0].scopes, ['meet', 'cup']);
});

test('没有任职记录时撤销被拒绝', async () => {
  const repo = makeRepo();
  const result = await revokeMeetCollegeLead({ collegeId: 'c02' }, await ctxOf(repo, 'u_admin'));
  assert.equal(result.ok, false);
  assert.match(result.message, /没有任职记录/);
});

test('平台管理员可任命，普通校级管理员与平台管理员的判定互不干扰', async () => {
  const repo = makeRepo();
  const platCtx = await ctxOf(repo, 'u_plat');
  assert.equal(isPlatformAdminCtx(platCtx), true);
  assert.equal(isSchoolAdminCtx(platCtx), false, '平台管理员不是本校校级管理员');

  const result = await grantMeetCollegeLead({ collegeId: 'c02', userId: 'u_other' }, platCtx);
  assert.equal(result.ok, true);

  const adminCtx = await ctxOf(repo, 'u_admin');
  assert.equal(canManageMeet(adminCtx), true);
  assert.equal(isSchoolAdminCtx(adminCtx), true);
});

test('学生既不能管理运动会，也不是任何学院的部长', async () => {
  const repo = makeRepo();
  const ctx = await ctxOf(repo, 'u_stu');
  assert.equal(canManageMeet(ctx), false);
  assert.equal(canLeadCollegeMeet(ctx, null, 'c01'), false);
});

test('名单只列本校在任部长，并带学院名与角色标签', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);
  await grantMeetCollegeLead({ collegeId: 'c02', userId: 'u_other' }, admin);

  const listed = await listMeetCollegeLeads({}, admin);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.data.items.map((item) => item.collegeId), ['c01', 'c02']);
  assert.equal(listed.data.items[0].collegeName, '信息工程学院');
  assert.equal(listed.data.items[0].leadRoleLabel, '学院体育部长');

  const byStudent = await listMeetCollegeLeads({}, await ctxOf(repo, 'u_stu'));
  assert.equal(byStudent.ok, false);
});

test('「我是不是部长」：在任返回本院，撤销后返回空串', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);

  const mine = await getMyMeetCollegeLead({}, await ctxOf(repo, 'u_lead'));
  assert.equal(mine.data.collegeId, 'c01');
  assert.equal(mine.data.collegeName, '信息工程学院');
  assert.equal(mine.data.lead.canManageAssistants, true);

  await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);
  const after = await getMyMeetCollegeLead({}, await ctxOf(repo, 'u_lead'));
  assert.equal(after.data.collegeId, '');
  assert.equal(after.data.lead, null);
});

test('授权记录还在，但学籍失效 / 账号停用 / 主校不是本校时一律不认部长身份', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);
  assert.equal((await getMyMeetCollegeLead({}, await ctxOf(repo, 'u_lead'))).data.collegeId, 'c01');

  const memberId = schoolMemberKey('u_lead', SCHOOL);
  const member = await repo.schoolMembers.getById(memberId);
  const mine = async () => getMyMeetCollegeLead({}, await ctxOf(repo, 'u_lead'));

  await repo.schoolMembers.set(memberId, { ...member, status: 'transferred' });
  assert.equal((await mine()).data.collegeId, '', '转校后残留授权不应继续生效');

  await repo.schoolMembers.set(memberId, member);
  await repo.users.set('u_lead', { ...users.find((u) => u._id === 'u_lead'), platformStatus: 'disabled' });
  assert.equal((await mine()).data.collegeId, '', '停用账号不应继续生效');

  await repo.users.set('u_lead', { ...users.find((u) => u._id === 'u_lead'), primarySchoolId: 'other' });
  assert.equal((await mine()).data.collegeId, '', '主校不是本校时不应继续生效');

  assert.equal((await readLead(repo, 'c01', 'u_lead')).status, MEET_COLLEGE_LEAD_STATUS.ACTIVE, '只读判定不改动授权记录');
});

test('停用账号不能行使部长权限', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);

  await repo.users.set('u_lead', { ...users.find((u) => u._id === 'u_lead'), platformStatus: 'disabled' });
  const ctx = await ctxOf(repo, 'u_lead');
  assert.equal(canLeadCollegeMeet(ctx, await readLead(repo, 'c01', 'u_lead'), 'c01'), false);
});

test('部长双向确认交接：三道拦截 + 提醒确认 + 撤回拒绝 + 生效后协管自动注销', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  // 两个部长 + u_lead 任命 u_asst + u_lead2 任命 u_asst2 + 校管直任 u_stu
  await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_lead', leadRole: 'director', scopes: ['meet', 'cup', 'college_host'],
  }, admin);
  await grantMeetCollegeLead({
    collegeId: 'c01', userId: 'u_lead2', leadRole: 'director', scopes: ['meet', 'cup'],
  }, admin);
  const dir1 = await ctxOf(repo, 'u_lead');
  const dir2 = await ctxOf(repo, 'u_lead2');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant', scopes: ['meet', 'cup'] }, dir1);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst2', leadRole: 'assistant', scopes: ['meet'] }, dir2);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_stu', leadRole: 'assistant', scopes: ['meet'] }, admin);

  // 未确认被拒（必须提醒并确认）
  const unconfirmedReq = await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_stu' }, dir1);
  assert.equal(unconfirmedReq.ok, false);
  assert.match(unconfirmedReq.message, /协管将自动注销/);

  // 拦传给自己
  const selfTx = await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_lead', confirmed: true }, dir1);
  assert.equal(selfTx.ok, false);
  assert.match(selfTx.message, /不能将部长位置传给自己/);

  // 拦传给已经是部长的人
  const alreadyDir = await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_lead2', confirmed: true }, dir1);
  assert.equal(alreadyDir.ok, false);
  assert.match(alreadyDir.message, /已经是本院学院体育部长/);

  // 发起交接给 u_stu（原为校管直任协管）
  const req1 = await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_stu', confirmed: true }, dir1);
  assert.equal(req1.ok, true, req1.message);
  assert.equal(req1.data.transfer.status, MEET_TRANSFER_STATUS.PENDING);

  // 拦另一位部长同时传位给同一个人 u_stu
  const dupTarget = await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_stu', confirmed: true }, dir2);
  assert.equal(dupTarget.ok, false);
  assert.match(dupTarget.message, /重复传位给同一个人/);

  // 接收方能看到 incomingTransfer，发起方能看到 outgoingTransfer
  const stuInfo = await getMyMeetCollegeLead({}, await ctxOf(repo, 'u_stu'));
  assert.ok(stuInfo.data.incomingTransfer);
  assert.equal(stuInfo.data.incomingTransfer.fromUserId, 'u_lead');
  const dir1Info = await getMyMeetCollegeLead({}, await ctxOf(repo, 'u_lead'));
  assert.ok(dir1Info.data.outgoingTransfer);
  assert.equal(dir1Info.data.outgoingTransfer.toUserId, 'u_stu');

  // 接收方拒绝 → 原部长与协管保持不变
  const rejected = await respondMeetCollegeDirectorTransfer({ collegeId: 'c01', decision: 'reject' }, await ctxOf(repo, 'u_stu'));
  assert.equal(rejected.ok, true);
  assert.equal((await readLead(repo, 'c01', 'u_lead')).status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);
  assert.equal((await readLead(repo, 'c01', 'u_asst')).status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);

  // 重新发起后由发起方撤回
  await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_stu', confirmed: true }, await ctxOf(repo, 'u_lead'));
  const canceled = await cancelMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_stu' }, await ctxOf(repo, 'u_lead'));
  assert.equal(canceled.ok, true);
  assert.equal((await repo.sportsMeetCollegeLeads.getById(meetCollegeTransferKey(SCHOOL, 'c01', 'u_stu'))).status, MEET_TRANSFER_STATUS.CANCELED);

  // 提拔自己任命的协管 u_asst 接任 → u_asst 升任部长并继承 scopes，未传 confirmed:true 被拒
  await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_asst', confirmed: true }, await ctxOf(repo, 'u_lead'));
  // 顺便给 u_lead 再任命一个待注销的协管（借 u_stu 测不了，这里验证 u_lead 任命的 u_asst 不被误撤）
  const acceptNoConfirm = await respondMeetCollegeDirectorTransfer({ collegeId: 'c01', decision: 'accept' }, await ctxOf(repo, 'u_asst'));
  assert.equal(acceptNoConfirm.ok, false);
  assert.match(acceptNoConfirm.message, /确认提醒/);

  const accepted = await respondMeetCollegeDirectorTransfer({
    collegeId: 'c01', decision: 'accept', confirmed: true,
  }, await ctxOf(repo, 'u_asst'));
  assert.equal(accepted.ok, true, accepted.message);
  assert.equal((await readLead(repo, 'c01', 'u_lead')).status, MEET_COLLEGE_LEAD_STATUS.REVOKED);
  const newDir = await readLead(repo, 'c01', 'u_asst');
  assert.equal(newDir.status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);
  assert.equal(newDir.leadRole, 'director');
  assert.deepEqual(newDir.scopes, ['meet', 'cup', 'college_host']);
  // 其他部长的协管 u_asst2 与校管直任协管 u_stu 不受影响
  assert.equal((await readLead(repo, 'c01', 'u_asst2')).status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);
  assert.equal((await readLead(repo, 'c01', 'u_stu')).status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);
});

test('校管撤销/降级部长级联注销其任命的协管，且读时双保险即时失效', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead', leadRole: 'director', scopes: ['meet', 'cup'] }, admin);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead2', leadRole: 'director', scopes: ['meet', 'cup'] }, admin);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant' }, await ctxOf(repo, 'u_lead'));
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst2', leadRole: 'assistant' }, await ctxOf(repo, 'u_lead2'));
  await requestMeetCollegeDirectorTransfer({ collegeId: 'c01', toUserId: 'u_stu', confirmed: true }, await ctxOf(repo, 'u_lead'));

  // 校管不能让部长2去动部长1任命的协管
  const crossRevoke = await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst' }, await ctxOf(repo, 'u_lead2'));
  assert.equal(crossRevoke.ok, false);
  assert.match(crossRevoke.message, /只能撤销自己任命/);

  // 校管撤销 u_lead → u_asst 级联注销 + 挂起交接单取消 + u_asst2 不受影响
  const revoked = await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);
  assert.equal(revoked.ok, true);
  assert.equal(revoked.data.revokedAssistantCount, 1);
  assert.equal((await readLead(repo, 'c01', 'u_asst')).status, MEET_COLLEGE_LEAD_STATUS.REVOKED);
  assert.equal((await readLead(repo, 'c01', 'u_asst')).revokedReason, 'appointer_lost_director');
  assert.equal((await repo.sportsMeetCollegeLeads.getById(meetCollegeTransferKey(SCHOOL, 'c01', 'u_stu'))).status, MEET_TRANSFER_STATUS.CANCELED);
  assert.equal((await readLead(repo, 'c01', 'u_asst2')).status, MEET_COLLEGE_LEAD_STATUS.ACTIVE);

  // 读时双保险：直接绕过服务把 u_lead2 改 revoked，u_asst2 立刻失效且不在列表里
  const d2 = await readLead(repo, 'c01', 'u_lead2');
  await repo.sportsMeetCollegeLeads.set(meetCollegeLeadKey(SCHOOL, 'c01', 'u_lead2'), { ...d2, status: MEET_COLLEGE_LEAD_STATUS.REVOKED });
  const ghostCheck = await getMyMeetCollegeLead({}, await ctxOf(repo, 'u_asst2'));
  assert.equal(ghostCheck.data.collegeId, '');
  assert.equal(ghostCheck.data.lead, null);
  const listed = await listMeetCollegeLeads({ collegeId: 'c01' }, admin);
  assert.equal(listed.data.items.length, 0);

  // 校管降级部长为协管也会级联注销其任命的协管
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead', leadRole: 'director', scopes: ['meet'] }, admin);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant' }, await ctxOf(repo, 'u_lead'));
  const demoted = await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead', leadRole: 'assistant', scopes: ['meet'] }, admin);
  assert.equal(demoted.ok, true);
  assert.equal(demoted.data.revokedAssistantCount, 1);
  assert.equal((await readLead(repo, 'c01', 'u_asst')).status, MEET_COLLEGE_LEAD_STATUS.REVOKED);
});

test('P1-1 & P1-2 回归：部长不能修改/撤销校管直任协管；接任人注销或被提拔后无死锁与僵尸交接单', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead', leadRole: 'director', scopes: ['meet', 'cup'] }, admin);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant', scopes: ['meet', 'cup'] }, admin);

  // P1-1: appointedBy === '' 的校管直任协管不能被本院部长改权或撤销
  const modifyAdminAsst = await grantMeetCollegeLead(
    { collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant', scopes: ['meet'] },
    await ctxOf(repo, 'u_lead'),
  );
  assert.equal(modifyAdminAsst.ok, false);
  assert.match(modifyAdminAsst.message, /校级管理员/);
  const revokeAdminAsst = await revokeMeetCollegeLead(
    { collegeId: 'c01', userId: 'u_asst' },
    await ctxOf(repo, 'u_lead'),
  );
  assert.equal(revokeAdminAsst.ok, false);
  assert.match(revokeAdminAsst.message, /校级管理员/);

  // P1-2a: 部长传位给 u_stu，若交接单在外部被取消（如对方转校/注销），原部长可立即改传他人不死锁
  const tr1 = await requestMeetCollegeDirectorTransfer(
    { collegeId: 'c01', toUserId: 'u_stu', confirmed: true },
    await ctxOf(repo, 'u_lead'),
  );
  assert.equal(tr1.ok, true, tr1.data?.message || tr1.message);
  const trKey1 = meetCollegeTransferKey(SCHOOL, 'c01', 'u_stu');
  const trDoc1 = await repo.sportsMeetCollegeLeads.getById(trKey1);
  await repo.sportsMeetCollegeLeads.set(trKey1, { ...trDoc1, status: MEET_TRANSFER_STATUS.CANCELED });
  const tr2 = await requestMeetCollegeDirectorTransfer(
    { collegeId: 'c01', toUserId: 'u_asst', confirmed: true },
    await ctxOf(repo, 'u_lead'),
  );
  assert.equal(tr2.ok, true, tr2.data?.message || tr2.message);

  // P1-2b: 目标人 u_asst 在待确认传位期间被校管直接提拔为部长，旧传位单自动作废
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst', leadRole: 'director', scopes: ['meet'] }, admin);
  const trAfterPromote = await repo.sportsMeetCollegeLeads.getById(meetCollegeTransferKey(SCHOOL, 'c01', 'u_asst'));
  assert.equal(trAfterPromote.status, MEET_TRANSFER_STATUS.CANCELED);
});

test('复核修复：撤销部长/协管时取消指向其的待确认交接单并清空发起人 outgoingTransferTo', async () => {
  const repo = makeRepo();
  const admin = await ctxOf(repo, 'u_admin');
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead', leadRole: 'director', scopes: ['meet'] }, admin);
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant', scopes: ['meet'] }, await ctxOf(repo, 'u_lead'));
  await requestMeetCollegeDirectorTransfer(
    { collegeId: 'c01', toUserId: 'u_asst', confirmed: true },
    await ctxOf(repo, 'u_lead'),
  );
  const trKey = meetCollegeTransferKey(SCHOOL, 'c01', 'u_asst');
  assert.equal((await readLead(repo, 'c01', 'u_lead')).outgoingTransferTo, 'u_asst');

  // 撤销接任人 u_asst（协管档）→ 即使不走 DIRECTOR 分支，交接单也取消且发起人不再挂 outgoingTransferTo
  const revokedAsst = await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst' }, admin);
  assert.equal(revokedAsst.ok, true);
  const trAfter = await repo.sportsMeetCollegeLeads.getById(trKey);
  assert.equal(trAfter.status, MEET_TRANSFER_STATUS.CANCELED);
  assert.equal(trAfter.respondedAt, trAfter.updatedAt);
  assert.equal((await readLead(repo, 'c01', 'u_lead')).outgoingTransferTo, '');

  // 撤销原发起人 u_lead → 其发起的交接单同样取消并补 respondedAt、清空本人 outgoingTransferTo
  await grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_asst', leadRole: 'assistant', scopes: ['meet'] }, admin);
  await requestMeetCollegeDirectorTransfer(
    { collegeId: 'c01', toUserId: 'u_asst', confirmed: true },
    await ctxOf(repo, 'u_lead'),
  );
  await revokeMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead' }, admin);
  const trOfLead = await repo.sportsMeetCollegeLeads.getById(trKey);
  assert.equal(trOfLead.status, MEET_TRANSFER_STATUS.CANCELED);
  assert.equal(trOfLead.respondedAt, trOfLead.updatedAt);
  assert.equal((await readLead(repo, 'c01', 'u_lead')).outgoingTransferTo, '');
});
