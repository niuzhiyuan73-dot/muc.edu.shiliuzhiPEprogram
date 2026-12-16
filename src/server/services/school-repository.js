/** 统一受范围学校仓储内核（云端与内存端共用唯一源头）。 */
const { schoolScope, requireSchoolId, SCHOOL_MEMBER_STATUS } = require('../../shared/utils/school.js');
const { MEET_COLLECTIONS, meetScope } = require('../../shared/utils/meet-scope.js');
const { attachTeamReads, unique } = require('./scoped-team-reads.js');
const { attachOverviewReads } = require('./school-overview-reads.js');
const { pageOfCollection } = require('./event-list-page.js');
const { EVENT_STATUS, TRAINING_SIGNUP_STATUS } = require('../../shared/utils/constants.js');
const { ATTENDANCE_STATUS } = require('./training-points.js');
const { applyPatch, assertPatchScopeSafe, isPartialUpdateEnabled } = require('./patch-utils.js');

// 集合清单与本地模拟仓储共用一份（src/server/services/school-collections.js）。
const {
  SCHOOL_ONLY, EVENT_SCOPED, SCOPED_COLLECTIONS, SCHOOL_COLLECTIONS, requireAssociationScope,
} = require('./school-collections.js');

/**
 * 通用「受范围仓储」。
 *
 * 协会维度与运动会维度只有 `expected` 字段不同（前者 schoolId+association，
 * 后者 schoolId+meetId），读写校验、事务内点读、局部更新、事务包装完全一致。
 */
