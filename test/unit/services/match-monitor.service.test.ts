import type { PubgClient } from '@j03fr0st/pubg-ts';
import { EmbedBuilder } from 'discord.js';
import { MatchDeliveryRepository } from '../../../src/data/repositories/match-delivery.repository';
import { PlayerRepository } from '../../../src/data/repositories/player.repository';
import { ProcessedMatchRepository } from '../../../src/data/repositories/processed-match.repository';
import type { DiscordBotService } from '../../../src/services/discord-bot.service';
import {
  type MatchMonitorDependencies,
  MatchMonitorService,
} from '../../../src/services/match-monitor.service';
import type { MatchPresentationService } from '../../../src/services/match-presentation.service';
import type { MatchProcessingService } from '../../../src/services/match-processing.service';
import type { AnalyzedMatch, InterpretedMatch, MatchSummary } from '../../../src/types/match.types';
import type { MatchDeliveryRecord } from '../../../src/types/match-delivery.types';
import type { HealthStatusTracker } from '../../../src/utils/health-status.util';

jest.mock('../../../src/data/repositories/player.repository');
jest.mock('../../../src/data/repositories/processed-match.repository');
jest.mock('../../../src/data/repositories/match-delivery.repository');

const monitoredPlayer = {
  id: 'player-1',
  pubgId: 'account.player-1',
  name: 'OldPlayerName',
  shardId: 'steam',
  patchVersion: '36.1.1',
  titleId: 'bluehole-pubg',
  lastMatchAt: null,
  createdAt: new Date('2026-07-14T08:00:00.000Z'),
  updatedAt: new Date('2026-07-14T08:00:00.000Z'),
};

function makePlayerResponse(matchIds: string[], overrides: { id?: string; name?: string } = {}) {
  return {
    data: {
      id: overrides.id ?? 'account.player-1',
      type: 'player',
      attributes: {
        name: overrides.name ?? 'OldPlayerName',
        shardId: 'steam',
        patchVersion: '36.1.1',
        titleId: 'bluehole-pubg',
        createdAt: '2026-07-14T08:00:00.000Z',
        updatedAt: '2026-07-14T09:00:00.000Z',
        stats: null,
      },
      relationships: {
        assets: { data: [] },
        matches: { data: matchIds.map((id) => ({ id, type: 'match' })) },
      },
    },
  };
}

function makeDeliveryRecord(overrides: Partial<MatchDeliveryRecord> = {}): MatchDeliveryRecord {
  return {
    id: `delivery-${overrides.matchId ?? 'match-1'}`,
    matchId: overrides.matchId ?? 'match-1',
    channelId: overrides.channelId ?? 'channel-123',
    status: overrides.status ?? 'PENDING',
    sentBatchCount: overrides.sentBatchCount ?? 0,
    batchPayload: overrides.batchPayload ?? null,
    totalBatches: overrides.totalBatches ?? null,
    attempts: overrides.attempts ?? 0,
    nextRetryAt: overrides.nextRetryAt ?? null,
    lastError: overrides.lastError ?? null,
    discoveredAt: overrides.discoveredAt ?? new Date('2026-07-14T08:00:00.000Z'),
    completedAt: overrides.completedAt ?? null,
    updatedAt: overrides.updatedAt ?? new Date('2026-07-14T08:00:00.000Z'),
  };
}

function makeAnalyzedMatch(matchId: string): AnalyzedMatch {
  const summary: MatchSummary = {
    matchId,
    mapName: 'Baltic_Main',
    gameMode: 'squad-fpp',
    playedAt: new Date('2026-07-14T08:00:00.000Z'),
    teamRank: 2,
    players: [],
    lobbyPlayers: [],
    monitoredAccountIds: ['account.player-1'],
  };
  return { summary };
}

function makeEmbeds(count: number, descriptionLength = 200): EmbedBuilder[] {
  return Array.from({ length: count }, (_, index) =>
    new EmbedBuilder().setTitle(`Embed ${index + 1}`).setDescription('x'.repeat(descriptionLength))
  );
}

