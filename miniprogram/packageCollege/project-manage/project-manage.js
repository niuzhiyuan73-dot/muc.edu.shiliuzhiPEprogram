/**
 * 项目与学院总领队管理（校级管理员）
 * ============================================================
 * 收口两部分后台配置：
 *   1. 协会与石榴籽杯项目：新建自定义项目（常设协会 / 仅杯赛项目）、编辑规则/色板/cup 开关、启停与归档；
 *   2. 学院总领队授权：沿用运动会学院部长名单，按学院任命或修改 scopes（['meet'] / ['cup'] / ['meet','cup']）。
 */

const identity = require('../../services/school-identity.js');
const schoolSession = require('../../services/school-session.js');
const associationScope = require('../../services/association-scope.js');
const {
  syncSchoolAssociationCatalog, defaultAssociationId, isKnownAssociation,
} = require('../../shared/utils/associations.js');
const {
  ASSOCIATION_KIND, ASSOCIATION_ENGINE, THEME_PRESETS,
} = require('../../shared/associations/custom.js');
const { LEGACY_SCHOOL_ID } = require('../../shared/utils/school.js');
const { currentThemeClass, currentThemeStyle } = require('../../services/branding.js');

const KIND_OPTIONS = [
  { value: ASSOCIATION_KIND.CUP_ONLY, label: '仅石榴籽杯项目（全校学院池，不设协会）' },
  { value: ASSOCIATION_KIND.ASSOCIATION, label: '常设协会（协会工作台 + 可选杯赛）' },
];

const ENGINE_OPTIONS = [
  { value: ASSOCIATION_ENGINE.GENERIC_TEAM, label: '通用团队赛制（排球/飞盘/拔河/3v3）' },
  { value: ASSOCIATION_ENGINE.RANKING_ONLY, label: '名次公示赛制（田径趣味/接力/体测）' },
  { value: ASSOCIATION_ENGINE.RACKET_POINT, label: '球拍局分制（匹克球/乒乓/羽毛球口径）' },
];

const SCORING_OPTIONS = [
  { value: 'score', label: '总比分制（如飞盘/3v3）' },
  { value: 'sets', label: '局分制（如排球/拔河三局两胜）' },
];

const BEST_OF_OPTIONS = [
  { value: 3, label: '三局两胜' },
  { value: 5, label: '五局三胜' },
];

function emptyForm() {
  return {
    editingId: '',
    editingBuiltin: false,
    isGenericTeam: true,
    slug: '',
    name: '',
    shortName: '',
    sportName: '',
    logoGlyph: '',
    kindIndex: 0,
    engineIndex: 0,
    themeIndex: 0,
    customTheme: null,
    themeDirty: false,
    enableCup: true,
    scoringIndex: 0,
    bestOfIndex: 0,
    allowDraw: false,
    entryMin: '3',
    entryMax: '15',
  };
}

function scopeTextOf(scopes) {
  const list = Array.isArray(scopes) && scopes.length > 0 ? scopes : ['meet'];
  const labels = [];
  if (list.includes('meet')) labels.push('运动会');
  if (list.includes('cup')) labels.push('石榴籽杯');
  if (list.includes('college_host')) labels.push('院级办赛');
  return labels.length > 0 ? labels.join(' + ') : '仅运动会';
}

function summarizeCollegeLeads(leads) {
  if (!Array.isArray(leads) || leads.length === 0) return '未任命';
  const first = leads[0];
  const firstName = first.name || first.userId;
  return leads.length === 1
    ? `${firstName}（${first.leadRoleLabel || '学院体育部长'}）`
    : `${firstName} 等 ${leads.length} 人`;
}

function genRequestId(prefix = 'pm') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

