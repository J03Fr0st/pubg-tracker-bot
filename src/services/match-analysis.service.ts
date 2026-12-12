import type { PubgClient, TelemetryEvent } from '@j03fr0st/pubg-ts';
import type { TelemetryRepository } from '../data/repositories/telemetry.repository';
import type {
  MatchAnalysis,
  PlayerAnalysis,
  TrackedPlayerIdentity,
} from '../types/analytics-results.types';
import type { CoachingNarration } from '../types/coaching.types';
import type { AnalyzedMatch, MatchSummary, MatchSummaryPlayer } from '../types/match.types';
import {
  CURRENT_TELEMETRY_ANALYSIS_VERSION,
  type TelemetryCacheReadResult,
} from '../types/telemetry-cache.types';
import { debug, error, warn } from '../utils/logger';
import {
  calculateLobbyDifficulty,
  calculateOpponentDifficulty,
  isBotAccountId,
  type LobbyDifficultyResult,
  type OpponentDifficultyResult,
} from '../utils/match-difficulty.util';
import type { CoachingPipelineService } from './coaching-pipeline.service';
import type { PlayerStatsService } from './player-stats.service';
import type { TelemetryProcessorService } from './telemetry-processor.service';

export interface MatchAnalysisDependencies {
  pubgClient: PubgClient;
  telemetryRepository: TelemetryRepository;
  telemetryProcessor: TelemetryProcessorService;
  playerStatsService: PlayerStatsService;
  coachingPipeline: CoachingPipelineService;
}

interface LoadedTelemetryAnalysis {
  matchAnalysis: MatchAnalysis;
  rawEvents: TelemetryEvent[];
}