function createDependencies(
  matchIds: string[],
  options: Partial<MatchMonitorDependencies['options']> = {}
) {
  const prisma = {} as never;
  const pubgClient = {
    players: {
      getPlayerById: jest.fn().mockResolvedValue(makePlayerResponse(matchIds)),
      getPlayerByName: jest.fn(),
    },
  };
  const playerRepository = new PlayerRepository(prisma) as jest.Mocked<PlayerRepository>;
  playerRepository.getAllPlayers.mockResolvedValue([monitoredPlayer]);
  playerRepository.savePlayer.mockResolvedValue(monitoredPlayer);

  const processedMatchRepository = new ProcessedMatchRepository(
    prisma
  ) as jest.Mocked<ProcessedMatchRepository>;
  processedMatchRepository.findProcessedMatchIds.mockResolvedValue(new Set<string>());

  const matchDeliveryRepository = new MatchDeliveryRepository(
    prisma
  ) as jest.Mocked<MatchDeliveryRepository>;
  matchDeliveryRepository.recordDiscoveredMatches.mockResolvedValue(matchIds.length);
  matchDeliveryRepository.findEligibleDeliveries.mockResolvedValue(
    matchIds.map((matchId) => makeDeliveryRecord({ matchId }))
  );
  matchDeliveryRepository.markDelivering.mockResolvedValue();
  matchDeliveryRepository.recordBatchSent.mockResolvedValue();
  matchDeliveryRepository.markCompleted.mockResolvedValue();
  matchDeliveryRepository.recordAttemptFailure.mockResolvedValue();
  matchDeliveryRepository.getPendingStats.mockResolvedValue({
    pendingCount: 0,
    failedCount: 0,
    oldestPendingAgeMs: null,
  });

  const matchProcessing = {
    loadAndAnalyzeMatch: jest.fn().mockImplementation(async (matchId: string) => {
      const analyzedMatch = makeAnalyzedMatch(matchId);
      return {
        match: { matchId } as InterpretedMatch,
        summary: analyzedMatch.summary,
        analyzedMatch,
      };
    }),
  };

  const matchPresentation = {
    createEmbeds: jest.fn().mockImplementation(() => makeEmbeds(1)),
  };

  const discordBot = {
    validateChannelAccess: jest.fn().mockResolvedValue(undefined),
    sendEmbedBatches: jest.fn().mockImplementation(
      async (
        _channelId: string,
        batches: EmbedBuilder[][],
        sendOptions?: {
          startBatchIndex?: number;
          onBatchSent?: (sentBatchCount: number) => Promise<void>;
        }
      ) => {
        const startIndex = Math.max(0, sendOptions?.startBatchIndex ?? 0);
        for (let index = startIndex; index < batches.length; index += 1) {
          await sendOptions?.onBatchSent?.(index + 1);
        }
      }
    ),
  };

  const healthTracker = {
    markMonitoringActive: jest.fn(),
    recordCycleCompleted: jest.fn(),
    recordCycleError: jest.fn(),
    recordProgress: jest.fn(),
    touch: jest.fn(),
  };

  const dependencies: MatchMonitorDependencies = {
    discordBot: discordBot as unknown as DiscordBotService,
    pubgClient: pubgClient as unknown as PubgClient,
    playerRepository,
    processedMatchRepository,
    matchDeliveryRepository,
    matchProcessing: matchProcessing as unknown as MatchProcessingService,
    matchPresentation: matchPresentation as unknown as MatchPresentationService,
    healthTracker: healthTracker as unknown as HealthStatusTracker,
    options: {
      checkIntervalMs: options.checkIntervalMs ?? 60_000,
      channelId: options.channelId ?? 'channel-123',
      maxMatchesToProcess: options.maxMatchesToProcess ?? 5,
      maxDeliveryAttempts: options.maxDeliveryAttempts,
      baseRetryDelayMs: options.baseRetryDelayMs,
      maxRetryDelayMs: options.maxRetryDelayMs,
      now: options.now,
    },
  };

  return {
    dependencies,
    discordBot,
    pubgClient,
    playerRepository,
    processedMatchRepository,
    matchDeliveryRepository,
    matchProcessing,
    matchPresentation,
    healthTracker,
  };
}

