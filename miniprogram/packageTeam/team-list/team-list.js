/**
 * 组队：球队列表
 * ============================================================
 * 团队运动（篮球）的入口页。三件事：
 *   1. 看队 —— 我的球队 / 全部球队，可按队名搜；
 *   2. 建队 —— 学生申请，提交后是「待审核」，协会负责人通过才成立；
 *   3. 进队 —— 点开详情申请加入，队长审批。
 *
 * 这一页只做列表与建队；入队审批在详情页，避免列表上放一排只有队长能点的
 * 按钮（普通成员看到一片灰按钮只会困惑）。
 * ============================================================
 */

const space = require('../../services/association-space.js');
const associationScope = require('../../services/association-scope.js');
const schoolSession = require('../../services/school-session.js');
const { currentThemeClass, currentThemeStyle } = require('../../services/branding.js');
const { LEGACY_SCHOOL_ID } = require('../../shared/utils/school.js');

/** 生成一次提交的请求编号：时间戳 + 随机后缀，满足服务端字符集要求 */
function nextRequestId() {
  return `team_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

Page({
  data: {
    loading: true,
    error: '',
    themeClass: '',
    themeStyle: '',
    /** 球队行：[{ teamId, name, captainName, memberCount, statusLabel, isMine, isCaptain }] */
    teams: [],
    /** 是否只看我的球队 */
    mineOnly: false,
    keyword: '',
    /** 当前账号能不能审核建队（协会负责人及以上） */
    canManage: false,
    /** 分页：一页 20 支，到底了才不再请求（2026-10-29 第十一轮审计 P2-8） */
    hasMore: false,
    nextOffset: 0,
    total: 0,
    loadingMore: false,
    /** 建队表单 */
    creating: false,
    newName: '',
    newType: 'free',
    myCollegeId: '',
    myCollegeName: '',
    submitting: false,
    notice: '',
    noticeError: false,
  },

  onLoad(options = {}) {
    // 请求序号（第十七轮 P1）：搜索 / 切「我的球队」/ 建队成功后刷新会并发，
    // 只认最后一次的结果，慢的旧响应不许回写；unloaded 兜住离开页面后的在途请求。
    this.loadEpoch = 0;
    this.unloaded = false;
    if (options.mine === '1') this.setData({ mineOnly: true });
    const schoolId = schoolSession.getSchoolId() || LEGACY_SCHOOL_ID;
    const association = associationScope.getAssociation();
    this.scope = { schoolId, association };
    this.setData({ themeClass: currentThemeClass(), themeStyle: currentThemeStyle(), association });
    return this.refresh();
  },

  /** 一页多少支。服务端单页上限 100，这里取 20 让首屏更快、「更多」有得可点 */
  pageSize: 20,

  /** 取列表。失败时给一句人话，不把异常抛到页面上 */
  async refresh() {
    const epoch = (this.loadEpoch || 0) + 1;
    this.loadEpoch = epoch;
    // 过期响应 / 已卸载页面一律不回写：旧条件的结果不能盖掉新条件
    const stale = () => epoch !== this.loadEpoch || this.unloaded;
    this.setData({ loading: true, error: '', loadingMore: false });
    try {
      const result = await space.forScope(this.scope).listTeams({
        keyword: this.data.keyword,
        mine: this.data.mineOnly,
        limit: this.pageSize,
        offset: 0,
      });
      if (stale()) return undefined;
      if (!result.ok) {
        // 失败要清掉旧数据：留着旧列表配新错误，用户会以为刚才那次成功了
        this.setData({ loading: false, error: result.message || '球队列表加载失败',
          teams: [], hasMore: false, nextOffset: 0, total: 0 });
        return undefined;
      }
      this.setData({
        loading: false, teams: result.teams || [], canManage: result.canManage === true,
        myCollegeId: result.myCollegeId || this.data.myCollegeId || '',
        myCollegeName: result.myCollegeName || this.data.myCollegeName || '',
        hasMore: result.hasMore === true, nextOffset: result.nextOffset || 0, total: result.total || 0,
      });
      return undefined;
    } catch (err) {
      if (stale()) return undefined;
      console.error('[team-list] 加载失败', err);
      this.setData({ loading: false, error: '球队列表加载失败，请稍后重试',
        teams: [], hasMore: false, nextOffset: 0, total: 0 });
      return undefined;
    }
  },

  onUnload() {
    this.unloaded = true;
  },

  /**
   * 续读下一页。
   * 服务端的上限是 100 支，超出的部分从前静默消失；现在用 hasMore + nextOffset 补齐。
   */
  async onMore() {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return undefined;
    const epoch = this.loadEpoch;
    const stale = () => epoch !== this.loadEpoch || this.unloaded;
    this.setData({ loadingMore: true });
    try {
      const result = await space.forScope(this.scope).listTeams({
        keyword: this.data.keyword,
        mine: this.data.mineOnly,
        limit: this.pageSize,
        offset: this.data.nextOffset,
      });
      if (stale()) return undefined; // 期间整页刷新过，这一页属于旧列表
      if (!result.ok) {
        this.setData({ loadingMore: false, notice: result.message || '加载更多失败', noticeError: true });
        return undefined;
      }
      const seen = new Set(this.data.teams.map(row => row.teamId));
      const merged = [...this.data.teams, ...(result.teams || []).filter(row => !seen.has(row.teamId))];
      this.setData({
        loadingMore: false, teams: merged,
        hasMore: result.hasMore === true, nextOffset: result.nextOffset || merged.length, total: result.total || merged.length,
      });
      return undefined;
    } catch (err) {
      if (stale()) return undefined;
      console.error('[team-list] 加载更多失败', err);
      this.setData({ loadingMore: false, notice: '加载更多失败，请稍后重试', noticeError: true });
      return undefined;
    }
  },

  onInputKeyword(event) {
    this.setData({ keyword: event.detail.value });
  },

  /** 搜索按提交触发，不在每次输入都请求（人多了会把接口打满） */
  onSearch() {
    return this.refresh();
  },

  onToggleMine() {
    this.setData({ mineOnly: !this.data.mineOnly });
    return this.refresh();
  },

  onOpenCreate() {
    this.setData({ creating: true, newName: '', newType: 'free', notice: '', noticeError: false });
  },

  onPickTeamType(event) {
    const type = event.currentTarget.dataset.type;
    if (type === 'college_unit' && !this.data.myCollegeId) return;
    if (type === 'free' || type === 'college_unit') {
      this.setData({ newType: type });
    }
  },

  onCloseCreate() {
    this.setData({ creating: false, submitting: false });
  },

  onInputName(event) {
    this.setData({ newName: event.detail.value });
  },

  /**
   * 提交建队申请。
   * 请求编号在点击时生成一次：网络超时后用户再点，是新的一次申请还是重试？
   * 这里按「新申请」处理——队名相同会被服务端判重名，用户能看到原因。
   */
  async onSubmitCreate() {
    if (this.data.submitting) return undefined;
    this.setData({ submitting: true, notice: '', noticeError: false });
    try {
      const isCollegeUnit = this.data.newType === 'college_unit' && Boolean(this.data.myCollegeId);
      const result = await space.forScope(this.scope).createTeamApplication({
        name: this.data.newName,
        ...(isCollegeUnit ? { type: 'college_unit', collegeId: this.data.myCollegeId } : {}),
        requestId: nextRequestId(),
      });
      if (!result.ok) {
        this.setData({ submitting: false, notice: result.message || '建队失败', noticeError: true });
        return undefined;
      }
      const activated = result.status === 'active';
      this.setData({
        submitting: false,
        creating: false,
        notice: activated ? '院内分队已创建并生效' : (isCollegeUnit ? '已提交院内分队申请，等本学院负责人审核' : '已提交建队申请，等协会负责人审核'),
        noticeError: false,
      });
      await this.refresh();
      return undefined;
    } catch (err) {
      console.error('[team-list] 建队失败', err);
      this.setData({ submitting: false, notice: '建队失败，请稍后重试', noticeError: true });
      return undefined;
    }
  },

  async onReviewTeam(event) {
    const { teamid, approve } = event.currentTarget.dataset;
    const row = (this.data.teams || []).find(item => item.teamId === teamid);
    if (!teamid || (!this.data.canManage && !(row && row.canManage)) || this.data.reviewing) return;
    this.setData({ reviewing: true, notice: '', noticeError: false });
    try {
      const result = await space.forScope(this.scope).reviewTeamApplication({ teamId: teamid, approve });
      if (!result.ok) throw new Error(result.message || '建队审核失败');
      await this.refresh();
      this.setData({ notice: approve ? '已通过建队申请' : '已拒绝建队申请' });
    } catch (error) {
      this.setData({ notice: error.message || '建队审核失败', noticeError: true });
    } finally {
      this.setData({ reviewing: false });
    }
  },

  onOpenTeam(event) {
    const { teamid } = event.currentTarget.dataset;
    return wx.navigateTo({ url: `/packageTeam/team-detail/team-detail?teamId=${encodeURIComponent(teamid)}` });
  },
});
