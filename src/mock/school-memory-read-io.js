const {
  memoryRatingPage, memoryRatingByUser, memoryPointsPage, memoryPointsPosition,
} = require('../server/services/rank-read-query.js');
const {
  memoryMeetParticipantCounts, memoryMeetAwardeeCounts, memoryMeetOfficialCount,
} = require('../server/services/meet-standing-query.js');
const { aggregatePoints } = require('../server/services/school-points-service.js');

function memorySchoolReadIO(repo, list) {
  return {
    ratingPage: async (scope, options) => memoryRatingPage({
      ratings: list('memberRatings'), users: list('users'), members: list('schoolMembers'), scope, options,
    }),
    ratingByUser: async (scope, options) => memoryRatingByUser({
      ratings: list('memberRatings'), users: list('users'), members: list('schoolMembers'), scope, options,
    }),
    pointsPage: async (scope, options) => memoryPointsPage({
      members: () => repo.schoolMembers.list(), users: () => repo.users.list(), events: () => repo.events.list(),
      trainings: () => repo.associationTrainings.list(), registrations: () => repo.trainingRegistrations.list(), scope, options,
    }),
    pointsPosition: async (scope, options) => memoryPointsPosition({
      members: () => repo.schoolMembers.list(), users: () => repo.users.list(), events: () => repo.events.list(),
      trainings: () => repo.associationTrainings.list(), registrations: () => repo.trainingRegistrations.list(), scope, options,
    }),
    pointsByUsers: async (scope, { season, userIds }) => {
      if (!userIds.length) return [];
      const inScope = row => row.schoolId === scope.schoolId && row.association === scope.association;
      const points = aggregatePoints({
        events: list('events').filter(inScope),
        trainings: list('associationTrainings').filter(inScope),
        trainingRegistrations: list('trainingRegistrations').filter(inScope),
        resetTime: season.resetTime, members: userIds.map(userId => ({ userId })),
      });
      return [...points].map(([userId, score]) => ({ userId, points: score }));
    },
    meetParticipantCounts: async (scope) => memoryMeetParticipantCounts(
      list('sportsMeetEntries'), list('sportsMeetEvents'), scope,
    ),
    meetAwardeeCounts: async (scope) => memoryMeetAwardeeCounts(
      list('sportsMeetPublications'), list('sportsMeetEvents'), scope,
    ),
    meetOfficialCount: async (scope) => memoryMeetOfficialCount(
      list('sportsMeetPublications'), list('sportsMeetEvents'), scope,
    ),
  };
}

module.exports = { memorySchoolReadIO };
