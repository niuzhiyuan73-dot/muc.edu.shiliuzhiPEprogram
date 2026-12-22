/**
 * 学校维度首页 BFF 聚合服务（协议 2，G4）
 * ============================================================
 * 将首页首屏原本 14~16 次云调用收敛为 1 次 `getSchoolHomeSummary`：
 *   1. 学校级公告（仅已发布、只读 1 次）；
 *   2. 各启用协会近期赛事（仅报名中/进行中、开赛时间升序）与赛事/比赛总数；
 *   3. 学校级概况（当前赛季编号 + 在册活跃会员数，只读 1 次）。
 *
 * 全程不调用任何 `.list()` 整表读：协会启用状态按主键并发点读，赛事/公告/
 * 团队赛事走受控 `listPage` / `homeSummary`，会员数走 `countDirectory`。
 */

const { allAssociations } = require('../../shared/utils/associations.js');
const { loadSchoolAssociations, summaryOf } = require('./school-association-service.js');
const { schoolEventSignupKey, scopeKey } = require('../../shared/utils/school.js');
const {
  ANNOUNCEMENT_STATUS, EVENT_STATUS, EVENT_STATUS_LABEL,
  COLLEGE_EVENT_STATUS, COLLEGE_EVENT_STATUS_LABEL, EVENT_FORMAT,
  EVENT_HOST_SCOPE, EVENT_VISIBILITY,
  TEAM_EVENT_STATUS, TEAM_EVENT_STATUS_LABEL, SIGNUP_STATUS,
} = require('../../shared/utils/constants.js');
const { isPlatformAdminCtx, isLocalActiveMember } = require('./school-permission.js');

const ok = data => ({ ok: true, data });

const DEFAULT_ANNOUNCEMENT_LIMIT = 2;
const DEFAULT_EVENT_LIMIT = 3;
const DEFAULT_EVENT_FETCH = 5;
const ANNOUNCEMENT_PAGE_LIMIT = 50;
const HOME_ASSOC_CONCURRENCY = 6;

