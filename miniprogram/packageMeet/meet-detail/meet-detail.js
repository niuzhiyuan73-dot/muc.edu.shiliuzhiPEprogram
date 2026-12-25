const { withDetailExperience } = require('../../templates/detail-experience');
/**
 * 运动会详情
 * ============================================================
 * 一个页面承载「基本信息 + 项目清单 + 按角色可见动作」，不新增一级标签（R02）。
 * 报名、赛程、总榜在后续批次往这里加区块，不另开栏目。
 *
 * 动作只在草稿期出现：发布报名之后改规则会影响已提交的报名（交接文档 §5.2）。
 * ============================================================
 */

const meet = require('../services/meet.js');
const { updateMeetPage } = require('../utils/meet-ui.js');
const session = require('../../services/school-session.js');
const { normalizeMeetInviteCode } = require('../../shared/utils/meet-scope.js');

function emptyTeamSheet() {
  return {
    visible: false,
    loading: false,
    error: '',
    mode: '',
    entryKey: '',
    inviteCode: '',
    eventKey: '',
    eventName: '',
    group: '',
    entryForm: '',
    expectedMembers: 0,
    unitId: '',
    unitName: '',
    status: '',
    captainId: '',
    isCaptain: false,
    joined: false,
    members: [],
  };
}

function entryStatusRank(status) {
  if (status === 'approved') return 4;
  if (status === 'pending_review') return 3;
  if (status === 'forming') return 2;
  if (status === 'rejected') return 1;
  return 0;
}

