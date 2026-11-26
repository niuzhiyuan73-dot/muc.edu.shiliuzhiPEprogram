const { COLLECTIONS } = require('../repository.js');

/** CloudBase 聚合默认返回 20 条，显式提升到云函数单次上限 1000（覆盖全部学院）。 */
const COLLEGE_COUNT_LIMIT = 1000;
const rowsOf = result => result.list || result.data || [];
const countMap = (rows) => Object.fromEntries((rows || []).map((row) => [row.collegeId, Number(row.count) || 0]));

function commandsOf(db, command) {
  const _ = command || (db && db.command);
  const $ = _ && _.aggregate;
  if (!_ || !$) throw new Error('运动会聚合统计需要 db.command 与 db.command.aggregate');
  return { _, $ };
}

async function readMeetParticipantCounts(db, scope, command) {
  const { _, $ } = commandsOf(db, command);
  const rows = rowsOf(await db.collection(COLLECTIONS.sportsMeetEntries).aggregate()
    .match(_.and([
      { schoolId: scope.schoolId, meetId: scope.meetId, status: 'approved' },
      { collegeId: _.exists(true) },
      { collegeId: _.nin(['', null]) },
    ]))
    .lookup({ from: COLLECTIONS.sportsMeetEvents, localField: 'eventKey', foreignField: '_id', as: 'event' })
    .unwind('$event')
    .match({ 'event.schoolId': scope.schoolId, 'event.meetId': scope.meetId, 'event.status': _.neq('deleted') })
    .unwind('$userIds')
    .group({ _id: '$collegeId', users: $.addToSet('$userIds') })
    .project({ _id: 0, collegeId: '$_id', count: $.size('$users') })
    .limit(COLLEGE_COUNT_LIMIT)
    .end());
  return countMap(rows);
}

async function readMeetAwardeeCounts(db, scope, command) {
  const { _, $ } = commandsOf(db, command);
  const rows = rowsOf(await db.collection(COLLECTIONS.sportsMeetPublications).aggregate()
    .match({ schoolId: scope.schoolId, meetId: scope.meetId, status: 'published', official: _.neq(false) })
    .lookup({ from: COLLECTIONS.sportsMeetEvents, localField: 'eventKey', foreignField: '_id', as: 'event' })
    .unwind('$event')
    .match({ 'event.schoolId': scope.schoolId, 'event.meetId': scope.meetId, 'event.status': _.neq('deleted') })
    .unwind('$rows')
    // 与内存端同口径：学院编号非空、名次按数值视为 1–8；历史 rank 写成字符串
    // 时 MongoDB 的类型敏感比较会漏算，这里显式兼容。
    .match(_.and([
      { 'rows.collegeId': _.exists(true) },
      { 'rows.collegeId': _.nin(['', null]) },
    ]))
    .match({ 'rows.rank': _.in([1, 2, 3, 4, 5, 6, 7, 8, '1', '2', '3', '4', '5', '6', '7', '8']) })
    .unwind('$rows.userIds')
    .group({ _id: '$rows.collegeId', users: $.addToSet('$rows.userIds') })
    .project({ _id: 0, collegeId: '$_id', count: $.size('$users') })
    .limit(COLLEGE_COUNT_LIMIT)
    .end());
  return countMap(rows);
}

async function readMeetOfficialCount(db, scope, command) {
  const { _ } = commandsOf(db, command);
  const rows = rowsOf(await db.collection(COLLECTIONS.sportsMeetPublications).aggregate()
    .match({ schoolId: scope.schoolId, meetId: scope.meetId, status: 'published', official: _.neq(false) })
    .lookup({ from: COLLECTIONS.sportsMeetEvents, localField: 'eventKey', foreignField: '_id', as: 'event' })
    .unwind('$event')
    .match({ 'event.schoolId': scope.schoolId, 'event.meetId': scope.meetId, 'event.status': _.neq('deleted') })
    .count('total')
    .end());
  return Number(rows.length ? rows[0].total : 0) || 0;
}

module.exports = {
  COLLEGE_COUNT_LIMIT,
  readMeetParticipantCounts,
  readMeetAwardeeCounts,
  readMeetOfficialCount,
};