async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const width = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const out = new Array(list.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(list[index], index);
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return out;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function timeValue(value) {
  if (!value) return 0;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function displaySignupCount(doc) {
  const results = Array.isArray(doc.results) ? doc.results.length : 0;
  return Math.max(Number(doc.signupCount || 0), results);
}

function quotaTextOf(doc) {
  const count = displaySignupCount(doc);
  const quota = Number(doc.quota) || 0;
  return quota > 0 ? `${count}/${quota} 人` : `${count} 人`;
}

function isIndividualEventDoc(doc) {
  return Boolean(doc && doc.title && typeof doc.status === 'number' && doc.startTime);
}

function isCollegeEventDoc(doc) {
  return Boolean(doc && doc.title && typeof doc.status === 'number');
}

function canViewHomeHostedEvent(ctx, doc) {
  if (!doc || doc.hostScope !== EVENT_HOST_SCOPE.COLLEGE || doc.visibility !== EVENT_VISIBILITY.COLLEGE_ONLY) {
    return true;
  }
  if (isPlatformAdminCtx(ctx)) return true;
  if (!isLocalActiveMember(ctx)) return false;
  const isSchoolAdmin = Boolean(
    ctx.schoolRole && ctx.schoolRole.kind !== 'transfer'
    && ctx.schoolRole.status === 'active' && ctx.schoolRole.role === 'admin',
  );
  // getSchoolHomeSummary 走 buildMeetContext（不含 collegeLead/membership），
  // 本院部长/协管均满足 schoolMember.collegeId === doc.hostCollegeId。
  if (isSchoolAdmin) return true;
  return Boolean(ctx.schoolMember && ctx.schoolMember.collegeId === doc.hostCollegeId);
}

function hostMetaOf(doc) {
  const isCollege = Boolean(doc && doc.hostScope === EVENT_HOST_SCOPE.COLLEGE);
  return {
    hostScope: isCollege ? EVENT_HOST_SCOPE.COLLEGE : EVENT_HOST_SCOPE.SCHOOL,
    hostCollegeId: isCollege ? (doc.hostCollegeId || '') : '',
    hostCollegeName: isCollege ? (doc.hostCollegeName || '') : '',
  };
}

function emptyResponse() {
  return {
    ok: true,
    announcements: { announcements: [], total: 0, hasMore: false },
    upcomingEvents: [],
    summary: null,
    associations: [],
    message: '',
  };
}

/**
 * 首页 BFF 聚合入口。
 *
 * @param {Object} [payload] { announcementLimit?, eventLimit?, eventFetchLimit? }
 * @param {Object} ctx 学校级上下文（由 buildMeetContext 构建，含 school / actor / schoolMember）
 * @returns {Promise<Object>}
 */
async function getSchoolHomeSummary(payload = {}, ctx) {
  if (!ctx || !ctx.repo || !ctx.schoolId) return ok(emptyResponse());

  // 客户端历史上传的是 announcementLimit（展示条数），服务端只认
  // announcementFetchLimit 会把首屏放大到 50 条完整正文再前端截断。
  // 两个名字都兼容，默认只取首屏需要的 2 条；显式 fetchLimit 仍可放大。
  // ?? 的语义：只有 announcementFetchLimit 为 null/缺省时才回退到
  // announcementLimit；显式传 0/负数仍交给 clampInt 夹到下限 1。
  const announcementPageLimit = clampInt(
    payload.announcementFetchLimit ?? payload.announcementLimit,
    DEFAULT_ANNOUNCEMENT_LIMIT, 1, ANNOUNCEMENT_PAGE_LIMIT,
  );
  const eventLimit = clampInt(payload.eventLimit, DEFAULT_EVENT_LIMIT, 1, 100);
  const eventFetchLimit = clampInt(payload.eventFetchLimit, Math.max(DEFAULT_EVENT_FETCH, Math.min(eventLimit, 20)), 1, 20);
  const isGuest = !ctx.actorId;

  // 闸门只拦「已明确属于另一所学校」的在册账号（跨校只读浏览）：返回真实空聚合
  // 并标明无权查看，不编数字。其余都放行——
  //   · 游客（无账号）与首页 BFF 的公开分支同口径；
  //   · 已注册但尚未入校 / 申请待审的账号（primarySchoolId 为空）不是「跨校」，
  //     否则他们连公告和近期赛事都看不到，会把「还没办完身份」误当成「学校没内容」；
  //   · 本校在册会员与平台管理员照常（平台管理员可跨校读）。
  // 赛事与概况本身只要求有效账号（canReadSchool 同一口径），不会因这条闸门跨校泄露。
  const isPlatformAdmin = Boolean(ctx.actor && ctx.actor.platformRole === 'admin');
  const belongsToOtherSchool = Boolean(ctx.actor && ctx.actor.primarySchoolId
    && ctx.actor.primarySchoolId !== ctx.schoolId) && !isPlatformAdmin;
  if (belongsToOtherSchool) return ok({ ...emptyResponse(), announcementRefused: true });

  // 读取本校已启用的协会/杯赛项目（兼容 listBySchool 与最小测试桩 getById）
  const { configs: assocConfigs } = await loadSchoolAssociations(ctx.repo, ctx.schoolId);
  const enabledAssociations = assocConfigs.filter(assoc => assoc.status === 'active');

  // 公告已移入 SCHOOL_ONLY 档，**读路径只按 schoolId 过滤**（association 只用于让
  // forScope 通过范围校验，并不参与公告的增减）。首页与公告页保持同一口径：优先
  // 首个**启用**协会；零启用时回退注册表首个协会，保证「协会全停用」的学校仍能
  // 读到学校公告，而不是得到假空态。
  const fallbackAssociations = allAssociations();
  const announcementAssociation = (enabledAssociations[0] || assocConfigs[0] || fallbackAssociations[0]).id;
  const announcementScoped = ctx.repo.forScope({ schoolId: ctx.schoolId, association: announcementAssociation });
  let announcements = [];
  let annTotal = 0;
  let annHasMore = false;
  let announcementError = false;
  try {
    const annPage = await announcementScoped.announcements.listPage({
      limit: announcementPageLimit,
      status: ANNOUNCEMENT_STATUS.PUBLISHED,
    });
    announcements = (annPage.rows || []).map(doc => ({
      announcementId: doc._id,
      title: doc.title || '（无标题）',
      content: doc.content || '',
      pinned: Boolean(doc.pinned),
      publishTime: doc.publishTime || null,
    }));
    annTotal = Number(annPage.total || 0);
    annHasMore = Boolean(annPage.hasMore);
  } catch (err) {
    announcementError = true;
    console.warn(`[home-bff] 读取 ${ctx.schoolId} 公告失败`, err && err.message);
  }

  // 游客只看公告（§11.8）。公告读取失败也返回 announcementError 标志，
  // 与登录态同一错误语义：前端已经消费该标志决定是否展示重试与是否写缓存。
  if (isGuest) {
    return ok({
      ok: true,
      announcements: { announcements, total: annTotal, hasMore: annHasMore },
      upcomingEvents: [],
      announcementError,
      summary: null,
      associations: enabledAssociations.map(summaryOf),
      message: '',
    });
  }

  if (enabledAssociations.length === 0) {
    return ok({
      ok: true,
      announcements: { announcements, total: annTotal, hasMore: annHasMore },
      upcomingEvents: [],
      announcementError,
      summary: null,
      associations: [],
      message: '',
    });
  }

  const primaryAssoc = enabledAssociations[0].id;
  const primaryScoped = ctx.repo.forScope({ schoolId: ctx.schoolId, association: primaryAssoc });

  // 2. 各启用协会限流并发取近期赛事 + 赛事/比赛总数（全走 listPage / homeSummary，0 次 .list()）
  const perAssoc = await mapWithConcurrency(enabledAssociations, HOME_ASSOC_CONCURRENCY, async (assoc) => {
    const scope = { schoolId: ctx.schoolId, association: assoc.id };
    const scoped = ctx.repo.forScope(scope);
    try {
      if (assoc.sportType === 'team') {
        let page = await scoped.teamEvents.homeSummary({ limit: eventFetchLimit });
        let rawEvents = page.events || [];
        let visibleEvents = rawEvents.filter(event => canViewHomeHostedEvent(ctx, event));
        let hiddenCount = rawEvents.length - visibleEvents.length;
        if (hiddenCount > 0 && visibleEvents.length < eventFetchLimit && rawEvents.length >= eventFetchLimit && eventFetchLimit < 20) {
          page = await scoped.teamEvents.homeSummary({ limit: 20 });
          rawEvents = page.events || [];
          visibleEvents = rawEvents.filter(event => canViewHomeHostedEvent(ctx, event));
          hiddenCount = rawEvents.length - visibleEvents.length;
        }
        const events = visibleEvents
          .map(event => ({
            eventId: event._id,
            eventKind: 'team',
            association: assoc.id,
            title: event.name || '',
            status: event.status,
            statusLabel: TEAM_EVENT_STATUS_LABEL[event.status] || '',
            startTime: event.startTime || '',
            location: event.location || '',
            isSignup: event.status === TEAM_EVENT_STATUS.REGISTRATION,
            isOngoing: [
              TEAM_EVENT_STATUS.LOCKED,
              TEAM_EVENT_STATUS.SCHEDULED,
              TEAM_EVENT_STATUS.RUNNING,
            ].includes(event.status),
            quotaText: '',
            mySignup: null,
            ...hostMetaOf(event),
          }));
        return {
          ok: true,
          events,
          eventTotal: Math.max(0, Number(page.totalAll || 0) - hiddenCount),
          matchTotal: Number(page.matchTotal || 0),
        };
      }
      if (assoc.kind === 'cup_only' || assoc.engineType === 'ranking_only') {
        const collegePage = scoped.collegeEvents && typeof scoped.collegeEvents.listPage === 'function'
          ? await scoped.collegeEvents.listPage({
            statuses: [COLLEGE_EVENT_STATUS.SIGNUP, COLLEGE_EVENT_STATUS.READY, COLLEGE_EVENT_STATUS.ONGOING],
            order: [
              { field: 'pinned', direction: 'desc' },
              { field: 'status', direction: 'asc' },
              { field: 'startTime', direction: 'asc' },
              { field: '_id', direction: 'asc' },
            ],
            limit: eventFetchLimit,
            offset: 0,
            skipTotal: true,
          })
          : { rows: [], total: 0, totalAll: 0 };
        const collegeDocs = (collegePage.rows || []).filter(isCollegeEventDoc);
        const events = collegeDocs.map(doc => ({
          eventId: doc._id,
          eventKind: 'college',
          association: assoc.id,
          title: doc.title || '',
          statusLabel: COLLEGE_EVENT_STATUS_LABEL[doc.status] || '',
          isSignup: doc.status === COLLEGE_EVENT_STATUS.SIGNUP,
          isOngoing: doc.status === COLLEGE_EVENT_STATUS.READY || doc.status === COLLEGE_EVENT_STATUS.ONGOING,
          startTime: doc.startTime || null,
          location: doc.location || '',
          quotaText: '',
          mySignup: null,
        }));
        return {
          ok: true,
          events,
          eventTotal: Number(collegePage.totalAll ?? collegePage.total ?? 0),
          matchTotal: 0,
        };
      }
      const [eventPage, matchPage, collegePage] = await Promise.all([
        scoped.events.listPage({
          statuses: [EVENT_STATUS.SIGNUP, EVENT_STATUS.ONGOING],
          order: [
            { field: 'pinned', direction: 'desc' },
            { field: 'status', direction: 'asc' },
            { field: 'startTime', direction: 'asc' },
            { field: '_id', direction: 'asc' },
          ],
          limit: eventFetchLimit,
          offset: 0,
          skipTotal: true,
        }),
        scoped.matches.listPage({ filter: {}, limit: 0 }),
        assoc.enableCup !== false && scoped.collegeEvents && typeof scoped.collegeEvents.listPage === 'function'
          ? scoped.collegeEvents.listPage({
            statuses: [COLLEGE_EVENT_STATUS.SIGNUP, COLLEGE_EVENT_STATUS.READY, COLLEGE_EVENT_STATUS.ONGOING],
            order: [
              { field: 'pinned', direction: 'desc' },
              { field: 'status', direction: 'asc' },
              { field: 'startTime', direction: 'asc' },
              { field: '_id', direction: 'asc' },
            ],
            format: EVENT_FORMAT.RANKING_ONLY,
            limit: eventFetchLimit,
            offset: 0,
            skipTotal: true,
            skipTotalAll: true,
          })
          : Promise.resolve({ rows: [] }),
      ]);
      // 学院赛日程这里只取 rows 做「排名型学院赛」筛选，total / totalAll 都无人消费。
      let rawEventRows = eventPage.rows || [];
      let docs = rawEventRows.filter(isIndividualEventDoc).filter(doc => canViewHomeHostedEvent(ctx, doc));
      let hiddenCount = rawEventRows.filter(isIndividualEventDoc).length - docs.length;
      if (hiddenCount > 0 && docs.length < eventFetchLimit && rawEventRows.length >= eventFetchLimit && eventFetchLimit < 20) {
        const wider = await scoped.events.listPage({
          statuses: [EVENT_STATUS.SIGNUP, EVENT_STATUS.ONGOING],
          order: [
            { field: 'pinned', direction: 'desc' },
            { field: 'status', direction: 'asc' },
            { field: 'startTime', direction: 'asc' },
            { field: '_id', direction: 'asc' },
          ],
          limit: 20,
          offset: 0,
          skipTotal: true,
        });
        rawEventRows = wider.rows || [];
        docs = rawEventRows.filter(isIndividualEventDoc).filter(doc => canViewHomeHostedEvent(ctx, doc));
        hiddenCount = rawEventRows.filter(isIndividualEventDoc).length - docs.length;
      }
      const events = docs.map(doc => ({
        eventId: doc._id,
        eventKind: 'individual',
        association: assoc.id,
        title: doc.title || '',
        statusLabel: EVENT_STATUS_LABEL[doc.status] || '',
        isSignup: doc.status === EVENT_STATUS.SIGNUP,
        isOngoing: doc.status === EVENT_STATUS.ONGOING,
        startTime: doc.startTime || null,
        location: doc.location || '',
        quotaText: quotaTextOf(doc),
        mySignup: null,
        ...hostMetaOf(doc),
      }));
      const rankingOnlyDocs = ((collegePage && collegePage.rows) || [])
        .filter(doc => isCollegeEventDoc(doc) && doc.format === EVENT_FORMAT.RANKING_ONLY);
      rankingOnlyDocs.forEach((doc) => {
        events.push({
          eventId: doc._id,
          eventKind: 'college',
          association: assoc.id,
          title: doc.title || '',
          statusLabel: COLLEGE_EVENT_STATUS_LABEL[doc.status] || '',
          isSignup: doc.status === COLLEGE_EVENT_STATUS.SIGNUP,
          isOngoing: doc.status === COLLEGE_EVENT_STATUS.READY || doc.status === COLLEGE_EVENT_STATUS.ONGOING,
          startTime: doc.startTime || null,
          location: doc.location || '',
          quotaText: '',
          mySignup: null,
        });
      });
      return {
        ok: true,
        events,
        eventTotal: Math.max(0, Number(eventPage.totalAll || 0) - hiddenCount),
        matchTotal: Number(matchPage.total || 0),
      };
    } catch (err) {
      console.warn(`[home-bff] 读取 ${ctx.schoolId}/${assoc.id} 失败`, err && err.message);
      return { ok: false, events: [], eventTotal: 0, matchTotal: 0 };
    }
  });

  const readable = perAssoc.filter(item => item.ok);
  // 公告与各协会都失败时也不抛裸异常：前端已消费 announcementError 决定重试与缓存，
  // 抛错会让这条字段丢失，反而拿不到「为什么是空态」的原因。
  const mergedUpcoming = readable
    .flatMap(item => item.events)
    .filter(event => event.isSignup === true || event.isOngoing === true)
    .sort((a, b) => (timeValue(a.startTime) || Infinity) - (timeValue(b.startTime) || Infinity))
    .slice(0, eventLimit);

  // 仅为最终展示的 ≤ eventLimit 条个人赛批读当前用户的报名状态（按协会各一次 listByIds）。
  const individualTargets = mergedUpcoming.filter(item => item.eventKind === 'individual');
  const signupByEvent = new Map();
  if (ctx.actorId && individualTargets.length > 0) {
    const byAssoc = new Map();
    for (const item of individualTargets) {
      if (!byAssoc.has(item.association)) byAssoc.set(item.association, []);
      byAssoc.get(item.association).push(item);
    }
    const pairs = await Promise.all([...byAssoc.entries()].map(async ([association, items]) => {
      const scope = { schoolId: ctx.schoolId, association };
      const repo = ctx.repo.forScope(scope);
      const keys = items.map(item => schoolEventSignupKey(item.eventId, ctx.actorId, scope));
      const rows = await repo.eventSignups.listByIds(keys);
      const byId = new Map((rows || []).map(row => [row && row._id, row]));
      return items.map((item, index) => [item.eventId, byId.get(keys[index]) || null]);
    }));
    for (const [eventId, row] of pairs.flat()) signupByEvent.set(eventId, row);
  }

  const upcomingEvents = mergedUpcoming.map(item => {
    const out = { ...item };
    if (out.eventKind === 'individual') {
      const signup = signupByEvent.get(out.eventId);
      const signed = Boolean(signup && signup.status !== SIGNUP_STATUS.CANCELED);
      out.mySignup = signup ? { signed } : null;
    }
    return out;
  });

  // 3. 学校级概况（赛季 + 活跃会员总数，只读 1 次）
  let summary = null;
  if (readable.length > 0) {
    let seasonNumber = 1;
    let memberCount = 0;
    try {
      const [seasonDoc, count] = await Promise.all([
        ctx.repo.seasons.getById(scopeKey({ schoolId: ctx.schoolId, association: primaryAssoc })),
        primaryScoped.schoolMembers.countDirectory({}),
      ]);
      const validSeason = seasonDoc && seasonDoc.schoolId === ctx.schoolId ? seasonDoc : null;
      seasonNumber = Number((validSeason && validSeason.seasonNumber) || 1);
      memberCount = Number(count || 0);
    } catch (err) {
      console.warn(`[home-bff] 读取 ${ctx.schoolId} 概况失败`, err && err.message);
    }
    summary = {
      memberCount,
      matchCount: readable.reduce((sum, item) => sum + item.matchTotal, 0),
      eventCount: readable.reduce((sum, item) => sum + item.eventTotal, 0),
      seasonNumber,
    };
  }

  return ok({
    ok: true,
    announcements: { announcements, total: annTotal, hasMore: annHasMore },
    upcomingEvents,
    announcementError,
    summary,
    associations: enabledAssociations.map(summaryOf),
    message: '',
  });
}

module.exports = { getSchoolHomeSummary };