Page(withDetailExperience({
  data: {
    loading: true,
    error: '',
    notice: '',
    busy: false,
    schoolId: '',
    meetId: '',
    meet: null,
    events: [],
    canManage: false,
    isDraft: false,
    isRegistration: false,
    /** 报名窗口已关（届次还在报名期，但时间过了）：显示「报名已截止」而不是报名按钮 */
    registrationClosed: false,
    registrationUpcoming: false,
    /** 能不能进学院报名工作台：学院部长或管理员 */
    canLeadCollege: false,
    /** 院级运动会自助报名 */
    isCollegeSelfReg: false,
    canSelfRegister: false,
    hasMultiEvent: false,
    joinCodeInput: '',
    units: [],
    unitIndex: 0,
    /** 补报窗口面板（D27）：管理员在报名截止后临时开一段时间 */
    lateOpen: false,
    lateStartDate: '',
    lateStartTime: '08:00',
    lateEndDate: '',
    lateEndTime: '20:00',
    interests: [],
    myEntries: [],
    pendingEntries: [],
    openAt: '',
    closeAt: '',
    // 成绩不再平铺在页面底部：点哪个项目取哪个项目，弹层里看
    resultsError: '',
    resultPopup: { visible: false, eventKey: '', title: '', loading: false, error: '', rounds: [] },
    teamSheet: emptyTeamSheet(),
  },

  onLoad(options = {}) {
    this.unloaded = false;
    this.pendingJoinCode = normalizeMeetInviteCode(options.joinCode || '');
    const meetId = String(options.meetId || '');
    this.update({
      schoolId: options.schoolId || session.getSchoolId() || 'muc',
      meetId,
      openAt: this.today(),
      closeAt: this.daysLater(14),
    });
    return this.reload();
  },

  onHide() { this.needsRefresh = true; },

  onShow() {
    if (this.needsRefresh) { this.needsRefresh = false; return this.reload(); }
  },

  onUnload() {
    this.unloaded = true;
  },

  onPullDownRefresh() {
    const done = () => (typeof wx !== 'undefined' && wx.stopPullDownRefresh ? wx.stopPullDownRefresh() : null);
    return this.reload().then(done, done);
  },

  update(values) {
    updateMeetPage(this, values);
  },

  today() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  },

  daysLater(days) {
    const date = new Date(Date.now() + days * 86400000);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  },

  client() {
    return meet.forScope({ schoolId: this.data.schoolId, meetId: this.data.meetId });
  },

  async reload() {
    this.update({ loading: true, error: '' });
    // 成绩缓存与「已出成绩」索引都随整页刷新作废：可能刚发布了新成绩
    this.resultCache = new Map();
    this.resultIndexLoaded = false;
    try {
      const result = await this.client().getSportsMeet({ meetId: this.data.meetId });
      const canManage = Boolean(result.permissions && result.permissions.canManage);
      // 报名期 = 届次在报名中 **且** 时间窗口还开着；只判状态会让截止后仍显示报名按钮
      const windowState = result.meet.registration || null;
      const inWindow = windowState ? Boolean(windowState.open) : false;
      const isLate = Boolean(windowState && windowState.late);
      const isRegistration = (result.meet.status === 'registration' || isLate) && inWindow;
      const registrationUpcoming = Boolean(windowState?.upcoming);
      const registrationClosed = result.meet.status === 'registration' && !inWindow && !registrationUpcoming;
      const isCollegeSelfReg = Boolean(result.meet.level === 'college' && result.meet.registrationMode !== 'college_lead');
      const canSelfRegister = Boolean(result.permissions && result.permissions.canSelfRegister);
      const hasMultiEvent = (result.events || []).some((row) => row.entryForm !== 'single');
      this.update({
        loading: false,
        meet: result.meet,
        events: result.events,
        canManage,
        isDraft: result.meet.status === 'draft',
        isRegistration,
        registrationClosed, registrationUpcoming,
        canLeadCollege: Boolean(result.permissions && result.permissions.canLeadCollege),
        isCollegeSelfReg,
        canSelfRegister,
        hasMultiEvent,
      });
      const pendingTasks = [];
      if (isCollegeSelfReg && result.meet.unitMode === 'custom') {
        pendingTasks.push(this.loadMeetUnits());
      }
      if (result.meet.status !== 'draft') {
        pendingTasks.push(this.loadParticipation());
        // 报名期不可能有已发布成绩，跳过高成本的成绩元数据整表扫描。
        if (result.meet.status !== 'registration') pendingTasks.push(this.loadResultIndex());
      }
      if (pendingTasks.length > 0) {
        await Promise.all(pendingTasks);
      }
      if (this.pendingJoinCode && isCollegeSelfReg && isRegistration && canSelfRegister) {
        const joinCode = this.pendingJoinCode;
        this.pendingJoinCode = '';
        await this.openJoinByCode(joinCode);
      }
    } catch (err) {
      this.update({ loading: false, error: (err && err.message) || '加载失败' });
    }
  },

  /**
   * 只取「哪些项目已发布成绩」的元数据，给项目清单打「已出成绩」标记。
   *
   * 不在这里取行：一届最多 120 个项目组别，一次全取会把整届成绩都塞进页面，
   * 也就是原先「全部平铺在底部」的来源。行改成点开某项目时才取（D79 只认已发布）。
   */
  async loadResultIndex() {
    if (this.resultIndexLoaded) return undefined;
    try {
      const meta = await this.client().listMeetPublishedResults({ metadataOnly: true });
      this.resultIndex = new Set((meta.items || []).map((row) => row.eventKey));
      this.resultIndexLoaded = true;
      this.update({
        resultsError: '',
        events: this.data.events.map((row) => ({ ...row, hasResult: this.resultIndex.has(row.eventKey) })),
      });
    } catch (err) {
      this.update({ resultsError: (err && err.message) || '成绩状态加载失败' });
    }
    return undefined;
  },

  groupLabelOf(group) {
    return group === 'male' ? '男子' : group === 'female' ? '女子' : '混合';
  },

  /** 点项目：弹层只看这一个项目的成绩（同项目再次点开命中缓存） */
  onOpenEventResult(event) {
    if (this.data.isDraft || (this.data.meet && this.data.meet.status === 'registration')) return undefined;
    const eventKey = event.currentTarget.dataset.eventKey;
    if (!eventKey) return undefined;
    const row = this.data.events.find((item) => item.eventKey === eventKey) || null;
    const cached = this.resultCache && this.resultCache.get(eventKey);
    this.update({
      resultPopup: {
        visible: true,
        eventKey,
        title: row ? `${row.name} · ${this.groupLabelOf(row.group)}` : '',
        loading: !cached,
        error: '',
        rounds: cached ? cached : [],
      },
    });
    if (cached) return undefined;
    return this.fetchEventResult(eventKey);
  },

  async fetchEventResult(eventKey) {
    const isStale = () => !this.data.resultPopup.visible || this.data.resultPopup.eventKey !== eventKey;
    try {
      const result = await this.client().getPublishedResults({ eventKey });
      const rounds = this.decorateRounds(result.rounds || []);
      this.resultCache = this.resultCache || new Map();
      this.resultCache.set(eventKey, rounds);
      // 连着点两个项目时，慢的那个响应不能盖掉后来的（按 eventKey 判活）
      if (isStale()) return undefined;
      this.update({ resultPopup: { ...this.data.resultPopup, loading: false, error: '', rounds } });
    } catch (err) {
      if (isStale()) return undefined;
      this.update({
        resultPopup: { ...this.data.resultPopup, loading: false, error: (err && err.message) || '成绩加载失败' },
      });
    }
    return undefined;
  },

  /**
   * 弹层里的场次整理：名次升序 + 同名场次补序号。
   *
   * 两个已知的接口口径差异，都在展示层收口：
   *   · `getPublishedResults` 的行**不按名次排**（只有列表接口排），这里补；
   *   · 预赛各组的 `roundLabel` 都叫「预赛」（advance-service 的 labelOf 只按轮次，
   *     不带组号），一次弹层里会出现两个「预赛」。同名场次按出现顺序补「第 N 场」。
   */
  decorateRounds(rounds) {
    const labelCount = new Map();
    for (const round of rounds) {
      const label = round.roundLabel || '';
      labelCount.set(label, (labelCount.get(label) || 0) + 1);
    }
    const seen = new Map();
    return rounds.map((round) => {
      const label = round.roundLabel || '';
      const total = labelCount.get(label) || 0;
      let displayLabel = label;
      if (total > 1) {
        const nth = (seen.get(label) || 0) + 1;
        seen.set(label, nth);
        displayLabel = `${label}（第 ${nth} 场）`;
      }
      return {
        ...round,
        roundLabel: displayLabel,
        items: (round.items || []).slice()
          .sort((a, b) => (Number(a.rank) || 99) - (Number(b.rank) || 99)),
      };
    });
  },

  onRetryEventResult() {
    const { eventKey } = this.data.resultPopup;
    if (!eventKey) return undefined;
    this.update({ resultPopup: { ...this.data.resultPopup, loading: true, error: '' } });
    return this.fetchEventResult(eventKey);
  },

  onCloseResult() {
    this.update({
      resultPopup: { visible: false, eventKey: '', title: '', loading: false, error: '', rounds: [] },
    });
  },

  /** 弹层内部点击不关闭（遮罩才关闭） */
  onStopBubble() { return undefined; },

  async onFinish() {
    if (this.data.busy) return;
    this.update({ busy: true });
    try {
      const registrationProtected = Boolean(this.data.meet?.registration?.protected);
      const confirmed = await this.confirmRemoval('结束运动会', registrationProtected
        ? '报名尚未截止。继续将立即关闭报名并结束整届运动会，确定继续？'
        : '结束后将关闭报名与排期，确定结束整届运动会？');
      if (!confirmed) return;
      await this.client().finishSportsMeet({ confirmCloseRegistration: registrationProtected });
      await this.reload();
      this.update({ notice: '运动会已结束' });
    } catch (err) {
      this.update({ error: err.message || '结束失败' });
    } finally { this.update({ busy: false }); }
  },

  async loadMeetUnits() {
    try {
      const res = await this.client().listMeetUnits({});
      this.update({ units: (res && res.units) || [], unitIndex: 0 });
    } catch (_err) {
      this.update({ units: [] });
    }
  },

  onUnitChange(event) {
    this.update({ unitIndex: Number(event.detail.value) || 0 });
  },

  /** 报名期：我的意向/入选状态 + 管理员视角的待审队列 */
  async loadParticipation() {
    try {
      const mine = await this.client().getMyMeetParticipation({});
      // 把「我在这个项目上的状态」贴到项目行上：WXML 不能查表，只能读字段
      const byEvent = new Map(mine.interests.map((row) => [row.eventKey, row.status]));
      const bestByEvent = new Map();
      for (const entry of mine.entries || []) {
        const previous = bestByEvent.get(entry.eventKey);
        if (!previous || entryStatusRank(entry.status) > entryStatusRank(previous.status)) {
          bestByEvent.set(entry.eventKey, entry);
        }
      }
      this.update({
        interests: mine.interests,
        myEntries: mine.entries,
        events: this.data.events.map((row) => {
          const best = bestByEvent.get(row.eventKey) || null;
          return {
            ...row,
            myInterestStatus: byEvent.get(row.eventKey) || '',
            myEntryStatus: best ? best.status : '',
            myEntryKey: best ? (best.entryKey || '') : '',
            myEntrySelfRegistered: Boolean(best && best.selfRegistered),
            myEntryIsCaptain: Boolean(best && best.isCaptain),
            myEntryInviteCode: best ? (best.inviteCode || '') : '',
            myEntryMembers: best ? (Number(best.members) || 0) : 0,
            myEntryExpected: best ? (Number(best.expectedMembers) || 0) : 0,
            myEntryTeam: best,
          };
        }),
      });
    } catch (err) {
      // 未提交过意向也会走到这里（服务端返回空列表），失败不影响主信息
      this.update({ interests: [], myEntries: [] });
    }
    if (!this.data.canManage || this.data.meet?.status === 'finished') return;
    await this.loadPendingEntries();
  },

  async loadPendingEntries() {
    try {
      const all = await this.client().listMeetEntries({});
      this.update({ pendingEntries: all.items.filter((row) => row.status === 'pending_review') });
    } catch (err) {
      this.update({ pendingEntries: [] });
    }
  },

  /** 学生在院级运动会自助报名（直报即过 / 自报待审） */
  async onSelfEntry(event) {
    if (this.data.busy) return undefined;
    const eventKey = event.currentTarget.dataset.eventKey;
    if (!eventKey) return undefined;
    const unit = this.data.meet && this.data.meet.unitMode === 'custom'
      ? (this.data.units[this.data.unitIndex] || null)
      : null;
    if (this.data.meet && this.data.meet.unitMode === 'custom' && !unit) {
      this.update({ error: '请先选择所属班级/分队' });
      return undefined;
    }
    this.update({ busy: true, error: '', notice: '' });
    try {
      const res = await this.client().submitMeetSelfEntry({
        eventKey,
        unitId: unit ? unit.unitId : '',
      });
      this.update({
        busy: false,
        notice: res && res.directApproved ? '报名成功' : '已提交报名，等待主办方审核',
      });
      return this.loadParticipation();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '报名失败' });
      return undefined;
    }
  },

  async onWithdrawSelfEntry(event) {
    if (this.data.busy) return undefined;
    const entryKey = event.currentTarget.dataset.entryKey;
    if (!entryKey) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().withdrawMeetSelfEntry({ entryKey });
      this.update({ busy: false, notice: '已撤回报名' });
      return this.loadParticipation();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '撤回失败' });
      return undefined;
    }
  },

  /** 学生在院级运动会发起多人/接力自助组队 */
  async onCreateTeam(event) {
    if (this.data.busy) return undefined;
    const eventKey = event.currentTarget.dataset.eventKey;
    if (!eventKey) return undefined;
    const unit = this.data.meet && this.data.meet.unitMode === 'custom'
      ? (this.data.units[this.data.unitIndex] || null)
      : null;
    if (this.data.meet && this.data.meet.unitMode === 'custom' && !unit) {
      this.update({ error: '请先选择所属班级/分队' });
      return undefined;
    }
    this.update({ busy: true, error: '', notice: '' });
    try {
      const res = await this.client().createMeetSelfTeam({
        eventKey,
        unitId: unit ? unit.unitId : '',
      });
      this.update({
        busy: false,
        notice: '已创建组队，转发给队友或分享组队码即可凑齐报名',
        teamSheet: {
          ...emptyTeamSheet(),
          ...(res && res.team ? res.team : {}),
          visible: true,
          mode: 'manage',
        },
      });
      return this.loadParticipation();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '发起组队失败' });
      return undefined;
    }
  },

  onJoinCodeInput(event) {
    const raw = String((event.detail && event.detail.value) || '').toUpperCase().slice(0, 6);
    this.update({ joinCodeInput: raw });
  },

  onLookupJoinCode() {
    const code = normalizeMeetInviteCode(this.data.joinCodeInput);
    if (!code) {
      this.update({ error: '请输入有效的 6 位组队码' });
      return undefined;
    }
    return this.openJoinByCode(code);
  },

  async openJoinByCode(inviteCode) {
    const code = normalizeMeetInviteCode(inviteCode);
    if (!code) return undefined;
    const seq = this.teamSheetSeq = (this.teamSheetSeq || 0) + 1;
    this.update({
      teamSheet: {
        ...emptyTeamSheet(),
        visible: true,
        loading: true,
        mode: 'join',
        inviteCode: code,
      },
    });
    try {
      const res = await this.client().getMeetSelfTeam({ inviteCode: code });
      if (this.unloaded || seq !== this.teamSheetSeq) return undefined;
      const team = res && res.team;
      this.update({
        teamSheet: {
          ...emptyTeamSheet(),
          ...(team || {}),
          visible: true,
          loading: false,
          mode: team && team.joined ? 'manage' : 'join',
        },
      });
    } catch (err) {
      if (this.unloaded || seq !== this.teamSheetSeq) return undefined;
      this.update({
        teamSheet: {
          ...this.data.teamSheet,
          loading: false,
          error: (err && err.message) || '组队信息加载失败',
        },
      });
    }
    return undefined;
  },

  async onOpenTeamSheet(event) {
    const eventKey = event.currentTarget.dataset.eventKey;
    const row = (this.data.events || []).find((item) => item.eventKey === eventKey);
    const entry = row && row.myEntryTeam;
    if (!entry) return undefined;
    const members = (entry.userIds || []).map((uid, idx) => ({
      userId: uid,
      name: (entry.memberNames && entry.memberNames[idx]) || '同学',
      isCaptain: uid === entry.captainId,
    }));
    const sheet = {
      ...emptyTeamSheet(),
      visible: true,
      mode: 'manage',
      entryKey: entry.entryKey || '',
      inviteCode: entry.inviteCode || '',
      eventKey: entry.eventKey || eventKey,
      eventName: entry.name || row.name || '',
      group: entry.group || row.group || '',
      entryForm: entry.entryForm || row.entryForm || 'group',
      expectedMembers: Number(entry.expectedMembers !== undefined ? entry.expectedMembers : row.members) || 0,
      unitId: entry.unitId || '',
      unitName: entry.unitName || '',
      status: entry.status || '',
      captainId: entry.captainId || '',
      isCaptain: Boolean(entry.isCaptain),
      joined: true,
      members,
    };
    this.update({ teamSheet: sheet });
    if (sheet.status === 'forming' && sheet.inviteCode) {
      const seq = this.teamSheetSeq = (this.teamSheetSeq || 0) + 1;
      try {
        const res = await this.client().getMeetSelfTeam({ inviteCode: sheet.inviteCode });
        if (this.unloaded || seq !== this.teamSheetSeq) return undefined;
        if (res && res.team) {
          this.update({
            teamSheet: { ...emptyTeamSheet(), ...res.team, visible: true, mode: 'manage' },
          });
        }
      } catch (_err) {
        // 已有本地快照，静默忽略后台刷新失败
      }
    }
    return undefined;
  },

  onCloseTeamSheet() {
    this.teamSheetSeq = (this.teamSheetSeq || 0) + 1;
    this.update({ teamSheet: emptyTeamSheet() });
  },

  onCopyInviteCode() {
    const code = this.data.teamSheet && this.data.teamSheet.inviteCode;
    if (!code) return undefined;
    if (typeof wx !== 'undefined' && wx.setClipboardData) {
      wx.setClipboardData({
        data: code,
        success: () => {
          if (wx.showToast) wx.showToast({ title: '组队码已复制', icon: 'success' });
        },
      });
    }
    return undefined;
  },

  async onJoinTeam() {
    const sheet = this.data.teamSheet;
    if (this.data.busy || !sheet || !sheet.inviteCode) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      const res = await this.client().joinMeetSelfTeam({ inviteCode: sheet.inviteCode });
      if (res && res.finalized) {
        this.update({
          busy: false,
          joinCodeInput: '',
          teamSheet: emptyTeamSheet(),
          notice: res.directApproved ? '人数已齐，报名成功' : '人数已齐，已提交待审核',
        });
        return this.loadParticipation();
      }
      this.update({ busy: false, joinCodeInput: '', notice: '已加入队伍' });
      await this.loadParticipation();
      return this.openJoinByCode(sheet.inviteCode);
    } catch (err) {
      this.update({
        busy: false,
        teamSheet: { ...this.data.teamSheet, error: (err && err.message) || '加入失败' },
      });
      return undefined;
    }
  },

  async onConfirmTeam() {
    const sheet = this.data.teamSheet;
    if (this.data.busy || !sheet || !sheet.inviteCode) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      const res = await this.client().confirmMeetSelfTeam({ inviteCode: sheet.inviteCode });
      this.update({
        busy: false,
        teamSheet: emptyTeamSheet(),
        notice: res && res.directApproved ? '队伍报名成功' : '队伍已提交，等待主办方审核',
      });
      return this.loadParticipation();
    } catch (err) {
      this.update({
        busy: false,
        teamSheet: { ...this.data.teamSheet, error: (err && err.message) || '提交失败' },
      });
      return undefined;
    }
  },

  async onLeaveOrWithdrawTeam() {
    const sheet = this.data.teamSheet;
    if (this.data.busy || !sheet || !sheet.entryKey) return undefined;
    const isForming = sheet.status === 'forming';
    const title = isForming
      ? (sheet.isCaptain ? '解散组队' : '退出组队')
      : '撤回整队报名';
    const content = isForming
      ? (sheet.isCaptain ? '解散后队友需重新组队，确定解散？' : '退出后不占用任何名额，确定退出？')
      : '撤回后整支队伍将取消报名，确定继续？';
    const confirmed = await this.confirmRemoval(title, content);
    if (!confirmed) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().withdrawMeetSelfEntry({ entryKey: sheet.entryKey });
      this.update({
        busy: false,
        teamSheet: emptyTeamSheet(),
        notice: isForming ? (sheet.isCaptain ? '已解散组队' : '已退出组队') : '已撤回整队报名',
      });
      return this.loadParticipation();
    } catch (err) {
      this.update({
        busy: false,
        teamSheet: { ...this.data.teamSheet, error: (err && err.message) || '操作失败' },
      });
      return undefined;
    }
  },

  onShareAppMessage() {
    const sheet = this.data.teamSheet;
    const basePath = `/packageMeet/meet-detail/meet-detail?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}`;
    if (sheet && sheet.visible && sheet.inviteCode && sheet.status === 'forming') {
      return {
        title: `邀请你加入「${sheet.eventName}」组队（码：${sheet.inviteCode}）`,
        path: `${basePath}&joinCode=${encodeURIComponent(sheet.inviteCode)}`,
      };
    }
    return {
      title: (this.data.meet && this.data.meet.name) || '运动会详情',
      path: basePath,
    };
  },

  /** 学生提交参赛意向（不占正式名额，D10） */
  async onInterest(event) {
    if (this.data.busy) return undefined;
    const eventKey = event.currentTarget.dataset.eventKey;
    if (!eventKey) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().submitMeetInterest({ eventKey });
      this.update({ busy: false, notice: '已提交参赛意向，等待学院选拔' });
      return this.loadParticipation();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '提交失败' });
      return undefined;
    }
  },

  async onWithdrawInterest(event) {
    if (this.data.busy) return undefined;
    const eventKey = event.currentTarget.dataset.eventKey;
    if (!eventKey) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().withdrawMeetInterest({ eventKey });
      this.update({ busy: false, notice: '已撤回意向' });
      return this.loadParticipation();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '撤回失败' });
      return undefined;
    }
  },

  /** 管理员审核（B6 可自审：代报后本人审核也允许） */
  async onReview(event) {
    if (this.data.busy) return undefined;
    const { entryKey, decision } = event.currentTarget.dataset;
    if (!entryKey || !decision) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().reviewMeetEntry({ entryKey, decision });
      this.update({ busy: false, notice: decision === 'approve' ? '已通过' : '已驳回' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '审核失败' });
      return undefined;
    }
  },

  /** 学院总榜与我的荣誉（B8） */
  onOpenStanding() {
    return wx.navigateTo({ url: `/packageMeet/meet-standing/meet-standing?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}` });
  },

  /** 赛程编排（管理员） */
  onOpenSchedule() {
    return wx.navigateTo({ url: `/packageMeet/meet-schedule/meet-schedule?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}` });
  },

  /** 录分与发布（管理员/裁判） */
  onOpenScore() {
    return wx.navigateTo({ url: `/packageMeet/meet-score/meet-score?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}` });
  },

  /** 学院部长入口 */
  onOpenCollege() {
    return wx.navigateTo({ url: `/packageMeet/meet-college/meet-college?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}` });
  },

  /** 编辑草稿基本信息：复用创建向导的第一步（带 meetId 时预填并改为更新） */
  onOpenBasic() {
    return wx.navigateTo({ url: `/packageMeet/meet-setup/meet-setup?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}&step=1` });
  },

  /** 展开/收起补报窗口面板 */
  onToggleLate() {
    const now = new Date();
    const date = (offset) => {
      const d = new Date(now.getTime() + offset * 86400000);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    this.update({
      lateOpen: !this.data.lateOpen,
      lateStartDate: this.data.lateStartDate || date(0),
      lateEndDate: this.data.lateEndDate || date(1),
    });
  },

  onLateDate(event) {
    const field = event.currentTarget.dataset.field;
    if (field) this.update({ [field]: event.detail.value });
  },

  onLateTime(event) {
    const field = event.currentTarget.dataset.field;
    if (field) this.update({ [field]: event.detail.value });
  },

  /** 开补报窗口：仍由学院部长提交名单，这里只放开时间 */
  async onSubmitLateWindow() {
    if (this.data.busy) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().openMeetLateWindow({
        openAt: `${this.data.lateStartDate}T${this.data.lateStartTime}`,
        closeAt: `${this.data.lateEndDate}T${this.data.lateEndTime}`,
      });
      this.update({ busy: false, lateOpen: false, notice: '补报窗口已开放' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '开放失败' });
      return undefined;
    }
  },

  onOpenSetup() {
    return wx.navigateTo({ url: `/packageMeet/meet-setup/meet-setup?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}` });
  },

  onOpenAtChange(event) {
    this.update({ openAt: event.detail.value });
  },

  onCloseAtChange(event) {
    this.update({ closeAt: event.detail.value });
  },

  /** 发布报名：必须已有项目（R04），窗口由服务端再校验一次 */
  async onPublish() {
    if (this.data.busy) return undefined;
    this.update({ busy: true, error: '', notice: '' });
    try {
      await this.client().publishMeetRegistration({
        openAt: `${this.data.openAt}T00:00`,
        closeAt: `${this.data.closeAt}T23:59`,
      });
      this.update({ busy: false, notice: '报名已发布' });
      return this.reload();
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '发布失败' });
    }
  },

  async onCancelEvent(event) {
    const { eventKey } = event.currentTarget.dataset;
    if (!eventKey || this.data.busy || !this.data.canManage) return;
    this.update({ busy: true, error: '' });
    try {
      const confirmed = await this.confirmRemoval('取消项目', '项目将退出赛程，已发布成绩、学院分和个人荣誉将撤下。');
      if (!confirmed) return;
      await this.client().removeMeetEvent({ eventKey });
      await this.reload();
      this.update({ notice: '已取消项目' });
    } catch (error) {
      this.update({ error: error.message || '取消项目失败' });
    } finally {
      this.update({ busy: false });
    }
  },

  confirmRemoval(title, content) {
    return typeof wx !== 'undefined' && wx.showModal
      ? new Promise(resolve => wx.showModal({
        title, content, success: result => resolve(Boolean(result.confirm)),
        fail: () => resolve(false),
      })) : Promise.resolve(true);
  },

  async onDelete() {
    if (this.data.busy) return undefined;
    this.update({ busy: true, error: '' });
    try {
      const isDraft = this.data.isDraft;
      const confirmed = await this.confirmRemoval(isDraft ? '删除草稿' : '删除运动会',
        isDraft ? '删除后该届不再出现在列表里，确定继续？' : '删除后将撤下整届赛程、成绩、学院总榜及个人荣誉，确定继续？');
      if (!confirmed) {
        this.update({ busy: false });
        return;
      }
      await this.client().deleteSportsMeet({});
      this.update({ busy: false });
      return wx.navigateBack({ delta: 1 });
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || '删除失败' });
    }
  },
}, 'meet', 'reload'));
