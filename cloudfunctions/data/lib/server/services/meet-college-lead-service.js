/**
 * 学院体育部长与学院协管授权（P0 + P0.5）
 * ============================================================
 * 同集合 `sportsMeetCollegeLeads` 支持两档角色与交接单：
 *   · 学院体育部长（leadRole: 'director'）：每院上限 5 人，校级管理员任免；
 *     可将自己的位置**双向确认**传给本院另一名在册成员（不可动其他部长、
 *     拦传给自己、拦传给已有部长、拦两人同时传给同一个人）；
 *   · 学院协管（leadRole: 'assistant'）：每院上限 20 人，校级管理员或本院部长任免；
 *     由部长任命的协管落 `appointedBy`，当任命部长失去 director 身份时，
 *     其名下协管在写时级联注销，且读时双保险立即失效。
 *
 * 【主键与存量兼容】
 * - 新授权主键：`mtl:<学校>:<学院>:<userPart(用户)>`
 * - 历史单人主键：`mtl:<学校>:<学院>`（无 leadRole 按 'director'、无 scopes 按 ['meet'] 兼容）
 * - 并发锚点主键：`mtlcnt:<学校>:<学院>`（kind='counter'）
 * - 部长交接单主键：`mttr:<学校>:<学院>:<userPart(接收人)>`（kind='transfer'）
 *
 * 【事务约束】
 * 同一集合（sportsMeetCollegeLeads）的所有 getById 严格先于首次 set。
 * ============================================================
 */

const { collegeKey, schoolMemberKey, PLATFORM_STATUS, SCHOOL_MEMBER_STATUS } = require('../../shared/utils/school.js');
const {
  meetCollegeLeadKey,
  meetCollegeLeadFenceKey,
  meetCollegeTransferKey,
  MEET_COLLEGE_LEAD_STATUS,
  MEET_TRANSFER_STATUS,
  DIRECTOR_TRANSFER_WARNING,
  COLLEGE_LEAD_ROLE,
  COLLEGE_LEAD_ROLE_LABEL,
  COLLEGE_DIRECTOR_MAX,
  COLLEGE_ASSISTANT_MAX,
  isCollegeLeadDoc,
  isCollegeDirector,
  normalizeCollegeLeadRole,
  normalizeCollegeLeadScopes,
} = require('../../shared/utils/meet-scope.js');
const { buildMeetContext, freshMeetContext } = require('./meet-context.js');
const {
  isSchoolOrPlatformAdmin,
  canLeadCollegeMeet,
  findCollegeLeadDoc,
  isActiveCollegeLead,
  isActiveCollegeDirector,
  isLocalActiveMember,
} = require('./meet-permission.js');
const { loadColleges } = require('./college-directory.js');
const { compareCode } = require('../../shared/utils/text-order.js');

const ok = (data) => ({ ok: true, data: { ...data, ok: data.ok === undefined ? true : data.ok } });
const refused = (message, extra = {}) => ({ ok: false, message, ...extra });

const MAX_ID_LENGTH = 40;
const MAX_USER_ID_LENGTH = 80;

function idOf(value, label) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return { ok: false, message: `请填写${label}` };
  if (text.length > MAX_ID_LENGTH) return { ok: false, message: `${label}过长` };
  if (text.includes(':')) return { ok: false, message: `${label}格式不正确` };
  return { ok: true, value: text };
}

function userIdOf(value, label = '成员') {
  const text = String(value == null ? '' : value).trim();
  if (!text) return { ok: false, message: `请填写${label}` };
  if (text.length > MAX_USER_ID_LENGTH) return { ok: false, message: `${label}过长` };
  if (text.includes(':') && !/^acc:[0-9a-zA-Z_-]+$/.test(text)) {
    return { ok: false, message: `${label}格式不正确` };
  }
  return { ok: true, value: text };
}

const isLeadDoc = (doc) => isCollegeLeadDoc(doc);

function summaryOf(doc) {
  const leadRole = normalizeCollegeLeadRole(doc.leadRole) || COLLEGE_LEAD_ROLE.DIRECTOR;
  return {
    collegeId: doc.collegeId,
    userId: doc.userId,
    status: doc.status,
    leadRole,
    leadRoleLabel: COLLEGE_LEAD_ROLE_LABEL[leadRole] || COLLEGE_LEAD_ROLE_LABEL.director,
    scopes: normalizeCollegeLeadScopes(doc.scopes) || ['meet'],
    appointedBy: doc.appointedBy || '',
    outgoingTransferTo: doc.outgoingTransferTo || '',
    grantedAt: doc.grantedAt || '',
    updatedAt: doc.updatedAt || '',
  };
}

function transferSummaryOf(doc, extra = {}) {
  if (!doc) return null;
  return {
    collegeId: doc.collegeId,
    fromUserId: doc.fromUserId,
    toUserId: doc.toUserId,
    status: doc.status,
    scopes: normalizeCollegeLeadScopes(doc.scopes) || ['meet'],
    warning: doc.warning || DIRECTOR_TRANSFER_WARNING,
    createdAt: doc.createdAt || '',
    updatedAt: doc.updatedAt || '',
    respondedAt: doc.respondedAt || '',
    ...extra,
  };
}

/** 计算按学院分组的当前在任部长集合（用于过滤失去任命人的幽灵协管）。 */
function activeDirectorIdsByCollege(leads, schoolId) {
  const byCollege = new Map();
  for (const doc of leads || []) {
    if (!isLeadDoc(doc) || doc.schoolId !== schoolId) continue;
    if (!isCollegeDirector(doc)) continue;
    if (!byCollege.has(doc.collegeId)) byCollege.set(doc.collegeId, new Set());
    byCollege.get(doc.collegeId).add(doc.userId);
  }
  return byCollege;
}

/** 按 (collegeId, userId) 去重（新键优先）返回本校当前真正有效的授权文档列表。 */
function dedupeActiveLeads(leads, schoolId, collegeId = '') {
  const directorMap = activeDirectorIdsByCollege(leads, schoolId);
  const byPerson = new Map();
  for (const doc of leads || []) {
    if (!isLeadDoc(doc)) continue;
    if (doc.schoolId !== schoolId) continue;
    if (collegeId && doc.collegeId !== collegeId) continue;
    if (doc.status !== MEET_COLLEGE_LEAD_STATUS.ACTIVE || typeof doc.userId !== 'string' || !doc.userId) continue;
    const role = normalizeCollegeLeadRole(doc.leadRole) || COLLEGE_LEAD_ROLE.DIRECTOR;
    if (role === COLLEGE_LEAD_ROLE.ASSISTANT && doc.appointedBy) {
      const dirs = directorMap.get(doc.collegeId);
      if (!dirs || !dirs.has(doc.appointedBy)) continue;
    }
    const mapKey = `${doc.collegeId}|${doc.userId}`;
    const prev = byPerson.get(mapKey);
    const isNewKey = doc._id === meetCollegeLeadKey(schoolId, doc.collegeId, doc.userId);
    if (!prev || isNewKey) {
      byPerson.set(mapKey, doc);
    }
  }
  return [...byPerson.values()];
}

