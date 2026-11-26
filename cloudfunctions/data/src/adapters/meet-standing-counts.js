const { COLLECTIONS } = require('../repository.js');

const rowsOf = result => result.list || result.data || [];
const countMap = (rows) => Object.fromEntries((rows || []).map((row) => [row.collegeId, Number(row.count) || 0]));

async function readMeetParticipantCounts(db, scope) {
  const rows = rowsOf(await db.collection(COLLECTIONS.sportsMeetEntries).aggregate()
    .match({ schoolId: scope.schoolId, meetId: scope.meetId, status: 'approved', collegeId: { $exists: true, $nin: ['', null] } })
    .lookup({ from: COLLECTIONS.sportsMeetEvents, localField: 'eventKey', foreignField: '_id', as: 'event' })
    .unwind('$event')
    .match({ 'event.schoolId': scope.schoolId, 'event.meetId': scope.meetId, 'event.status': { $ne: 'deleted' } })
    .unwind('$userIds')
    .group({ _id: '$collegeId', users: { $addToSet: '$userIds' } })
    .project({ _id: 0, collegeId: '$_id', count: { $size: '$users' } })
    .end());
  return countMap(rows);
}

async function readMeetAwardeeCounts(db, scope) {
  const rows = rowsOf(await db.collection(COLLECTIONS.sportsMeetPublications).aggregate()
    .match({ schoolId: scope.schoolId, meetId: scope.meetId, status: 'published', official: { $ne: false } })
    .lookup({ from: COLLECTIONS.sportsMeetEvents, localField: 'eventKey', foreignField: '_id', as: 'event' })
    .unwind('$event')
    .match({ 'event.schoolId': scope.schoolId, 'event.meetId': scope.meetId, 'event.status': { $ne: 'deleted' } })
    .unwind('$rows')
    // 与内存端同口径：学院编号非空、名次按数值视为 1–8；历史 rank 写成字符串
    // 时 MongoDB 的类型敏感比较会漏算，这里显式兼容。
    .match({ 'rows.collegeId': { $exists: true, $nin: ['', null] } })
    .match({ $or: [
      { 'rows.rank': { $gte: 1, $lte: 8 } },
      { 'rows.rank': { $in: ['1', '2', '3', '4', '5', '6', '7', '8'] } },
    ] })
    .unwind('$rows.userIds')
    .group({ _id: '$rows.collegeId', users: { $addToSet: '$rows.userIds' } })
    .project({ _id: 0, collegeId: '$_id', count: { $size: '$users' } })
    .end());
  return countMap(rows);
}

async function readMeetOfficialCount(db, scope) {
  const rows = rowsOf(await db.collection(COLLECTIONS.sportsMeetPublications).aggregate()
    .match({ schoolId: scope.schoolId, meetId: scope.meetId, status: 'published', official: { $ne: false } })
    .lookup({ from: COLLECTIONS.sportsMeetEvents, localField: 'eventKey', foreignField: '_id', as: 'event' })
    .unwind('$event')
    .match({ 'event.schoolId': scope.schoolId, 'event.meetId': scope.meetId, 'event.status': { $ne: 'deleted' } })
    .count('total')
    .end());
  return Number(rows.length ? rows[0].total : 0) || 0;
}

module.exports = { readMeetParticipantCounts, readMeetAwardeeCounts, readMeetOfficialCount };
