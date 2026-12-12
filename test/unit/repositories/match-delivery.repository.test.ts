import type { PrismaClient } from '../../../generated/prisma/client';
import { MatchDeliveryRepository } from '../../../src/data/repositories/match-delivery.repository';
import type { MatchDeliveryRecord } from '../../../src/types/match-delivery.types';

const makeRecord = (overrides: Partial<MatchDeliveryRecord> = {}): MatchDeliveryRecord => ({
  id: 'delivery-1',
  matchId: 'match-1',
  channelId: 'channel-1',
  status: 'PENDING',
  sentBatchCount: 0,
  totalBatches: null,
  batchPayload: null,
  attempts: 0,
  nextRetryAt: null,
  lastError: null,
  discoveredAt: new Date('2026-07-14T08:00:00.000Z'),
  completedAt: null,
  updatedAt: new Date('2026-07-14T08:00:00.000Z'),
  ...overrides,
});

describe('MatchDeliveryRepository', () => {
  const mockPrisma = {
    matchDelivery: {
      createMany: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
      count: jest.fn(),
      findFirst: jest.fn(),
    },
    processedMatch: {
      upsert: jest.fn(),
    },
    $transaction: jest.fn(),
  } as unknown as PrismaClient;

  const repo = new MatchDeliveryRepository(mockPrisma);

  beforeEach(() => {
    jest.clearAllMocks();
    (mockPrisma.$transaction as jest.Mock).mockImplementation((fn) => fn(mockPrisma));
  });

  describe('recordDiscoveredMatches', () => {
    it('filters out empty, duplicate, and already-processed match IDs and inserts with skipDuplicates', async () => {
      (mockPrisma.matchDelivery.createMany as jest.Mock).mockResolvedValue({ count: 2 });

      const count = await repo.recordDiscoveredMatches(
        'channel-1',
        ['match-1', '', '   ', 'match-2', 'match-1', 'match-3'],
        new Set(['match-2'])
      );

      expect(count).toBe(2);
      expect(mockPrisma.matchDelivery.createMany).toHaveBeenCalledWith({
        data: [
          { matchId: 'match-1', channelId: 'channel-1' },
          { matchId: 'match-3', channelId: 'channel-1' },
        ],
        skipDuplicates: true,
      });
    });

    it('returns 0 without querying Prisma when no valid unrecorded IDs remain', async () => {
      const count = await repo.recordDiscoveredMatches(
        'channel-1',
        ['', 'match-1'],
        new Set(['match-1'])
      );

      expect(count).toBe(0);
      expect(mockPrisma.matchDelivery.createMany).not.toHaveBeenCalled();
    });
  });

  describe('findEligibleDeliveries', () => {
    it('queries PENDING and DELIVERING records whose retry window is due, ordered by attempts then discoveredAt', async () => {
      const now = new Date('2026-07-14T09:00:00.000Z');
      const expected = [makeRecord()];
      (mockPrisma.matchDelivery.findMany as jest.Mock).mockResolvedValue(expected);

      const result = await repo.findEligibleDeliveries('channel-1', now, 5);

      expect(result).toEqual(expected);
      expect(mockPrisma.matchDelivery.findMany).toHaveBeenCalledWith({
        where: {
          channelId: 'channel-1',
          status: { in: ['PENDING', 'DELIVERING'] },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        },
        orderBy: [{ attempts: 'asc' }, { discoveredAt: 'asc' }],
        take: 5,
      });
    });

    it('short-circuits and returns empty array when limit <= 0', async () => {
      const result = await repo.findEligibleDeliveries('channel-1', new Date(), 0);

      expect(result).toEqual([]);
      expect(mockPrisma.matchDelivery.findMany).not.toHaveBeenCalled();
    });
  });

  describe('findByMatchAndChannel', () => {
    it('looks up by composite key matchId_channelId', async () => {
      const record = makeRecord();
      (mockPrisma.matchDelivery.findUnique as jest.Mock).mockResolvedValue(record);

      const result = await repo.findByMatchAndChannel('match-1', 'channel-1');

      expect(result).toEqual(record);
      expect(mockPrisma.matchDelivery.findUnique).toHaveBeenCalledWith({
        where: { matchId_channelId: { matchId: 'match-1', channelId: 'channel-1' } },
      });
    });
  });

  describe('markDelivering and recordBatchSent', () => {
    it('marks delivery as DELIVERING with totalBatches', async () => {
      (mockPrisma.matchDelivery.update as jest.Mock).mockResolvedValue({});

      await repo.markDelivering('match-1', 'channel-1', 3, 'payload');

      expect(mockPrisma.matchDelivery.update).toHaveBeenCalledWith({
        where: { matchId_channelId: { matchId: 'match-1', channelId: 'channel-1' } },
        data: { status: 'DELIVERING', batchPayload: 'payload', totalBatches: 3 },
      });
    });

    it('records sent batch count while keeping status DELIVERING', async () => {
      (mockPrisma.matchDelivery.update as jest.Mock).mockResolvedValue({});

      await repo.recordBatchSent('match-1', 'channel-1', 2);

      expect(mockPrisma.matchDelivery.update).toHaveBeenCalledWith({
        where: { matchId_channelId: { matchId: 'match-1', channelId: 'channel-1' } },
        data: { status: 'DELIVERING', sentBatchCount: 2 },
      });
    });
  });

  describe('markCompleted', () => {
    it('atomically marks delivery COMPLETED and upserts processedMatch inside a transaction', async () => {
      (mockPrisma.matchDelivery.update as jest.Mock).mockResolvedValue({});
      (mockPrisma.processedMatch.upsert as jest.Mock).mockResolvedValue({});

      await repo.markCompleted('match-1', 'channel-1', 2);

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockPrisma.matchDelivery.update).toHaveBeenCalledWith({
        where: { matchId_channelId: { matchId: 'match-1', channelId: 'channel-1' } },
        data: expect.objectContaining({
          status: 'COMPLETED',
          sentBatchCount: 2,
          totalBatches: 2,
          completedAt: expect.any(Date),
          lastError: null,
          nextRetryAt: null,
        }),
      });
      expect(mockPrisma.processedMatch.upsert).toHaveBeenCalledWith({
        where: { matchId: 'match-1' },
        update: {},
        create: { matchId: 'match-1' },
      });
    });
  });

  describe('recordAttemptFailure', () => {
    it('increments attempts, truncates lastError to 1000 chars, and keeps status PENDING when no batches sent', async () => {
      const nextRetryAt = new Date('2026-07-14T09:05:00.000Z');
      (mockPrisma.matchDelivery.findUnique as jest.Mock).mockResolvedValue(
        makeRecord({ sentBatchCount: 0 })
      );
      (mockPrisma.matchDelivery.update as jest.Mock).mockResolvedValue({});
      const longError = 'x'.repeat(1500);

      await repo.recordAttemptFailure('match-1', 'channel-1', longError, nextRetryAt, false);

      expect(mockPrisma.matchDelivery.update).toHaveBeenCalledWith({
        where: { id: 'delivery-1', status: { in: ['PENDING', 'DELIVERING'] } },
        data: {
          attempts: { increment: 1 },
          lastError: 'x'.repeat(1000),
          nextRetryAt,
          status: 'PENDING',
        },
      });
    });

    it('keeps status DELIVERING on non-terminal failure when at least one batch was already sent', async () => {
      const nextRetryAt = new Date('2026-07-14T09:05:00.000Z');
      (mockPrisma.matchDelivery.findUnique as jest.Mock).mockResolvedValue(
        makeRecord({ status: 'DELIVERING', sentBatchCount: 1 })
      );
      (mockPrisma.matchDelivery.update as jest.Mock).mockResolvedValue({});

      await repo.recordAttemptFailure('match-1', 'channel-1', 'rate limited', nextRetryAt, false);

      expect(mockPrisma.matchDelivery.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'DELIVERING',
            nextRetryAt,
          }),
        })
      );
    });

    it('marks status FAILED and clears nextRetryAt on terminal failure', async () => {
      const nextRetryAt = new Date('2026-07-14T09:05:00.000Z');
      (mockPrisma.matchDelivery.findUnique as jest.Mock).mockResolvedValue(
        makeRecord({ status: 'DELIVERING', sentBatchCount: 1 })
      );
      (mockPrisma.matchDelivery.update as jest.Mock).mockResolvedValue({});

      await repo.recordAttemptFailure('match-1', 'channel-1', 'fatal error', nextRetryAt, true);

      expect(mockPrisma.matchDelivery.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'FAILED',
            nextRetryAt: null,
            lastError: 'fatal error',
          }),
        })
      );
    });
  });

  describe('getPendingStats', () => {
    it('returns pending count, failed count, and oldest pending age in ms', async () => {
      const now = new Date('2026-07-14T08:10:00.000Z');
      const oldestDiscoveredAt = new Date('2026-07-14T08:00:00.000Z');
      (mockPrisma.matchDelivery.count as jest.Mock)
        .mockResolvedValueOnce(3)
        .mockResolvedValueOnce(1);
      (mockPrisma.matchDelivery.findFirst as jest.Mock).mockResolvedValue({
        discoveredAt: oldestDiscoveredAt,
      });

      const stats = await repo.getPendingStats('channel-1', now);

      expect(stats).toEqual({
        pendingCount: 3,
        failedCount: 1,
        oldestPendingAgeMs: 10 * 60 * 1000,
      });
    });

    it('returns null oldestPendingAgeMs when no pending deliveries exist', async () => {
      (mockPrisma.matchDelivery.count as jest.Mock)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(2);
      (mockPrisma.matchDelivery.findFirst as jest.Mock).mockResolvedValue(null);

      const stats = await repo.getPendingStats('channel-1', new Date('2026-07-14T08:10:00.000Z'));

      expect(stats).toEqual({
        pendingCount: 0,
        failedCount: 2,
        oldestPendingAgeMs: null,
      });
    });
  });
});