describe('MatchMonitorService', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid maxMatchesToProcess %s',
    (maxMatchesToProcess) => {
      const harness = createDependencies([], { maxMatchesToProcess });

      expect(() => new MatchMonitorService(harness.dependencies)).toThrow(
        'maxMatchesToProcess must be a positive finite integer'
      );
    }
  );

  it('polls monitored players by pubgId via getPlayerById and updates stored display name on rename', async () => {
    const harness = createDependencies(['match-renamed']);
    harness.pubgClient.players.getPlayerById.mockResolvedValue(
      makePlayerResponse(['match-renamed'], {
        id: 'account.player-1',
        name: 'RenamedPlayer',
      })
    );
    const service = new MatchMonitorService(harness.dependencies);

    await service.checkNow();

    expect(harness.pubgClient.players.getPlayerById).toHaveBeenCalledWith('account.player-1');
    expect(harness.pubgClient.players.getPlayerByName).not.toHaveBeenCalled();
    expect(harness.playerRepository.savePlayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'account.player-1',
        attributes: expect.objectContaining({ name: 'RenamedPlayer' }),
      })
    );
    expect(harness.matchProcessing.loadAndAnalyzeMatch).toHaveBeenCalledWith('match-renamed', [
      'account.player-1',
    ]);
    expect(harness.matchDeliveryRepository.markCompleted).toHaveBeenCalledWith(
      'match-renamed',
      'channel-123',
      1
    );
  });

  it('records all discovered matches before applying maxMatchesToProcess and uses scoped findProcessedMatchIds', async () => {
    const fixedNow = new Date('2026-07-14T10:00:00.000Z');
    const harness = createDependencies(['match-1', 'match-2', 'match-3', 'match-4'], {
      channelId: 'configured-channel',
      maxMatchesToProcess: 2,
      now: () => fixedNow,
    });
    const processedSet = new Set(['match-1']);
    harness.processedMatchRepository.findProcessedMatchIds.mockResolvedValue(processedSet);
    harness.matchDeliveryRepository.findEligibleDeliveries.mockResolvedValue([
      makeDeliveryRecord({ matchId: 'match-2', channelId: 'configured-channel' }),
      makeDeliveryRecord({ matchId: 'match-3', channelId: 'configured-channel' }),
    ]);

    const service = new MatchMonitorService(harness.dependencies);
    await service.checkNow();

    expect(harness.processedMatchRepository.findProcessedMatchIds).toHaveBeenCalledWith([
      'match-1',
      'match-2',
      'match-3',
      'match-4',
    ]);
    expect(harness.processedMatchRepository.getProcessedMatches).not.toHaveBeenCalled();
    expect(harness.matchDeliveryRepository.recordDiscoveredMatches).toHaveBeenCalledWith(
      'configured-channel',
      ['match-1', 'match-2', 'match-3', 'match-4'],
      processedSet
    );
    expect(harness.matchDeliveryRepository.findEligibleDeliveries).toHaveBeenCalledWith(
      'configured-channel',
      fixedNow,
      2
    );
    expect(harness.matchProcessing.loadAndAnalyzeMatch).toHaveBeenCalledTimes(2);
    expect(harness.discordBot.sendEmbedBatches).toHaveBeenCalledTimes(2);
  });

  it('persists batch progress when the second batch fails and resumes from startBatchIndex 1 on retry', async () => {
    const fixedNow = new Date('2026-07-14T10:00:00.000Z');
    const harness = createDependencies(['match-batched'], {
      baseRetryDelayMs: 60_000,
      now: () => fixedNow,
    });
    // 2 embeds of 3500 chars each => 2 distinct Discord batches (6000-char limit)
    harness.matchPresentation.createEmbeds.mockReturnValue(makeEmbeds(2, 3500));

    let persistedSentBatchCount = 0;
    harness.matchDeliveryRepository.recordBatchSent.mockImplementation(
      async (_matchId, _channelId, sentCount) => {
        persistedSentBatchCount = sentCount;
      }
    );

    const sentBatchIndices: number[] = [];
    let shouldFailSecondBatch = true;
    harness.discordBot.sendEmbedBatches.mockImplementation(
      async (
        _channelId: string,
        batches: EmbedBuilder[][],
        sendOptions?: {
          startBatchIndex?: number;
          onBatchSent?: (sentBatchCount: number) => Promise<void>;
        }
      ) => {
        const startIndex = Math.max(0, sendOptions?.startBatchIndex ?? 0);
        for (let index = startIndex; index < batches.length; index += 1) {
          if (index === 1 && shouldFailSecondBatch) {
            shouldFailSecondBatch = false;
            throw new Error('Discord rate limit failure on batch 2');
          }
          sentBatchIndices.push(index);
          await sendOptions?.onBatchSent?.(index + 1);
        }
      }
    );

    harness.matchDeliveryRepository.findEligibleDeliveries
      .mockResolvedValueOnce([makeDeliveryRecord({ matchId: 'match-batched', sentBatchCount: 0 })])
      .mockImplementationOnce(async () => [
        makeDeliveryRecord({
          matchId: 'match-batched',
          status: 'DELIVERING',
          sentBatchCount: persistedSentBatchCount,
          totalBatches: 2,
          batchPayload: harness.matchDeliveryRepository.markDelivering.mock.calls[0][3],
          attempts: 1,
        }),
      ]);

    const service = new MatchMonitorService(harness.dependencies);

    // First attempt: batch 0 succeeds and persists sentBatchCount=1, batch 1 fails
    await service.checkNow();

    expect(persistedSentBatchCount).toBe(1);
    expect(harness.matchDeliveryRepository.recordBatchSent).toHaveBeenCalledWith(
      'match-batched',
      'channel-123',
      1
    );
    expect(harness.matchDeliveryRepository.recordAttemptFailure).toHaveBeenCalledWith(
      'match-batched',
      'channel-123',
      'Discord rate limit failure on batch 2',
      new Date(fixedNow.getTime() + 60_000),
      false
    );
    expect(harness.matchDeliveryRepository.markCompleted).not.toHaveBeenCalled();

    // Retry / post-restart cycle: resumes at startBatchIndex=1 without resending batch 0
    harness.matchPresentation.createEmbeds.mockReturnValue(makeEmbeds(1));
    await service.checkNow();

    expect(sentBatchIndices).toEqual([0, 1]);
    expect(harness.matchProcessing.loadAndAnalyzeMatch).toHaveBeenCalledTimes(1);
    expect(harness.discordBot.sendEmbedBatches.mock.calls[1][1][1][0].toJSON()).toEqual(
      makeEmbeds(2, 3500)[1].toJSON()
    );
    expect(harness.discordBot.sendEmbedBatches).toHaveBeenLastCalledWith(
      'channel-123',
      expect.any(Array),
      expect.objectContaining({ startBatchIndex: 1 })
    );
    expect(harness.matchDeliveryRepository.recordBatchSent).toHaveBeenCalledWith(
      'match-batched',
      'channel-123',
      2
    );
    expect(harness.matchDeliveryRepository.markCompleted).toHaveBeenCalledWith(
      'match-batched',
      'channel-123',
      2
    );
  });

  it('marks delivery completed without resending to Discord when sentBatchCount already covers all batches', async () => {
    const harness = createDependencies(['match-already-sent']);
    harness.matchPresentation.createEmbeds.mockReturnValue(makeEmbeds(2, 3500));
    harness.matchDeliveryRepository.findEligibleDeliveries.mockResolvedValue([
      makeDeliveryRecord({
        matchId: 'match-already-sent',
        status: 'DELIVERING',
        sentBatchCount: 2,
        totalBatches: 2,
      }),
    ]);

    const service = new MatchMonitorService(harness.dependencies);
    await service.checkNow();

    expect(harness.discordBot.sendEmbedBatches).not.toHaveBeenCalled();
    expect(harness.matchProcessing.loadAndAnalyzeMatch).not.toHaveBeenCalled();
    expect(harness.matchDeliveryRepository.markDelivering).not.toHaveBeenCalled();
    expect(harness.matchDeliveryRepository.markCompleted).toHaveBeenCalledWith(
      'match-already-sent',
      'channel-123',
      2
    );
  });

  it('backs off repeatedly failing matches, marks them FAILED at maxDeliveryAttempts, and continues processing healthy matches', async () => {
    let currentTimeMs = Date.parse('2026-07-14T10:00:00.000Z');
    const deliveries = new Map<string, MatchDeliveryRecord>([
      ['bad-1', makeDeliveryRecord({ matchId: 'bad-1' })],
      ['bad-2', makeDeliveryRecord({ matchId: 'bad-2' })],
      ['bad-3', makeDeliveryRecord({ matchId: 'bad-3' })],
      ['good-1', makeDeliveryRecord({ matchId: 'good-1' })],
    ]);

    const harness = createDependencies(['bad-1', 'bad-2', 'bad-3', 'good-1'], {
      maxMatchesToProcess: 3,
      maxDeliveryAttempts: 3,
      baseRetryDelayMs: 60_000,
      maxRetryDelayMs: 300_000,
      now: () => new Date(currentTimeMs),
    });

    harness.matchDeliveryRepository.findEligibleDeliveries.mockImplementation(
      async (_channelId, now, limit) => {
        return [...deliveries.values()]
          .filter(
            (record) =>
              (record.status === 'PENDING' || record.status === 'DELIVERING') &&
              (record.nextRetryAt === null || record.nextRetryAt.getTime() <= now.getTime())
          )
          .sort((a, b) => a.attempts - b.attempts)
          .slice(0, limit);
      }
    );
    harness.matchDeliveryRepository.recordAttemptFailure.mockImplementation(
      async (matchId, _channelId, errorMessage, nextRetryAt, terminal) => {
        const record = deliveries.get(matchId);
        if (!record) {
          throw new Error(`Missing delivery record for ${matchId}`);
        }
        record.attempts += 1;
        record.lastError = errorMessage;
        record.nextRetryAt = terminal ? null : nextRetryAt;
        record.status = terminal ? 'FAILED' : 'PENDING';
      }
    );
    harness.matchDeliveryRepository.markCompleted.mockImplementation(async (matchId) => {
      const record = deliveries.get(matchId);
      if (!record) {
        throw new Error(`Missing delivery record for ${matchId}`);
      }
      record.status = 'COMPLETED';
    });

    harness.matchProcessing.loadAndAnalyzeMatch.mockImplementation(async (matchId: string) => {
      if (matchId.startsWith('bad-')) {
        throw new Error(`PUBG error for ${matchId}`);
      }
      const analyzedMatch = makeAnalyzedMatch(matchId);
      return {
        match: { matchId } as InterpretedMatch,
        summary: analyzedMatch.summary,
        analyzedMatch,
      };
    });

    const service = new MatchMonitorService(harness.dependencies);

    // Cycle 1: bad-1, bad-2, bad-3 fail (attempt 1 -> backoff 60s)
    await service.checkNow();
    expect(deliveries.get('bad-1')?.attempts).toBe(1);
    expect(deliveries.get('bad-1')?.nextRetryAt).toEqual(new Date(currentTimeMs + 60_000));
    expect(deliveries.get('good-1')?.status).toBe('PENDING');

    // Cycle 2 (10s later): bad-1/2/3 are backed off, so good-1 is eligible and succeeds!
    currentTimeMs += 10_000;
    await service.checkNow();
    expect(deliveries.get('good-1')?.status).toBe('COMPLETED');

    // Cycle 3 (after 60s backoff expires): bad-1/2/3 fail attempt 2 -> backoff 120s
    currentTimeMs += 60_000;
    await service.checkNow();
    expect(deliveries.get('bad-1')?.attempts).toBe(2);
    expect(deliveries.get('bad-1')?.nextRetryAt).toEqual(new Date(currentTimeMs + 120_000));
    expect(deliveries.get('bad-1')?.status).toBe('PENDING');

    // Cycle 4 (after 120s backoff expires): bad-1/2/3 hit maxDeliveryAttempts (3) -> terminal FAILED
    currentTimeMs += 120_000;
    await service.checkNow();
    for (const id of ['bad-1', 'bad-2', 'bad-3']) {
      expect(deliveries.get(id)?.attempts).toBe(3);
      expect(deliveries.get(id)?.status).toBe('FAILED');
      expect(deliveries.get(id)?.nextRetryAt).toBeNull();
    }
  });

  it('marks delivery completed with 0 batches when match has no monitored players', async () => {
    const harness = createDependencies(['match-no-players']);
    harness.matchProcessing.loadAndAnalyzeMatch.mockResolvedValue({
      match: { matchId: 'match-no-players' } as InterpretedMatch,
      summary: null,
      analyzedMatch: null,
    });

    const service = new MatchMonitorService(harness.dependencies);
    await service.checkNow();

    expect(harness.discordBot.sendEmbedBatches).not.toHaveBeenCalled();
    expect(harness.matchDeliveryRepository.markCompleted).toHaveBeenCalledWith(
      'match-no-players',
      'channel-123',
      0
    );
  });

  it('fails startup when Discord channel access validation fails', async () => {
    const harness = createDependencies([]);
    const validationError = new Error('missing ViewChannel');
    harness.discordBot.validateChannelAccess.mockRejectedValue(validationError);
    const service = new MatchMonitorService(harness.dependencies);

    await expect(service.startMonitoring()).rejects.toThrow('missing ViewChannel');
    expect(harness.discordBot.validateChannelAccess).toHaveBeenCalledWith('channel-123');
    expect(harness.playerRepository.getAllPlayers).not.toHaveBeenCalled();
  });

  it('wakes immediately during sleep when stopAndWait is called', async () => {
    const harness = createDependencies([], { checkIntervalMs: 60_000 });
    harness.playerRepository.getAllPlayers.mockResolvedValue([]);
    const service = new MatchMonitorService(harness.dependencies);

    const runPromise = service.startMonitoring();
    // Wait a tick for the first cycle to complete and enter sleep
    await new Promise((resolve) => setTimeout(resolve, 25));

    const startStop = Date.now();
    const stoppedCleanly = await service.stopAndWait(1_000);
    await runPromise;

    expect(stoppedCleanly).toBe(true);
    expect(Date.now() - startStop).toBeLessThan(500);
    expect(harness.healthTracker.markMonitoringActive).toHaveBeenNthCalledWith(1, true);
    expect(harness.healthTracker.recordCycleCompleted).toHaveBeenCalledTimes(1);
    expect(harness.healthTracker.markMonitoringActive).toHaveBeenLastCalledWith(false);
  });

  it('waits for an in-flight cycle during stopAndWait and returns false if timeout expires', async () => {
    let releaseCycle!: () => void;
    const cycleGate = new Promise<void>((resolve) => {
      releaseCycle = resolve;
    });

    const harness = createDependencies([], { checkIntervalMs: 60_000 });
    harness.playerRepository.getAllPlayers.mockImplementation(async () => {
      await cycleGate;
      return [];
    });

    const service = new MatchMonitorService(harness.dependencies);
    const runPromise = service.startMonitoring();
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Timeout expires while cycle is still blocked
    const timedOutResult = await service.stopAndWait(40);
    expect(timedOutResult).toBe(false);

    // Unblock cycle so monitoring finishes cleanly with no leaked handles
    releaseCycle();
    await runPromise;
    expect(harness.healthTracker.markMonitoringActive).toHaveBeenLastCalledWith(false);
  });

  it('records per-match health progress during a multi-match cycle', async () => {
    let currentTimeMs = Date.parse('2026-12-12T07:00:00.000Z');
    const harness = createDependencies(['match-1', 'match-2'], {
      now: () => new Date(currentTimeMs),
    });
    harness.matchDeliveryRepository.findEligibleDeliveries.mockResolvedValue([
      makeDeliveryRecord({ matchId: 'match-1' }),
      makeDeliveryRecord({ matchId: 'match-2' }),
    ]);
    harness.matchProcessing.loadAndAnalyzeMatch.mockImplementation(async (matchId: string) => {
      currentTimeMs += 70_000;
      const analyzedMatch = makeAnalyzedMatch(matchId);
      return {
        match: { matchId } as InterpretedMatch,
        summary: analyzedMatch.summary,
        analyzedMatch,
      };
    });

    const service = new MatchMonitorService(harness.dependencies);
    await service.checkNow();

    // Called once on eligible delivery start + onBatchSent & markCompleted for each of the 2 matches
    expect(harness.healthTracker.recordProgress).toHaveBeenCalledTimes(5);
    expect(harness.healthTracker.recordProgress).toHaveBeenNthCalledWith(
      1,
      new Date('2026-12-12T07:00:00.000Z')
    );
    expect(harness.healthTracker.recordProgress).toHaveBeenLastCalledWith(
      new Date('2026-12-12T07:02:20.000Z')
    );
  });
});
