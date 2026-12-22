/**
 * 校级协会与石榴籽杯项目配置管理（协议 2）
 * ============================================================
 * 统一管理每所学校的「常设协会 (kind=association)」与「仅石榴籽杯项目 (kind=cup_only)」。
 * 存储复用现有 `schoolAssociations` 集合（主键 `sa:<schoolId>:<association>`）。
 *
 * 【并发与缓存红线】
 * 严禁在云端将库内自定义项目写入进程级 `ASSOCIATIONS` 全局数组；
 * 运行时配置只在请求上下文 (`ctx.associationConfig`) 或响应 DTO 内流转。
 */

const {
  schoolAssociationKey, schoolKey, keyDigest, PLATFORM_STATUS,
} = require('../../shared/utils/school.js');
const { ASSOCIATION_STATUS } = require('../../shared/utils/constants.js');
const {
  builtinAssociations,
  getBuiltinAssociation,
  isValidAssociationId,
} = require('../../shared/associations/registry.js');
const {
  ASSOCIATION_KIND,
  CANDIDATE_SOURCE,
  MAX_CUSTOM_ASSOCIATIONS_PER_SCHOOL,
  isCustomAssociationId,
  validateCustomAssociationInput,
  resolveAssociationConfig,
} = require('../../shared/associations/custom.js');
const { freshMeetContext } = require('./meet-context.js');
const { isSchoolOrPlatformAdmin } = require('./meet-permission.js');
const { checkUgcContent } = require('./ugc-safety.js');

const ok = data => ({ ok: true, data });
const refused = (message, extra = {}) => ({ ok: false, message, ...extra });

const REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const iso = value => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

function summaryOf(config) {
  if (!config) return null;
  return {
    id: config.id,
    origin: config.origin || 'builtin',
    kind: config.kind || ASSOCIATION_KIND.ASSOCIATION,
    enableCup: config.enableCup !== false,
    candidateSource: config.candidateSource || CANDIDATE_SOURCE.MEMBERSHIP,
    engineType: config.engineType || '',
    sportType: config.sportType,
    teamSportFormat: config.teamSportFormat || '',
    defaultCollegeFormat: config.defaultCollegeFormat || 'single_elim',
    name: config.name,
    shortName: config.shortName,
    sportName: config.sportName,
    logoGlyph: config.logoGlyph,
    logoIcon: config.logoIcon || '',
    theme: { ...config.theme },
    themeVars: config.themeVars || '',
    capabilities: Array.isArray(config.capabilities) ? config.capabilities.slice() : [],
    teamConfig: config.teamConfig ? { ...config.teamConfig } : null,
    sortOrder: Number(config.sortOrder ?? 0),
    archived: Boolean(config.archived),
    status: config.status || ASSOCIATION_STATUS.ACTIVE,
  };
}

/**
 * 读取本校全部项目配置（内置 + 库内自定义），按 sortOrder 排序。
 * 兼容只提供 `getById` 的最小仓储桩。
 *
 * @param {Object} repo
 * @param {string} schoolId
 * @returns {Promise<{docsById: Map<string, Object>, configs: Array<Object>}>}
 */
async function loadSchoolAssociations(repo, schoolId) {
  const builtins = builtinAssociations();
  let rawDocs = [];
  if (repo && repo.schoolAssociations && typeof repo.schoolAssociations.listBySchool === 'function') {
    rawDocs = await repo.schoolAssociations.listBySchool(schoolId);
  } else if (repo && repo.schoolAssociations && typeof repo.schoolAssociations.getById === 'function') {
    const fetched = await Promise.all(
      builtins.map(assoc => repo.schoolAssociations.getById(
        schoolAssociationKey({ schoolId, association: assoc.id }),
      )),
    );
    rawDocs = fetched.filter(Boolean);
  }

  const docsById = new Map();
  for (const doc of rawDocs || []) {
    if (!doc || doc.schoolId !== schoolId || !doc.association) continue;
    docsById.set(doc.association, doc);
  }

  const configs = [];
  for (const builtin of builtins) {
    const doc = docsById.get(builtin.id) || null;
    const resolved = resolveAssociationConfig(builtin.id, doc, getBuiltinAssociation);
    if (!resolved) continue;
    resolved.status = doc && doc.schoolId === schoolId ? doc.status : ASSOCIATION_STATUS.DISABLED;
    configs.push(resolved);
  }

  for (const [id, doc] of docsById.entries()) {
    if (getBuiltinAssociation(id)) continue;
    const resolved = resolveAssociationConfig(id, doc, getBuiltinAssociation);
    if (resolved) configs.push(resolved);
  }

  configs.sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0));
  return { docsById, configs };
}

