/**
 * 发起运动会 / 继续配置项目（两段向导）
 * ============================================================
 * 两种进入方式：
 *   · 不带 meetId：新发起。第一步填基本信息并建草稿，第二步选项目。
 *   · 带 meetId：继续配置已有草稿，直接进第二步，并**回填已配置的项目**。
 *
 * 【勾选即保存】
 * 早先的写法是「先改一堆，最后点保存项目统一提交」。中途退出、切页面，或者
 * 某一项被服务端拒绝，用户看到的就是「我明明选了，草稿里却没有」。
 * 现在每次勾选/取消/改人数都立刻写库：勾上就 configureMeetEvent，取消就
 * removeMeetEvent。草稿状态永远等于屏幕上的状态，不需要用户记得点保存。
 *
 * 【为什么人数与限额可以是 0（不限）】
 * 入场式展示这类项目，各院上场人数与队数由学院自己定，系统只关心「有没有报」。
 * 0 在服务端表示「不限」，页面显示成「不限」而不是「0 人」。
 *
 * 【赛制与轮次用分段选择，不是一个按钮】
 * 原来单个 chip 显示「直接决赛」，点一下才知道是切换，也看不出还有别的选项。
 * 现在明确列出全部可选值：数值型「直接决赛 / 预赛+决赛」，胜负型
 * 「单败淘汰 / 循环赛 / 小组+淘汰」；选中项高亮，未选项一眼可见。
 * ============================================================
 */

const meet = require('../services/meet.js');
const { updateMeetPage } = require('../utils/meet-ui.js');
const session = require('../../services/school-session.js');
const { meetEventKey, MEET_ENTRY_MAX_MEMBERS } = require('../../shared/utils/meet-scope.js');

const GROUP_LABEL = { male: '男子', female: '女子', mixed: '混合' };
const GROUP_ORDER = ['male', 'female', 'mixed'];
const LEVEL_OPTIONS = [
  { value: 'school', label: '校级运动会' },
  { value: 'college', label: '院级运动会' },
];
const REG_MODE_OPTIONS = [
  { value: 'self_direct', label: '学生直报（即报即过）' },
  { value: 'self_review', label: '学生自报（需审核）' },
  { value: 'college_lead', label: '学院统报选拔' },
];
const UNIT_MODE_OPTIONS = [
  { value: 'custom', label: '自定义班级 / 分队' },
  { value: 'none', label: '不分单位（仅个人/本院）' },
];
const VISIBILITY_OPTIONS = [
  { value: 'school', label: '全校可见' },
  { value: 'college_only', label: '仅主办学院可见' },
];

/** 限额单位：单人按人、团体按队、多人协作按组（4.2） */
function unitOf(entryForm) {
  if (entryForm === 'single') return '人';
  if (entryForm === 'team') return '队';
  return '组';
}

/** 自助报名 + 自定义班级/分队：多人/接力项目没有统一编报入口，只允许单人项目 */
function multiBlocked(data) {
  return Boolean(data && data.level === 'college'
    && data.registrationMode !== 'college_lead' && data.unitMode === 'custom');
}

/** 给每个模板算出可勾选组别，并标出当前是否已选（WXML 只能读数据，不能调方法） */
function decorateTemplates(templates, picked, blocked = false) {
  const chosen = new Set(picked.map((row) => row.key));
  return templates.map((item) => ({
    ...item,
    disabled: Boolean(blocked && item.entryForm !== 'single'),
    groupOptions: GROUP_ORDER
      .filter((group) => item.recommendedGroups.includes(group))
      .map((group) => ({
        group,
        label: GROUP_LABEL[group],
        picked: chosen.has(`${item.templateId}|${group}`),
      })),
  }));
}

/** 按模板与参赛形态给出默认限额（与 meet-service 的默认值同源） */
function defaultLimit(template) {
  return template.entryForm === 'single' || template.entryForm === 'group' ? 3 : 1;
}

