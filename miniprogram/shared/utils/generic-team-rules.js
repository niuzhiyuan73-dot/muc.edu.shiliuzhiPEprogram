/**
 * 通用团队运动规则快照（共享纯模块）
 * ============================================================
 * 用于自定义协会及无协会石榴籽杯（如排球、气排球、拔河、飞盘、3v3、手球等）。
 * 严禁裸写 `process` / `Buffer` / `__dirname` / `fs`。
 */

const GENERIC_TEAM_FORMAT = 'generic_team';
const SCORING_MODE = Object.freeze({
  SCORE: 'score',
  SETS: 'sets',
});
const DEFAULT_PRESET_KEY = 'score';

const clone = value => JSON.parse(JSON.stringify(value));
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function integer(value, min, max) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

const RULE_PRESETS = Object.freeze({
  score: Object.freeze({
    key: 'score',
    label: '比分制（如飞盘 / 3v3 / 手球）',
    sportFormat: GENERIC_TEAM_FORMAT,
    scoringMode: SCORING_MODE.SCORE,
    bestOfSets: 1,
    allowDraw: false,
    rosterMin: 3,
    rosterMax: 15,
    eventRosterMin: 3,
    eventRosterMax: 15,
    teamMin: 1,
    teamMax: 30,
    ruleVersion: 'generic-team-v1',
  }),
  sets: Object.freeze({
    key: 'sets',
    label: '局分制（如排球 / 气排球 / 拔河）',
    sportFormat: GENERIC_TEAM_FORMAT,
    scoringMode: SCORING_MODE.SETS,
    bestOfSets: 3,
    allowDraw: false,
    rosterMin: 3,
    rosterMax: 15,
    eventRosterMin: 3,
    eventRosterMax: 15,
    teamMin: 1,
    teamMax: 30,
    ruleVersion: 'generic-team-v1',
  }),
});

function presetOf(key = DEFAULT_PRESET_KEY) {
  return own(RULE_PRESETS, key) ? clone(RULE_PRESETS[key]) : null;
}

const ALLOWED_KEYS = new Set([
  'presetKey',
  'sportFormat',
  'scoringMode',
  'bestOfSets',
  'allowDraw',
  'rosterMin',
  'rosterMax',
  'eventRosterMin',
  'eventRosterMax',
  'teamMin',
  'teamMax',
  'ruleVersion',
  'enabled',
  'label',
]);

/**
 * 归一化并校验通用团队运动规则快照。
 * 非法字段或越界值返回 null，不静默修复。
 *
 * @param {Object} input
 * @param {Object|null} [teamConfig] 项目级配置边界（entryMin / entryMax / teamMin / teamMax / scoringMode / allowDraw / bestOfSets）
 * @returns {Object|null}
 */
