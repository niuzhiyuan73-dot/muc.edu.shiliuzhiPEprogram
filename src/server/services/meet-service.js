const { parseMeetTime, isCalendarDate } = require('./meet-time.js');
const {
  unchangedDoc, liveMeet, scheduleRevisionOf, touchScheduleRevision, updateMeetStandings,
} = require('./meet-consistency.js');
const { loadColleges } = require('./college-directory.js');
/**
 * 运动会：草稿、项目运行时配置与报名发布（B4）
 * ============================================================
 * 覆盖「发起 → 选项目 → 逐项目配置 → 发布报名」这一段，不含报名本身（B5）。
 *
 * 【届次与项目是两个粒度】
 * `sportsMeets` 一条是一届；`sportsMeetEvents` 一条是「一届 × 项目模板 × 组别」。
 * 男子 100 米与女子 100 米是两条，各自有独立的限额、轮次与名次，不能合并成
 * 「100 米」一个对象——否则限额会串、名次会混。
 *
 * 【配置只在草稿期可改】
 * 一旦发布报名，限额、组别、兼项规则就被报名者依据了。此时静默改小额度会让
 * 已提交的报名超出上限（交接文档 §5.2 明确禁止）。所以本模块所有配置写入都
 * 要求 status=draft；发布之后的修改需要「规则版本」机制，属后续批次。
 *
 * 【为什么删除是软删除】
 * 仓储接口没有 remove（forMeet 只提供 getById / set / insert / update），
 * 而且已产生的报名、成绩、荣誉都按 meetId 指过来，物理删会留下悬空引用。
 * 这里把 status 置为 deleted，读取路径一律当它不存在。
 *
 * 【限额只设每学院上限】
 * D29／D33：不设全校总上限。所以事件文档上只有 perCollegeLimit，没有全校额度；
 * 将来若要加，必须同时加分配策略，不能由实现者暗定先到先得。
 * ============================================================
 */

const {
  MEET_STATUS, MEET_EVENT_STATUS, MEET_ENTRY_STATUS, MEET_ENTRY_MAX_MEMBERS,
  MEET_LEVEL, MEET_REGISTRATION_MODE, MEET_UNIT_MODE, MEET_VISIBILITY,
  MEET_UNIT_MAX, MEET_UNIT_NAME_MAX,
  meetLevelOf, isCollegeMeet, meetRegistrationModeOf, meetUnitModeOf, meetVisibilityOf,
  meetEventKey, meetCollegeKey, newMeetId, meetRequestScope, listAliveEvents, isEventAlive,
} = require('../../shared/utils/meet-scope.js');
const {
  TEMPLATES, getTemplate, searchTemplates, CATEGORY_LABEL, CATEGORY_ORDER,
  MEET_SCORE_TYPE, HEAT_MODE,
} = require('../../shared/services/meet-event-catalog.js');
const { ADVANCE_MODE, MEET_FORMAT, FORMAT_LABEL } = require('./meet-advance.js');
const { buildMeetContext, freshMeetContext } = require('./meet-context.js');
const { schoolMemberKey, collegeKey } = require('../../shared/utils/school.js');
const { countsTowardPersonalQuota } = require('../../shared/services/meet-measure.js');
const { registrationWindow, registrationStillOpen } = require('./meet-registration-service.js');
const {
  meetReadable, canManageMeet, canViewMeet, canHostCollegeMeet, isSchoolOrPlatformAdmin,
  canPublishMeetResult, canLeadCollegeMeet, findCollegeLeadDoc,
} = require('./meet-permission.js');
const { compareCode } = require('../../shared/utils/text-order.js');

// 【DTO 为什么也带 ok:true】（2026-10-28 第十轮只读审计 P2）
// 身份 / 协会空间 / 跨校三域的处理器在业务对象里回 `ok:true`，运动会域此前只在外层
// 信封里写。于是 `okOf(dto)` 那种「按业务对象的 ok 判成败」的写法只在四分之三的域
// 可用，跨域复用的视图函数拿到运动会 DTO 会把成功判成失败。这里统一注入：
// refused 的 `ok:false` 原样保留，其余补 true。七个 meet 服务同一行写法。
const ok = (data) => ({ ok: true, data: { ...data, ok: data.ok === undefined ? true : data.ok } });
const refused = (message, extra = {}) => ({ ok: false, message, ...extra });

const MEET_NAME_MAX = 40;
const LOCATION_MAX = 60;
const PAGE_MAX = 50;
const PAGE_DEFAULT = 20;
/** 学院目录一页的条数（详见 listMeetColleges 的说明）。一个学校的学院数远小于此。 */
const MEET_COLLEGE_MAX = 200;
/** 取消项目要逐学院回滚总榜；给上下文、项目和届次写入预留预算。 */
const MEET_CANCEL_COLLEGE_MAX = 40;
/** 取消的个人项目会被报名侧按「人数 × 取消数」批读声明；设上限防止读放大。 */
const MEET_CANCEL_PERSONAL_MAX = 40;
const YEAR_MIN = 2000;
const YEAR_MAX = 2100;

/** 进行中/报名中排前面，其余按日期倒序（D01：进行中置顶）。 */
const STATUS_WEIGHT = Object.freeze({
  [MEET_STATUS.RUNNING]: 0,
  [MEET_STATUS.REGISTRATION]: 1,
  [MEET_STATUS.SCHEDULED]: 2,
  [MEET_STATUS.DRAFT]: 3,
  [MEET_STATUS.FINISHED]: 4,
  [MEET_STATUS.ARCHIVED]: 5,
});
const STATUS_LABEL = Object.freeze({
  [MEET_STATUS.DRAFT]: '筹备中',
  [MEET_STATUS.REGISTRATION]: '报名中',
  [MEET_STATUS.SCHEDULED]: '赛程已发布',
  [MEET_STATUS.RUNNING]: '进行中',
  [MEET_STATUS.FINISHED]: '已结束',
  [MEET_STATUS.ARCHIVED]: '已归档',
  [MEET_STATUS.DELETED]: '已删除',
});

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})?$/;
const stripTimeZone = (value) => String(value || '').replace(/(?::00)?(?:Z|[+-]\d{2}:\d{2})$/, '');

/**
 * 剥掉零宽字符再判空。
 *
 * `'   '.trim() === ''` 拦得住纯空格，拦不住零宽字符：`'\u200B'.trim().length === 1`，
 * 于是「名称」可以存成一串看不见的东西——列表里出现空白标题，点进去又删不掉
 * （2026-10-28 审计 2 B-5）。
 */
function stripZeroWidth(text) {
  return String(text).replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
}

function textOf(value, max, label) {
  const text = stripZeroWidth(String(value == null ? '' : value)).trim();
  if (!text) return { ok: false, message: `请填写${label}` };
  if (text.length > max) return { ok: false, message: `${label}不超过 ${max} 个字` };
  return { ok: true, value: text };
}

function dateOf(value, label) {
  const text = String(value == null ? '' : value).trim();
  if (!DATE_PATTERN.test(text)) return { ok: false, message: `${label}格式应为 YYYY-MM-DD` };
  // 回读校验日历日：`2026-02-30` 能被 Date.parse 静默进位成 03-02，只判 isFinite 拦不住
  // （2026-10-28 审计 2 B-1，详见 meet-time.js 的 isCalendarDate）。
  const year = Number(text.slice(0, 4));
  if (year < YEAR_MIN || year > YEAR_MAX) {
    return { ok: false, message: `${label}的年份应在 ${YEAR_MIN}–${YEAR_MAX} 之间` };
  }
  if (!isCalendarDate(text)) return { ok: false, message: `${label}不是有效日期` };
  return { ok: true, value: text, time: Date.parse(`${text}T00:00:00Z`) };
}

function timeOf(value, label) {
  const text = String(value == null ? '' : value).trim();
  if (!TIME_PATTERN.test(text)) return { ok: false, message: `${label}格式应为 YYYY-MM-DDTHH:mm` };
  const time = parseMeetTime(text);
  if (!Number.isFinite(time)) return { ok: false, message: `${label}不是有效时间` };
  return { ok: true, value: text, time };
}

function intOf(value, min, max, label) {
  const num = Number(value);
  if (!Number.isInteger(num)) return { ok: false, message: `${label}必须是整数` };
  if (num < min || num > max) return { ok: false, message: `${label}应在 ${min}–${max} 之间` };
  return { ok: true, value: num };
}

/**
 * 报名窗口的展示口径：把「现在还能不能报名」算在服务端。
 *
 * 从前只下发 openAt / closeAt 原文（还是 `2026-10-01T00:00` 这种 ISO 串），
 * 页面只能原样打印——截止之后仍然显示「我要报名」「可报名」「报名中」，
 * 点了才收到「当前不在报名时间内」。这里一次算好：
 *   open        现在是否处于报名窗口内（含补报窗口）
 *   late        命中的是补报窗口
 *   openAtText  给人看的时间（去掉 ISO 的 T）
 */
function registrationView(meet, now) {
  const reg = meet && meet.registration;
  if (!reg || !reg.openAt || !reg.closeAt) return null;
  const state = registrationWindow(meet, now);
  const lateEnd = meet.lateWindow && meet.lateWindow.closeAt
    ? stripTimeZone(meet.lateWindow.closeAt).replace('T', ' ') : '';
  return {
    openAt: stripTimeZone(reg.openAt).replace('T', ' '),
    closeAt: stripTimeZone(reg.closeAt).replace('T', ' '),
    open: Boolean(state.open),
    late: Boolean(state.late),
    upcoming: meet.status === MEET_STATUS.REGISTRATION && !state.open && parseMeetTime(reg.openAt) > now.getTime(),
    protected: registrationStillOpen(meet, now),
    lateEndText: lateEnd,
  };
}