/** 收集由指定部长任命、且当前仍 active 的本院协管记录（可排除即将接任的本人）。 */
function collectDependentAssistants(allLeads, schoolId, collegeId, directorUserId, excludeUserId = '') {
  if (!directorUserId) return [];
  const out = [];
  for (const doc of allLeads || []) {
    if (!isLeadDoc(doc)) continue;
    if (doc.schoolId !== schoolId || doc.collegeId !== collegeId) continue;
    if (doc.status !== MEET_COLLEGE_LEAD_STATUS.ACTIVE) continue;
    if (excludeUserId && doc.userId === excludeUserId) continue;
    const role = normalizeCollegeLeadRole(doc.leadRole) || COLLEGE_LEAD_ROLE.DIRECTOR;
    if (role === COLLEGE_LEAD_ROLE.ASSISTANT && doc.appointedBy === directorUserId) {
      out.push(doc);
    }
  }
  return out;
}

function isScopeSubset(childScopes, parentScopes) {
  const allowed = new Set(parentScopes || []);
  return Array.isArray(childScopes) && childScopes.every((s) => allowed.has(s));
}

function sameArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((x) => setB.has(x));
}

function isLegacyMatch(doc, schoolId, collegeId, userId) {
  return Boolean(
    isLeadDoc(doc)
    && doc.schoolId === schoolId
    && doc.collegeId === collegeId
    && doc.userId === userId
    && doc.status === MEET_COLLEGE_LEAD_STATUS.ACTIVE,
  );
}

/**
 * 任命或更新学院体育部长 / 学院协管。
 * - 校管降级部长为协管时，级联注销其任命的所有协管并取消其未完成的传位交接单。
 * - 部长不可修改其他部长任命的协管。
 */
