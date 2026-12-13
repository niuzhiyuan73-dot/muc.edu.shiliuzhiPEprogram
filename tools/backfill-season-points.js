#!/usr/bin/env node
/**
 * 赛季积分物化回填 · CLI
 * ============================================================
 * 【为什么需要它】`pointsSchemaVersion` 只在写路径落库（结算 / 签到确认 / 取消
 * 训练）。存量赛季没有这个字段时，读端会回退实时聚合。首次上线的空库无需回填。
 *
 * 用法（云端只读预览，写入流程可在内存演练）：
 *
 *   node tools/backfill-season-points.js --school=muc
 *   node tools/backfill-season-points.js --adapter=memory            # 本地演练
 *   node tools/backfill-season-points.js --adapter=memory --apply    # 本地模拟写入
 *
 * 可选参数：
 *   --school=<id>          必填（--adapter=memory 时缺省 muc）
 *   --association=<id>     只跑一个协会；缺省跑该校**已启用**的全部协会
 *   --max-read-rows=<n>    整表读上限，默认 200000（离线任务，可高于请求预算）
 *   --max-facts=<n>        单协会签到扫描上限，默认 30000（写入 REFRESH_FACT_MAX）
 *   --adapter=memory       用演示种子在内存里演练，不连云
 *   --apply                仅用于内存演练；不带则只打印 planned（dry-run）
 *
 * 云环境凭据（@cloudbase/node-sdk）：
 *   TCB_ENV / TCB_SECRET_ID / TCB_SECRET_KEY，或 CLOUDBASE_ENV 等；
 *   需先 `npm i @cloudbase/node-sdk`（与 tools/backfill-rating-profile.js 相同）。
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
    else if (key === 'verify') out.verify = true;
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
    '  node tools/backfill-season-points.js --school=<id> [--association=<id>]（只读预览）',
    '  node tools/backfill-season-points.js --adapter=memory [--apply]',
    '  node tools/backfill-season-points.js --school=<id> --verify    # 只查行级漂移，不重算',
    '',
    '  --school=<id>          必填（memory 适配器缺省 muc）',
    '  --association=<id>     只跑一个协会；缺省跑该校已启用的全部协会',
    '  --max-read-rows=<n>    整表读上限，默认 200000',
    '  --max-facts=<n>        单协会签到扫描上限，默认 30000',
    '  --adapter=memory       用演示种子在内存里演练',
    '  --apply                模拟写入，仅限 --adapter=memory（默认只打印 planned）',
    '  --verify               只做行级一致性巡检（读路径已不再逐行比对，见 season-points.auditPointsDrift）',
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
  if (args.apply && !memory) {
    // 云仓储写入使用微信版的 { data } 信封，原生 CloudBase SDK 会把它当作业务字段。
    console.error('云端写入已停用：本脚本使用的原生 CloudBase SDK 与云仓储写入格式不兼容。请运行只读预览或内存演练。');
    process.exitCode = 1;
    return;
  }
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
  const { refreshAssociationPoints, isSettled, auditPointsDrift } = require(path.join(__dirname, '..', 'src', 'server', 'services', 'season-points.js'));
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

  // ── --verify：只查行级漂移，不重算 ────────────────────────────────────
  // 读端（积分榜/搜索/个人名次）已改为只比代际，行级一致性由这里显式核对。
  // 有漂移时退出码 2，方便部署后挂在 CI 或巡检脚本里。
  if (args.verify) {
    // 会员行是学校级的，各协会的判定只是换 association 取值；读一次服务所有协会。
    const rows = await repo.schoolMembers.listBySchool(schoolId);
    let dirty = 0;
    for (const association of associations) {
      const season = await repo.seasons.getById(scopeKey({ schoolId, association }));
      const settled = isSettled(season || {});
      const drift = settled ? await auditPointsDrift({ repo, schoolId, association }, season, rows) : null;
      if (drift > 0) dirty += 1;
      console.log(JSON.stringify({
        school: schoolId, association, verify: true, settled,
        drift, version: season && season.version, settledVersion: season && season.pointsSettledVersion,
      }));
    }
    if (dirty > 0) process.exitCode = 2;
    return;
  }

  for (const association of associations) {
    try {
      // 内存写入演练为尚未重置过赛季的协会补一条最小赛季文档。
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
