import type { MatchAnalysis } from './analytics-results.types';
import type { CoachingNarration } from './coaching.types';
import type { LobbyDifficultyResult, OpponentDifficultyResult } from '../utils/match-difficulty.util';

export interface MatchParticipantStats {
  DBNOs: number;
  assists: number;
  boosts: number;
  damageDealt: number;
  deathType: string;
  headshotKills: number;
  heals: number;
  killPlace: number;
  killStreaks: number;
  kills: number;
  longestKill: number;
  revives: number;
  rideDistance: number;
  roadKills: number;
  swimDistance: number;
  teamKills: number;
  timeSurvived: number;
  vehicleDestroys: number;
  walkDistance: number;
  weaponsAcquired: number;
  winPlace: number;
}

export interface MatchParticipant {
  participantId: string;
  pubgId: string;
  name: string;
  stats: MatchParticipantStats;
}

export interface InterpretedRoster {
  rosterId: string;
  rank: number;
  won: boolean;
  participantIds: string[];
}

export interface InterpretedMatch {
  matchId: string;
  gameMode: string;
  mapName: string;
  duration: number;
  isCustomMatch: boolean;
  seasonState: string;
  shardId: string;
  telemetryUrl?: string;
  playedAt: Date;
  participants: MatchParticipant[];
  rosters: InterpretedRoster[];
}

export interface MatchSummaryPlayer {
  name: string;
  pubgId: string;
  stats: MatchParticipantStats;
}

export interface MatchSummaryRoster {
  rosterId: string;
  teamRank: number;
  won: boolean;
  players: MatchSummaryPlayer[];
  monitoredAccountIds: string[];
}

export interface MatchSummary {
  matchId: string;
  mapName: string;
  gameMode: string;
  playedAt: Date;
  players: MatchSummaryPlayer[];
  rosters?: MatchSummaryRoster[];
  monitoredAccountIds?: string[];
  lobbyPlayers: MatchSummaryPlayer[];
  teamRank?: number;
  telemetryUrl?: string;
}

export interface AnalyzedMatch {
  summary: MatchSummary;
  matchAnalysis?: MatchAnalysis;
  opponentDifficulty?: OpponentDifficultyResult;
  lobbyDifficulty?: LobbyDifficultyResult;
  seasonStats?: Map<string, { kd: number; adr: number }>;
  coachingNarration?: CoachingNarration;
}
