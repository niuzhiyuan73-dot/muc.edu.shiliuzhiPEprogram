/**
 * P3 学院体育聚合页、首页院级隔离与运动护照级别标识测试
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createSchoolDemoSeed } = require('../src/mock/school-seed.js');
const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { buildMeetContext } = require('../src/server/services/meet-context.js');
const { getSchoolHomeSummary } = require('../src/server/services/school-home-service.js');
const { getMySportsDashboard } = require('../src/server/services/personal-sports-service.js');
const { loadSchoolHomeView } = require('../miniprogram/services/school-home-view.js');
const { careerMilestonesOf } = require('../miniprogram/templates/personal-sports-client.js');
const { schoolMemberKey, schoolMembershipKey } = require('../src/shared/utils/school.js');
const {
  EVENT_STATUS, EVENT_HOST_SCOPE, EVENT_VISIBILITY, TEAM_EVENT_STATUS,
} = require('../src/shared/utils/constants.js');
const { MEET_LEVEL } = require('../src/shared/utils/meet-scope.js');

const NOW = new Date('2026-10-15T10:00:00.000Z');
const FUTURE = new Date(NOW.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString();

function seedFixture() {
  const seed = createSchoolDemoSeed();
  const addUser = (id, collegeId) => {
    seed.users.push({
      _id: id, openId: `oid_${id}`, nickName: id, realName: id, gender: 'M',
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'muc',
    });
    seed.schoolMembers.push({
      _id: schoolMemberKey(id, 'muc'), userId: id, schoolId: 'muc',
      collegeId, studentId: `S_${id}`, status: 'active',
    });
    for (const association of ['pkb', 'bk']) {
      seed.memberships.push({
        _id: schoolMembershipKey(id, { schoolId: 'muc', association }),
        userId: id, schoolId: 'muc', association,
        collegeId, role: 'member', status: 'active',
      });
    }
  };
  addUser('u_c01', 'c01');
  addUser('u_c02', 'c02');

  // 校级公开个人赛 + 院级公开个人赛 + 院级仅本院可见个人赛（隔离演示种子，避免排序挤出断言项）
  seed.events = [];
  seed.events.push(
    {
      _id: 'ev_school', schoolId: 'muc', association: 'pkb',
      title: '校级公开单打赛', status: EVENT_STATUS.SIGNUP, startTime: FUTURE,
      location: '体育馆', signupCount: 1, quota: 16, hostScope: EVENT_HOST_SCOPE.SCHOOL,
    },
    {
      _id: 'ev_c01_pub', schoolId: 'muc', association: 'pkb',
      title: '计科公开单打赛', status: EVENT_STATUS.SIGNUP, startTime: FUTURE,
      location: '学院场', signupCount: 1, quota: 16,
      hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', hostCollegeName: '计算机学院',
      visibility: EVENT_VISIBILITY.SCHOOL, rated: false, pointsEnabled: false,
    },
    {
      _id: 'ev_c01_only', schoolId: 'muc', association: 'pkb',
      title: '计科内部单打赛', status: EVENT_STATUS.SIGNUP, startTime: FUTURE,
      location: '学院场', signupCount: 1, quota: 16,
      hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', hostCollegeName: '计算机学院',
      visibility: EVENT_VISIBILITY.COLLEGE_ONLY, rated: false, pointsEnabled: false,
    },
  );

  // 院级仅本院可见团队赛
  seed.teamEvents = [];
  seed.teamEvents.push({
    _id: 'tev_c01_only', schoolId: 'muc', association: 'bk',
    name: '计科内部篮球赛', status: TEAM_EVENT_STATUS.REGISTRATION, startTime: FUTURE,
    location: '一号篮球场',
    hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', hostCollegeName: '计算机学院',
    visibility: EVENT_VISIBILITY.COLLEGE_ONLY,
  });

  // 运动护照：已完赛的院级个人赛名次 + 校级/院级运动会发布成绩
  seed.events.push({
    _id: 'ev_c01_done', schoolId: 'muc', association: 'pkb',
    title: '计科秋季单打赛', status: EVENT_STATUS.FINISHED, startTime: '2026-10-01T10:00:00.000Z',
    finishedAt: '2026-10-02T10:00:00.000Z', location: '学院场',
    hostScope: EVENT_HOST_SCOPE.COLLEGE, hostCollegeId: 'c01', hostCollegeName: '计算机学院',
    results: [{ userId: 'u_c01', placement: 1 }],
  });

  seed.sportsMeets = seed.sportsMeets || [];
  seed.sportsMeets.push(
    {
      _id: 'meet_school', meetId: 'meet_school', schoolId: 'muc',
      name: '校运动会', status: 'finished', level: MEET_LEVEL.SCHOOL,
      startDate: '2026-09-20', endDate: '2026-09-21', location: '主田径场',
    },
    {
      _id: 'meet_c01', meetId: 'meet_c01', schoolId: 'muc',
      name: '计科院运会', status: 'finished', level: MEET_LEVEL.COLLEGE,
      hostCollegeId: 'c01', hostCollegeName: '计算机学院',
      startDate: '2026-10-05', endDate: '2026-10-05', location: '东操场',
    },
  );
  seed.sportsMeetEvents = seed.sportsMeetEvents || [];
  seed.sportsMeetEvents.push(
    { _id: 'sme_school', schoolId: 'muc', meetId: 'meet_school', name: '男子100米', status: 'finished', rounds: 'final' },
    { _id: 'sme_c01', schoolId: 'muc', meetId: 'meet_c01', name: '男子100米', status: 'finished', rounds: 'final' },
  );
  seed.sportsMeetPublications = seed.sportsMeetPublications || [];
  seed.sportsMeetPublications.push(
    {
      _id: 'pub_school', schoolId: 'muc', meetId: 'meet_school', eventKey: 'sme_school',
      status: 'published', official: true, roundLabel: '决赛', schoolName: '中央民族大学',
      publishedAt: '2026-09-21T10:00:00.000Z',
      rows: [{ entryKey: 'e1', userIds: ['u_c01'], collegeId: 'c01', status: 'result', rank: 2 }],
    },
    {
      _id: 'pub_c01', schoolId: 'muc', meetId: 'meet_c01', eventKey: 'sme_c01',
      status: 'published', official: true, roundLabel: '决赛', schoolName: '中央民族大学',
      publishedAt: '2026-10-05T10:00:00.000Z',
      rows: [{ entryKey: 'e2', userIds: ['u_c01'], collegeId: 'c01', status: 'result', rank: 1 }],
    },
  );

  return createSchoolMemoryRepo(seed);
}

test('首页 BFF：college_only 严格隔离，hostScope/hostCollegeName 正确下发并映射', async () => {
  const repo = seedFixture();
  const ctxC01 = await buildMeetContext({ repo, actorId: 'u_c01', scope: { schoolId: 'muc' }, now: NOW });
  const ctxC02 = await buildMeetContext({ repo, actorId: 'u_c02', scope: { schoolId: 'muc' }, now: NOW });

  const homeC01 = (await getSchoolHomeSummary({ eventLimit: 10, eventFetchLimit: 10 }, ctxC01)).data;
  assert.equal(homeC01.ok, true);
  assert.ok(homeC01.upcomingEvents.some(e => e.eventId === 'ev_c01_only'));
  assert.ok(homeC01.upcomingEvents.some(e => e.eventId === 'tev_c01_only'));
  const pubEvent = homeC01.upcomingEvents.find(e => e.eventId === 'ev_c01_pub');
  assert.equal(pubEvent.hostScope, 'college');
  assert.equal(pubEvent.hostCollegeName, '计算机学院');

  const homeC02 = (await getSchoolHomeSummary({ eventLimit: 10, eventFetchLimit: 10 }, ctxC02)).data;
  assert.equal(homeC02.ok, true);
  assert.equal(homeC02.upcomingEvents.some(e => e.eventId === 'ev_c01_only'), false);
  assert.equal(homeC02.upcomingEvents.some(e => e.eventId === 'tev_c01_only'), false);
  assert.ok(homeC02.upcomingEvents.some(e => e.eventId === 'ev_c01_pub'));

  const view = await loadSchoolHomeView({
    schoolId: 'muc',
    viewerId: 'u_c01',
    identityClient: {
      async getSchoolHomeSummary() {
        return homeC01;
      },
    },
  });
  const mappedPub = view.upcomingEvents.find(e => e.id === 'ev_c01_pub');
  assert.ok(mappedPub);
  assert.equal(mappedPub.isCollegeHost, true);
  assert.equal(mappedPub.hostCollegeName, '计算机学院');
});

test('运动护照：校级与院级记录均携带 hostScope / levelTag，时间轴同步保留', async () => {
  const repo = seedFixture();
  const ctx = await buildMeetContext({ repo, actorId: 'u_c01', scope: { schoolId: 'muc' }, now: NOW });
  const res = (await getMySportsDashboard({ section: 'passport', limit: 20 }, ctx)).data;
  assert.equal(res.ok, true);

  const collegeHonor = res.items.find(item => item.title === '计科秋季单打赛');
  assert.ok(collegeHonor);
  assert.equal(collegeHonor.hostScope, 'college');
  assert.equal(collegeHonor.levelTag, '院级 · 计算机学院');

  const collegeMeet = res.items.find(item => item.title.includes('计科院运会'));
  assert.ok(collegeMeet);
  assert.equal(collegeMeet.hostScope, 'college');
  assert.equal(collegeMeet.levelTag, '院级 · 计算机学院');

  const schoolMeet = res.items.find(item => item.title.includes('校运动会'));
  assert.ok(schoolMeet);
  assert.equal(schoolMeet.hostScope, 'school');
  assert.equal(schoolMeet.levelTag, '校级');

  const milestones = careerMilestonesOf(res.items);
  const collegeNode = milestones.find(m => m.title === '计科秋季单打赛');
  assert.ok(collegeNode);
  assert.equal(collegeNode.hostScope, 'college');
  assert.equal(collegeNode.levelTag, '院级 · 计算机学院');
});

test('前端结构与入口：app.json 分包注册、协会入口、首页与护照标识、college-hub 页面文件齐备', () => {
  const appJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../miniprogram/app.json'), 'utf8'));
  const collegePkg = appJson.subPackages.find(p => p.name === 'packageCollege');
  assert.ok(collegePkg && collegePkg.pages.includes('college-hub/college-hub'));

  const assocWxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/association/association.wxml'), 'utf8');
  assert.ok(/assoc-item-college-hub/.test(assocWxml));
  assert.ok(/onChooseCollegeHub/.test(assocWxml));

  const assocJs = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/association/association.js'), 'utf8');
  assert.ok(/onChooseCollegeHub/.test(assocJs));
  assert.ok(/\/packageCollege\/college-hub\/college-hub/.test(assocJs));

  const indexWxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/index/index.wxml'), 'utf8');
  assert.ok(/item\.isCollegeHost/.test(indexWxml));

  const mySportsWxml = fs.readFileSync(path.join(__dirname, '../miniprogram/packageMember/my-sports/my-sports.wxml'), 'utf8');
  assert.ok(/item\.levelTag/.test(mySportsWxml));

  for (const ext of ['js', 'json', 'wxml', 'wxss']) {
    const file = path.join(__dirname, `../miniprogram/packageCollege/college-hub/college-hub.${ext}`);
    assert.ok(fs.existsSync(file), `缺少 ${file}`);
  }
});

test('P0-4 回归：college-hub 真实实例化走 identity.forMeet 门面并正确读取 session.account.collegeId', async () => {
  const { loadPage, instantiate } = require('./helpers/page-harness.js');
  const identity = require('../miniprogram/services/school-identity.js');
  const space = require('../miniprogram/services/association-space.js');
  const origIdentity = identity.forSchoolIdentity;
  const origMeet = identity.forMeet;
  const origSpace = space.forScope;
  let meetQuery = null;
  identity.forSchoolIdentity = () => ({
    getSchoolIdentitySession: async () => ({
      ok: true,
      account: { collegeId: 'c1' },
      collegeName: '信息工程学院',
    }),
  });
  identity.forMeet = () => ({
    listSportsMeets: async (q) => {
      meetQuery = q;
      return {
        ok: true,
        items: [{ meetId: 'mt_1', name: '信工院运会', statusLabel: '报名中' }],
        permissions: { canCreate: true, canHostCollegeId: 'c1' },
      };
    },
  });
  space.forScope = () => ({
    listSchoolEvents: async () => ({
      ok: true,
      events: [{ eventId: 'ev_1', title: '信工单打赛', statusLabel: '报名中', hostCollegeName: '信息工程学院' }],
      canPublishCollege: true,
      canHostCollegeId: '',
    }),
    listTeamEvents: async () => ({ ok: true, events: [] }),
  });
  try {
    const cfg = loadPage('college-hub');
    const page = instantiate(cfg);
    await page.onLoad({ projectId: 'pkb' });
    assert.equal(page.data.loading, false);
    assert.equal(page.data.error, '');
    assert.equal(page.data.myCollegeId, 'c1');
    assert.equal(page.data.myCollegeName, '信息工程学院');
    assert.equal(page.data.scopeMode, 'mine');
    assert.equal(meetQuery && meetQuery.hostCollegeId, 'c1');
    assert.equal(page.data.meets.length, 1);
    assert.equal(page.data.events.length, 1);
    assert.equal(page.data.canCreateMeet, true);
    assert.equal(page.data.canCreateEvent, true);
  } finally {
    identity.forSchoolIdentity = origIdentity;
    identity.forMeet = origMeet;
    space.forScope = origSpace;
  }
});

test('P2-6 回归：college-hub.wxss 使用全局主题/字号变量无硬编码，且赛事加载失败不伪装空态', async () => {
  const wxss = fs.readFileSync(path.join(__dirname, '../miniprogram/packageCollege/college-hub/college-hub.wxss'), 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,6}\b/.test(wxss), false, 'college-hub.wxss 不得硬编码颜色值');
  assert.equal(/font-size:\s*\d+rpx/.test(wxss), false, 'college-hub.wxss 不得硬编码 font-size');

  const { loadPage, instantiate } = require('./helpers/page-harness.js');
  const identity = require('../miniprogram/services/school-identity.js');
  const space = require('../miniprogram/services/association-space.js');
  const origIdentity = identity.forSchoolIdentity;
  const origMeet = identity.forMeet;
  const origSpace = space.forScope;
  identity.forSchoolIdentity = () => ({ getSchoolIdentitySession: async () => ({ ok: true, account: { collegeId: 'c1' } }) });
  identity.forMeet = () => ({ listSportsMeets: async () => ({ ok: true, items: [], permissions: {} }) });
  space.forScope = () => ({
    listSchoolEvents: async () => ({ ok: false, message: '服务暂不可用' }),
    listTeamEvents: async () => ({ ok: false, message: '服务暂不可用' }),
  });
  try {
    const page = instantiate(loadPage('college-hub'));
    await page.onLoad({ projectId: 'pkb' });
    assert.equal(page.data.eventsError, '服务暂不可用');
  } finally {
    identity.forSchoolIdentity = origIdentity;
    identity.forMeet = origMeet;
    space.forScope = origSpace;
  }
});

test('P2-A 回归：college-hub.wxml 切换项目加载中不得渲染旧赛事列表', () => {
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/packageCollege/college-hub/college-hub.wxml'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '');
  const loadingIdx = wxml.indexOf('wx:if="{{eventsLoading}}"');
  const emptyIdx = wxml.indexOf('wx:elif="{{!events.length}}"');
  const elseIdx = wxml.indexOf('<block wx:else>', emptyIdx);
  const forIdx = wxml.indexOf('wx:for="{{events}}"');
  assert.ok(loadingIdx >= 0 && emptyIdx > loadingIdx, '加载态与空态分支须在列表之前');
  assert.ok(elseIdx > emptyIdx && forIdx > elseIdx, 'events 列表须包在 <block wx:else> 内，加载中不得点击旧列表');
  assert.equal((wxml.match(/wx:for="{{events}}"/g) || []).length, 1);
  assert.match(wxml.slice(elseIdx), /<block wx:else>[\s\S]*wx:for="\{\{events\}\}"[\s\S]*<\/block>/);
});

test('批次 2 回归：college-hub 展示学院体育部长协管管理与待确认交接邀请', async () => {
  const { loadPage, instantiate } = require('./helpers/page-harness.js');
  const identity = require('../miniprogram/services/school-identity.js');
  const space = require('../miniprogram/services/association-space.js');
  const origIdentity = identity.forSchoolIdentity;
  const origMeet = identity.forMeet;
  const origSpace = space.forScope;
  let acceptedPayload = null;
  identity.forSchoolIdentity = () => ({ getSchoolIdentitySession: async () => ({ ok: true, account: { collegeId: 'c1' } }) });
  identity.forMeet = () => ({
    listSportsMeets: async () => ({ ok: true, items: [], permissions: {} }),
    getMyMeetCollegeLead: async () => ({
      lead: { collegeId: 'c1', leadRole: 'director', status: 'active' },
      outgoingTransfer: null,
      incomingTransfer: { collegeId: 'c1', collegeName: '信息工程学院', fromUserId: 'dir0', fromName: '老部长' },
    }),
    listMeetCollegeLeads: async () => ({ items: [{ userId: 'a1', name: '协管甲', leadRole: 'assistant', scopes: ['meet'] }] }),
    respondMeetCollegeDirectorTransfer: async (payload) => { acceptedPayload = payload; return { ok: true }; },
  });
  space.forScope = () => ({
    listSchoolEvents: async () => ({ ok: true, events: [{ eventId: 'e1', title: '院赛', visibility: 'college_only' }] }),
    listTeamEvents: async () => ({ ok: true, events: [] }),
  });
  try {
    const page = instantiate(loadPage('college-hub'));
    await page.onLoad({ projectId: 'pkb' });
    assert.equal(page.data.canManageCollegeLeads, true);
    assert.equal(page.data.incomingTransfer.fromName, '老部长');
    assert.equal(page.data.events[0].visibility, 'college_only');
    await page.onToggleLeadPanel();
    assert.equal(page.data.leadPanelOpen, true);
    assert.equal(page.data.collegeLeads.length, 1);
    await page.onAcceptDirectorTransfer();
    assert.deepEqual(acceptedPayload, { collegeId: 'c1', decision: 'accept', confirmed: true });
  } finally {
    identity.forSchoolIdentity = origIdentity;
    identity.forMeet = origMeet;
    space.forScope = origSpace;
  }
});
