/**
 * 自定义协会与校级石榴籽杯项目契约（共享纯模块）
 * ============================================================
 * 收拢双形态项目（常设协会 association / 仅石榴籽杯 cup_only）、
 * 三种通用引擎、预设色板与运行期配置解析。
 * 严禁裸写 `process` / `Buffer` / `__dirname` / `fs`。
 */

const { ASSOCIATION_STATUS } = require('../utils/constants.js');
const {
  SPORT_TYPE,
  CAPABILITY,
  RACKET_CAPABILITIES,
  TEAM_CAPABILITIES,
  baseRules,
  buildThemeVars,
} = require('./base.js');
const {
  GENERIC_TEAM_FORMAT,
  SCORING_MODE,
  normalizeGenericTeamRules,
} = require('../utils/generic-team-rules.js');

const ASSOCIATION_KIND = Object.freeze({
  ASSOCIATION: 'association',
  CUP_ONLY: 'cup_only',
});

const CANDIDATE_SOURCE = Object.freeze({
  MEMBERSHIP: 'membership',
  SCHOOL: 'school',
});

const ASSOCIATION_ENGINE = Object.freeze({
  RACKET_POINT: 'racket_point',
  GENERIC_TEAM: 'generic_team',
  RANKING_ONLY: 'ranking_only',
});

const VALID_KINDS = new Set(Object.values(ASSOCIATION_KIND));
const VALID_CANDIDATE_SOURCES = new Set(Object.values(CANDIDATE_SOURCE));
const VALID_ENGINES = new Set(Object.values(ASSOCIATION_ENGINE));
const VALID_CAPABILITIES = new Set(Object.values(CAPABILITY));

const CUSTOM_ASSOC_ID_RE = /^custom_[a-z][a-z0-9_]{1,24}$/;
const SLUG_RE = /^[a-z][a-z0-9_]{1,24}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const MAX_CUSTOM_ASSOCIATIONS_PER_SCHOOL = 30;
const GENERIC_LOGO_ICON = '/assets/assoc/pkb.png';

const THEME_PRESETS = Object.freeze([
  Object.freeze({ key: 'ocean', label: '海蓝', primary: '#1565C0', primaryDark: '#0D47A1', primaryLight: '#E3F0FB', accent: '#FF7A45' }),
  Object.freeze({ key: 'emerald', label: '翠绿', primary: '#1B7A4A', primaryDark: '#125432', primaryLight: '#E6F5EC', accent: '#E09F3E' }),
  Object.freeze({ key: 'amber', label: '活力橙', primary: '#D95D14', primaryDark: '#A64109', primaryLight: '#FFF1E6', accent: '#F4A261' }),
  Object.freeze({ key: 'crimson', label: '石榴红', primary: '#B23A2E', primaryDark: '#8E2C23', primaryLight: '#F7E9E7', accent: '#C9A227' }),
  Object.freeze({ key: 'indigo', label: '靛青', primary: '#3949AB', primaryDark: '#283593', primaryLight: '#E8EAF6', accent: '#FFB300' }),
  Object.freeze({ key: 'teal', label: '松石绿', primary: '#00796B', primaryDark: '#004D40', primaryLight: '#E0F2F1', accent: '#FF8F00' }),
  Object.freeze({ key: 'plum', label: '紫棠', primary: '#7B1FA2', primaryDark: '#4A148C', primaryLight: '#F3E5F5', accent: '#FBC02D' }),
  Object.freeze({ key: 'slate', label: '墨灰蓝', primary: '#37474F', primaryDark: '#263238', primaryLight: '#ECEFF1', accent: '#FF7043' }),
]);

const THEME_PRESET_MAP = new Map(THEME_PRESETS.map(item => [item.key, item]));

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function isCustomAssociationId(id) {
  return typeof id === 'string' && CUSTOM_ASSOC_ID_RE.test(id);
}

