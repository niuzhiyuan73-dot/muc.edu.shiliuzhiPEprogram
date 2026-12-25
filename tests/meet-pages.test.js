/**
 * B4b：运动会三个页面的装配自检
 * ============================================================
 * 页面问题（require 路径写错、wxml 里 bindtap 指向不存在的方法、页面没注册）
 * 只有在开发者工具里点一遍才会暴露。这里用最小环境把 Page 配置抓下来，
 * 静态比对三件事：
 *   1. 三个页面都在 app.json 注册，且四件套齐备；
 *   2. wxml 里每一个 bind/catch 处理器都在 Page 配置里真实存在；
 *   3. 协会页（tabBar 第 2 页）里有运动会入口，且入口跳的是运动会列表（R01）；
 *   4. 列表页标题就是「历史运动会记录」（R02：只有一个一级标签）。
 * ============================================================
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MINI = path.join(ROOT, 'miniprogram');
// 页面已按域拆进分包，路径一律从 app.json 查，见 helpers/page-registry.js
const { pagePathOf, pageFileOf, isRegistered } = require('./helpers/page-registry.js');
const { instantiate, withWx } = require('./helpers/page-harness.js');
const meetClient = require('../miniprogram/packageMeet/services/meet.js');
const schoolSession = require('../miniprogram/services/school-session.js');

const PAGES = ['meet-list', 'meet-detail', 'meet-setup', 'meet-college', 'meet-schedule', 'meet-score', 'meet-standing'];

/** 抓住 Page(配置)：页面文件在 require 时调用 Page()。 */
function loadPage(name) {
  const file = path.join(MINI, pagePathOf(name));
  const saved = { Page: global.Page, wx: global.wx };
  let captured = null;
  global.Page = (config) => { captured = config; };
  global.wx = global.wx || {};
  try {
    delete require.cache[require.resolve(file)];
    require(file);
  } finally {
    global.Page = saved.Page;
    global.wx = saved.wx;
  }
  assert.ok(captured, `${name} 没有调用 Page()`);
  return captured;
}

/** wxml 里声明的所有事件处理器名（bindtap / catchtap / bindinput …） */
function handlersOf(name) {
  const file = pageFileOf(name, '.wxml');
  const source = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const match of source.matchAll(/(?:bind|catch)[a-z]*="([A-Za-z0-9_]+)"/g)) names.add(match[1]);
  return [...names];
}

function configuredEvent(overrides = {}) {
  return {
    key: 'sprint-100m|male', templateId: 'sprint-100m', group: 'male',
    name: '100 米', groupLabel: '男子', entryForm: 'single', scored: true, revision: 0,
    members: 1, membersUnlimited: false, limit: 3, limitUnlimited: false, pointsText: '',
    saved: true, ...overrides,
  };
}

test('运动会七个页面都已注册，且 js/json/wxml/wxss 齐备', () => {
  for (const name of PAGES) {
    assert.ok(isRegistered(name), `${name} 未在 app.json 注册（主包或分包）`);
    for (const ext of ['js', 'json', 'wxml', 'wxss']) {
      assert.ok(fs.existsSync(pageFileOf(name, `.${ext}`)), `${name}.${ext} 缺失`);
    }
  }
});

test('wxml 里的每个事件处理器都在 Page 配置中', () => {
  for (const name of PAGES) {
    const page = loadPage(name);
    const missing = handlersOf(name).filter((handler) => typeof page[handler] !== 'function');
    assert.deepEqual(missing, [], `${name} 的 wxml 绑定了不存在的方法`);
  }
});

test('列表页标题为「历史运动会记录」，且只有一个一级标签', () => {
  const json = JSON.parse(fs.readFileSync(pageFileOf('meet-list', '.json'), 'utf8'));
  assert.equal(json.navigationBarTitleText, '历史运动会记录');

  // R02：列表页没有 tab 切换控件（不新增一级标签）
  const wxml = fs.readFileSync(pageFileOf('meet-list', '.wxml'), 'utf8');
  assert.equal(/tab-item|tabs|segmented/.test(wxml), false, '列表页不应出现一级标签切换');
});

test('协会页里有运动会入口，与协会并列并跳运动会列表（R01）', () => {
  const wxml = fs.readFileSync(pageFileOf('association', '.wxml'), 'utf8');
  assert.ok(/assoc-item-meet/.test(wxml), '协会网格里没有运动会入口');
  assert.ok(/bindtap="onChooseMeet"/.test(wxml), '运动会入口没有绑定跳转');

  const page = loadPage('association');
  assert.equal(typeof page.onChooseMeet, 'function');
});

test('列表页加载、搜索、分页与详情跳转都接到服务层', () => {
  const page = loadPage('meet-list');
  for (const method of ['reload', 'loadMore', 'onSearch', 'onYearChange', 'onStatusChange', 'onOpenMeet', 'onCreate']) {
    assert.equal(typeof page[method], 'function', `缺少 ${method}`);
  }
  assert.equal(page.data.years[0].value, '', '年份下拉第一项应为「全部年份」');
  assert.equal(page.data.statusOptions[0].value, '', '状态下拉第一项应为「全部状态」');
});

