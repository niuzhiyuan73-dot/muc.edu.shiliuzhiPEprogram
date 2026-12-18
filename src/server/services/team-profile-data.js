const { unique } = require('./scoped-team-reads.js');

/** Current/left memberships and immutable entry snapshots both contribute history. */
async function loadTeamProfileData(ctx, userId, { football = false } = {}) {
  const repo = ctx.repo.forScope(ctx);
  // 自查本人时复用上下文里已读到的账号文档，不再点读一次。
  const userTask = userId === ctx.actorId && ctx.actor
    ? Promise.resolve(ctx.actor) : ctx.repo.users.getById(userId);
  const [mine, entries, statDocs, playerMatches, user] = await Promise.all([
    repo.teamMembers.listByUser(userId), repo.teamEventEntries.listForUser(userId),
    football ? [] : repo.teamMatchStats.listForUser(userId),
    football ? repo.teamMatches.listForPlayer(userId) : [],
    userTask,
  ]);
  const teamIds = [...new Set([...mine.map(row => row.teamId), ...entries.map(row => row.teamId)])];
  const eventIds = [...new Set(entries.map(row => row.eventId))];
  // 本页需要的场次 = 所属球队的场次（byTeams）+ 统计/出场涉及的场次（byStats / playerMatches）。
  // 原来还按 eventIds 拉整届全部比赛（含其他球队的无关场次），回来后又只按 teamId 过滤。
  const [teams, members, byTeams, byStats] = await Promise.all([
    repo.teams.listByIds(teamIds), repo.teamMembers.listByTeams(teamIds),
    repo.teamMatches.listByTeams(teamIds),
    repo.teamMatches.listByIds(statDocs.map(row => row.matchId)),
  ]);
  const matches = unique([...byTeams, ...byStats, ...playerMatches]);
  const events = await repo.teamEvents.listByIds([...new Set([
    ...eventIds, ...matches.map(row => row.eventId), ...statDocs.map(row => row.eventId),
  ])]);
  return { teams, members, entries, events, matches, statDocs, user };
}

function indexMatches(matches, field) {
  const result = new Map();
  for (const match of matches) {
    const keys = field === 'team' ? [match.teamA, match.teamB] : [match[field]];
    for (const key of new Set(keys)) {
      if (!result.has(key)) result.set(key, []);
      result.get(key).push(match);
    }
  }
  return result;
}
module.exports = { loadTeamProfileData, indexMatches };