function normalizeThemeInput(input, fallback = THEME_PRESETS[0]) {
  if (!input) {
    return {
      ok: true,
      theme: {
        primary: fallback.primary,
        primaryDark: fallback.primaryDark,
        primaryLight: fallback.primaryLight,
        accent: fallback.accent,
      },
    };
  }
  if (typeof input === 'string') {
    const preset = THEME_PRESET_MAP.get(input);
    if (!preset) return { ok: false, message: '未知的配色预设' };
    return {
      ok: true,
      theme: {
        primary: preset.primary,
        primaryDark: preset.primaryDark,
        primaryLight: preset.primaryLight,
        accent: preset.accent,
      },
    };
  }
  if (isObject(input) && typeof input.key === 'string' && !input.primary) {
    const preset = THEME_PRESET_MAP.get(input.key);
    if (!preset) return { ok: false, message: '未知的配色预设' };
    return {
      ok: true,
      theme: {
        primary: preset.primary,
        primaryDark: preset.primaryDark,
        primaryLight: preset.primaryLight,
        accent: preset.accent,
      },
    };
  }
  if (!isObject(input)) return { ok: false, message: '主题配色格式无效' };
  const theme = {};
  for (const key of ['primary', 'primaryDark', 'primaryLight', 'accent']) {
    const val = String(input[key] || '').trim();
    if (!HEX_COLOR_RE.test(val)) {
      return { ok: false, message: `主题色 ${key} 必须为 #RRGGBB 格式` };
    }
    theme[key] = val;
  }
  return { ok: true, theme };
}

function validateTeamConfig(input, existing = null) {
  const base = existing || {
    scoringMode: SCORING_MODE.SCORE,
    allowDraw: false,
    bestOfSets: 3,
    teamMin: 1,
    teamMax: 30,
    entryMin: 3,
    entryMax: 15,
  };
  if (input === undefined || input === null) return { ok: true, teamConfig: { ...base } };
  if (!isObject(input)) return { ok: false, message: 'teamConfig 必须为对象' };

  const scoringMode = input.scoringMode !== undefined ? input.scoringMode : base.scoringMode;
  if (scoringMode !== SCORING_MODE.SCORE && scoringMode !== SCORING_MODE.SETS) {
    return { ok: false, message: 'teamConfig.scoringMode 必须为 score 或 sets' };
  }
  const allowDraw = scoringMode === SCORING_MODE.SETS
    ? false
    : (input.allowDraw !== undefined ? Boolean(input.allowDraw) : Boolean(base.allowDraw));
  const bestOfSets = scoringMode === SCORING_MODE.SETS
    ? Number(input.bestOfSets !== undefined ? input.bestOfSets : base.bestOfSets)
    : 1;
  if (scoringMode === SCORING_MODE.SETS && bestOfSets !== 3 && bestOfSets !== 5) {
    return { ok: false, message: '局分制局数只支持 3 局或 5 局' };
  }

  const entryMin = Number(input.entryMin !== undefined ? input.entryMin : base.entryMin);
  const entryMax = Number(input.entryMax !== undefined ? input.entryMax : base.entryMax);
  const teamMin = Number(input.teamMin !== undefined ? input.teamMin : base.teamMin);
  const teamMax = Number(input.teamMax !== undefined ? input.teamMax : base.teamMax);

  if (!Number.isInteger(entryMin) || !Number.isInteger(entryMax) || entryMin < 1 || entryMax > 30 || entryMin > entryMax) {
    return { ok: false, message: '报名人数上下限需为 1–30 的整数且下限不大于上限' };
  }
  if (!Number.isInteger(teamMin) || !Number.isInteger(teamMax) || teamMin < 1 || teamMax > 50 || teamMin > teamMax) {
    return { ok: false, message: '球队人数上下限需为 1–50 的整数且下限不大于上限' };
  }

  return {
    ok: true,
    teamConfig: { scoringMode, allowDraw, bestOfSets, teamMin, teamMax, entryMin, entryMax },
  };
}

function defaultCapabilitiesFor(kind, sportType, engineType = '') {
  if (kind === ASSOCIATION_KIND.CUP_ONLY) return [CAPABILITY.EVENTS];
  if (engineType === ASSOCIATION_ENGINE.RANKING_ONLY) {
    return [CAPABILITY.SPACE, CAPABILITY.EVENTS];
  }
  return sportType === SPORT_TYPE.TEAM ? TEAM_CAPABILITIES.slice() : RACKET_CAPABILITIES.slice();
}

function normalizeEngineCapabilities(engineType, kind, capabilities) {
  if (engineType !== ASSOCIATION_ENGINE.RANKING_ONLY) return capabilities;
  if (kind === ASSOCIATION_KIND.CUP_ONLY) return [CAPABILITY.EVENTS];
  const filtered = (Array.isArray(capabilities) ? capabilities : [])
    .filter(cap => cap !== CAPABILITY.RANK && cap !== CAPABILITY.MATCH);
  return filtered.length > 0 ? filtered : [CAPABILITY.SPACE, CAPABILITY.EVENTS];
}

function sportTypeForEngine(engineType) {
  return engineType === ASSOCIATION_ENGINE.GENERIC_TEAM ? SPORT_TYPE.TEAM : SPORT_TYPE.RACKET;
}