test('详情页与向导页的关键动作存在', () => {
  const detail = loadPage('meet-detail');
  for (const method of ['reload', 'onPublish', 'onDelete', 'onOpenSetup', 'onOpenAtChange', 'onCloseAtChange',
    'onInterest', 'onWithdrawInterest', 'onReview', 'onOpenCollege', 'onOpenSchedule', 'onOpenScore',
    'onOpenStanding']) {
    assert.equal(typeof detail[method], 'function', `详情页缺少 ${method}`);
  }
  const setup = loadPage('meet-setup');
  for (const method of ['loadTemplates', 'onNext', 'onToggleGroup', 'onStep', 'onSubmit', 'onCategoryTap',
    'onMembersInput', 'onLimitInput', 'onToggleMembersUnlimited', 'onToggleLimitUnlimited',
    'pickedFromEvents', 'persist']) {
    assert.equal(typeof setup[method], 'function', `向导页缺少 ${method}`);
  }
  // 带 meetId 进入时应直接落在第二步（继续配置）
  assert.equal(setup.data.step, 1, '无 meetId 时应从第一步开始');

  const college = loadPage('meet-college');
  for (const method of ['reload', 'onOpenEvent', 'onToggleApplicant', 'onSubmitEntry', 'onWithdrawEntry']) {
    assert.equal(typeof college[method], 'function', `学院工作台缺少 ${method}`);
  }

  const schedulePage = loadPage('meet-schedule');
  for (const method of ['reload', 'onSaveSession', 'onRemoveJudge', 'onStartSession',
    'onPublishSchedule', 'onPickSession', 'onOpenProcedure', 'onSaveProcedure', 'onDraw',
    'onProcPickRounds', 'onProcPickFormat', 'onProcInput',
    'onStartDateChange', 'onStartTimeChange',
    // 派裁判（顶部一块）：跨项目 / 跨场次 / 多人
    'onToggleAssignPanel', 'onAssignForEvent', 'assignTargetsOf', 'assignStateOf',
    'onToggleAssignEvent', 'onToggleAssignSession', 'onAssignAll', 'onAssignClear',
    'onAssignKeyword', 'onMoreAssignJudges', 'onToggleAssignJudge', 'onRemoveAssignJudge',
    'onSubmitAssign', 'onOpenChief', 'onPickChief', 'onRevokeChiefJudge']) {
    assert.equal(typeof schedulePage[method], 'function', `赛程编排页缺少 ${method}`);
  }

  const standingPage = loadPage('meet-standing');
  for (const method of ['reload', 'onOpenDetail']) {
    assert.equal(typeof standingPage[method], 'function', `总榜页缺少 ${method}`);
  }

  const scorePage = loadPage('meet-score');
  for (const method of ['reload', 'onOpenSession', 'onSubmitScore', 'onOpenEvent', 'onToggleVoid', 'onPublish',
    // 晋级与判胜留在录分页；分组与签表在赛程编排页
    'onPickRound', 'onAdvance', 'onSetWinner', 'decorateEvent', 'decorateBracket',
    // B9c：录分时在同项目的场次之间切换
    'openSession', 'loadEventSessions', 'onPickScoreSession', 'onNextSession']) {
    assert.equal(typeof scorePage[method], 'function', `录分页缺少 ${method}`);
  }
});


test('总裁判可见代录裁判切换器', () => {
  const source = fs.readFileSync(pageFileOf('meet-score', '.wxml'), 'utf8');
  assert.match(source, /wx:if="\{\{canPublish && scoringJudges.length\}\}"/);
  assert.doesNotMatch(source, /wx:if="\{\{canManage && scoringJudges.length\}\}"/);
});

test('总裁判从服务数据获得代录裁判名单，并可按裁判切换录分', async () => {
  const page = instantiate(loadPage('meet-score'));
  const judges = [
    { judgeId: 'judge-1', name: '甲裁判' },
    { judgeId: 'judge-2', name: '乙裁判' },
  ];
  const scoreCalls = [];
  page.client = () => ({
    getMyMeetJudgeTasks: async () => ({ items: [] }),
    getMeetSchedule: async () => ({
      canManage: false,
      canPublish: true,
      items: [{
        eventKey: 'event-1', name: '100 米', group: 'male', scoreType: 'time', rounds: 'final',
        sessions: [{ sessionKey: 'session-1', round: 'final', index: 1, roundLabel: '决赛', entryKeys: [] }],
      }],
    }),
    getMeetSessionScores: async (payload) => {
      scoreCalls.push(payload);
      return {
        session: { eventKey: 'event-1', judges, ...(payload.judgeId ? {} : { selectedJudgeId: 'judge-1' }) },
        items: [],
        canEnter: true,
      };
    },
    listMeetEventSessions: async () => ({ items: [] }),
  });

  await page.reload();
  assert.equal(page.data.canManage, false);
  assert.equal(page.data.canPublish, true);

  await page.onOpenSession({ currentTarget: { dataset: { sessionKey: 'session-1' } } });
  assert.deepEqual(page.data.scoringJudges, judges);
  assert.equal(page.data.scoringJudgeId, 'judge-1');
  assert.equal(page.data.scoringJudgeIndex, 0);
  assert.deepEqual(scoreCalls, [
    { sessionKey: 'session-1', judgeId: '' },
  ]);

  await page.onPickScoringJudge({ detail: { value: '1' } });
  assert.equal(page.data.scoringJudgeId, 'judge-2');
  assert.equal(page.data.scoringJudgeIndex, 1);
  assert.deepEqual(scoreCalls[1], { sessionKey: 'session-1', judgeId: 'judge-2' });
});

