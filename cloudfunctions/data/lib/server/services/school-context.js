/** 已迁移的学校业务使用的上下文；旧单校业务保持独立入口。 */
const {
  schoolScope, schoolAssociationKey, schoolMemberKey, schoolRoleKey, schoolMembershipKey,
} = require('../../shared/utils/school.js');
const { findCollegeLeadDoc } = require('./meet-permission.js');
const { getBuiltinAssociation } = require('../../shared/associations/registry.js');
const { ASSOCIATION_KIND, resolveAssociationConfig } = require('../../shared/associations/custom.js');
const contextCache = require('./context-cache.js');

// 校级身份与全校公告流程可在默认项目停用时继续。启用项目仍返回原有的协会身份。
const SCHOOL_ONLY_ALLOWED = new Set([
  'getSchoolDirectory', 'getSchoolIdentitySession', 'registerSchoolAccount',
  'applySchoolMembership', 'getMySchoolMembership', 'getSchoolApplications', 'reviewSchoolMembership',
  'applySchoolTransfer', 'reviewSchoolTransfer', 'cancelSchoolTransfer',
  'updateSchoolProfile', 'deactivateMySchoolAccount',
  'requestSchoolRoleTransfer', 'respondSchoolRoleTransfer', 'cancelSchoolRoleTransfer',
  'listSchoolAnnouncements', 'publishSchoolAnnouncement', 'archiveSchoolAnnouncement',
]);

/**
 * actorId 仅供已认证的内部事务重读使用，网络入口只能传微信 OPENID。
 *
 * 【action 参数为什么存在】（2026-10-23 H-10）
 * 只有「读动作」的上下文才允许走 5 秒缓存，而决定这件事的只有调用方知道
 * （`handleSchoolRequest` 手上的 `event.action`）。**不传 action 一律不缓存**——
 * 事务内的 `freshContext`、测试、模拟端因此天然拿不到陈旧数据。
 *
 * 缓存存的是 6 份文档（学校 / 协会 / 账号 / 名册 / 校级角色 / 协会身份），
 * `now` 不缓存：时间判定每次都要新鲜。
 */