async function listSchoolAssociations(payload = {}, ctx) {
  if (!ctx || !ctx.actor || ctx.actor.platformStatus !== PLATFORM_STATUS.ACTIVE) {
    return ok(refused('请先登录后查看项目列表'));
  }
  if (!ctx.school || ctx.school.status !== 'active') {
    return ok(refused('学校不存在或已停用'));
  }

  const { configs } = await loadSchoolAssociations(ctx.repo, ctx.schoolId);
  const includeDisabled = payload.includeDisabled === true;
  const includeArchived = payload.includeArchived !== false;
  const kindFilter = typeof payload.kind === 'string' ? payload.kind.trim() : '';
  const cupFilter = typeof payload.enableCup === 'boolean' ? payload.enableCup : null;

  const list = configs
    .filter((cfg) => {
      if (!includeDisabled && cfg.status !== ASSOCIATION_STATUS.ACTIVE) return false;
      if (!includeArchived && cfg.archived === true) return false;
      if (kindFilter && cfg.kind !== kindFilter) return false;
      if (cupFilter !== null && cfg.enableCup !== cupFilter) return false;
      return true;
    })
    .map(summaryOf);

  return ok({
    ok: true,
    associations: list,
    canManageProjects: isSchoolOrPlatformAdmin(ctx),
    message: '',
  });
}