function normalizeGenericTeamRules(input, teamConfig = null) {
  if (!isObject(input)) return null;
  if (Object.keys(input).some(key => !ALLOWED_KEYS.has(key))) return null;
  if (own(input, 'sportFormat') && input.sportFormat !== GENERIC_TEAM_FORMAT) return null;

  const fallbackKey = (teamConfig && teamConfig.scoringMode === SCORING_MODE.SETS)
    ? SCORING_MODE.SETS
    : DEFAULT_PRESET_KEY;
  const presetKey = own(input, 'presetKey') ? input.presetKey : fallbackKey;
  const base = presetOf(presetKey);
  if (!base) return null;

  const merged = { ...base };
  if (teamConfig && isObject(teamConfig)) {
    if (!own(input, 'presetKey')
      && (teamConfig.scoringMode === SCORING_MODE.SCORE || teamConfig.scoringMode === SCORING_MODE.SETS)) {
      merged.scoringMode = teamConfig.scoringMode;
    }
    if (merged.scoringMode === SCORING_MODE.SCORE && typeof teamConfig.allowDraw === 'boolean') {
      merged.allowDraw = teamConfig.allowDraw;
    }
    if (merged.scoringMode === SCORING_MODE.SETS && (teamConfig.bestOfSets === 3 || teamConfig.bestOfSets === 5)) {
      merged.bestOfSets = teamConfig.bestOfSets;
    }
    if (Number.isInteger(teamConfig.entryMin)) {
      merged.rosterMin = teamConfig.entryMin;
      merged.eventRosterMin = teamConfig.entryMin;
    }
    if (Number.isInteger(teamConfig.entryMax)) {
      merged.rosterMax = teamConfig.entryMax;
      merged.eventRosterMax = teamConfig.entryMax;
    }
    if (Number.isInteger(teamConfig.teamMin)) merged.teamMin = teamConfig.teamMin;
    if (Number.isInteger(teamConfig.teamMax)) merged.teamMax = teamConfig.teamMax;
  }

  const source = { ...merged, ...input, presetKey };
  const scoringMode = source.scoringMode;
  if (own(input, 'presetKey') && scoringMode !== presetKey) return null;
  if (scoringMode !== SCORING_MODE.SCORE && scoringMode !== SCORING_MODE.SETS) return null;

  const allowDraw = scoringMode === SCORING_MODE.SETS
    ? false
    : Boolean(source.allowDraw);
  if (own(input, 'allowDraw') && typeof input.allowDraw !== 'boolean') return null;
  if (scoringMode === SCORING_MODE.SETS && input.allowDraw === true) return null;

  let bestOfSets = 1;
  if (scoringMode === SCORING_MODE.SETS) {
    const sets = integer(own(input, 'bestOfSets') ? input.bestOfSets : source.bestOfSets, 3, 5);
    if (sets !== 3 && sets !== 5) return null;
    bestOfSets = sets;
  } else if (own(input, 'bestOfSets') && input.bestOfSets !== 1 && input.bestOfSets !== null) {
    return null;
  }

  const rawMin = own(input, 'eventRosterMin') ? input.eventRosterMin : source.rosterMin;
  const rawMax = own(input, 'eventRosterMax') ? input.eventRosterMax : source.rosterMax;
  const rosterMin = integer(rawMin, 1, 30);
  const rosterMax = integer(rawMax, 1, 30);
  if (rosterMin === null || rosterMax === null || rosterMin > rosterMax) return null;

  const teamMin = integer(source.teamMin, 1, 50);
  const teamMax = integer(source.teamMax, 1, 50);
  if (teamMin === null || teamMax === null || teamMin > teamMax) return null;

  if (teamConfig && isObject(teamConfig)) {
    if (Number.isInteger(teamConfig.entryMin) && rosterMin < teamConfig.entryMin) return null;
    if (Number.isInteger(teamConfig.entryMax) && rosterMax > teamConfig.entryMax) return null;
  }

  return {
    presetKey,
    sportFormat: GENERIC_TEAM_FORMAT,
    scoringMode,
    bestOfSets,
    allowDraw,
    rosterMin,
    rosterMax,
    eventRosterMin: rosterMin,
    eventRosterMax: rosterMax,
    teamMin,
    teamMax,
    ruleVersion: 'generic-team-v1',
    ...(own(input, 'enabled') ? { enabled: Boolean(input.enabled) } : {}),
  };
}

function defaultRulesFor(presetKey = DEFAULT_PRESET_KEY, teamConfig = null) {
  return normalizeGenericTeamRules({ presetKey }, teamConfig);
}

function formatGenericTeamRules(rules) {
  if (!isObject(rules)) return '通用团队赛制';
  const modeText = rules.scoringMode === SCORING_MODE.SETS
    ? `${rules.bestOfSets || 3} 局制（先胜 ${Math.ceil((rules.bestOfSets || 3) / 2)} 局）`
    : `比分制${rules.allowDraw ? '（可平局）' : '（不可平局）'}`;
  const min = rules.eventRosterMin ?? rules.rosterMin;
  const max = rules.eventRosterMax ?? rules.rosterMax;
  const rosterText = Number.isInteger(min) && Number.isInteger(max)
    ? ` · 报名 ${min}-${max} 人`
    : '';
  return `${modeText}${rosterText}`;
}

