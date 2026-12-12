import type { Player, PubgClient } from '@j03fr0st/pubg-ts';
import { type APIEmbed, EmbedBuilder } from 'discord.js';
import type { MatchDeliveryRepository } from '../data/repositories/match-delivery.repository';
import type { PlayerRepository } from '../data/repositories/player.repository';
import type { ProcessedMatchRepository } from '../data/repositories/processed-match.repository';
import type { PendingDeliveryStats } from '../types/match-delivery.types';
import { createEmbedBatches } from '../utils/embed-batching.util';
import type { HealthStatusTracker } from '../utils/health-status.util';
import { debug, error, info, monitor, success, warn } from '../utils/logger';
import type { DiscordBotService } from './discord-bot.service';
import type { MatchPresentationService } from './match-presentation.service';
import type { MatchProcessingService } from './match-processing.service';

const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;
const DEFAULT_BASE_RETRY_DELAY_MS = 60_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 1_800_000;

export interface MatchMonitorOptions {
  checkIntervalMs: number;
  channelId: string;
  maxMatchesToProcess: number;
  maxDeliveryAttempts?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  now?: () => Date;
}

export interface MatchMonitorDependencies {
  discordBot: DiscordBotService;
  pubgClient: PubgClient;
  playerRepository: PlayerRepository;
  processedMatchRepository: ProcessedMatchRepository;
  matchDeliveryRepository: MatchDeliveryRepository;
  matchProcessing: MatchProcessingService;
  matchPresentation: MatchPresentationService;
  healthTracker?: HealthStatusTracker;
  options: MatchMonitorOptions;
}

export class MatchMonitorService {
  private readonly deps: MatchMonitorDependencies;
  private isRunning = false;
  private shouldStop = false;
  private activeDelayCancel: (() => void) | null = null;
  private monitoringPromise: Promise<void> | null = null;

  public constructor(dependencies: MatchMonitorDependencies) {
    this.deps = dependencies;

    const { maxMatchesToProcess } = this.deps.options;
    if (
      !Number.isFinite(maxMatchesToProcess) ||
      !Number.isInteger(maxMatchesToProcess) ||
      maxMatchesToProcess <= 0
    ) {
      throw new Error('maxMatchesToProcess must be a positive finite integer');
    }

    monitor(
      `Match monitor configured with: checkInterval=${this.deps.options.checkIntervalMs}ms, maxMatches=${this.deps.options.maxMatchesToProcess}`
    );
  }

  private getNow(): Date {
    return this.deps.options.now ? this.deps.options.now() : new Date();
  }

  public async startMonitoring(): Promise<void> {
    if (this.isRunning) {
      warn('Match monitoring is already running');
      return;
    }

    if (this.deps.options.channelId === '') {
      error('DISCORD_CHANNEL_ID is not set');
      return;
    }

    try {
      await this.deps.discordBot.validateChannelAccess(this.deps.options.channelId);
    } catch (err) {
      error(
        'Discord channel access validation failed. Match monitoring will not start:',
        err as Error
      );
      throw err;
    }

    monitor('Match monitoring started');
    this.isRunning = true;
    this.shouldStop = false;
    this.deps.healthTracker?.markMonitoringActive(true);

    const runLoop = async (): Promise<void> => {
      try {
        while (!this.shouldStop) {
          const startTime = Date.now();

          try {
            await this.checkNow();
            this.deps.healthTracker?.recordCycleCompleted(this.getNow());
          } catch (err) {
            const errObj = err instanceof Error ? err : new Error(String(err));
            error('Error during match check:', errObj);
            this.deps.healthTracker?.recordCycleError(errObj.message, this.getNow());
            if (!this.shouldStop) {
              await this.delay(5000);
            }
          }

          const elapsedTime = Date.now() - startTime;
          const delayTime = Math.max(0, this.deps.options.checkIntervalMs - elapsedTime);

          if (!this.shouldStop) {
            await this.delay(delayTime);
          }
        }
      } finally {
        this.activeDelayCancel = null;
        this.isRunning = false;
        this.monitoringPromise = null;
        this.deps.healthTracker?.markMonitoringActive(false);
        monitor('Match monitoring stopped');
      }
    };

    const loopPromise = runLoop();
    this.monitoringPromise = loopPromise;
    await loopPromise;
  }