async function createSchoolAssociation(payload = {}, ctx) {
  if (!ctx.actorId) return ok(refused('请先登录'));
  if (!isSchoolOrPlatformAdmin(ctx)) return ok(refused('只有校级管理员及以上可以创建项目'));

  const token = payload.requestId;
  if (typeof token !== 'string' || !REQUEST_ID_PATTERN.test(token)) {
    return ok(refused('创建请求编号无效'));
  }

  const checked = validateCustomAssociationInput(payload, { digestFn: keyDigest });
  if (!checked.ok) return ok(refused(checked.message));
  const value = checked.value;

  if (getBuiltinAssociation(value.id)) {
    return ok(refused('不能使用内置协会标识'));
  }

  const ugc = await checkUgcContent({
    name: value.name,
    shortName: value.shortName,
    sportName: value.sportName,
  }, ctx);
  if (!ugc.ok) return ok(refused(ugc.message));

  const key = schoolAssociationKey({ schoolId: ctx.schoolId, association: value.id });
  let existing = null;
  let existingCustomCount = 0;
  if (typeof ctx.repo.schoolAssociations.listBySchool === 'function') {
    const allDocs = await ctx.repo.schoolAssociations.listBySchool(ctx.schoolId);
    for (const doc of allDocs || []) {
      if (!doc || doc.schoolId !== ctx.schoolId) continue;
      if (doc._id === key || doc.association === value.id) existing = doc;
      if (doc.origin === 'custom' || isCustomAssociationId(doc.association)) existingCustomCount += 1;
    }
  } else {
    existing = await ctx.repo.schoolAssociations.getById(key);
  }
  if (existing && existing.schoolId === ctx.schoolId) {
    if (existing.requestId === token) {
      const cfg = resolveAssociationConfig(value.id, existing, getBuiltinAssociation);
      if (!cfg) return ok(refused('此项目已下线，请使用其他标识'));
      return ok({ ok: true, association: summaryOf(cfg), created: false, message: '' });
    }
    return ok(refused('项目标识已存在，请更换标识'));
  }
  if (existingCustomCount >= MAX_CUSTOM_ASSOCIATIONS_PER_SCHOOL) {
    return ok(refused(`单校最多创建 ${MAX_CUSTOM_ASSOCIATIONS_PER_SCHOOL} 个自定义项目`));
  }

  const result = await ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!isSchoolOrPlatformAdmin(fresh)) return refused('当前已无项目创建权限');

    const current = await tx.schoolAssociations.getById(key);
    if (current && current.schoolId === fresh.schoolId) {
      if (current.requestId === token) {
        const cfg = resolveAssociationConfig(value.id, current, getBuiltinAssociation);
        if (!cfg) return refused('此项目已下线，请使用其他标识');
        return { ok: true, association: summaryOf(cfg), created: false, message: '' };
      }
      return refused('项目标识已存在，请更换标识');
    }

    const schoolDoc = fresh.school || {};
    const trackedCount = Number.isInteger(schoolDoc.customAssociationCount) ? schoolDoc.customAssociationCount : 0;
    const currentCount = Math.max(existingCustomCount, trackedCount);
    if (currentCount >= MAX_CUSTOM_ASSOCIATIONS_PER_SCHOOL) {
      return refused(`单校最多创建 ${MAX_CUSTOM_ASSOCIATIONS_PER_SCHOOL} 个自定义项目`);
    }

    const nowIso = iso(fresh.now);
    const doc = {
      _id: key,
      schoolId: fresh.schoolId,
      association: value.id,
      origin: 'custom',
      kind: value.kind,
      enableCup: value.enableCup,
      candidateSource: value.candidateSource,
      engineType: value.engineType,
      sportType: value.sportType,
      name: value.name,
      shortName: value.shortName,
      sportName: value.sportName,
      logoGlyph: value.logoGlyph,
      logoIcon: '',
      theme: { ...value.theme },
      capabilities: value.capabilities.slice(),
      teamConfig: value.teamConfig ? { ...value.teamConfig } : null,
      sortOrder: value.sortOrder,
      archived: value.archived,
      status: value.status,
      requestId: token,
      createdBy: fresh.actorId,
      createdAt: nowIso,
      updatedAt: nowIso,
      revision: 1,
    };
    await tx.schoolAssociations.set(key, doc);
    await tx.schools.set(fresh.schoolId, {
      ...schoolDoc,
      customAssociationCount: currentCount + 1,
      updatedAt: nowIso,
    });
    await tx.audit.append({
      _id: schoolKey('saaud', fresh.schoolId, value.id, 'create', '1'),
      action: 'createSchoolAssociation',
      schoolId: fresh.schoolId,
      association: value.id,
      actorId: fresh.actorId,
      at: nowIso,
    });
    const cfg = resolveAssociationConfig(value.id, doc, getBuiltinAssociation);
    return { ok: true, association: summaryOf(cfg), created: true, message: '' };
  });

  return ok(result);
}

