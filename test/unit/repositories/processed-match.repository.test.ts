import type { PrismaClient } from '../../../generated/prisma/client';
import { ProcessedMatchRepository } from '../../../src/data/repositories/processed-match.repository';

const mockPrisma = {
  $transaction: jest.fn((ops) => Promise.all(ops)),
  matchDelivery: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  processedMatch: {
    findMany: jest.fn(),
    create: jest.fn(),
    upsert: jest.fn(),
    deleteMany: jest.fn(),
    findFirst: jest.fn(),
  },
} as unknown as PrismaClient;

describe('ProcessedMatchRepository', () => {
  const repo = new ProcessedMatchRepository(mockPrisma);

  beforeEach(() => jest.clearAllMocks());

  it('returns all processed match IDs', async () => {
    (mockPrisma.processedMatch.findMany as jest.Mock).mockResolvedValue([
      { matchId: 'match-1' },
      { matchId: 'match-2' },
    ]);
    const result = await repo.getProcessedMatches();
    expect(result).toEqual(['match-1', 'match-2']);
  });

  it('short-circuits findProcessedMatchIds when candidateIds is empty', async () => {
    const result = await repo.findProcessedMatchIds([]);

    expect(result).toEqual(new Set());
    expect(mockPrisma.processedMatch.findMany).not.toHaveBeenCalled();
  });

  it('returns scoped Set of processed match IDs for candidateIds', async () => {
    (mockPrisma.processedMatch.findMany as jest.Mock).mockResolvedValue([
      { matchId: 'match-1' },
      { matchId: 'match-3' },
    ]);

    const result = await repo.findProcessedMatchIds(['match-1', 'match-2', 'match-3']);

    expect(result).toEqual(new Set(['match-1', 'match-3']));
    expect(mockPrisma.processedMatch.findMany).toHaveBeenCalledWith({
      where: { matchId: { in: ['match-1', 'match-2', 'match-3'] } },
      select: { matchId: true },
    });
  });

  it('upserts a processed match idempotently', async () => {
    (mockPrisma.processedMatch.upsert as jest.Mock).mockResolvedValue({});

    await repo.upsertProcessedMatch('match-abc');

    expect(mockPrisma.processedMatch.upsert).toHaveBeenCalledWith({
      where: { matchId: 'match-abc' },
      update: {},
      create: { matchId: 'match-abc' },
    });
  });

  it('adds a processed match', async () => {
    (mockPrisma.processedMatch.create as jest.Mock).mockResolvedValue({});
    await repo.addProcessedMatch('match-abc');
    expect(mockPrisma.processedMatch.create).toHaveBeenCalledWith({
      data: { matchId: 'match-abc' },
    });
  });

  it('removes a match by ID, returns true if deleted', async () => {
    (mockPrisma.processedMatch.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });
    const result = await repo.removeProcessedMatch('match-abc');
    expect(result).toBe(true);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.matchDelivery.deleteMany).toHaveBeenCalledWith({
      where: { matchId: 'match-abc' },
    });
  });

  it('returns false when removing a non-existent match', async () => {
    (mockPrisma.processedMatch.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
    const result = await repo.removeProcessedMatch('missing');
    expect(result).toBe(false);
  });

  it('returns the last processed match', async () => {
    const now = new Date();
    (mockPrisma.processedMatch.findFirst as jest.Mock).mockResolvedValue({
      matchId: 'last-match',
      processedAt: now,
    });
    const result = await repo.getLastProcessedMatch();
    expect(result).toEqual({ matchId: 'last-match', processedAt: now });
  });
});
