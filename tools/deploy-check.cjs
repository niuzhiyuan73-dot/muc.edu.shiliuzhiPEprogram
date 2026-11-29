/** 统一部署前一键检查：镜像同步 + 声明式索引 + 敏感信息扫描。 */
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const steps = [
  ['镜像一致性', ['tools/sync-cloud-lib.js', '--check']],
  ['协会主题样式', ['tools/gen-assoc-theme.js', '--check']],
  ['声明式索引', ['tools/check-db-indexes.js']],
  ['敏感信息扫描', ['tools/pre-commit-check.cjs', '--all']],
];

for (const [label, args] of steps) {
  console.log(`\n▶ [${label}] node ${args.join(' ')}`);
  execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
}

console.log('\n✔ 部署前检查全部通过。');
console.log([
  '',
  '仍需手动完成的步骤（脚本无法代劳）：',
  '  1. 控制台建 school_members.userId（by_user），等状态「可用」；',
  '  2. 控制台建 training_registrations.by_scope_id（schoolId + association + _id），等状态「可用」；',
  '  3. 两条索引都可用后再部署 cloudfunctions/data（榜单按 userId 点查、积分重算按 _id 分页，缺索引都比改前更慢）；',
  '  4. 部署后跑 npm run backfill:points -- --school=<id>（先 dry-run，再 --apply）。',
].join('\n'));
