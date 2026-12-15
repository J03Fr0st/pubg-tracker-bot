import type {
  LogItemPickupFromCarepackage,
  LogItemUse,
  LogPlayerKillV2,
  LogPlayerMakeGroggy,
  LogPlayerRevive,
  LogPlayerTakeDamage,
  LogPlayerUseFlareGun,
} from '@j03fr0st/pubg-ts';

// ONLY create types for our calculated results - not raw events
export interface WeaponStats {
  weaponName: string;
  kills: number;
  knockdowns: number;
  damageDealt: number;
  shotsFired: number;
  hits: number;
  longestKill: number;
  averageDistance: number;
  accuracy: number; // hits / shotsFired
  lethality: number; // kills / hits
  efficiency: number; // kills / shotsFired
}

export interface KillChain {
  startTime: Date;
  kills: LogPlayerKillV2[]; // Use existing type!
  duration: number;
  weaponsUsed: string[];
  averageTimeBetweenKills: number;
}

export interface AssistInfo {
  assistingPlayer: string;
  killedPlayer: string;
  damageDealt: number;
  damagePercentage: number;
  assistType: 'damage' | 'knockdown' | 'both';
  weapon: string;
}

export interface TrackedPlayerIdentity {
  name: string;
  accountId: string;
}

export interface PlayerTelemetry {
  playerName: string;
  accountId: string;
  matchStartTime: Date;
  killEvents: LogPlayerKillV2[];
  knockdownEvents: LogPlayerMakeGroggy[];
  damageEvents: LogPlayerTakeDamage[];
  reviveEvents: LogPlayerRevive[];
  deathEvents: LogPlayerKillV2[];
  knockedDownEvents: LogPlayerMakeGroggy[];
  /** Notable non-combat moments: key uses, care package loots, flare gun shots. */
  specialEvents: SpecialEvent[];
}

export type SpecialEvent = LogItemUse | LogItemPickupFromCarepackage | LogPlayerUseFlareGun;

export interface PlayerStats {
  playerName: string;
  weaponStats: WeaponStats[];
  killChains: KillChain[];
  calculatedAssists: AssistInfo[];
  totalDamageDealt: number;
  totalDamageTaken: number;
  kdRatio: number;
  avgKillDistance: number;
  headshotPercentage: number;
  killsPerMinute: number;
}

export interface PlayerAnalysis extends PlayerTelemetry, PlayerStats {}

export interface MatchAnalysis {
  matchId: string;
  playerAnalyses: Map<string, PlayerAnalysis>;
  /** Rebuilt from raw telemetry on cache hits. */
  lobbySpecialEvents?: SpecialEvent[];
  processingTimeMs: number;
  totalEventsProcessed: number;
}