/** 对外摘要：不把内部字段（版本、创建人等）全抛给页面。 */
function meetSummary(doc) {
  const collegeMeet = isCollegeMeet(doc);
  return {
    meetId: doc._id || doc.meetId,
    name: doc.name,
    year: doc.year,
    startDate: doc.startDate,
    endDate: doc.endDate,
    location: doc.location || '',
    level: meetLevelOf(doc),
    hostCollegeId: collegeMeet ? (doc.hostCollegeId || '') : '',
    hostCollegeName: collegeMeet ? (doc.hostCollegeName || '') : '',
    registrationMode: meetRegistrationModeOf(doc),
    unitMode: meetUnitModeOf(doc),
    visibility: meetVisibilityOf(doc),
    unitCount: Number(doc.unitCount || 0),
    status: doc.status,
    statusLabel: STATUS_LABEL[doc.status] || doc.status,
    // 「筹备中」只给管理员看：草稿对其他人根本不可见，但页面仍按角色收口，
    // 避免任何分享/截图把未发布的届次当成对外信息。
    isDraft: doc.status === MEET_STATUS.DRAFT,
    registration: doc.registration || null,
    // 本届总裁判（未任命为 null）：页面据此显示「现任：某某」与撤销入口
    chiefJudge: doc.chiefJudge || null,
    eventCount: doc.eventCount || 0,
    createdAt: doc.createdAt || '',
    updatedAt: doc.updatedAt || '',
  };
}

/** 校验自定义参赛单位列表（班级/分队）。 */
function parseCustomUnits(rawUnits) {
  if (!Array.isArray(rawUnits)) return { ok: false, message: '参赛单位格式无效' };
  if (rawUnits.length > MEET_UNIT_MAX) return { ok: false, message: `参赛单位最多 ${MEET_UNIT_MAX} 个` };
  const units = [];
  const names = new Set();
  const seenIds = new Set();
  for (const item of rawUnits) {
    const rawName = typeof item === 'string' ? item : (item && item.name);
    const parsed = textOf(rawName, MEET_UNIT_NAME_MAX, '参赛单位名称');
    if (!parsed.ok) return parsed;
    if (names.has(parsed.value)) return { ok: false, message: `参赛单位「${parsed.value}」重复` };
    names.add(parsed.value);
    const unitId = item && typeof item === 'object' && typeof item.unitId === 'string' ? item.unitId.trim() : '';
    if (unitId) {
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(unitId)) {
        return { ok: false, message: '参赛单位编号格式无效' };
      }
      const m = /^u(\d+)$/.exec(unitId);
      if (m) {
        const num = Number(m[1]);
        if (!Number.isSafeInteger(num) || num <= 0 || num > 1e9) {
          return { ok: false, message: '参赛单位编号格式无效' };
        }
      }
      if (seenIds.has(unitId)) {
        return { ok: false, message: `参赛单位编号「${unitId}」重复` };
      }
      seenIds.add(unitId);
    }
    units.push({ unitId, name: parsed.value });
  }
  return { ok: true, units };
}

function eventSummary(doc) {
  const template = getTemplate(doc.templateId);
  // 老数据只有 laneCount、没有 heatMode：按模板推导，避免读出空分批口径后
  // 页面把「长跑」误显示成「不分批」。老数据的 laneCount 视为每批人数。
  const heat = doc.heatMode
    ? { heatMode: doc.heatMode, heatCapacity: Number(doc.heatCapacity) || 0 }
    : (template
      ? {
        heatMode: template.heatMode || '',
        heatCapacity: Number(doc.laneCount) || template.heatCapacity || 0,
      }
      : { heatMode: '', heatCapacity: Number(doc.laneCount) || 0 });
  return {
    eventKey: doc._id,
    revision: Number(doc.revision || 0),
    templateId: doc.templateId,
    name: doc.name || (template ? template.name : doc.templateId),
    category: doc.category || (template ? template.category : ''),
    categoryLabel: CATEGORY_LABEL[doc.category] || '',
    group: doc.group,
    scoreType: doc.scoreType,
    order: doc.order,
    unit: doc.unit,
    entryForm: doc.entryForm,
    members: doc.members,
    // 0 = 不限（页面据此显示「不限」而不是「0 人」）
    membersUnlimited: Number(doc.members) === 0,
    perCollegeLimit: doc.perCollegeLimit,
    limitUnlimited: Number(doc.perCollegeLimit) === 0,
    rounds: doc.rounds,
    // 赛制（仅胜负项目）：single_elim 单败淘汰 / round_robin 循环赛。空表示不适用。
    format: doc.format || '',
    formatLabel: FORMAT_LABEL[doc.format] || '',
    groups: doc.groups || null,
    // 分批口径：lane 按道数、capacity 按人数上限、single 不分批。
    // 老数据没有这两个字段时由上面的 heat 兜底推导。
    heatMode: heat.heatMode,
    heatCapacity: heat.heatCapacity,
    laneCount: Number(doc.laneCount) || 0,
    // 晋级口径（仅预赛+决赛）：{ mode, count }。空表示不适用。
    advance: doc.advance || null,
    scored: doc.scored,
    personalPoints: doc.personalPoints || null,
    allowFinalOnly: doc.rounds === 'final',
    // 已抽签 / 已排签表：该项目不再接受新的正式报名，详情页据此收起「我要报名」
    drawn: Boolean(doc.heatDraw || doc.bracket),
  };
}

const isMeetDoc = (doc) => Boolean(doc && doc.status && doc.schoolId && doc.name);
const isAlive = (doc) => isMeetDoc(doc) && doc.status !== 'deleted';

/** 本届项目清单（按项目库顺序，便于页面稳定展示）。 */
async function listEventsOf(repo, ctx) {
  if (!ctx.meetId) return [];
  const docs = await listAliveEvents(repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId }).sportsMeetEvents);
  const orderOf = new Map(TEMPLATES.map((item, index) => [item.id, index]));
  const groupWeight = { male: 0, female: 1, mixed: 2 };
  return docs
    .filter((doc) => doc.schoolId === ctx.schoolId && doc.meetId === ctx.meetId)
    .sort((a, b) => (orderOf.get(a.templateId) ?? 999) - (orderOf.get(b.templateId) ?? 999)
      || (groupWeight[a.group] ?? 9) - (groupWeight[b.group] ?? 9))
    .map(eventSummary);
}

/**
 * 发起运动会：只建草稿，且**不允许无项目地直接可报名**（R04 在发布时强制）。
 */
async function createSportsMeet(payload = {}, ctx) {
  if (!meetReadable(ctx)) return refused('请先登录');
  const name = textOf(payload.name, MEET_NAME_MAX, '运动会名称');
  if (!name.ok) return refused(name.message);
  const year = intOf(payload.year, YEAR_MIN, YEAR_MAX, '年份');
  if (!year.ok) return refused(year.message);
  const start = dateOf(payload.startDate, '开始日期');
  if (!start.ok) return refused(start.message);
  const end = dateOf(payload.endDate, '结束日期');
  if (!end.ok) return refused(end.message);
  if (end.time < start.time) return refused('结束日期不能早于开始日期');
  const location = String(payload.location == null ? '' : payload.location).trim();
  if (location.length > LOCATION_MAX) return refused(`地点不超过 ${LOCATION_MAX} 个字`);

  const level = payload.level === undefined || payload.level === '' ? MEET_LEVEL.SCHOOL : String(payload.level).trim();
  if (!Object.values(MEET_LEVEL).includes(level)) return refused('运动会级别只能是校级或院级');
  const isCollege = level === MEET_LEVEL.COLLEGE;
  const registrationMode = isCollege
    ? String(payload.registrationMode || MEET_REGISTRATION_MODE.SELF_DIRECT).trim()
    : MEET_REGISTRATION_MODE.COLLEGE_LEAD;
  if (!Object.values(MEET_REGISTRATION_MODE).includes(registrationMode)) {
    return refused('报名模式无效');
  }
  const unitMode = isCollege
    ? String(payload.unitMode || MEET_UNIT_MODE.CUSTOM).trim()
    : MEET_UNIT_MODE.COLLEGE;
  if (![MEET_UNIT_MODE.COLLEGE, MEET_UNIT_MODE.CUSTOM, MEET_UNIT_MODE.NONE].includes(unitMode)
    || (isCollege && unitMode === MEET_UNIT_MODE.COLLEGE)) {
    return refused('院级运动会参赛单位模式只能是自定义班级/分队或无单位');
  }
  if (isCollege && registrationMode === MEET_REGISTRATION_MODE.COLLEGE_LEAD && unitMode === MEET_UNIT_MODE.CUSTOM) {
    return refused('统一选拔模式不支持自定义班级/分队，请改用学生自助报名或选择「无分队」');
  }
  const visibility = isCollege
    ? String(payload.visibility || MEET_VISIBILITY.SCHOOL).trim()
    : MEET_VISIBILITY.SCHOOL;
  if (!Object.values(MEET_VISIBILITY).includes(visibility)) {
    return refused('可见范围无效');
  }
  let initialUnits = [];
  if (isCollege && unitMode === MEET_UNIT_MODE.CUSTOM && payload.units !== undefined) {
    const parsedUnits = parseCustomUnits(payload.units);
    if (!parsedUnits.ok) return refused(parsedUnits.message);
    initialUnits = parsedUnits.units;
  }

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    const isSchoolAdmin = isSchoolOrPlatformAdmin(fresh);
    let hostCollegeId = '';
    let hostCollegeName = '';
    if (!isCollege) {
      if (!isSchoolAdmin) return refused('只有校级管理员及以上可以发起校级运动会');
    } else {
      const requestedCollege = String(payload.hostCollegeId || '').trim();
      const ownCollege = (fresh.schoolMember && fresh.schoolMember.collegeId) || '';
      if (isSchoolAdmin) {
        hostCollegeId = requestedCollege || ownCollege;
      } else {
        if (!ownCollege) return refused('请先完善学院归属');
        if (requestedCollege && requestedCollege !== ownCollege) {
          return refused('只能发起本学院的院级运动会');
        }
        hostCollegeId = ownCollege;
      }
      if (!hostCollegeId) return refused('请选择主办学院');
      const college = await tx.colleges.getById(collegeKey(fresh.schoolId, hostCollegeId));
      if (!college || college.schoolId !== fresh.schoolId || college.status === 'inactive') {
        return refused('主办学院不存在或已停用');
      }
      hostCollegeName = college.name || hostCollegeId;
      if (!isSchoolAdmin) {
        const lead = await findCollegeLeadDoc(tx.sportsMeetCollegeLeads, fresh.schoolId, hostCollegeId, fresh.actorId);
        if (!canHostCollegeMeet(fresh, lead, hostCollegeId)) {
          return refused('只有具备院级办赛权限的学院部长/协管或校级管理员可以发起院级运动会');
        }
      }
    }

    const meetId = newMeetId(fresh.schoolId, fresh.now);
    const existing = await tx.sportsMeets.getById(meetId);
    // 同一秒内重复点击：同一个人再点一次是幂等的，别人抢到同一个编号则报错重试。
    if (existing && existing.schoolId === fresh.schoolId) {
      if (existing.createdBy === fresh.actorId) return ok({ meet: meetSummary(existing), created: false });
      return refused('操作过于频繁，请稍后重试');
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const unitCount = isCollege
      ? (unitMode === MEET_UNIT_MODE.NONE ? 1 : initialUnits.length)
      : 0;
    const doc = {
      schoolId: fresh.schoolId,
      meetId,
      name: name.value,
      year: year.value,
      startDate: start.value,
      endDate: end.value,
      location,
      level,
      hostCollegeId,
      hostCollegeName,
      registrationMode,
      unitMode,
      visibility,
      unitCount,
      status: MEET_STATUS.DRAFT,
      registration: { openAt: '', closeAt: '' },
      eventCount: 0,
      createdBy: fresh.actorId,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    await tx.sportsMeets.set(meetId, doc);
    if (isCollege && unitMode === MEET_UNIT_MODE.NONE) {
      await tx.sportsMeetColleges.set(meetCollegeKey(meetId, hostCollegeId), {
        schoolId: fresh.schoolId, meetId, collegeId: hostCollegeId,
        name: hostCollegeName, kind: 'host_college', order: 0, active: true,
        at: now, updatedAt: now,
      });
    } else if (isCollege && unitMode === MEET_UNIT_MODE.CUSTOM && initialUnits.length > 0) {
      for (let i = 0; i < initialUnits.length; i += 1) {
        const unitId = `u${i + 1}`;
        await tx.sportsMeetColleges.set(meetCollegeKey(meetId, unitId), {
          schoolId: fresh.schoolId, meetId, collegeId: unitId,
          name: initialUnits[i].name, kind: 'custom_unit', order: i, active: true,
          at: now, updatedAt: now,
        });
      }
    }
    return ok({ meet: meetSummary(doc), created: true });
  });
}