async function grantMeetCollegeLead(payload = {}, ctx) {
  if (!ctx.actorId) return refused('请先登录');
  const college = idOf(payload.collegeId, '学院');
  if (!college.ok) return refused(college.message);
  const user = userIdOf(payload.userId, '成员');
  if (!user.ok) return refused(user.message);
  const leadRole = normalizeCollegeLeadRole(payload.leadRole);
  if (!leadRole) return refused('授权角色无效，请选择学院体育部长或学院协管');
  const hasExplicitScopes = payload.scopes !== undefined && payload.scopes !== null;
  const requestedScopes = hasExplicitScopes ? normalizeCollegeLeadScopes(payload.scopes) : null;
  if (hasExplicitScopes && !requestedScopes) {
    return refused('授权范围无效，请至少选择运动会、石榴籽杯或院级办赛');
  }

  const fenceKey = meetCollegeLeadFenceKey(ctx.schoolId, college.value);
  const [allLeads, preFence] = await Promise.all([
    ctx.repo.sportsMeetCollegeLeads.listBySchool(ctx.schoolId),
    ctx.repo.sportsMeetCollegeLeads.getById(fenceKey),
  ]);
  const preFenceRev = Number((preFence && preFence.revision) || 0);
  const directorMap = activeDirectorIdsByCollege(allLeads, ctx.schoolId);
  const collegeDirs = directorMap.get(college.value) || new Set();
  const collegeActive = dedupeActiveLeads(allLeads, ctx.schoolId, college.value);
  const activeDirectorIds = new Set();
  const activeAssistantIds = new Set();
  for (const doc of collegeActive) {
    const role = normalizeCollegeLeadRole(doc.leadRole) || COLLEGE_LEAD_ROLE.DIRECTOR;
    if (role === COLLEGE_LEAD_ROLE.DIRECTOR) activeDirectorIds.add(doc.userId);
    else activeAssistantIds.add(doc.userId);
  }
  const preDepAssistants = leadRole === COLLEGE_LEAD_ROLE.ASSISTANT
    ? collectDependentAssistants(allLeads, ctx.schoolId, college.value, user.value)
    : [];
  const prePendingTransfers = (allLeads || []).filter((doc) => doc
    && doc.kind === 'transfer'
    && doc.schoolId === ctx.schoolId
    && doc.collegeId === college.value
    && doc.status === MEET_TRANSFER_STATUS.PENDING
    && (doc.fromUserId === user.value || doc.toUserId === user.value));

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const isAdmin = isSchoolOrPlatformAdmin(fresh);

    const actorLead = isAdmin
      ? null
      : await findCollegeLeadDoc(tx.sportsMeetCollegeLeads, fresh.schoolId, college.value, fresh.actorId);
    const isDirector = !isAdmin && isActiveCollegeDirector(fresh, actorLead, college.value);

    if (!isAdmin && !isDirector) {
      return refused(
        leadRole === COLLEGE_LEAD_ROLE.ASSISTANT
          ? '只有校级管理员及以上或本院学院体育部长可以管理授权'
          : '只有校级管理员及以上可以任命学院体育部长',
      );
    }

    let finalScopes = requestedScopes || ['meet'];
    if (!isAdmin) {
      if (leadRole !== COLLEGE_LEAD_ROLE.ASSISTANT) {
        return refused('只有校级管理员及以上可以任命学院体育部长');
      }
      if (user.value === fresh.actorId) {
        return refused('不能修改自己的授权');
      }
      const actorScopes = normalizeCollegeLeadScopes(actorLead.scopes) || ['meet'];
      if (!hasExplicitScopes) {
        finalScopes = actorScopes.slice();
      } else if (!isScopeSubset(requestedScopes, actorScopes)) {
        return refused('不能授予超出本人范围的权限');
      }
    }

    // 同一集合所有点读必须先于首次写入
    const fenceDoc = await tx.sportsMeetCollegeLeads.getById(fenceKey);
    const newKey = meetCollegeLeadKey(fresh.schoolId, college.value, user.value);
    const legacyKey = meetCollegeLeadKey(fresh.schoolId, college.value);
    const currentNew = await tx.sportsMeetCollegeLeads.getById(newKey);
    const currentLegacy = await tx.sportsMeetCollegeLeads.getById(legacyKey);

    const depToRevoke = [];
    for (const dep of preDepAssistants) {
      const freshDep = await tx.sportsMeetCollegeLeads.getById(dep._id);
      if (freshDep && isLeadDoc(freshDep) && freshDep.status === MEET_COLLEGE_LEAD_STATUS.ACTIVE
        && freshDep.appointedBy === user.value) {
        depToRevoke.push({ key: dep._id, doc: freshDep });
      }
    }
    const transfersToCancel = [];
    const incomingFromLeads = new Map();
    for (const tr of prePendingTransfers) {
      const freshTr = await tx.sportsMeetCollegeLeads.getById(tr._id);
      if (freshTr && freshTr.kind === 'transfer' && freshTr.status === MEET_TRANSFER_STATUS.PENDING
        && (freshTr.fromUserId === user.value || freshTr.toUserId === user.value)) {
        transfersToCancel.push({ key: tr._id, doc: freshTr });
        if (freshTr.toUserId === user.value && freshTr.fromUserId) {
          const fkNew = meetCollegeLeadKey(fresh.schoolId, college.value, freshTr.fromUserId);
          if (!incomingFromLeads.has(fkNew)) {
            incomingFromLeads.set(fkNew, await tx.sportsMeetCollegeLeads.getById(fkNew));
          }
        }
      }
    }

    if (Number((fenceDoc && fenceDoc.revision) || 0) !== preFenceRev) {
      return refused('该学院授权名单已变化，请刷新后重试');
    }

    const collegeDoc = await tx.colleges.getById(collegeKey(fresh.schoolId, college.value));
    if (!collegeDoc || collegeDoc.schoolId !== fresh.schoolId || collegeDoc.status !== 'active') {
      return refused('学院不存在或已停用');
    }

    const member = await tx.schoolMembers.getById(schoolMemberKey(user.value, fresh.schoolId));
    if (!member || member.status !== SCHOOL_MEMBER_STATUS.ACTIVE || member.collegeId !== college.value) {
      return refused('该成员不是本学院在册会员，请先完善其学院归属');
    }

    const account = await tx.users.getById(user.value);
    if (!account || account.platformStatus !== PLATFORM_STATUS.ACTIVE || account.primarySchoolId !== fresh.schoolId) {
      return refused('该账号不可用或不属于本校');
    }

    const legacyMatchesTarget = isLegacyMatch(currentLegacy, fresh.schoolId, college.value, user.value);
    const newIsActive = Boolean(isLeadDoc(currentNew) && isActiveCollegeLead(currentNew));
    const existingActive = newIsActive ? currentNew : (legacyMatchesTarget ? currentLegacy : null);
    const existingRole = existingActive
      ? (normalizeCollegeLeadRole(existingActive.leadRole) || COLLEGE_LEAD_ROLE.DIRECTOR)
      : null;

    if (!isAdmin && existingRole === COLLEGE_LEAD_ROLE.DIRECTOR) {
      return refused('学院体育部长只能由校级管理员调整');
    }
    if (!isAdmin && existingActive && existingRole === COLLEGE_LEAD_ROLE.ASSISTANT) {
      if (!existingActive.appointedBy) {
        return refused('该协管由校级管理员任命，只能由校级管理员调整');
      }
      if (existingActive.appointedBy !== fresh.actorId && collegeDirs.has(existingActive.appointedBy)) {
        return refused('该协管由其他部长任命，不能修改');
      }
    }

    const existingScopes = existingActive
      ? (normalizeCollegeLeadScopes(existingActive.scopes) || ['meet'])
      : null;
    const demotingDirector = Boolean(
      isAdmin && existingRole === COLLEGE_LEAD_ROLE.DIRECTOR && leadRole === COLLEGE_LEAD_ROLE.ASSISTANT,
    );

    if (existingActive && newIsActive) {
      const roleUnchanged = existingRole === leadRole;
      const scopesUnchanged = !hasExplicitScopes || sameArray(existingScopes, finalScopes);
      if (roleUnchanged && scopesUnchanged) {
        return ok({ lead: summaryOf(existingActive), created: false, message: '' });
      }
    }

    if (leadRole === COLLEGE_LEAD_ROLE.DIRECTOR && !activeDirectorIds.has(user.value)) {
      if (activeDirectorIds.size >= COLLEGE_DIRECTOR_MAX) {
        return refused(`该学院体育部长已达 ${COLLEGE_DIRECTOR_MAX} 人上限`);
      }
    }
    if (leadRole === COLLEGE_LEAD_ROLE.ASSISTANT && !activeAssistantIds.has(user.value)) {
      if (activeAssistantIds.size >= COLLEGE_ASSISTANT_MAX) {
        return refused(`该学院协管已达 ${COLLEGE_ASSISTANT_MAX} 人上限`);
      }
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const nextScopes = (existingActive && !hasExplicitScopes && isAdmin)
      ? existingScopes
      : finalScopes;
    const appointedBy = leadRole === COLLEGE_LEAD_ROLE.ASSISTANT
      ? (isAdmin ? '' : fresh.actorId)
      : '';

    const doc = {
      schoolId: fresh.schoolId,
      collegeId: college.value,
      userId: user.value,
      leadRole,
      appointedBy,
      outgoingTransferTo: demotingDirector ? '' : ((existingActive && existingActive.outgoingTransferTo) || ''),
      status: MEET_COLLEGE_LEAD_STATUS.ACTIVE,
      scopes: nextScopes,
      grantedBy: existingActive ? (existingActive.grantedBy || fresh.actorId) : fresh.actorId,
      grantedAt: existingActive ? (existingActive.grantedAt || now) : now,
      updatedAt: now,
      revokedBy: '',
      revokedAt: '',
      ruleVersion: 'meet-lead-v2',
    };

    await tx.users.set(user.value, { ...account, meetRoleRevision: Number(account.meetRoleRevision || 0) + 1 });
    await tx.sportsMeetCollegeLeads.set(newKey, doc);
    if (legacyMatchesTarget) {
      await tx.sportsMeetCollegeLeads.set(legacyKey, {
        ...currentLegacy,
        status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
        migratedTo: newKey,
        revokedBy: fresh.actorId,
        revokedAt: now,
        updatedAt: now,
      });
    }
    let revokedAssistantCount = 0;
    if (demotingDirector) {
      for (const { key, doc: dep } of depToRevoke) {
        await tx.sportsMeetCollegeLeads.set(key, {
          ...dep,
          status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
          revokedReason: 'appointer_lost_director',
          revokedBy: fresh.actorId,
          revokedAt: now,
          updatedAt: now,
        });
        revokedAssistantCount += 1;
      }
    }
    const promotingOrDemotingDirector = Boolean(
      isAdmin && (leadRole === COLLEGE_LEAD_ROLE.DIRECTOR || demotingDirector),
    );
    if (promotingOrDemotingDirector) {
      for (const { key, doc: tr } of transfersToCancel) {
        const shouldCancel = (demotingDirector && tr.fromUserId === user.value) || tr.toUserId === user.value;
        if (!shouldCancel) continue;
        await tx.sportsMeetCollegeLeads.set(key, {
          ...tr,
          status: MEET_TRANSFER_STATUS.CANCELED,
          respondedAt: now,
          updatedAt: now,
        });
        if (tr.toUserId === user.value && tr.fromUserId) {
          const fkNew = meetCollegeLeadKey(fresh.schoolId, college.value, tr.fromUserId);
          const fromNewDoc = incomingFromLeads.get(fkNew);
          if (isLeadDoc(fromNewDoc) && fromNewDoc.outgoingTransferTo === user.value) {
            await tx.sportsMeetCollegeLeads.set(fkNew, { ...fromNewDoc, outgoingTransferTo: '', updatedAt: now });
          } else if (isLegacyMatch(currentLegacy, fresh.schoolId, college.value, tr.fromUserId)
            && currentLegacy.outgoingTransferTo === user.value) {
            await tx.sportsMeetCollegeLeads.set(legacyKey, { ...currentLegacy, outgoingTransferTo: '', updatedAt: now });
          }
        }
      }
    }
    await tx.sportsMeetCollegeLeads.set(fenceKey, {
      kind: 'counter',
      schoolId: fresh.schoolId,
      collegeId: college.value,
      revision: preFenceRev + 1,
      updatedAt: now,
    });

    const created = !existingActive;
    return ok({ lead: summaryOf(doc), created, updated: !created, revokedAssistantCount, message: '' });
  });
}

/**
 * 撤销学院体育部长 / 学院协管。
 * 撤销部长时，级联注销其任命的所有协管并取消其未完成的交接单。
 */
