/**
 * 学院部长工作台 / 校管理员代报
 * ============================================================
 * 一屏看本院每个项目组别的「已报 / 上限 / 待审 / 意向人数」，点开某个项目从
 * 申请人池里选人提交。三条约束直接来自裁决：
 *   · 只能从已提交意向的人里选（D14），所以选人面板只列意向池；
 *   · 提交按项目组别一条（D22），一次只提交一个项目，失败时只影响这一项；
 *   · 名额、兼项、人数、重复全部由服务端判，页面只负责把失败原因显示清楚。
 *
 * 【校管理员要先选学院】
 * 代报（D13）允许校级管理员替任一学院报名，但「替哪个学院」必须明确选，不能
 * 猜。所以管理员进入本页时先出现学院选择（带搜索）；学院部长则直接落到本院，
 * 不需要也不应该看到全院列表——服务端也会拒绝他调这个接口。
 *
 * 【人数不限的项目】
 * members = 0 表示不限人数（入场式展示这类）。此时选人上限取一个宽松值，
 * 只保证「至少 1 人」，不强行要求等于某个数。
 * ============================================================
 */

const meet = require('../services/meet.js');
const { updateMeetPage } = require('../utils/meet-ui.js');
const session = require('../../services/school-session.js');
const { MEET_ENTRY_MAX_MEMBERS, DIRECTOR_TRANSFER_WARNING } = require('../../shared/utils/meet-scope.js');

/** 人数不限时选人面板的硬上限，与服务端单条名单预算上限共用一处 */
const OPEN_MEMBER_CAP = MEET_ENTRY_MAX_MEMBERS;

function scopeTextOfMeetLead(scopes) {
  const list = Array.isArray(scopes) && scopes.length > 0 ? scopes : ['meet'];
  const labels = [];
  if (list.includes('meet')) labels.push('运动会');
  if (list.includes('cup')) labels.push('石榴籽杯');
  if (list.includes('college_host')) labels.push('院级办赛');
  return labels.length > 0 ? labels.join(' + ') : '仅运动会';
}