function buildCustomSlugId(input, digestFn = null) {
  if (typeof input.id === 'string' && input.id.trim()) {
    const rawId = input.id.trim();
    if (!CUSTOM_ASSOC_ID_RE.test(rawId)) {
      return { ok: false, message: '自定义项目编号必须符合 custom_<小写字母数字下划线>' };
    }
    return { ok: true, id: rawId };
  }
  if (typeof input.slug === 'string' && input.slug.trim()) {
    const slug = input.slug.trim().toLowerCase();
    const id = slug.startsWith('custom_') ? slug : `custom_${slug}`;
    if (!CUSTOM_ASSOC_ID_RE.test(id)) {
      return { ok: false, message: '项目标识仅支持小写字母、数字和下划线（2–24 位）' };
    }
    return { ok: true, id };
  }
  if (typeof digestFn === 'function') {
    const seed = String(input.requestId || `${input.name || ''}|${input.sportName || ''}`);
    const hex = String(digestFn(seed)).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 12);
    if (hex.length >= 4) {
      return { ok: true, id: `custom_p${hex}` };
    }
  }
  return { ok: false, message: '缺少项目标识（slug）' };
}

/**
 * 校验新建或更新自定义协会/杯赛项目的入参。
 *
 * @param {Object} input
 * @param {Object} [options]
 * @param {Object|null} [options.existing] 已有文档（更新态传入）
 * @param {Function|null} [options.digestFn] 确定性摘要生成函数
 */
function validateCustomAssociationInput(input = {}, options = {}) {
  if (!isObject(input)) return { ok: false, message: '配置参数无效' };
  const existing = options.existing && isObject(options.existing) ? options.existing : null;

  if (existing && input.engineType !== undefined && input.engineType !== existing.engineType) {
    return { ok: false, message: '项目已创建，不可修改赛制引擎类型' };
  }
  if (existing && input.id !== undefined && input.id !== existing.association) {
    return { ok: false, message: '项目编号不可修改' };
  }

  let id = existing ? existing.association : '';
  if (!existing) {
    const idRes = buildCustomSlugId(input, options.digestFn);
    if (!idRes.ok) return idRes;
    id = idRes.id;
  }

  const kind = input.kind !== undefined
    ? input.kind
    : (existing && existing.kind) || ASSOCIATION_KIND.ASSOCIATION;
  if (!VALID_KINDS.has(kind)) {
    return { ok: false, message: '项目形态必须为 association 或 cup_only' };
  }

  const engineType = existing
    ? existing.engineType
    : (input.engineType || ASSOCIATION_ENGINE.GENERIC_TEAM);
  if (engineType === 'racket_tennis') {
    return { ok: false, message: '网球请使用内置网球协会，无需另建项目' };
  }
  if (!VALID_ENGINES.has(engineType)) {
    return { ok: false, message: '赛制引擎类型无效' };
  }
  const sportType = sportTypeForEngine(engineType);

  const name = String(input.name !== undefined ? input.name : (existing && existing.name) || '').trim();
  if (name.length < 2 || name.length > 30) {
    return { ok: false, message: '项目全称需为 2–30 个字' };
  }
  const sportName = String(input.sportName !== undefined ? input.sportName : (existing && existing.sportName) || '').trim();
  if (sportName.length < 1 || sportName.length > 12) {
    return { ok: false, message: '运动项目名称需为 1–12 个字' };
  }
  const shortName = String(
    input.shortName !== undefined ? input.shortName : (existing && existing.shortName) || sportName,
  ).trim();
  if (shortName.length < 2 || shortName.length > 12) {
    return { ok: false, message: '项目简称需为 2–12 个字' };
  }
  const logoGlyph = String(
    input.logoGlyph !== undefined ? input.logoGlyph : (existing && existing.logoGlyph) || sportName.slice(0, 1),
  ).trim();
  if (logoGlyph.length < 1 || logoGlyph.length > 2) {
    return { ok: false, message: '徽标字需为 1–2 个字符' };
  }

  const themeRes = normalizeThemeInput(
    input.themeKey !== undefined ? input.themeKey : (input.theme !== undefined ? input.theme : existing && existing.theme),
  );
  if (!themeRes.ok) return themeRes;

  const enableCup = kind === ASSOCIATION_KIND.CUP_ONLY
    ? true
    : (input.enableCup !== undefined ? Boolean(input.enableCup) : (existing ? existing.enableCup !== false : true));

  let candidateSource = input.candidateSource !== undefined
    ? input.candidateSource
    : (existing && existing.candidateSource) || CANDIDATE_SOURCE.MEMBERSHIP;
  if (kind === ASSOCIATION_KIND.CUP_ONLY) {
    candidateSource = CANDIDATE_SOURCE.SCHOOL;
  } else if (!VALID_CANDIDATE_SOURCES.has(candidateSource)) {
    return { ok: false, message: '选人池来源必须为 membership 或 school' };
  }

  let capabilities;
  if (kind === ASSOCIATION_KIND.CUP_ONLY) {
    capabilities = [CAPABILITY.EVENTS];
  } else if (input.capabilities !== undefined) {
    if (!Array.isArray(input.capabilities) || input.capabilities.length === 0
      || input.capabilities.some(cap => !VALID_CAPABILITIES.has(cap))) {
      return { ok: false, message: '工作台能力配置无效' };
    }
    capabilities = [...new Set(input.capabilities)];
  } else if (existing && Array.isArray(existing.capabilities) && existing.capabilities.length > 0
    && existing.kind === ASSOCIATION_KIND.ASSOCIATION) {
    capabilities = existing.capabilities.slice();
  } else {
    capabilities = defaultCapabilitiesFor(kind, sportType, engineType);
  }
  capabilities = normalizeEngineCapabilities(engineType, kind, capabilities);

  let teamConfig = null;
  if (engineType === ASSOCIATION_ENGINE.GENERIC_TEAM) {
    const tcRes = validateTeamConfig(input.teamConfig, existing && existing.teamConfig);
    if (!tcRes.ok) return tcRes;
    teamConfig = tcRes.teamConfig;
  }

  const sortOrder = input.sortOrder !== undefined
    ? Number(input.sortOrder)
    : Number((existing && existing.sortOrder) || 100);
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, message: '排序值需为 0–9999 的整数' };
  }

  const archived = input.archived !== undefined
    ? Boolean(input.archived)
    : Boolean(existing && existing.archived);

  const status = input.status !== undefined
    ? input.status
    : (existing && existing.status) || ASSOCIATION_STATUS.ACTIVE;
  if (status !== ASSOCIATION_STATUS.ACTIVE && status !== ASSOCIATION_STATUS.DISABLED) {
    return { ok: false, message: '项目状态无效' };
  }

  return {
    ok: true,
    value: {
      id,
      origin: 'custom',
      kind,
      enableCup,
      candidateSource,
      engineType,
      sportType,
      name,
      shortName,
      sportName,
      logoGlyph,
      logoIcon: '',
      theme: themeRes.theme,
      capabilities,
      teamConfig,
      sortOrder,
      archived,
      status,
    },
  };
}