/**
 * 设置某个项目的赛制与轮次（报名截止后的「编排」环节）。
 *
 * 【为什么不在创建时定】
 * 分几组、分几枪不是拍脑袋决定的：径赛一组最多 6 人（跑道数），有多少人报名
 * 才知道要跑几组。项目创建时报名还没开始，那时候让管理员选「预赛+决赛」只能
 * 靠猜。所以赛制推迟到报名截止后再定，此时人数已定，系统也能据此算出组数。
 *
 * 【允许改到什么时候】
 * 只要这个项目还没有场次、也没有发布过成绩就能改。一旦排了场次（抽签/分枪/
 * 签表），改赛制就会让已排的赛程与已录入的成绩对不上，所以此时拒绝。
 *
 * @param {Object} payload { eventKey, rounds, laneCount, advance, format, groups }
 */
async function setMeetEventProcedure(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  const eventKey = String(payload.eventKey || '').trim();
  if (!eventKey) return refused('请指定项目组别');
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };

  const event = await ctx.repo.forMeet(scope).sportsMeetEvents.getById(eventKey);
  const [sessions, publications] = await Promise.all([
    // 改赛制只看本项目（2026-10-26 第五轮 B）：原来读一届全部场次与快照，
    // 只为判断「这个项目有没有排过场次 / 发布过成绩」。
    ctx.repo.forMeet(scope).sportsMeetSessions.listByProject(eventKey),
    ctx.repo.forMeet(scope).sportsMeetPublications.listByProject(eventKey),
  ]);
  if (!isEventAlive(event) || event.meetId !== ctx.meetId) return refused('项目组别不存在或不属于本届运动会');
  const template = getTemplate(event.templateId);
  if (!template) return refused('项目模板不存在');

  const procedure = procedureOf(template, payload);
  if (!procedure.ok) return refused(procedure.message);

  // 作废场次（重抽留下的）不算「已排场次」：否则重抽之后仍改不了赛制，
  // 又把管理员锁回那个「请先删除场次」的死路。
  const ownSessions = sessions.filter((doc) => doc.eventKey === eventKey && !doc.voidedAt);
  if (publications.some((doc) => doc.eventKey === eventKey)) {
    return refused('该项目已经发布过成绩，不能再改赛制');
  }
  if (ownSessions.length > 0) {
    // 已抽签/排期之后，**结构**（轮次、分批口径、赛制）一动，已排的场次就作废，
    // 仍然拒绝。但「每组晋级数」是例外：它不改变分组与场次，只决定谁进决赛——
    // 而 8 道分 4 组、每组晋 3 会凑出 12 人超过决赛容量，发现时必须能改，
    // 否则管理员会被锁死在一个跑不起来的配置上（抽签时的校验见 drawMeetHeats）。
    const structural = procedure.rounds !== event.rounds
      || procedure.heatMode !== (event.heatMode || null)
      || procedure.heatCapacity !== (Number(event.heatCapacity) || 0)
      || procedure.laneCount !== (Number(event.laneCount) || 0)
      || (procedure.format || '') !== (event.format || '')
      || JSON.stringify(procedure.groups || null) !== JSON.stringify(event.groups || null);
    if (structural) {
      return refused('该项目已经排了场次，不能再改赛制；如需重排请先在赛程页「重新抽签」');
    }
  }

  const heatCount = ownSessions.filter(row => row.round === 'heat').length;
  if (procedure.advance && heatCount && procedure.advance.mode === ADVANCE_MODE.PER_HEAT
      && heatCount * procedure.advance.count > procedure.heatCapacity) {
    return refused('各组晋级人数合计超过决赛容量，请减少晋级人数或改用总成绩晋级');
  }
  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以设置赛制');
    const meet = fresh.meet;
    if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
    const current = await unchangedDoc(tx, 'sportsMeetEvents', event);
    if (!current) return refused('项目数据已变化，请刷新后重试');
    if (!isEventAlive(current) || current.meetId !== fresh.meetId) return refused('项目组别不存在或不属于本届运动会');

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const next = {
      ...current,
      revision: Number(current.revision || 0) + 1,
      rounds: procedure.rounds,
      heatMode: procedure.heatMode,
      heatCapacity: procedure.heatCapacity,
      laneCount: procedure.laneCount,
      format: procedure.format,
      groups: procedure.groups,
      advance: procedure.advance,
      procedureSetAt: now,
      updatedAt: now,
    };
    await tx.sportsMeetEvents.set(eventKey, next);
    // 赛制（轮次/分组/晋级）改了，发布赛程的「配齐」判定随之变化：递增届次赛程版本
    await tx.sportsMeets.set(fresh.meetId, {
      ...meet, scheduleRevision: scheduleRevisionOf(meet) + 1,
    });
    return ok({ event: eventSummary(next) });
  });
}

/** 删除草稿项目或取消已发布的项目，保留报名和成绩历史供存档。 */
async function removeMeetEvent(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  const eventKey = String(payload.eventKey || '').trim();
  if (!eventKey) return refused('请指定项目组别');

  if (!canManageMeet(ctx)) return refused('只有校级管理员及以上可以取消项目');
  const scoped = ctx.repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId });
  const snapshot = await scoped.sportsMeetEvents.getById(eventKey);
  const publications = snapshot
    ? await scoped.sportsMeetPublications.listByProject(eventKey) : [];
  const oldRows = publications.filter(doc => doc.official !== false && doc.status === 'published')
    .flatMap(doc => doc.rows || []);
  const affectedColleges = new Set(oldRows
    .filter(row => row.collegeId && (Number(row.points || 0) !== 0
      || Number(row.rank) === 1 || Number(row.rank) === 2 || Number(row.rank) === 3))
    .map(row => String(row.collegeId)));
  if (affectedColleges.size > MEET_CANCEL_COLLEGE_MAX) {
    return refused(`取消项目需要回滚 ${affectedColleges.size} 个学院的总榜，超过单次处理上限，请联系技术支持处理`);
  }

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以删除项目');
    const meet = fresh.meet;
    if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');

    const event = await tx.sportsMeetEvents.getById(eventKey);
    if (!event || event.meetId !== fresh.meetId) return refused('项目组别不存在或不属于本届运动会');
    if (event.status === MEET_EVENT_STATUS.DELETED) return ok({ eventKey, removed: false });

    if (!snapshot || Number(snapshot.revision || 0) !== Number(event.revision || 0)) {
      return refused('项目成绩或报名已变化，请刷新后重试');
    }
    const cancelledNow = Array.isArray(meet.cancelledPersonalEvents) ? meet.cancelledPersonalEvents : [];
    const trackCancelled = meet.status !== MEET_STATUS.DRAFT
      && countsTowardPersonalQuota(event.entryForm) && !cancelledNow.includes(eventKey);
    if (trackCancelled && cancelledNow.length >= MEET_CANCEL_PERSONAL_MAX) {
      return refused(`已取消的个人项目达到 ${MEET_CANCEL_PERSONAL_MAX} 项上限，请联系技术支持`);
    }
    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    await updateMeetStandings(tx, { schoolId: fresh.schoolId, meetId: fresh.meetId, oldRows, newRows: [], now });
    await tx.sportsMeetEvents.set(eventKey, {
      ...event, status: MEET_EVENT_STATUS.DELETED, deletedAt: now, updatedAt: now,
      revision: Number(event.revision || 0) + 1,
    });
    const count = Math.max(0, Number(meet.eventCount || 0) - 1);
    await tx.sportsMeets.set(fresh.meetId, {
      ...meet, eventCount: count, updatedAt: now, version: (meet.version || 1) + 1,
      // 项目组别减少会改变「赛程是否配齐」的判定，递增届次赛程版本
      scheduleRevision: scheduleRevisionOf(meet) + 1,
      contentRevision: Number(meet.contentRevision || 0) + 1,
      ...(trackCancelled ? { cancelledPersonalEvents: [...cancelledNow, eventKey] } : {}),
    });
    // 取消项目会撤下已发布的成绩与学院分，属于可追溯的校级操作，留一条审计。
    await tx.audit.append({
      _id: `meet_cancel_event_${fresh.meetId}_${eventKey}_${Number(event.revision || 0) + 1}`,
      action: 'cancelMeetEvent', schoolId: fresh.schoolId, meetId: fresh.meetId, eventKey,
      actorId: fresh.actorId, at: now,
    });
    return ok({ eventKey, removed: true, eventCount: count });
  });
}