test('详情页四个跨校入口编码传递学校范围', async () => withWx(async ({ navigations }) => {
  const page = instantiate(loadPage('meet-detail'));
  const meetId = 'meet:100%/&+';
  const schoolId = 'school:旧/&+%';
  page.setData({ meetId, schoolId });
  const routes = [
    ['onOpenSchedule', '/packageMeet/meet-schedule/meet-schedule', ''],
    ['onOpenCollege', '/packageMeet/meet-college/meet-college', ''],
    ['onOpenBasic', '/packageMeet/meet-setup/meet-setup', '1'],
    ['onOpenSetup', '/packageMeet/meet-setup/meet-setup', ''],
  ];

  for (const [method, pagePath, step] of routes) {
    await page[method]();
    const url = new URL(`https://example.test${navigations[navigations.length - 1]}`);
    assert.equal(url.pathname, pagePath, method);
    assert.equal(url.searchParams.get('meetId'), meetId, method);
    assert.equal(url.searchParams.get('schoolId'), schoolId, method);
    assert.equal(url.searchParams.get('step') || '', step, method);
  }
  assert.equal(navigations.length, routes.length);
}));

test('跨校目标页优先采用 options.schoolId，并用该范围请求服务数据', async () => {
  const previousGetSchoolId = schoolSession.getSchoolId;
  const previousForScope = meetClient.forScope;
  const schoolId = 'school:target&+';
  const meetId = 'meet:target&+';
  const calls = [];
  const methods = {
    listSportsEventTemplates: async () => ({ items: [], categories: [] }),
    getSportsMeet: async () => ({ meet: { status: 'draft', registration: { open: true } }, events: [] }),
    getMeetSchedule: async () => ({ items: [], canManage: false }),
    listMeetCollegeEvents: async () => ({
      collegeId: 'college-1', items: [], byAdmin: false,
      canManage: false, meetStatus: 'registration', registration: { open: true },
    }),
    listMeetEntries: async () => ({ items: [] }),
    listMeetCollegeLeads: async () => ({ items: [] }),
  };
  schoolSession.getSchoolId = () => 'session-school';
  meetClient.forScope = (scope) => Object.fromEntries(Object.entries(methods).map(([name, method]) => [name,
    async (payload) => {
      calls.push({ name, scope: { ...scope }, payload });
      return method(payload);
    }]));

  try {
    const cases = [
      { name: 'meet-schedule', options: {}, expected: ['getMeetSchedule'] },
      { name: 'meet-college', options: {}, expected: ['listMeetCollegeEvents', 'listMeetEntries'] },
      { name: 'meet-setup', options: { step: '1' }, expected: ['getSportsMeet', 'listSportsEventTemplates'] },
      { name: 'meet-setup', options: {}, expected: ['getSportsMeet', 'listSportsEventTemplates'] },
    ];
    for (const item of cases) {
      const page = instantiate(loadPage(item.name));
      const start = calls.length;
      await page.onLoad({ meetId, schoolId, ...item.options });
      assert.equal(page.data.schoolId, schoolId, item.name);
      assert.equal(page.data.meetId, meetId, item.name);

      const pageCalls = calls.slice(start);
      assert.ok(pageCalls.length > 0, `${item.name} 未请求服务数据`);
      for (const call of pageCalls) {
        assert.equal(call.scope.schoolId, schoolId, `${item.name}.${call.name}`);
        if (call.name !== 'listSportsEventTemplates') {
          assert.equal(call.scope.meetId, meetId, `${item.name}.${call.name}`);
        }
      }
      for (const method of item.expected) {
        assert.ok(pageCalls.some((call) => call.name === method), `${item.name} 未调用 ${method}`);
      }
    }
  } finally {
    schoolSession.getSchoolId = previousGetSchoolId;
    meetClient.forScope = previousForScope;
  }
});

test('跨校运动会详情跳转录分页时保留学校范围', async () => withWx(async ({ navigations }) => {
  const page = instantiate(loadPage('meet-detail'));
  page.setData({ meetId: 'meet:100%', schoolId: 'old:school' });
  await page.onOpenScore();
  const url = new URL(`https://example.test${navigations[0]}`);
  assert.equal(url.searchParams.get('meetId'), 'meet:100%');
  assert.equal(url.searchParams.get('schoolId'), 'old:school');
}));

test('跨校学院工作台跳转详情时保留学校范围并编码编号', async () => withWx(async ({ navigations }) => {
  const page = instantiate(loadPage('meet-college'));
  page.setData({ meetId: 'meet:100%/&+', schoolId: 'old:school/&+' });
  await page.onOpenDetail();
  const url = new URL(`https://example.test${navigations[0]}`);
  assert.equal(url.searchParams.get('meetId'), 'meet:100%/&+');
  assert.equal(url.searchParams.get('schoolId'), 'old:school/&+');
}));

