#!/usr/bin/env node
/**
 * T-06 真云校准探针。使用生产 wx-server-sdk 2.6.3 的底层 @cloudbase/node-sdk 2.9.1。
 * 测试环境须建好 calibration_probe。实测步骤见 docs/T06-上线准入执行剧本.md。
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { isRetryableTxConflict } = require('../src/server/services/tx-retry.js');
const { COLLECTIONS } = require('../cloudfunctions/data/src/repository.js');

const SDK_NAME = '@cloudbase/node-sdk';
const SDK_VERSION = '2.9.1';
const PROBE_COLLECTION = 'calibration_probe';
const MISSING_COLLECTION_CODES = new Set(['DATABASE_COLLECTION_NOT_EXIST', '-502005']);

function usage() {
  console.log(`
T-06 真云校准探针（仅测试环境）

  node tools/cloud-calibration.cjs conflict [--rounds 10] [--env <id>] [--json]
  node tools/cloud-calibration.cjs batch [--ops 60] [--rounds 5] [--env <id>] [--json]
  node tools/cloud-calibration.cjs collections [--seed-out <path>] [--env <id>] [--json]
  node tools/cloud-calibration.cjs clean [--env <id>] [--json]
  node tools/cloud-calibration.cjs --print-payload
`);
}

function resolveEnv(argv, envVars = process.env) {
  const flag = argv.indexOf('--env');
  const env = flag === -1 ? envVars.CLOUD_ENV_ID : argv[flag + 1];
  if (!env || env.startsWith('-') || env !== env.trim()) {
    throw new Error('请用 --env <id> 或 CLOUD_ENV_ID 显式指定独立测试云环境。');
  }
  return env;
}

function initCloud(env) {
  const { TCB_SECRET_ID: secretId, TCB_SECRET_KEY: secretKey, TCB_SESSION_TOKEN: sessionToken } = process.env;
  if (!secretId || !secretKey) {
    throw new Error('请在当前终端设置测试环境凭据 TCB_SECRET_ID、TCB_SECRET_KEY。临时凭据另需 TCB_SESSION_TOKEN。');
  }
  let installedVersion;
  try {
    installedVersion = require('@cloudbase/node-sdk/package.json').version;
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (installedVersion !== SDK_VERSION) {
    throw new Error(`请在仓库根目录执行 npm install --no-save --package-lock=false ${SDK_NAME}@${SDK_VERSION}`);
  }
  const cloudbase = require('@cloudbase/node-sdk');
  return cloudbase.init({ env, secretId, secretKey, sessionToken, throwOnCode: true }).database();
}

function argNum(argv, flag, fallback, min, max) {
  const index = argv.indexOf(flag);
  if (index < 0) return fallback;
  const n = Number(argv[index + 1]);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${flag} 需为 ${min}–${max} 的整数`);
  }
  return n;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

function errorShape(err) {
  return {
    errCode: err?.errCode ?? err?.code ?? null,
    errMsg: err?.errMsg || err?.message || String(err),
    isRetryable: isRetryableTxConflict(err),
  };
}

function checked(response) {
  if (!response || typeof response !== 'object') throw new Error('CloudBase 返回了无效响应。');
  if (response.code || response.errCode) throw response;
  return response;
}

function queryRows(response) {
  const { data } = checked(response);
  if (!Array.isArray(data)) throw new Error('CloudBase 查询结果缺少 data 数组。');
  return data;
}

function probeDoc(data, id, probe) {
  if (!data || data._id !== id || data.probe !== probe || !Number.isSafeInteger(data.value) || data.value < 0) {
    throw new Error(`探针文档 ${id} 缺失或内容异常。`);
  }
  return data;
}

async function readProbe(coll, id, probe) {
  const [data] = queryRows(await coll.doc(id).get());
  return probeDoc(data, id, probe);
}

async function createProbe(coll, id, probe) {
  const { id: insertedId } = checked(await coll.add({ _id: id, probe, value: 0 }));
  if (insertedId !== id) throw new Error(`探针文档 ${id} 创建未获确认。`);
}

async function updateProbe(doc, value, fields = {}) {
  const { updated } = checked(await doc.update({ value, ...fields }));
  if (updated !== 1) throw new Error(`探针更新应影响 1 条文档，实际为 ${updated}。`);
}

async function rollback(transaction) {
  if (!transaction) return;
  try {
    await transaction.rollback();
  } catch (_) {
    // 云端可能已结束该事务，保留原操作错误供排查。
  }
}

async function conflict(db, rounds) {
  const docId = `tx_${crypto.randomBytes(12).toString('hex')}`;
  const coll = db.collection(PROBE_COLLECTION);
  await createProbe(coll, docId, 'conflict');
  if ((await readProbe(coll, docId, 'conflict')).value !== 0) throw new Error('冲突探针初值应为 0。');

  const lanes = await Promise.all(Array.from({ length: rounds }, async (_, index) => {
    const lane = index + 1;
    const started = performance.now();
    let transaction;
    let phase = 'start';
    try {
      transaction = await db.startTransaction();
      phase = 'read';
      const target = transaction.collection(PROBE_COLLECTION).doc(docId);
      // node-sdk 2.9.1 的事务点读返回对象，普通点读返回数组。
      const current = probeDoc(checked(await target.get()).data, docId, 'conflict');
      phase = 'update';
      await updateProbe(target, current.value + 1, { lastLane: lane });
      phase = 'commit';
      checked(await transaction.commit());
      return { lane, ok: true, ms: performance.now() - started };
    } catch (err) {
      const shape = errorShape(err);
      const isConflict = (phase === 'update' || phase === 'commit')
        && (shape.isRetryable || shape.errCode === 'DATABASE_TRANSACTION_CONFLICT');
      await rollback(transaction);
      return { lane, ok: false, phase, isConflict, ...shape, ms: performance.now() - started };
    }
  }));

  const succeeded = lanes.filter(row => row.ok);
  const conflicts = lanes.filter(row => row.isConflict);
  const unexpectedFailureCount = lanes.length - succeeded.length - conflicts.length;
  const retryableHitCount = conflicts.filter(row => row.isRetryable).length;
  const codeHistogram = Object.create(null);
  for (const row of conflicts) {
    const key = String(row.errCode);
    codeHistogram[key] ??= { errCode: row.errCode, count: 0, sampleErrMsg: row.errMsg, isRetryable: true };
    codeHistogram[key].count += 1;
    codeHistogram[key].isRetryable &&= row.isRetryable;
  }

  let committedValue = null;
  let lastCommittedLane = null;
  let readBackError = null;
  try {
    const persisted = await readProbe(coll, docId, 'conflict');
    committedValue = persisted.value;
    lastCommittedLane = persisted.lastLane ?? null;
  } catch (err) {
    readBackError = errorShape(err);
  }

  const readBackVerified = succeeded.length > 0 && committedValue === succeeded.length
    && succeeded.some(row => row.lane === lastCommittedLane);
  const passed = readBackVerified && conflicts.length > 0 && unexpectedFailureCount === 0
    && retryableHitCount === conflicts.length;
  let conclusion = '已观测到事务冲突，重试规则全部命中，回读与成功提交一致。';
  if (!readBackVerified) conclusion = '回读与成功提交不一致，排查点读、写入与提交结果后重测。';
  else if (unexpectedFailureCount) conclusion = '出现非冲突失败，按 lanes 的 phase、errCode 与 errMsg 排查。';
  else if (!conflicts.length) conclusion = '未观测到事务冲突，增加并发路数后重测。';
  else if (!passed) conclusion = '存在未命中重试规则的冲突，记录原始错误并在修正后重测。';

  return {
    passed, rounds, docId, successCount: succeeded.length, conflictCount: conflicts.length, unexpectedFailureCount,
    codeHistogram, retryableHitCount, lanes, committedValue, lastCommittedLane, readBackVerified, readBackError, conclusion,
  };
}

async function batch(db, ops, rounds) {
  const runId = `batch_${crypto.randomBytes(12).toString('hex')}`;
  const coll = db.collection(PROBE_COLLECTION);
  const ids = Array.from({ length: ops }, (_, i) => `${runId}_${String(i).padStart(3, '0')}`);
  for (const id of ids) await createProbe(coll, id, 'batch');

  const rows = [];
  for (let round = 1; round <= rounds; round += 1) {
    const started = performance.now();
    let transaction;
    let phase = 'start';
    try {
      transaction = await db.startTransaction();
      phase = 'update';
      const target = transaction.collection(PROBE_COLLECTION);
      for (const id of ids) await updateProbe(target.doc(id), round);
      phase = 'commit';
      checked(await transaction.commit());
      transaction = null;
      const ms = performance.now() - started;
      phase = 'verify';
      for (const id of ids) {
        const { value } = await readProbe(coll, id, 'batch');
        if (value !== round) throw new Error(`探针 ${id} 回读值 ${value}，预期 ${round}。`);
      }
      rows.push({ round, ok: true, ms });
    } catch (err) {
      await rollback(transaction);
      rows.push({ round, ok: false, ms: null, phase, ...errorShape(err) });
    }
  }

  const durations = rows.filter(row => row.ok).map(row => row.ms).sort((a, b) => a - b);
  const p50Ms = percentile(durations, 50);
  const p95Ms = percentile(durations, 95);
  const successRate = durations.length / rounds;
  const passed = successRate === 1 && p95Ms <= 5000;
  let batchJobMaxOpsAdvice;
  if (durations.length === 0) {
    batchJobMaxOpsAdvice = '没有通过回读校验的写入，先排查错误后重测。';
  } else if (p95Ms > 10000 || successRate < 0.95) {
    batchJobMaxOpsAdvice = '排查失败后可将 BATCH_JOB_MAX_OPS 降至 40 重测；仍不稳定再试 20。';
  } else if (!passed) {
    batchJobMaxOpsAdvice = '可将 BATCH_JOB_MAX_OPS 降至 40 并按新预算重测。';
  } else {
    batchJobMaxOpsAdvice = `本次测量支持 BATCH_JOB_MAX_OPS=${ops}。`;
  }
  return {
    passed, runId, opsPerBatch: ops, roundCount: rounds, verifiedRoundCount: durations.length, p50Ms, p95Ms, successRate,
    rounds: rows, batchJobMaxOpsAdvice,
  };
}

async function collections(db, expected, seedOut) {
  const existing = [];
  const missing = [];
  const unverified = [];
  // Node 数据 SDK 不提供管理面集合枚举。只读取每个预期集合至多一条记录的 _id。
  for (const name of expected) {
    try {
      queryRows(await db.collection(name).field({ _id: true }).limit(1).get());
      existing.push(name);
    } catch (err) {
      const shape = errorShape(err);
      if (MISSING_COLLECTION_CODES.has(String(shape.errCode))) missing.push(name);
      else unverified.push({ collection: name, ...shape });
    }
  }

  let seedWrittenTo = null;
  if (seedOut) {
    const { createSchoolSeed } = require('../src/mock/school-seed.js');
    const { schools, colleges, schoolAssociations } = createSchoolSeed();
    fs.writeFileSync(seedOut, JSON.stringify({ schools, colleges, schoolAssociations }, null, 2), 'utf8');
    seedWrittenTo = seedOut;
  }

  return {
    passed: missing.length === 0 && unverified.length === 0,
    expectedCount: expected.length, existingProbeCount: existing.length,
    missingCount: missing.length, missing, unverifiedCount: unverified.length, unverified, seedWrittenTo,
  };
}

async function clean(db) {
  const coll = db.collection(PROBE_COLLECTION);
  let removed = 0;
  let cursor = null;
  for (;;) {
    const query = cursor ? coll.where({ _id: db.command.gt(cursor) }) : coll;
    const rows = queryRows(await query.orderBy('_id', 'asc').limit(100).get());
    if (!rows.length) break;
    for (const row of rows) {
      if (!row || typeof row._id !== 'string' || !row._id) throw new Error('清理列表缺少有效文档 ID。');
      if (row.probe !== 'conflict' && row.probe !== 'batch') continue;
      const { deleted } = checked(await coll.doc(row._id).remove());
      if (deleted !== 1) throw new Error(`探针文档 ${row._id} 删除未获确认。`);
      removed += deleted;
    }
    cursor = rows[rows.length - 1]._id;
    if (rows.length < 100) break;
  }
  return { passed: true, collection: PROBE_COLLECTION, removed };
}

function printPayload() {
  console.log(`
云开发控制台 → 云函数 data → 云端测试（事件 JSON）：

  {
    "protocolVersion": 2,
    "schoolId": "muc",
    "association": "pkb",
    "action": "getSchoolHomeSummary",
    "payload": {}
  }

控制台可核对单个 action 的返回；并发冲突和批写需在测试环境用本脚本执行。
`);
}

async function run(argv, connect = initCloud) {
  const command = argv[0];
  const env = resolveEnv(argv);
  let result;
  switch (command) {
    case 'conflict': {
      const rounds = argNum(argv, '--rounds', 10, 2, 50);
      result = await conflict(connect(env), rounds);
      break;
    }
    case 'batch': {
      const ops = argNum(argv, '--ops', 60, 1, 100);
      const rounds = argNum(argv, '--rounds', 5, 1, 20);
      result = await batch(connect(env), ops, rounds);
      break;
    }
    case 'collections': {
      const seedOutIdx = argv.indexOf('--seed-out');
      const seedOut = argv[seedOutIdx + 1];
      if (seedOutIdx >= 0 && (!seedOut || seedOut.startsWith('-'))) {
        throw new Error('--seed-out 需提供输出路径。');
      }
      const expected = [...new Set(Object.values(COLLECTIONS))].sort();
      result = await collections(connect(env), expected, seedOutIdx >= 0 ? seedOut : null);
      break;
    }
    case 'clean':
      result = await clean(connect(env));
      break;
    default:
      throw new Error(`未知命令 ${command}。请使用 --help 查看用法。`);
  }
  return { command, env, sdkName: SDK_NAME, sdkVersion: SDK_VERSION, ...result };
}

async function main(argv = process.argv.slice(2), connect = initCloud) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    usage();
    return 0;
  }
  if (argv.includes('--print-payload')) {
    printPayload();
    return 0;
  }
  try {
    const report = await run(argv, connect);
    if (!argv.includes('--json')) console.log(report.passed ? '校准通过' : '校准未通过');
    console.log(JSON.stringify(report, null, 2));
    return report.passed ? 0 : 1;
  } catch (err) {
    const report = { command: argv[0], passed: false, error: errorShape(err) };
    if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else console.error(`校准失败：${report.error.errMsg}`);
    return 1;
  }
}

if (require.main === module) {
  main().then(exitCode => { process.exitCode = exitCode; });
}

module.exports = { main, run };