/**
 * 将「内置插件 + 库内 schoolAssociations 文档」解析为运行期统一的规范化配置对象。
 * 未知且无自定义文档时返回 null。
 *
 * @param {string} associationId
 * @param {Object|null} [schoolAssocDoc]
 * @param {Function|null} [builtinLookup] 传入内置/注册表查表函数，避免循环依赖
 * @returns {Object|null}
 */
function resolveAssociationConfig(associationId, schoolAssocDoc = null, builtinLookup = null) {
  if (typeof associationId !== 'string' || !associationId) return null;
  let builtin = null;
  if (typeof builtinLookup === 'function') {
    try { builtin = builtinLookup(associationId); } catch (_err) { builtin = null; }
  }

  if (builtin) {
    const doc = schoolAssocDoc && schoolAssocDoc.association === associationId ? schoolAssocDoc : null;
    const kind = doc && VALID_KINDS.has(doc.kind) ? doc.kind : ASSOCIATION_KIND.ASSOCIATION;
    const enableCup = kind === ASSOCIATION_KIND.CUP_ONLY
      ? true
      : (doc && doc.enableCup !== undefined ? Boolean(doc.enableCup) : true);
    const candidateSource = kind === ASSOCIATION_KIND.CUP_ONLY
      ? CANDIDATE_SOURCE.SCHOOL
      : (doc && VALID_CANDIDATE_SOURCES.has(doc.candidateSource) ? doc.candidateSource : CANDIDATE_SOURCE.MEMBERSHIP);
    const theme = { ...builtin.theme };
    return {
      ...builtin,
      theme,
      themeVars: buildThemeVars(theme),
      capabilities: Array.isArray(builtin.capabilities) ? builtin.capabilities.slice() : [],
      origin: 'builtin',
      kind,
      enableCup,
      candidateSource,
      engineType: builtin.sportType === SPORT_TYPE.TEAM
        ? (builtin.teamSportFormat || 'team')
        : (builtin.format && builtin.format.scoring === 'tennis' ? 'racket_tennis' : ASSOCIATION_ENGINE.RACKET_POINT),
      archived: Boolean(doc && doc.archived),
      sortOrder: Number((doc && doc.sortOrder) ?? 0),
      status: (doc && doc.status) || builtin.status,
      customName: doc && doc.name ? doc.name : builtin.name,
    };
  }

  if (!schoolAssocDoc || schoolAssocDoc.association !== associationId) return null;
  if (schoolAssocDoc.origin !== 'custom' && !isCustomAssociationId(associationId)) return null;
  if (!VALID_ENGINES.has(schoolAssocDoc.engineType)) return null;

  const engineType = schoolAssocDoc.engineType;
  const kind = VALID_KINDS.has(schoolAssocDoc.kind) ? schoolAssocDoc.kind : ASSOCIATION_KIND.ASSOCIATION;
  const enableCup = kind === ASSOCIATION_KIND.CUP_ONLY
    ? true
    : (schoolAssocDoc.enableCup !== undefined ? Boolean(schoolAssocDoc.enableCup) : true);
  const candidateSource = kind === ASSOCIATION_KIND.CUP_ONLY
    ? CANDIDATE_SOURCE.SCHOOL
    : (VALID_CANDIDATE_SOURCES.has(schoolAssocDoc.candidateSource) ? schoolAssocDoc.candidateSource : CANDIDATE_SOURCE.MEMBERSHIP);
  const themeRes = normalizeThemeInput(schoolAssocDoc.theme);
  const theme = themeRes.ok ? themeRes.theme : {
    primary: THEME_PRESETS[0].primary,
    primaryDark: THEME_PRESETS[0].primaryDark,
    primaryLight: THEME_PRESETS[0].primaryLight,
    accent: THEME_PRESETS[0].accent,
  };

  let engineFields;
  if (engineType === ASSOCIATION_ENGINE.GENERIC_TEAM) {
    const teamConfig = validateTeamConfig(schoolAssocDoc.teamConfig).teamConfig;
    const presetKey = teamConfig.scoringMode === SCORING_MODE.SETS ? SCORING_MODE.SETS : SCORING_MODE.SCORE;
    engineFields = {
      sportType: SPORT_TYPE.TEAM,
      teamSportFormat: GENERIC_TEAM_FORMAT,
      rulesKey: 'genericTeamRules',
      genericTeamRules: normalizeGenericTeamRules({ presetKey }, teamConfig),
      teamConfig,
    };
  } else if (engineType === ASSOCIATION_ENGINE.RANKING_ONLY) {
    engineFields = {
      ...baseRules(),
      defaultCollegeFormat: 'ranking_only',
    };
  } else {
    engineFields = {
      ...baseRules(),
      defaultCollegeFormat: 'single_elim',
    };
  }

  const rawCapabilities = kind === ASSOCIATION_KIND.CUP_ONLY
    ? [CAPABILITY.EVENTS]
    : (Array.isArray(schoolAssocDoc.capabilities) && schoolAssocDoc.capabilities.length > 0
      ? schoolAssocDoc.capabilities.slice()
      : defaultCapabilitiesFor(kind, engineFields.sportType, engineType));
  const capabilities = normalizeEngineCapabilities(engineType, kind, rawCapabilities);

  return {
    id: associationId,
    name: String(schoolAssocDoc.name || '').trim() || associationId,
    shortName: String(schoolAssocDoc.shortName || schoolAssocDoc.sportName || '').trim() || associationId,
    sportName: String(schoolAssocDoc.sportName || schoolAssocDoc.shortName || '').trim() || associationId,
    sportKey: associationId,
    logoGlyph: String(schoolAssocDoc.logoGlyph || '赛').trim(),
    logoIcon: String(schoolAssocDoc.logoIcon || ''),
    theme,
    themeVars: buildThemeVars(theme),
    ...engineFields,
    capabilities,
    status: schoolAssocDoc.status === ASSOCIATION_STATUS.DISABLED
      ? ASSOCIATION_STATUS.DISABLED
      : ASSOCIATION_STATUS.ACTIVE,
    origin: 'custom',
    kind,
    enableCup,
    candidateSource,
    engineType,
    archived: Boolean(schoolAssocDoc.archived),
    sortOrder: Number(schoolAssocDoc.sortOrder ?? 100),
  };
}

module.exports = {
  ASSOCIATION_KIND,
  CANDIDATE_SOURCE,
  ASSOCIATION_ENGINE,
  CUSTOM_ASSOC_ID_RE,
  SLUG_RE,
  MAX_CUSTOM_ASSOCIATIONS_PER_SCHOOL,
  GENERIC_LOGO_ICON,
  THEME_PRESETS,
  isCustomAssociationId,
  normalizeThemeInput,
  validateTeamConfig,
  validateCustomAssociationInput,
  resolveAssociationConfig,
};
