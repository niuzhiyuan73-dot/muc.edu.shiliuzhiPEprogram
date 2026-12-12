/**
 * B1：自定义协会与石榴籽杯项目配置数据化
 * ============================================================
 * 验证：
 *   1. schoolScope 接受 custom_* 标识并继续拒绝非法 id（如 'nope'）；
 *   2. 校级管理员创建 / 更新 / 启停 / 归档自定义常设协会与 cup_only 项目，带幂等与 30 个上限；
 *   3. 越权拦截：普通会员 / 外校校管不可创建，不可篡改内置协会引擎；
 *   4. cup_only 平滑升级为常设 association，保留 scope 与历史数据；
 *   5. school-home-service 与 personal-sports-service 正确汇总自定义项目且不污染全局 ASSOCIATIONS；
 *   6. branding.themeStyleOf 对同步后的自定义协会输出正确 CSS 变量串。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { handleSchoolRequest } = require('../cloudfunctions/data/src/core/school-request.js');
const { schoolScope, schoolMemberKey, schoolRoleKey } = require('../src/shared/utils/school.js');
const {
  allAssociations,
} = require('../src/shared/utils/associations.js');
const {
  syncSchoolAssociationCatalog, clearDynamicAssociations, listAssociationsForView, getAssociation,
} = require('../miniprogram/shared/utils/associations.js');
const { ASSOCIATION_KIND, ASSOCIATION_ENGINE, CANDIDATE_SOURCE } = require('../src/shared/associations/custom.js');
const branding = require('../miniprogram/services/branding.js');

const NOW = new Date('2026-10-25T10:00:00Z');

function setupRepo() {
  const seed = createSchoolDemoSeed();
  const addUser = (id, schoolId, collegeId, role = 'member') => {
    seed.users.push({
      _id: id, openId: `oid_${id}`, nickName: id, realName: id,
      platformStatus: 'active', platformRole: role === 'platform' ? 'admin' : 'member',
      primarySchoolId: schoolId, simulated: true,
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, schoolId), userId: id, schoolId, collegeId,
      studentId: `stu_${id}`, status: 'active', simulated: true,
    });
    if (role === 'admin') {
      seed.schoolRoles.push({
        _id: schoolRoleKey(id, schoolId), userId: id, schoolId, role: 'admin', status: 'active',
      });
    }
  };
  addUser('muc_admin', 'muc', 'c01', 'admin');
  addUser('muc_member', 'muc', 'c01', 'member');
  addUser('buaa_admin', 'buaa', 'c01', 'admin');
  return createSchoolMemoryRepo(seed);
}

let seqMs = 0;
async function req(repo, { openId = 'oid_muc_admin', schoolId = 'muc', association = 'pkb', action, payload = {} }) {
  seqMs += 1000;
  const res = await handleSchoolRequest(
    { protocolVersion: 2, schoolId, association, action, payload },
    { repo, openId, now: new Date(NOW.getTime() + seqMs) },
  );
  assert.equal(res.ok, true, res.message);
  return res.data;
}

test('schoolScope 接受 custom_* 标识并继续拒绝非法 association', () => {
  assert.deepEqual(schoolScope({ schoolId: 'muc', association: 'custom_frisbee' }), {
    schoolId: 'muc', association: 'custom_frisbee',
  });
  assert.throws(() => schoolScope({ schoolId: 'muc', association: 'nope' }), /必须提供有效的 association/);
  assert.throws(() => schoolScope({ schoolId: 'muc', association: '' }), /必须提供有效的 association/);
});

test('校级管理员创建、更新、升级、停用自定义协会与 cup_only 项目，并守住权限与上限', async () => {
  const repo = setupRepo();
  const builtinCount = allAssociations().length;

  // 普通会员与外校管理员越权被拒
  const deniedMember = await req(repo, {
    openId: 'oid_muc_member',
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_1', slug: 'frisbee', kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM, name: '飞盘校级杯赛', sportName: '飞盘',
    },
  });
  assert.equal(deniedMember.ok, false);

  const deniedOtherSchool = await req(repo, {
    openId: 'oid_buaa_admin',
    schoolId: 'muc',
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_2', slug: 'frisbee', kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM, name: '飞盘校级杯赛', sportName: '飞盘',
    },
  });
  assert.equal(deniedOtherSchool.ok, false);

  // 校管创建 cup_only 项目（强制 candidateSource=school, enableCup=true）
  const createdCup = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_cup_1',
      slug: 'tug_of_war',
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM,
      name: '民大拔河石榴籽杯',
      shortName: '拔河',
      sportName: '拔河',
      logoGlyph: '拔',
      themeKey: 'amber',
      teamConfig: { scoringMode: 'sets', bestOfSets: 3, entryMin: 8, entryMax: 12, teamMin: 1, teamMax: 30 },
    },
  });
  assert.equal(createdCup.ok, true, createdCup.message);
  assert.equal(createdCup.created, true);
  assert.equal(createdCup.association.id, 'custom_tug_of_war');
  assert.equal(createdCup.association.kind, ASSOCIATION_KIND.CUP_ONLY);
  assert.equal(createdCup.association.candidateSource, CANDIDATE_SOURCE.SCHOOL);
  assert.equal(createdCup.association.enableCup, true);
  assert.match(createdCup.association.themeVars, /--color-primary:#D95D14;/);

  // 同 requestId 幂等返回
  const retry = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_cup_1',
      slug: 'tug_of_war',
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM,
      name: '民大拔河石榴籽杯',
      shortName: '拔河',
      sportName: '拔河',
      logoGlyph: '拔',
      themeKey: 'amber',
      teamConfig: { scoringMode: 'sets', bestOfSets: 3, entryMin: 8, entryMax: 12, teamMin: 1, teamMax: 30 },
    },
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.created, false);

  // 绝不污染云端进程全局 ASSOCIATIONS 数组
  assert.equal(allAssociations().length, builtinCount);

  // 平滑升级：cup_only -> 常设 association
  const upgraded = await req(repo, {
    action: 'updateSchoolAssociation',
    payload: {
      id: 'custom_tug_of_war',
      kind: ASSOCIATION_KIND.ASSOCIATION,
      name: '中央民族大学拔河协会',
      shortName: '民大拔河',
      candidateSource: CANDIDATE_SOURCE.MEMBERSHIP,
    },
  });
  assert.equal(upgraded.ok, true, upgraded.message);
  assert.equal(upgraded.association.kind, ASSOCIATION_KIND.ASSOCIATION);
  assert.equal(upgraded.association.candidateSource, CANDIDATE_SOURCE.MEMBERSHIP);
  assert.ok(upgraded.association.capabilities.includes('teams'));

  // 禁止修改引擎类型
  const badEngine = await req(repo, {
    action: 'updateSchoolAssociation',
    payload: { id: 'custom_tug_of_war', engineType: ASSOCIATION_ENGINE.RACKET_POINT },
  });
  assert.equal(badEngine.ok, false);

  // 停用与恢复
  const disabled = await req(repo, {
    action: 'setSchoolAssociationStatus',
    payload: { id: 'custom_tug_of_war', status: 'disabled', archived: true },
  });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.association.status, 'disabled');
  assert.equal(disabled.association.archived, true);

  // 再启用，验证 30 个自定义上限
  await req(repo, {
    action: 'setSchoolAssociationStatus',
    payload: { id: 'custom_tug_of_war', status: 'active', archived: false },
  });
  for (let i = 1; i <= 29; i += 1) {
    const r = await req(repo, {
      action: 'createSchoolAssociation',
      payload: {
        requestId: `limit_${i}`, slug: `sport_${i}`, kind: ASSOCIATION_KIND.CUP_ONLY,
        engineType: ASSOCIATION_ENGINE.RANKING_ONLY, name: `项目${i}`, sportName: `项目${i}`,
      },
    });
    assert.equal(r.ok, true, r.message);
  }
  const overflow = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'limit_30', slug: 'sport_30', kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.RANKING_ONLY, name: '项目30', sportName: '项目30',
    },
  });
  assert.equal(overflow.ok, false);
  assert.match(overflow.message, /最多创建 30/);
});

test('首页 BFF、我的体育中心与前端动态主题对自定义项目端到端贯通', async () => {
  const repo = setupRepo();
  const created = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_frisbee',
      slug: 'frisbee',
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM,
      name: '飞盘石榴籽杯',
      shortName: '飞盘',
      sportName: '飞盘',
      logoGlyph: '盘',
      themeKey: 'emerald',
    },
  });
  assert.equal(created.ok, true);

  // 在自定义 cup_only 项目下创建一场赛事
  const ev = await req(repo, {
    association: 'custom_frisbee',
    action: 'createTeamEvent',
    payload: { name: '2026 飞盘学院杯', format: 'single_elim', presetKey: 'score', requestId: 'ev_1' },
  });
  assert.equal(ev.ok, true, ev.message);

  // 首页 BFF 返回自定义项目及近期赛事
  const home = await req(repo, { openId: 'oid_muc_member', action: 'getSchoolHomeSummary', payload: {} });
  assert.equal(home.ok, true);
  assert.ok(home.associations.some(item => item.id === 'custom_frisbee' && item.kind === 'cup_only'));
  assert.ok(home.upcomingEvents.some(item => item.association === 'custom_frisbee' && item.title === '2026 飞盘学院杯'));

  // 我的体育中心按 custom_frisbee 筛选不报“项目筛选无效”
  const mySports = await req(repo, {
    openId: 'oid_muc_admin',
    action: 'getMySportsDashboard',
    payload: { section: 'overview', project: 'custom_frisbee' },
  });
  assert.equal(mySports.ok, true);

  // 客户端同步目录后：协会页筛选隐藏 cup_only，杯赛页显示 cup_only，themeStyleOf 返回翡翠绿
  try {
    const catalog = await req(repo, { openId: 'oid_muc_member', action: 'listSchoolAssociations', payload: {} });
    syncSchoolAssociationCatalog(catalog.associations);
    const assocOnly = listAssociationsForView({ kind: ASSOCIATION_KIND.ASSOCIATION });
    const cupOnly = listAssociationsForView({ enableCup: true });
    assert.equal(assocOnly.some(a => a.id === 'custom_frisbee'), false, 'cup_only 不应出现在协会页');
    assert.equal(cupOnly.some(a => a.id === 'custom_frisbee'), true, 'cup_only 应出现在石榴籽杯页');
    assert.match(branding.themeStyleOf('custom_frisbee'), /--color-primary:#1B7A4A;/);
    // 同步摘要后不得覆盖内置协会的赛制/运动标识，也不得遗漏自定义项目的通用团队规则
    assert.equal(getAssociation('tn').format.scoring, 'tennis');
    assert.equal(getAssociation('tn').sportKey, 'tennis');
    const syncedCustom = getAssociation('custom_frisbee');
    assert.ok(syncedCustom.genericTeamRules && syncedCustom.genericTeamRules.scoringMode);
    assert.equal(syncedCustom.sportKey, 'custom_frisbee');
  } finally {
    clearDynamicAssociations();
  }
});