/**
 * 代报时可选的学院（校管理员在学院报名工作台里选学院用）。
 *
 * 只给校级管理员及以上：学院部长只能报自己学院，不需要也不应该看到全院列表。
 */
async function listMeetColleges(payload = {}, ctx) {
  if (!meetReadable(ctx)) return refused('请先登录');
  if (ctx.meetId && !liveMeet(ctx)) return refused('运动会不存在或已删除');
  if (!canPublishMeetResult(ctx)) return refused('只有校级管理员及以上或本届总裁判可以代报其他学院');

  const keyword = String(payload.keyword || '').trim();
  let items;
  if (ctx.meet && isCollegeMeet(ctx.meet)) {
    const rows = await ctx.repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId }).sportsMeetColleges.list();
    items = rows
      .filter((doc) => doc && doc.schoolId === ctx.schoolId && doc.active !== false)
      .filter((doc) => (keyword ? String(doc.name || '').includes(keyword) : true))
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
      .map((doc) => ({ collegeId: doc.collegeId || doc._id, name: doc.name || '' }));
  } else {
    const docs = await loadColleges(ctx);
    items = docs
      .filter((doc) => doc.schoolId === ctx.schoolId && doc.status !== 'inactive')
      .filter((doc) => (keyword ? String(doc.name || '').includes(keyword) : true))
      .map((doc) => ({ collegeId: doc.collegeId || doc._id, name: doc.name || '' }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }
  // 【2026-10-28 第十轮只读审计 P2】从前是 `items.slice(0, 50)` + total：超过 50 个
  // 学院时，第 51 个起既拿不到也没有 hasMore，页面无从知道被截断了。现在按页返回，
  // 默认页大小抬到 200（一个学校的学院数远小于此），超出时明确给 hasMore/nextOffset，
  // 调���方要翻页就继续要——不再有「静默少一半学院」这种形态。
  const limit = Number.isInteger(payload.limit) && payload.limit > 0
    ? Math.min(payload.limit, MEET_COLLEGE_MAX) : MEET_COLLEGE_MAX;
  const offset = Number.isInteger(payload.offset) && payload.offset >= 0 ? payload.offset : 0;
  const page = items.slice(offset, offset + limit);
  return ok({
    items: page,
    total: items.length,
    offset,
    limit,
    hasMore: offset + page.length < items.length,
    nextOffset: offset + page.length,
  });
}

/** 列出院级运动会参赛单位（班级/分队），或校级运动会参与学院。 */
async function listMeetUnits(_payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId) return refused('请先登录');
  const meet = ctx.meet || await ctx.repo.sportsMeets.getById(ctx.meetId);
  if (!isAlive(meet) || meet.schoolId !== ctx.schoolId) return refused('运动会不存在或已删除');
  if (!canViewMeet(ctx, meet)) {
    return refused(meet.status === MEET_STATUS.DRAFT ? '运动会尚未发布' : '该院级运动会仅限主办学院成员查看');
  }
  const unitMode = meetUnitModeOf(meet);
  if (isCollegeMeet(meet) && unitMode === MEET_UNIT_MODE.NONE) {
    return ok({
      unitMode,
      units: [{ unitId: meet.hostCollegeId, name: meet.hostCollegeName || meet.hostCollegeId, order: 0 }],
    });
  }
  const rows = await ctx.repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId }).sportsMeetColleges.list();
  const units = rows
    .filter((doc) => doc && doc.schoolId === ctx.schoolId && doc.active !== false)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || compareCode(a.collegeId, b.collegeId))
    .map((doc) => ({
      unitId: doc.collegeId,
      name: doc.name || doc.collegeId,
      order: Number(doc.order) || 0,
    }));
  return ok({ unitMode, units });
}

/** 批量保存院级运动会的自定义参赛单位（班级/分队）。草稿期可增删改，报名期仅允许新增或改名。 */
async function saveMeetUnits(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId) return refused('请指定运动会');
  const parsed = parseCustomUnits(payload.units);
  if (!parsed.ok) return refused(parsed.message);
  if (parsed.units.length < 1) return refused('请至少保留一个参赛单位');

  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };
  const [preMeet, existingRows] = await Promise.all([
    ctx.meet ? Promise.resolve(ctx.meet) : ctx.repo.sportsMeets.getById(ctx.meetId),
    ctx.repo.forMeet(scope).sportsMeetColleges.list(),
  ]);
  if (!isAlive(preMeet) || preMeet.schoolId !== ctx.schoolId) return refused('运动会不存在或已删除');
  if (!isCollegeMeet(preMeet)) return refused('仅院级运动会支持自定义参赛单位');
  if (meetUnitModeOf(preMeet) !== MEET_UNIT_MODE.CUSTOM) return refused('当前运动会未启用自定义单位模式');
  if (preMeet.status !== MEET_STATUS.DRAFT && preMeet.status !== MEET_STATUS.REGISTRATION) {
    return refused('当前阶段不能再修改参赛单位');
  }

  const existingById = new Map();
  let maxNum = 0;
  for (const row of existingRows || []) {
    if (!row || !row.collegeId || row.schoolId !== ctx.schoolId || row.meetId !== ctx.meetId) continue;
    existingById.set(row.collegeId, row);
    const m = /^u(\d+)$/.exec(row.collegeId);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > maxNum) maxNum = n;
    }
  }

  for (const item of parsed.units) {
    if (!item.unitId) continue;
    const prev = existingById.get(item.unitId);
    if (!prev) return refused('存在无效的参赛单位编号，请刷新后重试');
    if (preMeet.status === MEET_STATUS.REGISTRATION && prev.active === false) {
      return refused('报名期间不能恢复草稿期已删除的参赛单位');
    }
  }

  const keepIds = new Set();
  const resolvedUnits = parsed.units.map((item, index) => {
    let unitId = item.unitId;
    if (!unitId) {
      maxNum += 1;
      unitId = `u${maxNum}`;
    }
    keepIds.add(unitId);
    return { unitId, name: item.name, order: index };
  });

  if (preMeet.status === MEET_STATUS.REGISTRATION) {
    for (const [id, doc] of existingById.entries()) {
      if (doc.active !== false && !keepIds.has(id)) {
        return refused('报名期间不能删除已有的参赛单位，仅支持新增或改名');
      }
    }
  }

  const toUpsert = resolvedUnits.filter((u) => {
    const prev = existingById.get(u.unitId);
    return !prev || prev.active === false || prev.name !== u.name || Number(prev.order) !== u.order;
  });
  const toDeactivate = preMeet.status === MEET_STATUS.DRAFT
    ? [...existingById.entries()]
      .filter(([id, doc]) => doc.active !== false && !keepIds.has(id))
      .map(([id]) => id)
    : [];

  const ops = [
    ...toUpsert.map((u) => ({ kind: 'upsert', unit: u, hasExisting: existingById.has(u.unitId) })),
    ...toDeactivate.map((id) => ({ kind: 'deactivate', unitId: id, hasExisting: true })),
  ];

  const BATCH_SIZE = 25;
  const batches = [];
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    batches.push(ops.slice(i, i + BATCH_SIZE));
  }
  if (batches.length === 0) {
    return ok({ units: resolvedUnits, unitCount: resolvedUnits.length });
  }

  // 分批事务无法整体回滚：逐批预演活跃单位数并写回 unitCount，
  // 即使后续批次因版本冲突失败，已提交批次的 unitCount 仍与库内活跃单位一致。
  const activeIds = new Set(
    [...existingById.entries()]
      .filter(([, doc]) => doc.active !== false)
      .map(([id]) => id),
  );
  const batchActiveCounts = batches.map((batch) => {
    for (const op of batch) {
      if (op.kind === 'upsert') activeIds.add(op.unit.unitId);
      else activeIds.delete(op.unitId);
    }
    return activeIds.size;
  });

  let currentVersion = Number(preMeet.version || 1);
  for (let b = 0; b < batches.length; b += 1) {
    const batch = batches[b];
    const expectedVersion = currentVersion;
    const res = await ctx.repo.transaction(async (tx) => {
      const fresh = await freshMeetContext(tx, ctx);
      if (!canManageMeet(fresh)) return refused('只有运动会管理者可以配置参赛单位');
      const meet = fresh.meet;
      if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
      if (!isCollegeMeet(meet)) return refused('仅院级运动会支持自定义参赛单位');
      if (meetUnitModeOf(meet) !== MEET_UNIT_MODE.CUSTOM) return refused('当前运动会未启用自定义单位模式');
      if (meet.status !== MEET_STATUS.DRAFT && meet.status !== MEET_STATUS.REGISTRATION) {
        return refused('当前阶段不能再修改参赛单位');
      }
      if (Number(meet.version || 1) !== expectedVersion) {
        return refused('运动会配置已变化，请刷新后重试');
      }

      // 所有读前置：仅读取本批次涉及的既有文档
      const prevById = new Map();
      for (const op of batch) {
        const id = op.kind === 'upsert' ? op.unit.unitId : op.unitId;
        if (!op.hasExisting) continue;
        const doc = await tx.sportsMeetColleges.getById(meetCollegeKey(fresh.meetId, id));
        if (doc && doc.schoolId === fresh.schoolId && doc.meetId === fresh.meetId) {
          prevById.set(id, doc);
        }
      }

      const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
      for (const op of batch) {
        if (op.kind === 'upsert') {
          const u = op.unit;
          const prev = prevById.get(u.unitId);
          await tx.sportsMeetColleges.set(meetCollegeKey(fresh.meetId, u.unitId), {
            ...(prev || {}),
            schoolId: fresh.schoolId,
            meetId: fresh.meetId,
            collegeId: u.unitId,
            name: u.name,
            kind: 'custom_unit',
            order: u.order,
            active: true,
            at: (prev && prev.at) || now,
            updatedAt: now,
          });
        } else {
          const doc = prevById.get(op.unitId);
          if (doc && doc.active !== false) {
            await tx.sportsMeetColleges.set(meetCollegeKey(fresh.meetId, op.unitId), {
              ...doc, active: false, updatedAt: now,
            });
          }
        }
      }

      const nextVersion = expectedVersion + 1;
      await tx.sportsMeets.set(fresh.meetId, {
        ...meet,
        unitCount: batchActiveCounts[b],
        updatedAt: now,
        version: nextVersion,
      });
      return ok({ nextVersion });
    });
    if (!res.ok) return res;
    currentVersion = res.data.nextVersion;
  }
  return ok({ units: resolvedUnits, unitCount: resolvedUnits.length });
}

