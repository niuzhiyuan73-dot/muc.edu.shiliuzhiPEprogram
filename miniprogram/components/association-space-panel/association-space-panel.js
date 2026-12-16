/**
 * 协会空间面板（协会工作台内嵌页签）
 * ============================================================
 * 工作台顶层新增「协会空间」页签，排在第一且进入即默认展示。面板内含四个
 * 二级页签：分组 / 通知 / 训练 / 成员，默认展示「训练」（见规划 §3.1）。
 *
 * 【为什么二级也懒挂载】
 * 与顶层同理：一次全挂会同时取四份数据。只有切过去才挂，挂过的保持挂载，
 * 来回切不丢搜索词与滚动位置。
 *
 * 【本阶段落了什么】
 * P1 落「分组」「成员」；P2 落「通知」（发布 / 编辑 / 撤回 / 置顶，会员只读）；
 * P3 落「训练」（发布 / 筛选 / 报名 / 取消 / 名单管理）；P5 落「签到」：
 * 本人在窗口内提交 → 只到「待确认」，负责人确认后才计 1 分，并可退回 / 撤销
 * （见 training-points.js 与 association-training-service.js 的两步签到状态机）。
 *
 * 【取数一律绑定进入时的范围】
 * 学校取 school-session、协会取 association-scope，创建客户端时一次固定，
 * 之后的每个请求都用这把范围——不在异步等待期间再读全局状态（见 §9.4）。
 * ============================================================
 */

const identity = require('../../services/school-identity.js');
const space = require('../../services/association-space.js');
const { currentThemeClass } = require('../../services/branding.js');
const { ANNOUNCEMENT_CATEGORIES } = require('../../shared/utils/constants.js');
const { isMockNow } = require('../../services/runtime-mode.js');
const groupTab = require('./group-tab.js');
const memberTab = require('./member-tab.js');
const noticeTab = require('./notice-tab.js');
const trainingTab = require('./training-tab.js');
/** 二级页签定义。顺序即页面上的先后，默认落在「训练」 */
const SUB_TABS = [
  { key: 'group', label: '分组' },
  { key: 'notice', label: '通知' },
  { key: 'training', label: '训练' },
  { key: 'member', label: '成员' },
];
const DEFAULT_SUB = 'training';
const isKnownSub = (key) => SUB_TABS.some((def) => def.key === key);

