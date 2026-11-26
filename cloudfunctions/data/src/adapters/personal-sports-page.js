const { COLLECTIONS } = require('../repository');
const { queryPlan } = require('../../lib/server/services/personal-sports-query');

const FIELD_OP_MAP = {
  $in: 'in',
  $nin: 'nin',
  $ne: 'neq',
  $exists: 'exists',
  $gt: 'gt',
  $gte: 'gte',
  $lt: 'lt',
  $lte: 'lte',
};

/** SDK 表达式只在适配器构造，查询规格不依赖云 SDK。 */
function compileExpression(value, aggregate) {
  if (Array.isArray(value)) return value.map(item => compileExpression(item, aggregate));
  if (!value || typeof value !== 'object') return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0][0] === '$') {
    const operator = keys[0].slice(1);
    const name = operator === 'ne' ? 'neq' : operator;
    if (typeof aggregate[name] !== 'function') throw new Error(`不支持的聚合表达式：${name}`);
    return aggregate[name](compileExpression(value[keys[0]], aggregate));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compileExpression(item, aggregate)]));
}

/** 将声明式 match 条件编译为 wx-server-sdk 的 db.command 与 _.expr 表达式。 */
function compileMatch(value, command) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (!command || !command.aggregate) throw new Error('个人体育聚合查询需要 db.command 与 db.command.aggregate');
  const plain = {};
  const extra = [];
  for (const [key, item] of Object.entries(value)) {
    if (key === '$expr') {
      extra.push(command.expr(compileExpression(item, command.aggregate)));
      continue;
    }
    if (key === '$or' || key === '$and') {
      const logicName = key === '$or' ? 'or' : 'and';
      if (typeof command[logicName] !== 'function') throw new Error(`不支持的匹配操作符：${logicName}`);
      extra.push(command[logicName](item.map(cond => compileMatch(cond, command))));
      continue;
    }
    if (key[0] === '$') {
      throw new Error(`不支持的匹配操作符：${key}`);
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entries = Object.entries(item);
      if (entries.some(([op]) => op[0] === '$')) {
        const compiledOps = entries.map(([op, arg]) => {
          const method = FIELD_OP_MAP[op];
          if (!method || typeof command[method] !== 'function') {
            throw new Error(`不支持的字段匹配操作符：${op}`);
          }
          return command[method](arg);
        });
        if (compiledOps.length === 1) {
          plain[key] = compiledOps[0];
        } else {
          for (const cond of compiledOps) extra.push({ [key]: cond });
        }
        continue;
      }
    }
    plain[key] = item;
  }
  if (extra.length === 0) return plain;
  if (Object.keys(plain).length === 0 && extra.length === 1) return extra[0];
  return command.and([...(Object.keys(plain).length ? [plain] : []), ...extra]);
}

async function readPersonalSportsPage(db, command, source, auth, query) {
  if (!command || !command.aggregate) throw new Error('个人体育聚合查询需要 db.command 与 db.command.aggregate');
  const plan = queryPlan(source, auth, query);
  let page = db.collection(COLLECTIONS[plan.key]).aggregate();
  for (const [kind, spec] of plan.stages) {
    const value = kind === 'lookup' ? { from: COLLECTIONS[spec.key], localField: spec.localField, foreignField: spec.foreignField, as: spec.as }
      : kind === 'addFields' || kind === 'group' ? compileExpression(spec, command.aggregate)
        : kind === 'match' ? compileMatch(spec, command) : spec;
    page = page[kind](value);
  }
  const result = await page.end();
  const rows = result.list || result.data || [];
  return { rows: rows.slice(0, plan.limit), hasMore: rows.length > plan.limit };
}

module.exports = { readPersonalSportsPage, compileExpression, compileMatch };