async function updateSchoolAssociation(payload = {}, ctx) {
  if (!ctx.actorId) return ok(refused('请先登录'));
  if (!isSchoolOrPlatformAdmin(ctx)) return ok(refused('只有校级管理员及以上可以编辑项目配置'));

  const id = String(payload.association || payload.id || '').trim();
  if (!isValidAssociationId(id)) return ok(refused('项目标识无效'));

  const builtin = getBuiltinAssociation(id);
  if (builtin) {
    if (payload.engineType !== undefined || payload.sportType !== undefined) {
      return ok(refused('内置协会的赛制引擎不可修改'));
    }
    if (payload.kind !== undefined
      && payload.kind !== ASSOCIATION_KIND.ASSOCIATION && payload.kind !== ASSOCIATION_KIND.CUP_ONLY) {
      return ok(refused('项目形态必须为 association 或 cup_only'));
    }
    if (payload.candidateSource !== undefined
      && payload.candidateSource !== CANDIDATE_SOURCE.MEMBERSHIP && payload.candidateSource !== CANDIDATE_SOURCE.SCHOOL) {
      return ok(refused('选人池来源无效'));
    }
    if (payload.sortOrder !== undefined) {
      const sortOrder = Number(payload.sortOrder);
      if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
        return ok(refused('排序值需为 0–9999 的整数'));
      }
    }
  }

  const textPatch = {};
  for (const field of ['name', 'shortName', 'sportName']) {
    if (payload[field] !== undefined) textPatch[field] = String(payload[field] || '').trim();
  }
  if (Object.keys(textPatch).length > 0) {
    const ugc = await checkUgcContent(textPatch, ctx);
    if (!ugc.ok) return ok(refused(ugc.message));
  }

  const key = schoolAssociationKey({ schoolId: ctx.schoolId, association: id });

  const result = await ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!isSchoolOrPlatformAdmin(fresh)) return refused('当前已无项目编辑权限');

    const current = await tx.schoolAssociations.getById(key);
    const nowIso = iso(fresh.now);

    if (builtin) {
      if (payload.engineType !== undefined || payload.sportType !== undefined) {
        return refused('内置协会的赛制引擎不可修改');
      }
      const nextKind = payload.kind !== undefined
        ? payload.kind
        : (current && current.kind) || ASSOCIATION_KIND.ASSOCIATION;
      if (nextKind !== ASSOCIATION_KIND.ASSOCIATION && nextKind !== ASSOCIATION_KIND.CUP_ONLY) {
        return refused('项目形态必须为 association 或 cup_only');
      }
      const nextEnableCup = nextKind === ASSOCIATION_KIND.CUP_ONLY
        ? true
        : (payload.enableCup !== undefined ? Boolean(payload.enableCup) : (current ? current.enableCup !== false : true));
      const nextCandidateSource = nextKind === ASSOCIATION_KIND.CUP_ONLY
        ? CANDIDATE_SOURCE.SCHOOL
        : (payload.candidateSource !== undefined
          ? payload.candidateSource
          : (current && current.candidateSource) || CANDIDATE_SOURCE.MEMBERSHIP);
      if (nextCandidateSource !== CANDIDATE_SOURCE.MEMBERSHIP && nextCandidateSource !== CANDIDATE_SOURCE.SCHOOL) {
        return refused('选人池来源无效');
      }
      const nextArchived = payload.archived !== undefined
        ? Boolean(payload.archived)
        : Boolean(current && current.archived);
      const nextSortOrder = payload.sortOrder !== undefined
        ? Number(payload.sortOrder)
        : Number((current && current.sortOrder) ?? 0);
      if (!Number.isInteger(nextSortOrder) || nextSortOrder < 0 || nextSortOrder > 9999) {
        return refused('排序值需为 0–9999 的整数');
      }
      const nextRevision = Number((current && current.revision) || 0) + 1;
      const doc = {
        ...(current || {}),
        _id: key,
        schoolId: fresh.schoolId,
        association: id,
        origin: 'builtin',
        name: (current && current.name) || `${fresh.school.name}${builtin.sportName}协会`,
        status: (current && current.status) || ASSOCIATION_STATUS.DISABLED,
        kind: nextKind,
        enableCup: nextEnableCup,
        candidateSource: nextCandidateSource,
        archived: nextArchived,
        sortOrder: nextSortOrder,
        revision: nextRevision,
        updatedAt: nowIso,
      };
      await tx.schoolAssociations.set(key, doc);
      await tx.audit.append({
        _id: schoolKey('saaud', fresh.schoolId, id, 'update', String(nextRevision)),
        action: 'updateSchoolAssociation',
        schoolId: fresh.schoolId,
        association: id,
        actorId: fresh.actorId,
        at: nowIso,
      });
      const cfg = resolveAssociationConfig(id, doc, getBuiltinAssociation);
      return { ok: true, association: summaryOf(cfg), message: '' };
    }

    if (!current || current.schoolId !== fresh.schoolId) {
      return refused('自定义项目不存在');
    }
    const checked = validateCustomAssociationInput(payload, { existing: current });
    if (!checked.ok) return refused(checked.message);
    const v = checked.value;
    const nextRevision = Number(current.revision || 1) + 1;
    const doc = {
      ...current,
      kind: v.kind,
      enableCup: v.enableCup,
      candidateSource: v.candidateSource,
      name: v.name,
      shortName: v.shortName,
      sportName: v.sportName,
      logoGlyph: v.logoGlyph,
      theme: { ...v.theme },
      capabilities: v.capabilities.slice(),
      teamConfig: v.teamConfig ? { ...v.teamConfig } : null,
      sortOrder: v.sortOrder,
      archived: v.archived,
      status: v.status,
      revision: nextRevision,
      updatedAt: nowIso,
    };
    await tx.schoolAssociations.set(key, doc);
    await tx.audit.append({
      _id: schoolKey('saaud', fresh.schoolId, id, 'update', String(nextRevision)),
      action: 'updateSchoolAssociation',
      schoolId: fresh.schoolId,
      association: id,
      actorId: fresh.actorId,
      at: nowIso,
    });
    const cfg = resolveAssociationConfig(id, doc, getBuiltinAssociation);
    return { ok: true, association: summaryOf(cfg), message: '' };
  });

  return ok(result);
}

