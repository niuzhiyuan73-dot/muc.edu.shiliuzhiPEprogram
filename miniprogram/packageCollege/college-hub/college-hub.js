/**
 * 学院体育聚合页（P3）
 * ============================================================
 * 统一展示与发起院级运动会、院级个人赛/双打赛与院级团队赛。
 * 支持「本院 / 全校院级」双视图切换，并按项目横向切换浏览各协会下的院级比赛。
 * 所有权限与可见性过滤均由服务端权威判定，本页只做展示与路由跳转。
 * ============================================================
 */

const schoolSession = require('../../services/school-session.js');
const identity = require('../../services/school-identity.js');
const space = require('../../services/association-space.js');
const associationScope = require('../../services/association-scope.js');
const { currentThemeClass, currentThemeStyle } = require('../../services/branding.js');
const { listAssociationsForView, sportTypeOf, SPORT_TYPE } = require('../../shared/utils/associations.js');
const { LEGACY_SCHOOL_ID } = require('../../shared/utils/school.js');
const { EVENT_HOST_SCOPE } = require('../../shared/utils/constants.js');

const DEFAULT_LIMIT = 20;

function buildProjects() {
  return listAssociationsForView({ kind: 'association' })
    .filter(assoc => assoc.engineType !== 'ranking_only')
    .map((assoc) => ({
      id: assoc.id,
      name: assoc.shortName || assoc.sportName || assoc.id,
      sportName: assoc.sportName || assoc.shortName || assoc.id,
      glyph: assoc.logoGlyph || '赛',
      isTeam: sportTypeOf(assoc.id) === SPORT_TYPE.TEAM,
    }));
}