Page({
  data: {
    loading: true,
    error: '',
    notice: '',
    busy: false,
    schoolId: '',
    meetId: '',
    isContinue: false,
    /** 带 meetId 且 step=1 进入：改草稿基本信息，保存走 updateMeetDraft */
    editBasics: false,
    step: 1,

    // 基本信息
    name: '',
    year: '',
    startDate: '',
    endDate: '',
    location: '',
    // 院级运动会选项
    canChooseLevel: true,
    levelOptions: LEVEL_OPTIONS,
    level: 'school',
    levelIndex: 0,
    hostCollegeId: '',
    colleges: [],
    collegeIndex: -1,
    regModeOptions: REG_MODE_OPTIONS,
    regModeIndex: 0,
    registrationMode: 'self_direct',
    unitModeOptions: UNIT_MODE_OPTIONS,
    unitModeIndex: 0,
    unitMode: 'custom',
    visibilityOptions: VISIBILITY_OPTIONS,
    visibilityIndex: 0,
    visibility: 'school',
    unitInput: '',
    units: [],

    // 项目选择
    keyword: '',
    categories: [],
    activeCategory: '',
    templates: [],
    picked: [],
    pickedCount: 0,
    savingKey: '',
  },

  onLoad(options = {}) {
    this.unloaded = false;
    this.pendingPicked = null;
    this.pickedTouched = false;
    this.saveQueues = {};
    this.inputTimers = {};
    this.removingKeys = new Set();
    this.templatesSeq = 0;
    this.configuredPromise = null;
    this.configuredFailed = false;
    this.configuredErrorShown = false;
    const meetId = String(options.meetId || '');
    // 带 step=1 进入 = 改草稿基本信息（详情页「编辑基本信息」）：仍从第一步开始，
    // 但保存时走 updateMeetDraft 而不是 createSportsMeet。
    const editBasics = String(options.step || '') === '1';
    const now = new Date();
    const presetLevel = options.level === 'college' ? 'college' : 'school';
    const presetHostCollegeId = String(options.hostCollegeId || '').trim();
    this.update({
      schoolId: options.schoolId || session.getSchoolId() || 'muc',
      meetId,
      isContinue: Boolean(meetId),
      editBasics: Boolean(meetId) && editBasics,
      step: meetId && !editBasics ? 2 : 1,
      year: String(now.getFullYear()),
      startDate: this.dateAfter(30),
      endDate: this.dateAfter(31),
      level: presetLevel,
      levelIndex: presetLevel === 'college' ? 1 : 0,
      hostCollegeId: presetHostCollegeId,
      canChooseLevel: !presetHostCollegeId,
    });
    return (meetId && editBasics ? this.loadMeetBasics(meetId) : (!meetId ? this.loadHostCapabilities(presetHostCollegeId) : Promise.resolve()))
      .then(() => this.loadTemplates());
  },

  async loadHostCapabilities(presetHostCollegeId) {
    try {
      const api = meet.forScope({ schoolId: this.data.schoolId });
      const res = await api.listSportsMeets({ limit: 1 });
      const canManageSchool = Boolean(res.permissions && res.permissions.canManage);
      const canHostCollegeId = (res.permissions && res.permissions.canHostCollegeId) || '';
      if (!canManageSchool && canHostCollegeId) {
        this.update({ canChooseLevel: false, level: 'college', levelIndex: 1, hostCollegeId: canHostCollegeId });
        return undefined;
      }
      if (canManageSchool) {
        const colRes = await api.listMeetColleges({});
        const colleges = colRes.items || [];
        const collegeIndex = presetHostCollegeId
          ? colleges.findIndex((c) => c.collegeId === presetHostCollegeId)
          : (colleges.length ? 0 : -1);
        this.update({
          canChooseLevel: true,
          colleges,
          collegeIndex,
          hostCollegeId: collegeIndex >= 0 ? colleges[collegeIndex].collegeId : presetHostCollegeId,
        });
      }
    } catch (_err) {
      // 探测失败不阻断表单
    }
    return undefined;
  },

  /** 改草稿时回填基本信息（名称 / 年份 / 起止 / 地点） */
  async loadMeetBasics(meetId) {
    try {
      const api = meet.forScope({ schoolId: this.data.schoolId, meetId });
      const result = await api.getSportsMeet({ meetId });
      // 同一份详情既回填基本信息，也供项目回填复用，不再为「已配置项目」重复读一次。
      this.configuredPromise = Promise.resolve(result);
      const doc = result.meet || {};
      const level = doc.level === 'college' ? 'college' : 'school';
      const regModeIndex = Math.max(0, REG_MODE_OPTIONS.findIndex((o) => o.value === doc.registrationMode));
      const unitModeIndex = Math.max(0, UNIT_MODE_OPTIONS.findIndex((o) => o.value === doc.unitMode));
      const visibilityIndex = Math.max(0, VISIBILITY_OPTIONS.findIndex((o) => o.value === doc.visibility));
      let units = [];
      if (level === 'college' && doc.unitMode === 'custom') {
        const uRes = await api.listMeetUnits({}).catch(() => ({ units: [] }));
        units = uRes.units || [];
      }
      this.update({
        name: doc.name || '',
        year: doc.year ? String(doc.year) : this.data.year,
        startDate: doc.startDate || this.data.startDate,
        endDate: doc.endDate || this.data.endDate,
        location: doc.location || '',
        level,
        levelIndex: level === 'college' ? 1 : 0,
        hostCollegeId: doc.hostCollegeId || '',
        canChooseLevel: false,
        registrationMode: doc.registrationMode || 'self_direct',
        regModeIndex,
        unitMode: doc.unitMode || 'custom',
        unitModeIndex,
        visibility: doc.visibility || 'school',
        visibilityIndex,
        units,
      });
    } catch (err) {
      this.update({ error: (err && err.message) || '读取草稿失败' });
    }
  },

  onHide() {
    // 切后台也可能再也回不来：先把防抖里的输入落盘，别等 onUnload。
    this.flushPendingSaves();
  },

  onUnload() {
    // 队列可能还在等待上一次回执。卸载后在这份快照里推进版本，不再写视图。
    this.pendingPicked = this.data.picked.slice();
    this.unloaded = true;
    // updateMeetPage 在 unloaded 后不再 setData，但请求本身要继续发出去。
    this.flushPendingSaves();
  },

  /** 把还在防抖里的未保存行立即发出去（不等待、不阻塞卸载）。 */
  flushPendingSaves() {
    if (this.inputTimers) {
      Object.values(this.inputTimers).forEach((timer) => clearTimeout(timer));
      this.inputTimers = null;
    }
    const dirty = (this.data.picked || [])
      .filter(row => row && !row.saved && !this.isRemoving(row.key));
    for (const row of dirty) this.persist(row, { onlyIfDirty: true }).catch(() => {});
  },

  /** 正在取消勾选的行：不能再被「未保存重试」重新写回去。 */
  isRemoving(key) {
    return Boolean(this.removingKeys && this.removingKeys.has(key));
  },

  update(values) {
    updateMeetPage(this, values);
  },

  dateAfter(days) {
    const date = new Date(Date.now() + days * 86400000);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  },

  client() {
    return meet.forScope({ schoolId: this.data.schoolId, meetId: this.data.meetId });
  },

  /**
   * 继续配置时读取服务端已保存的项目（只读一次）。
   *
   * 缓存 Promise 而不是「第一次才读」的布尔：分类切换可能在首次读取返回前就发生，
   * 后来的请求也要等同一份结果，否则先回的空结果会把回填挤掉。
   */
  ensureConfiguredEvents() {
    if (!this.data.isContinue || !this.data.meetId) return Promise.resolve(null);
    if (!this.configuredPromise) {
      this.configuredPromise = this.client().getSportsMeet({})
        .catch(() => { this.configuredFailed = true; return null; });
    }
    return this.configuredPromise;
  },

  async loadTemplates() {
    const seq = this.templatesSeq = (this.templatesSeq || 0) + 1;
    // 请求发出时的筛选条件：连续切分类时，旧响应不许覆盖新列表。
    const keyword = this.data.keyword;
    const category = this.data.activeCategory;
    this.update({ loading: true, error: '' });
    try {
      const [result, existing] = await Promise.all([
        meet.forScope({ schoolId: this.data.schoolId })
          .listSportsEventTemplates({ keyword, category }),
        this.ensureConfiguredEvents(),
      ]);
      if (this.unloaded || seq !== this.templatesSeq) return;
      const byId = new Map(((result && result.items) || []).map(item => [item.templateId, item]));
      // 只在玩家还没动过选择时用服务端回填；一旦本地改过，屏幕上的选择就是真相，
      // 分类切换/搜索重读不得把它覆盖掉（新建流程没有回填，天然不受影响）。
      const picked = existing && !this.pickedTouched
        ? this.pickedFromEvents(existing.events, byId) : this.data.picked;
      const configuredError = this.configuredFailed && !this.configuredErrorShown;
      if (configuredError) this.configuredErrorShown = true;
      const blocked = multiBlocked(this.data);
      this.update({
        loading: false,
        categories: (result && result.categories) || [],
        templates: decorateTemplates((result && result.items) || [], picked, blocked),
        multiDisabled: blocked,
        picked,
        pickedCount: picked.length,
        ...(configuredError ? { error: '读取已配置项目失败，请返回后重试' } : {}),
      });
    } catch (err) {
      if (this.unloaded || seq !== this.templatesSeq) return;
      this.update({ loading: false, error: (err && err.message) || '项目库加载失败' });
    }
  },

  /** 把服务端已配置的项目还原成编辑行（人数、限额、赛制、轮次一个不能丢） */
  pickedFromEvents(events, templateById) {
    return (events || []).map((ev) => {
      const template = templateById.get(ev.templateId) || {};
      return {
        key: `${ev.templateId}|${ev.group}`,
        eventKey: ev.eventKey,
        revision: Number(ev.revision || 0),
        templateId: ev.templateId,
        name: ev.name,
        group: ev.group,
        groupLabel: GROUP_LABEL[ev.group],
        entryForm: ev.entryForm,
        scoreType: ev.scoreType,
        members: Number(ev.members) || 0,
        membersUnlimited: Number(ev.members) === 0,
        scored: ev.scored !== false,
        pointsText: Array.isArray(ev.personalPoints) ? ev.personalPoints.join('/') : '',
        limit: Number(ev.perCollegeLimit) || 0,
        limitUnlimited: Number(ev.perCollegeLimit) === 0,
        limitUnit: unitOf(ev.entryForm),
        fixedMembers: template.fixedMembers || null,
        isVersus: ev.scoreType === 'versus',
        saved: true,
      };
    });
  },

  // ---------- 第一步：基本信息 ----------

  onFieldInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    this.update({ [field]: event.detail.value });
  },

  onDateChange(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    this.update({ [field]: event.detail.value });
  },

  onLevelChange(event) {
    const index = Number(event.detail.value);
    const opt = LEVEL_OPTIONS[index];
    if (!opt) return;
    this.update({ levelIndex: index, level: opt.value });
  },

  onHostCollegeChange(event) {
    const index = Number(event.detail.value);
    const col = this.data.colleges[index];
    if (!col) return;
    this.update({ collegeIndex: index, hostCollegeId: col.collegeId });
  },

  onRegModeChange(event) {
    const index = Number(event.detail.value);
    const opt = REG_MODE_OPTIONS[index];
    if (!opt) return;
    const patch = { regModeIndex: index, registrationMode: opt.value };
    if (opt.value === 'college_lead' && this.data.unitMode === 'custom') {
      const noneIndex = UNIT_MODE_OPTIONS.findIndex(item => item.value === 'none');
      if (noneIndex >= 0) {
        patch.unitModeIndex = noneIndex;
        patch.unitMode = 'none';
      }
      patch.notice = '统一选拔模式不支持自定义分队，已自动切换为无分队';
    }
    this.update(this.withTemplateLimits(patch));
  },

  onUnitModeChange(event) {
    const index = Number(event.detail.value);
    const opt = UNIT_MODE_OPTIONS[index];
    if (!opt) return;
    if (opt.value === 'custom' && this.data.registrationMode === 'college_lead') {
      this.update({ error: '统一选拔模式不支持自定义班级/分队，请先切换为学生自助报名' });
      return;
    }
    this.update(this.withTemplateLimits({ unitModeIndex: index, unitMode: opt.value }));
  },

  /** 报名/单位模式变化后同步刷新项目模板的禁用态（口径同服务端 configureMeetEvent） */
  withTemplateLimits(patch) {
    const blocked = multiBlocked({ ...this.data, ...patch });
    return {
      ...patch,
      multiDisabled: blocked,
      templates: decorateTemplates(this.data.templates || [], this.data.picked || [], blocked),
    };
  },

  onVisibilityChange(event) {
    const index = Number(event.detail.value);
    const opt = VISIBILITY_OPTIONS[index];
    if (opt) this.update({ visibilityIndex: index, visibility: opt.value });
  },

  onUnitInput(event) {
    this.update({ unitInput: event.detail.value });
  },

  onAddUnit() {
    const name = String(this.data.unitInput || '').trim();
    if (!name) return;
    if (this.data.units.some((u) => u.name === name)) {
      this.update({ error: `参赛单位「${name}」已存在` });
      return;
    }
    this.update({ units: this.data.units.concat([{ name }]), unitInput: '', error: '' });
  },

  onRemoveUnit(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index)) return;
    const next = this.data.units.filter((_, i) => i !== index);
    this.update({ units: next });
  },

  async onNext() {
    if (this.data.busy) return undefined;
    this.update({ busy: true, error: '' });
    const basics = {
      name: this.data.name,
      startDate: this.data.startDate,
      endDate: this.data.endDate,
      location: this.data.location,
      ...(this.data.level === 'college' ? {
        registrationMode: this.data.registrationMode,
        unitMode: this.data.unitMode,
        visibility: this.data.visibility,
      } : {}),
    };
    try {
      // 改草稿：同一个向导第一步，保存口径不同（updateMeetDraft 只接受草稿期）
      if (this.data.meetId) {
        const api = meet.forScope({ schoolId: this.data.schoolId, meetId: this.data.meetId });
        await api.updateMeetDraft(basics);
        if (this.data.level === 'college' && this.data.unitMode === 'custom') {
          await api.saveMeetUnits({ units: this.data.units });
        }
        this.update(this.withTemplateLimits({ busy: false, step: 2, notice: '基本信息已保存' }));
        return undefined;
      }
      const created = await meet.forScope({ schoolId: this.data.schoolId }).createSportsMeet({
        ...basics,
        year: Number(this.data.year),
        level: this.data.level,
        hostCollegeId: this.data.level === 'college' ? this.data.hostCollegeId : '',
        ...(this.data.level === 'college' && this.data.unitMode === 'custom' && this.data.units.length > 0
          ? { units: this.data.units }
          : {}),
      });
      this.update(this.withTemplateLimits({
        busy: false,
        step: 2,
        meetId: created.meet.meetId,
        notice: '草稿已建立，选中的项目会立即保存',
      }));
    } catch (err) {
      this.update({ busy: false, error: (err && err.message) || (this.data.meetId ? '保存失败' : '创建失败') });
    }
    return undefined;
  },

  // ---------- 第二步：选项目 ----------

  onKeywordInput(event) {
    this.update({ keyword: event.detail.value });
  },

  onSearch() {
    return this.loadTemplates();
  },

  onCategoryTap(event) {
    const category = String(event.currentTarget.dataset.category || '');
    this.update({ activeCategory: category });
    return this.loadTemplates();
  },

  /** 勾选 = 立即写入草稿；取消 = 立即从草稿移除 */
  async onToggleGroup(event) {
    const { templateId, group } = event.currentTarget.dataset;
    const key = `${templateId}|${group}`;
    this.pickedTouched = true;
    this.removingKeys = this.removingKeys || new Set();
    if (this.removingKeys.has(key)) return;
    const index = this.data.picked.findIndex((row) => row.key === key);
    if (index < 0 && multiBlocked(this.data)) {
      const template = (this.data.templates || []).find(item => item.templateId === templateId);
      if (template && template.entryForm !== 'single') {
        this.update({ error: '自助报名 + 自定义班级/分队仅支持单人项目；多人/接力请改用「无分队」或统一选拔模式' });
        return undefined;
      }
    }

    if (index >= 0) {
      // 取消必须排在该 key 的保存队列之后：create/update 还在途时先删，随后那条
      // 写请求会把项目重新建出来（屏幕已取消、草稿里却还在）。
      const row = this.data.picked[index];
      this.clearInputTimer(key);
      this.removingKeys.add(key);
      this.update({ savingKey: key, error: '' });
      const previous = this.saveQueues?.[key] || Promise.resolve();
      const run = previous.catch(() => {}).then(() => {
        const latest = this.data.picked.find(item => item.key === key);
        return latest ? this.client().removeMeetEvent({ eventKey: latest.eventKey }) : true;
      });
      this.saveQueues = this.saveQueues || {};
      this.saveQueues[key] = run.catch(() => {});
      try {
        await run;
      } catch (err) {
        this.removingKeys.delete(key);
        this.update({ savingKey: '', error: (err && err.message) || '移除失败' });
        return;
      }
      this.removingKeys.delete(key);
      // 用「此刻」的列表做减法：等待期间其他地方勾上/取消的行不能被这份旧快照覆盖。
      const remaining = this.data.picked.filter((item) => item.key !== key);
      this.update({
        savingKey: '',
        picked: remaining,
        pickedCount: remaining.length,
        templates: decorateTemplates(this.data.templates, remaining, multiBlocked(this.data)),
      });
      return;
    }

    const template = this.data.templates.find((item) => item.templateId === templateId);
    if (!template) return;
    const row = {
      key,
      eventKey: meetEventKey(this.data.meetId, templateId, group),
      revision: 0,
      templateId,
      name: template.name,
      group,
      groupLabel: GROUP_LABEL[group],
      entryForm: template.entryForm,
      scoreType: template.scoreType,
      members: template.fixedMembers || template.defaultMembers || 1,
      membersUnlimited: false,
      scored: template.defaultScored !== false,
      pointsText: '',
      limit: defaultLimit(template),
      limitUnlimited: false,
      limitUnit: unitOf(template.entryForm),
      fixedMembers: template.fixedMembers || null,
      isVersus: template.scoreType === 'versus',
      saved: false,
      editVersion: 0,
    };
    const picked = [...this.data.picked, row];
    this.update({
      picked,
      pickedCount: picked.length,
      templates: decorateTemplates(this.data.templates, picked, multiBlocked(this.data)),
    });
    await this.persist(row);
  },

  /** 同一项目串行保存；执行时读取最新行，避免在途旧快照覆盖新输入。 */
  persist(row, { onlyIfDirty = false } = {}) {
    const key = row.key;
    const previous = this.saveQueues?.[key] || Promise.resolve();
    const run = previous.catch(() => {}).then(() => {
      const latest = (this.pendingPicked || this.data.picked).find(item => item.key === key);
      if (!latest || (onlyIfDirty && latest.saved)) return true;
      return this.persistNow(latest);
    });
    this.saveQueues = this.saveQueues || {};
    this.saveQueues[key] = run.catch(() => {});
    return run;
  },

  clearInputTimer(key) {
    if (!this.inputTimers || !this.inputTimers[key]) return;
    clearTimeout(this.inputTimers[key]);
    delete this.inputTimers[key];
  },

  async persistNow(row) {
    // 这一步只写「项目怎么参加」：人数与限额。赛制（轮次/分组/签表）留到
    // 报名截止后的编排阶段——那时候才知道有多少人报名、要分几组。
    const text = String(row.pointsText || '').trim();
    const editVersion = Number(row.editVersion || 0);
    const fields = text.split(/[/,，、\s]+/);
    const personalPoints = text && fields.every(field => /^\d+$/.test(field))
      ? fields.map(Number) : text ? [] : null;
    // 前端先挡一次明显不合法的分表，避免只为一个格式错误发一次写请求。
    if (Array.isArray(personalPoints) && (personalPoints.length !== 8
      || personalPoints.some((value, index) => value > 1000 || (index > 0 && value > personalPoints[index - 1])))) {
      const message = '1–8 名积分需填 8 个 0–1000 的整数，且不得递增';
      this.markSaved(row.key, false, message, undefined, editVersion);
      this.update({ savingKey: '', error: `${row.name}（${row.groupLabel}）：${message}` });
      return false;
    }
    const payload = {
      templateId: row.templateId,
      expectedRevision: Number(row.revision || 0),
      scored: row.scored,
      personalPoints,
      group: row.group,
      members: row.entryForm === 'single'
        ? 1
        : (row.membersUnlimited ? 0 : Number(row.members) || 0),
      perCollegeLimit: row.limitUnlimited ? 0 : Number(row.limit) || 0,
    };

    this.update({ savingKey: row.key, error: '' });
    try {
      const result = await this.client().configureMeetEvent(payload);
      const revision = Number(result?.event?.revision ?? result?.revision ?? 0);
      this.markSaved(row.key, true, '', revision, editVersion);
      this.update({ savingKey: '' });
      return true;
    } catch (err) {
      const message = (err && err.message) || '保存失败';
      this.markSaved(row.key, false, message, undefined, editVersion);
      this.update({ savingKey: '', error: `${row.name}（${row.groupLabel}）：${message}` });
      return false;
    }
  },

  markSaved(key, saved, message = '', revision, editVersion) {
    const picked = (this.pendingPicked || this.data.picked).map((row) => {
      if (row.key !== key) return row;
      const sameVersion = Number(row.editVersion || 0) === Number(editVersion || 0);
      return {
        ...row,
        ...(revision === undefined ? {} : { revision }),
        ...(sameVersion ? { saved, saveError: message } : {}),
      };
    });
    if (this.unloaded) this.pendingPicked = picked;
    else this.update({ picked });
  },

  /** 按 row key 找行：勾选/删除会让下标漂移，输入与防抖都不能再用 index 定位。 */
  rowOf(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    if (typeof dataset.key === 'string' && dataset.key) {
      return this.data.picked.find((row) => row.key === dataset.key) || null;
    }
    const index = Number(dataset.index);
    return Number.isInteger(index) ? (this.data.picked[index] || null) : null;
  },

  /** 改了一行之后：先写库，再刷新界面 */
  async applyChange(target, patch, { debounce = false } = {}) {
    // 兼容旧调用（按下标）与页面事件（按 row）：两者最终都归一到 key。
    const row = typeof target === 'number' ? this.data.picked[target] : target;
    if (!row || !row.key) return undefined;
    this.pickedTouched = true;
    const key = row.key;
    const picked = this.data.picked.map((item) => item.key === key
      ? { ...item, ...patch, saved: false, editVersion: Number(item.editVersion || 0) + 1 }
      : item);
    const next = picked.find((item) => item.key === key);
    this.update({ picked });
    if (!debounce) {
      await this.persist(next);
      return next;
    }
    this.inputTimers = this.inputTimers || {};
    this.clearInputTimer(key);
    this.inputTimers[key] = setTimeout(() => {
      delete this.inputTimers[key];
      const latest = this.data.picked.find((item) => item.key === key);
      if (latest) this.persist(latest);
    }, 250);
    return next;
  },

  /** 人数与限额：允许直接输入，不再只能点加减 */
  onMembersInput(event) {
    const row = this.rowOf(event);
    const value = Number(event.detail.value);
    if (!row || !Number.isFinite(value) || row.fixedMembers) return;
    const members = Math.max(0, Math.min(MEET_ENTRY_MAX_MEMBERS, Math.trunc(value)));
    this.applyChange(row, { members, membersUnlimited: members === 0 }, { debounce: true });
  },

  onScoredChange(event) {
    return this.applyChange(this.rowOf(event), { scored: event.detail.value });
  },

  onPointsInput(event) {
    const row = this.rowOf(event);
    if (!row) return;
    this.pickedTouched = true;
    const picked = this.data.picked.map((item) => item.key === row.key
      ? { ...item, pointsText: event.detail.value, saved: false, editVersion: Number(item.editVersion || 0) + 1 } : item);
    this.update({ picked });
  },

  onPointsBlur(event) {
    const row = this.rowOf(event);
    if (row && !row.saved) return this.persist(row);
  },

  onLimitInput(event) {
    const row = this.rowOf(event);
    const value = Number(event.detail.value);
    if (!row || !Number.isFinite(value)) return;
    const limit = Math.max(0, Math.min(20, Math.trunc(value)));
    this.applyChange(row, { limit, limitUnlimited: limit === 0 }, { debounce: true });
  },

  onToggleMembersUnlimited(event) {
    const row = this.rowOf(event);
    if (!row || row.fixedMembers) return;
    // 取消「不限」时给一个合理默认值，避免人数停在 0 让报名端无从校验
    const next = row.membersUnlimited ? (row.entryForm === 'single' ? 1 : 10) : 0;
    this.applyChange(row, { membersUnlimited: !row.membersUnlimited, members: next });
  },

  onToggleLimitUnlimited(event) {
    const row = this.rowOf(event);
    if (!row) return;
    this.applyChange(row, {
      limitUnlimited: !row.limitUnlimited,
      limit: row.limitUnlimited ? 1 : 0,
    });
  },

  onStep(event) {
    const row = this.rowOf(event);
    if (!row) return;
    const { field, delta } = event.currentTarget.dataset;
    const next = Number(row[field]) + Number(delta);
    if (field === 'members') {
      if (row.fixedMembers || row.entryForm === 'single') return;
      if (next < 0 || next > MEET_ENTRY_MAX_MEMBERS) return;
    }
    if (field === 'limit' && (next < 0 || next > 20)) return;
    if (field === 'advanceCount' && (next < 1 || next > 50)) return;
    this.applyChange(row, { [field]: next });
  },

  /** 等待所有项目的最新保存队列落定；期间新加入的编辑也继续等待。 */
  async waitForSaveQueues() {
    let pending = Object.values(this.saveQueues || {});
    while (pending.length > 0) {
      await Promise.all(pending);
      const next = Object.values(this.saveQueues || {});
      if (next.length === pending.length && next.every((queue, index) => queue === pending[index])) return;
      pending = next;
    }
  },

  /** 收尾：先等项目保存全部落定，再校验有没有保存失败的 */
  async onSubmit() {
    if (this.data.busy) return undefined;
    if (this.data.picked.length === 0) {
      this.update({ error: '请至少选择一个项目再继续' });
      return undefined;
    }
    this.update({ busy: true, error: '' });
    try {
      if (this.inputTimers) {
        const pendingKeys = Object.keys(this.inputTimers);
        pendingKeys.forEach((key) => {
          clearTimeout(this.inputTimers[key]);
          delete this.inputTimers[key];
        });
        for (const key of pendingKeys) {
          const row = this.data.picked.find((item) => item.key === key);
          if (row && !row.saved) await this.persist(row);
        }
      }
      // 非防抖改动可能已经在途；不能只看 saved 快照，否则会把它们误判为失败并重复提交。
      await this.waitForSaveQueues();
      if (this.unloaded) return;
      // 正在取消的行不参与「未保存重试」：它的删除排在队列里，重试会把它再建回来。
      const failed = this.data.picked.filter((row) => !row.saved && !this.isRemoving(row.key));
      if (failed.length > 0) {
        // 逐项重试一次：多数是网络抖动，重试就能过
        for (const row of failed) await this.persist(row);
        await this.waitForSaveQueues();
        if (this.unloaded) return;
        const stillFailed = this.data.picked.filter((row) => !row.saved && !this.isRemoving(row.key));
        if (stillFailed.length > 0) {
          this.update({ error: `还有 ${stillFailed.length} 项没有保存成功，请检查后重试` });
          return undefined;
        }
      }
      return wx.redirectTo({ url: `/packageMeet/meet-detail/meet-detail?meetId=${encodeURIComponent(this.data.meetId)}&schoolId=${encodeURIComponent(this.data.schoolId)}` });
    } finally {
      this.update({ busy: false });
    }
  },

  onBackToBasic() {
    if (this.data.isContinue) {
      return wx.navigateBack({ delta: 1 });
    }
    this.update({ step: 1, error: '', notice: '' });
    return undefined;
  },
});
