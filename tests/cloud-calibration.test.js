const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { run } = require('../tools/cloud-calibration.cjs');
const { COLLECTIONS } = require('../cloudfunctions/data/src/repository.js');

function probeDatabase({ concurrent = false, dropCommittedWrite = false, zeroUpdates = false } = {}) {
  const records = new Map();
  return {
    collection(name) {
      assert.equal(name, 'calibration_probe');
      return {
        async add(fields) {
          assert.deepEqual(Object.keys(fields).sort(), ['_id', 'probe', 'value']);
          records.set(fields._id, fields);
          return { id: fields._id };
        },
        doc(id) {
          return { async get() { return { data: [records.get(id)] }; } };
        },
      };
    },
    async startTransaction() {
      const snapshot = new Map(records);
      const pending = new Map();
      return {
        collection(name) {
          assert.equal(name, 'calibration_probe');
          return {
            doc(id) {
              return {
                async get() { return { data: snapshot.get(id) }; },
                async update(fields) {
                  assert.equal(typeof fields.value, 'number');
                  if (zeroUpdates) return { updated: 0 };
                  pending.set(id, { ...snapshot.get(id), ...fields });
                  return { updated: 1 };
                },
              };
            },
          };
        },
        async commit() {
          for (const [id, record] of pending) {
            if (concurrent && snapshot.get(id) !== records.get(id)) {
              return { code: 'DATABASE_TRANSACTION_CONFLICT', message: 'database transaction conflict' };
            }
            if (!dropCommittedWrite) records.set(id, record);
          }
          return { requestId: 'commit' };
        },
        async rollback() {},
      };
    },
  };
}

const flags = ['--env', 'local-stub'];

test('冲突探针区分有效提交、真实冲突和实际值未写入', async () => {
  const args = ['conflict', '--rounds', '3', ...flags];
  const report = await run(args, () => probeDatabase({ concurrent: true }));
  assert.equal(report.passed, true);
  assert.equal(report.successCount, 1);
  assert.equal(report.committedValue, 1);
  assert.equal(report.conflictCount, 2);
  assert.equal(report.retryableHitCount, 2);
  assert.equal(report.readBackVerified, true);

  const lost = await run(args, () => probeDatabase({ dropCommittedWrite: true }));
  assert.equal(lost.passed, false);
  assert.equal(lost.successCount, 3);
  assert.equal(lost.readBackVerified, false);
});

test('批写仅统计更新计数和回读均达标的事务，空样本没有百分位值', async () => {
  const args = ['batch', '--ops', '2', '--rounds', '2', ...flags];
  const report = await run(args, () => probeDatabase());
  assert.equal(report.passed, true);
  assert.equal(report.verifiedRoundCount, 2);
  assert.equal(report.successRate, 1);
  assert.ok(report.p95Ms >= 0);

  for (const [options, phase] of [
    [{ zeroUpdates: true }, 'update'],
    [{ dropCommittedWrite: true }, 'verify'],
  ]) {
    const failed = await run(args, () => probeDatabase(options));
    assert.equal(failed.passed, false);
    assert.equal(failed.p50Ms, null);
    assert.equal(failed.p95Ms, null);
    assert.equal(failed.successRate, 0);
    assert.ok(failed.rounds.every(row => row.phase === phase && row.ms === null));
  }
});

test('集合检查区分空集合、明确缺失和权限未知', async () => {
  const expected = [...new Set(Object.values(COLLECTIONS))].sort();
  const [missingName, deniedName, malformedName] = expected;
  const report = await run(['collections', ...flags], () => ({
    collection(name) {
      return {
        field(projection) {
          assert.deepEqual(projection, { _id: true });
          return {
            limit(size) {
              assert.equal(size, 1);
              return {
                async get() {
                  if (name === missingName) return { code: 'DATABASE_COLLECTION_NOT_EXIST', message: 'missing' };
                  if (name === deniedName) throw { code: 'DATABASE_PERMISSION_DENIED', message: 'denied' };
                  if (name === malformedName) return {};
                  return { data: [] };
                },
              };
            },
          };
        },
      };
    },
  }));
  assert.equal(report.passed, false);
  assert.equal(report.existingProbeCount, expected.length - 3);
  assert.deepEqual(report.missing, [missingName]);
  assert.deepEqual(report.unverified.map(row => row.collection), [deniedName, malformedName]);
});

test('缺测试环境或凭据时 CLI 产生失败 JSON 和进程退出码 1', () => {
  for (const args of [[], flags]) {
    const child = spawnSync(process.execPath, ['tools/cloud-calibration.cjs', 'conflict', '--json', ...args], {
      encoding: 'utf8',
      env: { ...process.env, CLOUD_ENV_ID: '', TCB_SECRET_ID: '', TCB_SECRET_KEY: '' },
    });
    assert.equal(child.status, 1);
    assert.equal(JSON.parse(child.stdout).passed, false);
  }
});
