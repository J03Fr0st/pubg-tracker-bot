import crypto from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client';
import { createPrismaClient } from '../../src/data/prisma.client';
import { MatchRepository } from '../../src/data/repositories/match.repository';
import { MatchDeliveryRepository } from '../../src/data/repositories/match-delivery.repository';
import { ProcessedMatchRepository } from '../../src/data/repositories/processed-match.repository';
import { TelemetryRepository } from '../../src/data/repositories/telemetry.repository';
import { MatchInterpreter } from '../../src/services/match-interpreter.service';
import type { MatchAnalysis, PlayerAnalysis } from '../../src/types/analytics-results.types';
import { CURRENT_TELEMETRY_ANALYSIS_VERSION } from '../../src/types/telemetry-cache.types';
import { makeMatchResponse } from '../fixtures/match-response.fixture';

const runPrefix = `inttest-${crypto.randomUUID().slice(0, 8)}`;

function makePlayerAnalysis(accountId: string, playerName: string): PlayerAnalysis {
  return {
    playerName,
    accountId,
    matchStartTime: new Date('2026-07-14T10:00:00.000Z'),
    killEvents: [],
    knockdownEvents: [],
    damageEvents: [],
    reviveEvents: [],
    deathEvents: [],
    knockedDownEvents: [],
    specialEvents: [],
    weaponStats: [],
    killChains: [],
    calculatedAssists: [],
    totalDamageDealt: 180,
    totalDamageTaken: 45,
    kdRatio: 2,
    avgKillDistance: 65,
    headshotPercentage: 50,
    killsPerMinute: 0.1,
  };
}

// Never write test data to the bot's runtime database by default.
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDatabase = databaseUrl || process.env.CI === 'true' ? describe : describe.skip;