interface DifficultyComputation {
  opponentDifficulty?: OpponentDifficultyResult;
  lobbyDifficulty?: LobbyDifficultyResult;
  seasonStats?: Map<string, { kd: number; adr: number }>;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class MatchAnalysisService {
  public constructor(private readonly deps: MatchAnalysisDependencies) {}

  public async analyze(summary: MatchSummary): Promise<AnalyzedMatch> {
    if (!summary.telemetryUrl) {
      debug('No telemetry URL available, skipping match analysis', {
        matchId: summary.matchId,
        outcome: 'no_telemetry_url',
      });
      return { summary };
    }

    try {
      const { matchAnalysis, rawEvents } = await this.loadOrComputeAnalysis(summary);
      const { opponentDifficulty, lobbyDifficulty, seasonStats } = await this.computeDifficulty(
        summary,
        matchAnalysis
      );
      const coachingNarration = await this.runCoaching(summary, matchAnalysis, rawEvents);

      return {
        summary,
        matchAnalysis,
        opponentDifficulty,
        lobbyDifficulty,
        seasonStats,
        coachingNarration,
      };
    } catch (err) {
      error('Match telemetry analysis failed, falling back to basic summary', {
        matchId: summary.matchId,
        reason: messageOf(err),
      });
      return { summary };
    }
  }

  private async loadOrComputeAnalysis(summary: MatchSummary): Promise<LoadedTelemetryAnalysis> {
    const requestedPlayers: TrackedPlayerIdentity[] = summary.players.map((player) => ({
      name: player.name,
      accountId: player.pubgId,
    }));

    let cached: TelemetryCacheReadResult;
    try {
      cached = await this.deps.telemetryRepository.getTelemetry(summary.matchId);
    } catch (err) {
      warn('Failed to read telemetry cache, falling back to live fetch', {
        matchId: summary.matchId,
        outcome: 'read_error',
        reason: messageOf(err),
      });
      cached = { kind: 'miss' };
    }

    switch (cached.kind) {
      case 'hit': {
        if (cached.analysisVersion === CURRENT_TELEMETRY_ANALYSIS_VERSION) {
          const missingPlayers = requestedPlayers.filter(
            (player) => !this.hasPlayerAnalysis(cached.matchAnalysis.playerAnalyses, player)
          );

          if (missingPlayers.length === 0) {
            this.backfillAccountIds(cached.matchAnalysis.playerAnalyses, requestedPlayers);
            debug('Using cached telemetry analysis', {
              matchId: summary.matchId,
              outcome: 'hit',
              analysisVersion: cached.analysisVersion,
              playerCount: requestedPlayers.length,
            });
            return { matchAnalysis: cached.matchAnalysis, rawEvents: cached.rawEvents };
          }

          debug('Computing missing player analyses from cached raw telemetry', {
            matchId: summary.matchId,
            outcome: 'hit_partial',
            analysisVersion: cached.analysisVersion,
            missingCount: missingPlayers.length,
          });
          const incremental = await this.deps.telemetryProcessor.processMatchTelemetry(
            cached.rawEvents,
            summary.matchId,
            summary.playedAt,
            missingPlayers
          );
          const mergedAnalyses = new Map(cached.matchAnalysis.playerAnalyses);
          for (const [key, analysis] of incremental.playerAnalyses) {
            mergedAnalyses.set(key, analysis);
          }
          const merged: MatchAnalysis = {
            matchId: cached.matchAnalysis.matchId,
            playerAnalyses: mergedAnalyses,
            processingTimeMs: cached.matchAnalysis.processingTimeMs + incremental.processingTimeMs,
            totalEventsProcessed: Math.max(
              cached.matchAnalysis.totalEventsProcessed,
              incremental.totalEventsProcessed
            ),
          };
          await this.saveTelemetrySafely(summary.matchId, cached.rawEvents, merged);
          return { matchAnalysis: merged, rawEvents: cached.rawEvents };
        }

        debug('Recomputing cached telemetry analysis due to version mismatch', {
          matchId: summary.matchId,
          outcome: 'hit_version_upgrade',
          cachedVersion: cached.analysisVersion,
          targetVersion: CURRENT_TELEMETRY_ANALYSIS_VERSION,
        });
        const upgraded = await this.deps.telemetryProcessor.processMatchTelemetry(
          cached.rawEvents,
          summary.matchId,
          summary.playedAt,
          requestedPlayers
        );
        await this.saveTelemetrySafely(summary.matchId, cached.rawEvents, upgraded);
        return { matchAnalysis: upgraded, rawEvents: cached.rawEvents };
      }

      case 'raw_only': {
        warn('Recomputing match analysis from cached raw telemetry', {
          matchId: summary.matchId,
          outcome: 'raw_only',
          reason: cached.reason,
        });
        const matchAnalysis = await this.deps.telemetryProcessor.processMatchTelemetry(
          cached.rawEvents,
          summary.matchId,
          summary.playedAt,
          requestedPlayers
        );
        await this.saveTelemetrySafely(summary.matchId, cached.rawEvents, matchAnalysis);
        return { matchAnalysis, rawEvents: cached.rawEvents };
      }

      case 'corrupt': {
        warn('Ignoring corrupt telemetry cache and downloading from PUBG API', {
          matchId: summary.matchId,
          outcome: 'corrupt',
          reason: cached.reason,
        });
        break;
      }

      case 'miss': {
        debug('Telemetry cache miss, downloading from PUBG API', {
          matchId: summary.matchId,
          outcome: 'miss',
        });
        break;
      }

      default: {
        const exhaustiveCheck: never = cached;
        throw new Error(`Unhandled telemetry cache result: ${String(exhaustiveCheck)}`);
      }
    }

    const rawEvents = await this.deps.pubgClient.matches.getTelemetry(summary.matchId);
    const matchAnalysis = await this.deps.telemetryProcessor.processMatchTelemetry(
      rawEvents,
      summary.matchId,
      summary.playedAt,
      requestedPlayers
    );
    await this.saveTelemetrySafely(summary.matchId, rawEvents, matchAnalysis);
    return { matchAnalysis, rawEvents };
  }

  private hasPlayerAnalysis(
    playerAnalyses: Map<string, PlayerAnalysis>,
    player: TrackedPlayerIdentity
  ): boolean {
    const primaryKey = player.accountId || player.name;
    if (playerAnalyses.has(primaryKey)) {
      return true;
    }

    if (player.accountId) {
      const byName = playerAnalyses.get(player.name);
      if (byName && (!byName.accountId || byName.accountId === player.accountId)) {
        return true;
      }
    }

    return false;
  }

  private backfillAccountIds(
    playerAnalyses: Map<string, PlayerAnalysis>,
    players: TrackedPlayerIdentity[]
  ): void {
    for (const player of players) {
      if (!player.accountId) continue;
      const analysis = playerAnalyses.get(player.accountId) ?? playerAnalyses.get(player.name);
      if (analysis && !analysis.accountId) {
        analysis.accountId = player.accountId;
      }
    }
  }

  private async saveTelemetrySafely(
    matchId: string,
    rawEvents: TelemetryEvent[],
    matchAnalysis: MatchAnalysis
  ): Promise<void> {
    try {
      await this.deps.telemetryRepository.saveTelemetry(rawEvents, matchAnalysis);
    } catch (err) {
      debug('Failed to cache telemetry analysis', {
        matchId,
        reason: messageOf(err),
      });
    }
  }

  private async computeDifficulty(
    summary: MatchSummary,
    matchAnalysis: MatchAnalysis
  ): Promise<DifficultyComputation> {
    const opponentAccountIds = this.collectOpponentAccountIds(matchAnalysis, summary.players);
    let seasonStats: Map<string, { kd: number; adr: number }> | undefined;
    let opponentDifficulty: OpponentDifficultyResult | undefined;

    if (opponentAccountIds.length > 0) {
      try {
        seasonStats = await this.deps.playerStatsService.getSeasonStats(
          opponentAccountIds,
          summary.gameMode
        );
      } catch (err) {
        warn('Opponent difficulty failed to fetch season stats', {
          matchId: summary.matchId,
          reason: messageOf(err),
        });
      }

      if (seasonStats) {
        opponentDifficulty =
          calculateOpponentDifficulty(opponentAccountIds, seasonStats) ?? undefined;
      }
    }

    let lobbyDifficulty: LobbyDifficultyResult | undefined;
    const lobbyAccountIds = Array.from(
      new Set(summary.lobbyPlayers.map((player) => player.pubgId).filter(Boolean))
    );
    if (lobbyAccountIds.length > 0) {
      const mergedSeasonStats = new Map(seasonStats ?? []);
      const humanAccountIds = lobbyAccountIds.filter((id) => !isBotAccountId(id));
      const missingHumanAccountIds = humanAccountIds.filter((id) => !mergedSeasonStats.has(id));
      if (missingHumanAccountIds.length > 0) {
        try {
          const fetchedStats = await this.deps.playerStatsService.getSeasonStats(
            missingHumanAccountIds,
            summary.gameMode
          );
          for (const [accountId, stats] of fetchedStats) {
            mergedSeasonStats.set(accountId, stats);
          }
        } catch (err) {
          warn('Lobby difficulty failed to fetch season stats', {
            matchId: summary.matchId,
            reason: messageOf(err),
          });
        }
      }

      lobbyDifficulty = calculateLobbyDifficulty(lobbyAccountIds, mergedSeasonStats) ?? undefined;
      if (lobbyDifficulty) {
        debug('Lobby difficulty computed', {
          matchId: summary.matchId,
          score: lobbyDifficulty.score,
        });
      }
      seasonStats = mergedSeasonStats;
    }

    return {
      opponentDifficulty,
      lobbyDifficulty,
      seasonStats,
    };
  }

  private collectOpponentAccountIds(
    matchAnalysis: MatchAnalysis,
    players: MatchSummaryPlayer[]
  ): string[] {
    const trackedAccountIds = new Set(players.map((player) => player.pubgId));
    const opponentAccountIds = new Set<string>();
    const addOpponent = (accountId?: string) => {
      if (!accountId || trackedAccountIds.has(accountId) || isBotAccountId(accountId)) {
        return;
      }
      opponentAccountIds.add(accountId);
    };

    for (const player of players) {
      const analysis =
        (player.pubgId ? matchAnalysis.playerAnalyses.get(player.pubgId) : undefined) ??
        matchAnalysis.playerAnalyses.get(player.name);
      if (!analysis) continue;
      for (const event of analysis.killEvents) addOpponent(event.victim?.accountId);
      for (const event of analysis.deathEvents) addOpponent(event.killer?.accountId);
      for (const event of analysis.knockdownEvents) addOpponent(event.victim?.accountId);
      for (const event of analysis.knockedDownEvents) addOpponent(event.attacker?.accountId);
    }

    return Array.from(opponentAccountIds);
  }

  private resolveCoachingTargets(summary: MatchSummary): TrackedPlayerIdentity[] {
    if (summary.monitoredAccountIds && summary.monitoredAccountIds.length > 0) {
      const monitoredSet = new Set(summary.monitoredAccountIds);
      return summary.players
        .filter((player) => monitoredSet.has(player.pubgId))
        .map((player) => ({ name: player.name, accountId: player.pubgId }));
    }

    return summary.players.map((player) => ({ name: player.name, accountId: player.pubgId }));
  }

  private async runCoaching(
    summary: MatchSummary,
    matchAnalysis: MatchAnalysis,
    rawEvents: TelemetryEvent[]
  ): Promise<CoachingNarration | undefined> {
    const coachingTargets = this.resolveCoachingTargets(summary);

    try {
      const result = await this.deps.coachingPipeline.run(
        matchAnalysis,
        coachingTargets,
        rawEvents
      );
      switch (result.kind) {
        case 'empty':
          return undefined;
        case 'failed':
          error('Coaching pipeline failed, omitting coaching narration', {
            matchId: summary.matchId,
            stage: result.stage,
            reason: result.reason,
          });
          return undefined;
        case 'ok':
          return result.narration;
        default: {
          const exhaustiveCheck: never = result;
          throw new Error(`Unhandled coaching pipeline result: ${String(exhaustiveCheck)}`);
        }
      }
    } catch (err) {
      error('Coaching pipeline failed, omitting coaching narration', {
        matchId: summary.matchId,
        reason: messageOf(err),
      });
      return undefined;
    }
  }
}
