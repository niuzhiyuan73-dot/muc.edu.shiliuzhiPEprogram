/**
 * 协会空间的读取、管理、参加资格（纯判定）
 * ============================================================
 * 空间内容（分组、通知、训练、成员名录）比学校浏览更窄：**只有本协会的有效会员
 * 与空间管理者能读**。现有的 canReadSchool 允许任何有效账号跨校只读，直接拿来
 * 放行空间名单会把别协会的内部信息漏出去，所以这里另立一把更严的锁。
 *
 * 【三种资格，互不替代】
 *   · 读空间：本协会有效会员，或空间管理者（含平台管理员）；
 *   · 管空间：学校管理员、协会负责人、平台管理员（复用 manageAssociation）；
 *   · 参加：只有本协会有效会员（平台管理员的管理权不自动赋予参训资格）。
 *
 * 【为什么参加资格不直接用 participate】
 * canSchoolAction 的 participate 只证明「本校有效身份 + 学校协会启用」，与旧
 * 代码里的语义一致，本模块直接复用它作为本协会会员资格的事实来源；活动的小组
 * 限制在它之上叠加（见 association-audience.js）。管理权与参加资格分别判断，
 * 管理者本人要参赛也必须满足 membership 资格。
 * ============================================================
 */

const {
  canSchoolAction, isPlatformAdminCtx, isLocalActiveMember, schoolReadable, isActiveCollegeHost,
} = require('./school-permission.js');
const { SPORT_TYPE, isTeamSport } = require('../../shared/utils/associations.js');
const { getBuiltinAssociation } = require('../../shared/associations/registry.js');
const { ASSOCIATION_ENGINE } = require('../../shared/associations/custom.js');
const { EVENT_HOST_SCOPE, EVENT_VISIBILITY } = require('../../shared/utils/constants.js');

/**
 * 能不能管理本协会空间（建组、选人、发通知、发训练、确认签到）。
 * @param {Object} ctx
 * @returns {boolean}
 */
function canManageAssociationSpace(ctx) {
  return canSchoolAction(ctx, 'manageAssociation', ctx);
}

/**
 * 是不是本协会**有效会员**——能读空间内容、能报名参加活动。
 * 口径：有效平台账号 + 本校有效学校身份 + primarySchoolId 匹配 + 学校与协会启用。
 * @param {Object} ctx
 * @returns {boolean}
 */
function canParticipateInAssociation(ctx) {
  return canSchoolAction(ctx, 'participate', ctx);
}

/**
 * 能不能读取本协会空间内容与成员名录。
 * 比 canReadSchool 严：外校只读浏览不给内部名单。
 * @param {Object} ctx
 * @returns {boolean}
 */
function canReadAssociationSpace(ctx) {
  if (!schoolReadable(ctx)) return false;
  return isPlatformAdminCtx(ctx) || isLocalActiveMember(ctx);
}

function supportsPersonalMatches(config) {
  return Boolean(config && config.sportType !== SPORT_TYPE.TEAM
    && config.engineType !== ASSOCIATION_ENGINE.RANKING_ONLY);
}

/** 团队项目或名次公示项目不得走个人比赛录分 / 结算入口。 */
function personalScoreBlocker(ctx) {
  // 云端只在本次请求中解析自定义项目，不能只查进程内的内置注册表。
  const config = ctx && ctx.associationConfig;
  if (config ? config.sportType === SPORT_TYPE.TEAM : isTeamSport(ctx && ctx.association)) {
    return '该协会为团队项目，比赛成绩请在球队赛事中录入';
  }
  if (config && config.engineType === ASSOCIATION_ENGINE.RANKING_ONLY) {
    return '名次公示项目不能录入个人比分';
  }
  return '';
}

/** 团队项目或名次公示项目不得发布 / 报名 / 抽签 / 开赛个人赛事。 */
function personalEventBlocker(ctx) {
  const config = ctx && ctx.associationConfig;
  if (config && config.engineType === ASSOCIATION_ENGINE.RANKING_ONLY) {
    return '名次公示项目仅支持学院名次公示，不支持个人赛事与个人比分录入';
  }
  if (config ? config.sportType === SPORT_TYPE.TEAM : isTeamSport(ctx && ctx.association)) {
    return '该协会为团队项目，请使用球队赛事流程';
  }
  return '';
}

/** 服务端按项目配置校验计分方式，防止网球计分写入普通项目或反向错写。 */
function scoringModeBlocker(ctx, record) {
  const config = (ctx && ctx.associationConfig) || getBuiltinAssociation(ctx && ctx.association);
  const expected = config && config.format && config.format.scoring === 'tennis' ? 'tennis' : 'point';
  const actual = record && record.scoring === 'tennis' ? 'tennis' : 'point';
  if (actual === 'tennis' && expected !== 'tennis') {
    return '当前项目不支持网球计分方式，网球比赛请在网球协会中录入';
  }
  if (expected === 'tennis' && actual !== 'tennis') {
    return '网球项目请使用网球计分方式录入比分';
  }
  return '';
}

/** 判断是否为院级主办赛事（个人/双打或团队赛）。 */
function isCollegeHostedEvent(event) {
  return Boolean(event && event.hostScope === EVENT_HOST_SCOPE.COLLEGE && event.hostCollegeId);
}

/** 能不能管理某场赛事：协会管理者，或持有 college_host 的主办学院部长/协管。 */
function canManageHostedEvent(ctx, event) {
  if (canManageAssociationSpace(ctx)) return true;
  return isCollegeHostedEvent(event) && isActiveCollegeHost(ctx, event.hostCollegeId);
}

/** 能不能查看某场赛事（college_only 仅主办学院成员与管理者可见）。 */
function canViewHostedEvent(ctx, event) {
  if (!canReadAssociationSpace(ctx)) return false;
  if (!isCollegeHostedEvent(event) || event.visibility !== EVENT_VISIBILITY.COLLEGE_ONLY) return true;
  if (canManageAssociationSpace(ctx) || isActiveCollegeHost(ctx, event.hostCollegeId)) return true;
  return Boolean(isLocalActiveMember(ctx) && ctx.schoolMember.collegeId === event.hostCollegeId);
}

module.exports = {
  canManageAssociationSpace,
  canParticipateInAssociation,
  canReadAssociationSpace,
  isCollegeHostedEvent,
  canManageHostedEvent,
  canViewHostedEvent,
  supportsPersonalMatches,
  personalScoreBlocker,
  personalEventBlocker,
  scoringModeBlocker,
};