test('跨校赛程页跳转录分时保留学校范围并编码编号', async () => withWx(async ({ navigations }) => {
  const page = instantiate(loadPage('meet-schedule'));
  page.setData({ meetId: 'meet:100%/&+', schoolId: 'old:school/&+' });
  await page.onOpenScore();
  const url = new URL(`https://example.test${navigations[0]}`);
  assert.equal(url.searchParams.get('meetId'), 'meet:100%/&+');
  assert.equal(url.searchParams.get('schoolId'), 'old:school/&+');
}));


test('编辑即标记未保存，完成等待非防抖在途请求且不重复提交', async () => withWx(async () => {
  const page = instantiate(loadPage('meet-setup'));
  const meetId = 'meet:100%/&+';
  const schoolId = 'school:旧/&+%';
  page.setData({ meetId, schoolId, picked: [configuredEvent()], pickedCount: 1 });
  const redirects = [];
  const calls = [];
  global.wx.redirectTo = ({ url }) => redirects.push(url);

  let releaseSave;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  page.client = () => ({ configureMeetEvent: (payload) => {
    calls.push(payload);
    markStarted();
    return new Promise((resolve) => { releaseSave = resolve; });
  } });

  const saving = page.applyChange(0, { limit: 5 });
  assert.equal(page.data.picked[0].saved, false, '编辑后必须立即显示未保存');
  const completing = page.onSubmit();
  const repeated = page.onSubmit();
  await started;
  assert.equal(page.data.busy, true);
  assert.equal(redirects.length, 0, '保存未完成不能跳转');
  await repeated;
  assert.equal(calls.length, 1, '重复点击完成不能额外提交');

  releaseSave({ event: { revision: 1 } });
  await Promise.all([saving, completing]);
  assert.equal(calls.length, 1, '在途保存完成后不能再重试同一份改动');
  assert.equal(page.data.picked[0].saved, true);
  assert.equal(page.data.busy, false);
  assert.equal(redirects.length, 1);
  const url = new URL(`https://example.test${redirects[0]}`);
  assert.equal(url.searchParams.get('meetId'), meetId);
  assert.equal(url.searchParams.get('schoolId'), schoolId);
}));

test('在途保存返回后，新输入的积分仍保持未保存并在失焦时重新入库', async () => withWx(async () => {
  const page = instantiate(loadPage('meet-setup'));
  page.setData({ picked: [configuredEvent()], pickedCount: 1 });
  const calls = [];
  let releaseSave;
  let first = true;
  const started = new Promise((resolve) => {
    page.client = () => ({ configureMeetEvent: (payload) => {
      calls.push(payload);
      if (!first) return Promise.resolve({ event: { revision: 2 } });
      first = false;
      resolve();
      return new Promise((resolve) => { releaseSave = resolve; });
    } });
  });

  const saving = page.onScoredChange({ currentTarget: { dataset: { index: 0 } }, detail: { value: false } });
  await started;
  page.onPointsInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '9,7,6,5,4,3,2,1' } });
  releaseSave({ event: { revision: 1 } });
  await saving;
  assert.equal(page.data.picked[0].saved, false, '旧请求不能把新输入标成已保存');

  await page.onPointsBlur({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].personalPoints, [9, 7, 6, 5, 4, 3, 2, 1]);
  assert.equal(calls[1].expectedRevision, 1);
  assert.equal(page.data.picked[0].saved, true);
}));

test('配置保存中隐藏并卸载，最后一次编辑沿用上一份回执的版本', async () => withWx(async () => {
  const page = instantiate(loadPage('meet-setup'));
  const initial = configuredEvent({ revision: 1 });
  page.setData({ picked: [initial] });
  let started, release;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const firstResponse = new Promise(resolve => { release = resolve; });
  const writes = [];
  let revision = 1;
  page.client = () => ({ configureMeetEvent: async payload => {
    writes.push([payload.expectedRevision, payload.perCollegeLimit]);
    if (writes.length === 1) { started(); await firstResponse; }
    if (payload.expectedRevision !== revision) throw new Error('项目版本冲突');
    return { event: { revision: ++revision } };
  } });
  const first = page.applyChange(initial, { limit: 4 });
  await firstStarted;
  await page.applyChange(page.data.picked[0], { limit: 5 }, { debounce: true });
  page.onHide();
  page.onUnload();
  page.setData = () => assert.fail('卸载后禁止更新视图');
  release();
  await first;
  await page.waitForSaveQueues();
  assert.deepEqual(writes, [[1, 4], [2, 5]]);
  assert.equal(revision, 3);
}));