function buildScoped(repo, io, inTx, options) {
  const { keys, scope, expectedOf, surfaceOf, mismatchMessage } = options;
  const result = { scope };

  const READ_PAGE_SIZE = 100;
  /** 分页扫描的默认上限：只拦失控调用，正常重算远低于此。 */
  const SCAN_MAX_ROWS = 50000;
  const readUpTo = async (key, where, size, afterId) => {
    const out = [];
    let cursor = typeof afterId === 'string' ? afterId : '';
    while (out.length < size) {
      const want = Math.min(size - out.length, READ_PAGE_SIZE);
      const cond = { ...where };
      if (cursor) cond._id = io.cmd.gt(cursor);
      const rows = await io.top(key, cond, [{ field: '_id', direction: 'asc' }], want);
      if (!rows || rows.length === 0) break;
      out.push(...rows);
      cursor = rows[rows.length - 1]._id;
      if (rows.length < want) break;
    }
    return out;
  };

  for (const key of keys) {
    const expected = expectedOf(key);
    const owns = (doc) => doc && Object.keys(expected).every((field) => doc[field] === expected[field]);
    const checked = (doc) => {
      for (const field of Object.keys(expected)) {
        if (doc[field] !== undefined && doc[field] !== expected[field]) throw new Error(mismatchMessage);
      }
      return { ...doc, ...expected };
    };

    const write = async (id, doc, mode) => {
      if (!id || typeof id !== 'string') throw new Error('缺少记录 ID');
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('记录内容必须为对象');
      if (doc._id !== undefined && doc._id !== id) throw new Error('记录 ID 不一致');

      if (!inTx) {
        return repo.transaction((tx) => (mode === 'insert'
          ? surfaceOf(tx, scope)[key].insert(doc)
          : surfaceOf(tx, scope)[key][mode](id, doc)));
      }

      if (mode === 'update') {
        assertPatchScopeSafe(doc, expected, mismatchMessage, id);
        const current = await io.read(key, id);
        if (!current || !owns(current)) throw new Error('记录不存在或不属于当前范围');
        const cleanPatch = {};
        for (const [k, v] of Object.entries(doc)) {
          if (k === '_id' || v === undefined) continue;
          cleanPatch[k] = v;
        }
        if (Object.keys(cleanPatch).length === 0) return current;
        const next = { ...applyPatch(current, cleanPatch), ...expected, _id: id };
        if (isPartialUpdateEnabled() && typeof io.update === 'function') {
          await io.update(key, id, cleanPatch, next);
        } else {
          await io.set(key, id, next);
        }
        return next;
      }

      const patch = checked(doc);
      const current = await io.read(key, id);
      if (current && !owns(current)) throw new Error('记录不存在或不属于当前范围');
      if (current && mode === 'insert') throw new Error('记录已存在');
      const next = { ...patch, _id: id };
      await io.set(key, id, next);
      return next;
    };

    result[key] = {
      list: () => repo[key].listByScope(scope),
      getById: async (id) => {
        const doc = await io.read(key, id);
        return owns(doc) ? doc : null;
      },
      set: (id, doc) => write(id, doc, 'set'),
      insert: (doc) => write(doc && doc._id, doc, 'insert'),
      update: (id, patch) => write(id, patch, 'update'),
      remove: async (id) => {
        if (!id || typeof id !== 'string') throw new Error('缺少记录 ID');
        const current = await io.read(key, id);
        if (!owns(current)) throw new Error('记录不存在或不属于当前范围');
        await io.remove(key, id);
      },
      /**
       * 分页扫描：逐页回调，内存只保留一页。
       *
       * 【为什么需要】`list()` 走的是 `readWhere`，云端有 1 万条硬上限；
       * 赛季积分重算要读「本协会全部签到」，超过上限就整次失败，代际永远
       * 对不齐（2026-11-28 复核）。这条原语让调用方按页累加，不再要求把
       * 整张表一次读进内存。
       *
       * 【为什么放在共享内核】两端都通过 `io.top` 取页（云端 orderBy+limit，
       * 内存端排序切片），不需要各自实现，也不会出现「云端能扫、本地不能扫」。
       *
       * @param {(rows:Array<Object>, offset:number)=>Promise<void>|void} visit 逐页回调
       * @param {{pageSize?:number, maxRows?:number}} [options]
       * @returns {Promise<number>} 实际扫描条数
       */
      scan: async (visit, options = {}) => {
        if (inTx) throw new Error(`事务内不允许条件读取（${key}），请改用 getById`);
        if (typeof visit !== 'function') throw new Error(`扫描 ${key} 需要一个逐页回调`);
        const pageSize = Math.max(1, Math.min(Number(options.pageSize) || READ_PAGE_SIZE, READ_PAGE_SIZE));
        const maxRows = Math.max(1, Number(options.maxRows) || SCAN_MAX_ROWS);
        let cursor = '';
        let total = 0;
        for (;;) {
          const where = { ...expected, ...(cursor ? { _id: io.cmd.gt(cursor) } : {}) };
          const rows = await io.top(key, where, [{ field: '_id', direction: 'asc' }], pageSize);
          if (!rows || rows.length === 0) break;
          await visit(rows, total);
          total += rows.length;
          if (total > maxRows) {
            const err = new Error(`扫描 ${key} 超过 ${maxRows} 条上限：请缩小范围，或提高调用方的扫描上限`);
            err.code = 'SCAN_CAP_EXCEEDED';
            throw err;
          }
          // 游标不前进就立即失败：某些假 DB / 桩会忽略 `_id >` 条件，那会变成
          // 死循环而不是报错（排查时最难定位的一类）。
          const next = rows[rows.length - 1]._id;
          if (!next || next === cursor) {
            const err = new Error(`扫描 ${key} 的游标没有前进（_id=${String(next)}），已中止`);
            err.code = 'SCAN_CURSOR_STUCK';
            throw err;
          }
          cursor = next;
          if (rows.length < pageSize) break;
        }
        return total;
      },
    };

    if (EVENT_SCOPED.includes(key)) {
      const scopeFields = SCHOOL_ONLY.includes(key)
        ? { schoolId: scope.schoolId }
        : { schoolId: scope.schoolId, association: scope.association };
      result[key].listByEvent = (eventId) => io.query(key, { ...scopeFields, eventId });
      result[key].listByIds = (ids) => io.byIds(key, ids, scopeFields);
    }

    if (key === 'sportsMeetEntries' || key === 'sportsMeetSessions' || key === 'sportsMeetInterests'
      || key === 'sportsMeetScores' || key === 'sportsMeetPublications'
      || key === 'sportsMeetJudgeAssignments') {
      result[key].listByProject = (projectKey) => {
        if (typeof projectKey !== 'string' || !projectKey) return Promise.resolve([]);
        return io.query(key, { ...expected, eventKey: projectKey });
      };
    }
    if (key === 'sportsMeetParticipantClaims') {
      result[key].listClaimsByIds = (ids) => {
        if (inTx) throw new Error('事务内不允许批读参赛声明');
        return io.byIds(key, ids, expected);
      };
    }
    if (key === 'sportsMeetScores' || key === 'sportsMeetJudgeAssignments') {
      result[key].listBySession = (sessionKey) => {
        if (typeof sessionKey !== 'string' || !sessionKey) return Promise.resolve([]);
        return io.query(key, { ...expected, sessionKey });
      };
    }
    if (key === 'sportsMeetJudgeAssignments') {
      result[key].listByJudge = (judgeId) => {
        if (typeof judgeId !== 'string' || !judgeId) return Promise.resolve([]);
        return io.query(key, { ...expected, judgeId });
      };
    }

    if (key === 'schoolMembers' || key === 'schoolRoles' || key === 'memberships'
      || key === 'memberRatings' || key === 'liveScores'
      || key === 'associationGroups' || key === 'associationGroupMembers') {
      const scopeFields = key === 'memberships' || key === 'memberRatings' || key === 'liveScores'
        || key === 'associationGroups' || key === 'associationGroupMembers'
        ? { schoolId: scope.schoolId, association: scope.association }
        : { schoolId: scope.schoolId };
      result[key].listByIds = async (ids) => {
        if (inTx) throw new Error(`事务内不允许条件读取（${key}），请改用 getById`);
        if (key === 'liveScores' && repo[key] && typeof repo[key].listByIds === 'function') {
          const rows = await repo[key].listByIds(ids, scopeFields);
          return (rows || []).filter((doc) => owns(doc));
        }
        return io.byIds(key, ids, scopeFields);
      };
    }

    if (key === 'schoolMembers') {
      result[key].listByStatus = async (status, options = {}) => {
        if (inTx) throw new Error('事务内不允许条件读取（schoolMembers），请改用 getById');
        if (typeof status !== 'string' || !status) return { rows: [], hasMore: false };
        const limit = Math.max(1, Math.min(Number(options.limit) || 50, 200));
        const afterId = typeof options.afterId === 'string' ? options.afterId : '';
        const where = { schoolId: scope.schoolId, status };
        if (typeof options.collegeId === 'string' && options.collegeId) where.collegeId = options.collegeId;
        const rows = await readUpTo('schoolMembers', where, limit + 1, afterId);
        return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
      };
      result[key].countByStatus = (status) => {
        if (inTx) throw new Error('事务内不允许条件读取（schoolMembers），请改用 getById');
        return io.count('schoolMembers', { schoolId: scope.schoolId, status: String(status || '') });
      };
      result[key].listByStudentId = (studentId) => {
        if (inTx) throw new Error('事务内不允许条件读取（schoolMembers），请改用 getById');
        if (typeof studentId !== 'string' || !studentId) return Promise.resolve([]);
        return io.query('schoolMembers', { schoolId: scope.schoolId, studentId });
      };
    }
  }

  if (result.matches) {
    result.matches.listPage = (options) => {
      if (inTx) throw new Error('事务内不允许条件读取（matches），请改用 getById');
      return io.matchPage(scope, options);
    };
    result.matches.listSince = (sinceIso) => {
      const where = { schoolId: scope.schoolId, association: scope.association };
      if (typeof sinceIso === 'string' && sinceIso) where.matchTime = io.cmd.gte(sinceIso);
      return io.query('matches', where);
    };
    result.matches.listMineSince = (userId, sinceIso) => {
      if (inTx) throw new Error('事务内不允许条件读取（matches），请改用 getById');
      if (typeof userId !== 'string' || !userId) return Promise.resolve([]);
      const where = { schoolId: scope.schoolId, association: scope.association };
      if (typeof sinceIso === 'string' && sinceIso) where.matchTime = io.cmd.gte(sinceIso);
      return Promise.all([
        io.query('matches', { ...where, teamA: userId }),
        io.query('matches', { ...where, teamB: userId }),
      ]).then((rows) => unique(rows.flat()));
    };
  }

  if (result.memberships) result.memberships.listCollegeMembers = (collegeId) => {
    if (inTx) throw new Error('事务内不允许学院候选查询');
    if (typeof collegeId !== 'string' || !collegeId) return Promise.resolve([]);
    return io.query('memberships', {
      schoolId: scope.schoolId, association: scope.association, collegeId, status: 'active',
    });
  };

  for (const key of ['trainingRegistrations', 'associationGroupMembers', 'memberRatings', 'ratingAdjustments']) {
    if (!result[key]) continue;
    result[key].listByUser = (userId) => {
      if (inTx) throw new Error(`事务内不允许条件读取（${key}），请改用 getById`);
      if (typeof userId !== 'string' || !userId) return Promise.resolve([]);
      return io.query(key, { schoolId: scope.schoolId, association: scope.association, userId });
    };
  }

  for (const key of ['sportsMeetInterests', 'sportsMeetEntries']) {
    if (!result[key]) continue;
    const actorField = key === 'sportsMeetEntries' ? 'userIds' : 'userId';
    result[key].listByUser = (userId) => {
      if (inTx) throw new Error(`事务内不允许条件读取（${key}），请改用 getById`);
      if (typeof userId !== 'string' || !userId) return Promise.resolve([]);
      return io.query(key, { ...expectedOf(key), [actorField]: userId });
    };
  }

  if (result.sportsMeetEntries) {
    result.sportsMeetEntries.participantCountsByCollege = () => {
      if (inTx) throw new Error('事务内不允许统计运动会参赛人数');
      return io.meetParticipantCounts(expectedOf('sportsMeetEntries'));
    };
  }

  if (result.sportsMeetPublications) {
    result.sportsMeetPublications.awardeeCountsByCollege = () => {
      if (inTx) throw new Error('事务内不允许统计运动会获奖人数');
      return io.meetAwardeeCounts(expectedOf('sportsMeetPublications'));
    };
    result.sportsMeetPublications.countOfficial = () => {
      if (inTx) throw new Error('事务内不允许统计运动会正式成绩');
      return io.meetOfficialCount(expectedOf('sportsMeetPublications'));
    };
    result.sportsMeetPublications.listByParticipant = (userId) => {
      if (inTx) throw new Error('事务内不允许条件读取（sportsMeetPublications），请改用 getById');
      if (typeof userId !== 'string' || !userId) return Promise.resolve([]);
      return io.query('sportsMeetPublications', { ...expectedOf('sportsMeetPublications'), 'rows.userIds': userId });
    };
  }

  if (result.trainingRegistrations) {
    const confirmedWhere = {
      ...expectedOf('trainingRegistrations'),
      attendanceStatus: ATTENDANCE_STATUS.CONFIRMED, signupStatus: TRAINING_SIGNUP_STATUS.REGISTERED,
    };
    result.trainingRegistrations.hasConfirmed = async () => {
      if (inTx) throw new Error('事务内不允许查询已确认签到');
      return (await io.top('trainingRegistrations', confirmedWhere, [], 1)).length > 0;
    };
    result.trainingRegistrations.confirmedPage = (trainingId, afterId, limit) => {
      if (inTx) throw new Error('事务内不允许查询已确认签到');
      if (typeof trainingId !== 'string' || !trainingId) throw new Error('缺少训练编号');
      return readUpTo('trainingRegistrations', { ...confirmedWhere, trainingId }, limit, afterId);
    };
    result.trainingRegistrations.listByTraining = (trainingId) => {
      if (inTx) throw new Error('事务内不允许条件读取（trainingRegistrations），请改用 getById');
      if (typeof trainingId !== 'string' || !trainingId) return Promise.resolve([]);
      return io.query('trainingRegistrations', {
        schoolId: scope.schoolId, association: scope.association, trainingId,
      });
    };
  }

  if (result.events) {
    result.events.hasFinished = async () => {
      if (inTx) throw new Error('事务内不允许查询已结束赛事');
      return (await io.top('events', { ...expectedOf('events'), status: EVENT_STATUS.FINISHED }, [], 1)).length > 0;
    };
  }

  if (result.schoolMembers && result.trainingRegistrations) {
    result.schoolMembers.pointsRebuildPage = (afterId, limit) => {
      if (inTx) throw new Error('事务内不允许分页读取会员积分');
      return readUpTo('schoolMembers', expectedOf('schoolMembers'), limit, afterId);
    };
    result.schoolMembers.readPointsByUsers = (season, userIds) => {
      if (inTx) throw new Error('事务内不允许聚合会员积分');
      return io.pointsByUsers(scope, { season, association: scope.association, userIds });
    };
  }

  if (result.associationGroupMembers) {
    result.associationGroupMembers.listByGroup = (groupId) => {
      if (inTx) throw new Error('事务内不允许条件读取（associationGroupMembers），请改用 getById');
      if (typeof groupId !== 'string' || !groupId) return Promise.resolve([]);
      return io.query('associationGroupMembers', {
        schoolId: scope.schoolId, association: scope.association, groupId,
      });
    };
  }

  if (result.memberRatings) {
    const rankedWhere = ({
      pool, gender = null, memberStatus = SCHOOL_MEMBER_STATUS.ACTIVE, minElo = null,
      missingProfile = false, missingSortKeys = false,
    }) => {
      const where = {
        schoolId: scope.schoolId,
        association: scope.association,
        matchCount: io.cmd.gt(0),
      };
      if (pool) where.pool = pool;
      if (missingProfile) {
        where.memberStatus = io.cmd.exists(false);
        return where;
      }
      // 物化排序键巡检：建档/结算/档案同步/调分四个写入口都会写 sortElo 等五段键。
      // 缺字段只可能来自绕过写路径的导入或控制台手改；keyset 翻页会静默漏人，
      // 所以给 diagnose 一个可核对的数字，而不是让问题只体现在名次上。
      if (memberStatus) where.memberStatus = memberStatus;
      if (gender) where.gender = gender;
      if (minElo !== null && minElo !== undefined) where.elo = io.cmd.gt(minElo);
      if (missingSortKeys) {
        return io.cmd.and([where, io.cmd.or(
          ['sortElo', 'sortWinRate', 'sortWins', 'sortLast', 'userId']
            .map(field => ({ [field]: io.cmd.exists(false) })),
        )]);
      }
      return where;
    };
    result.memberRatings.listTop = (options = {}) => {
      if (inTx) throw new Error('事务内不允许条件读取（memberRatings），请改用 getById');
      const limit = Math.max(1, Math.min(Number(options.limit) || 10, 100));
      return io.top('memberRatings', rankedWhere(options), [
        { field: 'elo', direction: 'desc' },
        { field: 'wins', direction: 'desc' },
        { field: '_id', direction: 'asc' },
      ], limit);
    };
    result.memberRatings.countRanked = (options = {}) => {
      if (inTx) throw new Error('事务内不允许条件读取（memberRatings），请改用 getById');
      return io.count('memberRatings', rankedWhere(options));
    };
    // 权威有效评级：账号 active/本校 + 会籍 active + 评级池/性别/场次/在册状态。
    // 分页、总数与完整排序键之前的人数都在数据库适配器内完成。
    result.memberRatings.listEffectivePage = (options = {}) => {
      if (inTx) throw new Error('事务内不允许条件读取（memberRatings），请改用 getById');
      if (!io.ratingPage) throw new Error('有效评级分页适配器未接入');
      return io.ratingPage(scope, options);
    };
    result.memberRatings.getEffectiveRating = (options = {}) => {
      if (inTx) throw new Error('事务内不允许条件读取（memberRatings），请改用 getById');
      if (!io.ratingByUser) throw new Error('有效评级适配器未接入');
      return io.ratingByUser(scope, options);
    };
  }

  if (!inTx) result.transaction = (fn, options) => repo.transaction((tx) => fn(surfaceOf(tx, scope)), options);
  attachTeamReads(result, { inTx, query: io.query, byIds: io.byIds, command: io.cmd });
  attachOverviewReads(result, { inTx, top: io.top, count: io.count, command: io.cmd });

  if (result.schoolMembers) {
    result.schoolMembers.listDirectoryPage = (options) => {
      if (inTx) throw new Error('事务内不允许查询会员目录');
      return io.memberPage(scope, options);
    };
    result.schoolMembers.countDirectory = (options) => {
      if (inTx) throw new Error('事务内不允许查询会员目录');
      if (!io.memberCount) throw new Error('会员目录计数适配器未接入');
      return io.memberCount(scope, options);
    };
    // 积分榜与积分搜索共用：数据库内完成资格、积分、关键词、keyset 与名次计数。
    result.schoolMembers.listPointsPage = (options = {}) => {
      if (inTx) throw new Error('事务内不允许查询积分榜');
      if (!io.pointsPage) throw new Error('积分分页适配器未接入');
      return io.pointsPage(scope, { ...options, association: scope.association });
    };
    result.schoolMembers.getPointsPosition = (options = {}) => {
      if (inTx) throw new Error('事务内不允许查询积分榜');
      if (!io.pointsPosition) throw new Error('积分名次适配器未接入');
      return io.pointsPosition(scope, { ...options, association: scope.association });
    };
  }

  for (const key of ['events', 'collegeEvents']) {
    if (!result[key]) continue;
    result[key].listPage = (options) => {
      if (inTx) throw new Error(`事务内不允许分页读取（${key}），请改用 getById`);
      return pageOfCollection(io, scope, key, options);
    };
  }

  return result;
}