  public stopMonitoring(): void {
    if (!this.isRunning) {
      warn('Match monitoring is not running');
      return;
    }

    monitor('Stopping match monitoring...');
    this.shouldStop = true;
    this.activeDelayCancel?.();
  }

  public async stopAndWait(timeoutMs: number): Promise<boolean> {
    this.stopMonitoring();

    const pending = this.monitoringPromise;
    if (!pending) {
      return true;
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      pending.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);

    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }

    return completed;
  }

  private async delay(ms: number): Promise<void> {
    if (this.shouldStop || ms <= 0) {
      return;
    }

    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.activeDelayCancel = null;
        resolve();
      }, ms);

      this.activeDelayCancel = () => {
        clearTimeout(timer);
        this.activeDelayCancel = null;
        resolve();
      };
    });
  }

  public async checkNow(): Promise<void> {
    const cycleStartTime = Date.now();
    const { channelId, maxMatchesToProcess } = this.deps.options;
    const maxDeliveryAttempts =
      this.deps.options.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS;
    const baseRetryDelayMs = this.deps.options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
    const maxRetryDelayMs = this.deps.options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;

    const players = await this.deps.playerRepository.getAllPlayers();

    if (players.length === 0) {
      debug('No players to monitor, skipping check');
      return;
    }

    const allPlayersData: Player[] = [];
    for (const player of players) {
      try {
        const playerResponse = await this.deps.pubgClient.players.getPlayerById(player.pubgId);
        const playerList = Array.isArray(playerResponse.data)
          ? playerResponse.data
          : playerResponse.data
            ? [playerResponse.data as Player]
            : [];
        const playerData = playerList[0];

        if (!playerData) {
          warn('PUBG API returned no player record for monitored account', {
            pubgId: player.pubgId,
            playerName: player.name,
          });
          continue;
        }

        allPlayersData.push(playerData);
        await this.deps.playerRepository.savePlayer({
          id: playerData.id,
          type: playerData.type,
          attributes: playerData.attributes,
          relationships: playerData.relationships,
        });
      } catch (err) {
        warn('Failed to fetch monitored player by account ID', {
          pubgId: player.pubgId,
          playerName: player.name,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const playerMatchInfo = allPlayersData
      .map((player) => {
        const matchCount = player.relationships?.matches?.data?.length ?? 0;
        const displayName = player.attributes?.name ?? player.id;
        return `${displayName}(${matchCount})`;
      })
      .join(', ');
    info(`Checking for new matches for ${players.length} players: ${playerMatchInfo}`);

    const candidateMatchIdSet = new Set<string>();
    for (const player of allPlayersData) {
      const matches = player.relationships?.matches?.data?.slice(0, 5) ?? [];
      for (const match of matches) {
        if (match.id) {
          candidateMatchIdSet.add(match.id);
        }
      }
    }
    const candidateMatchIds = [...candidateMatchIdSet];

    const alreadyProcessed =
      await this.deps.processedMatchRepository.findProcessedMatchIds(candidateMatchIds);
    const discoveredCount = await this.deps.matchDeliveryRepository.recordDiscoveredMatches(
      channelId,
      candidateMatchIds,
      alreadyProcessed
    );

    const eligibleDeliveries = await this.deps.matchDeliveryRepository.findEligibleDeliveries(
      channelId,
      this.getNow(),
      maxMatchesToProcess
    );

    const monitoredAccountIds = players.map((player) => player.pubgId);
    let processedCount = 0;
    let failedCount = 0;

    if (eligibleDeliveries.length > 0) {
      monitor(`Found ${eligibleDeliveries.length} eligible match deliveries to process`);
      this.deps.healthTracker?.recordProgress(this.getNow());
    }

    for (const delivery of eligibleDeliveries) {
      if (this.shouldStop) {
        break;
      }

      try {
        const { matchId, sentBatchCount, totalBatches, batchPayload } = delivery;
        if (totalBatches !== null && sentBatchCount === totalBatches) {
          await this.deps.matchDeliveryRepository.markCompleted(matchId, channelId, totalBatches);
          this.deps.healthTracker?.recordProgress(this.getNow());
          processedCount += 1;
          continue;
        }

        // The checkpoint indexes the original payload. Analysis and batch boundaries
        // can change on a retry (for example when telemetry becomes unavailable).
        let batches: EmbedBuilder[][];
        if (batchPayload !== null) {
          const saved = JSON.parse(batchPayload);
          if (
            !Array.isArray(saved) ||
            saved.length !== totalBatches ||
            sentBatchCount > saved.length ||
            saved.some((batch) => !Array.isArray(batch) || !batch.length)
          ) {
            throw new Error('Invalid saved Discord batches');
          }
          batches = saved.map((batch) => batch.map((embed: APIEmbed) => EmbedBuilder.from(embed)));
        } else {
          if (sentBatchCount > 0) {
            throw new Error(
              'Missing original Discord batches for partial delivery. Reset the match to replay it.'
            );
          }
          const processed = await this.deps.matchProcessing.loadAndAnalyzeMatch(
            matchId,
            monitoredAccountIds
          );
          if (!processed.analyzedMatch) {
            warn('Match contains no monitored players; marking delivery completed', {
              matchId,
              outcome: 'no_monitored_players',
            });
            await this.deps.matchDeliveryRepository.markCompleted(matchId, channelId, 0);
            this.deps.healthTracker?.recordProgress(this.getNow());
            continue;
          }
          batches = createEmbedBatches(
            this.deps.matchPresentation.createEmbeds(processed.analyzedMatch)
          );
          if (batches.length === 0) throw new Error('No embeds were created for match summary');
          await this.deps.matchDeliveryRepository.markDelivering(
            matchId,
            channelId,
            batches.length,
            JSON.stringify(batches)
          );
        }
        await this.deps.discordBot.sendEmbedBatches(channelId, batches, {
          startBatchIndex: sentBatchCount,
          onBatchSent: async (count) => {
            await this.deps.matchDeliveryRepository.recordBatchSent(matchId, channelId, count);
            this.deps.healthTracker?.recordProgress(this.getNow());
          },
        });
        await this.deps.matchDeliveryRepository.markCompleted(matchId, channelId, batches.length);
        this.deps.healthTracker?.recordProgress(this.getNow());
        processedCount += 1;
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const nextAttempts = delivery.attempts + 1;
        const terminal = nextAttempts >= maxDeliveryAttempts;
        const backoffMs = Math.min(baseRetryDelayMs * 2 ** (nextAttempts - 1), maxRetryDelayMs);
        const nextRetryAt = terminal ? null : new Date(this.getNow().getTime() + backoffMs);

        try {
          await this.deps.matchDeliveryRepository.recordAttemptFailure(
            delivery.matchId,
            channelId,
            errorMessage,
            nextRetryAt,
            terminal
          );
        } catch (recordErr) {
          error('Failed to persist delivery attempt failure', {
            matchId: delivery.matchId,
            reason: recordErr instanceof Error ? recordErr.message : String(recordErr),
          });
        }

        error('Error processing match delivery', {
          matchId: delivery.matchId,
          attempts: nextAttempts,
          terminal,
          nextRetryAt: nextRetryAt?.toISOString() ?? null,
          reason: errorMessage,
        });
        failedCount += 1;
      }
    }

    let pendingStats: PendingDeliveryStats | undefined;
    try {
      pendingStats = await this.deps.matchDeliveryRepository.getPendingStats(
        channelId,
        this.getNow()
      );
    } catch (statsErr) {
      warn('Failed to load pending delivery metrics', {
        channelId,
        reason: statsErr instanceof Error ? statsErr.message : String(statsErr),
      });
    }

    const cycleDurationMs = Date.now() - cycleStartTime;
    const cycleMetrics = {
      cycleDurationMs,
      discoveredCount,
      processedCount,
      failedCount,
      pendingStats,
    };

    if (processedCount > 0 || failedCount > 0 || discoveredCount > 0) {
      success('Match cycle completed', cycleMetrics);
    } else {
      debug('Match cycle completed', cycleMetrics);
    }
  }
}
