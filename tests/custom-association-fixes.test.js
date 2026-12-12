/**
 * 自定义协会与石榴籽杯 —— P1 / P2 / 页面体验 18 项复现与回归测试
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { handleSchoolRequest } = require('../cloudfunctions/data/src/core/school-request.js');
const {
  schoolMemberKey, schoolRoleKey, collegeTeamKey, collegeEntryKey,
} = require('../src/shared/utils/school.js');
const { EVENT_FORMAT } = require('../src/shared/utils/constants.js');
const { validateEvent } = require('../src/shared/services/event.js');
const { formatOf } = require('../src/shared/services/draw.js');
const { createExchangeEvent } = require('../src/server/services/exchange-service.js');
const { buildSchoolContext } = require('../src/server/services/school-context.js');
const { buildCollegeEventRow } = require('../src/shared/services/college-event.js');
const { ASSOCIATION_KIND, ASSOCIATION_ENGINE } = require('../src/shared/associations/custom.js');
const {
  syncSchoolAssociationCatalog, clearDynamicAssociations, listAssociationsForView,
} = require('../miniprogram/shared/utils/associations.js');
const schoolSession = require('../miniprogram/services/school-session.js');
const associationScope = require('../miniprogram/services/association-scope.js');
const schoolMock = require('../src/mock/school-mock.js');
const { loadSchoolHomeView } = require('../miniprogram/services/school-home-view.js');
const { eventFormConfigOf } = require('../miniprogram/packageTeam/services/team-event-form-view.js');

const MINI = path.join(__dirname, '..', 'miniprogram');

function cloneData(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadMpModule(relPath, kind = 'Page') {
  const file = path.join(MINI, relPath);
  const saved = { Page: global.Page, Component: global.Component, wx: global.wx };
  let captured = null;
  global.Page = (cfg) => { if (kind === 'Page') captured = cfg; };
  global.Component = (cfg) => { if (kind === 'Component') captured = cfg; };
  global.wx = global.wx || { navigateTo: () => {}, showToast: () => {} };
  try {
    delete require.cache[require.resolve(file)];
    require(file);
  } finally {
    global.Page = saved.Page;
    global.Component = saved.Component;
    global.wx = saved.wx;
  }
  assert.ok(captured, `${relPath} 应注册 ${kind}`);
  return captured;
}

function instantiate(config) {
  const page = {
    data: cloneData(config.data),
    setData(patch, cb) {
      for (const [k, v] of Object.entries(patch || {})) {
        const parts = k.split('.');
        let target = this.data;
        for (let i = 0; i < parts.length - 1; i += 1) {
          if (!target[parts[i]] || typeof target[parts[i]] !== 'object') target[parts[i]] = {};
          target = target[parts[i]];
        }
        target[parts[parts.length - 1]] = v;
      }
      if (cb) cb();
    },
  };
  const source = config.methods ? config.methods : config;
  for (const key of Object.keys(source)) {
    if (typeof source[key] === 'function') page[key] = source[key].bind(page);
  }
  return page;
}

let reqTick = 0;
function req(repo, {
  openId = 'oid_muc_admin',
  schoolId = 'muc',
  association = 'pkb',
  meetId = '',
  action,
  payload = {},
  now,
} = {}) {
  reqTick += 1;
  return handleSchoolRequest({
    protocolVersion: 2,
    schoolId,
    association,
    ...(meetId ? { meetId } : {}),
    action,
    payload,
  }, {
    repo,
    openId,
    now: now || new Date(Date.UTC(2026, 9, 25, 10, 0, reqTick)),
  }).then(res => (res && res.ok ? res.data : { ok: false, message: (res && res.message) || '请求失败' }));
}

function futureIso(days = 5) {
  return new Date(Date.UTC(2026, 9, 25 + days, 9, 0, 0)).toISOString();
}

function setupRepo() {
  const seed = createSchoolDemoSeed();
  seed.sportsMeetCollegeLeads = seed.sportsMeetCollegeLeads || [];
  const addUser = (id, schoolId, collegeId, role = 'member') => {
    seed.users.push({
      _id: id,
      openId: `oid_${id}`,
      nickName: id,
      realName: `姓名_${id}`,
      platformStatus: 'active',
      platformRole: role === 'platform' ? 'admin' : 'member',
      primarySchoolId: schoolId,
      simulated: true,
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, schoolId),
      userId: id,
      schoolId,
      collegeId,
      studentId: `stu_${id}`,
      status: 'active',
      simulated: true,
    });
    if (role === 'admin') {
      seed.schoolRoles.push({
        _id: schoolRoleKey(id, schoolId),
        userId: id,
        schoolId,
        role: 'admin',
        status: 'active',
      });
    }
  };
  addUser('muc_admin', 'muc', 'c01', 'admin');
  addUser('muc_lead1', 'muc', 'c01', 'member');
  addUser('muc_lead2', 'muc', 'c02', 'member');
  addUser('muc_p1', 'muc', 'c01', 'member');
  addUser('muc_p2', 'muc', 'c01', 'member');
  addUser('muc_p3', 'muc', 'c01', 'member');
  addUser('muc_p4', 'muc', 'c02', 'member');
  addUser('muc_p5', 'muc', 'c02', 'member');
  addUser('muc_p6', 'muc', 'c02', 'member');
  addUser('muc_mover', 'muc', 'c01', 'member');
  const repo = createSchoolMemoryRepo(seed);
  return { repo, seed };
}

async function createCupSetsProject(repo, slug = 'tug_sets') {
  const assocId = `custom_${slug}`;
  const created = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: `req_${slug}`,
      slug,
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM,
      name: `项目_${slug}`,
      shortName: `简_${slug.slice(0, 6)}`,
      sportName: slug.slice(0, 6),
      logoGlyph: '赛',
      themeKey: 'emerald',
      teamConfig: {
        scoringMode: 'sets',
        bestOfSets: 3,
        allowDraw: false,
        entryMin: 2,
        entryMax: 10,
      },
    },
  });
  assert.equal(created.ok, true, created.message);
  await req(repo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c01', userId: 'muc_lead1', scopes: ['meet', 'cup'] } });
  await req(repo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c02', userId: 'muc_lead2', scopes: ['meet', 'cup'] } });
  return assocId;
}

test('P1-1: 局分制严格校验大比分与逐局比分一致性（拒绝 99:1 与 B 全胜报 A 胜）', async () => {
  const { repo } = setupRepo();
  const assoc = await createCupSetsProject(repo, 'volleyball_p11');

  const ev = await req(repo, {
    association: assoc,
    action: 'createTeamEvent',
    payload: { name: '2026 排球学院杯', format: 'single_elim', presetKey: 'sets', requestId: 'ev_p11' },
  });
  assert.equal(ev.ok, true, ev.message);

  const tm1 = collegeTeamKey('c01', { schoolId: 'muc', association: assoc });
  const tm2 = collegeTeamKey('c02', { schoolId: 'muc', association: assoc });
  assert.equal((await req(repo, {
    openId: 'oid_muc_lead1',
    association: assoc,
    action: 'submitTeamEntry',
    payload: { eventId: ev.eventId, teamId: tm1, roster: [{ userId: 'muc_p1' }, { userId: 'muc_p2' }] },
  })).ok, true);
  assert.equal((await req(repo, {
    openId: 'oid_muc_lead2',
    association: assoc,
    action: 'submitTeamEntry',
    payload: { eventId: ev.eventId, teamId: tm2, roster: [{ userId: 'muc_p4' }, { userId: 'muc_p5' }] },
  })).ok, true);

  await req(repo, { association: assoc, action: 'reviewTeamEntry', payload: { eventId: ev.eventId, teamId: tm1, approve: true } });
  await req(repo, { association: assoc, action: 'reviewTeamEntry', payload: { eventId: ev.eventId, teamId: tm2, approve: true } });
  const locked = await req(repo, { association: assoc, action: 'lockTeamEntries', payload: { eventId: ev.eventId } });
  assert.equal(locked.ok, true, locked.message);
  const drawn = await req(repo, {
    association: assoc,
    action: 'drawTeamEvent',
    payload: { eventId: ev.eventId, seedValue: 7 },
  });
  assert.equal(drawn.ok, true, drawn.message);

  const detail = await req(repo, { association: assoc, action: 'getTeamEvent', payload: { eventId: ev.eventId } });
  const matchId = detail.matches[0].matchId;

  // 1) 三局两胜拒绝 99:1
  const bad99 = await req(repo, {
    association: assoc,
    action: 'recordTeamMatch',
    payload: { matchId, scoreA: 99, scoreB: 1 },
  });
  assert.equal(bad99.ok, false);
  assert.match(bad99.message, /3 局 2 胜制/);

  // 2) 拒绝逐局全是 B 胜却报 A 胜（2:0 vs [[10,25],[12,25]]）
  const mismatch = await req(repo, {
    association: assoc,
    action: 'recordTeamMatch',
    payload: { matchId, scoreA: 2, scoreB: 0, setScores: [[10, 25], [12, 25]] },
  });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.message, /逐局比分统计的胜局数与大比分不一致/);

  // 3) 拒绝提前决胜后继续打多余局（2:0 + 3 局）
  const extraSet = await req(repo, {
    association: assoc,
    action: 'recordTeamMatch',
    payload: { matchId, scoreA: 2, scoreB: 1, setScores: [[25, 10], [25, 12], [10, 25]] },
  });
  assert.equal(extraSet.ok, false);
  assert.match(extraSet.message, /已分出胜负/);

  // 4) 合法 2:1 + 一致 setScores 录分并发布
  const good = await req(repo, {
    association: assoc,
    action: 'recordTeamMatch',
    payload: { matchId, scoreA: 2, scoreB: 1, setScores: [[25, 20], [18, 25], [15, 10]] },
  });
  assert.equal(good.ok, true, good.message);
  const pub = await req(repo, {
    association: assoc,
    action: 'publishTeamMatch',
    payload: { matchId, approve: true },
  });
  assert.equal(pub.ok, true, pub.message);
  const after = await req(repo, { association: assoc, action: 'getTeamEvent', payload: { eventId: ev.eventId } });
  assert.deepEqual(after.matches[0].setScores, [[25, 20], [18, 25], [15, 10]]);
  const act = (action, payload) => req(repo, { association: assoc, action, payload: { matchId, ...payload } });
  const reopen = await act('publishTeamMatch', { approve: false, reopen: true, expectRevision: after.matches[0].revision });
  assert.ok(reopen.ok, reopen.message);
  const reset = await act('getTeamEvent', { eventId: ev.eventId });
  assert.equal(reset.matches[0].setScores, undefined);
  for (const forfeit of [null, 'A']) {
    const original = await act('recordTeamMatch', { scoreA: 2, scoreB: 0, setScores: [[15, 12], [15, 11]] });
    assert.ok(original.ok, original.message);
    const corrected = await act('recordTeamMatch', { scoreA: 0, scoreB: 2, forfeit,
      ...(forfeit ? { setScores: [[15, 12], [15, 11]] } : {}) });
    assert.ok(corrected.ok, corrected.message);
    const match = (await act('getTeamEvent', { eventId: ev.eventId })).matches[0];
    assert.equal(match.setScores, undefined);
    assert.equal(match.winner, 'B');
  }
  assert.equal((await act('publishTeamMatch', { approve: true })).ok, true);
  const visible = await req(repo, { association: assoc, action: 'getTeamEvent', openId: 'oid_muc_p1',
    payload: { eventId: ev.eventId } });
  assert.equal(visible.matches[0].setScores, undefined);
  assert.equal(visible.matches[0].winner, 'B');
});

test('P1-2: 名次公示赛开赛与唯一通过审核学院重新提交名单并发交错时禁止卡死', async () => {
  const { repo } = setupRepo();
  await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_rank_p12',
      slug: 'track_p12',
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.RANKING_ONLY,
      name: '田径趣味赛',
      shortName: '趣味',
      sportName: '田径',
      logoGlyph: '田',
      themeKey: 'amber',
    },
  });
  const assoc = 'custom_track_p12';
  await req(repo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c01', userId: 'muc_lead1', scopes: ['cup'] } });

  const pub = await req(repo, {
    association: assoc,
    action: 'publishCollegeEvent',
    payload: {
      requestId: 'ce_p12',
      title: '接力名次公示赛',
      rosterMin: 1,
      rosterMax: 5,
      location: '田径场',
      startTime: futureIso(5),
    },
  });
  assert.equal(pub.ok, true, pub.message);
  const eventId = pub.event.eventId;

  await req(repo, {
    openId: 'oid_muc_lead1',
    association: assoc,
    action: 'submitCollegeEntry',
    payload: { eventId, collegeId: 'c01', memberIds: ['muc_p1', 'muc_p2'] },
  });
  await req(repo, {
    action: 'reviewCollegeEntry',
    association: assoc,
    payload: { eventId, collegeId: 'c01', action: 'approve' },
  });

  // 注入事务并发交错：startCollegeEvent 在事务外读完 approvedEntries 后、事务提交前，唯一学院重交名单
  const origTx = repo.transaction.bind(repo);
  let injected = false;
  repo.transaction = (fn, opts) => origTx(async (root) => {
    if (!injected) {
      injected = true;
      const curEv = await root.collegeEvents.getById(eventId);
      const entryId = collegeEntryKey(eventId, 'c01', { schoolId: 'muc', association: assoc });
      const curEntry = await root.collegeEntries.getById(entryId);
      await root.collegeEntries.set(entryId, { ...curEntry, status: 0, revision: (curEntry.revision || 1) + 1 });
      await root.collegeEvents.set(eventId, { ...curEv, revision: (curEv.revision || 1) + 1 });
    }
    return fn(root);
  }, opts);

  const started = await req(repo, {
    association: assoc,
    action: 'startCollegeEvent',
    payload: { eventId },
  });
  assert.equal(started.ok, false);
  assert.match(started.message, /变化|审核/);
  const latestEv = await repo.collegeEvents.getById(eventId);
  assert.equal(latestEv.status, 0, '赛事必须仍处于报名中，不能变成 0 学院卡死的 ONGOING');
});

test('P1-3: 学院队报名在写入事务前队员转院时，事务内拒绝并回滚补员', async () => {
  const { repo } = setupRepo();
  const assoc = await createCupSetsProject(repo, 'tug_p13');
  const ev = await req(repo, {
    association: assoc,
    action: 'createTeamEvent',
    payload: { name: '拔河并发测试赛', format: 'single_elim', presetKey: 'sets', requestId: 'ev_p13' },
  });
  const tm1 = collegeTeamKey('c01', { schoolId: 'muc', association: assoc });

  // 转院先在独立事务提交，再进入小名单的补员与报名原子事务。
  const origTx = repo.transaction.bind(repo);
  let txCount = 0;
  repo.transaction = async (fn, opts) => {
    txCount += 1;
    if (txCount === 2) {
      await origTx(async root => {
        const mKey = schoolMemberKey('muc_mover', 'muc');
        const curM = await root.schoolMembers.getById(mKey);
        await root.schoolMembers.set(mKey, { ...curM, collegeId: 'c02' });
      });
    }
    return origTx(fn, opts);
  };

  const sub = await req(repo, {
    openId: 'oid_muc_lead1',
    association: assoc,
    action: 'submitTeamEntry',
    payload: {
      eventId: ev.eventId,
      teamId: tm1,
      roster: [{ userId: 'muc_p1' }, { userId: 'muc_mover' }],
    },
  });
  assert.equal(sub.ok, false);
  assert.match(sub.message, /转离|本学院/);

  const entries = (await repo.teamEventEntries.list()).filter(e => e.eventId === ev.eventId);
  assert.equal(entries.length, 0, '不得落库脏报名');
  const activeMembers = (await repo.teamMembers.list()).filter(m => m.teamId === tm1 && m.status === 'active');
  assert.equal(activeMembers.length, 0, '回滚后院队不得残留补员');
});

test('P1-5: 账号注销与转校时清理自定义团队项目院队成员与人数', async () => {
  const { repo } = setupRepo();
  const assoc = await createCupSetsProject(repo, 'tug_p15');
  const ev = await req(repo, {
    association: assoc,
    action: 'createTeamEvent',
    payload: { name: '拔河退校测试', format: 'single_elim', presetKey: 'sets', requestId: 'ev_p15' },
  });
  const tm1 = collegeTeamKey('c01', { schoolId: 'muc', association: assoc });
  assert.equal((await req(repo, {
    openId: 'oid_muc_lead1',
    association: assoc,
    action: 'submitTeamEntry',
    payload: {
      eventId: ev.eventId,
      teamId: tm1,
      roster: [{ userId: 'muc_p1' }, { userId: 'muc_p2' }],
    },
  })).ok, true);

  const beforeTeam = await repo.teams.getById(tm1);
  assert.equal(beforeTeam.memberCount, 2);

  // 用户 muc_p1 注销账号
  const deact = await req(repo, {
    openId: 'oid_muc_p1',
    action: 'deactivateMySchoolAccount',
    payload: { confirm: true },
  });
  assert.equal(deact.ok, true, deact.message);
  assert.equal(deact.deactivated, true);

  const afterTeam = await repo.teams.getById(tm1);
  assert.equal(afterTeam.memberCount, 1);
  const p1Row = (await repo.teamMembers.list()).find(m => m.teamId === tm1 && m.userId === 'muc_p1');
  assert.equal(p1Row.status, 'left');
});

test('P2-8: 自定义项目 30 个上限在并发创建时严格原子拦截', async () => {
  const { repo } = setupRepo();
  for (let i = 1; i <= 29; i += 1) {
    const res = await req(repo, {
      action: 'createSchoolAssociation',
      payload: {
        requestId: `req_cap_${i}`,
        slug: `cap_${i}`,
        kind: ASSOCIATION_KIND.CUP_ONLY,
        engineType: ASSOCIATION_ENGINE.RANKING_ONLY,
        name: `项目${i}`,
        shortName: `简${i}`,
        sportName: `项${i}`,
        logoGlyph: '赛',
      },
    });
    assert.equal(res.ok, true, res.message);
  }

  const [r30a, r30b] = await Promise.all([
    req(repo, {
      action: 'createSchoolAssociation',
      payload: {
        requestId: 'req_cap_30a',
        slug: 'cap_30a',
        kind: ASSOCIATION_KIND.CUP_ONLY,
        engineType: ASSOCIATION_ENGINE.RANKING_ONLY,
        name: '并发项目甲',
        shortName: '并发甲',
        sportName: '并发甲',
        logoGlyph: '甲',
      },
    }),
    req(repo, {
      action: 'createSchoolAssociation',
      payload: {
        requestId: 'req_cap_30b',
        slug: 'cap_30b',
        kind: ASSOCIATION_KIND.CUP_ONLY,
        engineType: ASSOCIATION_ENGINE.RANKING_ONLY,
        name: '并发项目乙',
        shortName: '并发乙',
        sportName: '并发乙',
        logoGlyph: '乙',
      },
    }),
  ]);
  const succeeded = [r30a, r30b].filter(r => r.ok === true);
  const rejected = [r30a, r30b].filter(r => r.ok === false);
  assert.equal(succeeded.length, 1, '并发创建第 30/31 个项目时只允许 1 个成功');
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].message, /最多创建 30/);

  const customDocs = (await repo.schoolAssociations.list()).filter(d => d.origin === 'custom');
  assert.equal(customDocs.length, 30);
});

test('P2-1: 超千人学院通过学号直查与游标续页均可命中第 1150 名学生', async () => {
  const { repo, seed } = setupRepo();
  seed.users.push({
    _id: 'muc_lead_big',
    openId: 'oid_muc_lead_big',
    nickName: '大院领队',
    realName: '大院领队',
    platformStatus: 'active',
    platformRole: 'member',
    primarySchoolId: 'muc',
  });
  seed.schoolMembers.push({
    _id: schoolMemberKey('muc_lead_big', 'muc'),
    userId: 'muc_lead_big',
    schoolId: 'muc',
    collegeId: 'c01',
    studentId: 'stu_lead_big',
    status: 'active',
  });

  // 在 c01 塞入 1200 名在册同学
  for (let i = 1; i <= 1200; i += 1) {
    const id = `big_${String(i).padStart(4, '0')}`;
    seed.users.push({
      _id: id,
      openId: `oid_${id}`,
      nickName: id,
      realName: `学院生${String(i).padStart(4, '0')}`,
      platformStatus: 'active',
      platformRole: 'member',
      primarySchoolId: 'muc',
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, 'muc'),
      userId: id,
      schoolId: 'muc',
      collegeId: 'c01',
      studentId: `2026${String(i).padStart(4, '0')}`,
      status: 'active',
    });
  }
  const bigRepo = createSchoolMemoryRepo(seed);
  const assoc = await createCupSetsProject(bigRepo, 'tug_big');
  const rev = await req(bigRepo, { action: 'revokeMeetCollegeLead', payload: { collegeId: 'c01' } });
  assert.equal(rev.ok, true, rev.message);
  const gr = await req(bigRepo, { action: 'grantMeetCollegeLead', payload: { collegeId: 'c01', userId: 'muc_lead_big', scopes: ['cup'] } });
  assert.equal(gr.ok, true, gr.message);
  const ev = await req(bigRepo, {
    association: assoc,
    action: 'createTeamEvent',
    payload: { name: '万人大院选人测试', format: 'single_elim', presetKey: 'sets', requestId: 'ev_big' },
  });
  const tm1 = collegeTeamKey('c01', { schoolId: 'muc', association: assoc });

  // 1) 学号精准搜索第 1150 人，首屏直接命中
  const exact = await req(bigRepo, {
    openId: 'oid_muc_lead_big',
    association: assoc,
    action: 'getTeamEntryRoster',
    payload: { eventId: ev.eventId, teamId: tm1, keyword: '20261150' },
  });
  assert.equal(exact.ok, true, exact.message);
  assert.ok(exact.members.some(m => m.userId === 'big_1150'), '第 1150 名学生必须通过学号直查命中');

  // 2) 普通浏览游标续页可一路翻到全部 > 1000 人
  let cursor = '';
  const seen = new Set();
  for (let loop = 0; loop < 30; loop += 1) {
    const page = await req(bigRepo, {
      openId: 'oid_muc_lead_big',
      association: assoc,
      action: 'getTeamEntryRoster',
      payload: { eventId: ev.eventId, teamId: tm1, limit: 200, cursor },
    });
    assert.equal(page.ok, true);
    for (const m of page.members) seen.add(m.userId);
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  assert.equal(seen.has('big_1150'), true, '游标翻页必须完整覆盖第 1150 名学生');
});

test('P2-5 & P2-6: 建赛规则与选定预设一致，名次公示不越界到个人/跨校赛且关停 enableCup 被拦截', async () => {
  const { repo } = setupRepo();
  // 默认 score 的通用团队项目，但建赛时显式选择 sets
  await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_p25',
      slug: 'frisbee_p25',
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM,
      name: '飞盘测试',
      shortName: '飞盘',
      sportName: '飞盘',
      logoGlyph: '盘',
      teamConfig: { scoringMode: 'score', allowDraw: true, entryMin: 3, entryMax: 15 },
    },
  });
  const assoc = 'custom_frisbee_p25';
  const ev = await req(repo, {
    association: assoc,
    action: 'createTeamEvent',
    payload: { name: '飞盘改打局分赛', format: 'single_elim', presetKey: 'sets', requestId: 'ev_p25' },
  });
  assert.equal(ev.ok, true, ev.message);
  const detail = await req(repo, { association: assoc, action: 'getTeamEvent', payload: { eventId: ev.eventId } });
  assert.equal(detail.event.rules.presetKey, 'sets');
  assert.equal(detail.event.rules.scoringMode, 'sets');

  // 关闭 enableCup 后不可再发学院赛与团队学院杯
  const closed = await req(repo, {
    action: 'updateSchoolAssociation',
    payload: { association: 'pkb', enableCup: false },
  });
  assert.equal(closed.ok, true);
  const colRes = await req(repo, {
    association: 'pkb',
    action: 'publishCollegeEvent',
    payload: {
      requestId: 'ce_closed_cup',
      title: '被关停杯赛的学院赛',
      legPlan: ['ms'],
      courtCount: 1,
      startTime: futureIso(5),
    },
  });
  assert.equal(colRes.ok, false);
  assert.match(colRes.message, /未开启石榴籽杯/);

  await req(repo, { action: 'updateSchoolAssociation', payload: { association: 'bk', enableCup: false } });
  const teamCupRes = await req(repo, {
    association: 'bk',
    action: 'createTeamEvent',
    payload: { name: '关停后的篮球学院杯', format: 'single_elim', cupMode: 'college', requestId: 'te_closed_cup' },
  });
  assert.equal(teamCupRes.ok, false);
  assert.match(teamCupRes.message, /未开启石榴籽杯/);

  // 个人赛与跨校邀请赛均拒绝 ranking_only
  const indVal = validateEvent({ format: EVENT_FORMAT.RANKING_ONLY, title: '非法个人赛' });
  assert.equal(indVal.ok, false);
  assert.equal(formatOf({ format: EVENT_FORMAT.RANKING_ONLY }), EVENT_FORMAT.SINGLE_ELIM);

  const pkbCtx = await buildSchoolContext({
    repo,
    actorId: 'demo_muc_admin',
    scope: { schoolId: 'muc', association: 'pkb' },
    now: new Date(Date.UTC(2026, 9, 25, 10, 0, 0)),
  });
  const exRes = await createExchangeEvent({
    requestId: 'ex_ranking_only',
    title: '跨校名次赛拦截测试',
    location: '主馆',
    startTime: futureIso(6),
    participantSchoolIds: ['muc', 'buaa'],
    quota: 8,
    schoolQuotas: { muc: 4, buaa: 4 },
    format: EVENT_FORMAT.RANKING_ONLY,
  }, pkbCtx);
  assert.equal(exRes.data.ok, false);
  assert.match(exRes.data.message, /不支持名次公示/);
});

test('P2-7: cup_only 总领队收到学院名单被退回待办（含名次公示与通用团队院队）', async () => {
  const { repo } = setupRepo();
  const teamAssoc = await createCupSetsProject(repo, 'tug_p27');
  await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_rank_p27',
      slug: 'track_p27',
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.RANKING_ONLY,
      name: '田径名次杯',
      shortName: '田径',
      sportName: '田径',
      logoGlyph: '田',
    },
  });
  const rankAssoc = 'custom_track_p27';

  // 1) 名次公示学院名单被退回
  const cev = await req(repo, {
    association: rankAssoc,
    action: 'publishCollegeEvent',
    payload: {
      requestId: 'ce_p27',
      title: '接力名次退回测试',
      rosterMin: 1,
      rosterMax: 5,
      location: '操场',
      startTime: futureIso(5),
    },
  });
  await req(repo, {
    openId: 'oid_muc_lead1',
    association: rankAssoc,
    action: 'submitCollegeEntry',
    payload: { eventId: cev.event.eventId, collegeId: 'c01', memberIds: ['muc_p1'] },
  });
  await req(repo, {
    association: rankAssoc,
    action: 'reviewCollegeEntry',
    payload: { eventId: cev.event.eventId, collegeId: 'c01', action: 'reject', reason: '需补充替补' },
  });

  // 2) 通用团队院队名单被退回
  const tev = await req(repo, {
    association: teamAssoc,
    action: 'createTeamEvent',
    payload: { name: '拔河退回测试', format: 'single_elim', presetKey: 'sets', requestId: 'tev_p27' },
  });
  const tm1 = collegeTeamKey('c01', { schoolId: 'muc', association: teamAssoc });
  await req(repo, {
    openId: 'oid_muc_lead1',
    association: teamAssoc,
    action: 'submitTeamEntry',
    payload: { eventId: tev.eventId, teamId: tm1, roster: [{ userId: 'muc_p1' }, { userId: 'muc_p2' }] },
  });
  await req(repo, {
    association: teamAssoc,
    action: 'reviewTeamEntry',
    payload: { eventId: tev.eventId, teamId: tm1, approve: false, reason: '号码缺失' },
  });

  const tasks = await req(repo, {
    openId: 'oid_muc_lead1',
    action: 'getMySportsDashboard',
    payload: { section: 'tasks' },
  });
  assert.equal(tasks.ok, true);
  assert.ok(tasks.items.some(item => item.association === rankAssoc && item.state === '名单已退回'));
  assert.ok(tasks.items.some(item => item.association === teamAssoc && item.state === '名单已退回'));
  await withCupPages(repo, 'oid_muc_lead1', async ({ navigations }) => {
    const page = instantiate(loadMpModule('packageMember/my-sports/my-sports.js'));
    await page.onLoad({ tab: 'tasks' });
    for (const association of [teamAssoc, rankAssoc]) {
      clearDynamicAssociations();
      const item = page.data.items.find(row => row.association === association);
      assert.ok(item);
      assert.equal(await page.onOpen({ currentTarget: { dataset: { key: item.key } } }), true);
      assert.equal(associationScope.getAssociation(), association);
      assert.ok(navigations.at(-1).includes(encodeURIComponent(item.target.id)));
    }
  });
});

test('P2-3 & P2-4: 首页冷启动同步动态目录且展示名次公示赛，停用篮球隐藏，切校清理旧校目录', async () => {
  const { repo } = setupRepo();
  await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'req_p23',
      slug: 'track_p23',
      kind: ASSOCIATION_KIND.CUP_ONLY,
      engineType: ASSOCIATION_ENGINE.RANKING_ONLY,
      name: '趣味运动杯',
      shortName: '趣味',
      sportName: '趣味',
      logoGlyph: '趣',
    },
  });
  await req(repo, {
    association: 'custom_track_p23',
    action: 'publishCollegeEvent',
    payload: {
      requestId: 'ce_p23',
      title: '首屏趣味接力赛',
      rosterMin: 1,
      rosterMax: 5,
      location: '东操场',
      startTime: futureIso(1),
    },
  });
  // 停用内置篮球
  await req(repo, { action: 'setSchoolAssociationStatus', payload: { association: 'bk', status: 'disabled' } });

  try {
    clearDynamicAssociations();
    schoolSession.reset();
    schoolSession.setSchoolId('muc');

    const view = await loadSchoolHomeView({
      schoolId: 'muc',
      viewerId: 'muc_admin',
      eventLimit: 10,
      identityClient: {
        getSchoolHomeSummary: (payload) => req(repo, { openId: 'oid_muc_admin', action: 'getSchoolHomeSummary', payload }),
      },
    });
    assert.ok(view.upcomingEvents.some(e => e.title === '首屏趣味接力赛' && e.eventKind === 'college'),
      '首页冷启动 BFF 必须聚合展示新项目名次公示赛');
    const cupProjects = listAssociationsForView({ enableCup: true });
    assert.equal(cupProjects.some(a => a.id === 'bk'), false, '停用篮球后石榴籽杯必须隐藏篮球');
    assert.equal(cupProjects.some(a => a.id === 'custom_track_p23'), true);

    // 切到另一所学校后自动清空动态目录
    schoolSession.setSchoolId('buaa');
    const afterSwitch = listAssociationsForView({ enableCup: true });
    assert.equal(afterSwitch.some(a => a.id === 'custom_track_p23'), false, '切校必须清理旧校自定义项目');
    assert.equal(afterSwitch.some(a => a.id === 'bk'), true, '切回新校未同步前恢复内置列表');
  } finally {
    clearDynamicAssociations();
    schoolSession.reset();
  }
});

test('P1-4, P2-2 & UX #1~#5: 页面交互（项目管理、总领队 scopes、编码复用、录分与切换器）全部闭合', async () => {
  const prevApp = global.getApp;
  try {
    schoolMock.reset({ withDemoContent: false });
    schoolSession.reset();
    schoolSession.setSchoolId('muc');
    schoolMock.setDemoActor('demo_muc_admin');
    const appStub = {
      getAssociation: () => associationScope.getAssociation(),
      setAssociation: (id) => associationScope.setAssociation(id),
    };
    global.getApp = () => appStub;

    // 1) project-manage 页面：创建自定义局分制项目 + 给 c01 任命带 scopes 的学院总领队
    const pmConfig = loadMpModule('packageCollege/project-manage/project-manage.js', 'Page');
    const home = instantiate(loadMpModule('packageCollege/cup-home/cup-home.js'));
    await home.onLoad({ projectId: 'pkb' });
    const pm = instantiate(pmConfig);
    await pm.onLoad({ schoolId: 'muc' });
    assert.equal(pm.data.loading, false);
    pm.onOpenCreate();
    pm.onInputField({ currentTarget: { dataset: { field: 'slug' } }, detail: { value: 'dodgeball' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'name' } }, detail: { value: '躲避球石榴籽杯' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'shortName' } }, detail: { value: '躲避球' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'sportName' } }, detail: { value: '躲避球' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'logoGlyph' } }, detail: { value: '躲' } });
    pm.onPickScoringMode({ detail: { value: 1 } });
    pm.onInputField({ currentTarget: { dataset: { field: 'entryMin' } }, detail: { value: '2' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'entryMax' } }, detail: { value: '10' } });
    const pmCreate = await pm.onSubmitProject();
    assert.equal(pmCreate.ok, true);
    assert.ok(pm.data.projects.some(p => p.id === 'custom_dodgeball'));

    await home.onShow();
    const id = 'custom_dodgeball';
    assert.ok(home.data.projects.some(row => row.id === id));
    await home.onPickProject({ currentTarget: { dataset: { id } } });
    assert.equal(associationScope.getAssociation(), id);
    await pm.onToggleStatus({ currentTarget: { dataset: { id } } });
    assert.equal(pm.data.error, '');
    assert.equal(pm.data.projects.find(row => row.id === id).status, 'disabled');
    await home.onPullDownRefresh();
    assert.ok(!home.data.projects.some(row => row.id === id));
    associationScope.setAssociation(id);
    const reopened = instantiate(pmConfig);
    await reopened.onLoad({ schoolId: 'muc' });
    assert.ok(reopened.data.canManage);
    await reopened.onToggleStatus({ currentTarget: { dataset: { id } } });
    assert.equal(reopened.data.projects.find(row => row.id === id).status, 'active');

    pm.onSwitchTab({ currentTarget: { dataset: { tab: 'leads' } } });
    await pm.onPickLeadCollege({ currentTarget: { dataset: { collegeId: 'c01' } } });
    const c01Candidate = pm.data.memberCandidates.find(m => m.collegeId === 'c01');
    assert.ok(c01Candidate, '本院候选不能为空');
    pm.onLeadKeyword({ detail: { value: c01Candidate.name } });
    await pm.loadMemberCandidates();
    assert.ok(pm.data.memberCandidates.some(m => m.userId === c01Candidate.userId));
    assert.ok(pm.data.memberCandidates.every(m => m.collegeId === 'c01'));
    const grantRes = await pm.submitLeadGrant(c01Candidate.userId);
    assert.equal(grantRes.ok, true);
    assert.deepEqual(pm.data.currentLead.scopes, ['meet', 'cup']);

    // 2) meet-college 页面传显式 scopes
    const mcConfig = loadMpModule('packageMeet/meet-college/meet-college.js', 'Page');
    const mc = instantiate(mcConfig);
    assert.deepEqual(mc.selectedLeadScopes(), ['meet', 'cup']);
    mc.onToggleLeadScopeCup();
    assert.deepEqual(mc.selectedLeadScopes(), ['meet']);

    // 3) UX #4 association-switch 排除 cup_only
    const swConfig = loadMpModule('components/association-switch/association-switch.js', 'Component');
    let sheetItems = [];
    const savedWx = global.wx;
    global.wx = { ...(savedWx || {}), showActionSheet: ({ itemList }) => { sheetItems = itemList; } };
    try {
      const sw = instantiate(swConfig);
      sw.onTap();
      assert.equal(sheetItems.some(n => String(n).includes('躲避球')), false, 'cup_only 不得混入协会切换器');
    } finally {
      global.wx = savedWx;
    }

    // 4) P2-5 team-event-form-view 默认跟随项目 scoringMode
    const formCfg = eventFormConfigOf('custom_dodgeball');
    assert.equal(formCfg.defaultPresetKey, 'sets');

    // 5) UX #2 & #3 team-event-detail 局分制隐藏实时计分与加时、逐局自动汇总大比分、局分弃权
    const tedConfig = loadMpModule('packageTeam/team-event-detail/team-event-detail.js', 'Page');
    const ted = instantiate(tedConfig);
    ted.setData({
      isGenericTeam: true,
      isSetsScoring: true,
      bestOfSets: 3,
      setWinTarget: 2,
      showOvertimeToggle: false,
      rounds: [{
        key: '1|main',
        matches: [{
          matchId: 'tm_test_1', teamAName: '甲院', teamBName: '乙院',
          scoreA: null, scoreB: null, overtime: false, forfeit: null, revision: 1,
        }],
      }],
    });
    ted.onOpenRecord({ currentTarget: { dataset: { matchid: 'tm_test_1' } } });
    assert.equal(ted.data.setScoreRows.length, 2);
    ted.onInputSetScore({ currentTarget: { dataset: { index: 0, side: 'A' } }, detail: { value: '25' } });
    ted.onInputSetScore({ currentTarget: { dataset: { index: 0, side: 'B' } }, detail: { value: '18' } });
    ted.onInputSetScore({ currentTarget: { dataset: { index: 1, side: 'A' } }, detail: { value: '25' } });
    ted.onInputSetScore({ currentTarget: { dataset: { index: 1, side: 'B' } }, detail: { value: '20' } });
    assert.equal(ted.data.scoreA, '2');
    assert.equal(ted.data.scoreB, '0');
    ted.onPickForfeit({ detail: { value: 1 } });
    assert.equal(ted.data.scoreA, '0');
    assert.equal(ted.data.scoreB, '2', '局分制弃权应填 0:2 而不是 0:20');

    let sent;
    ted.run = async (action, payload) => { sent = payload; return { ok: true }; };
    await ted.onSubmitScore();
    assert.equal(sent.forfeit, 'A');
    assert.equal(sent.setScores, undefined);

    // 6) P2-2 + UX #5 复用配置保留 description / rosterMin / rosterMax 与按发布时间挑最新一届
    const rowSnapshot = buildCollegeEventRow({
      _id: 'ce_snap', title: '测试赛', publishTime: '2026-10-01T00:00:00Z',
    });
    assert.equal(rowSnapshot.publishTime, '2026-10-01T00:00:00Z');
    const cupConfig = loadMpModule('packageCollege/cup-home/cup-home.js', 'Page');
    const cupPage = instantiate(cupConfig);
    cupPage.setData({
      rows: [
        { eventId: 'ce_old_pinned', pinned: true, publishTime: '2025-10-01T00:00:00Z' },
        { eventId: 'ce_newest', pinned: false, publishTime: '2026-10-20T00:00:00Z' },
      ],
    });
    assert.equal(cupPage.pickLatestReuseId(), 'ce_newest', '即使旧赛置顶，也必须复用最近一次发起的赛事');

    // 7) UX #1 college-event-detail.wxml 对名次公示隐藏抽签与大场
    const detailWxml = fs.readFileSync(path.join(MINI, 'packageCollege/college-event-detail/college-event-detail.wxml'), 'utf8');
    assert.match(detailWxml, /view\.isRankingOnly[\s\S]*审核名单/);
    assert.match(detailWxml, /<block wx:if="\{\{!view\.isRankingOnly\}\}">[\s\S]*id="detail-schedule"/);
  } finally {
    global.getApp = prevApp;
    clearDynamicAssociations();
    associationScope.resetAssociation();
    schoolMock.reset();
    schoolSession.reset();
  }
});

// 将同一组云函数入口接回页面，覆盖冷启动与真实编码的项目/赛事编号。
async function withCupPages(repo, openId, work) {
  const identity = require('../miniprogram/services/school-identity.js');
  const space = require('../miniprogram/services/association-space.js');
  const { withWx } = require('./helpers/page-harness.js');
  const oldIdentity = identity.forSchoolIdentity;
  const oldSpace = space.forScope;
  const client = ({ association }) => new Proxy({}, {
    get: (_, action) => payload => req(repo, { action, payload, association, openId }),
  });
  try {
    schoolSession.reset();
    schoolSession.setSchoolId('muc');
    associationScope.resetAssociation();
    identity.forSchoolIdentity = client;
    space.forScope = client;
    await withWx(work);
  } finally {
    identity.forSchoolIdentity = oldIdentity;
    space.forScope = oldSpace;
    schoolSession.reset();
    associationScope.resetAssociation();
  }
}

async function largeCup() {
  const { seed } = setupRepo();
  const roster = Array.from({ length: 30 }, (_, i) => {
    const userId = 'full_' + i;
    seed.users.push({ _id: userId, openId: 'oid_' + userId, realName: userId,
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc' });
    seed.schoolMembers.push({ _id: schoolMemberKey(userId, 'muc'), userId,
      schoolId: 'muc', collegeId: 'c01', status: 'active' });
    return { userId };
  });
  const repo = createSchoolMemoryRepo(seed, { strict: true, txBudget: 99 });
  const association = await createCupSetsProject(repo, 'large_cup');
  const change = await req(repo, { action: 'updateSchoolAssociation',
    payload: { association, teamConfig: { entryMin: 2, entryMax: 30, scoringMode: 'sets' } } });
  assert.ok(change.ok, change.message);
  const event = await req(repo, { association, action: 'createTeamEvent',
    payload: { name: '全员拔河赛', requestId: 'full', format: 'single_elim', presetKey: 'sets' } });
  assert.ok(event.ok, event.message);
  const teamId = collegeTeamKey('c01', { schoolId: 'muc', association });
  const submit = (players = roster, openId = 'oid_muc_lead1') => req(repo, {
    association, openId, action: 'submitTeamEntry', payload: { eventId: event.eventId, teamId, roster: players },
  });
  return { repo, roster, teamId, submit };
}

test('新院队满额 30 人报名与重报，全部事务均小于 100 次读写', async () => {
  const { repo, roster, teamId, submit } = await largeCup();
  for (const size of [30, 23, 21, 30]) {
    const result = await submit(roster.slice(0, size));
    assert.ok(result.ok, result.message);
    assert.equal(result.rosterCount, size);
    assert.equal((await repo.teams.getById(teamId)).memberCount, 30);
  }
});

test('小名单并发交错，已提交的院队名单不被后到的旧请求覆盖', async () => {
  const { repo, roster, teamId, submit } = await largeCup();
  const tx = repo.transaction.bind(repo);
  let count = 0;
  repo.transaction = async (fn, opts) => {
    if (++count === 2) {
      const other = await submit([roster[0], roster[1], roster[3]], 'oid_muc_admin');
      assert.ok(other.ok, other.message);
    }
    return tx(fn, opts);
  };
  const result = await submit(roster.slice(0, 3));
  assert.equal(result.ok, false);
  assert.match(result.message, /刷新/);
  const active = (await repo.teamMembers.list()).filter(row => row.teamId === teamId && row.status === 'active');
  assert.deepEqual(active.map(row => row.userId).sort(), ['full_0', 'full_1', 'full_3']);
  assert.equal((await repo.teams.getById(teamId)).memberCount, 3);
});

test('大名单补员与另一份成功报名交错，仅撤回未被采用的队员', async () => {
  const { repo, roster, teamId, submit } = await largeCup();
  const tx = repo.transaction.bind(repo);
  let count = 0;
  repo.transaction = async (fn, opts) => {
    // 预置院队、两批补员完成，主事务尚未开始。
    if (++count === 4) {
      const other = await submit([roster[0], roster[1], { userId: 'muc_p1' }], 'oid_muc_admin');
      assert.ok(other.ok, other.message);
    }
    return tx(fn, opts);
  };
  const result = await submit();
  assert.equal(result.ok, false);
  assert.match(result.message, /刷新/);
  const active = (await repo.teamMembers.list()).filter(m => m.teamId === teamId && m.status === 'active');
  const entries = (await repo.teamEventEntries.list()).filter(row => row.teamId === teamId);
  assert.equal(entries.length, 1);
  assert.deepEqual(active.map(row => row.userId).sort(), ['full_0', 'full_1', 'muc_p1']);
  assert.deepEqual(entries[0].roster.map(row => row.userId).sort(), active.map(row => row.userId).sort());
  assert.equal((await repo.teams.getById(teamId)).memberCount, 3);
});

test('分批补员后学籍变化，复核首批成员并完整撤销补员', async () => {
  const { repo, teamId, submit } = await largeCup();
  const tx = repo.transaction.bind(repo);
  let count = 0;
  repo.transaction = async (fn, opts) => {
    if (++count === 4) await tx(async root => {
      const key = schoolMemberKey('full_0', 'muc');
      await root.schoolMembers.set(key, { ...await root.schoolMembers.getById(key), collegeId: 'c02' });
    });
    return tx(fn, opts);
  };
  const outcome = await submit();
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /转离/);
  assert.equal((await repo.teams.getById(teamId)).memberCount, 0);
  assert.equal((await repo.teamMembers.list()).filter(row => row.teamId === teamId).length, 0);
});

test('名次赛发布页冷启动与 51 届跨页复用均按项目和实际发布时间取值', async () => {
  const { repo } = setupRepo();
  const created = await req(repo, { action: 'createSchoolAssociation', payload: {
    requestId: 'rank_pages', slug: 'jump', kind: 'cup_only', engineType: 'ranking_only',
    name: '跳绳石榴籽杯', sportName: '跳绳',
  } });
  assert.ok(created.ok, created.message);
  const association = created.association.id;
  const publish = payload => req(repo, { association, action: 'publishCollegeEvent', payload });
  const bad = await publish({ title: '错误赛制', format: 'single_elim', requestId: 'invalid',
    legPlan: ['ms'], courtCount: 1, startTime: futureIso(2) });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /名次公示/);
  for (let i = 1; i <= 51; i++) {
    const result = await publish({ requestId: 'page_' + i, title: '跳绳第' + i + '届',
      description: '规则' + i, rosterMin: 2, rosterMax: 10, startTime: futureIso(i + 2) });
    assert.ok(result.ok, result.message);
  }
  await withCupPages(repo, 'oid_muc_admin', async ({ navigations }) => {
    const makePage = name => instantiate(loadMpModule('packageCollege/' + name + '/' + name + '.js'));
    const fresh = makePage('college-event-edit');
    await fresh.onLoad({ projectId: association });
    assert.equal(fresh.data.blockReason, '');
    assert.equal(fresh.data.form.format, 'ranking_only');
    assert.equal(fresh.data.projectName, '跳绳');
    await fresh.onReusePrevious();
    assert.equal(fresh.data.form.description, '规则51');
    const cup = makePage('cup-home');
    await cup.onLoad({ projectId: association });
    assert.equal(cup.data.hasMore, true);
    cup.onReuseLast();
    assert.match(navigations[0], /reuseLatest=1/);
    const edit = makePage('college-event-edit');
    await edit.onLoad({ projectId: association, reuseLatest: '1' });
    assert.equal(edit.data.form.description, '规则51');
    assert.equal(Number(edit.data.form.rosterMin), 2);
    assert.equal(Number(edit.data.form.rosterMax), 10);
  });
});

test('未启用内置协会编辑配置或归档时保持停用状态，不会意外启用', async () => {
  const { seed } = setupRepo();
  seed.schoolAssociations = seed.schoolAssociations.filter(
    row => !(row.schoolId === 'muc' && (row.association === 'tt' || row.association === 'tn')),
  );
  const repo = createSchoolMemoryRepo(seed);
  const res = await req(repo, {
    action: 'updateSchoolAssociation',
    payload: { association: 'tt', enableCup: false },
  });
  assert.equal(res.ok, true, res.message);
  assert.equal(res.association.status, 'disabled', '未入库内置协会编辑后应仍为 disabled');

  const archived = await req(repo, {
    action: 'setSchoolAssociationStatus',
    payload: { association: 'tn', archived: true },
  });
  assert.equal(archived.ok, true, archived.message);
  assert.equal(archived.association.status, 'disabled', '仅归档不得顺带启用未入库内置协会');
});

test('project-manage 总领队搜姓不与学院名撞字失效，新建重试复用 requestId，异常展示 leadsError', async () => {
  const { repo } = setupRepo();
  const identity = require('../miniprogram/services/school-identity.js');
  const oldIdentity = identity.forSchoolIdentity;
  const oldIdentitySpace = identity.forSpace;
  const oldMeet = identity.forMeet;
  const seenKeywords = [];
  const createRequestIds = [];
  let failLeadsOnce = true;
  let failCreateOnce = true;

  try {
    schoolSession.reset();
    schoolSession.setSchoolId('muc');
    associationScope.resetAssociation();
    identity.forSchoolIdentity = ({ association }) => new Proxy({}, {
      get: (_, action) => async (payload) => {
        if (action === 'createSchoolAssociation') {
          createRequestIds.push(payload.requestId);
          if (failCreateOnce) {
            failCreateOnce = false;
            throw new Error('网络超时');
          }
        }
        return req(repo, { action, payload, association });
      },
    });
    identity.forMeet = () => new Proxy({}, {
      get: (_, action) => async (payload) => {
        if (action === 'listMeetColleges' && failLeadsOnce) {
          throw new Error('学院目录服务暂不可用');
        }
        const out = await req(repo, { action, payload, association: '' });
        if (!out.ok) throw new Error(out.message || '请求失败');
        return out;
      },
    });
    identity.forSpace = ({ association }) => new Proxy({}, {
      get: (_, action) => async (payload) => {
        if (action === 'listSchoolMembers') seenKeywords.push(payload.keyword);
        return req(repo, { action, payload, association });
      },
    });

    const pmConfig = loadMpModule('packageCollege/project-manage/project-manage.js', 'Page');
    const pm = instantiate(pmConfig);
    await pm.onLoad({ schoolId: 'muc' });
    assert.match(pm.data.leadsError, /学院目录服务暂不可用/);
    assert.equal(pm.data.colleges.length, 0);

    failLeadsOnce = false;
    await pm.onRetryLeads();
    assert.equal(pm.data.leadsError, '');
    assert.ok(pm.data.colleges.length > 0);

    // 学院名里含有的单字（例如学院名中某个字）不应被清空成 ''
    const collegeName = pm.data.selectedCollegeName;
    const overlappingChar = collegeName.slice(0, 1);
    pm.onLeadKeyword({ detail: { value: overlappingChar } });
    await pm.loadMemberCandidates(true);
    assert.equal(seenKeywords[seenKeywords.length - 1], overlappingChar);
    pm.onLeadKeyword({ detail: { value: collegeName } });
    await pm.loadMemberCandidates(true);
    assert.equal(seenKeywords[seenKeywords.length - 1], '');

    // 新建失败重试应复用同一 requestId，修改字段后更换
    pm.onOpenCreate();
    pm.onInputField({ currentTarget: { dataset: { field: 'name' } }, detail: { value: '飞盘石榴籽杯' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'shortName' } }, detail: { value: '飞盘' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'sportName' } }, detail: { value: '飞盘' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'logoGlyph' } }, detail: { value: '盘' } });
    await pm.onSubmitProject();
    assert.match(pm.data.error, /网络超时/);
    await pm.onSubmitProject();
    assert.equal(createRequestIds.length, 2);
    assert.equal(createRequestIds[0], createRequestIds[1], '重试必须沿用同一 requestId');
    assert.equal(pm.data.formOpen, false, pm.data.error);

    pm.onOpenCreate();
    pm.onInputField({ currentTarget: { dataset: { field: 'name' } }, detail: { value: '手球石榴籽杯' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'shortName' } }, detail: { value: '手球' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'sportName' } }, detail: { value: '手球' } });
    pm.onInputField({ currentTarget: { dataset: { field: 'logoGlyph' } }, detail: { value: '手' } });
    await pm.onSubmitProject();
    assert.equal(createRequestIds.length, 3);
    assert.notEqual(createRequestIds[2], createRequestIds[1], '新一轮创建应使用新 requestId');
  } finally {
    identity.forSchoolIdentity = oldIdentity;
    identity.forMeet = oldMeet;
    identity.forSpace = oldIdentitySpace;
    clearDynamicAssociations();
    schoolSession.reset();
    associationScope.resetAssociation();
  }
});

test('team-event-list 与 association-home 冷启动自定义项目自动同步目录，详情/报名页带 themeStyle', async () => {
  const { repo } = setupRepo();
  const created = await req(repo, {
    action: 'createSchoolAssociation',
    payload: {
      requestId: 'cold_team_assoc',
      slug: 'handball',
      kind: ASSOCIATION_KIND.ASSOCIATION,
      engineType: ASSOCIATION_ENGINE.GENERIC_TEAM,
      name: '民大手球协会',
      shortName: '手球',
      sportName: '手球',
      themeKey: 'teal',
      teamConfig: { scoringMode: 'sets', bestOfSets: 3, entryMin: 2, entryMax: 12 },
    },
  });
  assert.ok(created.ok, created.message);
  const assocId = created.association.id;

  await withCupPages(repo, 'oid_muc_admin', async () => {
    clearDynamicAssociations();
    const listPage = instantiate(loadMpModule('packageTeam/team-event-list/team-event-list.js'));
    await listPage.onLoad({ projectId: assocId, create: '1', cupMode: 'college' });
    assert.equal(listPage.data.eventFormMode, 'generic');
    assert.equal(listPage.data.presetOptions[listPage.data.presetIndex].key, 'sets');
    assert.match(listPage.data.themeStyle, /#00796B/i);

    clearDynamicAssociations();
    const homePage = instantiate(loadMpModule('pages/association-home/association-home.js'));
    await homePage.onLoad({ association: assocId });
    assert.equal(homePage.data.isTeamSport, true);
    assert.ok(homePage.data.tabs.some(t => t.tab === 'teams'));
    assert.match(homePage.data.themeStyle, /#00796B/i);

    const ted = instantiate(loadMpModule('packageTeam/team-event-detail/team-event-detail.js'));
    await ted.onLoad({ eventId: 'missing' });
    assert.match(ted.data.themeStyle, /#00796B/i);

    const ced = instantiate(loadMpModule('packageCollege/college-event-detail/college-event-detail.js'));
    await ced.onLoad({ eventId: 'missing' });
    assert.match(ced.data.themeStyle, /#00796B/i);

    const ce = instantiate(loadMpModule('packageCollege/college-entry/college-entry.js'));
    await ce.onLoad({ eventId: 'missing' });
    assert.match(ce.data.themeStyle, /#00796B/i);

    for (const wxmlRel of [
      'packageCollege/college-event-detail/college-event-detail.wxml',
      'packageCollege/college-entry/college-entry.wxml',
      'packageTeam/team-event-detail/team-event-detail.wxml',
    ]) {
      const wxml = fs.readFileSync(path.join(MINI, wxmlRel), 'utf8');
      assert.match(wxml, /style="\{\{themeStyle\}\}"/, `${wxmlRel} 应绑定 themeStyle`);
    }
  });
});