async function revokeMeetCollegeLead(payload = {}, ctx) {
  if (!ctx.actorId) return refused('请先登录');
  const college = idOf(payload.collegeId, '学院');
  if (!college.ok) return refused(college.message);

  let targetUserId = '';
  if (payload.userId !== undefined && payload.userId !== null && String(payload.userId).trim() !== '') {
    const parsed = userIdOf(payload.userId, '成员');
    if (!parsed.ok) return refused(parsed.message);
    targetUserId = parsed.value;
  }

  const fenceKey = meetCollegeLeadFenceKey(ctx.schoolId, college.value);
  const [allLeads, preFence] = await Promise.all([
    ctx.repo.sportsMeetCollegeLeads.listBySchool(ctx.schoolId),
    ctx.repo.sportsMeetCollegeLeads.getById(fenceKey),
  ]);
  const preFenceRev = Number((preFence && preFence.revision) || 0);
  const directorMap = activeDirectorIdsByCollege(allLeads, ctx.schoolId);
  const collegeDirs = directorMap.get(college.value) || new Set();
  if (!targetUserId) {
    const active = dedupeActiveLeads(allLeads, ctx.schoolId, college.value);
    if (active.length === 1) {
      targetUserId = active[0].userId;
    } else if (active.length > 1) {
      return refused('该学院有多名任职人员，请指定要撤销的成员');
    }
  }
  const preDepAssistants = targetUserId
    ? collectDependentAssistants(allLeads, ctx.schoolId, college.value, targetUserId)
    : [];
  const prePendingTransfers = targetUserId
    ? (allLeads || []).filter((doc) => doc
      && doc.kind === 'transfer'
      && doc.schoolId === ctx.schoolId
      && doc.collegeId === college.value
      && doc.status === MEET_TRANSFER_STATUS.PENDING
      && (doc.fromUserId === targetUserId || doc.toUserId === targetUserId))
    : [];

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const isAdmin = isSchoolOrPlatformAdmin(fresh);

    const actorLead = isAdmin
      ? null
      : await findCollegeLeadDoc(tx.sportsMeetCollegeLeads, fresh.schoolId, college.value, fresh.actorId);
    const isDirector = !isAdmin && isActiveCollegeDirector(fresh, actorLead, college.value);

    if (!isAdmin && !isDirector) {
      return refused('只有校级管理员及以上或本院学院体育部长可以撤销授权');
    }

    // 同一集合点读全部前置
    const fenceDoc = await tx.sportsMeetCollegeLeads.getById(fenceKey);
    const legacyKey = meetCollegeLeadKey(fresh.schoolId, college.value);
    const newKey = targetUserId ? meetCollegeLeadKey(fresh.schoolId, college.value, targetUserId) : '';
    const currentNew = newKey ? await tx.sportsMeetCollegeLeads.getById(newKey) : null;
    const currentLegacy = await tx.sportsMeetCollegeLeads.getById(legacyKey);

    const depToRevoke = [];
    for (const dep of preDepAssistants) {
      const freshDep = await tx.sportsMeetCollegeLeads.getById(dep._id);
      if (freshDep && isLeadDoc(freshDep) && freshDep.status === MEET_COLLEGE_LEAD_STATUS.ACTIVE
        && freshDep.appointedBy === targetUserId) {
        depToRevoke.push({ key: dep._id, doc: freshDep });
      }
    }
    const transfersToCancel = [];
    const incomingFromLeads = new Map();
    for (const tr of prePendingTransfers) {
      const freshTr = await tx.sportsMeetCollegeLeads.getById(tr._id);
      if (freshTr && freshTr.kind === 'transfer' && freshTr.status === MEET_TRANSFER_STATUS.PENDING) {
        transfersToCancel.push({ key: tr._id, doc: freshTr });
        if (freshTr.toUserId === targetUserId && freshTr.fromUserId) {
          const fkNew = meetCollegeLeadKey(fresh.schoolId, college.value, freshTr.fromUserId);
          const fkLegacy = meetCollegeLeadKey(fresh.schoolId, college.value);
          if (!incomingFromLeads.has(fkNew)) incomingFromLeads.set(fkNew, await tx.sportsMeetCollegeLeads.getById(fkNew));
          if (!incomingFromLeads.has(fkLegacy)) incomingFromLeads.set(fkLegacy, await tx.sportsMeetCollegeLeads.getById(fkLegacy));
        }
      }
    }

    if (Number((fenceDoc && fenceDoc.revision) || 0) !== preFenceRev) {
      return refused('该学院授权名单已变化，请刷新后重试');
    }

    if (!targetUserId) {
      if (!isLeadDoc(currentLegacy) || currentLegacy.schoolId !== fresh.schoolId) {
        return refused('该学院没有任职记录');
      }
      return refused('该学院当前没有在任的学院部长');
    }

    const newMatches = Boolean(
      isLeadDoc(currentNew) && currentNew.schoolId === fresh.schoolId
      && currentNew.collegeId === college.value && currentNew.userId === targetUserId,
    );
    const legacyMatches = Boolean(
      isLeadDoc(currentLegacy) && currentLegacy.schoolId === fresh.schoolId
      && currentLegacy.collegeId === college.value && currentLegacy.userId === targetUserId,
    );
    if (!newMatches && !legacyMatches) return refused('该成员没有任职记录');

    const newActive = newMatches && isActiveCollegeLead(currentNew);
    const legacyActive = legacyMatches && isActiveCollegeLead(currentLegacy);
    if (!newActive && !legacyActive) return refused('该成员当前没有在任授权');

    const targetDoc = newActive ? currentNew : currentLegacy;
    const targetRole = normalizeCollegeLeadRole(targetDoc.leadRole) || COLLEGE_LEAD_ROLE.DIRECTOR;
    if (!isAdmin) {
      if (targetUserId === fresh.actorId) return refused('不能撤销自己的授权');
      if (targetRole !== COLLEGE_LEAD_ROLE.ASSISTANT) {
        return refused('学院体育部长只能由校级管理员撤销');
      }
      if (!targetDoc.appointedBy) {
        return refused('该协管由校级管理员任命，只能由校级管理员撤销');
      }
      if (targetDoc.appointedBy !== fresh.actorId && collegeDirs.has(targetDoc.appointedBy)) {
        return refused('只能撤销自己任命的协管');
      }
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const revokedNew = newActive
      ? {
        ...currentNew,
        status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
        outgoingTransferTo: '',
        revokedBy: fresh.actorId,
        revokedAt: now,
        updatedAt: now,
      }
      : null;
    const revokedLegacy = legacyActive
      ? {
        ...currentLegacy,
        status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
        outgoingTransferTo: '',
        revokedBy: fresh.actorId,
        revokedAt: now,
        updatedAt: now,
      }
      : null;

    if (revokedNew) await tx.sportsMeetCollegeLeads.set(newKey, revokedNew);
    if (revokedLegacy) await tx.sportsMeetCollegeLeads.set(legacyKey, revokedLegacy);
    let revokedAssistantCount = 0;
    if (targetRole === COLLEGE_LEAD_ROLE.DIRECTOR) {
      for (const { key, doc: dep } of depToRevoke) {
        await tx.sportsMeetCollegeLeads.set(key, {
          ...dep,
          status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
          revokedReason: 'appointer_lost_director',
          revokedBy: fresh.actorId,
          revokedAt: now,
          updatedAt: now,
        });
        revokedAssistantCount += 1;
      }
    }
    for (const { key, doc: tr } of transfersToCancel) {
      await tx.sportsMeetCollegeLeads.set(key, {
        ...tr,
        status: MEET_TRANSFER_STATUS.CANCELED,
        respondedAt: now,
        updatedAt: now,
      });
      if (tr.toUserId === targetUserId && tr.fromUserId && tr.fromUserId !== targetUserId) {
        const fkNew = meetCollegeLeadKey(fresh.schoolId, college.value, tr.fromUserId);
        const fkLegacy = meetCollegeLeadKey(fresh.schoolId, college.value);
        const newDoc = incomingFromLeads.get(fkNew);
        const legDoc = incomingFromLeads.get(fkLegacy);
        if (isLeadDoc(newDoc) && newDoc.outgoingTransferTo === targetUserId) {
          await tx.sportsMeetCollegeLeads.set(fkNew, { ...newDoc, outgoingTransferTo: '', updatedAt: now });
        }
        if (isLegacyMatch(legDoc, fresh.schoolId, college.value, tr.fromUserId)
          && legDoc.outgoingTransferTo === targetUserId) {
          await tx.sportsMeetCollegeLeads.set(fkLegacy, { ...legDoc, outgoingTransferTo: '', updatedAt: now });
        }
      }
    }
    await tx.sportsMeetCollegeLeads.set(fenceKey, {
      kind: 'counter',
      schoolId: fresh.schoolId,
      collegeId: college.value,
      revision: preFenceRev + 1,
      updatedAt: now,
    });

    return ok({ lead: summaryOf(revokedNew || revokedLegacy), revokedAssistantCount, message: '' });
  });
}