Page({
  data: {
    loading: true,
    error: '',
    themeClass: '',
    themeStyle: '',
    scopeMode: 'all',
    myCollegeId: '',
    myCollegeName: '',
    meets: [],
    canCreateMeet: false,
    canHostMeetCollegeId: '',
    projects: [],
    projectId: '',
    isTeamProject: false,
    events: [],
    eventsLoading: false,
    eventsError: '',
    canCreateEvent: false,
    canHostEventCollegeId: '',
  },

  async onLoad(query = {}) {
    this.unloaded = false;
    const projects = buildProjects();
    const initialProject = (query.projectId && projects.some(p => p.id === query.projectId))
      ? query.projectId
      : (projects[0] ? projects[0].id : '');
    const current = projects.find(p => p.id === initialProject) || null;
    this.setData({
      themeClass: currentThemeClass(),
      themeStyle: currentThemeStyle(),
      projects,
      projectId: initialProject,
      isTeamProject: Boolean(current && current.isTeam),
    });
    if (query.scope === 'mine' || query.scope === 'all') {
      this.requestedScope = query.scope;
    }
    return this.refresh().then(() => { this.initialLoaded = true; });
  },

  onShow() {
    this.setData({
      themeClass: currentThemeClass(),
      themeStyle: currentThemeStyle(),
    });
    if (!this.initialLoaded) return undefined;
    return this.refreshLists({ silent: true });
  },

  onUnload() {
    this.unloaded = true;
    this.loadSeq = (this.loadSeq || 0) + 1;
    this.eventSeq = (this.eventSeq || 0) + 1;
  },

  onPullDownRefresh() {
    return this.refresh().finally(() => {
      if (typeof wx !== 'undefined' && typeof wx.stopPullDownRefresh === 'function') {
        wx.stopPullDownRefresh();
      }
    });
  },

  currentSchoolId() {
    return schoolSession.getSchoolId() || LEGACY_SCHOOL_ID;
  },

  activeFilterCollegeId(scopeMode, myCollegeId) {
    return scopeMode === 'mine' && myCollegeId ? myCollegeId : '';
  },

  async refresh() {
    const seq = this.loadSeq = (this.loadSeq || 0) + 1;
    const schoolId = this.currentSchoolId();
    const projectId = this.data.projectId;
    this.setData({ loading: true, error: '' });

    let myCollegeId = '';
    let myCollegeName = '';
    try {
      const session = await identity.forSchoolIdentity({ schoolId, association: projectId || 'pkb' })
        .getSchoolIdentitySession();
      if (this.unloaded || seq !== this.loadSeq) return undefined;
      myCollegeId = (session && session.account && session.account.collegeId)
        || (session && session.collegeId)
        || (session && session.member && session.member.collegeId)
        || '';
      myCollegeName = (session && session.collegeName)
        || (session && session.account && session.account.collegeName)
        || (session && session.member && session.member.collegeName)
        || '';
    } catch (_err) {
      // 未登录或身份读取异常时仍允许尝试读取公开院级活动
    }

    const scopeMode = this.requestedScope
      ? (this.requestedScope === 'mine' && myCollegeId ? 'mine' : 'all')
      : (myCollegeId ? 'mine' : 'all');
    this.requestedScope = '';
    const filterCollegeId = this.activeFilterCollegeId(scopeMode, myCollegeId);

    this.setData({ scopeMode, myCollegeId, myCollegeName });

    try {
      const [meetRes] = await Promise.all([
        identity.forMeet({ schoolId }).listSportsMeets({
          level: 'college',
          ...(filterCollegeId ? { hostCollegeId: filterCollegeId } : {}),
          limit: DEFAULT_LIMIT,
        }),
        this.loadProjectEvents(projectId, filterCollegeId, { silent: true }),
      ]);
      if (this.unloaded || seq !== this.loadSeq) return undefined;
      const meets = (meetRes && meetRes.ok && Array.isArray(meetRes.items)) ? meetRes.items : [];
      const perms = (meetRes && meetRes.permissions) || {};
      this.setData({
        loading: false,
        error: meetRes && meetRes.ok === false ? (meetRes.message || '院级运动会加载失败') : '',
        meets,
        canCreateMeet: Boolean(perms.canCreate),
        canHostMeetCollegeId: perms.canHostCollegeId || '',
      });
    } catch (err) {
      if (this.unloaded || seq !== this.loadSeq) return undefined;
      console.error('[college-hub] 加载失败', err);
      this.setData({
        loading: false,
        error: (err && err.message) || '学院体育数据加载失败，请重试',
        meets: [],
        canCreateMeet: false,
        canHostMeetCollegeId: '',
      });
    }
    return undefined;
  },

  async refreshLists({ silent = false } = {}) {
    const seq = this.loadSeq = (this.loadSeq || 0) + 1;
    const schoolId = this.currentSchoolId();
    const filterCollegeId = this.activeFilterCollegeId(this.data.scopeMode, this.data.myCollegeId);
    if (!silent) this.setData({ error: '' });
    try {
      const [meetRes] = await Promise.all([
        identity.forMeet({ schoolId }).listSportsMeets({
          level: 'college',
          ...(filterCollegeId ? { hostCollegeId: filterCollegeId } : {}),
          limit: DEFAULT_LIMIT,
        }),
        this.loadProjectEvents(this.data.projectId, filterCollegeId, { silent }),
      ]);
      if (this.unloaded || seq !== this.loadSeq) return undefined;
      if (meetRes && meetRes.ok === false) {
        this.setData({ error: meetRes.message || '院级运动会加载失败', meets: [], canCreateMeet: false, canHostMeetCollegeId: '' });
        return undefined;
      }
      const perms = (meetRes && meetRes.permissions) || {};
      this.setData({
        error: '',
        meets: (meetRes && Array.isArray(meetRes.items)) ? meetRes.items : [],
        canCreateMeet: Boolean(perms.canCreate),
        canHostMeetCollegeId: perms.canHostCollegeId || '',
      });
    } catch (err) {
      if (this.unloaded || seq !== this.loadSeq) return undefined;
      this.setData({
        error: (err && err.message) || '学院体育数据加载失败，请重试',
        meets: [],
        canCreateMeet: false,
        canHostMeetCollegeId: '',
      });
    }
    return undefined;
  },

  async loadProjectEvents(projectId, filterCollegeId, { silent = false } = {}) {
    if (!projectId) {
      this.setData({ events: [], eventsLoading: false, eventsError: '', canCreateEvent: false, canHostEventCollegeId: '' });
      return undefined;
    }
    const seq = this.eventSeq = (this.eventSeq || 0) + 1;
    const schoolId = this.currentSchoolId();
    const project = this.data.projects.find(p => p.id === projectId);
    const isTeam = Boolean(project && project.isTeam);
    if (!silent) this.setData({ eventsLoading: true, eventsError: '' });
    try {
      const api = space.forScope({ schoolId, association: projectId });
      const query = {
        hostScope: EVENT_HOST_SCOPE.COLLEGE,
        ...(filterCollegeId ? { hostCollegeId: filterCollegeId } : {}),
        limit: DEFAULT_LIMIT,
      };
      const res = isTeam ? await api.listTeamEvents(query) : await api.listSchoolEvents(query);
      if (this.unloaded || seq !== this.eventSeq) return undefined;
      if (!res || res.ok === false) {
        this.setData({
          events: [],
          eventsLoading: false,
          eventsError: (res && res.message) || '院级比赛加载失败，请重试',
          canCreateEvent: false,
          canHostEventCollegeId: '',
        });
        return undefined;
      }
      const rows = Array.isArray(res.events) ? res.events : [];
      const events = rows.map((row) => ({
        id: row.eventId || row.id || '',
        title: row.title || row.name || '',
        statusLabel: row.statusLabel || '',
        location: row.location || '',
        hostCollegeName: row.hostCollegeName || '',
        isTeam,
        rated: isTeam ? undefined : row.rated !== false,
        entryText: isTeam ? `${Number(row.entryCount || 0)} 队报名` : (row.quotaText || ''),
      }));
      this.setData({
        events,
        isTeamProject: isTeam,
        eventsLoading: false,
        eventsError: '',
        // 没有可落地的主办学院时服务端必拒，入口直接隐藏
        canCreateEvent: Boolean((isTeam ? (res.canCreateCollege || res.canManage) : (res.canPublishCollege || res.canPublish))
          && (res.canHostCollegeId || this.data.myCollegeId)),
        canHostEventCollegeId: res.canHostCollegeId || '',
      });
    } catch (err) {
      if (this.unloaded || seq !== this.eventSeq) return undefined;
      console.error('[college-hub] 加载院级比赛失败', err);
      this.setData({
        events: [],
        eventsLoading: false,
        eventsError: (err && err.message) || '院级比赛加载失败，请重试',
        canCreateEvent: false,
        canHostEventCollegeId: '',
      });
    }
    return undefined;
  },

  onRetryEvents() {
    const filterCollegeId = this.activeFilterCollegeId(this.data.scopeMode, this.data.myCollegeId);
    return this.loadProjectEvents(this.data.projectId, filterCollegeId);
  },

  onSwitchScope(event) {
    const mode = event.currentTarget.dataset.scope;
    if (!['mine', 'all'].includes(mode) || mode === this.data.scopeMode) return undefined;
    if (mode === 'mine' && !this.data.myCollegeId) return undefined;
    this.setData({ scopeMode: mode });
    return this.refreshLists();
  },

  onPickProject(event) {
    const projectId = event.currentTarget.dataset.id;
    if (!projectId || projectId === this.data.projectId) return undefined;
    const project = this.data.projects.find(p => p.id === projectId);
    if (!project) return undefined;
    this.setData({ projectId, isTeamProject: project.isTeam, eventsError: '' });
    const filterCollegeId = this.activeFilterCollegeId(this.data.scopeMode, this.data.myCollegeId);
    return this.loadProjectEvents(projectId, filterCollegeId);
  },

  onOpenMeet(event) {
    const meetId = event.currentTarget.dataset.meetId;
    if (!meetId) return undefined;
    return wx.navigateTo({ url: `/packageMeet/meet-detail/meet-detail?meetId=${encodeURIComponent(meetId)}` });
  },

  onCreateMeet() {
    const collegeId = this.data.canHostMeetCollegeId || this.data.myCollegeId || '';
    const query = collegeId ? `?level=college&hostCollegeId=${encodeURIComponent(collegeId)}` : '?level=college';
    return wx.navigateTo({ url: `/packageMeet/meet-setup/meet-setup${query}` });
  },

  onOpenEvent(event) {
    const id = event.currentTarget.dataset.eventId;
    const isTeam = Boolean(event.currentTarget.dataset.team);
    if (!id) return undefined;
    if (this.data.projectId) associationScope.setAssociation(this.data.projectId);
    const url = isTeam
      ? `/packageTeam/team-event-detail/team-event-detail?eventId=${encodeURIComponent(id)}`
      : `/packageEvent/event-detail/event-detail?eventId=${encodeURIComponent(id)}`;
    return wx.navigateTo({ url });
  },

  onCreateEvent() {
    const projectId = this.data.projectId;
    if (!projectId) return undefined;
    associationScope.setAssociation(projectId);
    const collegeId = encodeURIComponent(this.data.canHostEventCollegeId || this.data.myCollegeId || '');
    const url = this.data.isTeamProject
      ? `/packageTeam/team-event-list/team-event-list?hostScope=college&hostCollegeId=${collegeId}&create=1`
      : `/packageEvent/event-edit/event-edit?hostScope=college&hostCollegeId=${collegeId}`;
    return wx.navigateTo({ url });
  },
});