describeDatabase('PostgreSQL persistence integration', () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required in CI');
    prisma = createPrismaClient(databaseUrl);
    await prisma.$connect();
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.matchDelivery.deleteMany({
        where: { matchId: { startsWith: runPrefix } },
      });
      await prisma.processedMatch.deleteMany({
        where: { matchId: { startsWith: runPrefix } },
      });
      await prisma.match.deleteMany({
        where: { matchId: { startsWith: runPrefix } },
      });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('persists matches with batched rosters/participants and keeps committed data consistent if a transaction fails', async () => {
    const interpreter = new MatchInterpreter();
    const matchRepo = new MatchRepository(prisma);
    const matchId = `${runPrefix}-match-tx`;
    const interpreted = {
      ...interpreter.interpret(makeMatchResponse()),
      matchId,
    };

    await matchRepo.saveMatch(interpreted);
    const saved = await matchRepo.findMatch(matchId);

    expect(saved?.matchId).toBe(matchId);
    expect(saved?.rosters).toHaveLength(2);
    expect(saved?.participants).toHaveLength(3);

    // Simulate a transaction failing midway after deleting existing participants
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.participant.deleteMany({ where: { matchId } });
        throw new Error('simulated mid-transaction failure');
      })
    ).rejects.toThrow('simulated mid-transaction failure');

    const afterRollback = await matchRepo.findMatch(matchId);
    expect(afterRollback?.participants).toHaveLength(3);
    expect(afterRollback?.rosters).toHaveLength(2);
  });

  it('persists match delivery discovery, batch progress, retry backoff, and transactional completion', async () => {
    const deliveryRepo = new MatchDeliveryRepository(prisma);
    const processedRepo = new ProcessedMatchRepository(prisma);
    const channelId = `${runPrefix}-channel`;
    const matchA = `${runPrefix}-del-a`;
    const matchB = `${runPrefix}-del-b`;
    const now = new Date();

    const inserted = await deliveryRepo.recordDiscoveredMatches(channelId, [matchA, matchB]);
    expect(inserted).toBe(2);

    // Fail matchA with future retry time -> matchB must still be eligible
    await deliveryRepo.recordAttemptFailure(
      matchA,
      channelId,
      'temporary discord error',
      new Date(now.getTime() + 60_000),
      false
    );

    const eligible = await deliveryRepo.findEligibleDeliveries(channelId, now, 3);
    expect(eligible.map((item) => item.matchId)).toEqual([matchB]);

    // Persist partial batch progress for matchB and recover state
    const payload = JSON.stringify([[{ title: 'first' }], [{ title: 'second' }]]);
    await deliveryRepo.markDelivering(matchB, channelId, 2, payload);
    await deliveryRepo.recordBatchSent(matchB, channelId, 1);

    const inProgress = await deliveryRepo.findByMatchAndChannel(matchB, channelId);
    expect(inProgress?.batchPayload).toBe(payload);
    expect(inProgress?.status).toBe('DELIVERING');
    expect(inProgress?.sentBatchCount).toBe(1);
    expect(inProgress?.totalBatches).toBe(2);

    // Complete matchB -> both MatchDelivery and ProcessedMatch must reflect completion
    await deliveryRepo.markCompleted(matchB, channelId, 2);
    const completed = await deliveryRepo.findByMatchAndChannel(matchB, channelId);
    expect(completed?.batchPayload).toBeNull();
    expect(completed?.status).toBe('COMPLETED');
    expect(completed?.sentBatchCount).toBe(2);

    const processedIds = await processedRepo.findProcessedMatchIds([matchA, matchB]);
    expect(processedIds.has(matchB)).toBe(true);
    expect(processedIds.has(matchA)).toBe(false);
    expect(await processedRepo.removeProcessedMatch(matchB)).toBe(true);
    expect(await deliveryRepo.findByMatchAndChannel(matchB, channelId)).toBeNull();
    // A late callback after an administrator reset must not recreate a checkpoint.
    await expect(deliveryRepo.recordBatchSent(matchB, channelId, 2)).rejects.toMatchObject({
      code: 'P2025',
    });
    await deliveryRepo.recordAttemptFailure(matchB, channelId, 'late failure', now, false);
    expect(await deliveryRepo.findByMatchAndChannel(matchB, channelId)).toBeNull();
  });

  it('persists MatchTelemetry after MatchRepository.saveMatch and preserves raw events when playerAnalyses is corrupt', async () => {
    const interpreter = new MatchInterpreter();
    const matchRepo = new MatchRepository(prisma);
    const telemetryRepo = new TelemetryRepository(prisma);
    const matchId = `${runPrefix}-telemetry`;
    const interpreted = {
      ...interpreter.interpret(makeMatchResponse()),
      matchId,
    };

    await matchRepo.saveMatch(interpreted);

    const rawEvents = [{ _T: 'LogMatchStart', _D: '2026-07-14T10:00:00.000Z' }] as never;
    const analysis: MatchAnalysis = {
      matchId,
      processingTimeMs: 12,
      totalEventsProcessed: 1,
      playerAnalyses: new Map([['account.1', makePlayerAnalysis('account.1', 'Player1')]]),
    };

    await telemetryRepo.saveTelemetry(rawEvents, analysis);
    const hit = await telemetryRepo.getTelemetry(matchId);
    expect(hit.kind).toBe('hit');
    if (hit.kind === 'hit') {
      expect(hit.analysisVersion).toBe(CURRENT_TELEMETRY_ANALYSIS_VERSION);
      expect(hit.matchAnalysis.playerAnalyses.has('account.1')).toBe(true);
    }

    // Corrupt only derived playerAnalyses while leaving rawEvents valid -> must return raw_only
    await prisma.matchTelemetry.update({
      where: { matchId },
      data: { playerAnalyses: { version: 99, players: {} } },
    });

    const recovered = await telemetryRepo.getTelemetry(matchId);
    expect(recovered.kind).toBe('raw_only');
    if (recovered.kind === 'raw_only') {
      expect(recovered.rawEvents).toHaveLength(1);
    }
  });
});
