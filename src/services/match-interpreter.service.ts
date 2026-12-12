import type { MatchResponse, ParticipantStats } from '@j03fr0st/pubg-ts';
import type {
  InterpretedMatch,
  InterpretedRoster,
  MatchParticipant,
  MatchParticipantStats,
  MatchSummary,
  MatchSummaryPlayer,
  MatchSummaryRoster,
} from '../types/match.types';

function interpretStats(stats: ParticipantStats): MatchParticipantStats {
  return {
    DBNOs: stats.DBNOs ?? 0,
    assists: stats.assists ?? 0,
    boosts: stats.boosts ?? 0,
    damageDealt: stats.damageDealt ?? 0,
    deathType: stats.deathType ?? '',
    headshotKills: stats.headshotKills ?? 0,
    heals: stats.heals ?? 0,
    killPlace: stats.killPlace ?? 0,
    killStreaks: stats.killStreaks ?? 0,
    kills: stats.kills ?? 0,
    longestKill: stats.longestKill ?? 0,
    revives: stats.revives ?? 0,
    rideDistance: stats.rideDistance ?? 0,
    roadKills: stats.roadKills ?? 0,
    swimDistance: stats.swimDistance ?? 0,
    teamKills: stats.teamKills ?? 0,
    timeSurvived: stats.timeSurvived ?? 0,
    vehicleDestroys: stats.vehicleDestroys ?? 0,
    walkDistance: stats.walkDistance ?? 0,
    weaponsAcquired: stats.weaponsAcquired ?? 0,
    winPlace: stats.winPlace ?? 0,
  };
}

export class MatchInterpreter {
  public interpret(response: MatchResponse): InterpretedMatch {
    const participants: MatchParticipant[] = [];
    const rosters: InterpretedRoster[] = [];
    let telemetryUrl: string | undefined;

    for (const item of response.included) {
      switch (item.type) {
        case 'participant': {
          const stats = item.attributes.stats;
          participants.push({
            participantId: item.id,
            pubgId: stats.playerId,
            name: stats.name,
            stats: interpretStats(stats),
          });
          break;
        }
        case 'roster':
          rosters.push({
            rosterId: item.id,
            rank: item.attributes.stats.rank,
            won: item.attributes.won === 'true',
            participantIds: item.relationships.participants.data.map(
              (participant) => participant.id
            ),
          });
          break;
        case 'asset':
          telemetryUrl ??= item.attributes.URL;
          break;
      }
    }

    return {
      matchId: response.data.id,
      gameMode: response.data.attributes.gameMode,
      mapName: response.data.attributes.mapName,
      duration: response.data.attributes.duration,
      isCustomMatch: response.data.attributes.isCustomMatch,
      seasonState: response.data.attributes.seasonState,
      shardId: response.data.attributes.shardId,
      ...(telemetryUrl === undefined ? {} : { telemetryUrl }),
      playedAt: new Date(response.data.attributes.createdAt),
      participants,
      rosters,
    };
  }

  public createSummary(
    match: InterpretedMatch,
    monitoredIdentifiers: readonly string[]
  ): MatchSummary | null {
    const monitoredSet = new Set(monitoredIdentifiers);
    const monitored = match.participants.filter(
      (participant) => monitoredSet.has(participant.pubgId) || monitoredSet.has(participant.name)
    );
    if (monitored.length === 0) {
      return null;
    }

    const toSummaryPlayer = (participant: MatchParticipant): MatchSummaryPlayer => ({
      name: participant.name,
      pubgId: participant.pubgId,
      stats: participant.stats,
    });

    const monitoredParticipantIds = new Set(
      monitored.map((participant) => participant.participantId)
    );
    const participantsById = new Map(
      match.participants.map((participant) => [participant.participantId, participant])
    );

    const summaryRosters: MatchSummaryRoster[] = [];
    const coveredMonitoredIds = new Set<string>();

    for (const roster of match.rosters) {
      if (!roster.participantIds.some((id) => monitoredParticipantIds.has(id))) {
        continue;
      }

      const rosterParticipants = roster.participantIds
        .map((id) => participantsById.get(id))
        .filter((participant): participant is MatchParticipant => participant !== undefined);

      const rosterMonitoredAccountIds: string[] = [];
      const seenRosterMonitored = new Set<string>();
      for (const participant of rosterParticipants) {
        if (monitoredParticipantIds.has(participant.participantId)) {
          coveredMonitoredIds.add(participant.participantId);
          if (!seenRosterMonitored.has(participant.pubgId)) {
            seenRosterMonitored.add(participant.pubgId);
            rosterMonitoredAccountIds.push(participant.pubgId);
          }
        }
      }

      summaryRosters.push({
        rosterId: roster.rosterId,
        teamRank: roster.rank,
        won: roster.won,
        players: rosterParticipants.map(toSummaryPlayer),
        monitoredAccountIds: rosterMonitoredAccountIds,
      });
    }

    for (const participant of monitored) {
      if (coveredMonitoredIds.has(participant.participantId)) {
        continue;
      }

      summaryRosters.push({
        rosterId: participant.participantId,
        teamRank: participant.stats.winPlace,
        won: participant.stats.winPlace === 1,
        players: [toSummaryPlayer(participant)],
        monitoredAccountIds: [participant.pubgId],
      });
    }

    summaryRosters.sort((a, b) => a.teamRank - b.teamRank);

    const seenPlayerIds = new Set<string>();
    const players: MatchSummaryPlayer[] = [];
    for (const roster of summaryRosters) {
      for (const player of roster.players) {
        const key = player.pubgId || player.name;
        if (!seenPlayerIds.has(key)) {
          seenPlayerIds.add(key);
          players.push(player);
        }
      }
    }

    const monitoredAccountIds = [...new Set(monitored.map((participant) => participant.pubgId))];
    const placements = new Set(monitored.map((participant) => participant.stats.winPlace));

    return {
      matchId: match.matchId,
      mapName: match.mapName,
      gameMode: match.gameMode,
      playedAt: match.playedAt,
      players,
      rosters: summaryRosters,
      monitoredAccountIds,
      lobbyPlayers: match.participants.map(toSummaryPlayer),
      ...(placements.size === 1 ? { teamRank: monitored[0].stats.winPlace } : {}),
      ...(match.telemetryUrl === undefined ? {} : { telemetryUrl: match.telemetryUrl }),
    };
  }
}