test('延迟保存失败时完成等待重试，显示失败且不跳转', async () => withWx(async () => {
  const page = instantiate(loadPage('meet-setup'));
  page.setData({ meetId: 'meet-1', schoolId: 'school-1', picked: [configuredEvent()], pickedCount: 1 });
  const redirects = [];
  const errors = [];
  global.wx.redirectTo = ({ url }) => redirects.push(url);
  global.wx.showModal = ({ content }) => errors.push(content);

  let rejectSave;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let calls = 0;
  page.client = () => ({ configureMeetEvent: async () => {
    calls += 1;
    if (calls === 1) {
      markStarted();
      return new Promise((_resolve, reject) => { rejectSave = reject; });
    }
    throw new Error('网络中断');
  } });

  const saving = page.applyChange(0, { limit: 5 });
  const completing = page.onSubmit();
  await started;
  assert.equal(redirects.length, 0, '失败的保存尚未返回，不能提前跳转');
  rejectSave(new Error('网络中断'));
  await Promise.all([saving, completing]);

  assert.equal(calls, 2, '首次失败后只重试一次');
  assert.equal(redirects.length, 0);
  assert.equal(page.data.busy, false);
  assert.equal(page.data.picked[0].saved, false);
  assert.equal(page.data.picked[0].saveError, '网络中断');
  assert.match(page.data.error, /还有 1 项没有保存成功/);
  assert.ok(errors.some((message) => message.includes('网络中断')), '保存失败必须弹出可见提示');
  assert.ok(errors.some((message) => message.includes('还有 1 项没有保存成功')));
}));

test('同一项目配置串行提交，并携带最新版本', async () => {
  const page = instantiate(loadPage('meet-setup'));
  page.setData({ picked: [configuredEvent()], pickedCount: 1 });
  const calls = [];
  let active = 0, peak = 0;
  page.client = () => ({ configureMeetEvent: async payload => {
    active += 1; peak = Math.max(peak, active); calls.push(payload);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    return { event: { revision: calls.length } };
  } });
  await Promise.all([
    page.onScoredChange({ currentTarget: { dataset: { index: 0 } }, detail: { value: true } }),
    page.onScoredChange({ currentTarget: { dataset: { index: 0 } }, detail: { value: false } }),
  ]);
  assert.equal(peak, 1);
  assert.deepEqual(calls.map(row => [row.expectedRevision, row.scored]), [[0, false], [1, false]]);
});