/**
 * 部长发起交接（第 1 步，必须传 confirmed: true）。
 * 三道拦截：① 不能传给自己；② 不能传给已经是本院部长的人；③ 不能两人同时传给同一个人。
 */
async function requestMeetCollegeDirectorTransfer(payload = {}, ctx) {
  if (!ctx.actorId) return refused('请先登录');
  if (payload.confirmed !== true) {
    return refused(`请先确认交接提醒：${DIRECTOR_TRANSFER_WARNING}`, { warning: DIRECTOR_TRANSFER_WARNING });
  }
  const toUser = userIdOf(payload.toUserId, '接任人');
  if (!toUser.ok) return refused(toUser.message);
  if (toUser.value === ctx.actorId) return refused('不能将部长位置传给自己');

  const rawCollegeId = String((payload.collegeId || (ctx.schoolMember && ctx.schoolMember.collegeId)) || '').trim();
  const college = idOf(rawCollegeId, '学院');
  if (!college.ok) return refused(college.message);

  const fenceKey = meetCollegeLeadFenceKey(ctx.schoolId, college.value);
  const preFence = await ctx.repo.sportsMeetCollegeLeads.getById(fenceKey);
  const preFenceRev = Number((preFence && preFence.revision) || 0);

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const collegeId = college.value;
    const fromUserId = fresh.actorId;
    const toUserId = toUser.value;

    const actorNewKey = meetCollegeLeadKey(fresh.schoolId, collegeId, fromUserId);
    const legacyKey = meetCollegeLeadKey(fresh.schoolId, collegeId);
    const targetNewKey = meetCollegeLeadKey(fresh.schoolId, collegeId, toUserId);
    const transferKey = meetCollegeTransferKey(fresh.schoolId, collegeId, toUserId);

    // 同一集合点读全部前置
    const fenceDoc = await tx.sportsMeetCollegeLeads.getById(fenceKey);
    const actorNew = await tx.sportsMeetCollegeLeads.getById(actorNewKey);
    const currentLegacy = await tx.sportsMeetCollegeLeads.getById(legacyKey);
    const targetNew = await tx.sportsMeetCollegeLeads.getById(targetNewKey);
    const existingTransfer = await tx.sportsMeetCollegeLeads.getById(transferKey);
    const actorLegacyMatches = isLegacyMatch(currentLegacy, fresh.schoolId, collegeId, fromUserId);
    const actorKey = (isLeadDoc(actorNew) && isActiveCollegeLead(actorNew)) ? actorNewKey : (actorLegacyMatches ? legacyKey : '');
    const actorDoc = actorKey === actorNewKey ? actorNew : (actorKey === legacyKey ? currentLegacy : null);
    const otherOut = actorDoc && actorDoc.outgoingTransferTo && actorDoc.outgoingTransferTo !== toUserId
      ? await tx.sportsMeetCollegeLeads.getById(meetCollegeTransferKey(fresh.schoolId, collegeId, actorDoc.outgoingTransferTo))
      : null;
    const existingFromNew = existingTransfer && existingTransfer.kind === 'transfer'
      && existingTransfer.status === MEET_TRANSFER_STATUS.PENDING
      && existingTransfer.fromUserId && existingTransfer.fromUserId !== fromUserId
      ? await tx.sportsMeetCollegeLeads.getById(meetCollegeLeadKey(fresh.schoolId, collegeId, existingTransfer.fromUserId))
      : null;

    if (Number((fenceDoc && fenceDoc.revision) || 0) !== preFenceRev) {
      return refused('该学院授权名单已变化，请刷新后重试');
    }

    if (!isActiveCollegeDirector(fresh, actorDoc, collegeId)) {
      return refused('只有本院在任学院体育部长可以发起交接');
    }

    if (otherOut && otherOut.kind === 'transfer' && otherOut.status === MEET_TRANSFER_STATUS.PENDING
      && otherOut.fromUserId === fromUserId) {
      return refused('你已有待确认的交接申请，请先撤回后再向其他人发起');
    }

    // 检查目标人学籍
    const targetMember = await tx.schoolMembers.getById(schoolMemberKey(toUserId, fresh.schoolId));
    if (!targetMember || targetMember.status !== SCHOOL_MEMBER_STATUS.ACTIVE || targetMember.collegeId !== collegeId) {
      return refused('接任人不是本学院在册会员');
    }
    const targetAccount = await tx.users.getById(toUserId);
    if (!targetAccount || targetAccount.platformStatus !== PLATFORM_STATUS.ACTIVE || targetAccount.primarySchoolId !== fresh.schoolId) {
      return refused('接任人账号不可用或不属于本校');
    }

    // 拦传给已经是本院部长的人
    const targetLegacyMatches = isLegacyMatch(currentLegacy, fresh.schoolId, collegeId, toUserId);
    const targetDoc = (isLeadDoc(targetNew) && isActiveCollegeLead(targetNew))
      ? targetNew
      : (targetLegacyMatches ? currentLegacy : null);
    if (isCollegeDirector(targetDoc)) {
      return refused('对方已经是本院学院体育部长，不能重复交接');
    }

    // 拦重复/抢单传给同一个人（原发起人已卸任则允许覆盖陈旧交接单）
    if (existingTransfer && existingTransfer.kind === 'transfer'
      && existingTransfer.status === MEET_TRANSFER_STATUS.PENDING) {
      if (existingTransfer.fromUserId === fromUserId) {
        return ok({ transfer: transferSummaryOf(existingTransfer), created: false, message: '' });
      }
      const existingFromLegacy = isLegacyMatch(currentLegacy, fresh.schoolId, collegeId, existingTransfer.fromUserId)
        ? currentLegacy : null;
      const existingFromDoc = (isLeadDoc(existingFromNew) && isActiveCollegeLead(existingFromNew))
        ? existingFromNew : existingFromLegacy;
      if (isCollegeDirector(existingFromDoc)) {
        return refused('该成员已有待确认的部长交接申请，不能重复传位给同一个人');
      }
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const scopes = normalizeCollegeLeadScopes(actorDoc.scopes) || ['meet'];
    const transferDoc = {
      kind: 'transfer',
      schoolId: fresh.schoolId,
      collegeId,
      fromUserId,
      toUserId,
      status: MEET_TRANSFER_STATUS.PENDING,
      scopes,
      warning: DIRECTOR_TRANSFER_WARNING,
      createdAt: now,
      updatedAt: now,
      respondedAt: '',
    };

    await tx.sportsMeetCollegeLeads.set(transferKey, transferDoc);
    await tx.sportsMeetCollegeLeads.set(actorKey, {
      ...actorDoc,
      outgoingTransferTo: toUserId,
      updatedAt: now,
    });
    await tx.sportsMeetCollegeLeads.set(fenceKey, {
      kind: 'counter',
      schoolId: fresh.schoolId,
      collegeId,
      revision: preFenceRev + 1,
      updatedAt: now,
    });

    return ok({ transfer: transferSummaryOf(transferDoc), created: true, warning: DIRECTOR_TRANSFER_WARNING, message: '' });
  });
}

