import type {
  MatchParticipantStats,
  MatchSummary,
  MatchSummaryPlayer,
  MatchSummaryRoster,
} from '../../src/types/match.types';

export const MATCH_PLAYED_AT = new Date('2026-07-14T08:00:00.000Z');

export function makeMatchParticipantStats(
  overrides: Partial<MatchParticipantStats> = {}
): MatchParticipantStats {
  return {
    DBNOs: 0,
    assists: 0,
    boosts: 0,
    damageDealt: 0,
    deathType: 'byplayer',
    headshotKills: 0,
    heals: 0,
    killPlace: 50,
    killStreaks: 0,
    kills: 0,
    longestKill: 0,
    revives: 0,
    rideDistance: 0,
    roadKills: 0,
    swimDistance: 0,
    teamKills: 0,
    timeSurvived: 0,
    vehicleDestroys: 0,
    walkDistance: 0,
    weaponsAcquired: 0,
    winPlace: 50,
    ...overrides,
  };
}

export function makeMatchSummaryRoster(
  input: Omit<MatchSummaryRoster, 'won' | 'monitoredAccountIds'> & {
    won?: boolean;
    monitoredAccountIds?: string[];
  }
): MatchSummaryRoster {
  return {
    ...input,
    won: input.won ?? input.teamRank === 1,
    monitoredAccountIds: input.monitoredAccountIds ?? input.players.map((player) => player.pubgId),
  };
}

type MatchSummaryFixtureInput = Omit<MatchSummary, 'playedAt' | 'lobbyPlayers'> & {
  playedAt?: Date;
  lobbyPlayers?: MatchSummaryPlayer[];
};

export function makeMatchSummary(input: MatchSummaryFixtureInput): MatchSummary {
  return {
    ...input,
    playedAt: input.playedAt ?? new Date(MATCH_PLAYED_AT.getTime()),
    lobbyPlayers: input.lobbyPlayers ?? input.players,
  };
}

export function matchEventAt(offsetSeconds: number): string {
  return new Date(MATCH_PLAYED_AT.getTime() + offsetSeconds * 1000).toISOString();
}
