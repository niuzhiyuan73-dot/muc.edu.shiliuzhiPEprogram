#!/usr/bin/env node
/**
 * 赛季积分物化回填 · CLI
 * ============================================================
 * 【为什么需要它】`pointsSchemaVersion` 只在写路径落库（结算 / 签到确认 / 取消
 * 训练）。存量赛季没有这个字段，读端会一直判定「未物化」并回退实时聚合——
 * 千人级学校打开一次积分榜就是一次 O(M×(E+R)) 的扫描。部署后必须对每个协会
 * 跑一次本脚本，把这个开关打开。
 *
 * 用法（先 dry-run 看清影响面，再 --apply）：
 *
 *   node tools/backfill-season-points.js --school=muc
 *   node tools/backfill-season-points.js --school=muc --apply
 *   node tools/backfill-season-points.js --school=muc --association=pkb --apply
 *   node tools/backfill-season-points.js --adapter=memory            # 本地演练
 *
 * 可选参数：
 *   --school=<id>          必填（--adapter=memory 时缺省 muc）
 *   --association=<id>     只跑一个协会；缺省跑该校**已启用**的全部协会
 *   --max-read-rows=<n>    整表读上限，默认 200000（离线任务，可高于请求预算）
 *   --max-facts=<n>        单协会签到扫描上限，默认 30000（写入 REFRESH_FACT_MAX）
 *   --adapter=memory       用演示种子在内存里演练，不连云
 *   --apply                真正写库；不带则只打印 planned（dry-run）
 *
 * 云环境凭据（@cloudbase/node-sdk）：
 *   TCB_ENV / TCB_SECRET_ID / TCB_SECRET_KEY，或 CLOUDBASE_ENV 等；
 *   需先 `npm i @cloudbase/node-sdk`（与 tools/backfill-rating-profile.js 相同）。
 *
 * 【验收判据】同一协会连跑两遍 --apply，第二遍的 written 应为 0；
 * 再打开积分榜，`pointsSchemaVersion` 已为 3，读路径不再回退实时聚合。
 *
 * 【为什么先校验学校与协会】拼错一个字母时，四张表都会读成空、待写 0 行，
 * 脚本不报错（failed=0），收尾事务却会给这个不存在的学校**建一条赛季文档**
 * （version 0 === 快照 0）。部署前的配置错误不该变成一条脏数据。
 * ============================================================
 */

const path = require('path');

function parseArgs(argv) {
  const out = { apply: false, adapter: 'cloud' };
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const body = raw.slice(2);
    const eq = body.indexOf('=');
    const key = eq === -1 ? body : body.slice(0, eq);
    const value = eq === -1 ? '' : body.slice(eq + 1);
    if (key === 'apply') out.apply = true;
    else if (key === 'school') out.school = value;
    else if (key === 'association') out.association = value;
    else if (key === 'max-read-rows') out.maxReadRows = Number(value);
    else if (key === 'max-facts') out.maxFacts = Number(value);
    else if (key === 'adapter') out.adapter = value;
    else if (key === 'help' || key === 'h') out.help = true;
  }
  return out;
}

function usage() {
  process.stdout.write([
    '赛季积分物化回填（seasons.pointsSchemaVersion / school_members.seasonPointsByAssociation）',
    '',
    '  node tools/backfill-season-points.js --school=<id> [--association=<id>] [--apply]',
    '  node tools/backfill-season-points.js --adapter=memory [--apply]',
    '',
    '  --school=<id>          必填（memory 适配器缺省 muc）',
    '  --association=<id>     只跑一个协会；缺省跑该校已启用的全部协会',
    '  --max-read-rows=<n>    整表读上限，默认 200000',
    '  --max-facts=<n>        单协会签到扫描上限，默认 30000',
    '  --adapter=memory       用演示种子在内存里演练',
    '  --apply                真正写库（默认只打印 planned）',
    '',
  ].join('\n'));
}

/** 内存适配器：用演示种子跑一遍，验证脚本与重算路径本身（不需要云凭据）。 */
function memoryRepo() {
  // eslint-disable-next-line global-require
  const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
  // eslint-disable-next-line global-require
  const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
  return createSchoolMemoryRepo(createSchoolDemoSeed());
}

function cloudRepo() {
  let tcb;
  try {
    // eslint-disable-next-line global-require
    tcb = require('@cloudbase/node-sdk');
  } catch (err) {
    throw new Error('缺少 @cloudbase/node-sdk：请先在仓库根目录执行 npm i @cloudbase/node-sdk，或改用 --adapter=memory');
  }
  const app = tcb.init({
    env: process.env.TCB_ENV || process.env.CLOUDBASE_ENV || process.env.ENV_ID,
    secretId: process.env.TCB_SECRET_ID || process.env.SECRETID,
    secretKey: process.env.TCB_SECRET_KEY || process.env.SECRETKEY,
  });
  const db = app.database({ throwOnNotFound: false });
  // eslint-disable-next-line global-require
  const { createRepo } = require(path.join(__dirname, '..', 'cloudfunctions', 'data', 'src', 'adapters', 'cloud-repo.js'));
  return createRepo(db);
}