/**
 * 接收方回应部长交接（第 2 步）：
 * - decision === 'accept' 时必须传 confirmed: true，事务内原子完成卸任+接任+级联注销协管；
 * - decision === 'reject' 时仅结束交接单，原部长与协管均保持不变。
 */
async function respondMeetCollegeDirectorTransfer(payload = {}, ctx) {
  if (!ctx.actorId) return refused('请先登录');
  const decision = String(payload.decision || '').trim();
  if (decision !== 'accept' && decision !== 'reject') {
    return refused('请选择同意接任或拒绝');
  }
  if (decision === 'accept' && payload.confirmed !== true) {
    return refused(`接任前请先确认提醒：${DIRECTOR_TRANSFER_WARNING}`, { warning: DIRECTOR_TRANSFER_WARNING });
  }
  const rawCollegeId = String((payload.collegeId || (ctx.schoolMember && ctx.schoolMember.collegeId)) || '').trim();
  const college = idOf(rawCollegeId, '学院');
  if (!college.ok) return refused(college.message);

  const fenceKey = meetCollegeLeadFenceKey(ctx.schoolId, college.value);
  const transferKey = meetCollegeTransferKey(ctx.schoolId, college.value, ctx.actorId);
  const [allLeads, preFence, preTransfer] = await Promise.all([
    ctx.repo.sportsMeetCollegeLeads.listBySchool(ctx.schoolId),
    ctx.repo.sportsMeetCollegeLeads.getById(fenceKey),
    ctx.repo.sportsMeetCollegeLeads.getById(transferKey),
  ]);
  const preFenceRev = Number((preFence && preFence.revision) || 0);
  const preDepAssistants = (decision === 'accept' && preTransfer && preTransfer.fromUserId)
    ? collectDependentAssistants(allLeads, ctx.schoolId, college.value, preTransfer.fromUserId, ctx.actorId)
    : [];

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const collegeId = college.value;
    const toUserId = fresh.actorId;
    const legacyKey = meetCollegeLeadKey(fresh.schoolId, collegeId);
    const toNewKey = meetCollegeLeadKey(fresh.schoolId, collegeId, toUserId);

    // 同一集合点读全部前置
    const fenceDoc = await tx.sportsMeetCollegeLeads.getById(fenceKey);
    const transferDoc = await tx.sportsMeetCollegeLeads.getById(transferKey);
    const currentLegacy = await tx.sportsMeetCollegeLeads.getById(legacyKey);
    const toNew = await tx.sportsMeetCollegeLeads.getById(toNewKey);

    if (!transferDoc || transferDoc.kind !== 'transfer'
      || transferDoc.schoolId !== fresh.schoolId || transferDoc.toUserId !== toUserId
      || transferDoc.status !== MEET_TRANSFER_STATUS.PENDING) {
      return refused('没有待确认的部长交接邀请');
    }

    const fromUserId = transferDoc.fromUserId;
    const fromNewKey = meetCollegeLeadKey(fresh.schoolId, collegeId, fromUserId);
    const fromNew = await tx.sportsMeetCollegeLeads.getById(fromNewKey);

    const depToRevoke = [];
    for (const dep of preDepAssistants) {
      const freshDep = await tx.sportsMeetCollegeLeads.getById(dep._id);
      if (freshDep && isLeadDoc(freshDep) && freshDep.status === MEET_COLLEGE_LEAD_STATUS.ACTIVE
        && freshDep.appointedBy === fromUserId && freshDep.userId !== toUserId) {
        depToRevoke.push({ key: dep._id, doc: freshDep });
      }
    }

    if (Number((fenceDoc && fenceDoc.revision) || 0) !== preFenceRev) {
      return refused('该学院授权名单已变化，请刷新后重试');
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const fromLegacyMatches = isLegacyMatch(currentLegacy, fresh.schoolId, collegeId, fromUserId);
    const fromNewActive = isLeadDoc(fromNew) && isActiveCollegeLead(fromNew);
    const fromDoc = fromNewActive ? fromNew : (fromLegacyMatches ? currentLegacy : null);

    if (decision === 'reject') {
      const nextTransfer = {
        ...transferDoc,
        status: MEET_TRANSFER_STATUS.REJECTED,
        respondedAt: now,
        updatedAt: now,
      };
      await tx.sportsMeetCollegeLeads.set(transferKey, nextTransfer);
      if (fromNewActive && fromNew.outgoingTransferTo === toUserId) {
        await tx.sportsMeetCollegeLeads.set(fromNewKey, { ...fromNew, outgoingTransferTo: '', updatedAt: now });
      }
      if (fromLegacyMatches && currentLegacy.outgoingTransferTo === toUserId) {
        await tx.sportsMeetCollegeLeads.set(legacyKey, { ...currentLegacy, outgoingTransferTo: '', updatedAt: now });
      }
      await tx.sportsMeetCollegeLeads.set(fenceKey, {
        kind: 'counter',
        schoolId: fresh.schoolId,
        collegeId,
        revision: preFenceRev + 1,
        updatedAt: now,
      });
      return ok({ transfer: transferSummaryOf(nextTransfer), lead: null, revokedAssistantCount: 0, message: '' });
    }

    if (!isCollegeDirector(fromDoc)) {
      await tx.sportsMeetCollegeLeads.set(transferKey, {
        ...transferDoc,
        status: MEET_TRANSFER_STATUS.CANCELED,
        respondedAt: now,
        updatedAt: now,
      });
      await tx.sportsMeetCollegeLeads.set(fenceKey, {
        kind: 'counter',
        schoolId: fresh.schoolId,
        collegeId,
        revision: preFenceRev + 1,
        updatedAt: now,
      });
      return refused('原部长已不在任，本次交接已自动取消');
    }

    const toMember = await tx.schoolMembers.getById(schoolMemberKey(toUserId, fresh.schoolId));
    if (!toMember || toMember.status !== SCHOOL_MEMBER_STATUS.ACTIVE || toMember.collegeId !== collegeId) {
      return refused('你当前不是本学院在册会员，无法接任');
    }
    const toAccount = await tx.users.getById(toUserId);
    if (!toAccount || toAccount.platformStatus !== PLATFORM_STATUS.ACTIVE || toAccount.primarySchoolId !== fresh.schoolId) {
      return refused('账号不可用或不属于本校，无法接任');
    }
    const toLegacyMatches = isLegacyMatch(currentLegacy, fresh.schoolId, collegeId, toUserId);
    const toCurrent = (isLeadDoc(toNew) && isActiveCollegeLead(toNew))
      ? toNew
      : (toLegacyMatches ? currentLegacy : null);
    if (isCollegeDirector(toCurrent)) {
      return refused('你已经是本院学院体育部长，无需重复接任');
    }

    const inheritedScopes = normalizeCollegeLeadScopes(fromDoc.scopes) || ['meet'];
    const newDirectorDoc = {
      schoolId: fresh.schoolId,
      collegeId,
      userId: toUserId,
      leadRole: COLLEGE_LEAD_ROLE.DIRECTOR,
      appointedBy: '',
      outgoingTransferTo: '',
      transferredFrom: fromUserId,
      status: MEET_COLLEGE_LEAD_STATUS.ACTIVE,
      scopes: inheritedScopes,
      grantedBy: fromUserId,
      grantedAt: now,
      updatedAt: now,
      revokedBy: '',
      revokedAt: '',
      ruleVersion: 'meet-lead-v2',
    };
    const nextTransfer = {
      ...transferDoc,
      status: MEET_TRANSFER_STATUS.ACCEPTED,
      scopes: inheritedScopes,
      respondedAt: now,
      updatedAt: now,
    };

    await tx.users.set(toUserId, { ...toAccount, meetRoleRevision: Number(toAccount.meetRoleRevision || 0) + 1 });
    if (fromNewActive) {
      await tx.sportsMeetCollegeLeads.set(fromNewKey, {
        ...fromNew,
        status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
        outgoingTransferTo: '',
        transferredTo: toUserId,
        revokedReason: 'director_transferred',
        revokedBy: toUserId,
        revokedAt: now,
        updatedAt: now,
      });
    }
    if (fromLegacyMatches) {
      await tx.sportsMeetCollegeLeads.set(legacyKey, {
        ...currentLegacy,
        status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
        outgoingTransferTo: '',
        transferredTo: toUserId,
        revokedReason: 'director_transferred',
        revokedBy: toUserId,
        revokedAt: now,
        updatedAt: now,
      });
    }
    await tx.sportsMeetCollegeLeads.set(toNewKey, newDirectorDoc);
    if (toLegacyMatches && !fromLegacyMatches) {
      await tx.sportsMeetCollegeLeads.set(legacyKey, {
        ...currentLegacy,
        status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
        migratedTo: toNewKey,
        revokedBy: toUserId,
        revokedAt: now,
        updatedAt: now,
      });
    }

    let revokedAssistantCount = 0;
    for (const { key, doc: dep } of depToRevoke) {
      await tx.sportsMeetCollegeLeads.set(key, {
        ...dep,
        status: MEET_COLLEGE_LEAD_STATUS.REVOKED,
        revokedReason: 'appointer_lost_director',
        revokedBy: fromUserId,
        revokedAt: now,
        updatedAt: now,
      });
      revokedAssistantCount += 1;
    }

    await tx.sportsMeetCollegeLeads.set(transferKey, nextTransfer);
    await tx.sportsMeetCollegeLeads.set(fenceKey, {
      kind: 'counter',
      schoolId: fresh.schoolId,
      collegeId,
      revision: preFenceRev + 1,
      updatedAt: now,
    });

    return ok({
      transfer: transferSummaryOf(nextTransfer),
      lead: summaryOf(newDirectorDoc),
      revokedAssistantCount,
      message: '',
    });
  });
}