function attachSchoolRepository(repo, io, inTx) {
  repo.personalSports = {
    readPage: (source, auth, query) => {
      if (inTx) throw new Error('事务内不允许个人体育查询');
      if (!io.personalPage) throw new Error('个人体育查询适配器未接入');
      return io.personalPage(source, auth, query);
    },
  };

  for (const key of SCHOOL_COLLECTIONS) {
    repo[key] = {
      getById: (id) => io.read(key, id),
      set: (id, doc) => io.set(key, id, doc),
      list: () => io.query(key, {}),
      ...(typeof io.remove === 'function' ? { remove: (id) => io.remove(key, id) } : {}),
      ...(typeof io.update === 'function' ? { update: (id, patch, fallback) => io.update(key, id, patch, fallback) } : {}),
    };
  }

  for (const key of SCOPED_COLLECTIONS) {
    repo[key].listByScope = (input) => {
      const scope = schoolScope(input);
      return io.query(key, SCHOOL_ONLY.includes(key) ? { schoolId: scope.schoolId } : scope);
    };
  }

  for (const key of SCHOOL_ONLY) {
    repo[key].listBySchool = (schoolId) => io.query(key, { schoolId: String(schoolId || '') });
  }
  repo.schoolMembers.listByIdsInSchool = (schoolId, ids) => {
    if (inTx) throw new Error('事务内不允许条件读取（schoolMembers），请改用 getById');
    return io.byIds('schoolMembers', ids, { schoolId: requireSchoolId(schoolId) });
  };
  // 学籍变更跨本校多个项目，复用 by_scope_user，按本人查询已有档案。
  repo.memberRatings.listForProfile = (schoolId, userId, associations) => {
    if (inTx) throw new Error('事务内不允许查询评级档案，请改用 getById');
    requireSchoolId(schoolId);
    if (typeof userId !== 'string' || !userId) throw new Error('评级档案查询缺少用户编号');
    if (!associations.length) return Promise.resolve([]);
    return io.query('memberRatings', { schoolId, association: io.cmd.in(associations), userId });
  };
  if (repo.schoolAssociations) {
    repo.schoolAssociations.listBySchool = (schoolId) => {
      if (inTx) throw new Error('事务内不允许按校列举协会配置，请改用 getById');
      return io.query('schoolAssociations', { schoolId: String(schoolId || '') });
    };
  }
  for (const key of MEET_COLLECTIONS) {
    repo[key].listBySchool = (schoolId) => io.query(key, { schoolId: String(schoolId || '') });
  }
  for (const key of MEET_COLLECTIONS) {
    repo[key].listByScope = (input) => {
      const scope = meetScope(input);
      return io.query(key, { schoolId: scope.schoolId, meetId: scope.meetId });
    };
  }

  // 跨校邀请赛的两张从属表按赛事编号读取，但**归属字段是主办学校**：
  // 客校报名行的 schoolId 写的是 event.schoolId（见 exchange-service 的报名写入），
  // 所以这里不能用 ctx.schoolId 充当范围，必须由调用方传赛事自身的
  // { schoolId: event.schoolId, association }。
  // 2026-11-28：原先只按 eventId 查，把归属校验全留给调用方；与本轮其它 8 个
  // EVENT_SCOPED 集合口径不一致，补上显式范围。
  repo.exchangeSignups.listByEvent = (eventId, schoolScope) => io.query('exchangeSignups', {
    ...requireAssociationScope(schoolScope, 'exchangeSignups.listByEvent'), eventId,
  });
  repo.exchangeMatches.listByEvent = (eventId, schoolScope) => io.query('exchangeMatches', {
    ...requireAssociationScope(schoolScope, 'exchangeMatches.listByEvent'), eventId,
  });

  repo.forScope = (input) => {
    const scope = schoolScope(input);
    return buildScoped(repo, io, inTx, {
      keys: SCOPED_COLLECTIONS,
      scope,
      expectedOf: (key) => (SCHOOL_ONLY.includes(key)
        ? { schoolId: scope.schoolId }
        : { schoolId: scope.schoolId, association: scope.association }),
      surfaceOf: (tx, next) => tx.forScope(next),
      mismatchMessage: '不能写入其他学校或协会的数据',
    });
  };

  repo.forMeet = (input) => {
    const scope = meetScope(input);
    return buildScoped(repo, io, inTx, {
      keys: MEET_COLLECTIONS,
      scope,
      expectedOf: () => ({ schoolId: scope.schoolId, meetId: scope.meetId }),
      surfaceOf: (tx, next) => tx.forMeet(next),
      mismatchMessage: '不能写入其他学校或其他运动会的数据',
    });
  };

  return repo;
}

module.exports = {
  SCHOOL_COLLECTIONS,
  SCOPED_COLLECTIONS,
  MEET_COLLECTIONS,
  attachSchoolRepository,
};