/** 改草稿基本资料；只有草稿可改（发布后改需规则版本，本批不做）。 */
async function updateMeetDraft(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  const name = payload.name === undefined ? null : textOf(payload.name, MEET_NAME_MAX, '运动会名称');
  if (name && !name.ok) return refused(name.message);
  const start = payload.startDate === undefined ? null : dateOf(payload.startDate, '开始日期');
  if (start && !start.ok) return refused(start.message);
  const end = payload.endDate === undefined ? null : dateOf(payload.endDate, '结束日期');
  if (end && !end.ok) return refused(end.message);
  const location = payload.location === undefined ? null : String(payload.location).trim();
  if (location && location.length > LOCATION_MAX) return refused(`地点不超过 ${LOCATION_MAX} 个字`);

  // 事务内不允许整表读取：在事务外预读单位与项目清单，事务内用 meet.version 锚定并发变更。
  const preMeet = ctx.meet || await ctx.repo.sportsMeets.getById(ctx.meetId);
  const preMeetVersion = Number(preMeet && preMeet.version || 1);
  const [preUnitList, preEventList] = await Promise.all([
    payload.unitMode !== undefined
      ? ctx.repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId }).sportsMeetColleges.list()
      : Promise.resolve([]),
    isCollegeMeet(preMeet)
      ? listAliveEvents(ctx.repo.forMeet({ schoolId: ctx.schoolId, meetId: ctx.meetId }).sportsMeetEvents)
      : Promise.resolve([]),
  ]);
  const preHasMultiEvent = preEventList.some((event) => event.entryForm !== 'single');

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有运动会管理者可以修改运动会');
    const doc = fresh.meet;
    if (!isAlive(doc) || doc.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
    if (doc.status !== MEET_STATUS.DRAFT) return refused('已发布报名的运动会不能再改基本规则');

    const nextStart = start ? start.value : doc.startDate;
    const nextEnd = end ? end.value : doc.endDate;
    if (Date.parse(`${nextEnd}T00:00:00Z`) < Date.parse(`${nextStart}T00:00:00Z`)) {
      return refused('结束日期不能早于开始日期');
    }

    let nextRegMode = meetRegistrationModeOf(doc);
    let nextUnitMode = meetUnitModeOf(doc);
    let nextVisibility = meetVisibilityOf(doc);
    let nextUnitCount = Number(doc.unitCount || 0);
    if (isCollegeMeet(doc)) {
      if (payload.registrationMode !== undefined) {
        const m = String(payload.registrationMode).trim();
        if (!Object.values(MEET_REGISTRATION_MODE).includes(m)) return refused('报名模式无效');
        nextRegMode = m;
      }
      if (payload.unitMode !== undefined) {
        const u = String(payload.unitMode).trim();
        if (![MEET_UNIT_MODE.CUSTOM, MEET_UNIT_MODE.NONE].includes(u)) return refused('院级运动会参赛单位模式无效');
        nextUnitMode = u;
      }
      if (payload.visibility !== undefined) {
        const v = String(payload.visibility).trim();
        if (!Object.values(MEET_VISIBILITY).includes(v)) return refused('可见范围无效');
        nextVisibility = v;
      }
      if (nextRegMode === MEET_REGISTRATION_MODE.COLLEGE_LEAD && nextUnitMode === MEET_UNIT_MODE.CUSTOM) {
        return refused('统一选拔模式不支持自定义班级/分队，请改用学生自助报名或选择「无分队」');
      }
      if (nextRegMode !== MEET_REGISTRATION_MODE.COLLEGE_LEAD && nextUnitMode === MEET_UNIT_MODE.CUSTOM
        && preHasMultiEvent) {
        if (Number(doc.version || 1) !== preMeetVersion) {
          return refused('运动会项目配置已变化，请刷新后重试');
        }
        return refused('当前已配置多人/接力项目，自助报名不支持自定义班级/分队，请改用「无分队」或先移除多人项目');
      }
      if (nextUnitMode === MEET_UNIT_MODE.NONE) {
        const hostKey = meetCollegeKey(fresh.meetId, doc.hostCollegeId);
        const existingHost = await tx.sportsMeetColleges.getById(hostKey);
        const toDeactivate = [];
        for (const row of preUnitList || []) {
          if (!row || !row.collegeId || row.collegeId === doc.hostCollegeId || row.kind === 'host_college' || row.active === false) continue;
          const freshUnit = await tx.sportsMeetColleges.getById(meetCollegeKey(fresh.meetId, row.collegeId));
          if (freshUnit && freshUnit.schoolId === fresh.schoolId && freshUnit.meetId === fresh.meetId && freshUnit.active !== false) {
            toDeactivate.push({ key: meetCollegeKey(fresh.meetId, row.collegeId), doc: freshUnit });
          }
        }
        const nowIso = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
        if (!existingHost || existingHost.active === false) {
          await tx.sportsMeetColleges.set(hostKey, {
            ...(existingHost || {}),
            schoolId: fresh.schoolId, meetId: fresh.meetId, collegeId: doc.hostCollegeId,
            name: doc.hostCollegeName || doc.hostCollegeId, kind: 'host_college', order: 0, active: true,
            at: (existingHost && existingHost.at) || nowIso, updatedAt: nowIso,
          });
        }
        for (const item of toDeactivate) {
          await tx.sportsMeetColleges.set(item.key, { ...item.doc, active: false, updatedAt: nowIso });
        }
        nextUnitCount = 1;
      } else if (payload.unitMode !== undefined && nextUnitMode === MEET_UNIT_MODE.CUSTOM) {
        const hostKey = meetCollegeKey(fresh.meetId, doc.hostCollegeId);
        const existingHost = await tx.sportsMeetColleges.getById(hostKey);
        let activeCustomCount = 0;
        for (const row of preUnitList || []) {
          if (!row || !row.collegeId || row.kind !== 'custom_unit' || row.active === false) continue;
          const freshUnit = await tx.sportsMeetColleges.getById(meetCollegeKey(fresh.meetId, row.collegeId));
          if (freshUnit && freshUnit.schoolId === fresh.schoolId && freshUnit.meetId === fresh.meetId
            && freshUnit.kind === 'custom_unit' && freshUnit.active !== false) {
            activeCustomCount += 1;
          }
        }
        const nowIso = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
        if (existingHost && existingHost.kind === 'host_college' && existingHost.active !== false) {
          await tx.sportsMeetColleges.set(hostKey, { ...existingHost, active: false, updatedAt: nowIso });
        }
        nextUnitCount = activeCustomCount;
      }
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const next = {
      ...doc,
      name: name ? name.value : doc.name,
      startDate: nextStart,
      endDate: nextEnd,
      location: location === null ? (doc.location || '') : location,
      ...(isCollegeMeet(doc) ? {
        registrationMode: nextRegMode,
        unitMode: nextUnitMode,
        visibility: nextVisibility,
        unitCount: nextUnitCount,
      } : {}),
      updatedAt: now,
      version: (doc.version || 1) + 1,
    };
    await tx.sportsMeets.set(fresh.meetId, next);
    return ok({ meet: meetSummary(next) });
  });
}

/**
 * 赛制相关的校验：轮次、赛制、小组设置、晋级口径、每组人数。
 *
 * 抽出来是因为它有两个调用点：草稿期的 configureMeetEvent，以及报名截止后的
 * setMeetEventProcedure。两处必须用同一把尺子——否则同一个赛制在草稿期被拒、
 * 在编排期却能过，或者反过来。
 *
 * @returns {{ok:boolean, message?:string, rounds?:string, laneCount?:number,
 *   format?:string, groups?:object|null, advance?:object|null}}
 */