test('取消勾选排在同一项目的保存之后，避免在途写入把项目重新建出来', async () => {
  const page = instantiate(loadPage('meet-setup'));
  page.setData({ meetId: 'meet-1', schoolId: 'school-1',
    picked: [configuredEvent()], pickedCount: 1, templates: [] });
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  page.client = () => ({
    configureMeetEvent: async () => { calls.push('configure'); await gate; return { event: { revision: 1 } }; },
    removeMeetEvent: async () => { calls.push('remove'); return { ok: true }; },
  });
  const saving = page.applyChange(0, { members: 3 });
  const removing = page.onToggleGroup({
    currentTarget: { dataset: { templateId: 'sprint-100m', group: 'male' } },
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(calls, ['configure'], '删除不得抢在在途保存之前');
  release();
  await Promise.all([saving, removing]);
  assert.deepEqual(calls, ['configure', 'remove']);
  assert.equal(page.data.picked.length, 0);
});

test('继续配置：本地改过选择后，分类重读不覆盖；赛事只读一次', async () => {
  const page = instantiate(loadPage('meet-setup'));
  const row = { ...configuredEvent(), saved: true, revision: 2 };
  page.setData({ meetId: 'meet-1', schoolId: 'school-1', isContinue: true,
    picked: [row], pickedCount: 1, keyword: '', activeCategory: '' });
  page.pickedTouched = true;
  const calls = [];
  const previous = meetClient.forScope;
  meetClient.forScope = () => ({
    listSportsEventTemplates: async () => ({ items: [], categories: [] }),
    getSportsMeet: async () => { calls.push('get'); return { events: [] }; },
  });
  try {
    await page.loadTemplates();
    assert.equal(page.data.picked.length, 1, '本地已改的选择不能被服务端回填覆盖');
    await page.loadTemplates();
    assert.deepEqual(calls, ['get'], '已配置项目只读一次，切分类不重复请求');
  } finally {
    meetClient.forScope = previous;
  }
});


test('底部操作报错弹出可见提示，选择状态可供 WXML 直接索引', () => {
  const {updateMeetPage}=require('../miniprogram/packageMeet/utils/meet-ui.js');
  const previous=global.wx, messages=[];
  global.wx={showModal:opts=>messages.push(opts.content)};
  const page={data:{},setData(values){Object.assign(this.data,values);}};
  try {
    updateMeetPage(page,{error:'晋级容量不足',bulkJudges:['j1','j2']});
    assert.deepEqual(messages,['晋级容量不足']);
    assert.equal(page.data.bulkJudgesSelected.j2,true);
    updateMeetPage(page,{bulkJudges:['j1']});
    assert.equal(page.data.bulkJudgesSelected.j2,undefined);
  } finally {global.wx=previous;}
});


test('录分提交携带代录裁判，并保留其他未提交输入', async () => {
  const config=loadPage('meet-score'), calls=[];
  const page={...config,data:{...config.data,activeSessionKey:'session',scoringJudgeId:'judge',drafts:{a:'12.30',b:'13.40'}}};
  page.setData=values=>Object.assign(page.data,values);
  page.client=()=>({saveMeetJudgeScore:async p=>calls.push(p),submitMeetJudgeScore:async p=>calls.push(p)});
  page.openSession=async()=>{page.data.drafts={a:'12.30',b:''};};
  await page.onSubmitScore({currentTarget:{dataset:{entryKey:'a'}}});
  assert.equal(calls.length,2);
  assert.equal(calls[0].judgeId,'judge');
  assert.equal(calls[1].judgeId,'judge');
  assert.equal(page.data.drafts.b,'13.40');
});

test('WXML 选择状态不使用数组方法，标签正确闭合', () => {
  for(const name of PAGES){
    const source=fs.readFileSync(pageFileOf(name, '.wxml'),'utf8').replace(/<!--[\s\S]*?-->/g,'');
    assert.equal(/\.indexOf\(/.test(source),false,name);
    const stack=[];
    for(const tag of source.matchAll(/<\/?[a-zA-Z][\w-]*(?:[^>"']|"[^"]*"|'[^']*')*>/g)){
      const text=tag[0], type=/^<\/?([\w-]+)/.exec(text)[1];
      if(text.startsWith('</')) assert.equal(stack.pop(),type,name+': '+text);
      else if(!text.endsWith('/>'))stack.push(type);
    }
    assert.deepEqual(stack,[],name);
  }
});


test('派裁判面板：已派裁判带出并计数，候选里不再出现已选的人', () => {
  const page = loadPage('meet-schedule');
  const targets = [{
    eventKey: 'e1', name: '100 米', groupLabel: '男子', entryText: '32 人',
    pendingText: '', sessionCount: 2,
    sessions: [
      { sessionKey: 's1', label: '预赛 第 1 组', judges: [{ judgeId: 'j1', name: '甲' }, { judgeId: 'j2', name: '乙' }, { judgeId: 'j3', name: '丙' }] },
      { sessionKey: 's2', label: '决赛', judges: [] },
    ],
  }];
  const pool = ['j1', 'j2', 'j3', 'j4'].map((id) => ({ userId: id, name: id, collegeName: '' }));

  // 只选第 1 组：3 个已派裁判自动带出，「选裁判」不再是 0
  let state = page.assignStateOf(['s1'], targets, pool, []);
  assert.equal(state.assignJudgeCount, 3);
  assert.equal(state.assignAssignedCount, 3);
  assert.deepEqual(state.assignCandidates.map((row) => row.userId), ['j4'], '已选的人不再出现在候选里');

  // 再加一个 → 4 人；新加的那个可以撤，已派的没有 ×
  state = page.assignStateOf(['s1'], targets, pool, ['j4']);
  assert.equal(state.assignJudgeCount, 4);
  assert.equal(state.assignAssignedCount, 3);
  assert.equal(state.assignCoverage.j4, undefined);

  // 项目行三态：只选了 2 场里的 1 场 = 部分选中
  assert.deepEqual(state.assignEventState.e1, { all: false, some: true, count: 1 });
  state = page.assignStateOf(['s1', 's2'], targets, pool, []);
  assert.deepEqual(state.assignEventState.e1, { all: true, some: false, count: 2 });
});

test('派裁判只列已有场次的项目，并带上报名人数', () => {
  const page = loadPage('meet-schedule');
  const targets = page.assignTargetsOf([
    { eventKey: 'e1', name: '100 米', group: 'male', entryCount: 32, entryUnit: '人', pendingCount: 2, sessions: [{ sessionKey: 's1', displayLabel: '决赛', judges: [] }] },
    { eventKey: 'e2', name: '跳远', group: 'female', entryCount: 8, entryUnit: '人', pendingCount: 0, sessions: [] },
  ]);
  assert.deepEqual(targets.map((row) => row.eventKey), ['e1'], '没有场次的项目不该出现在派裁判列表里');
  assert.equal(targets[0].entryText, '32 人');
  assert.equal(targets[0].pendingText, '2 待审');
});

test('三个运动会页面只注册一次卸载处理，并取消待发请求和卸载后的更新', async () => {
  const [schedule, college, setup] = ['meet-schedule', 'meet-college', 'meet-setup'].map(name => {
    const source = fs.readFileSync(pageFileOf(name, '.js'), 'utf8');
    assert.equal([...source.matchAll(/^\s*onUnload\s*\(/gm)].length, 1, name);
    return instantiate(loadPage(name));
  });
  const calls = [];
  const candidates = async ({ keyword }) => { calls.push(keyword); return { items: [] }; };
  schedule.client = college.client = () => ({ listMeetJudgeCandidates: candidates });
  setup.persist = async () => { calls.push('save'); };
  setup.data.picked = [{ key: 'event', members: 2 }];

  schedule.onAssignKeyword({ detail: { value: 'assign' } });
  schedule.onChiefKeyword({ detail: { value: 'chief' } });
  college.onLeadKeyword({ detail: { value: 'lead' } });
  await setup.applyChange(0, { members: 3 }, { debounce: true });
  for (const page of [schedule, college, setup]) {
    page.onUnload();
    assert.equal(page.unloaded, true);
    page.setData = () => calls.push('setData');
    page.update({ busy: false });
  }

  await new Promise(resolve => setTimeout(resolve, 425));
  // meet-setup 的「即时保存」不能因为返回上一页丢掉刚输入的人数：onUnload 会**同步**
  // 记为一次保存（不是延迟请求）。其余页面的待发关键字请求与卸载后的 setData 仍然必须为零。
  assert.deepEqual(calls, ['save'], '只允许 meet-setup 在卸载时同步落盘一次');
  assert.ok(!calls.includes('setData'), '卸载后不得再写页面数据');
});

test('meet-detail 发布报名与开放补报窗口的提交格式与服务端校验一致', async () => {
  const detail = instantiate(loadPage('meet-detail'));
  const meetService = require('../src/server/services/meet-service');
  const regService = require('../src/server/services/meet-registration-service');
  const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
  const { buildMeetContext } = require('../src/server/services/meet-context');

  const repo = createSchoolMemoryRepo({
    schools: [{ _id: 'muc', schoolId: 'muc', name: '中央民族大学', status: 'active' }],
    users: [{ _id: 'adm1', openId: 'adm1', platformRole: 'admin', platformStatus: 'active', primarySchoolId: 'muc' }],
    schoolMembers: [{ _id: 'sm:muc:adm1', schoolId: 'muc', userId: 'adm1', collegeId: 'c01', status: 'active' }],
  });
  const now = new Date('2026-11-16T00:00:00Z');
  const ctxOf = (meetId = '') => buildMeetContext({ repo, actorId: 'adm1', scope: { schoolId: 'muc', meetId }, now });
  const created = await meetService.createSportsMeet({
    name: '页面报名发布验证', year: 2026, startDate: '2026-11-20', endDate: '2026-11-21',
  }, await ctxOf());
  const meetId = created.data.meet.meetId;
  await meetService.configureMeetEvent({ templateId: 'sprint-100m', group: 'male', perCollegeLimit: 4 }, await ctxOf(meetId));

  detail.data.schoolId = 'muc';
  detail.data.meetId = meetId;
  detail.data.openAt = '2026-11-01';
  detail.data.closeAt = '2026-11-18';
  detail.data.lateStartDate = '2026-11-19';
  detail.data.lateStartTime = '08:00';
  detail.data.lateEndDate = '2026-11-19';
  detail.data.lateEndTime = '20:00';
  detail.reload = async () => {};
  detail.client = () => ({
    publishMeetRegistration: async (payload) => {
      const res = await meetService.publishMeetRegistration(payload, await ctxOf(meetId));
      if (!res.ok) throw new Error(res.message);
      return res.data;
    },
    openMeetLateWindow: async (payload) => {
      const res = await regService.openMeetLateWindow(payload, await ctxOf(meetId));
      if (!res.ok) throw new Error(res.message);
      return res.data;
    },
  });

  await detail.onPublish();
  assert.equal(detail.data.error, '');
  assert.equal(detail.data.notice, '报名已发布');

  await detail.onSubmitLateWindow();
  assert.equal(detail.data.error, '');
  assert.equal(detail.data.notice, '补报窗口已开放');
});

test('meet-college 代报场景提交名单必须携带选中的学院编号', async () => {
  const page = instantiate(loadPage('meet-college'));
  const submitted = [];
  page.setData({
    meetId: 'meet-1',
    schoolId: 'muc',
    collegeId: 'c02',
    activeEventKey: 'ev-1',
    activeEvent: { eventKey: 'ev-1', members: 1 },
    picked: ['u_stu_1'],
  });
  page.reload = async () => {};
  page.client = () => ({
    submitMeetCollegeEntry: async (payload) => {
      submitted.push(payload);
      return { ok: true };
    },
  });

  await page.onSubmitEntry();
  assert.deepEqual(submitted, [{ eventKey: 'ev-1', userIds: ['u_stu_1'], collegeId: 'c02' }]);
});

test('meet-detail 自助多人组队：发起、转发带 joinCode、扫码/卡片自动弹窗加入与撤回', async () => {
  const detail = instantiate(loadPage('meet-detail'));
  const called = [];
  const sampleTeam = {
    entryKey: 'mform:m1:AB23CD',
    inviteCode: 'AB23CD',
    eventKey: 'ev-relay',
    eventName: '4×100接力',
    group: 'male',
    entryForm: 'team',
    expectedMembers: 2,
    unitId: 'u1',
    unitName: '计科1班',
    status: 'forming',
    captainId: 'stu1',
    isCaptain: true,
    joined: true,
    members: [{ userId: 'stu1', name: '甲', isCaptain: true }],
  };
  detail.client = () => ({
    getSportsMeet: async () => ({
      meet: {
        meetId: 'm1', name: '计科院运会', level: 'college',
        registrationMode: 'self_direct', unitMode: 'custom', status: 'registration',
        registration: { open: true, late: false },
      },
      events: [{ eventKey: 'ev-relay', name: '4×100接力', group: 'male', entryForm: 'team', members: 2 }],
      permissions: { canManage: false, canLeadCollege: false, canSelfRegister: true },
    }),
    listMeetUnits: async () => ({ units: [{ unitId: 'u1', name: '计科1班' }] }),
    getMyMeetParticipation: async () => ({ interests: [], entries: [] }),
    createMeetSelfTeam: async (payload) => {
      called.push(['create', payload]);
      return { ok: true, inviteCode: 'AB23CD', team: sampleTeam };
    },
    getMeetSelfTeam: async (payload) => {
      called.push(['get', payload]);
      return { ok: true, team: { ...sampleTeam, isCaptain: false, joined: false } };
    },
    joinMeetSelfTeam: async (payload) => {
      called.push(['join', payload]);
      return { ok: true, finalized: true, directApproved: true, entryKey: 'mtr:1' };
    },
  });

  await detail.onLoad({ meetId: 'm1', schoolId: 'muc' });
  assert.equal(detail.data.hasMultiEvent, true);

  await detail.onCreateTeam({ currentTarget: { dataset: { eventKey: 'ev-relay' } } });
  assert.equal(detail.data.teamSheet.visible, true);
  assert.equal(detail.data.teamSheet.inviteCode, 'AB23CD');
  const share = detail.onShareAppMessage();
  assert.match(share.path, /joinCode=AB23CD/);

  // 队友点转发卡片进入
  const mate = instantiate(loadPage('meet-detail'));
  mate.client = detail.client;
  await mate.onLoad({ meetId: 'm1', schoolId: 'muc', joinCode: 'ab23cd' });
  assert.equal(mate.data.teamSheet.visible, true);
  assert.equal(mate.data.teamSheet.mode, 'join');
  assert.equal(mate.data.teamSheet.inviteCode, 'AB23CD');

  await mate.onJoinTeam();
  assert.equal(mate.data.teamSheet.visible, false);
  assert.equal(mate.data.notice, '人数已齐，报名成功');
  assert.ok(called.some(([name, p]) => name === 'join' && p.inviteCode === 'AB23CD'));
});

test('meet-setup 院级自助报名 + 自定义分队允许勾选多人/接力模板', async () => {
  const page = instantiate(loadPage('meet-setup'));
  page.data.schoolId = 'muc';
  page.data.meetId = 'm1';
  page.data.level = 'college';
  page.data.registrationMode = 'self_direct';
  page.data.unitMode = 'custom';
  page.data.templates = [{
    templateId: 'relay-4x100', name: '4×100米接力', category: 'relay',
    entryForm: 'team', scoreType: 'time', defaultMembers: 4,
    recommendedGroups: ['male'],
  }];
  page.persist = async () => {};
  await page.onToggleGroup({ currentTarget: { dataset: { templateId: 'relay-4x100', group: 'male' } } });
  assert.equal(page.data.error, '');
  assert.equal(page.data.pickedCount, 1);
  assert.equal(page.data.picked[0].templateId, 'relay-4x100');
});

test('meet-college 院级运动会：部长查本院授权并拉取交接态，协管不露管理面板且可接任', async () => {
  const leadCalls = [];
  let myLeadCalls = 0;
  let acceptPayload = null;

  const dirPage = instantiate(loadPage('meet-college'));
  dirPage.client = () => ({
    listMeetCollegeEvents: async () => ({
      collegeId: 'c01', collegeName: '信息工程学院', byAdmin: false,
      canManage: false, canManageAssistants: true, canProxy: false,
      myLeadScopes: ['meet', 'college_host'], meetStatus: 'registration',
      registration: { open: true }, items: [],
    }),
    listMeetEntries: async () => ({ items: [] }),
    listMeetCollegeLeads: async (payload) => { leadCalls.push(payload); return { items: [] }; },
    getMyMeetCollegeLead: async () => {
      myLeadCalls += 1;
      return { outgoingTransfer: { collegeId: 'c01', toUserId: 'asst1', toName: '小张' }, incomingTransfer: null };
    },
  });
  await dirPage.onLoad({ meetId: 'm1', schoolId: 'muc' });
  assert.equal(dirPage.data.collegeName, '信息工程学院');
  assert.deepEqual(leadCalls, [{ collegeId: 'c01' }], '应按当前学院过滤授权列表');
  assert.equal(myLeadCalls, 1);
  assert.equal(dirPage.data.outgoingTransfer.toName, '小张');

  const asstPage = instantiate(loadPage('meet-college'));
  asstPage.client = () => ({
    listMeetCollegeEvents: async () => ({
      collegeId: 'c01', collegeName: '信息工程学院', byAdmin: false,
      canManage: false, canManageAssistants: false, canProxy: false,
      myLeadScopes: ['meet', 'college_host'], meetStatus: 'registration',
      registration: { open: true }, items: [],
    }),
    listMeetEntries: async () => ({ items: [] }),
    listMeetCollegeLeads: async () => { throw new Error('协管不应请求授权名单'); },
    getMyMeetCollegeLead: async () => ({
      outgoingTransfer: null,
      incomingTransfer: { collegeId: 'c01', collegeName: '信息工程学院', fromUserId: 'dir1', fromName: '老王' },
    }),
    respondMeetCollegeDirectorTransfer: async (payload) => { acceptPayload = payload; return { ok: true }; },
  });
  await asstPage.onLoad({ meetId: 'm1', schoolId: 'muc' });
  assert.equal(asstPage.data.canManageAssistants, false);
  assert.equal(asstPage.data.incomingTransfer.fromName, '老王');
  await asstPage.onAcceptTransfer();
  assert.deepEqual(acceptPayload, { collegeId: 'c01', decision: 'accept', confirmed: true });
});

