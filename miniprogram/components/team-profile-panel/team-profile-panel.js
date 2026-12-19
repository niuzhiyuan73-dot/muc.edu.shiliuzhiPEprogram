const space = require('../../services/association-space');
const schoolSession = require('../../services/school-session');
const associationScope = require('../../services/association-scope');
const { LEGACY_SCHOOL_ID } = require('../../shared/utils/school');
const { currentThemeClass } = require('../../services/branding');
const { teamProfileView } = require('../../utils/team-profile-view');
Component({
  options: { styleIsolation: 'apply-shared' },
  // 工作台切页签只切换显示：档案在首次挂载时读一次，不因切回而全量重拉；进子页返回后按需刷新。
  properties: {
    association: { type: String, value: '' },
    active: { type: Boolean, value: false, observer(value) {
      // 首次挂载由 attached 负责加载，避免 observer 与 attached 连发两次请求
      if (!this._attached) return undefined;
      if (value && (!this.loaded || this._needsRefresh)) {
        this._needsRefresh = false;
        return this.refresh();
      }
      return undefined;
    } },
  },
  data: { loading: true, error: '', themeClass: '', profile: null },
  lifetimes: {
    attached() { this._attached = true; if (this.properties.active) return this.refresh(); return undefined; },
    detached() { this.loadRequest = (this.loadRequest || 0) + 1; },
  },
  pageLifetimes: {
    show() {
      if (this._needsRefresh && this.properties.active) {
        this._needsRefresh = false;
        return this.refresh();
      }
      return undefined;
    },
  },
  methods: {
    markStale() {
      this._needsRefresh = true;
    },
    async refresh() {
      const request = (this.loadRequest || 0) + 1; this.loadRequest = request;
      const scope = { schoolId: schoolSession.getSchoolId() || LEGACY_SCHOOL_ID, association: this.properties.association || associationScope.getAssociation() };
      this.setData({ loading: true, error: '', themeClass: currentThemeClass() });
      try {
        const result = await space.forScope(scope).getMyTeamProfile({});
        if (request !== this.loadRequest) return;
        if (!result?.ok) {
          this.loaded = false;
          this.setData({ loading: false, profile: null, error: result?.message || '团队成绩加载失败' });
          return;
        }
        this.loaded = true;
        this.setData({ loading: false, profile: teamProfileView(result) });
      } catch (_) {
        if (request === this.loadRequest) {
          this.loaded = false;
          this.setData({ loading: false, profile: null, error: '团队成绩加载失败，请重试' });
        }
      }
    },
    onPullDownRefresh() { return this.refresh().finally(() => { if (typeof wx !== 'undefined' && wx.stopPullDownRefresh) wx.stopPullDownRefresh(); }); },
    onOpenTeam(event) {
      this._needsRefresh = true;
      return wx.navigateTo({ url: `/packageTeam/team-detail/team-detail?teamId=${encodeURIComponent(event.currentTarget.dataset.teamid)}` });
    },
    onOpenEvent(event) {
      this._needsRefresh = true;
      return wx.navigateTo({ url: `/packageTeam/team-event-detail/team-event-detail?eventId=${encodeURIComponent(event.currentTarget.dataset.eventid)}` });
    },
  },
});