/**
 * 校验局分制（如 3 局 2 胜 / 5 局 3 胜）的大比分与逐局小分一致性。
 *
 * @param {Object} params
 * @param {number} params.scoreA
 * @param {number} params.scoreB
 * @param {Array} [params.setScores]
 * @param {number} [params.bestOfSets]
 * @param {string|null} [params.forfeit]
 * @param {number} [params.scoreMax]
 * @returns {{ok: boolean, message?: string, cleanSetScores?: Array|null}}
 */
function validateGenericSetResult({
  scoreA, scoreB, setScores, bestOfSets = 3, forfeit = null, scoreMax = 300,
} = {}) {
  const bestOf = Number(bestOfSets) === 5 ? 5 : 3;
  const winTarget = Math.ceil(bestOf / 2);
  if (!Number.isInteger(scoreA) || !Number.isInteger(scoreB)
    || scoreA < 0 || scoreB < 0 || scoreA > scoreMax || scoreB > scoreMax) {
    return { ok: false, message: `局分制大比分需为 0–${bestOf} 的整数` };
  }

  if (forfeit === 'A' || forfeit === 'B') {
    const winScore = forfeit === 'A' ? scoreB : scoreA;
    const loseScore = forfeit === 'A' ? scoreA : scoreB;
    if (winScore !== winTarget || loseScore < 0 || loseScore >= winTarget) {
      return { ok: false, message: `${bestOf} 局 ${winTarget} 胜制弃权大比分需为 ${winTarget}:0~${winTarget - 1}` };
    }
    // 弃权按裁定比分登记，不沿用或公示曾录入的逐局分。
    return { ok: true, cleanSetScores: null };
  }

  const maxScore = Math.max(scoreA, scoreB);
  const minScore = Math.min(scoreA, scoreB);
  if (maxScore !== winTarget || minScore < 0 || minScore >= winTarget || scoreA + scoreB > bestOf) {
    return {
      ok: false,
      message: `${bestOf} 局 ${winTarget} 胜制大比分不合法（需有一方恰好胜 ${winTarget} 局）`,
    };
  }

  if (setScores === undefined || setScores === null) {
    return { ok: true, cleanSetScores: null };
  }
  if (!Array.isArray(setScores) || setScores.length !== scoreA + scoreB) {
    return { ok: false, message: `逐局比分局数需与大比分总局数（${scoreA + scoreB} 局）一致` };
  }
  const cleanSetScores = [];
  let winsA = 0;
  let winsB = 0;
  for (let i = 0; i < setScores.length; i += 1) {
    const pair = setScores[i];
    if (!Array.isArray(pair) || pair.length !== 2) return { ok: false, message: '各局比分格式无效' };
    const a = integer(pair[0], 0, scoreMax);
    const b = integer(pair[1], 0, scoreMax);
    if (a === null || b === null || a === b) {
      return { ok: false, message: '单局比分需为非负整数且不能平局' };
    }
    if (a > b) winsA += 1;
    else winsB += 1;
    if ((winsA === winTarget || winsB === winTarget) && i < setScores.length - 1) {
      return { ok: false, message: `第 ${i + 1} 局已分出胜负，不能继续录入多余局分` };
    }
    cleanSetScores.push([a, b]);
  }
  if (winsA !== scoreA || winsB !== scoreB) {
    return { ok: false, message: '逐局比分统计的胜局数与大比分不一致，请核对后提交' };
  }
  return { ok: true, cleanSetScores };
}

module.exports = {
  GENERIC_TEAM_FORMAT,
  SCORING_MODE,
  DEFAULT_PRESET_KEY,
  RULE_PRESETS,
  presetOf,
  normalizeGenericTeamRules,
  defaultRulesFor,
  formatGenericTeamRules,
  validateGenericSetResult,
};