Page({
  data: {
    loading: true,
    error: '',
    notice: '',
    busy: false,
    schoolId: '',
    meetId: '',
    collegeId: '',
    collegeName: '',
    byAdmin: false,
    canManage: false,
    canManageAssistants: false,
    myLeadScopes: [],
    canProxy: false,
    rows: [],
    // 管理员：学院选择
    colleges: [],
    filteredColleges: [],
    collegeKeyword: '',
    needCollege: false,
    // 当前展开的项目与它的申请人池
    activeEventKey: '',
    activeEvent: null,
    /** 本院该项目已提交名单：面板只提示「先撤回」，不再给提交按钮 */
    activeClosed: false,
    applicants: [],
    picked: [],
    entries: [],
    memberCap: 1,
    /** 报名窗口是否还开着：关了就只展示名单，不再提示「可报名」 */
    registrationClosed: false,
    /** 学院部长与协管名单（管理员或本院在任部长可见） */
    leads: [],
    currentLeads: [],
    currentLead: null,
    leadRole: 'director',
    /** 授权范围勾选：支持「运动会」「石榴籽杯」「院级办赛」 */
    leadScopeMeet: true,
    leadScopeCup: true,
    leadScopeCollegeHost: false,
    /** 部长候选面板（可搜索）：actionSheet 最多 6 项，成员一多就选不到人 */
    leadOpen: false,
    leadKeyword: '',
    leadCandidates: [],
    /** 切换学院时记住原来的学院：取消切换要能回到它（没有则不给「取消」） */
    switchFromCollegeId: '',
    /** 部长双向确认交接 */
    transferOpen: false,
    outgoingTransfer: null,
    incomingTransfer: null,
    transferWarning: DIRECTOR_TRANSFER_WARNING,
  },

  onLoad(options = {}) {
    this.unloaded = false;
    this.update({
      schoolId: options.schoolId || session.getSchoolId() || 'muc',
      meetId: String(options.meetId || ''),
    });
    return this.reload();
  },

  onUnload() {
    this.unloaded = true;
    this.leadSeq = (this.leadSeq || 0) + 1;
    clearTimeout(this.leadTimer);
    this.leadTimer = null;
  },

  update(values) {
    updateMeetPage(this, values);
  },

  client() {
    return meet.forScope({ schoolId: this.data.schoolId, meetId: this.data.meetId });
  },

  /** 当前学院的过滤条件；管理员没选学院时不传，让服务端明确回报 */
  scopePayload() {
    return this.data.collegeId ? { collegeId: this.data.collegeId } : {};
  },

  async reload() {
    this.update({ loading: true, error: '' });
    try {
      const [board, entries] = await Promise.all([
        this.client().listMeetCollegeEvents(this.scopePayload()),
        this.client().listMeetEntries(this.scopePayload()),
      ]);
      const canManage = Boolean(board.canManage);
      const canManageAssistants = Boolean(board.canManageAssistants || canManage);
      const myLeadScopes = Array.isArray(board.myLeadScopes) ? board.myLeadScopes : [];
      const canProxy = Boolean(board.canProxy || board.byAdmin || canManage);
      const boardCollegeId = board.collegeId;
      // 只有校级管理员或本院在任部长可以拉取授权名单；一律按当前学院过滤，避免全校超 100 条截断
      const leads = (canManage || canManageAssistants)
        ? await this.client().listMeetCollegeLeads({ collegeId: boardCollegeId }).catch(() => ({ items: [] }))
        : { items: [] };
      const myLeadInfo = (!canManage && typeof this.client().getMyMeetCollegeLead === 'function')
        ? await this.client().getMyMeetCollegeLead({}).catch(() => null)
        : null;
      const leadRows = (leads.items || []).map((row) => ({
        ...row,
        leadRole: row.leadRole || 'director',
        leadRoleLabel: row.leadRoleLabel || (row.leadRole === 'assistant' ? '学院协管' : '学院体育部长'),
        scopes: Array.isArray(row.scopes) && row.scopes.length > 0 ? row.scopes : ['meet'],
        scopesText: scopeTextOfMeetLead(row.scopes),
      }));
      const currentLeads = leadRows.filter((row) => row.collegeId === boardCollegeId);
      const currentLead = (this.data.currentLead && currentLeads.find((row) => row.userId === this.data.currentLead.userId))
        || currentLeads[0] || null;
      const defaultRole = canManage ? (currentLead ? currentLead.leadRole : 'director') : 'assistant';
      const scopeList = currentLead ? currentLead.scopes : (canManage ? ['meet', 'cup'] : (myLeadScopes.length ? myLeadScopes : ['meet']));
      this.update({
        loading: false,
        needCollege: false,
        collegeId: boardCollegeId,
        collegeName: board.collegeName || this.nameOfCollege(boardCollegeId) || this.data.collegeName,
        byAdmin: Boolean(board.byAdmin),
        canManage,
        canManageAssistants,
        myLeadScopes,
        canProxy,
        rows: board.items,
        entries: entries.items,
        registrationClosed: Boolean(board.registration && !board.registration.open
          && board.meetStatus !== 'draft'),
        leads: leadRows,
        currentLeads,
        currentLead,
        leadRole: defaultRole,
        leadScopeMeet: scopeList.includes('meet'),
        leadScopeCup: scopeList.includes('cup'),
        leadScopeCollegeHost: scopeList.includes('college_host'),
        outgoingTransfer: (myLeadInfo && myLeadInfo.outgoingTransfer) || null,
        incomingTransfer: (myLeadInfo && myLeadInfo.incomingTransfer) || null,
      });
    } catch (err) {
      // 仅在尚未选院且服务端明确要求指定学院时，才弹出学院选择页；
      // 运动会已删除/未发布/网络错误等直接提示错误，不陷入选院死循环。
      const message = (err && err.message) || '加载失败';
      if (!this.data.collegeId && /请指定/.test(message)) {
        const colleges = await this.loadColleges();
        if (colleges.length > 0) {
          this.update({
            loading: false,
            colleges,
            filteredColleges: this.filterColleges(colleges, this.data.collegeKeyword),
            needCollege: true,
            error: '',
          });
          return;
        }
      }
      this.update({ loading: false, needCollege: false, rows: [], entries: [], error: message });
    }
  },

  async loadColleges() {
    try {
      const result = await this.client().listMeetColleges({});
      return result.items || [];
    } catch (err) {
      // 不是校管理员：没有全院列表，也不需要
      return [];
    }
  },

  filterColleges(colleges, keyword) {
    const needle = String(keyword || '').trim();
    if (!needle) return colleges;
    return colleges.filter((row) => String(row.name || '').includes(needle)
      || String(row.collegeId || '').includes(needle));
  },

  nameOfCollege(collegeId) {
    const found = (this.data.colleges || []).find((row) => row.collegeId === collegeId);
    return found ? found.name : '';
  },

  onCollegeKeyword(event) {
    const collegeKeyword = event.detail.value;
    this.update({
      collegeKeyword,
      filteredColleges: this.filterColleges(this.data.colleges, collegeKeyword),
    });
  },

  async onPickCollege(event) {
    const { collegeId } = event.currentTarget.dataset;
    if (!collegeId) return undefined;
    this.update({
      collegeId,
      collegeName: this.nameOfCollege(collegeId),
      needCollege: false,
      collegeKeyword: '',
      filteredColleges: this.data.colleges,
      activeEventKey: '',
      applicants: [],
      picked: [],
    });
    return this.reload();
  },

  /**
   * 已选学院后仍可换一个。
   *
   * 必须先取学院目录：`colleges` 原先只在 reload 的**失败分支**里才填，
   * 所以从「自己的学院」点切换会得到一个空列表 + 没有返回入口的死路。
   */
  async onChangeCollege() {
    const colleges = await this.loadColleges();
    this.update({
      needCollege: true,
      switchFromCollegeId: this.data.collegeId,
      collegeId: '',
      rows: [],
      entries: [],
      colleges,
      filteredColleges: this.filterColleges(colleges, this.data.collegeKeyword),
    });
    return undefined;
  },

  /** 放弃切换，回到原来的学院视图（没有原学院就什么也不做，留在选择页） */
  onCancelCollege() {
    const back = this.data.switchFromCollegeId;
    if (!back) return undefined;
    this.update({ needCollege: false, collegeKeyword: '', collegeId: back, switchFromCollegeId: '' });
    return this.reload();
  },

  /** 展开某个项目的选人面板 */
  async onOpenEvent(event) {
    const eventKey = event.currentTarget.dataset.eventKey;
    if (!eventKey) return undefined;
    if (this.data.activeEventKey === eventKey) {
      this.update({ activeEventKey: '', activeEvent: null, applicants: [], picked: [] });
      return undefined;
    }
    this.update({ busy: true, error: '', notice: '' });
    try {
      const pool = await this.client().getMeetApplicantPool({ eventKey, ...this.scopePayload() });
      const cap = this.capOf(pool.event);
      const picked = [];
      this.update({
        busy: false,
        activeEventKey: eventKey,
        activeEvent: pool.event,
        activeClosed: Boolean((this.data.rows.find((row) => row.eventKey === eventKey) || {}).closed),
        memberCap: cap,
        applicants: pool.items.map((row) => ({ ...row, checked: picked.includes(row.userId) })),
        picked,
      });
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '申请人加载失败' });
    }
  },

  /** 可选人数上限：人数不限时给一个宽松上限 */
  capOf(activeEvent) {
    const members = Number((activeEvent && activeEvent.members) || 0);
    if (members > 0) return members;
    return OPEN_MEMBER_CAP;
  },

  onToggleApplicant(event) {
    const userId = event.currentTarget.dataset.userId;
    const need = this.data.memberCap || 1;
    const picked = [...this.data.picked];
    const index = picked.indexOf(userId);
    if (index >= 0) picked.splice(index, 1);
    else if (picked.length < need) picked.push(userId);
    else return;

    this.update({
      picked,
      applicants: this.data.applicants.map((row) => ({ ...row, checked: picked.includes(row.userId) })),
    });
  },

  async onSubmitEntry() {
    if (this.data.busy) return undefined;
    const { activeEventKey, picked, activeEvent } = this.data;
    const members = Number((activeEvent && activeEvent.members) || 0);
    if (picked.length === 0) {
      this.update({ error: '请至少选择 1 人' });
      return undefined;
    }
    if (members > 0 && picked.length !== members) {
      this.update({ error: `该项目每组需 ${members} 人，当前选了 ${picked.length} 人` });
      return undefined;
    }
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().submitMeetCollegeEntry({ eventKey: activeEventKey, userIds: picked, ...this.scopePayload() });
      this.update({ busy: false, notice: '已提交，等待校级审核', activeEventKey: '', applicants: [], picked: [] });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '提交失败' });
      return undefined;
    }
  },

  async onWithdrawEntry(event) {
    if (this.data.busy) return undefined;
    const entryKey = event.currentTarget.dataset.entryKey;
    if (!entryKey) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().withdrawMeetCollegeEntry({ entryKey });
      this.update({ busy: false, notice: '已撤回' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '撤回失败' });
      return undefined;
    }
  },

  /**
   * 打开「任命学院部长」候选面板。
   *
   * 之前这条链路只有服务与演示种子，没有任何页面入口——真实环境里没人能成为
   * 学院部长，学院自主报名整条路不可达，只能靠管理员逐院代报。
   * 候选列表用院校成员接口（可搜索），与「指派裁判」同一套交互；
   * 不用 wx.showActionSheet：它最多 6 项，本校成员一多就选不到人。
   */
  async onAppointLead() {
    if (this.data.busy || (!this.data.canManage && !this.data.canManageAssistants)) return undefined;
    if (!this.data.collegeId) {
      this.update({ error: '请先选择学院' });
      return undefined;
    }
    if (this.data.leadOpen) {
      this.update({ leadOpen: false });
      return undefined;
    }
    this.update({ leadOpen: true, leadKeyword: '' });
    return this.loadLeadCandidates('');
  },

  async loadLeadCandidates(keyword) {
    const seq = this.leadSeq = (this.leadSeq || 0) + 1;
    try {
      const result = await this.client().listMeetJudgeCandidates({ keyword });
      if (this.unloaded || seq !== this.leadSeq) return undefined;
      // 只列**本学院**的在册成员：服务端要求部长是该学院成员，
      // 摆出别院的人只会让管理员点了才收到「不是本学院在册会员」。
      const collegeId = this.data.collegeId;
      const rows = (result.items || []).filter((row) => !collegeId || row.collegeId === collegeId);
      this.update({ leadCandidates: rows.slice(0, 20) });
    } catch (err) {
      if (this.unloaded || seq !== this.leadSeq) return undefined;
      this.update({ leadCandidates: [], error: (err && err.message) || '成员加载失败' });
    }
    return undefined;
  },

  onLeadKeyword(event) {
    const leadKeyword = event.detail.value;
    this.update({ leadKeyword });
    if (this.leadTimer) clearTimeout(this.leadTimer);
    this.leadTimer = setTimeout(() => {
      this.leadTimer = null;
      this.loadLeadCandidates(leadKeyword);
    }, 250);
  },

  onPickLead(event) {
    const userId = event.currentTarget.dataset.userId;
    if (userId) this.submitLead(userId);
  },

  onPickLeadRole(event) {
    if (!this.data.canManage) return;
    const role = event.currentTarget.dataset.role === 'assistant' ? 'assistant' : 'director';
    this.update({ leadRole: role });
  },

  onSelectLeadForEdit(event) {
    const userId = event.currentTarget.dataset.userId;
    const target = (this.data.currentLeads || []).find((r) => r.userId === userId);
    if (!target) return;
    const scopes = Array.isArray(target.scopes) && target.scopes.length > 0 ? target.scopes : ['meet'];
    this.update({
      currentLead: target,
      leadRole: this.data.canManage ? (target.leadRole || 'director') : 'assistant',
      leadScopeMeet: scopes.includes('meet'),
      leadScopeCup: scopes.includes('cup'),
      leadScopeCollegeHost: scopes.includes('college_host'),
    });
  },

  selectedLeadScopes() {
    const scopes = [];
    if (this.data.leadScopeMeet !== false) scopes.push('meet');
    if (this.data.leadScopeCup === true) scopes.push('cup');
    if (this.data.leadScopeCollegeHost === true) scopes.push('college_host');
    return scopes;
  },

  onToggleLeadScopeMeet() {
    this.update({ leadScopeMeet: !this.data.leadScopeMeet });
  },

  onToggleLeadScopeCup() {
    this.update({ leadScopeCup: !this.data.leadScopeCup });
  },

  onToggleLeadScopeCollegeHost() {
    this.update({ leadScopeCollegeHost: !this.data.leadScopeCollegeHost });
  },

  async onSaveLeadScopes() {
    if (this.data.busy || (!this.data.canManage && !this.data.canManageAssistants) || !this.data.currentLead) return undefined;
    return this.submitLead(this.data.currentLead.userId);
  },

  async submitLead(userId) {
    if (this.data.busy) return undefined;
    const scopes = this.selectedLeadScopes();
    if (scopes.length === 0) {
      this.update({ error: '请至少选择「运动会」「石榴籽杯」或「院级办赛」之一' });
      return undefined;
    }
    const leadRole = this.data.canManage ? (this.data.leadRole || 'director') : 'assistant';
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().grantMeetCollegeLead({ collegeId: this.data.collegeId, userId, leadRole, scopes });
      this.update({ busy: false, notice: '已保存学院授权' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '任命失败' });
      return undefined;
    }
  },

  async onRevokeLead(event) {
    const userId = (event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.userId)
      || (this.data.currentLead && this.data.currentLead.userId)
      || '';
    if (this.data.busy || (!this.data.canManage && !this.data.canManageAssistants) || !userId) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().revokeMeetCollegeLead({ collegeId: this.data.collegeId, userId });
      this.update({ busy: false, notice: '已撤销学院授权' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '撤销失败' });
      return undefined;
    }
  },

  confirmModal(title, content) {
    if (typeof wx === 'undefined' || typeof wx.showModal !== 'function') return Promise.resolve(true);
    return new Promise((resolve) => {
      wx.showModal({
        title,
        content,
        confirmText: '确认',
        cancelText: '取消',
        success: (res) => resolve(Boolean(res && res.confirm)),
        fail: () => resolve(false),
      });
    });
  },

  async onToggleTransfer() {
    if (this.data.busy || !this.data.canManageAssistants || this.data.canManage) return undefined;
    if (this.data.transferOpen) {
      this.update({ transferOpen: false });
      return undefined;
    }
    this.update({ transferOpen: true, leadOpen: false, leadKeyword: '' });
    return this.loadLeadCandidates('');
  },

  async onPickTransferTarget(event) {
    const toUserId = event.currentTarget.dataset.userId;
    if (!toUserId || this.data.busy) return undefined;
    const targetName = event.currentTarget.dataset.name || toUserId;
    const confirmed = await this.confirmModal(
      '确认发起部长交接',
      `拟将你的学院体育部长位置传给「${targetName}」。\n${DIRECTOR_TRANSFER_WARNING}`,
    );
    if (!confirmed || this.unloaded) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().requestMeetCollegeDirectorTransfer({
        collegeId: this.data.collegeId,
        toUserId,
        confirmed: true,
      });
      this.update({ busy: false, transferOpen: false, notice: '已发起部长交接，等待对方确认' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '发起交接失败' });
      return undefined;
    }
  },

  async onCancelTransfer() {
    const tr = this.data.outgoingTransfer;
    if (!tr || this.data.busy) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().cancelMeetCollegeDirectorTransfer({
        collegeId: tr.collegeId,
        toUserId: tr.toUserId,
      });
      this.update({ busy: false, outgoingTransfer: null, notice: '已撤回交接申请' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '撤回失败' });
      return undefined;
    }
  },

  async onAcceptTransfer() {
    const tr = this.data.incomingTransfer;
    if (!tr || this.data.busy) return undefined;
    const confirmed = await this.confirmModal(
      '确认接任学院体育部长',
      `${tr.fromName || tr.fromUserId} 邀请你接任「${tr.collegeName || tr.collegeId}」学院体育部长。\n${DIRECTOR_TRANSFER_WARNING}`,
    );
    if (!confirmed || this.unloaded) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().respondMeetCollegeDirectorTransfer({
        collegeId: tr.collegeId,
        decision: 'accept',
        confirmed: true,
      });
      this.update({ busy: false, incomingTransfer: null, notice: '已接任学院体育部长' });
      const app = typeof getApp === 'function' ? getApp() : null;
      if (app && typeof app.refreshSession === 'function') {
        await app.refreshSession().catch(() => {});
      }
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '接任失败' });
      return undefined;
    }
  },

  async onRejectTransfer() {
    const tr = this.data.incomingTransfer;
    if (!tr || this.data.busy) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().respondMeetCollegeDirectorTransfer({
        collegeId: tr.collegeId,
        decision: 'reject',
      });
      this.update({ busy: false, incomingTransfer: null, notice: '已拒绝接任邀请' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '操作失败' });
      return undefined;
    }
  },

  onOpenDetail() {
    return wx.navigateTo({ url: `/packageMeet/meet-detail/meet-detail?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}` });
  },
});
