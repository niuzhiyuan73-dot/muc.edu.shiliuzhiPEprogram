/**
 * 幂等键
 * ============================================================
 * 【要防的是什么】
 * 弱网下用户连点两下「提交」，或者请求超时后客户端自动重试，都可能让同一
 * 场比赛被录入两次。等级分是零和的，重复一场比赛会让比赛双方各多算一次
 * 分，而且看不出哪里错了。发公告同理。
 *
 * 【为什么用哈希而不是查询去重】
 * 微信云开发的事务里，集合查询受限，而按 _id 读写稳定可靠。于是把
 * 「这位会员在这个时间用这个比分打了这场比赛」压成一个自然键，直接当成
 * 文档 _id：第二次提交会撞上同一个 _id，事务里读到已存在就知道是重试。
 * 不需要查询，不需要唯一索引，也不需要额外的去重表。
 *
 * 【键里为什么包含录入人】
 * 不同的人确实可能在不同场次报出完全相同的四人组合与比分——那是两场
 * 真实比赛。用录入人把这种巧合区分开，避免误判成重复。
 * ============================================================
 */

const crypto = require('crypto');
const { schoolAccountKey } = require('../../lib/shared/utils/school.js');

/**
 * 把若干字段拼成定长十六进制摘要。
 * @param {Array<*>} parts
 * @returns {string} 32 位十六进制
 */
function digest(parts) {
  return crypto
    .createHash('md5')
    .update(parts.map((part) => String(part === null || part === undefined ? '' : part)).join('|'))
    .digest('hex');
}

/**
 * 把协会并进摘要输入。
 *
 * 【为什么并进摘要、而不是给主键加前缀】
 * 给主键加 `{assoc}_` 前缀会让代码里长出「某些协会带前缀、某些不带」的分支，
 * 还要把旧数据的 _id 全部重排。并进摘要输入则前缀一律不变，跨协会同名内容
 * 因摘要不同而永不碰撞，旧文档的 _id 也原样保留。
 *
 * 【为什么缺字段时不并入】
 * 改造前的旧文档没有 association。对它们保持旧算法（摘要输入不变），_id 就
 * 与历史一致；写过之后带上 association 的文档，摘要多一段、自然是新键。
 *
 * @param {Array<*>} parts
 * @param {string} [association]
 * @returns {Array<*>}
 */
function withAssociation(parts, association) {
  return association ? [...parts, association] : parts;
}

/**
 * 比赛的自然键。
 * 队伍成员先排序，避免「A 队里两人顺序不同」被误判成两场不同的比赛。
 *
 * @param {Object} record buildMatchRecord 产出的记录
 * @returns {string} 可直接用作 _id
 */
function matchNaturalKey(record) {
  return `m_${digest(
    withAssociation(
      [
        record.pool,
        [...record.teamA].sort().join(','),
        [...record.teamB].sort().join(','),
        record.scoreA.join(','),
        record.scoreB.join(','),
        new Date(record.matchTime).toISOString(),
        record.recorder || '',
      ],
      record.association
    )
  )}`;
}

/**
 * 会员记录的主键：一个 OpenID 只对应一个账号。
 * 用它当 _id，重复提交入会申请就会落到同一条文档上。
 *
 * 【为什么与协议 2 用的是同一把键】
 * 从前这里是 `u_ + md5(openId)`，而协议 2 开户走 `utils/school.js` 的
 * `schoolAccountKey(openId)` = `acc:<openId>`。同一微信身份若既走过旧注册、
 * 又走协议 2 注册，就会留下两条账号文档，此后「解析到哪条」不确定，表现为
 * 「注册过却进不去」「榜单里没有我」（2026-10-16 只读审计 H5 / P1）。
 *
 * 产品已定「旧协议完全下线」，那 `u_` 键就没有存在理由；这里直接复用协议 2
 * 的键生成，两套协议从此落到**同一条账号文档**上。趁线上还没有真实数据统一，
 * 成本接近零；等跑出真实数据再改就得附迁移脚本。
 *
 * @param {string} openId
 * @returns {string} 可直接用作 _id
 */
function memberKey(openId) {
  return schoolAccountKey(openId);
}

module.exports = {
  digest,
  matchNaturalKey,
  memberKey,
};
