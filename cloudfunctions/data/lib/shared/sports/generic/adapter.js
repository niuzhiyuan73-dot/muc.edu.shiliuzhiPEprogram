/**
 * 通用团队运动 SportAdapter 插件（共享纯模块）
 * ============================================================
 * 用于自定义团队协会及无协会石榴籽杯（如排球、气排球、拔河、飞盘、3v3、手球等）。
 */

const genericRules = require('../../utils/generic-team-rules.js');
const { computeTeamTable } = require('../../utils/team-standings.js');
const { createSportAdapter, publishedOf } = require('../contract.js');

const genericTeamAdapter = createSportAdapter({
  meta: {
    sportFormat: genericRules.GENERIC_TEAM_FORMAT,
    sportKey: genericRules.GENERIC_TEAM_FORMAT,
    isGeneric: true,
    supportsLiveScore: false,
    supportsMatchData: true,
    supportsRedraw: true,
    allowsDraw: true,
    defaultMatchTimeFromEvent: true,
    strictEntryRosterCheck: false,
    schedulePeopleSource: 'school',
  },
  rules: {
    defaultPresetKey: genericRules.DEFAULT_PRESET_KEY,
    presetOptions: Object.keys(genericRules.RULE_PRESETS).map(key => ({
      key,
      label: genericRules.RULE_PRESETS[key].label,
    })),
    defaultRules: () => genericRules.defaultRulesFor(genericRules.DEFAULT_PRESET_KEY),
    normalizeRules: genericRules.normalizeGenericTeamRules,
    formatRules: genericRules.formatGenericTeamRules,
  },
  standings: {
    computeTable: computeTeamTable,
  },
  matchLifecycle: {
    decorateMatchView: (match, options = {}) => {
      const masked = match && match.status !== 'published' && options.canSeePending !== true;
      const pub = publishedOf(match);
      if (masked || !pub || !Array.isArray(pub.setScores)) return {};
      return { setScores: pub.setScores.map(pair => pair.slice(0, 2)) };
    },
  },
  view: {
    eventFormMode: 'generic',
    recordHintText: '录入双方比分（局分制可填获胜局数）',
    statColumns: Object.freeze([]),
    playerStatColumns: Object.freeze([]),
    profileStatColumns: Object.freeze([]),
  },
});

module.exports = { genericTeamAdapter };