/** 发起方本人或校级管理员撤回待确认交接单。 */
async function cancelMeetCollegeDirectorTransfer(payload = {}, ctx) {
  if (!ctx.actorId) return refused('请先登录');
  const rawCollegeId = String((payload.collegeId || (ctx.schoolMember && ctx.schoolMember.collegeId)) || '').trim();
  const college = idOf(rawCollegeId, '学院');
  if (!college.ok) return refused(college.message);
  const toUser = userIdOf(payload.toUserId, '接任人');
  if (!toUser.ok) return refused(toUser.message);

  const fenceKey = meetCollegeLeadFenceKey(ctx.schoolId, college.value);
  const transferKey = meetCollegeTransferKey(ctx.schoolId, college.value, toUser.value);
  const preFence = await ctx.repo.sportsMeetCollegeLeads.getById(fenceKey);
  const preFenceRev = Number((preFence && preFence.revision) || 0);

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const isAdmin = isSchoolOrPlatformAdmin(fresh);
    const collegeId = college.value;
    const legacyKey = meetCollegeLeadKey(fresh.schoolId, collegeId);

    const fenceDoc = await tx.sportsMeetCollegeLeads.getById(fenceKey);
    const transferDoc = await tx.sportsMeetCollegeLeads.getById(transferKey);
    if (!transferDoc || transferDoc.kind !== 'transfer' || transferDoc.schoolId !== fresh.schoolId
      || transferDoc.status !== MEET_TRANSFER_STATUS.PENDING) {
      return refused('没有待撤回的交接申请');
    }
    if (!isAdmin && transferDoc.fromUserId !== fresh.actorId) {
      return refused('只有发起人或校级管理员可以撤回交接申请');
    }

    const fromNewKey = meetCollegeLeadKey(fresh.schoolId, collegeId, transferDoc.fromUserId);
    const fromNew = await tx.sportsMeetCollegeLeads.getById(fromNewKey);
    const currentLegacy = await tx.sportsMeetCollegeLeads.getById(legacyKey);

    if (Number((fenceDoc && fenceDoc.revision) || 0) !== preFenceRev) {
      return refused('该学院授权名单已变化，请刷新后重试');
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const nextTransfer = {
      ...transferDoc,
      status: MEET_TRANSFER_STATUS.CANCELED,
      respondedAt: now,
      updatedAt: now,
    };
    await tx.sportsMeetCollegeLeads.set(transferKey, nextTransfer);
    if (isLeadDoc(fromNew) && fromNew.outgoingTransferTo === toUser.value) {
      await tx.sportsMeetCollegeLeads.set(fromNewKey, { ...fromNew, outgoingTransferTo: '', updatedAt: now });
    }
    if (isLegacyMatch(currentLegacy, fresh.schoolId, collegeId, transferDoc.fromUserId)
      && currentLegacy.outgoingTransferTo === toUser.value) {
      await tx.sportsMeetCollegeLeads.set(legacyKey, { ...currentLegacy, outgoingTransferTo: '', updatedAt: now });
    }
    await tx.sportsMeetCollegeLeads.set(fenceKey, {
      kind: 'counter',
      schoolId: fresh.schoolId,
      collegeId,
      revision: preFenceRev + 1,
      updatedAt: now,
    });
    return ok({ transfer: transferSummaryOf(nextTransfer), message: '' });
  });
}