function procedureOf(template, payload = {}) {
  const isVersus = template.scoreType === MEET_SCORE_TYPE.VERSUS;
  const rounds = payload.rounds === undefined ? 'final' : String(payload.rounds);
  if (!['final', 'heat_final'].includes(rounds)) {
    return { ok: false, message: '轮次只能是直接决赛或预赛+决赛' };
  }
  if (rounds === 'heat_final' && isVersus) {
    return { ok: false, message: '胜负项目不支持预赛+决赛，请改用淘汰赛或循环赛' };
  }

  // 赛制：只有胜负项目有。默认单败淘汰——拔河、团体对抗绝大多数是这个赛制。
  // 双败本期未实现，这里当场拒绝：宁可配置失败，也不能按单败跑出一个看似合理、
  // 实际错误的名次（双败的第二名可能输过两场）。
  const format = isVersus ? String(payload.format || MEET_FORMAT.SINGLE_ELIM) : '';
  if (isVersus && !FORMAT_LABEL[format]) {
    return { ok: false, message: '胜负项目只支持单败淘汰、循环赛或小组+淘汰；双败本期未实现' };
  }

  // 小组+淘汰：小组赛打循环，每组前 N 出线后再打单败。
  let groups = null;
  if (format === MEET_FORMAT.GROUP_KNOCKOUT) {
    const count = Number((payload.groups && payload.groups.count) || 2);
    const advancePerGroup = Number((payload.groups && payload.groups.advancePerGroup) || 2);
    if (!Number.isInteger(count) || count < 2 || count > 8) return { ok: false, message: '小组数应为 2–8' };
    if (!Number.isInteger(advancePerGroup) || advancePerGroup < 1 || advancePerGroup > 4) {
      return { ok: false, message: '每组出线数应为 1–4' };
    }
    groups = { count, advancePerGroup };
  }

  // 晋级口径（D47）：三种都支持，逐项目选。只有预赛+决赛才有意义。
  let advance = null;
  if (rounds === 'heat_final') {
    const mode = String((payload.advance && payload.advance.mode) || ADVANCE_MODE.PER_HEAT);
    const count = Number((payload.advance && payload.advance.count) || 3);
    if (!Object.values(ADVANCE_MODE).includes(mode)) {
      return { ok: false, message: '晋级口径只能是每组前 N、总成绩前 N 或混合晋级' };
    }
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      return { ok: false, message: '晋级人数应为 1–50 的整数' };
    }
    advance = { mode, count };
  }

  // 分批口径按项目模板推导（Q1／Q3／Q4）：
  //   lane     → 一批 = 道数（分道跑，8 道场地一批 8 人/8 队）
  //   capacity → 一批 = 人数上限（不分道长跑 15、次数 10、趣味 6）
  //   single   → 不分批（田赛试跳、评分展示依次上场），只有一个场次
  //
  // 它决定的不是「一组几个人」这句描述，而是「报名人数除以几」：分几组/几枪
  // 由它算出来。所以它是赛制的一部分，放在报名截止后的编排阶段定。
  const heatMode = template.heatMode || null;
  let heatCapacity = 0;
  if (heatMode === HEAT_MODE.SINGLE) {
    // 田赛与展示类没有预赛：一个场次按抽签顺序进行到底
    if (rounds !== 'final') {
      return { ok: false, message: `${template.name}在一个场次内按顺序进行，不支持预赛+决赛` };
    }
  } else if (heatMode) {
    const fallback = Number(template.heatCapacity) || 6;
    // heatCapacity 是新字段；laneCount 是旧名，仍接受，避免旧页面调用直接报错
    const given = payload.heatCapacity !== undefined
      ? payload.heatCapacity
      : (payload.laneCount !== undefined ? payload.laneCount : fallback);
    const value = Number(given);
    if (!Number.isInteger(value)) return { ok: false, message: '每组人数应为整数' };
    if (heatMode === HEAT_MODE.LANE) {
      if (value < 2 || value > 20) {
        return { ok: false, message: '跑道数（每组人数）应为 2–20 的整数' };
      }
    } else if (value < 2 || value > 50) {
      return { ok: false, message: '每组人数上限应为 2–50 的整数' };
    }
    heatCapacity = value;
  }

  // 晋级数与分批口径的联动（用户反馈：8 个跑道分 4 组，每组晋级 3 会凑出
  // 12 人，决赛只有 8 道）。这里先挡「每组晋级数 > 每组可上场人数」——
  // 一组总共那么多人，晋级数比它还大根本选不出人来；「组数 × 每组晋级 ≤
  // 每批人数」要等抽签时组数已知再校验（见 drawMeetHeats）。
  if (advance && heatMode && advance.count > heatCapacity) {
    const unit = heatMode === HEAT_MODE.LANE ? '跑道数' : '每组人数上限';
    return { ok: false, message: `每组晋级人数不能超过${unit} ${heatCapacity} 人` };
  }

  return {
    ok: true,
    rounds,
    heatMode,
    heatCapacity,
    // 兼容旧字段：只有分道项目才有「道数」，其余记 0（与旧语义一致）
    laneCount: heatMode === HEAT_MODE.LANE ? heatCapacity : 0,
    format,
    groups,
    advance,
  };
}

/**
 * 逐项目配置（N11／N12：组别、是否预决赛、每队人数、限额、是否计分都由这里定）。
 *
 * @param {Object} payload { templateId, group, members, perCollegeLimit, rounds, scored }
 */
async function configureMeetEvent(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  const template = getTemplate(payload.templateId);
  if (!template) return refused('项目不存在或未启用');
  const group = String(payload.group || '').trim();
  if (!['male', 'female', 'mixed'].includes(group)) return refused('请选择男子/女子/混合组别');

  const isMulti = template.entryForm === 'group' || template.entryForm === 'team';
  // members = 0 表示「人数不限」：入场式展示、团体操这类项目，各院上场人数由学院自定，
  // 系统只关心「有没有报」，不关心报了几个人（用户明确要这个口径）。
  //
  // 【上限为什么不再是 200】（2026-10-22 第二轮审查 B-1）
  // 提交名单一条就是一个事务，事务预算约 100 个操作。原来这里允许配到 200 人，
  // 而提交侧 10 人以上就会撞穿预算——「配得出、报不进」。现在两处共用
  // MEET_ENTRY_MAX_MEMBERS：配置时就挡住不可能报满的人数，而不是让部长到提交
  // 那一步才收到一句开发者文案。
  const members = isMulti
    ? intOf(payload.members === undefined ? template.defaultMembers : payload.members,
      0, MEET_ENTRY_MAX_MEMBERS, '每队（组）人数')
    : { ok: true, value: 1 };
  if (!members.ok) return refused(members.message);
  // 固定人数的项目不接受改人数（两人三足 2 人、三人板鞋 3 人）
  if (template.fixedMembers && payload.members !== undefined
    && Number(payload.members) !== template.fixedMembers) {
    return refused(`${template.name}必须 ${template.fixedMembers} 人一组`);
  }

  // perCollegeLimit = 0 表示「不限」：展示类项目常常不限每院队数
  const limit = intOf(payload.perCollegeLimit === undefined ? 1 : payload.perCollegeLimit, 0, 20, '每学院上限');
  if (!limit.ok) return refused(limit.message);
  // 单人项目默认上限 3（4.2），团体/接力 1 队，多人协作 3 组；显式传值优先。
  if (payload.perCollegeLimit === undefined && template.entryForm === 'single') {
    limit.value = 3;
  } else if (payload.perCollegeLimit === undefined && template.entryForm === 'group') {
    limit.value = 3;
  } else if (payload.perCollegeLimit === undefined) {
    limit.value = 1;
  }

  const procedure = procedureOf(template, payload);
  if (!procedure.ok) return refused(procedure.message);
  const points = payload.personalPoints;
  if (points != null && (!Array.isArray(points) || points.length !== 8
    || points.some((value, index) => !Number.isInteger(value) || value < 0 || value > 1000
      || (index > 0 && value > points[index - 1])))) {
    return refused('名次分须依次填写 1–8 名的分值，使用 0–1000 的整数且不得递增');
  }
  const scored = payload.scored === undefined ? template.defaultScored : Boolean(payload.scored);
  const expectedRevision = payload.expectedRevision === undefined ? null : Number(payload.expectedRevision);
  if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
    return refused('项目版本无效，请刷新后重试');
  }

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以配置项目');
    const meet = fresh.meet;
    if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
    if (meet.status !== MEET_STATUS.DRAFT) return refused('已发布报名，不能再改项目配置');
    // 自助报名 + 自定义班级/分队下，多人/接力项目没有管理员代报入口（自助表单只支持本人单人报名），
    // 在配置阶段就封死，避免建出无人能报的项目。
    if (isCollegeMeet(meet)
      && meetRegistrationModeOf(meet) !== MEET_REGISTRATION_MODE.COLLEGE_LEAD
      && meetUnitModeOf(meet) === MEET_UNIT_MODE.CUSTOM && isMulti) {
      return refused('自助报名 + 自定义班级/分队仅支持单人项目；多人/接力请改用「无分队」或统一选拔模式');
    }

    const key = meetEventKey(fresh.meetId, template.id, group);
    const existing = await tx.sportsMeetEvents.getById(key);
    if (existing && existing.status !== MEET_EVENT_STATUS.DELETED) {
      if (payload.expectedRevision === undefined) {
        return refused('项目版本无效，请刷新后重试');
      }
      if (expectedRevision !== Number(existing.revision || 0)) {
        return refused('项目数据已变化，请刷新后重试');
      }
    }
    const resurrect = Boolean(existing && existing.status === MEET_EVENT_STATUS.DELETED);
    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const doc = {
      schoolId: fresh.schoolId,
      meetId: fresh.meetId,
      templateId: template.id,
      revision: Number(existing?.revision || 0) + 1,
      name: template.name,
      category: template.category,
      group,
      scoreType: template.scoreType,
      order: template.order,
      unit: template.unit,
      entryForm: template.entryForm,
      members: members.value,
      perCollegeLimit: limit.value,
      rounds: procedure.rounds,
      heatMode: procedure.heatMode,
      heatCapacity: procedure.heatCapacity,
      laneCount: procedure.laneCount,
      format: procedure.format,
      groups: procedure.groups,
      advance: procedure.advance,
      scored,
      personalPoints: points === undefined ? existing?.personalPoints || null : points,
      status: MEET_EVENT_STATUS.ACTIVE,
      createdAt: existing ? (existing.createdAt || now) : now,
      updatedAt: now,
    };
    await tx.sportsMeetEvents.set(key, doc);

    // 项目数按「事件条数」累加：同一项目组别重复配置是覆盖，不重复计数；
    // 软删除后复配要补回一项，否则 eventCount 会永久少一。
    const count = Number(meet.eventCount || 0) + (existing && !resurrect ? 0 : 1);
    // 【这里没有「清取消标记」的代码，是刻意的】取消标记只在运动会非草稿时写
    // （cancelMeetEvent 的 trackCancelled 条件），而本函数只允许草稿态进入
    // （见上方 status !== DRAFT 的拒绝），草稿也不会退回草稿。所以走到这里
    // cancelledPersonalEvents 必然是空数组，原来的「复活时过滤掉本项」是死分支。
    // 触发条件：将来若新增「撤回发布 / 退回草稿」，必须在这里补回清理，
    // 否则报名侧会一直按「该项目曾取消」抵扣个人名额。
    await tx.sportsMeets.set(fresh.meetId, {
      ...meet, eventCount: count, updatedAt: now, version: (meet.version || 1) + 1,
      // 新增/改性项目组别会改变赛程需求，递增届次赛程版本
      scheduleRevision: scheduleRevisionOf(meet) + 1,
    });
    // 摘要必须带上主键：调用方（页面「继续配置」回填、演示种子）都靠它指回
    // 这条项目组别。doc 是本地对象、没有 _id，直接喂给 eventSummary 会得到
    // 一个 eventKey 为 undefined 的摘要——B9 演示种子第一个撞上。
    return ok({ event: eventSummary({ ...doc, _id: key }), eventCount: count });
  });
}