async function setSchoolAssociationStatus(payload = {}, ctx) {
  if (!ctx.actorId) return ok(refused('请先登录'));
  if (!isSchoolOrPlatformAdmin(ctx)) return ok(refused('只有校级管理员及以上可以调整项目状态'));

  const id = String(payload.association || payload.id || '').trim();
  if (!isValidAssociationId(id)) return ok(refused('项目标识无效'));

  const hasStatus = payload.status !== undefined;
  const hasArchived = payload.archived !== undefined;
  if (!hasStatus && !hasArchived) return ok(refused('请指定要修改的状态'));
  if (hasStatus && payload.status !== ASSOCIATION_STATUS.ACTIVE && payload.status !== ASSOCIATION_STATUS.DISABLED) {
    return ok(refused('项目状态必须为 active 或 disabled'));
  }

  const builtin = getBuiltinAssociation(id);
  const key = schoolAssociationKey({ schoolId: ctx.schoolId, association: id });

  const result = await ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!isSchoolOrPlatformAdmin(fresh)) return refused('当前已无项目状态管理权限');

    const current = await tx.schoolAssociations.getById(key);
    if (!builtin && (!current || current.schoolId !== fresh.schoolId)) {
      return refused('项目不存在或已下线');
    }
    const currentResolved = current ? resolveAssociationConfig(id, current, getBuiltinAssociation) : null;
    if (!builtin && !currentResolved) {
      if ((hasStatus && payload.status === ASSOCIATION_STATUS.ACTIVE)
        || (hasArchived && payload.archived === false)) {
        return refused('该项目类型已下线，仅支持停用或归档，不能重新启用');
      }
    }

    const nowIso = iso(fresh.now);
    const nextRevision = Number((current && current.revision) || 0) + 1;
    const base = current || {
      _id: key,
      schoolId: fresh.schoolId,
      association: id,
      origin: 'builtin',
      name: `${fresh.school.name}${builtin.sportName}协会`,
      kind: ASSOCIATION_KIND.ASSOCIATION,
      enableCup: true,
      candidateSource: CANDIDATE_SOURCE.MEMBERSHIP,
      status: ASSOCIATION_STATUS.DISABLED,
      archived: false,
    };
    const doc = {
      ...base,
      status: hasStatus ? payload.status : base.status,
      archived: hasArchived ? Boolean(payload.archived) : Boolean(base.archived),
      revision: nextRevision,
      updatedAt: nowIso,
    };
    await tx.schoolAssociations.set(key, doc);
    await tx.audit.append({
      _id: schoolKey('saaud', fresh.schoolId, id, 'status', String(nextRevision)),
      action: 'setSchoolAssociationStatus',
      schoolId: fresh.schoolId,
      association: id,
      actorId: fresh.actorId,
      status: doc.status,
      archived: doc.archived,
      at: nowIso,
    });
    const cfg = resolveAssociationConfig(id, doc, getBuiltinAssociation);
    const association = cfg ? summaryOf(cfg) : {
      id,
      origin: doc.origin || 'custom',
      name: String(doc.name || id),
      status: doc.status,
      archived: Boolean(doc.archived),
      offline: true,
    };
    return { ok: true, association, message: '' };
  });

  return ok(result);
}

module.exports = {
  loadSchoolAssociations,
  summaryOf,
  listSchoolAssociations,
  createSchoolAssociation,
  updateSchoolAssociation,
  setSchoolAssociationStatus,
};