const pad2 = (value) => String(value).padStart(2, '0');
Component({
  options: {
    // 组件默认样式隔离，app.wxss 里的 .card / .pool-tabs / .btn 等全局类进不来。
    // apply-shared 让全局与所在页面的样式渗入组件，本面板的样式仍不外泄。
    styleIsolation: 'apply-shared',
  },

  properties: {
    active: { type: Boolean, value: true, observer(active) {
      if (active) this.refreshOpenTrainingDetail();
      else this.clearTrainingDetailTimer();
    } },
  },

  data: {
    loading: true,
    /* 首屏加载失败：只有这种「整块取不到数」才替换整个面板 */
    loadError: '',
    /* 表单 / 写操作的就地错误：显示在页签下方，不动面板结构 */
    error: '',
    notice: '',
    themeClass: '',
    /** 顶栏：当前学校与协会，避免只显示「匹克球」分不清民大与北航 */
    spaceTitle: '协会空间',

    /* 无权限：协会空间只对本校在册会员与管理者开放。
       与 error 分开——这不是「加载失败」，而是一道明确的准入线，
       要给出说明与「去学校身份页」的去路，而不是一句报错把整块面板打白。 */
    noAccess: false,
    noAccessNote: '',
    /** 无权限时给一个去学校身份页办理身份的入口（本地与云端一致） */
    canGoIdentity: false,

    /** 二级页签：[{ key, label, active }] */
    subTabs: SUB_TABS.map((def) => ({ ...def, active: def.key === DEFAULT_SUB })),
    activeSub: DEFAULT_SUB,
    /** 挂载过的二级页签，默认只挂「训练」 */
    mountedSub: { group: false, notice: false, training: true, member: false },

    // ---------- 分组页签 ----------
    groups: [],
    canManage: false,
    groupBusy: false,
    // 建组 / 编辑表单（同一份 groupForm 两处复用）
    showCreate: false,
    groupForm: { name: '', description: '' },
    /** 正在编辑的小组 id；空串表示没有在编辑 */
    editingId: '',
    /** 编辑时自带的版本号，提交时回传以防覆盖他人改动 */
    editRevision: 0,
    /** 建组候选：本协会在册会员（脱敏 DTO），筛选后的一页 */
    roster: [],
    selectedMemberIds: [],
    /**
     * 已选成员的展示行（[{ userId, nickName }]）。
     * 搜索会把已选的人筛到结果之外，只靠候选列表看不出来；这一行始终列出已选的人，
     * 点一下就取消，省得为了取消一个人再把他搜出来。
     */
    selectedMembers: [],
    /** 建组选人的搜索词（与成员页签的 keyword 各管一摊，互不串） */
    groupKeyword: '',
    /** 建组选人正在取数（搜索 / 加载更多） */
    groupLoading: false,
    /** 建组选人还有下一页 */
    groupHasMore: false,
    /** 建组选人的游标；关键词变化时必须重置（排序档位依赖关键词） */
    groupCursor: '',
    /** 建组选人一行都没有时给的原因 */
    groupEmptyNote: '',
    /** 展开的名册：groupId -> { loading, members } */
    openGroupId: '',
    detailMembers: [],
    detailLoading: false,

    // ---------- 成员页签 ----------
    keyword: '',
    members: [],
    memberCursor: '',
    memberHasMore: false,
    memberLoading: false,
    memberError: '',
    searching: false,
    memberEmptyNote: '',

    // ---------- 通知页签 ----------
    notices: [],
    noticeLoading: false,
    noticeError: '',
    noticeCursor: '',
    noticeHasMore: false,
    /** 分类白名单（复用全局公告的分类，避免两处口径分叉） */
    noticeCategories: ANNOUNCEMENT_CATEGORIES.slice(),
    noticeCategoryIndex: 0,
    showNoticeCreate: false,
    noticeForm: { title: '', content: '', category: ANNOUNCEMENT_CATEGORIES[0], pinned: false },
    editingNoticeId: '',
    noticeEditRevision: 0,

    // ---------- 训练页签 ----------
    trainings: [],
    trainingLoading: false,
    trainingError: '',
    trainingCursor: '',
    trainingHasMore: false,
    /** 状态筛选：'' 表示全部 */
    trainingFilter: '',
    trainingFilters: [
      { key: '', label: '全部' },
      { key: 'open', label: '可报名' },
      { key: 'ongoing', label: '进行中' },
      { key: 'finished', label: '已结束' },
      { key: 'canceled', label: '已取消' },
    ],
    showTrainingCreate: false,
    trainingForm: {
      title: '', description: '', location: '',
      date: '', time: '', endDate: '', endTime: '', capacity: '',
      audienceMode: 'all',
    },
    /** 发布/编辑表单里勾选的小组 id（限组时使用） */
    trainingAudience: [],
    /** 限组候选：[{ groupId, name, picked }]，WXML 不能 indexOf，选中态须预先算好 */
    audienceGroups: [],
    editingTrainingId: '',
    trainingEditRevision: 0,
    /** 展开详情的训练 id 与详情 / 名单 */
    openTrainingId: '',
    trainingDetail: null,
    trainingDetailError: '',
    trainingRoster: [],
    trainingRosterCursor: '',
    trainingRosterLoading: false,
    trainingRosterError: '',
    trainingDetailLoading: false,
    trainingDetailRefreshing: false,
    trainingCheckInTime: '',
    /**
     * 退回 / 撤销需要写原因。WXML 不便弹输入框，于是在名单行下方就地展开一个
     * 原因输入。approvalAction = { userId, kind }：kind 为 'reject' | 'revoke'。
     */
    approvalAction: null,
    approvalReason: '',
  },

  lifetimes: {
    attached() {
      this.destroyed = false;
      this.loadSeq = 0;
      this.onLoad();
    },
    /**
     * 卸载时收掉搜索防抖的定时器。
     *
     * 组件被销毁后 `setData` 会告警（「setData 在已销毁的组件上调用」），而防抖
     * 定时器正好是「延迟 300ms 之后才 setData」——不清理就是一次必然发生的告警。
     * 同时把还在等待的那次输入 resolve 掉，避免调用方（含用例）一直挂着。
     */
    detached() {
      // 卸载后作废在途装载；否则 await 回来的 setData 会打到已销毁的组件上。
      // 二级页签各自有请求序号，这里一并推进：成员/训练/通知在途请求也不得回写。
      this.destroyed = true;
      this.loadSeq = (this.loadSeq || 0) + 1;
      this.rosterSeq = (this.rosterSeq || 0) + 1;
      this.groupSeq = (this.groupSeq || 0) + 1;
      this.groupDetailSeq = (this.groupDetailSeq || 0) + 1;
      this.trainingDetailSeq = (this.trainingDetailSeq || 0) + 1;
      this.memberSeq = (this.memberSeq || 0) + 1;
      this.trainingSeq = (this.trainingSeq || 0) + 1;
      this.noticeSeq = (this.noticeSeq || 0) + 1;
      this.cancelSearchTimers();
      this.clearTrainingDetailTimer();
    },
  },

  pageLifetimes: {
    show() {
      this.trainingPageHidden = false;
      if (typeof this.onShow === 'function') this.onShow();
    },
    hide() {
      this.trainingPageHidden = true;
      this.clearTrainingDetailTimer();
    },
  },

  methods: {
    onLoad() {
      return this.refresh();
    },

    /**
     * 从别的页签切回时重算：刚建/退的组会改变列表。
     * loaded 只在首屏落地后置真，避免 attached 后紧跟的 show 白刷一遍。
     */
    onShow() {
      if (!this.loaded || this.data.active === false) return undefined;
      return this.refresh().then(() => this.refreshOpenTrainingDetail());
    },

    onPullDownRefresh() {
      const active = this.data.activeSub || DEFAULT_SUB;
      if (active !== 'group') this.groupLoaded = false;
      if (active !== 'notice') this.noticeLoaded = false;
      if (active !== 'member') this.memberLoaded = false;
      if (active !== 'training') this.trainingLoaded = false;
      return this.refresh().then(() => this.refreshOpenTrainingDetail()).finally(() => wx.stopPullDownRefresh());
    },

    /** 组装当前范围（学校 + 协会），并固定成本次的客户端 */
    scopeKey() {
      const schoolId = require('../../services/school-session.js').getSchoolId();
      const association = require('../../services/association-scope.js').getAssociation();
      return { schoolId, association };
    },

    /**
     * 标题：学校 + 协会。演示协会名（北航匹克球）已带学校前缀，避免「北航·北航匹克球」。
     * @param {string} schoolName
     * @param {string} associationName
     */
    composeTitle(schoolName, associationName) {
      if (!schoolName) return associationName || '协会空间';
      const rest = associationName && associationName.startsWith(schoolName)
        ? associationName.slice(schoolName.length)
        : associationName;
      return rest ? `${schoolName}·${rest}` : schoolName;
    },

    /** 装载当前激活页签与学校标题（按需懒加载其余页签，首屏不再预拉无关名录与分组） */
    async refresh() {
      const seq = this.loadSeq = (this.loadSeq || 0) + 1;
      try {
        const scope = this.scopeKey();
        this.api = space.forScope(scope);
        this.scope = scope;

        const schoolNames = this._schoolNameById || (this._schoolNameById = {});
        const readSchoolName = async () => {
          if (Object.prototype.hasOwnProperty.call(schoolNames, scope.schoolId)) {
            return schoolNames[scope.schoolId];
          }
          let resolved = '';
          try {
            const directory = await identity.forSchoolIdentity(scope).getSchoolDirectory();
            if (this.destroyed || seq !== this.loadSeq) return '';
            const found = directory && directory.ok && (directory.schools || []).find((row) => row.schoolId === scope.schoolId);
            if (found) resolved = found.shortName || found.name || '';
          } catch (err) {
            if (this.destroyed || seq !== this.loadSeq) return '';
            console.error('[space] 学校目录读取失败', err);
          }
          // 演示简称只在 mock 数据源下兜底；云端模式读不到就留空，不拿演示数据冒充。
          resolved = resolved || (isMockNow()
            ? require('../../services/school-demo.js').schoolShortName(scope.schoolId) : '');
          schoolNames[scope.schoolId] = resolved;
          return resolved;
        };

        const activeSub = this.data.activeSub || DEFAULT_SUB;
        const fetchActive = () => {
          if (activeSub === 'group') return this.loadGroups();
          if (activeSub === 'notice') return this.loadNotices();
          if (activeSub === 'member') {
            this.memberLoaded = true;
            return this.loadMembers();
          }
          return this.loadTrainings();
        };

        const associationName = this.resolveAssociationName(scope.association);
        const [schoolName, mainOk] = await Promise.all([readSchoolName(), fetchActive()]);
        if (this.destroyed || seq !== this.loadSeq) return undefined;
        this.loaded = true;

        let deniedMsg = '';
        let fetchErr = '';
        if (!mainOk) {
          if (activeSub === 'group') {
            deniedMsg = this._groupDeniedMessage;
            fetchErr = this._groupFetchError;
          } else if (activeSub === 'notice') {
            deniedMsg = this._noticeDeniedMessage;
            fetchErr = this._noticeFetchError;
          } else if (activeSub === 'member') {
            deniedMsg = this._memberDeniedMessage;
            fetchErr = this._memberFetchError;
          } else {
            deniedMsg = this._trainingDeniedMessage;
            fetchErr = this._trainingFetchError;
          }
        }
        if (!mainOk && fetchErr && !deniedMsg) {
          throw new Error(fetchErr);
        }
        const denied = Boolean(!mainOk && deniedMsg);
        this.setData({
          loading: false,
          loadError: '',
          error: '',
          noAccess: denied,
          noAccessNote: denied ? deniedMsg : '',
          canGoIdentity: denied,
          spaceTitle: this.composeTitle(schoolName, associationName),
          themeClass: currentThemeClass(),
          ...(denied ? { canManage: false, groups: [], roster: [], trainings: [], notices: [], members: [] } : {}),
        });
        if (denied) return undefined;
        this.applyKeyword(this.data.keyword);
      } catch (err) {
        // 与成功分支同一道守卫：旧请求的失败也不能盖掉后一次成功的装载。
        if (this.destroyed || seq !== this.loadSeq) return undefined;
        console.error('[space] 加载失败', err);
        this.loaded = true;
        this.setData({ loading: false, loadError: err.message || '协会空间加载失败，请下拉重试',
          themeClass: currentThemeClass() });
        return undefined;
      }
    },

    /** 协会显示名：演示学校取演示名（带学校前缀），本校取注册表简称 */
    resolveAssociationName(association) {
      const schoolId = this.scope && this.scope.schoolId;
      const demo = isMockNow()
        ? require('../../services/school-demo.js').schoolAssociations(schoolId) : null;
      const found = demo && demo.find((item) => item.id === association);
      if (found) return found.name;
      return require('../../shared/utils/associations.js').getAssociation(association).shortName;
    },

    describeGroup(row) {
      return {
        groupId: row.groupId,
        name: row.name,
        description: row.description || '',
        status: row.status,
        archived: row.status === 'archived',
        cleanupPending: Boolean(row.cleanupPending),
        memberCount: row.memberCount || 0,
        revision: row.revision,
        joined: Boolean(row.joined),
        canReadRoster: row.canReadRoster === true,
      };
    },

    describeMember(row) {
      return {
        userId: row.userId,
        nickName: row.nickName || '',
        realName: row.realName || '',
        avatarUrl: row.avatarUrl || '',
        collegeName: row.collegeName || '',
        permissionLabel: row.permissionLabel || '',
        picked: false,
      };
    },

    /** 切二级页签。首次切到时挂上对应的栏目 */
    onSwitchSub(event) {
      const { sub } = event.currentTarget.dataset;
      if (!isKnownSub(sub) || sub === this.data.activeSub) return undefined;
      this.setData({
        activeSub: sub,
        subTabs: SUB_TABS.map((def) => ({ ...def, active: def.key === sub })),
        [`mountedSub.${sub}`]: true,
        // 上一个页签的表单错误不跟着漂到新页签
        error: '',
      });
      if (sub !== 'training') this.clearTrainingDetailTimer();
      // 分组 / 成员 / 通知首次展开时才拉第一页；挂过之后保留状态，来回切不重拉。
      if (sub === 'group' && !this.groupLoaded) return this.loadGroups();
      if (sub === 'member' && !this.memberLoaded) {
        this.memberLoaded = true;
        return this.loadMembers();
      }
      if (sub === 'notice' && !this.noticeLoaded) return this.loadNotices();
      if (sub === 'training') {
        return this.trainingLoaded ? this.refreshOpenTrainingDetail() : this.loadTrainings();
      }
      return undefined;
    },

    /**
     * 无权限时的去路：跳到「学校身份」页办理 / 查看本校身份。
     *
     * 协会空间是学校维度的会员功能，只对本校在册会员与管理者开放。
     * 当前身份若不是本校在册会员（例如在浏览外校），这不是故障，是准入线——
     * 但用户得知道该去哪儿把身份办妥，否则只会看到一句「没有权限」卡在原地。
     * 办妥后回到本页时，工作台的 show 生命周期会触发重刷。
     */
    onGoSchoolIdentity() {
      return wx.navigateTo({ url: '/packageMember/school-identity/school-identity' });
    },

    ...groupTab,
    ...memberTab,
    ...noticeTab,
    ...trainingTab,
    async writeSub(action, successText, reload) {
      if (this.destroyed || this.data.groupBusy) return false;
      this.setData({ groupBusy: true, error: '', notice: '' });
      try {
        const result = await action();
        if (this.destroyed) return false;
        if (!result || !result.ok) throw new Error((result && result.message) || '操作失败');
        const reloaded = reload ? await reload(result) : undefined;
        if (this.destroyed) return false;
        if (reloaded === false) throw new Error('已保存，但列表刷新失败，请下拉重试');
        this.setData({ groupBusy: false, notice: successText || '操作成功' });
        return true;
      } catch (err) {
        if (!this.destroyed) this.setData({ groupBusy: false, error: err.message || '操作失败，请重试' });
        return false;
      }
    },

    /**
     * 统一写操作：跑 action、拉起忙碌态、成功后重载首屏并给轻提示。
     * @param {Function} action 返回 Promise<{ok, message}>
     * @param {string} successText
     */
    write(action, successText) {
      return this.writeSub(action, successText, async () => {
        await this.refresh();
        if (this.data.loadError) throw new Error(this.data.loadError);
      });
    },
  },
});