/** 发布报名：必须有项目、必须有合法报名窗口（R04）。 */
async function publishMeetRegistration(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以发布报名');
    const meet = fresh.meet;
    if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
    if (meet.status !== MEET_STATUS.DRAFT) return refused('只有筹备中的运动会可以发布报名');

    // 事务内不能查集合，所以项目清单在事务外先读一次，事务内只点读校验数量。
    const openAt = timeOf(payload.openAt === undefined ? (meet.registration || {}).openAt : payload.openAt, '报名开始时间');
    if (!openAt.ok) return refused(openAt.message);
    const closeAt = timeOf(payload.closeAt === undefined ? (meet.registration || {}).closeAt : payload.closeAt, '报名截止时间');
    if (!closeAt.ok) return refused(closeAt.message);
    if (closeAt.time <= openAt.time) return refused('报名截止时间必须晚于开始时间');
    if (closeAt.time <= fresh.now.getTime()) return refused('报名截止时间必须在未来');
    // R04：不能创建/发布一个没有项目的空运动会。计数在草稿期维护，事务内点读即可。
    if (Number(meet.eventCount || 0) < 1) return refused('请先至少选择一个项目再发布报名');
    if (isCollegeMeet(meet) && meetUnitModeOf(meet) === MEET_UNIT_MODE.CUSTOM && Number(meet.unitCount || 0) < 1) {
      return refused('请先至少添加一个参赛班级/分队再发布报名');
    }

    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const next = {
      ...meet,
      status: MEET_STATUS.REGISTRATION,
      registration: { openAt: openAt.value, closeAt: closeAt.value },
      publishedAt: now,
      updatedAt: now,
      version: (meet.version || 1) + 1,
    };
    await tx.sportsMeets.set(fresh.meetId, next);
    return ok({ meet: meetSummary(next) });
  });
}

/** 列表：草稿仅管理者可见；进行中置顶；支持名称/年份/状态/学院筛选与分页。 */
async function listSportsMeets(payload = {}, ctx) {
  const fresh = ctx && ctx.school
    ? ctx
    : await buildMeetContext({
      repo: ctx.repo, actorId: ctx.actorId,
      scope: { schoolId: ctx.schoolId }, now: ctx.now,
    });
  if (!meetReadable(fresh)) return refused('请先登录');

  const keyword = String(payload.keyword || '').trim();
  const year = payload.year === undefined || payload.year === '' ? null : Number(payload.year);
  const status = String(payload.status || '').trim();
  const collegeId = String(payload.collegeId || '').trim();
  const levelFilter = String(payload.level || '').trim();
  const hostCollegeFilter = String(payload.hostCollegeId || '').trim();
  const limit = Math.min(Math.max(Number(payload.limit) || PAGE_DEFAULT, 1), PAGE_MAX);
  const offset = Math.max(Number(payload.offset) || 0, 0);
  const canManage = isSchoolOrPlatformAdmin(fresh);

  let ownLead = null;
  let canHostCollegeId = '';
  if (!canManage && fresh.schoolMember && fresh.schoolMember.status === 'active'
    && fresh.schoolMember.collegeId && ctx.repo.sportsMeetCollegeLeads) {
    ownLead = await findCollegeLeadDoc(
      ctx.repo.sportsMeetCollegeLeads,
      fresh.schoolId,
      fresh.schoolMember.collegeId,
      fresh.actorId,
      { parallel: true },
    );
    if (canHostCollegeMeet(fresh, ownLead, fresh.schoolMember.collegeId)) {
      canHostCollegeId = fresh.schoolMember.collegeId;
    }
  }

  const all = await ctx.repo.sportsMeets.listBySchool(fresh.schoolId);
  let items = all
    .filter((doc) => isAlive(doc) && doc.schoolId === fresh.schoolId)
    .filter((doc) => canViewMeet(fresh, doc, doc.hostCollegeId && doc.hostCollegeId === canHostCollegeId ? ownLead : null))
    .filter((doc) => (levelFilter ? meetLevelOf(doc) === levelFilter : true))
    .filter((doc) => (hostCollegeFilter ? doc.hostCollegeId === hostCollegeFilter : true))
    .filter((doc) => (keyword ? String(doc.name).includes(keyword) : true))
    .filter((doc) => (year === null || doc.year === year))
    .filter((doc) => (status ? doc.status === status : true));

  // 学院筛选：按「本届学院范围」的确定性主键点读，不做整表扫描。
  if (collegeId) {
    const checked = [];
    for (const doc of items) {
      const row = await ctx.repo.sportsMeetColleges.getById(meetCollegeKey(doc._id || doc.meetId, collegeId));
      if (row && row.schoolId === fresh.schoolId) checked.push(doc);
    }
    items = checked;
  }

  items.sort((a, b) => (STATUS_WEIGHT[a.status] ?? 9) - (STATUS_WEIGHT[b.status] ?? 9)
    || compareCode(b.startDate, a.startDate));

  const page = items.slice(offset, offset + limit);
  const hasMore = offset + page.length < items.length;
  return ok({
    total: items.length,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + page.length : null,
    // 页面据此决定要不要显示「发起运动会」——权限由服务端算，客户端不自己猜。
    permissions: { canManage, canCreate: canManage || Boolean(canHostCollegeId), canHostCollegeId },
    items: page.map((doc) => {
      const view = registrationView(doc, ctx.now);
      const base = meetSummary(doc);
      // 报名窗口已关但届次还挂在「报名中」：列表标签如实改成「报名已截止」，
      // 否则用户会以为还能报（服务端窗口判断在 registrationWindow）。
      return view && !view.open && doc.status === MEET_STATUS.REGISTRATION
        ? { ...base, statusLabel: view.upcoming ? '报名尚未开始' : '报名已截止', registration: view, registrationOpen: false }
        : { ...base, registration: view, registrationOpen: view ? view.open : false };
    }),
  });
}

