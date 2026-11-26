function aliveEventIds(events, scope) {
  return new Set(events.filter((event) => event.schoolId === scope.schoolId
    && event.meetId === scope.meetId && event.status !== 'deleted').map((event) => event._id));
}

function countRows(entries, events, scope, awardees = false) {
  const alive = aliveEventIds(events, scope);
  const byCollege = new Map();
  for (const entry of entries) {
    // 获奖人数只认正式发布的快照：草稿、预赛/分组快照不算奖牌。
    // official 缺省视为正式（与旧总榜口径一致），只有显式 false 才是非正式。
    if (awardees && (entry.status !== 'published' || entry.official === false)) continue;
    if (entry.schoolId !== scope.schoolId || entry.meetId !== scope.meetId || !alive.has(entry.eventKey)) continue;
    const rows = awardees ? (entry.rows || []) : [entry];
    for (const row of rows) {
      if (awardees && (!(Number(row.rank) >= 1 && Number(row.rank) <= 8) || !row.collegeId)) continue;
      if (!awardees && entry.status !== 'approved') continue;
      const users = byCollege.get(row.collegeId) || new Set();
      for (const userId of row.userIds || []) users.add(userId);
      byCollege.set(row.collegeId, users);
    }
  }
  return Object.fromEntries([...byCollege].map(([collegeId, users]) => [collegeId, users.size]));
}

function memoryMeetParticipantCounts(entries, events, scope) {
  return countRows(entries, events, scope);
}

function memoryMeetAwardeeCounts(publications, events, scope) {
  return countRows(publications, events, scope, true);
}

function memoryMeetOfficialCount(publications, events, scope) {
  const alive = aliveEventIds(events, scope);
  return publications.filter((entry) => entry.schoolId === scope.schoolId && entry.meetId === scope.meetId
    && entry.status === 'published' && entry.official !== false && alive.has(entry.eventKey)).length;
}

module.exports = { memoryMeetParticipantCounts, memoryMeetAwardeeCounts, memoryMeetOfficialCount };