/**
 * 该校已启用的协会清单（按确定性主键点读，不整表读）。
 * @returns {Promise<string[]>}
 */
async function enabledAssociations(repo, schoolId, wanted) {
  // eslint-disable-next-line global-require
  const { schoolAssociationKey } = require(path.join(__dirname, '..', 'src', 'shared', 'utils', 'school.js'));
  // eslint-disable-next-line global-require
  const { allAssociations } = require(path.join(__dirname, '..', 'src', 'shared', 'utils', 'associations.js'));
  const candidates = wanted ? [wanted] : allAssociations().map((item) => item.id);
  const enabled = [];
  const missing = [];
  for (const association of candidates) {
    const row = await repo.schoolAssociations.getById(schoolAssociationKey({ schoolId, association }));
    if (row && row.status === 'active') enabled.push(association);
    else missing.push(association);
  }
  if (wanted && missing.length) {
    throw new Error(`学校 ${schoolId} 未启用协会 ${wanted}（或该协会已停用）`);
  }
  return enabled;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { usage(); return; }
  const memory = args.adapter === 'memory';
  const schoolId = args.school || (memory ? 'muc' : '');
  if (!schoolId) { usage(); process.exitCode = 1; return; }

  // 必须在 require 适配器之前设置：MAX_READ_ROWS / REFRESH_FACT_MAX 是模块加载期常量。
  if (Number.isFinite(args.maxReadRows) && args.maxReadRows > 0) {
    process.env.MAX_READ_ROWS = String(Math.floor(args.maxReadRows));
  } else if (!process.env.MAX_READ_ROWS) {
    process.env.MAX_READ_ROWS = '200000';
  }
  if (Number.isFinite(args.maxFacts) && args.maxFacts > 0) {
    process.env.REFRESH_FACT_MAX = String(Math.floor(args.maxFacts));
  }

  let repo;
  try {
    repo = memory ? memoryRepo() : cloudRepo();
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 1;
    return;
  }

  // eslint-disable-next-line global-require
  const { refreshAssociationPoints } = require(path.join(__dirname, '..', 'src', 'server', 'services', 'season-points.js'));
  // eslint-disable-next-line global-require
  const { scopeKey } = require(path.join(__dirname, '..', 'src', 'shared', 'utils', 'school.js'));

  // ── 前置校验：学校存在且启用；协会在该校启用 ─────────────────────────
  const school = await repo.schools.getById(schoolId);
  if (!school || school.schoolId !== schoolId || school.status !== 'active') {
    console.error(`学校 ${schoolId} 不存在或已停用：请核对 --school（不要用简称拼错）`);
    process.exitCode = 1;
    return;
  }
  let associations;
  try {
    associations = await enabledAssociations(repo, schoolId, args.association);
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 1;
    return;
  }
  if (!associations.length) {
    console.error(`学校 ${schoolId} 没有已启用的协会，无需回填`);
    process.exitCode = 1;
    return;
  }

  const now = new Date().toISOString();
  let failed = 0;

  for (const association of associations) {
    try {
      // 真云事务内读缺失文档的语义依赖 SDK（node-sdk 不保证 throwOnNotFound）；
      // --apply 前先补一条最小赛季文档，避免「学校从未重置过赛季」时整次失败。
      if (args.apply) {
        const id = scopeKey({ schoolId, association });
        const season = await repo.seasons.getById(id);
        if (!season) {
          await repo.seasons.set(id, {
            _id: id, schoolId, association, anchorTime: null, resetTime: null,
            seasonNumber: 1, version: 0, pointsSettledVersion: -1, createdAt: now, updatedAt: now,
          });
        }
      }
      const result = await refreshAssociationPoints(
        { repo, schoolId, association, now },
        { dryRun: !args.apply },
      );
      console.log(JSON.stringify({
        school: schoolId, association, apply: args.apply,
        version: result.version, total: result.total, planned: result.planned,
        written: result.written, cleared: result.cleared,
        failed: result.failed, stale: result.stale,
      }));
      if (result && result.total === 0 && (result.planned || 0) === 0) {
        console.warn(`[${schoolId}/${association}] 没有任何积分事实或待写行：`
          + '若预期有数据，请核对赛季分界点与该协会的赛事/签到');
      }
      // refreshAssociationPoints 把批事务失败折进 failed/stale（不抛出）；
      // 脚本必须据此回非零退出码，否则回填失败会被 CI 当成成功。
      if (!result || result.ok === false || result.failed > 0 || result.stale) {
        failed += 1;
        console.error(`[${schoolId}/${association}] 未完成`,
          `code=${result && result.code}`, `failed=${result && result.failed}`, `stale=${result && result.stale}`);
      }
    } catch (err) {
      failed += 1;
      console.error(`[${schoolId}/${association}] 回填失败`,
        (err && err.code) || '', (err && err.message) || String(err));
    }
  }

  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('回填脚本异常', (err && err.stack) || String(err));
  process.exitCode = 1;
});
