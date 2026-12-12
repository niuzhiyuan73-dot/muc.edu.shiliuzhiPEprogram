/**
 * 团队运动 SportAdapter 注册表（共享纯模块）
 */

const { getAssociation, SPORT_TYPE } = require('../utils/associations.js');
const {
  registerAssociationPlugin,
  unregisterAssociationPlugin,
} = require('../associations/registry.js');
const { validateSportAdapter } = require('./contract.js');
const { basketballAdapter } = require('./basketball/adapter.js');
const { footballAdapter } = require('./football/adapter.js');
const { genericTeamAdapter } = require('./generic/adapter.js');

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

const ADAPTERS = new Map([
  [basketballAdapter.meta.sportFormat, basketballAdapter],
  [footballAdapter.meta.sportFormat, footballAdapter],
]);
/** 通用模板适配器单独存放，不进入 listSportAdapters()，避免破坏「每个适配器对应内置协会」完整性契约。 */
const TEMPLATE_ADAPTERS = new Map([
  [genericTeamAdapter.meta.sportFormat, genericTeamAdapter],
]);
const BUILTIN_FORMATS = new Set([...ADAPTERS.keys(), ...TEMPLATE_ADAPTERS.keys()]);

function getSportAdapter(sportFormat) {
  if (typeof sportFormat !== 'string' || !sportFormat) return null;
  return ADAPTERS.get(sportFormat) || TEMPLATE_ADAPTERS.get(sportFormat) || null;
}

function resolveAssociationDescriptor(associationOrCtx) {
  if (!associationOrCtx) return { id: '', config: null };
  if (typeof associationOrCtx === 'string') {
    try {
      return { id: associationOrCtx, config: getAssociation(associationOrCtx) };
    } catch (_error) {
      return { id: associationOrCtx, config: null };
    }
  }
  if (typeof associationOrCtx === 'object') {
    const cfg = associationOrCtx.associationConfig || (associationOrCtx.sportType ? associationOrCtx : null);
    const id = associationOrCtx.association || (cfg && cfg.id) || '';
    if (cfg) return { id, config: cfg };
    if (id) {
      try {
        return { id, config: getAssociation(id) };
      } catch (_error) {
        return { id, config: null };
      }
    }
  }
  return { id: '', config: null };
}

function getSportAdapterFor(associationOrCtx, event = null) {
  const { id: associationId, config: association } = resolveAssociationDescriptor(associationOrCtx);
  if (!association || association.sportType !== SPORT_TYPE.TEAM) return null;
  const format = own(association, 'teamSportFormat') ? association.teamSportFormat
    : (association.basketballRules && association.basketballRules.sportFormat);
  const adapter = getSportAdapter(format);
  if (!adapter) return null;
  // 通用模板适配器（如 generic_team）可服务任意自定义团队项目，跳过 sportKey 一一绑定校验；
  // 其余专用适配器必须与协会 sportKey 严格一致，宁可拒绝也不要串用规则。
  if (adapter.meta.isGeneric !== true && adapter.meta.sportKey !== association.sportKey) return null;
  if (event) {
    if (event.association && associationId && event.association !== associationId) return null;
    if (event.sportFormat !== undefined && event.sportFormat !== format) return null;
    if (event.rules && event.rules.sportFormat !== undefined && event.rules.sportFormat !== format) return null;
    if (event.rules && own(event.rules, 'presetKey')) {
      try {
        if (!adapter.rules.normalizeRules({ presetKey: event.rules.presetKey })) return null;
      } catch (_error) {
        // 规则归一化抛错说明这条赛事的规则不可用；读路径应安全退回“无适配器”，
        // 而不是把整个详情/列表打成 500。
        return null;
      }
    }
  }
  return adapter;
}

function listSportAdapters() {
  return [...ADAPTERS.values()];
}

function listTemplateSportAdapters() {
  return [...TEMPLATE_ADAPTERS.values()];
}

function registerSportAdapter(adapter) {
  const check = validateSportAdapter(adapter);
  if (!check.ok) throw new Error(check.message);
  const format = adapter.meta.sportFormat;
  if (ADAPTERS.has(format)) {
    throw new Error(`SportAdapter 已存在：${format}`);
  }
  ADAPTERS.set(format, adapter);
  return adapter;
}

function unregisterSportAdapter(sportFormat) {
  if (BUILTIN_FORMATS.has(sportFormat)) {
    throw new Error(`内置 SportAdapter 不可注销：${sportFormat}`);
  }
  return ADAPTERS.delete(sportFormat);
}

/**
 * 一次注册协会插件与其 SportAdapter；任一步失败都回滚，避免留下
 * 「协会已启用、适配器不存在」的半套状态。团队协会的 sportFormat 必须与
 * 协会声明的 teamSportFormat 一致，双方的 sportKey 也必须一致。
 *
 * @param {Object} plugin 协会插件
 * @param {Object} adapter SportAdapter
 * @returns {Object} 已注册的协会插件
 */
function registerAssociationWithAdapter(plugin, adapter) {
  if (plugin && plugin.sportType === SPORT_TYPE.TEAM
    && (!adapter || !adapter.meta || adapter.meta.sportFormat !== plugin.teamSportFormat)) {
    throw new Error(`协会 ${plugin.id} 的 SportAdapter 与 teamSportFormat 不一致`);
  }
  if (plugin?.sportType === SPORT_TYPE.TEAM && adapter.meta.sportKey !== plugin.sportKey) {
    throw new Error(`协会 ${plugin.id} 的 SportAdapter 与 sportKey 不一致`);
  }
  const assoc = registerAssociationPlugin(plugin);
  try {
    registerSportAdapter(adapter);
  } catch (err) {
    unregisterAssociationPlugin(plugin.id);
    throw err;
  }
  return assoc;
}

/**
 * 转换为兼容旧 `teamSportStrategy` 的扁平对象（附带完整 `adapter` 引用）。
 */
function toLegacyStrategy(adapter) {
  if (!adapter) return null;
  return Object.freeze({
    sportFormat: adapter.meta.sportFormat,
    defaultPresetKey: adapter.rules.defaultPresetKey,
    normalizeRules: adapter.rules.normalizeRules,
    formatRules: adapter.rules.formatRules,
    defaultRules: adapter.rules.defaultRules,
    computeTable: adapter.standings.computeTable,
    supportsLiveScore: adapter.meta.supportsLiveScore,
    supportsMatchData: adapter.meta.supportsMatchData,
    adapter,
  });
}

module.exports = {
  getSportAdapter,
  getSportAdapterFor,
  listSportAdapters,
  listTemplateSportAdapters,
  registerSportAdapter,
  unregisterSportAdapter,
  registerAssociationWithAdapter,
  toLegacyStrategy,
};