/** 详情：草稿只有管理者能看；同时给出本届项目清单与我的权限标记。 */
async function getSportsMeet(payload = {}, ctx) {
  const targetMeetId = String((ctx && ctx.meetId) || payload.meetId || '').trim();
  const fresh = ctx && ctx.school
    ? ctx
    : await buildMeetContext({
      repo: ctx.repo, actorId: ctx.actorId,
      scope: { schoolId: ctx.schoolId, meetId: targetMeetId }, now: ctx.now,
    });
  if (!meetReadable(fresh)) return refused('请先登录');
  const meetId = targetMeetId || fresh.meetId;
  if (!meetId) return refused('请指定运动会');

  const met = fresh.meet && fresh.meetId === meetId
    ? fresh.meet
    : await ctx.repo.sportsMeets.getById(meetId);
  if (!isAlive(met) || met.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
  const detailCtx = fresh.meetId === meetId && fresh.meet === met
    ? fresh
    : { ...fresh, meetId, meet: met };

  const ownCollege = detailCtx.schoolMember ? detailCtx.schoolMember.collegeId : '';
  const lead = ownCollege
    ? await findCollegeLeadDoc(
      ctx.repo.sportsMeetCollegeLeads,
      detailCtx.schoolId,
      ownCollege,
      detailCtx.actorId,
      { parallel: true },
    )
    : null;
  const hostCollegeLead = isCollegeMeet(met) && met.hostCollegeId === ownCollege ? lead : detailCtx.hostCollegeLead;
  const enrichedCtx = { ...detailCtx, hostCollegeLead };
  if (!canViewMeet(enrichedCtx, met, hostCollegeLead)) {
    return refused(met.status === MEET_STATUS.DRAFT ? '运动会尚未发布' : '该院级运动会仅限主办学院成员查看');
  }
  const canManage = canManageMeet(enrichedCtx);
  const collegeMeetSelfReg = isCollegeMeet(met) && meetRegistrationModeOf(met) !== MEET_REGISTRATION_MODE.COLLEGE_LEAD;
  // 入口标记与报名侧同一把尺子：转校后残留的授权不能继续点亮学院工作台。
  const collegeId = canLeadCollegeMeet(enrichedCtx, lead, ownCollege) ? ownCollege : '';
  const canSelfRegister = Boolean(
    collegeMeetSelfReg
    && detailCtx.schoolMember && detailCtx.schoolMember.status === 'active'
    && detailCtx.actor && detailCtx.actor.primarySchoolId === detailCtx.schoolId
    && detailCtx.schoolMember.collegeId === met.hostCollegeId,
  );

  const events = await listEventsOf(ctx.repo, detailCtx);
  if (canManage) {
    // 管理员要能一眼看到「这个项目收了多少人」：分组、派裁判、写总结都靠这个数。
    // 只数正式名单（approved），意向不占名额（D10）；待审单独给一个数，
    // 因为待审的人还没进名单、不能算进参赛人数。
    const entries = await ctx.repo
      .forMeet({ schoolId: detailCtx.schoolId, meetId })
      .sportsMeetEntries.list();
    const counts = new Map();
    for (const doc of entries) {
      if (!doc || !doc.eventKey) continue;
      const row = counts.get(doc.eventKey) || { approved: 0, pending: 0 };
      if (doc.status === MEET_ENTRY_STATUS.APPROVED) row.approved += 1;
      else if (doc.status === MEET_ENTRY_STATUS.PENDING_REVIEW) row.pending += 1;
      counts.set(doc.eventKey, row);
    }
    for (const row of events) {
      const counted = counts.get(row.eventKey) || { approved: 0, pending: 0 };
      row.entryCount = counted.approved;
      row.pendingCount = counted.pending;
    }
  }

  return ok({
    // registration 换成人话版（open / 文本时间），页面不必再自己比时间
    meet: { ...meetSummary(met), registration: registrationView(met, detailCtx.now) },
    events,
    // canLeadCollege 决定「学院报名工作台」入口给谁看：部长与管理员，其他人不必看到
    permissions: {
      canManage,
      collegeId,
      canLeadCollege: !collegeMeetSelfReg && (Boolean(collegeId) || canPublishMeetResult(enrichedCtx)),
      canSelfRegister,
    },
  });
}

/**
 * 项目模板搜索：不依赖届次，供创建向导使用。
 *
 * 名字用 list 前缀（不是 search）：学校维度的读动作一律以 get / list 起头，
 * 这是 tests/school-write-guard.test.js 用来区分读写的唯一判据。叫 search 会被
 * 判成写动作，进而套上「故障收敛成 {ok:false}」的守卫——读失败就会被伪装成空列表。
 */
async function listSportsEventTemplates(payload = {}, ctx) {
  if (!meetReadable(ctx)) return refused('请先登录');
  const keyword = String(payload.keyword || '').trim();
  const category = String(payload.category || '').trim();
  const items = searchTemplates(keyword, { category }).map((item) => ({
    templateId: item.id,
    name: item.name,
    category: item.category,
    categoryLabel: CATEGORY_LABEL[item.category],
    scoreType: item.scoreType,
    order: item.order,
    unit: item.unit,
    entryForm: item.entryForm,
    defaultMembers: item.defaultMembers,
    fixedMembers: item.fixedMembers,
    recommendedGroups: [...item.recommendedGroups],
    defaultScored: item.defaultScored,
  }));
  return ok({
    total: items.length,
    items,
    categories: CATEGORY_ORDER.map((key) => ({ category: key, label: CATEGORY_LABEL[key] })),
  });
}

/**
 * 结束运动会：把届次推到「已结束」。
 *
 * 【为什么要有这个动作】
 * 之前状态机里有 finished 却没有入口：成绩全部发完之后，届次一直挂在
 * 「进行中」，列表里分不清哪届已经收尾。结束同时是一次**收口检查**——
 * 要求每个项目组别都已有正式发布成绩（D79：只算已发布项目），缺谁点名谁。
 *
 * 【为什么结束后还能更正】
 * D88 明确「本校校管理员可发更正；必须同步学院积分与个人荣誉」。积分与
 * 荣誉本来就在发布事务里同步累加，所以结束不锁发布——锁了更正反而违反
 * 已确认裁决。结束只改状态与时间戳。
 *
 * 幂等：已结束的届次再点一次返回成功，不重复写。
 */
async function finishSportsMeet(payload = {}, ctx) {
  if (!meetReadable(ctx) || !ctx.meetId) return refused('请先登录');
  const scope = { schoolId: ctx.schoolId, meetId: ctx.meetId };

  // 版本必须先于明细读取，才能察觉明细查询期间提交的变更。
  const meet = await ctx.repo.sportsMeets.getById(ctx.meetId);
  if (!isAlive(meet) || meet.schoolId !== ctx.schoolId) return refused('运动会不存在或已删除');
  if (!canManageMeet(ctx)) return refused('只有校级管理员及以上可以结束运动会');
  if (meet.status === MEET_STATUS.DRAFT) return refused('筹备中的运动会不能结束，请先发布报名');
  if (meet.status === MEET_STATUS.FINISHED) {
    return ok({ meet: meetSummary(meet), finished: false }); // 幂等
  }

  const scoped = ctx.repo.forMeet(scope);
  const [events, publications, entries] = await Promise.all([
    listAliveEvents(scoped.sportsMeetEvents),
    scoped.sportsMeetPublications.list(),
    scoped.sportsMeetEntries.list(),
  ]);
  const official = new Set(
    publications.filter((doc) => doc.status !== 'superseded' && doc.official !== false).map((doc) => doc.eventKey),
  );
  const participating = new Set(entries.filter(row => row.status === 'approved' || row.status === 'pending_review').map(row => row.eventKey));
  const missing = events.filter((doc) => participating.has(doc._id) && !official.has(doc._id)).map((doc) => doc.name);
  if (missing.length > 0) {
    const shown = missing.slice(0, 8).join('、');
    return refused(
      `还有 ${missing.length} 个项目没有发布成绩：${shown}${missing.length > 8 ? ' 等' : ''}`,
      { missing },
    );
  }

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以结束运动会');
    const current = fresh.meet;
    if (!isAlive(current) || current.schoolId !== fresh.schoolId) {
      return refused('运动会不存在或已删除');
    }
    if (current.status === MEET_STATUS.FINISHED) {
      return ok({ meet: meetSummary(current), finished: false });
    }
    if (registrationStillOpen(current, fresh.now) && payload.confirmCloseRegistration !== true) {
      return refused('报名尚未截止，请确认是否提前结束整届运动会');
    }
    // 【G3 并发收尾】contentRevision 只覆盖正式发布与赛程编辑；报名提交 / 审批 /
    // 撤回走的是低频 entriesRevision（见 meet-consistency.touchEvent 的 bumpEntries）。
    // 不校验它的话，7+ 项目在「读快照之后、事务提交之前」被审批一条报名时，
    // 下面按旧快照算出的 missing 里不会出现这个项目，运动会会被错误收尾成
    // 「有已通过报名、无正式成绩」。
    if (Number(current.contentRevision || 0) !== Number(meet.contentRevision || 0)
      || Number(current.entriesRevision || 0) !== Number(meet.entriesRevision || 0)
      || scheduleRevisionOf(current) !== scheduleRevisionOf(meet)
      || Number(current.version || 0) !== Number(meet.version || 0)) {
      return refused('成绩、报名或赛程数据已变化，请刷新后重试');
    }
    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const next = {
      ...current,
      status: MEET_STATUS.FINISHED,
      finishedAt: now,
      updatedAt: now,
      version: (current.version || 1) + 1,
      // N5：本届收口即卸任总裁判。总裁判的权限是「本届的」，不清掉会让下一届
      // 的发布权凭空留在上一届的总裁判手里。
      chiefJudge: current.chiefJudge && current.chiefJudge.status === 'active'
        ? { ...current.chiefJudge, status: 'revoked', revokedAt: now, revokedBy: 'meet-finished' }
        : (current.chiefJudge || null),
    };
    await tx.sportsMeets.set(fresh.meetId, next);
    return ok({ meet: meetSummary(next), finished: true });
  });
}

/**
 * 任命本届**总裁判**（B4）。
 *
 * 交给谁：本校在册、账号有效的成员。总裁判在本届内与校级管理员拥有同等的
 * 发布/更正/判定胜负/重排权限（`canPublishMeetResult`），但**不能**发起或删除
 * 运动会、不能再任命别人——权限来自 canManageMeet 与 chiefJudge 两条互不替代的判据。
 *
 * 只保留一名：同一届再任命即改派，旧的总裁判记录被覆盖（不并行两个总裁判）。
 */
async function appointMeetChiefJudge(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  const userId = String(payload.userId || '').trim();
  if (!userId) return refused('请选择总裁判');

  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以任命总裁判');
    const meet = fresh.meet;
    if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
    if (meet.status === MEET_STATUS.FINISHED || meet.status === MEET_STATUS.ARCHIVED) {
      return refused('运动会已结束，不能再任命总裁判');
    }

    const user = await tx.users.getById(userId);
    if (!user || user.platformStatus !== 'active' || user.primarySchoolId !== fresh.schoolId) {
      return refused('该账号不可用或不属于本校');
    }
    const member = await tx.schoolMembers.getById(schoolMemberKey(userId, fresh.schoolId));
    if (!member || member.status !== 'active') return refused('对方没有本校有效身份');

    const at = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const next = {
      ...meet,
      chiefJudge: {
        userId, schoolId: fresh.schoolId, meetId: fresh.meetId,
        name: user.nickName || user.realName || userId,
        status: 'active', appointedBy: fresh.actorId, appointedAt: at,
      },
      updatedAt: at,
      version: (meet.version || 1) + 1,
    };
    // 与注销共用目标账号的版本戳，覆盖事务外枚举授权之后新增的任命。
    await tx.users.set(userId, { ...user, meetRoleRevision: Number(user.meetRoleRevision || 0) + 1 });
    await tx.sportsMeets.set(fresh.meetId, next);
    return ok({ chiefJudge: next.chiefJudge });
  });
}

/** 撤销本届总裁判。留记录（status=revoked），便于事后解释「谁在任过」。 */
async function revokeMeetChiefJudge(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以撤销总裁判');
    const meet = fresh.meet;
    if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
    const chief = meet.chiefJudge;
    if (!chief || chief.status !== 'active') return refused('本届没有在任的总裁判');

    const at = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    const next = {
      ...meet,
      chiefJudge: { ...chief, status: 'revoked', revokedBy: fresh.actorId, revokedAt: at },
      updatedAt: at,
      version: (meet.version || 1) + 1,
    };
    await tx.sportsMeets.set(fresh.meetId, next);
    return ok({ chiefJudge: next.chiefJudge });
  });
}

/** 整届软删除，由届次状态统一撤下报名、成绩、总榜与荣誉。 */
async function deleteSportsMeet(payload = {}, ctx) {
  if (!ctx.meetId) return refused('请指定运动会');
  return ctx.repo.transaction(async (tx) => {
    const fresh = await freshMeetContext(tx, ctx);
    if (!canManageMeet(fresh)) return refused('只有校级管理员及以上可以删除运动会');
    const meet = fresh.meet;
    if (!isAlive(meet) || meet.schoolId !== fresh.schoolId) return refused('运动会不存在或已删除');
    const now = fresh.now instanceof Date ? fresh.now.toISOString() : String(fresh.now);
    await tx.sportsMeets.set(fresh.meetId, {
      ...meet, status: 'deleted', deletedAt: now, updatedAt: now, version: (meet.version || 1) + 1,
      ...(meet.chiefJudge?.status === 'active' ? { chiefJudge: {
        ...meet.chiefJudge, status: 'revoked', revokedAt: now, revokedBy: fresh.actorId,
      } } : {}),
    });
    // 整届删除会让赛程、成绩、总榜与荣誉一起失效，必须留下谁在什么时候删的。
    await tx.audit.append({
      _id: `meet_delete_${fresh.meetId}_${Number(meet.version || 1) + 1}`,
      action: 'deleteSportsMeet', schoolId: fresh.schoolId, meetId: fresh.meetId,
      name: meet.name || '', actorId: fresh.actorId, at: now,
    });
    return ok({ meetId: fresh.meetId });
  });
}

module.exports = {
  createSportsMeet,
  setMeetEventProcedure,
  removeMeetEvent,
  listMeetColleges,
  listMeetUnits,
  saveMeetUnits,
  updateMeetDraft,
  configureMeetEvent,
  publishMeetRegistration,
  listSportsMeets,
  getSportsMeet,
  listSportsEventTemplates,
  finishSportsMeet,
  deleteSportsMeet,
  appointMeetChiefJudge,
  revokeMeetChiefJudge,
};
