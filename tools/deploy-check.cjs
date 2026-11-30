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
  '  1. 控制台建 school_members.userId（by_user）与 school_members.by_school_id（schoolId + _id），等状态「可用」；',
  '  2. 控制台建 training_registrations.by_scope_id（schoolId + association + _id），等状态「可用」；',
  '  3. 控制台建 member_ratings.by_scope_sort_keys 与 by_scope_gender_sort_keys（五段物化排序键复合索引），等状态「可用」；',
  '  4. 索引均可用后再部署 cloudfunctions/data（缺索引比改前更慢）；',
  '  5. 部署后跑 npm run backfill:points -- --school=<id>（先 dry-run，再 --apply）；',
  '  6. 评级排序键无需回填（上线库无历史评级文档，四个写入口都随写物化）；',
  '     管理员带 { diagnose: true } 调一次 getSchoolRanking，确认 missingMemberStatus 与 missingSortKeys 均为 0。',
].join('\n'));
