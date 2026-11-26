const {
  memoryRatingPage, memoryRatingByUser, memoryPointsPage, memoryPointsPosition,
} = require('../server/services/rank-read-query.js');
const {
  memoryMeetParticipantCounts, memoryMeetAwardeeCounts, memoryMeetOfficialCount,
} = require('../server/services/meet-standing-query.js');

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
