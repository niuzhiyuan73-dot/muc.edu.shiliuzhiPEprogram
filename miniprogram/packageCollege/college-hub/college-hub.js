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
const { DIRECTOR_TRANSFER_WARNING } = require('../../shared/utils/meet-scope.js');

const DEFAULT_LIMIT = 20;

function scopeTextOfLead(scopes) {
  const list = Array.isArray(scopes) && scopes.length > 0 ? scopes : ['meet'];
  const labels = [];
  if (list.includes('meet')) labels.push('运动会');
  if (list.includes('cup')) labels.push('石榴籽杯');
  if (list.includes('college_host')) labels.push('院级办赛');
  return labels.length > 0 ? labels.join(' + ') : '仅运动会';
}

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
    // 学院体育部长常驻管理与双向交接入口
    myCollegeLead: null,
    canManageCollegeLeads: false,
    leadPanelOpen: false,
    leadBusy: false,
    leadNotice: '',
    leadError: '',
    collegeLeads: [],
    currentEditLead: null,
    leadScopeMeet: true,
    leadScopeCup: true,
    leadScopeCollegeHost: false,
    leadPickerMode: '',
    leadKeyword: '',
    leadCandidates: [],
    outgoingTransfer: null,
    incomingTransfer: null,
    transferWarning: DIRECTOR_TRANSFER_WARNING,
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
    this.leadSearchSeq = (this.leadSearchSeq || 0) + 1;
    clearTimeout(this.leadSearchTimer);
    this.leadSearchTimer = null;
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
      const mClient = identity.forMeet({ schoolId });
      const [meetRes, myLeadRes] = await Promise.all([
        mClient.listSportsMeets({
          level: 'college',
          ...(filterCollegeId ? { hostCollegeId: filterCollegeId } : {}),
          limit: DEFAULT_LIMIT,
        }),
        typeof mClient.getMyMeetCollegeLead === 'function'
          ? mClient.getMyMeetCollegeLead({}).catch(() => null)
          : Promise.resolve(null),
        this.loadProjectEvents(projectId, filterCollegeId, { silent: true }),
      ]);
      if (this.unloaded || seq !== this.loadSeq) return undefined;
      const meets = (meetRes && meetRes.ok && Array.isArray(meetRes.items)) ? meetRes.items : [];
      const perms = (meetRes && meetRes.permissions) || {};
      const myCollegeLead = (myLeadRes && myLeadRes.lead) || null;
      const canManageCollegeLeads = Boolean(myCollegeLead
        && myCollegeLead.status === 'active'
        && myCollegeLead.leadRole !== 'assistant');
      this.setData({
        loading: false,
        error: meetRes && meetRes.ok === false ? (meetRes.message || '院级运动会加载失败') : '',
        meets,
        canCreateMeet: Boolean(perms.canCreate),
        canHostMeetCollegeId: perms.canHostCollegeId || '',
        myCollegeLead,
        canManageCollegeLeads,
        outgoingTransfer: (myLeadRes && myLeadRes.outgoingTransfer) || null,
        incomingTransfer: (myLeadRes && myLeadRes.incomingTransfer) || null,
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
        visibility: row.visibility || 'school',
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

  /* ---------- 学院体育部长：本院协管管理与双向交接 ---------- */

  confirmLeadModal(title, content) {
    if (typeof wx === 'undefined' || typeof wx.showModal !== 'function') return Promise.resolve(true);
    return new Promise((resolve) => {
      wx.showModal({
        title, content, confirmText: '确认', cancelText: '取消',
        success: (res) => resolve(Boolean(res && res.confirm)),
        fail: () => resolve(false),
      });
    });
  },

  async onToggleLeadPanel() {
    if (!this.data.canManageCollegeLeads) return undefined;
    const nextOpen = !this.data.leadPanelOpen;
    this.setData({ leadPanelOpen: nextOpen, leadError: '', leadNotice: '', leadPickerMode: '' });
    if (nextOpen) return this.loadCollegeLeads();
    return undefined;
  },

  async loadCollegeLeads() {
    const lead = this.data.myCollegeLead;
    if (!lead || !lead.collegeId) return undefined;
    try {
      const res = await identity.forMeet({ schoolId: this.currentSchoolId() })
        .listMeetCollegeLeads({ collegeId: lead.collegeId });
      if (this.unloaded) return undefined;
      const rows = ((res && res.items) || []).map(row => ({
        ...row,
        leadRole: row.leadRole || 'director',
        leadRoleLabel: row.leadRoleLabel || (row.leadRole === 'assistant' ? '学院协管' : '学院体育部长'),
        scopesText: scopeTextOfLead(row.scopes),
      }));
      this.setData({ collegeLeads: rows, leadError: '' });
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({ leadError: (err && err.message) || '读取本院协管失败' });
    }
    return undefined;
  },

  onOpenLeadPicker(event) {
    const mode = event.currentTarget.dataset.mode || '';
    if (this.data.leadPickerMode === mode) {
      this.setData({ leadPickerMode: '' });
      return undefined;
    }
    this.setData({ leadPickerMode: mode, leadKeyword: '', leadError: '' });
    return this.searchCollegeLeadCandidates('');
  },

  onLeadKeywordInput(event) {
    const leadKeyword = event.detail.value;
    this.setData({ leadKeyword });
    clearTimeout(this.leadSearchTimer);
    this.leadSearchTimer = setTimeout(() => {
      this.leadSearchTimer = null;
      this.searchCollegeLeadCandidates(leadKeyword);
    }, 250);
  },

  async searchCollegeLeadCandidates(keyword) {
    const lead = this.data.myCollegeLead;
    if (!lead || !lead.collegeId) return undefined;
    const seq = this.leadSearchSeq = (this.leadSearchSeq || 0) + 1;
    try {
      const res = await space.forScope({
        schoolId: this.currentSchoolId(),
        association: this.data.projectId || 'pkb',
      }).listSchoolMembers({
        page: true, limit: 30, collegeId: lead.collegeId, keyword: String(keyword || '').trim(),
      });
      if (this.unloaded || seq !== this.leadSearchSeq) return undefined;
      const rows = ((res && res.members) || [])
        .filter(m => m.collegeId === lead.collegeId)
        .map(m => ({ userId: m.userId, name: m.realName || m.nickName || m.userId }));
      this.setData({ leadCandidates: rows });
    } catch (err) {
      if (this.unloaded || seq !== this.leadSearchSeq) return undefined;
      this.setData({ leadCandidates: [], leadError: (err && err.message) || '成员加载失败' });
    }
    return undefined;
  },

  onToggleScopeMeet() { this.setData({ leadScopeMeet: !this.data.leadScopeMeet }); },
  onToggleScopeCup() { this.setData({ leadScopeCup: !this.data.leadScopeCup }); },
  onToggleScopeCollegeHost() { this.setData({ leadScopeCollegeHost: !this.data.leadScopeCollegeHost }); },

  onSelectAssistantForEdit(event) {
    const userId = event.currentTarget.dataset.userId;
    const target = (this.data.collegeLeads || []).find(r => r.userId === userId);
    if (!target || target.leadRole !== 'assistant') return;
    const scopes = Array.isArray(target.scopes) && target.scopes.length ? target.scopes : ['meet'];
    this.setData({
      currentEditLead: target,
      leadScopeMeet: scopes.includes('meet'),
      leadScopeCup: scopes.includes('cup'),
      leadScopeCollegeHost: scopes.includes('college_host'),
    });
  },

  selectedScopes() {
    const scopes = [];
    if (this.data.leadScopeMeet) scopes.push('meet');
    if (this.data.leadScopeCup) scopes.push('cup');
    if (this.data.leadScopeCollegeHost) scopes.push('college_host');
    return scopes;
  },

  async onPickLeadCandidate(event) {
    const userId = event.currentTarget.dataset.userId;
    const name = event.currentTarget.dataset.name || userId;
    const lead = this.data.myCollegeLead;
    if (!userId || !lead || this.data.leadBusy) return undefined;
    if (this.data.leadPickerMode === 'transfer') {
      const confirmed = await this.confirmLeadModal(
        '确认发起部长交接',
        `拟将学院体育部长位置传给「${name}」。\n${DIRECTOR_TRANSFER_WARNING}`,
      );
      if (!confirmed || this.unloaded) return undefined;
      this.setData({ leadBusy: true, leadError: '', leadNotice: '' });
      try {
        await identity.forMeet({ schoolId: this.currentSchoolId() }).requestMeetCollegeDirectorTransfer({
          collegeId: lead.collegeId, toUserId: userId, confirmed: true,
        });
        this.setData({ leadBusy: false, leadPickerMode: '', leadNotice: '已发起部长交接，等待对方确认' });
        return this.refresh();
      } catch (err) {
        this.setData({ leadBusy: false, leadError: (err && err.message) || '发起交接失败' });
        return undefined;
      }
    }
    return this.saveAssistant(userId);
  },

  async onSaveAssistantScopes() {
    if (!this.data.currentEditLead || this.data.leadBusy) return undefined;
    return this.saveAssistant(this.data.currentEditLead.userId);
  },

  async saveAssistant(userId) {
    const lead = this.data.myCollegeLead;
    const scopes = this.selectedScopes();
    if (!lead || scopes.length === 0) {
      this.setData({ leadError: '请至少选择一个授权范围' });
      return undefined;
    }
    this.setData({ leadBusy: true, leadError: '', leadNotice: '' });
    try {
      await identity.forMeet({ schoolId: this.currentSchoolId() }).grantMeetCollegeLead({
        collegeId: lead.collegeId, userId, leadRole: 'assistant', scopes,
      });
      this.setData({ leadBusy: false, leadPickerMode: '', leadNotice: '已保存协管授权' });
      return this.loadCollegeLeads();
    } catch (err) {
      this.setData({ leadBusy: false, leadError: (err && err.message) || '保存失败' });
      return undefined;
    }
  },

  async onRevokeAssistant(event) {
    const userId = event.currentTarget.dataset.userId;
    const lead = this.data.myCollegeLead;
    if (!userId || !lead || this.data.leadBusy) return undefined;
    this.setData({ leadBusy: true, leadError: '', leadNotice: '' });
    try {
      await identity.forMeet({ schoolId: this.currentSchoolId() }).revokeMeetCollegeLead({
        collegeId: lead.collegeId, userId,
      });
      this.setData({ leadBusy: false, currentEditLead: null, leadNotice: '已撤销协管授权' });
      return this.loadCollegeLeads();
    } catch (err) {
      this.setData({ leadBusy: false, leadError: (err && err.message) || '撤销失败' });
      return undefined;
    }
  },

  async onCancelDirectorTransfer() {
    const tr = this.data.outgoingTransfer;
    if (!tr || this.data.leadBusy) return undefined;
    this.setData({ leadBusy: true, leadError: '', leadNotice: '' });
    try {
      await identity.forMeet({ schoolId: this.currentSchoolId() }).cancelMeetCollegeDirectorTransfer({
        collegeId: tr.collegeId, toUserId: tr.toUserId,
      });
      this.setData({ leadBusy: false, outgoingTransfer: null, leadNotice: '已撤回交接申请' });
      return this.refresh();
    } catch (err) {
      this.setData({ leadBusy: false, leadError: (err && err.message) || '撤回失败' });
      return undefined;
    }
  },

  async onAcceptDirectorTransfer() {
    const tr = this.data.incomingTransfer;
    if (!tr || this.data.leadBusy) return undefined;
    const confirmed = await this.confirmLeadModal(
      '确认接任学院体育部长',
      `${tr.fromName || tr.fromUserId} 邀请你接任「${tr.collegeName || tr.collegeId}」学院体育部长。\n${DIRECTOR_TRANSFER_WARNING}`,
    );
    if (!confirmed || this.unloaded) return undefined;
    this.setData({ leadBusy: true, leadError: '', leadNotice: '' });
    try {
      await identity.forMeet({ schoolId: this.currentSchoolId() }).respondMeetCollegeDirectorTransfer({
        collegeId: tr.collegeId, decision: 'accept', confirmed: true,
      });
      this.setData({ leadBusy: false, incomingTransfer: null, leadNotice: '已接任学院体育部长' });
      const app = typeof getApp === 'function' ? getApp() : null;
      if (app && typeof app.refreshSession === 'function') {
        await app.refreshSession().catch(() => {});
      }
      return this.refresh();
    } catch (err) {
      this.setData({ leadBusy: false, leadError: (err && err.message) || '接任失败' });
      return undefined;
    }
  },

  async onRejectDirectorTransfer() {
    const tr = this.data.incomingTransfer;
    if (!tr || this.data.leadBusy) return undefined;
    this.setData({ leadBusy: true, leadError: '', leadNotice: '' });
    try {
      await identity.forMeet({ schoolId: this.currentSchoolId() }).respondMeetCollegeDirectorTransfer({
        collegeId: tr.collegeId, decision: 'reject',
      });
      this.setData({ leadBusy: false, incomingTransfer: null, leadNotice: '已拒绝接任邀请' });
      return this.refresh();
    } catch (err) {
      this.setData({ leadBusy: false, leadError: (err && err.message) || '操作失败' });
      return undefined;
    }
  },
});
