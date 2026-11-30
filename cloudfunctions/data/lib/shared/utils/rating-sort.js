/**
 * 等级榜排序键的物化口径（唯一来源）
 * ============================================================
 * 【为什么需要物化】
 * 等级榜的排序键是五段：elo → 胜率 → 胜场 → 最近比赛 → 编号。其中胜率、最近比赛
 * 原先只在聚合管道的 `$project` 里现算（`rank-page.js` 的 `sortWinRate` / `sortLast`），
 * 不是文档字段，导致「我在本项目排第几」只能跑一次全池双 lookup 聚合来数 before。
 *
 * 把五段键物化到评级文档后，`before` 与 `total` 都能像积分榜那样用
 * `where(keyset) + count` 下推到数据库，不再逐条读文档做关联。
 *
 * 【口径必须唯一】
 * 写入端（评级结算/调整/档案同步）与读取端（云端聚合 + 内存榜）都必须调用本模块，
 * 任何一方自己算都会造成「写进去的键」与「查询用的键」分叉——表现为名次错乱且
 * 极难定位。常量（WIN_RATE_SCALE / 哨兵时间）也收在这里，不再各自复制一份。
 *
 * 【字段清单】
 *   sortElo      number  elo 的别名（ifNull 0）
 *   sortWinRate  number  胜率 × 1e12 截断（played=0 记 0）
 *   sortWins     number  胜场数（ifNull 0）
 *   sortLast     string  最近比赛时间，缺失用哨兵（保证升序时排最后）
 *   sortUserId   string  用户编号（升序，五段键的最终裁决位）
 *
 * 【排序方向】
 *   elo↓  胜率↓  胜场↓  最近比赛↑  编号↑
 * ============================================================
 */

/** 胜率倍率：与历史聚合口径一致，整数化后避免浮点比较误差。 */
const WIN_RATE_SCALE = 1e12;
/** 最近比赛的哨兵：缺失时排在最后（升序方向取最大值）。 */
const LAST_MATCH_SENTINEL = '9999-12-31T23:59:59.999Z';

/** 五段排序键的字段与方向（与 rank-page.js 的 RATING_FIELDS 同源）。 */
const RATING_SORT_FIELDS = Object.freeze([
  { field: 'sortElo', direction: 'desc' },
  { field: 'sortWinRate', direction: 'desc' },
  { field: 'sortWins', direction: 'desc' },
  { field: 'sortLast', direction: 'asc' },
  { field: 'userId', direction: 'asc' },
]);

function num(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

function normalizeSortLast(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || LAST_MATCH_SENTINEL;
  }
  if (!value) return LAST_MATCH_SENTINEL;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : LAST_MATCH_SENTINEL;
}

/**
 * 从评级文档（或含同名字段的聚合行）算五段排序键。
 * 与历史 `ratingKey()` 完全同口径：胜率按 wins/(wins+losses) 截断，
 * 最近比赛缺失用哨兵，编号转字符串。
 *
 * @param {Object} row
 * @returns {[number,number,number,string,string]}
 */
function ratingSortKey(row) {
  const source = row || {};
  // 同时接受物化对象（sortElo/sortWins/sortWinRate/sortLast/userId）与
  // 原始评级文档（elo/wins/losses/lastMatchTime/userId）——写读两端口径必须同一函数。
  const elo = num(source.sortElo != null ? source.sortElo : source.elo);
  const wins = num(source.sortWins != null ? source.sortWins : source.wins);
  const losses = num(source.losses);
  const played = wins + losses;
  const winRate = source.sortWinRate != null
    ? num(source.sortWinRate)
    : (played > 0 ? Math.trunc((wins / played) * WIN_RATE_SCALE) : 0);
  return [
    elo,
    winRate,
    wins,
    normalizeSortLast(source.sortLast || source.lastMatchTime),
    String(source.userId || source.sortUserId || ''),
  ];
}

/**
 * 生成要写进评级文档的物化排序键字段（纯对象，调用方 spread 进 doc）。
 *
 * @param {Object} doc 评级文档（至少含 elo / wins / losses / lastMatchTime / userId）
 * @returns {{sortElo:number, sortWinRate:number, sortWins:number, sortLast:string, userId:string}}
 */
function materializeSortKeys(doc) {
  const wins = num(doc && doc.wins);
  const losses = num(doc && doc.losses);
  const played = wins + losses;
  return {
    sortElo: num(doc && doc.elo),
    sortWinRate: played > 0 ? Math.trunc((wins / played) * WIN_RATE_SCALE) : 0,
    sortWins: wins,
    sortLast: normalizeSortLast(doc && doc.lastMatchTime),
    userId: String((doc && doc.userId) || ''),
  };
}

module.exports = {
  WIN_RATE_SCALE,
  LAST_MATCH_SENTINEL,
  RATING_SORT_FIELDS,
  ratingSortKey,
  materializeSortKeys,
};