async function buildSchoolContext({
  repo, openId = '', actorId = '', scope, now = new Date(), action = '', identityAction = action, inTx = false,
}) {
  const target = schoolScope(scope);
  const serial = Boolean(inTx || (repo && repo.inTx));
  const cacheable = !serial && contextCache.isReadAction(action);
  const cacheKey = cacheable ? contextCache.keyOf(target, openId, actorId) : '';
  // 记下「这次读是几点开始的」：buildSchoolContext 要跨 3~5 次读库，期间若有写请求
  // 做了失效，这份结果是失效前的快照，不能写回缓存（见 context-cache.js 的 set）。
  let readStartedAt = 0;
  if (cacheable) {
    const cached = contextCache.get(cacheKey);
    if (cached) return Object.freeze({ repo, ...target, now, ...cached });
    readStartedAt = Date.now();
  }
  const readActor = () => (actorId ? repo.users.getById(actorId) : openId ? repo.users.getByOpenId(openId) : null);
  let school;
  let schoolAssociation;
  let actor;
  if (serial) {
    school = await repo.schools.getById(target.schoolId);
    schoolAssociation = await repo.schoolAssociations.getById(schoolAssociationKey(target));
    actor = await readActor();
  } else {
    [school, schoolAssociation, actor] = await Promise.all([
      repo.schools.getById(target.schoolId),
      repo.schoolAssociations.getById(schoolAssociationKey(target)),
      readActor(),
    ]);
  }
  // 【业务状态要带 code，别当基础设施故障】（2026-10-29 第十一轮审计 P2-6）
  // 这两句 throw 发生在处理器之前，入口只把它兜成「服务异常，请稍后再试」，
  // 而模拟端页面拿到的是原文案——同一个失败两种说法，且「没启用协会」这种
  // 配置问题被伪装成故障。带 code 之后入口按业务拒绝返回（见 school-request）。
  if (!school || school.schoolId !== target.schoolId || school.status !== 'active') {
    const err = new Error('学校不存在或已停用');
    err.code = 'SCHOOL_INACTIVE';
    throw err;
  }
  const associationConfig = schoolAssociation && schoolAssociation.schoolId === target.schoolId &&
    schoolAssociation.association === target.association && schoolAssociation.status === 'active'
    ? resolveAssociationConfig(target.association, schoolAssociation, getBuiltinAssociation) : null;
  if (!associationConfig && !SCHOOL_ONLY_ALLOWED.has(identityAction)) {
    const err = new Error('该校尚未启用此协会');
    err.code = 'ASSOCIATION_DISABLED';
    throw err;
  }
  let member = null;
  let role = null;
  let membership = null;
  if (actor) {
    if (serial) {
      member = await repo.schoolMembers.getById(schoolMemberKey(actor._id, target.schoolId));
      role = await repo.schoolRoles.getById(schoolRoleKey(actor._id, target.schoolId));
      if (associationConfig) membership = await repo.memberships.get(schoolMembershipKey(actor._id, target));
    } else {
      [member, role, membership] = await Promise.all([
        repo.schoolMembers.getById(schoolMemberKey(actor._id, target.schoolId)),
        repo.schoolRoles.getById(schoolRoleKey(actor._id, target.schoolId)),
        associationConfig ? repo.memberships.get(schoolMembershipKey(actor._id, target)) : null,
      ]);
    }
  }
  const owned = (doc) => doc && doc.schoolId === target.schoolId && doc.userId === actor._id ? doc : null;
  const ownedMember = owned(member);
  const ownedRole = owned(role);
  let ownedMembership = owned(membership) && membership.kind !== 'transfer' && membership.association === target.association ? membership : null;
  if (ownedMembership && ownedMembership.status === 'active' && ownedMembership.role === 'staff' && ownedMembership.appointedBy) {
    const appointerMb = await repo.memberships.get(schoolMembershipKey(ownedMembership.appointedBy, target));
    const appointerActive = Boolean(
      appointerMb
      && appointerMb.kind !== 'transfer'
      && appointerMb.schoolId === target.schoolId
      && appointerMb.association === target.association
      && appointerMb.userId === ownedMembership.appointedBy
      && appointerMb.status === 'active'
      && appointerMb.role === 'leader',
    );
    if (!appointerActive) ownedMembership = null;
  }
  const alreadyCoversCollege = Boolean(
    (actor && actor.platformStatus === 'active' && actor.platformRole === 'admin')
    || (ownedRole && ownedRole.status === 'active' && ownedRole.role === 'admin')
    || (ownedMembership && ownedMembership.status === 'active' && (
      ownedMembership.role === 'leader' || ownedMembership.role === 'staff'
    )),
  );
  let cupCollegeLead = null;
  if (!alreadyCoversCollege && associationConfig && actor && ownedMember
    && ownedMember.status === 'active' && ownedMember.collegeId && repo.sportsMeetCollegeLeads) {
    const rawLead = await findCollegeLeadDoc(
      repo.sportsMeetCollegeLeads,
      target.schoolId,
      ownedMember.collegeId,
      actor._id,
      { parallel: !serial },
    );
    if (rawLead && rawLead.schoolId === target.schoolId && rawLead.collegeId === ownedMember.collegeId) {
      cupCollegeLead = rawLead;
    }
  }
  // openId 供注册平台账号（M3-d）取用：尚无账号时只能凭微信身份开户，actorId 还不存在。
  // 云端按 OpenID 解析 actor；模拟端按 actorId 解析，回填该账号的 openId 以对齐语义。
  const resolvedOpenId = openId || (actor && actor.openId) || '';
  const docs = { actor, openId: resolvedOpenId, actorId: actor ? actor._id : '',
    school, schoolAssociation: associationConfig ? schoolAssociation : null, associationConfig, schoolMember: ownedMember, schoolRole: ownedRole,
    membership: ownedMembership,
    cupCollegeLead,
    collegeLead: cupCollegeLead };
  // 学校身份不能写进协会读缓存，也不能携带已停用项目的管理权。
  if (!associationConfig) docs.schoolIdentityAction = identityAction;
  if (cacheable && associationConfig) contextCache.set(cacheKey, docs, readStartedAt);
  return Object.freeze({ repo, ...target, now, ...docs });
}

module.exports = { buildSchoolContext };
