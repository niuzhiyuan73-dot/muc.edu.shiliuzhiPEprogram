const valueAt = (row, field) => field.split('.').reduce((value, key) => value == null ? undefined : value[key], row);
const CMD = Symbol.for('db.command');

function bsonRank(val) {
  if (val === undefined || val === null) return 1;
  if (typeof val === 'number') return 2;
  if (typeof val === 'string') return 3;
  if (Array.isArray(val)) return 5;
  if (typeof val === 'boolean') return 6;
  if (val instanceof Date) return 7;
  if (typeof val === 'object') return 4;
  return 8;
}
function compareCodePoint(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left === right) return 0;
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const ca = left.codePointAt(i);
    const cb = right.codePointAt(j);
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return i < left.length ? 1 : -1;
}

function bsonCompare(a, b) {
  const ra = bsonRank(a);
  const rb = bsonRank(b);
  if (ra !== rb) return ra - rb;
  if (a === b) return 0;
  if (ra === 3) return compareCodePoint(a, b);
  if (ra === 4) return 0;
  return a < b ? -1 : 1;
}

/** Evaluates the SDK stages independently of the application directory search implementation. */
function directoryDatabase(tables) {
  const traces = [], returned = [];
  const expression = (value, row) => {
    if (typeof value === 'string' && value.startsWith('$')) return valueAt(row, value.slice(1));
    if (Array.isArray(value)) return value.map(item => expression(item, row));
    if (!value || typeof value !== 'object') return value;
    if (value.literal !== undefined) return value.literal;
    if (value.op === 'cond') return expression(value.args.if, row) ? expression(value.args.then, row) : expression(value.args.else, row);
    const args = value.args && expression(value.args, row);
    switch (value.op) {
      case 'ifNull': return args[0] == null ? args[1] : args[0];
      case 'indexOfCP': {
        const hay = String(args[0] || '');
        const needle = String(args[1] || '');
        if (!needle) return 0;
        const chars = Array.from(hay);
        const needleChars = Array.from(needle);
        for (let i = 0; i <= chars.length - needleChars.length; i += 1) {
          let hit = true;
          for (let j = 0; j < needleChars.length; j += 1) {
            if (chars[i + j] !== needleChars[j]) { hit = false; break; }
          }
          if (hit) return i;
        }
        return -1;
      }
      case 'strLenCP': {
        const str = Array.isArray(args) ? args[0] : args;
        return Array.from(String(str == null ? '' : str)).length;
      }
      case 'substrCP': {
        const chars = Array.from(String(args[0] || ''));
        const start = Math.max(0, Number(args[1]) || 0);
        const len = Math.max(0, Number(args[2]) || 0);
        return chars.slice(start, start + len).join('');
      }
      case 'concat': return args.map(item => (item == null ? '' : String(item))).join('');
      case 'subtract': return Number(args[0]) - Number(args[1]);
      case 'in': return Array.isArray(args[1]) && args[1].includes(args[0]);
      case 'toLower': {
        const str = Array.isArray(args) ? args[0] : args;
        return String(str == null ? '' : str).toLowerCase();
      }
      case 'eq': return args[0] === args[1];
      case 'neq': return args[0] !== args[1];
      case 'gte': return bsonCompare(args[0], args[1]) >= 0;
      case 'lt': return bsonCompare(args[0], args[1]) < 0;
      case 'and': return args.every(Boolean);
      case 'or': return args.some(Boolean);
      default: throw new Error(`unsupported expression: ${JSON.stringify(value)}`);
    }
  };
  const matches = (row, query) => {
    if (query && query[CMD] === 'or') return query.value.some(item => matches(row, item));
    if (query && query[CMD] === 'and') return query.value.every(item => matches(row, item));
    return Object.entries(query).every(([field, cond]) => {
      if (field === '$or') return cond.some(item => matches(row, item));
      const value = valueAt(row, field);
      if (cond && cond[CMD]) {
        if (cond[CMD] === 'gt') return (typeof value === 'string' && typeof cond.value === 'string')
          ? compareCodePoint(value, cond.value) > 0
          : value > cond.value;
        if (cond[CMD] === 'gte') return (typeof value === 'string' && typeof cond.value === 'string')
          ? compareCodePoint(value, cond.value) >= 0
          : value >= cond.value;
        throw new Error(`unsupported command operator: ${cond[CMD]}`);
      }
      if (!cond || typeof cond !== 'object') return value === cond;
      return Object.entries(cond).every(([op, expected]) => {
        if (op === '$gt') return value > expected;
        if (op === '$gte') return value >= expected;
        if (op === '$ne') return value !== expected;
        if (op === '$exists') return (value !== undefined) === expected;
        throw new Error(`unsupported query operator: ${op}`);
      });
    });
  };
  const command = {
    or: list => ({ [CMD]: 'or', value: list }),
    and: list => ({ [CMD]: 'and', value: list }),
    gt: value => ({ [CMD]: 'gt', value }),
    gte: value => ({ [CMD]: 'gte', value }),
    aggregate: Object.fromEntries([
      'ifNull', 'indexOfCP', 'strLenCP', 'substrCP', 'concat', 'subtract', 'in', 'toLower',
      'eq', 'neq', 'gte', 'lt', 'and', 'or', 'cond',
    ].map(op => [op, args => ({ op, args })])),
  };
  command.aggregate.literal = literal => ({ literal });
  const db = { traces, returned, command, collection: name => ({ aggregate: () => {
    const stages = [];
    const api = Object.fromEntries(['match', 'lookup', 'unwind', 'project', 'addFields', 'sort', 'limit', 'count'].map(kind => [kind, spec => {
      stages.push([kind, spec]); return api;
    }]));
    api.end = async () => {
      traces.push(stages);
      const source = typeof tables === 'function' ? tables() : tables;
      let rows = source[name].map(row => ({ ...row }));
      for (const [kind, spec] of stages) {
        if (kind === 'match') rows = rows.filter(row => matches(row, spec));
        if (kind === 'lookup') rows = rows.map(row => ({ ...row,
          [spec.as]: source[spec.from].filter(other => valueAt(row, spec.localField) === valueAt(other, spec.foreignField)) }));
        if (kind === 'unwind') rows = rows.flatMap(row => valueAt(row, spec.slice(1)).map(value => ({ ...row, [spec.slice(1)]: value })));
        if (kind === 'project') rows = rows.map(row => Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== 0)
          .map(([key, value]) => [key, value === 1 ? row[key] : expression(value, row)])));
        if (kind === 'addFields') rows = rows.map(row => ({ ...row, ...Object.fromEntries(Object.entries(spec).map(([key, value]) => [key, expression(value, row)])) }));
        if (kind === 'sort') rows.sort((a, b) => {
          for (const [field, direction] of Object.entries(spec)) {
            if (a[field] !== b[field]) {
              const cmp = (typeof a[field] === 'string' && typeof b[field] === 'string')
                ? compareCodePoint(a[field], b[field])
                : (a[field] < b[field] ? -1 : 1);
              return cmp * direction;
            }
          }
          return 0;
        });
        if (kind === 'limit') rows = rows.slice(0, spec);
        if (kind === 'count') rows = rows.length ? [{ [spec]: rows.length }] : [];
      }
      returned.push(rows.length);
      return { list: rows };
    };
    return api;
  } }) };
  return db;
}

module.exports = { directoryDatabase };