Page({
  data: {
    loading: true,
    canManage: false,
    candidatesLoading: false,
    candidateError: '',
    busy: false,
    error: '',
    notice: '',
    schoolId: '',
    themeClass: 'assoc-neutral',
    themeStyle: '',
    activeTab: 'projects',
    /** 项目列表 */
    projects: [],
    formOpen: false,
    form: emptyForm(),
    kindOptions: KIND_OPTIONS,
    engineOptions: ENGINE_OPTIONS,
    themePresets: THEME_PRESETS,
    scoringOptions: SCORING_OPTIONS,
    bestOfOptions: BEST_OF_OPTIONS,
    /** 学院总领队列表 */
    leadsLoading: false,
    leadsError: '',
    colleges: [],
    leads: [],
    selectedCollegeId: '',
    selectedCollegeName: '',
    currentLead: null,
    currentLeads: [],
    leadRole: 'director',
    leadScopeMeet: true,
    leadScopeCup: true,
    leadScopeCollegeHost: false,
    leadKeyword: '',
    memberCandidates: [],
    memberCursor: '',
    memberHasMore: false,
  },

  onLoad(query = {}) {
    this.unloaded = false;
    const schoolId = String(query.schoolId || schoolSession.getSchoolId() || LEGACY_SCHOOL_ID);
    const activeTab = query.tab === 'leads' ? 'leads' : 'projects';
    this.setData({
      schoolId,
      activeTab,
      themeClass: currentThemeClass(),
      themeStyle: currentThemeStyle(),
    });
    return this.refresh();
  },

  onUnload() {
    this.unloaded = true;
    this.createRequestId = '';
    clearTimeout(this.searchTimer);
    this.candidateSeq = (this.candidateSeq || 0) + 1;
  },

  identityClient() {
    const scopeId = associationScope.getAssociation() || defaultAssociationId() || 'pkb';
    return identity.forSchoolIdentity({
      schoolId: this.data.schoolId || LEGACY_SCHOOL_ID,
      association: isKnownAssociation(scopeId) ? scopeId : 'pkb',
    });
  },

  meetClient() {
    return identity.forMeet({ schoolId: this.data.schoolId || LEGACY_SCHOOL_ID });
  },

  async refresh() {
    this.setData({ loading: true, error: '' });
    try {
      // 管理目录是校级接口，当前项目刚被停用时也必须能恢复它。
      const catalog = await this.identityClient().listSchoolAssociations({ includeArchived: true, includeDisabled: true });
      if (this.unloaded) return;
      if (!catalog || !catalog.ok || !Array.isArray(catalog.associations)) {
        throw new Error((catalog && catalog.message) || '读取项目目录失败');
      }
      if (!catalog.canManageProjects) {
        this.setData({ loading: false, canManage: false, projects: [], memberCandidates: [],
          error: '只有校级管理员或平台管理员可管理项目与总领队' });
        return;
      }
      const list = catalog.associations;
      syncSchoolAssociationCatalog(list, { schoolId: this.data.schoolId });
      const active = list.filter(item => item.status === 'active' && !item.archived);
      const current = associationScope.getAssociation();
      this.memberScope = active.find(item => item.id === current) || active[0];
      if (this.memberScope && this.memberScope.id !== current) {
        const app = typeof getApp === 'function' && getApp();
        if (app && typeof app.setAssociation === 'function') app.setAssociation(this.memberScope.id);
        else associationScope.setAssociation(this.memberScope.id);
      }
      const projects = list.map((item) => ({
        ...item,
        kindLabel: item.kind === ASSOCIATION_KIND.CUP_ONLY ? '仅杯赛' : '常设协会',
        statusLabel: item.archived ? '已归档' : (item.status === 'disabled' ? '已停用' : '启用中'),
      }));
      this.setData({
        loading: false,
        canManage: true,
        projects,
        themeClass: currentThemeClass(),
        themeStyle: currentThemeStyle(),
      });
      if (this.data.activeTab === 'leads') {
        await this.loadLeadsData();
      } else {
        this._leadsLoaded = false;
      }
      return undefined;
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({ loading: false, error: (err && err.message) || '加载失败，请重试' });
      return undefined;
    }
  },

  async fetchAllMeetCollegeLeads(mClient) {
    const items = [];
    let offset = 0;
    for (let page = 0; page < 10; page += 1) {
      const res = await mClient.listMeetCollegeLeads({ limit: 200, offset });
      items.push(...((res && res.items) || []));
      if (!res || !res.hasMore || res.nextOffset === null || res.nextOffset === undefined) break;
      offset = res.nextOffset;
    }
    return { items };
  },

  async loadLeadsData() {
    this.setData({ leadsLoading: true, leadsError: '' });
    try {
      const mClient = this.meetClient();
      const [collegeRes, leadRes] = await Promise.all([
        mClient.listMeetColleges({}),
        this.fetchAllMeetCollegeLeads(mClient),
      ]);
      if (this.unloaded) return;
      const colleges = (collegeRes && collegeRes.items) || [];
      const leadItems = ((leadRes && leadRes.items) || []).map((row) => ({
        ...row,
        leadRole: row.leadRole || 'director',
        leadRoleLabel: row.leadRoleLabel || (row.leadRole === 'assistant' ? '学院协管' : '学院体育部长'),
        scopesText: scopeTextOf(row.scopes),
      }));
      const leadsByCollege = new Map();
      for (const row of leadItems) {
        if (!leadsByCollege.has(row.collegeId)) leadsByCollege.set(row.collegeId, []);
        leadsByCollege.get(row.collegeId).push(row);
      }
      const enrichedColleges = colleges.map((c) => {
        const rows = leadsByCollege.get(c.collegeId) || [];
        return {
          ...c,
          leads: rows,
          lead: rows[0] || null,
          leadSummary: summarizeCollegeLeads(rows),
        };
      });
      const selectedCollegeId = this.data.selectedCollegeId && enrichedColleges.some(c => c.collegeId === this.data.selectedCollegeId)
        ? this.data.selectedCollegeId
        : (enrichedColleges[0] ? enrichedColleges[0].collegeId : '');
      const pickedCollege = enrichedColleges.find(c => c.collegeId === selectedCollegeId) || null;
      const currentLeads = pickedCollege ? pickedCollege.leads : [];
      const currentLead = (this.data.currentLead && currentLeads.find(r => r.userId === this.data.currentLead.userId))
        || currentLeads[0] || null;
      const currentScopes = currentLead && Array.isArray(currentLead.scopes) && currentLead.scopes.length
        ? currentLead.scopes : ['meet', 'cup'];
      this.setData({
        leadsLoading: false,
        leadsError: '',
        colleges: enrichedColleges,
        leads: leadItems,
        selectedCollegeId,
        selectedCollegeName: pickedCollege ? pickedCollege.name : '',
        currentLeads,
        currentLead,
        leadRole: currentLead ? (currentLead.leadRole || 'director') : 'director',
        leadScopeMeet: currentLead ? currentScopes.includes('meet') : true,
        leadScopeCup: currentLead ? currentScopes.includes('cup') : true,
        leadScopeCollegeHost: currentLead ? currentScopes.includes('college_host') : false,
      });
      this._leadsLoaded = true;
      await this.loadMemberCandidates(true);
    } catch (err) {
      if (this.unloaded) return;
      this.setData({
        leadsLoading: false,
        leadsError: (err && err.message) || '学院与总领队数据加载失败，请重试',
        colleges: [],
        leads: [],
        selectedCollegeId: '',
        selectedCollegeName: '',
        currentLead: null,
        currentLeads: [],
        memberCandidates: [],
        memberCursor: '',
        memberHasMore: false,
      });
    }
  },

  async refreshLeadsOnly() {
    if (!this.data.colleges || this.data.colleges.length === 0) {
      return this.loadLeadsData();
    }
    this.setData({ leadsLoading: true, leadsError: '' });
    try {
      const leadRes = await this.fetchAllMeetCollegeLeads(this.meetClient());
      if (this.unloaded) return undefined;
      const leadItems = ((leadRes && leadRes.items) || []).map((row) => ({
        ...row,
        leadRole: row.leadRole || 'director',
        leadRoleLabel: row.leadRoleLabel || (row.leadRole === 'assistant' ? '学院协管' : '学院体育部长'),
        scopesText: scopeTextOf(row.scopes),
      }));
      const leadsByCollege = new Map();
      for (const row of leadItems) {
        if (!leadsByCollege.has(row.collegeId)) leadsByCollege.set(row.collegeId, []);
        leadsByCollege.get(row.collegeId).push(row);
      }
      const enrichedColleges = (this.data.colleges || []).map((c) => {
        const rows = leadsByCollege.get(c.collegeId) || [];
        return {
          ...c,
          leads: rows,
          lead: rows[0] || null,
          leadSummary: summarizeCollegeLeads(rows),
        };
      });
      const selectedCollegeId = this.data.selectedCollegeId && enrichedColleges.some(c => c.collegeId === this.data.selectedCollegeId)
        ? this.data.selectedCollegeId
        : (enrichedColleges[0] ? enrichedColleges[0].collegeId : '');
      const pickedCollege = enrichedColleges.find(c => c.collegeId === selectedCollegeId) || null;
      const currentLeads = pickedCollege ? pickedCollege.leads : [];
      const currentLead = (this.data.currentLead && currentLeads.find(r => r.userId === this.data.currentLead.userId))
        || currentLeads[0] || null;
      const currentScopes = currentLead && Array.isArray(currentLead.scopes) && currentLead.scopes.length
        ? currentLead.scopes : ['meet', 'cup'];
      this.setData({
        leadsLoading: false,
        leadsError: '',
        colleges: enrichedColleges,
        leads: leadItems,
        selectedCollegeId,
        selectedCollegeName: pickedCollege ? pickedCollege.name : '',
        currentLeads,
        currentLead,
        leadRole: currentLead ? (currentLead.leadRole || 'director') : 'director',
        leadScopeMeet: currentLead ? currentScopes.includes('meet') : true,
        leadScopeCup: currentLead ? currentScopes.includes('cup') : true,
        leadScopeCollegeHost: currentLead ? currentScopes.includes('college_host') : false,
      });
      return undefined;
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({
        leadsLoading: false,
        leadsError: (err && err.message) || '学院与总领队数据加载失败，请重试',
      });
      return undefined;
    }
  },

  onRetryLeads() {
    return this.loadLeadsData();
  },

  async loadMemberCandidates(reset = true) {
    clearTimeout(this.searchTimer);
    const collegeId = this.data.selectedCollegeId;
    if (!collegeId || this.unloaded) return;
    if (!reset && (this.data.candidatesLoading || !this.data.memberHasMore)) return;
    const seq = this.candidateSeq = (this.candidateSeq || 0) + 1;
    const keyword = this.data.leadKeyword.trim();
    this.setData({ candidatesLoading: true, candidateError: '',
      ...(reset ? { memberCandidates: [], memberCursor: '', memberHasMore: false } : {}) });
    try {
      if (!this.memberScope) throw new Error('请先启用一个项目再选择成员');
      const api = identity.forSpace({ schoolId: this.data.schoolId, association: this.memberScope.id });
      const res = await api.listSchoolMembers({
        page: true, limit: 50, collegeId, cursor: reset ? '' : this.data.memberCursor,
        keyword: keyword && keyword === this.data.selectedCollegeName ? '' : keyword,
      });
      if (this.unloaded || seq !== this.candidateSeq) return;
      if (!res || !res.ok) throw new Error((res && res.message) || '读取候选成员失败');
      const rows = new Map(this.data.memberCandidates.map(row => [row.userId, row]));
      for (const m of res.members || []) {
        if (m.collegeId === collegeId) rows.set(m.userId, {
          userId: m.userId, name: m.realName || m.nickName || m.userId, collegeId,
        });
      }
      this.setData({ memberCandidates: [...rows.values()], memberCursor: res.nextCursor || '',
        memberHasMore: Boolean(res.hasMore), candidatesLoading: false });
    } catch (err) {
      if (!this.unloaded && seq === this.candidateSeq) {
        this.setData({ candidatesLoading: false, candidateError: err.message || '读取候选成员失败' });
      }
    }
  },

  onSwitchTab(event) {
    const tab = event.currentTarget.dataset.tab === 'leads' ? 'leads' : 'projects';
    this.setData({ activeTab: tab, error: '', notice: '' });
    if (tab === 'leads' && !this._leadsLoaded && this.data.canManage) {
      return this.loadLeadsData();
    }
    return undefined;
  },

  onOpenCreate() {
    this.createRequestId = '';
    this.setData({ formOpen: true, form: emptyForm(), error: '', notice: '' });
  },

  onCloseForm() {
    this.createRequestId = '';
    this.setData({ formOpen: false });
  },

  onEditProject(event) {
    const { id } = event.currentTarget.dataset;
    const item = (this.data.projects || []).find(p => p.id === id);
    if (!item) return;
    this.createRequestId = '';
    const kindIndex = Math.max(0, KIND_OPTIONS.findIndex(k => k.value === item.kind));
    const engineIndex = Math.max(0, ENGINE_OPTIONS.findIndex(e => e.value === item.engineType));
    const themeIndex = THEME_PRESETS.findIndex(t => item.theme && t.primary === item.theme.primary);
    const tc = item.teamConfig || {};
    const scoringIndex = tc.scoringMode === 'sets' ? 1 : 0;
    const bestOfIndex = Number(tc.bestOfSets) === 5 ? 1 : 0;
    this.setData({
      formOpen: true,
      error: '',
      notice: '',
      form: {
        editingId: item.id,
        editingBuiltin: item.origin !== 'custom',
        isGenericTeam: item.engineType === ASSOCIATION_ENGINE.GENERIC_TEAM,
        slug: item.id,
        name: item.name || '',
        shortName: item.shortName || '',
        sportName: item.sportName || '',
        logoGlyph: item.logoGlyph || '',
        kindIndex,
        engineIndex,
        themeIndex,
        customTheme: themeIndex < 0 && item.theme ? { ...item.theme } : null,
        themeDirty: false,
        enableCup: item.enableCup !== false,
        scoringIndex,
        bestOfIndex,
        allowDraw: tc.allowDraw === true,
        entryMin: String(tc.entryMin || 3),
        entryMax: String(tc.entryMax || 15),
      },
    });
  },

  onInputField(event) {
    const { field } = event.currentTarget.dataset;
    if (!field) return;
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({ [`form.${field}`]: event.detail.value });
  },

  onPickKind(event) {
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({ 'form.kindIndex': Number(event.detail.value) || 0 });
  },

  onPickEngine(event) {
    const idx = Number(event.detail.value) || 0;
    const engine = (ENGINE_OPTIONS[idx] || ENGINE_OPTIONS[0]).value;
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({
      'form.engineIndex': idx,
      'form.isGenericTeam': engine === ASSOCIATION_ENGINE.GENERIC_TEAM,
    });
  },

  onPickTheme(event) {
    const idx = Number(event.currentTarget.dataset.index ?? event.detail.value) || 0;
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({ 'form.themeIndex': idx, 'form.themeDirty': true });
  },

  onPickScoringMode(event) {
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({ 'form.scoringIndex': Number(event.detail.value) || 0 });
  },

  onPickBestOf(event) {
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({ 'form.bestOfIndex': Number(event.detail.value) || 0 });
  },

  onToggleAllowDraw(event) {
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({ 'form.allowDraw': Boolean(event.detail.value) });
  },

  onToggleEnableCup(event) {
    if (!this.data.form.editingId) this.createRequestId = '';
    this.setData({ 'form.enableCup': Boolean(event.detail.value) });
  },

  async onSubmitProject() {
    if (this.data.busy) return undefined;
    const f = this.data.form;
    const kind = (KIND_OPTIONS[f.kindIndex] || KIND_OPTIONS[0]).value;
    const engineType = (ENGINE_OPTIONS[f.engineIndex] || ENGINE_OPTIONS[0]).value;
    const themePreset = THEME_PRESETS[f.themeIndex] || THEME_PRESETS[0];
    const scoringMode = (SCORING_OPTIONS[f.scoringIndex] || SCORING_OPTIONS[0]).value;
    const bestOfSets = (BEST_OF_OPTIONS[f.bestOfIndex] || BEST_OF_OPTIONS[0]).value;
    const themePayload = (!f.themeDirty && f.customTheme)
      ? { theme: f.customTheme }
      : { themeKey: themePreset.key };

    const payload = f.editingBuiltin
      ? { kind, enableCup: Boolean(f.enableCup) }
      : {
        kind,
        enableCup: Boolean(f.enableCup),
        name: String(f.name || '').trim(),
        shortName: String(f.shortName || f.sportName || '').trim(),
        sportName: String(f.sportName || '').trim(),
        logoGlyph: String(f.logoGlyph || '').trim(),
        ...themePayload,
      };
    if (f.isGenericTeam && !f.editingBuiltin) {
      payload.teamConfig = {
        scoringMode,
        bestOfSets,
        allowDraw: scoringMode === 'score' ? Boolean(f.allowDraw) : false,
        entryMin: Number(f.entryMin),
        entryMax: Number(f.entryMax),
      };
    }

    this.setData({ busy: true, error: '', notice: '' });
    try {
      const client = this.identityClient();
      let res;
      if (f.editingId) {
        res = await client.updateSchoolAssociation({ association: f.editingId, ...payload });
      } else {
        this.createRequestId = this.createRequestId || genRequestId('sa');
        res = await client.createSchoolAssociation({
          requestId: this.createRequestId,
          slug: String(f.slug || '').trim() || undefined,
          engineType,
          ...payload,
        });
      }
      if (this.unloaded) return undefined;
      if (!res || res.ok === false) {
        this.setData({ busy: false, error: (res && res.message) || '保存项目失败' });
        return res;
      }
      this.createRequestId = '';
      this.setData({ busy: false, formOpen: false, notice: f.editingId ? '项目配置已更新' : '自定义项目已创建' });
      await this.refresh();
      return res;
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({ busy: false, error: (err && err.message) || '保存失败' });
      return undefined;
    }
  },

  async onToggleStatus(event) {
    const { id } = event.currentTarget.dataset;
    const item = (this.data.projects || []).find(p => p.id === id);
    if (!item || this.data.busy) return undefined;
    const nextStatus = item.status === 'active' ? 'disabled' : 'active';
    this.setData({ busy: true, error: '', notice: '' });
    try {
      const res = await this.identityClient().setSchoolAssociationStatus({
        association: id,
        status: nextStatus,
      });
      if (this.unloaded) return undefined;
      if (!res || res.ok === false) {
        this.setData({ busy: false, error: (res && res.message) || '更新状态失败' });
        return res;
      }
      this.setData({ busy: false, notice: nextStatus === 'active' ? '已启用项目' : '已停用项目' });
      await this.refresh();
      return res;
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({ busy: false, error: (err && err.message) || '操作失败' });
      return undefined;
    }
  },

  async onToggleArchived(event) {
    const { id } = event.currentTarget.dataset;
    const item = (this.data.projects || []).find(p => p.id === id);
    if (!item || this.data.busy) return undefined;
    const archived = !item.archived;
    this.setData({ busy: true, error: '', notice: '' });
    try {
      const res = await this.identityClient().setSchoolAssociationStatus({
        association: id,
        archived,
      });
      if (this.unloaded) return undefined;
      if (!res || res.ok === false) {
        this.setData({ busy: false, error: (res && res.message) || '归档操作失败' });
        return res;
      }
      this.setData({ busy: false, notice: archived ? '已归档项目' : '已恢复项目' });
      await this.refresh();
      return res;
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({ busy: false, error: (err && err.message) || '操作失败' });
      return undefined;
    }
  },

  onPickLeadCollege(event) {
    const collegeId = event.currentTarget.dataset.collegeId || (this.data.colleges[Number(event.detail.value)] || {}).collegeId;
    const picked = (this.data.colleges || []).find(c => c.collegeId === collegeId) || null;
    if (!picked) return;
    const currentLeads = Array.isArray(picked.leads) ? picked.leads : (picked.lead ? [picked.lead] : []);
    const currentLead = currentLeads[0] || null;
    const scopes = currentLead && Array.isArray(currentLead.scopes) && currentLead.scopes.length
      ? currentLead.scopes : ['meet', 'cup'];
    this.setData({
      leadKeyword: '',
      selectedCollegeId: picked.collegeId,
      selectedCollegeName: picked.name,
      currentLeads,
      currentLead,
      leadRole: currentLead ? (currentLead.leadRole || 'director') : 'director',
      leadScopeMeet: currentLead ? scopes.includes('meet') : true,
      leadScopeCup: currentLead ? scopes.includes('cup') : true,
      leadScopeCollegeHost: currentLead ? scopes.includes('college_host') : false,
    });
    return this.loadMemberCandidates(true);
  },

  onPickLeadRole(event) {
    const role = event.currentTarget.dataset.role === 'assistant' ? 'assistant' : 'director';
    this.setData({ leadRole: role });
  },

  onSelectLeadForEdit(event) {
    const { userId } = event.currentTarget.dataset;
    const target = (this.data.currentLeads || []).find(r => r.userId === userId);
    if (!target) return;
    const scopes = Array.isArray(target.scopes) && target.scopes.length ? target.scopes : ['meet'];
    this.setData({
      currentLead: target,
      leadRole: target.leadRole || 'director',
      leadScopeMeet: scopes.includes('meet'),
      leadScopeCup: scopes.includes('cup'),
      leadScopeCollegeHost: scopes.includes('college_host'),
    });
  },

  onToggleLeadScope(event) {
    const { scope } = event.currentTarget.dataset;
    if (scope === 'meet') this.setData({ leadScopeMeet: !this.data.leadScopeMeet });
    if (scope === 'cup') this.setData({ leadScopeCup: !this.data.leadScopeCup });
    if (scope === 'college_host') this.setData({ leadScopeCollegeHost: !this.data.leadScopeCollegeHost });
  },

  onLeadKeyword(event) {
    clearTimeout(this.searchTimer);
    this.candidateSeq = (this.candidateSeq || 0) + 1;
    this.setData({ leadKeyword: event.detail.value, memberCandidates: [], memberHasMore: false,
      candidateError: '', candidatesLoading: true });
    this.searchTimer = setTimeout(() => this.loadMemberCandidates(true), 250);
  },

  onMoreLeadCandidates() {
    return this.loadMemberCandidates(false);
  },

  selectedScopes() {
    const scopes = [];
    if (this.data.leadScopeMeet) scopes.push('meet');
    if (this.data.leadScopeCup) scopes.push('cup');
    if (this.data.leadScopeCollegeHost) scopes.push('college_host');
    return scopes;
  },

  async onSaveLeadScopes() {
    if (this.data.busy || !this.data.currentLead) return undefined;
    return this.submitLeadGrant(this.data.currentLead.userId, this.data.leadRole);
  },

  onPickLeadCandidate(event) {
    const { userId } = event.currentTarget.dataset;
    if (userId) return this.submitLeadGrant(userId, this.data.leadRole);
    return undefined;
  },

  async submitLeadGrant(userId, leadRole = this.data.leadRole || 'director') {
    const scopes = this.selectedScopes();
    if (scopes.length === 0) {
      this.setData({ error: '请至少选择一个授权范围（运动会 / 石榴籽杯 / 院级办赛）' });
      return undefined;
    }
    if (!this.data.selectedCollegeId || this.data.busy) return undefined;
    this.setData({ busy: true, error: '', notice: '' });
    try {
      await this.meetClient().grantMeetCollegeLead({
        collegeId: this.data.selectedCollegeId,
        userId,
        leadRole,
        scopes,
      });
      if (this.unloaded) return undefined;
      this.setData({ busy: false, notice: '已保存学院授权' });
      await this.refreshLeadsOnly();
      return { ok: true };
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({ busy: false, error: (err && err.message) || '授权失败' });
      return undefined;
    }
  },

  async onRevokeLead(event) {
    const targetUserId = (event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.userId)
      || (this.data.currentLead && this.data.currentLead.userId)
      || '';
    if (this.data.busy || !this.data.selectedCollegeId || !targetUserId) return undefined;
    this.setData({ busy: true, error: '', notice: '' });
    try {
      await this.meetClient().revokeMeetCollegeLead({
        collegeId: this.data.selectedCollegeId,
        userId: targetUserId,
      });
      if (this.unloaded) return undefined;
      this.setData({ busy: false, notice: '已撤销学院授权' });
      await this.refreshLeadsOnly();
      return { ok: true };
    } catch (err) {
      if (this.unloaded) return undefined;
      this.setData({ busy: false, error: (err && err.message) || '撤销失败' });
      return undefined;
    }
  },
});
