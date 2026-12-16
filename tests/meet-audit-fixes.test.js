/**
 * 运动会全链路审查回归测试
 * 覆盖：
 *   P0-1 胜负项目发布键收口（group_knockout 扩表不双计总榜、存量旧键平滑迁移、禁止第 2 场决赛）
 *   P0-2 校管/总裁判兼任本院部长时的角色叠加与跨院代报一致性
 *   P1-3 meet-college 总裁判边界、已删届次不陷入选院死循环、listMeetColleges 校验 liveMeet
 *   P1-4 5 处版本戳与明细并行读取竞态修复
 *   P1-5 整届软删除与项目取消后的残留读/写拦截 + 权限前置 + 元数据轻读
 *   P2   meet-score 本人兼裁判代录/已撤换裁判/0裁判提示、meet-detail 补报与待审、草稿/归档禁开赛、人数上限 20
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { createSchoolMemoryRepo } = require('../src/mock/school-memory-repo.js');
const { buildMeetContext } = require('../src/server/services/meet-context.js');
const meetService = require('../src/server/services/meet-service.js');
const leadService = require('../src/server/services/meet-college-lead-service.js');
const reg = require('../src/server/services/meet-registration-service.js');
const schedule = require('../src/server/services/meet-schedule-service.js');
const score = require('../src/server/services/meet-score-service.js');
const advance = require('../src/server/services/meet-advance-service.js');
const standing = require('../src/server/services/meet-standing-service.js');
const {
  MEET_ENTRY_MAX_MEMBERS, meetEventKey, meetSessionKey, meetPublicationKey,
} = require('../src/shared/utils/meet-scope.js');
const { collegeKey, schoolMemberKey, schoolRoleKey } = require('../src/shared/utils/school.js');
const { loadPage, instantiate, withWx } = require('./helpers/page-harness.js');
const { pageFileOf } = require('./helpers/page-registry.js');
const meetClient = require('../miniprogram/packageMeet/services/meet.js');
const schoolSession = require('../miniprogram/services/school-session.js');

const SCHOOL = 'muc';
const T0 = new Date('2026-10-24T08:00:00Z');
const WINDOW = { openAt: '2026-10-01T00:00', closeAt: '2026-10-25T23:59' };

function makeBaseRepo(extra = {}) {
  const colleges = ['c01', 'c02', 'c03', 'c04'].map((id, idx) => ({
    _id: collegeKey(SCHOOL, id), schoolId: SCHOOL, collegeId: id, name: `${idx + 1} 院`, status: 'active',
  }));
  const userIds = [
    ['u_admin', 'c01'], ['u_chief', 'c01'], ['u_lead1', 'c01'], ['u_lead2', 'c02'],
    ['u_j1', 'c01'], ['u_j2', 'c01'], ['u_s1', 'c01'], ['u_s2', 'c01'], ['u_s3', 'c02'],
    ['u_s4', 'c02'], ['u_s5', 'c03'], ['u_s6', 'c04'],
  ];
  const users = userIds.map(([id]) => ({
    _id: id, openId: `o_${id}`, nickName: id, realName: id,
    gender: 'M', platformStatus: 'active', platformRole: 'member', primarySchoolId: SCHOOL,
  }));
  const schoolMembers = userIds.map(([userId, collegeId]) => ({
    _id: schoolMemberKey(userId, SCHOOL), schoolId: SCHOOL, userId, collegeId, status: 'active', gender: 'male',
  }));
  const schoolRoles = [
    { _id: schoolRoleKey('u_admin', SCHOOL), schoolId: SCHOOL, userId: 'u_admin', role: 'admin', status: 'active' },
  ];
  return createSchoolMemoryRepo({
    schools: [{ _id: SCHOOL, schoolId: SCHOOL, name: '中央民族大学', status: 'active' }],
    colleges,
    users: [...users, ...(extra.users || [])],
    schoolMembers: [...schoolMembers, ...(extra.schoolMembers || [])],
    schoolRoles: [...schoolRoles, ...(extra.schoolRoles || [])],
    ...(extra.seed || {}),
  });
}

const ctxOf = (repo, actorId, meetId = '', at = T0) => buildMeetContext({
  repo, actorId, scope: { schoolId: SCHOOL, meetId }, now: at,
});

async function enroll(repo, meetId, admin, eventKey, userIds, actorId, collegeId) {
  for (const userId of userIds) {
    const r = await reg.submitMeetInterest({ eventKey }, await ctxOf(repo, userId, meetId));
    assert.equal(r.ok, true, r.message);
  }
  const sub = await reg.submitMeetCollegeEntry(
    { eventKey, userIds, ...(collegeId ? { collegeId } : {}) },
    await ctxOf(repo, actorId, meetId),
  );
  assert.equal(sub.ok, true, sub.message);
  const rev = await reg.reviewMeetEntry({ entryKey: sub.data.entry._id, decision: 'approve' }, admin);
  assert.equal(rev.ok, true, rev.message);
  return sub.data.entry._id;
}

test('P0-1: group_knockout 发布后同分扩表重发不双计总榜与荣誉，且只保留最新一份发布', async () => {
  const repo = makeBaseRepo();
  const created = await meetService.createSportsMeet({
    name: '扩表复核届', year: 2026, startDate: '2026-10-24', endDate: '2026-10-25',
  }, await ctxOf(repo, 'u_admin'));
  const meetId = created.data.meet.meetId;
  const admin = await ctxOf(repo, 'u_admin', meetId);

  const eventKey = meetEventKey(meetId, 'tug-of-war', 'mixed');
  await meetService.configureMeetEvent({
    templateId: 'tug-of-war', group: 'mixed', members: 1, perCollegeLimit: 1,
    format: 'group_knockout', groups: { count: 2, advancePerGroup: 1 },
  }, admin);
  await meetService.publishMeetRegistration(WINDOW, admin);

  const e1 = await enroll(repo, meetId, admin, eventKey, ['u_s1'], 'u_admin', 'c01');
  const e2 = await enroll(repo, meetId, admin, eventKey, ['u_s3'], 'u_admin', 'c02');
  const e3 = await enroll(repo, meetId, admin, eventKey, ['u_s5'], 'u_admin', 'c03');
  const e4 = await enroll(repo, meetId, admin, eventKey, ['u_s6'], 'u_admin', 'c04');
  // 直接写成每组 3 队同分场景（2 组 × 3 队），先让正常出线（各组 1 名 -> size=2, totalRounds=1）
  const ev = await repo.sportsMeetEvents.getById(eventKey);
  await repo.sportsMeetEvents.set(eventKey, {
    ...ev,
    bracket: {
      format: 'group_knockout', size: 2, totalRounds: 1,
      groups: { count: 2, advancePerGroup: 1 },
      groupEntries: { 1: [e1, e2, 'e_extra1'], 2: [e3, e4, 'e_extra2'] },
    },
  });
  await repo.sportsMeetEntries.set('e_extra1', {
    _id: 'e_extra1', schoolId: SCHOOL, meetId, eventKey, collegeId: 'c01', userIds: ['u_s2'], status: 'approved',
  });
  await repo.sportsMeetEntries.set('e_extra2', {
    _id: 'e_extra2', schoolId: SCHOOL, meetId, eventKey, collegeId: 'c02', userIds: ['u_s4'], status: 'approved',
  });
  const g1 = [[e1, e2], [e1, 'e_extra1'], [e2, 'e_extra1']];
  const g2 = [[e3, e4], [e3, 'e_extra2'], [e4, 'e_extra2']];
  for (let i = 0; i < 3; i += 1) {
    await repo.sportsMeetSessions.set(meetSessionKey(meetId, eventKey, 'g1', i + 1), {
      schoolId: SCHOOL, meetId, eventKey, round: 'g1', index: i + 1, entryKeys: g1[i], winnerEntryKey: '',
    });
    await repo.sportsMeetSessions.set(meetSessionKey(meetId, eventKey, 'g2', i + 1), {
      schoolId: SCHOOL, meetId, eventKey, round: 'g2', index: i + 1, entryKeys: g2[i], winnerEntryKey: '',
    });
  }
  const r1Key = meetSessionKey(meetId, eventKey, 'r1', 1);
  await repo.sportsMeetSessions.set(r1Key, {
    schoolId: SCHOOL, meetId, eventKey, round: 'r1', index: 1, entryKeys: [null, null], winnerEntryKey: '',
  });

  // 第一轮小组赛：e1 全胜、e3 全胜 -> 出线 2 人（totalRounds=1）
  for (const [k, w] of [
    [meetSessionKey(meetId, eventKey, 'g1', 1), e1],
    [meetSessionKey(meetId, eventKey, 'g1', 2), e1],
    [meetSessionKey(meetId, eventKey, 'g1', 3), e2],
    [meetSessionKey(meetId, eventKey, 'g2', 1), e3],
    [meetSessionKey(meetId, eventKey, 'g2', 2), e3],
    [meetSessionKey(meetId, eventKey, 'g2', 3), e4],
  ]) {
    assert.equal((await advance.setMeetMatchWinner({ sessionKey: k, winnerEntryKey: w }, admin)).ok, true);
  }
  assert.equal((await advance.setMeetMatchWinner({ sessionKey: r1Key, winnerEntryKey: e1 }, admin)).ok, true);
  const pub1 = await score.publishMeetResults({ eventKey }, admin);
  assert.equal(pub1.ok, true, pub1.message);
  assert.equal(pub1.data.publication.sessionKey, 'all');

  // 更正小组赛成连环同分 -> 扩表（6 队出线 -> size=8, totalRounds=3）
  assert.equal((await advance.setMeetMatchWinner({ sessionKey: r1Key, winnerEntryKey: '' }, admin)).ok, true);
  assert.equal((await advance.setMeetMatchWinner({
    sessionKey: meetSessionKey(meetId, eventKey, 'g1', 2), winnerEntryKey: 'e_extra1',
  }, admin)).ok, true);
  const exp = await advance.setMeetMatchWinner({
    sessionKey: meetSessionKey(meetId, eventKey, 'g2', 2), winnerEntryKey: 'e_extra2',
  }, admin);
  assert.equal(exp.ok, true, exp.message);
  assert.equal(exp.data.expanded, true);

  // 打完扩表后的全部淘汰赛场次
  const allSessions = (await repo.forMeet({ schoolId: SCHOOL, meetId }).sportsMeetSessions.listByProject(eventKey))
    .filter(s => /^r[1-3]$/.test(s.round))
    .sort((a, b) => Number(a.round.slice(1)) - Number(b.round.slice(1)) || a.index - b.index);
  for (const s of allSessions) {
    const cur = await repo.sportsMeetSessions.getById(s._id);
    if (cur.winnerEntryKey) continue;
    const sides = (cur.entryKeys || []).filter(Boolean);
    if (sides.length === 2) {
      assert.equal((await advance.setMeetMatchWinner({ sessionKey: cur._id, winnerEntryKey: sides[0] }, admin)).ok, true);
    }
  }
  const pub2 = await score.publishMeetResults({ eventKey }, admin);
  assert.equal(pub2.ok, true, pub2.message);
  assert.equal(pub2.data.publication.version, 2);

  // 校验不双计总榜、只存在一份有效发布、getPublishedResults 返回第 2 版
  const pubs = (await repo.forMeet({ schoolId: SCHOOL, meetId }).sportsMeetPublications.listByProject(eventKey))
    .filter(d => d.status === 'published');
  assert.equal(pubs.length, 1);
  assert.equal(pubs[0].version, 2);

  const board = await standing.getMeetStandings({}, admin);
  const expectedSum = pub2.data.publication.rows.reduce((sum, r) => sum + Number(r.points || 0), 0);
  const actualSum = board.data.items.reduce((sum, r) => sum + Number(r.total || 0), 0);
  assert.equal(actualSum, expectedSum, '扩表重发后总榜分值必须严格等于第 2 版净积分');

  const view = await score.getPublishedResults({ eventKey }, admin);
  assert.equal(view.data.publication.version, 2);
});

test('P0-1b: 存量旧键发布在重新发布时被标记 superseded 且净回滚总榜，heat_final 禁止第 2 场决赛', async () => {
  const repo = makeBaseRepo();
  const created = await meetService.createSportsMeet({
    name: '存量兼容届', year: 2026, startDate: '2026-10-24', endDate: '2026-10-25',
  }, await ctxOf(repo, 'u_admin'));
  const meetId = created.data.meet.meetId;
  const admin = await ctxOf(repo, 'u_admin', meetId);

  const sprint = meetEventKey(meetId, 'sprint-100m', 'male');
  await meetService.configureMeetEvent({ templateId: 'sprint-100m', group: 'male', rounds: 'heat_final' }, admin);
  const badFinal = await schedule.saveMeetSession({
    eventKey: sprint, round: 'final', index: 2, startAt: '2026-10-24 10:00', venue: '田径场',
  }, admin);
  assert.equal(badFinal.ok, false);
  assert.match(badFinal.message, /只允许设置一个决赛场次/);

  const tug = meetEventKey(meetId, 'tug-of-war', 'mixed');
  await meetService.configureMeetEvent({ templateId: 'tug-of-war', group: 'mixed', members: 1, perCollegeLimit: 1 }, admin);
  await meetService.publishMeetRegistration(WINDOW, admin);
  const e1 = await enroll(repo, meetId, admin, tug, ['u_s1'], 'u_admin', 'c01');
  const e2 = await enroll(repo, meetId, admin, tug, ['u_s3'], 'u_admin', 'c02');
  await advance.drawMeetBracket({ eventKey: tug, seed: 1 }, admin);
  const r1Key = meetSessionKey(meetId, tug, 'r1', 1);
  await advance.setMeetMatchWinner({ sessionKey: r1Key, winnerEntryKey: e1 }, admin);

  // 人工注入旧版按 r1 键落库的发布与总榜快照
  const legacyKey = meetPublicationKey(meetId, tug, r1Key);
  await repo.sportsMeetPublications.set(legacyKey, {
    _id: legacyKey, schoolId: SCHOOL, meetId, eventKey: tug, sessionKey: r1Key,
    version: 1, status: 'published', official: true,
    rows: [
      { entryKey: e1, collegeId: 'c01', userIds: ['u_s1'], rank: 1, points: 18, status: 'result' },
      { entryKey: e2, collegeId: 'c02', userIds: ['u_s3'], rank: 2, points: 14, status: 'result' },
    ],
  });
  await repo.sportsMeetStandings.set(`mtb:${meetId}:c01`, {
    _id: `mtb:${meetId}:c01`, schoolId: SCHOOL, meetId, collegeId: 'c01', total: 18, gold: 1, silver: 0, bronze: 0,
  });
  await repo.sportsMeetStandings.set(`mtb:${meetId}:c02`, {
    _id: `mtb:${meetId}:c02`, schoolId: SCHOOL, meetId, collegeId: 'c02', total: 14, gold: 0, silver: 1, bronze: 0,
  });

  // 改判 e2 胜并重新发布 -> 应落入 'all'、旧键 superseded、c01 清零 c02 拿 18 分
  await advance.setMeetMatchWinner({ sessionKey: r1Key, winnerEntryKey: e2 }, admin);
  const pub = await score.publishMeetResults({ eventKey: tug }, admin);
  assert.equal(pub.ok, true, pub.message);
  assert.equal(pub.data.publication.sessionKey, 'all');
  assert.equal(pub.data.publication.version, 2);
  const oldDoc = await repo.sportsMeetPublications.getById(legacyKey);
  assert.equal(oldDoc.status, 'superseded');
  assert.equal(oldDoc.official, false);

  const board = await standing.getMeetStandings({}, admin);
  const c01 = board.data.items.find(r => r.collegeId === 'c01');
  const c02 = board.data.items.find(r => r.collegeId === 'c02');
  assert.equal(c01.total, 14);
  assert.equal(c01.gold, 0);
  assert.equal(c01.silver, 1);
  assert.equal(c02.total, 18);
  assert.equal(c02.gold, 1);
});

test('P0-2: 校管与总裁判兼任 c01 部长时，默认看 c01 且传 c02 可代报/查/撤回 c02', async () => {
  const repo = makeBaseRepo();
  const created = await meetService.createSportsMeet({
    name: '兼任部长届', year: 2026, startDate: '2026-10-24', endDate: '2026-10-25',
  }, await ctxOf(repo, 'u_admin'));
  const meetId = created.data.meet.meetId;
  const admin = await ctxOf(repo, 'u_admin', meetId);
  const eventKey = meetEventKey(meetId, 'sprint-100m', 'male');
  await meetService.configureMeetEvent({ templateId: 'sprint-100m', group: 'male', perCollegeLimit: 3 }, admin);
  await meetService.publishMeetRegistration(WINDOW, admin);

  // 让 u_chief 同时担任总裁判和 c01 学院部长；让 u_admin 先任命 c01 部长给 u_chief 后再自己也测试
  await meetService.appointMeetChiefJudge({ userId: 'u_chief' }, admin);
  await leadService.grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_chief' }, admin);
  const chief = await ctxOf(repo, 'u_chief', meetId);

  // 总裁判兼 c01 部长：不传 collegeId -> 默认本院 c01，且 canProxy: true
  const ownEvents = await reg.listMeetCollegeEvents({}, chief);
  assert.equal(ownEvents.ok, true, ownEvents.message);
  assert.equal(ownEvents.data.collegeId, 'c01');
  assert.equal(ownEvents.data.byAdmin, false);
  assert.equal(ownEvents.data.canProxy, true);
  const ownEntries = await reg.listMeetEntries({}, chief);
  assert.equal(ownEntries.ok, true, ownEntries.message);

  // 传 collegeId: 'c02' -> 代报 c02，listMeetCollegeEvents / listMeetEntries / submit / withdraw 全部对齐 c02
  await reg.submitMeetInterest({ eventKey }, await ctxOf(repo, 'u_s3', meetId));
  const c02Events = await reg.listMeetCollegeEvents({ collegeId: 'c02' }, chief);
  assert.equal(c02Events.ok, true, c02Events.message);
  assert.equal(c02Events.data.collegeId, 'c02');
  assert.equal(c02Events.data.byAdmin, true);

  const submitted = await reg.submitMeetCollegeEntry({ eventKey, userIds: ['u_s3'], collegeId: 'c02' }, chief);
  assert.equal(submitted.ok, true, submitted.message);
  assert.equal(submitted.data.collegeId, 'c02');
  assert.equal(submitted.data.byAdmin, true);

  const c02Entries = await reg.listMeetEntries({ collegeId: 'c02' }, chief);
  assert.equal(c02Entries.ok, true);
  assert.equal(c02Entries.data.items.length, 1);
  assert.equal(c02Entries.data.items[0].collegeId, 'c02');

  const withdrawn = await reg.withdrawMeetCollegeEntry({ entryKey: submitted.data.entry._id }, chief);
  assert.equal(withdrawn.ok, true, withdrawn.message);

  // 校管理员兼 c02 部长测试（把 u_admin 放到 c02 部长测试兼任场景）
  await leadService.grantMeetCollegeLead({ collegeId: 'c02', userId: 'u_lead2' }, admin);
  await leadService.revokeMeetCollegeLead({ collegeId: 'c01' }, admin);
  await leadService.grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_admin' }, admin);
  const adminC02 = await reg.listMeetCollegeEvents({ collegeId: 'c02' }, admin);
  assert.equal(adminC02.data.collegeId, 'c02');
  assert.equal(adminC02.data.byAdmin, true);
});

test('P1-3: meet-college 总裁判不请求/不展示部长管理，已删届次直接报错不循环选院', async () => {
  const wxml = fs.readFileSync(pageFileOf('meet-college', '.wxml'), 'utf8');
  assert.match(wxml, /wx:if="\{\{canManage\}\}"/);
  assert.match(wxml, /wx:if="\{\{canProxy && collegeId && !needCollege\}\}"/);

  const prevForScope = meetClient.forScope;
  const prevGetSchoolId = schoolSession.getSchoolId;
  schoolSession.getSchoolId = () => SCHOOL;

  try {
    // 场景 A：总裁判加载
    const calls = [];
    meetClient.forScope = () => ({
      listMeetCollegeEvents: async () => ({ collegeId: 'c02', byAdmin: true, canProxy: true, items: [] }),
      listMeetEntries: async () => ({ items: [] }),
      getSportsMeet: async () => ({
        meet: { status: 'registration', registration: { open: true } },
        permissions: { canManage: false, canLeadCollege: true },
      }),
      listMeetCollegeLeads: async () => { calls.push('listMeetCollegeLeads'); return { items: [] }; },
      listMeetJudgeCandidates: async () => { calls.push('listMeetJudgeCandidates'); return { items: [] }; },
    });
    const page = instantiate(loadPage('meet-college'));
    await page.onLoad({ schoolId: SCHOOL, meetId: 'mt_1' });
    assert.equal(page.data.canManage, false);
    assert.equal(page.data.canProxy, true);
    await page.onAppointLead();
    assert.deepEqual(calls, [], '总裁判不应调 listMeetCollegeLeads 或 listMeetJudgeCandidates');

    // 场景 B：已软删除运动会 -> 不陷入选院循环
    let collegeCalls = 0;
    meetClient.forScope = () => ({
      listMeetCollegeEvents: async () => { throw new Error('运动会不存在或已删除'); },
      listMeetEntries: async () => { throw new Error('运动会不存在或已删除'); },
      getSportsMeet: async () => { throw new Error('运动会不存在或已删除'); },
      listMeetColleges: async () => { collegeCalls += 1; return { items: [{ collegeId: 'c01', name: '一院' }] }; },
    });
    const deletedPage = instantiate(loadPage('meet-college'));
    await withWx(async () => {
      await deletedPage.onLoad({ schoolId: SCHOOL, meetId: 'mt_deleted' });
    });
    assert.equal(collegeCalls, 0);
    assert.equal(deletedPage.data.needCollege, false);
    assert.match(deletedPage.data.error, /不存在或已删除/);
  } finally {
    meetClient.forScope = prevForScope;
    schoolSession.getSchoolId = prevGetSchoolId;
  }

  // 服务端 listMeetColleges 拦截已删运动会
  const repo = makeBaseRepo();
  const created = await meetService.createSportsMeet({
    name: '删除校验届', year: 2026, startDate: '2026-10-24', endDate: '2026-10-25',
  }, await ctxOf(repo, 'u_admin'));
  const meetId = created.data.meet.meetId;
  await meetService.deleteSportsMeet({}, await ctxOf(repo, 'u_admin', meetId));
  const res = await meetService.listMeetColleges({}, await ctxOf(repo, 'u_admin', meetId));
  assert.equal(res.ok, false);
  assert.match(res.message, /不存在或已删除/);
});

test('P1-4: 5 处版本戳先于明细读取，并发修改在明细窗口期间会被拦截', async () => {
  const repo = makeBaseRepo();
  const created = await meetService.createSportsMeet({
    name: '竞态验证届', year: 2026, startDate: '2026-10-24', endDate: '2026-10-25',
  }, await ctxOf(repo, 'u_admin'));
  const meetId = created.data.meet.meetId;
  const admin = await ctxOf(repo, 'u_admin', meetId);

  const sprint = meetEventKey(meetId, 'sprint-100m', 'male');
  const tug = meetEventKey(meetId, 'tug-of-war', 'mixed');
  await meetService.configureMeetEvent({ templateId: 'sprint-100m', group: 'male', perCollegeLimit: 3 }, admin);
  await meetService.configureMeetEvent({ templateId: 'tug-of-war', group: 'mixed', members: 1, perCollegeLimit: 1 }, admin);
  await meetService.publishMeetRegistration(WINDOW, admin);

  await enroll(repo, meetId, admin, sprint, ['u_s1'], 'u_admin', 'c01');
  await enroll(repo, meetId, admin, sprint, ['u_s3'], 'u_admin', 'c02');
  await enroll(repo, meetId, admin, tug, ['u_s1'], 'u_admin', 'c01');
  await enroll(repo, meetId, admin, tug, ['u_s3'], 'u_admin', 'c02');

  const injectOnce = (targetObj, methodName, mutateFn) => {
    const raw = targetObj[methodName];
    let fired = false;
    targetObj[methodName] = async (...args) => {
      const res = await raw.apply(targetObj, args);
      if (!fired) { fired = true; await mutateFn(); }
      return res;
    };
    return () => { targetObj[methodName] = raw; };
  };

  // 1. setMeetEventProcedure：读 sessions 时并发修改 event.revision
  const scopedRepo = repo.forMeet({ schoolId: SCHOOL, meetId });
  const rawForMeet = repo.forMeet;
  let hook = null;
  repo.forMeet = (s) => {
    const surface = rawForMeet.call(repo, s);
    if (hook) {
      const { col, fn } = hook;
      const orig = surface[col].listByProject;
      let fired = false;
      surface[col].listByProject = async (...args) => {
        const out = await orig.apply(surface[col], args);
        if (!fired) { fired = true; await fn(); }
        return out;
      };
    }
    return surface;
  };

  // 1. setMeetEventProcedure
  hook = {
    col: 'sportsMeetSessions',
    fn: async () => {
      const ev = await repo.sportsMeetEvents.getById(sprint);
      await repo.sportsMeetEvents.set(sprint, { ...ev, revision: Number(ev.revision || 0) + 1 });
    },
  };
  const rProc = await meetService.setMeetEventProcedure({ eventKey: sprint, rounds: 'final', heatCapacity: 6 }, admin);
  assert.equal(rProc.ok, false);
  assert.match(rProc.message, /已变化/);

  // 2. drawMeetBracket
  hook = {
    col: 'sportsMeetEntries',
    fn: async () => {
      const ev = await repo.sportsMeetEvents.getById(tug);
      await repo.sportsMeetEvents.set(tug, { ...ev, revision: Number(ev.revision || 0) + 1 });
    },
  };
  const rDrawBracket = await advance.drawMeetBracket({ eventKey: tug, seed: 1 }, admin);
  assert.equal(rDrawBracket.ok, false);
  assert.match(rDrawBracket.message, /已变化/);

  // 正常 drawMeetBracket 之后测 3. setMeetMatchWinner & 4. resetMeetDraw
  hook = null;
  assert.equal((await advance.drawMeetBracket({ eventKey: tug, seed: 1 }, admin)).ok, true);
  const r1Key = meetSessionKey(meetId, tug, 'r1', 1);
  const match = await repo.sportsMeetSessions.getById(r1Key);

  hook = {
    col: 'sportsMeetSessions',
    fn: async () => {
      const ev = await repo.sportsMeetEvents.getById(tug);
      await repo.sportsMeetEvents.set(tug, { ...ev, revision: Number(ev.revision || 0) + 1 });
    },
  };
  const rWinner = await advance.setMeetMatchWinner({ sessionKey: r1Key, winnerEntryKey: match.entryKeys[0] }, admin);
  assert.equal(rWinner.ok, false);
  assert.match(rWinner.message, /已变化/);

  const rReset = await advance.resetMeetDraw({ eventKey: tug }, admin);
  assert.equal(rReset.ok, false);
  assert.match(rReset.message, /已变化/);

  // 5. publishMeetSchedule：读 events 期间并发推进 scheduleRevision
  hook = null;
  await schedule.saveMeetSession({ eventKey: sprint, round: 'final', index: 1, startAt: '2026-10-24 09:00', venue: '场1' }, admin);
  await schedule.saveMeetSession({ eventKey: tug, round: 'r1', index: 1, startAt: '2026-10-24 10:00', venue: '场2' }, admin);
  const restoreList = injectOnce(repo.sportsMeetEvents, 'listByScope', async () => {
    const m = await repo.sportsMeets.getById(meetId);
    await repo.sportsMeets.set(meetId, { ...m, scheduleRevision: Number(m.scheduleRevision || 0) + 1 });
  });
  const rSched = await schedule.publishMeetSchedule({}, admin);
  restoreList();
  assert.equal(rSched.ok, false);
  assert.match(rSched.message, /已变化/);
  repo.forMeet = rawForMeet;
});

test('P1-5: 整届软删除与项目取消拦截残留读写，removeMeetJudge 鉴权前置，metadataOnly 不读明细行', async () => {
  const repo = makeBaseRepo();
  const created = await meetService.createSportsMeet({
    name: '软删取消届', year: 2026, startDate: '2026-10-24', endDate: '2026-10-25',
  }, await ctxOf(repo, 'u_admin'));
  const meetId = created.data.meet.meetId;
  const admin = await ctxOf(repo, 'u_admin', meetId);

  const sprint = meetEventKey(meetId, 'sprint-100m', 'male');
  const tug = meetEventKey(meetId, 'tug-of-war', 'mixed');
  await meetService.configureMeetEvent({ templateId: 'sprint-100m', group: 'male', perCollegeLimit: 3 }, admin);
  await meetService.configureMeetEvent({ templateId: 'tug-of-war', group: 'mixed', members: 1, perCollegeLimit: 1 }, admin);

  // 草稿期：非管理者不能读学院工作台或申请人池
  assert.equal((await reg.listMeetCollegeEvents({}, await ctxOf(repo, 'u_lead1', meetId))).ok, false);
  await leadService.grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_lead1' }, admin);
  const draftPool = await reg.getMeetApplicantPool({ eventKey: sprint }, await ctxOf(repo, 'u_lead1', meetId));
  assert.equal(draftPool.ok, false);
  assert.match(draftPool.message, /尚未发布/);

  await meetService.publishMeetRegistration(WINDOW, admin);
  const member = await ctxOf(repo, 'u_s1', meetId);
  const e1 = await enroll(repo, meetId, admin, sprint, ['u_s1'], 'u_lead1');
  const e2 = await enroll(repo, meetId, admin, sprint, ['u_s3'], 'u_admin', 'c02');
  await schedule.saveMeetSession({ eventKey: sprint, round: 'final', index: 1, startAt: '2026-10-24 09:00', venue: '场' }, admin);
  const sKey = meetSessionKey(meetId, sprint, 'final', 1);
  await schedule.assignMeetJudge({ sessionKey: sKey, judgeId: 'u_j1' }, admin);
  await score.saveMeetJudgeScore({ sessionKey: sKey, entryKey: e1, judgeId: 'u_j1', rawText: '12.00' }, admin);
  await score.submitMeetJudgeScore({ sessionKey: sKey, entryKey: e1, judgeId: 'u_j1' }, admin);
  await score.saveMeetJudgeScore({ sessionKey: sKey, entryKey: e2, judgeId: 'u_j1', rawText: '12.50' }, admin);
  await score.submitMeetJudgeScore({ sessionKey: sKey, entryKey: e2, judgeId: 'u_j1' }, admin);
  assert.equal((await score.publishMeetResults({ eventKey: sprint }, admin)).ok, true);

  // metadataOnly 不应读场次/学院明细，只读发布快照与项目清单
  let sessionListCount = 0;
  let collegeListCount = 0;
  const rawSessionList = repo.sportsMeetSessions.list;
  const rawCollegeList = repo.sportsMeetColleges.list;
  repo.sportsMeetSessions.list = async (...args) => { sessionListCount += 1; return rawSessionList.apply(repo.sportsMeetSessions, args); };
  repo.sportsMeetColleges.list = async (...args) => { collegeListCount += 1; return rawCollegeList.apply(repo.sportsMeetColleges, args); };
  const metaRes = await score.listMeetPublishedResults({ metadataOnly: true }, member);
  repo.sportsMeetSessions.list = rawSessionList;
  repo.sportsMeetColleges.list = rawCollegeList;
  assert.equal(metaRes.ok, true);
  assert.equal(metaRes.data.items.length, 1);
  assert.equal(sessionListCount, 0);
  assert.equal(collegeListCount, 0);

  // 非管理员调 removeMeetJudge 必须在读取成绩前被拒绝
  let scoreQueryCount = 0;
  const rawScoreList = repo.sportsMeetScores.list;
  repo.sportsMeetScores.list = async (...args) => { scoreQueryCount += 1; return rawScoreList.apply(repo.sportsMeetScores, args); };
  const unauthRemove = await schedule.removeMeetJudge({ sessionKey: sKey, judgeId: 'u_j1' }, member);
  repo.sportsMeetScores.list = rawScoreList;
  assert.equal(unauthRemove.ok, false);
  assert.match(unauthRemove.message, /校级管理员/);
  assert.equal(scoreQueryCount, 0);

  // 取消唯一的已发布项目 sprint -> listMeetPublishedResults 返回 published: false
  assert.equal((await meetService.removeMeetEvent({ eventKey: sprint }, admin)).ok, true);
  const afterCancelPub = await score.listMeetPublishedResults({}, member);
  assert.equal(afterCancelPub.data.published, false);
  assert.equal(afterCancelPub.data.total, 0);

  // 已取消项目不能改赛制、不能撤裁判、不能批量指派
  assert.equal((await meetService.setMeetEventProcedure({ eventKey: sprint, rounds: 'final', heatCapacity: 4 }, admin)).ok, false);
  assert.equal((await schedule.removeMeetJudge({ sessionKey: sKey, judgeId: 'u_j1' }, admin)).ok, false);
  assert.equal((await schedule.assignMeetJudges({ sessionKeys: [sKey], judgeIds: ['u_j2'] }, admin)).ok, false);

  // 整届软删除后所有残留读口子全部拦截
  assert.equal((await meetService.deleteSportsMeet({}, admin)).ok, true);
  const delCtx = await ctxOf(repo, 'u_s1', meetId);
  const delLeadCtx = await ctxOf(repo, 'u_lead1', meetId);
  assert.equal((await advance.getMeetBracket({ eventKey: tug }, delCtx)).ok, false);
  assert.equal((await reg.getMyMeetParticipation({}, delCtx)).ok, false);
  assert.equal((await reg.listMeetCollegeEvents({}, delLeadCtx)).ok, false);
  assert.equal((await reg.getMeetApplicantPool({ eventKey: tug }, delLeadCtx)).ok, false);
});

test('P2: meet-score 本人兼裁判不覆写首位、已撤换裁判可见但 judgeCount 不变、草稿/归档禁开赛、上限 20', async () => {
  const repo = makeBaseRepo({
    users: [{ _id: 'u_other_school', openId: 'o_other', nickName: '外校', realName: '外校',
      platformStatus: 'active', platformRole: 'member', primarySchoolId: 'other' }],
    schoolMembers: [{ _id: schoolMemberKey('u_other_school', SCHOOL), schoolId: SCHOOL,
      userId: 'u_other_school', collegeId: 'c01', status: 'active', gender: 'male' }],
  });
  const created = await meetService.createSportsMeet({
    name: 'P2边界届', year: 2026, startDate: '2026-10-24', endDate: '2026-10-25',
  }, await ctxOf(repo, 'u_admin'));
  const meetId = created.data.meet.meetId;
  const admin = await ctxOf(repo, 'u_admin', meetId);
  const eventKey = meetEventKey(meetId, 'sprint-100m', 'male');
  await meetService.configureMeetEvent({ templateId: 'sprint-100m', group: 'male', perCollegeLimit: 3 }, admin);

  // 主校不一致不能任命总裁判或学院部长
  const badChief = await meetService.appointMeetChiefJudge({ userId: 'u_other_school' }, admin);
  assert.equal(badChief.ok, false);
  assert.match(badChief.message, /不属于本校/);
  const badLead = await leadService.grantMeetCollegeLead({ collegeId: 'c01', userId: 'u_other_school' }, admin);
  assert.equal(badLead.ok, false);
  assert.match(badLead.message, /不属于本校/);

  // 草稿期有裁判也不能开赛
  await schedule.saveMeetSession({ eventKey, round: 'final', index: 1, startAt: '2026-10-24 09:00', venue: '场' }, admin);
  const sKey = meetSessionKey(meetId, eventKey, 'final', 1);
  await schedule.assignMeetJudge({ sessionKey: sKey, judgeId: 'u_j1' }, admin);
  const draftStart = await schedule.startMeetEvent({ sessionKey: sKey }, admin);
  assert.equal(draftStart.ok, false);
  assert.match(draftStart.message, /请先发布报名/);

  // 发布报名、指派 u_chief 为第 2 位裁判并任命总裁判
  await meetService.publishMeetRegistration(WINDOW, admin);
  const e1 = await enroll(repo, meetId, admin, eventKey, ['u_s1'], 'u_admin', 'c01');
  await schedule.assignMeetJudge({ sessionKey: sKey, judgeId: 'u_chief' }, admin);
  await meetService.appointMeetChiefJudge({ userId: 'u_chief' }, admin);

  // u_chief 既是总裁判又是本场第 2 位裁判：selfJudgeId 为 u_chief
  const chiefView = await score.getMeetSessionScores({ sessionKey: sKey }, await ctxOf(repo, 'u_chief', meetId));
  assert.equal(chiefView.data.session.selfJudgeId, 'u_chief');
  assert.equal(chiefView.data.session.judgeCount, 2);

  // 前端 meet-score.openSession 命中 selfJudgeId 时选中本人且不重复请求
  const scorePage = instantiate(loadPage('meet-score'));
  const scoreCalls = [];
  scorePage.setData({ canPublish: true });
  scorePage.client = () => ({
    getMeetSessionScores: async (p) => {
      scoreCalls.push(p);
      return chiefView.data;
    },
    listMeetEventSessions: async () => ({ items: [] }),
  });
  await scorePage.openSession(sKey);
  assert.equal(scorePage.data.scoringJudgeId, 'u_chief');
  assert.equal(scorePage.data.scoringJudgeIndex, 1);
  assert.equal(scoreCalls.length, 1);

  // 撤换 u_j1 后，admin 可在 judges 下拉看到 u_j1（已撤换），judgeCount 为 1
  await score.saveMeetJudgeScore({ sessionKey: sKey, entryKey: e1, judgeId: 'u_j1', rawText: '11.50' }, admin);
  await score.submitMeetJudgeScore({ sessionKey: sKey, entryKey: e1, judgeId: 'u_j1' }, admin);
  await schedule.removeMeetJudge({ sessionKey: sKey, judgeId: 'u_j1' }, admin);
  const adminView = await score.getMeetSessionScores({ sessionKey: sKey }, admin);
  assert.equal(adminView.data.session.judgeCount, 1);
  const revokedEntry = adminView.data.session.judges.find(j => j.judgeId === 'u_j1');
  assert.ok(revokedEntry && revokedEntry.revoked === true);
  assert.match(revokedEntry.name, /已撤换/);

  // meet-detail：scheduled/running 补报期开 isRegistration，截止后保留 pendingEntries
  const detailPage = instantiate(loadPage('meet-detail'));
  detailPage.client = () => ({
    getSportsMeet: async () => ({
      meet: { status: 'scheduled', registration: { open: true, late: true } },
      events: [],
      permissions: { canManage: true, canLeadCollege: true },
    }),
    getMyMeetParticipation: async () => ({ interests: [], entries: [] }),
    listMeetEntries: async () => ({ items: [{ entryKey: 'e_p', status: 'pending_review' }] }),
    listMeetPublishedResults: async () => ({ items: [] }),
  });
  await detailPage.reload();
  assert.equal(detailPage.data.isRegistration, true);
  assert.equal(detailPage.data.pendingEntries.length, 1);

  const closedDetail = instantiate(loadPage('meet-detail'));
  closedDetail.client = () => ({
    getSportsMeet: async () => ({
      meet: { status: 'registration', registration: { open: false, late: false } },
      events: [],
      permissions: { canManage: true, canLeadCollege: true },
    }),
    listMeetEntries: async () => ({ items: [{ entryKey: 'e_p2', status: 'pending_review' }] }),
    listMeetPublishedResults: async () => ({ items: [] }),
  });
  await closedDetail.reload();
  assert.equal(closedDetail.data.registrationClosed, true);
  assert.equal(closedDetail.data.pendingEntries.length, 1);

  // meet-setup 人数上限夹取为 MEET_ENTRY_MAX_MEMBERS (20)
  const setupPage = instantiate(loadPage('meet-setup'));
  setupPage.persist = async () => true;
  setupPage.setData({ picked: [{ key: 'k', entryForm: 'group', members: 18, editVersion: 0 }] });
  setupPage.onMembersInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '99' } });
  assert.equal(setupPage.data.picked[0].members, MEET_ENTRY_MAX_MEMBERS);
  setupPage.onStep({ currentTarget: { dataset: { index: 0, field: 'members', delta: 5 } } });
  assert.equal(setupPage.data.picked[0].members, MEET_ENTRY_MAX_MEMBERS);
});