/** 学院部长与协管名单（自动过滤任命人已失效的协管）。 */
async function listMeetCollegeLeads(payload = {}, ctx) {
  const fresh = ctx && ctx.school
    ? ctx
    : await buildMeetContext({
      repo: ctx.repo, actorId: ctx.actorId,
      scope: { schoolId: ctx.schoolId, meetId: ctx.meetId }, now: ctx.now,
    });

  const isAdmin = isSchoolOrPlatformAdmin(fresh);
  let restrictCollegeId = '';
  const requestedCollege = String((payload && payload.collegeId) || '').trim();
  if (!isAdmin) {
    const ownCollege = fresh.schoolMember && fresh.schoolMember.collegeId ? fresh.schoolMember.collegeId : '';
    const ownLead = ownCollege
      ? await findCollegeLeadDoc(ctx.repo.sportsMeetCollegeLeads, fresh.schoolId, ownCollege, fresh.actorId, { parallel: true })
      : null;
    if (!isActiveCollegeDirector(fresh, ownLead, ownCollege)) {
      return refused('只有校级管理员及以上或本院学院体育部长可以查看授权名单');
    }
    if (requestedCollege && requestedCollege !== ownCollege) {
      return refused('只能查看本学院的授权名单');
    }
    restrictCollegeId = ownCollege;
  } else if (requestedCollege) {
    restrictCollegeId = requestedCollege;
  }

  const [leads, colleges] = await Promise.all([
    ctx.repo.sportsMeetCollegeLeads.listBySchool(fresh.schoolId),
    loadColleges(fresh),
  ]);
  const nameOf = new Map(colleges.map((doc) => [doc.collegeId, doc.name]));
  const roleWeight = { [COLLEGE_LEAD_ROLE.DIRECTOR]: 0, [COLLEGE_LEAD_ROLE.ASSISTANT]: 1 };
  const active = dedupeActiveLeads(leads, fresh.schoolId, restrictCollegeId)
    .sort((a, b) => compareCode(a.collegeId, b.collegeId)
      || (roleWeight[normalizeCollegeLeadRole(a.leadRole) || 'director'] ?? 9)
        - (roleWeight[normalizeCollegeLeadRole(b.leadRole) || 'director'] ?? 9)
      || compareCode(a.userId, b.userId));

  const total = active.length;
  const offset = Math.max(0, Number(payload.offset) || 0);
  const limit = Math.min(200, Math.max(1, Number(payload.limit) || 100));
  const pageRows = active.slice(offset, offset + limit);
  const userIds = [...new Set(pageRows.map((doc) => doc.userId).filter(Boolean))];
  const users = userIds.length ? await ctx.repo.users.listByIds(userIds) : [];
  const userById = new Map(users.map((u) => [u._id, u]));
  const items = pageRows.map((doc) => {
    const user = userById.get(doc.userId);
    return {
      ...summaryOf(doc),
      name: (user && (user.realName || user.nickName)) || doc.userId,
      collegeName: nameOf.get(doc.collegeId) || doc.collegeId,
    };
  });
  const hasMore = offset + pageRows.length < total;
  return ok({
    total, offset, limit, hasMore, nextOffset: hasMore ? offset + pageRows.length : null, items, message: '',
  });
}

/**
 * 我当前的学院授权与待处理部长交接邀请（O(1) 点读，无交接时零额外用户读）。
 */
async function getMyMeetCollegeLead(payload = {}, ctx) {
  if (!ctx.actorId) return ok({ collegeId: '', collegeName: '', lead: null, incomingTransfer: null, outgoingTransfer: null, message: '' });
  const fresh = ctx && ctx.school
    ? ctx
    : await buildMeetContext({
      repo: ctx.repo, actorId: ctx.actorId,
      scope: { schoolId: ctx.schoolId, meetId: ctx.meetId }, now: ctx.now,
    });
  if (!isLocalActiveMember(fresh)) {
    return ok({ collegeId: '', collegeName: '', lead: null, incomingTransfer: null, outgoingTransfer: null, message: '' });
  }
  const ownCollege = fresh.schoolMember && fresh.schoolMember.collegeId ? fresh.schoolMember.collegeId : '';
  if (!ownCollege) {
    return ok({ collegeId: '', collegeName: '', lead: null, incomingTransfer: null, outgoingTransfer: null, message: '' });
  }

  const [mine, rawIncoming] = await Promise.all([
    findCollegeLeadDoc(ctx.repo.sportsMeetCollegeLeads, fresh.schoolId, ownCollege, fresh.actorId, { parallel: true }),
    ctx.repo.sportsMeetCollegeLeads.getById(meetCollegeTransferKey(fresh.schoolId, ownCollege, fresh.actorId)),
  ]);
  const activeLead = isActiveCollegeLead(mine)
    && mine.schoolId === fresh.schoolId
    && mine.collegeId === ownCollege
    && mine.userId === fresh.actorId;

  let incomingDoc = null;
  if (rawIncoming && rawIncoming.kind === 'transfer'
    && rawIncoming.schoolId === fresh.schoolId
    && rawIncoming.toUserId === fresh.actorId
    && rawIncoming.status === MEET_TRANSFER_STATUS.PENDING) {
    const fromDoc = await findCollegeLeadDoc(
      ctx.repo.sportsMeetCollegeLeads, fresh.schoolId, ownCollege, rawIncoming.fromUserId, { parallel: true },
    );
    if (isCollegeDirector(fromDoc)) incomingDoc = rawIncoming;
  }

  let outgoingDoc = null;
  if (activeLead && mine.outgoingTransferTo) {
    const rawOut = await ctx.repo.sportsMeetCollegeLeads.getById(
      meetCollegeTransferKey(fresh.schoolId, ownCollege, mine.outgoingTransferTo),
    );
    if (rawOut && rawOut.kind === 'transfer'
      && rawOut.schoolId === fresh.schoolId
      && rawOut.fromUserId === fresh.actorId
      && rawOut.status === MEET_TRANSFER_STATUS.PENDING) {
      outgoingDoc = rawOut;
    }
  }

  if (!activeLead && !incomingDoc) {
    return ok({ collegeId: '', collegeName: '', lead: null, incomingTransfer: null, outgoingTransfer: null, message: '' });
  }

  const colleges = await loadColleges(fresh);
  const college = colleges.find((doc) => doc.collegeId === ownCollege);
  const collegeName = college ? college.name : ownCollege;

  const extraUserIds = [];
  if (incomingDoc && incomingDoc.fromUserId) extraUserIds.push(incomingDoc.fromUserId);
  if (outgoingDoc && outgoingDoc.toUserId) extraUserIds.push(outgoingDoc.toUserId);
  const extraUsers = extraUserIds.length ? await ctx.repo.users.listByIds([...new Set(extraUserIds)]) : [];
  const nameByUserId = new Map(extraUsers.map((u) => [u._id, u.realName || u.nickName || u._id]));

  const hasMeet = activeLead && canLeadCollegeMeet(fresh, mine, ownCollege);
  const summary = activeLead
    ? {
      ...summaryOf(mine),
      collegeName,
      canManageAssistants: isActiveCollegeDirector(fresh, mine, ownCollege),
    }
    : null;
  const incomingTransfer = incomingDoc
    ? transferSummaryOf(incomingDoc, {
      collegeName,
      fromName: nameByUserId.get(incomingDoc.fromUserId) || incomingDoc.fromUserId,
    })
    : null;
  const outgoingTransfer = outgoingDoc
    ? transferSummaryOf(outgoingDoc, {
      collegeName,
      toName: nameByUserId.get(outgoingDoc.toUserId) || outgoingDoc.toUserId,
    })
    : null;

  return ok({
    collegeId: hasMeet ? ownCollege : '',
    collegeName: hasMeet ? collegeName : '',
    lead: summary,
    incomingTransfer,
    outgoingTransfer,
    message: '',
  });
}

module.exports = {
  grantMeetCollegeLead,
  revokeMeetCollegeLead,
  requestMeetCollegeDirectorTransfer,
  respondMeetCollegeDirectorTransfer,
  cancelMeetCollegeDirectorTransfer,
  listMeetCollegeLeads,
  getMyMeetCollegeLead,
};
