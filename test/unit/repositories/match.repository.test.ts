import type { PrismaClient } from '../../../generated/prisma/client';
import { MatchRepository } from '../../../src/data/repositories/match.repository';
import { MatchInterpreter } from '../../../src/services/match-interpreter.service';
import { makeMatchResponse } from '../../fixtures/match-response.fixture';

const mockPrisma = {
  match: {
    upsert: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
  roster: { createMany: jest.fn(), deleteMany: jest.fn() },
  participant: { createMany: jest.fn(), deleteMany: jest.fn() },
  $transaction: jest.fn(),
} as unknown as PrismaClient;

describe('MatchRepository', () => {
  const repo = new MatchRepository(mockPrisma);
  const interpreter = new MatchInterpreter();

  beforeEach(() => jest.clearAllMocks());

  it('saves a match with batched roster and participant inserts inside a transaction', async () => {
    (mockPrisma.$transaction as jest.Mock).mockImplementation((fn) => fn(mockPrisma));
    (mockPrisma.match.upsert as jest.Mock).mockResolvedValue({ matchId: 'match-xyz' });
    (mockPrisma.roster.createMany as jest.Mock).mockResolvedValue({ count: 2 });
    (mockPrisma.participant.createMany as jest.Mock).mockResolvedValue({ count: 3 });
    const interpreted = interpreter.interpret(makeMatchResponse());

    await repo.saveMatch(interpreted);

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.match.upsert).toHaveBeenCalledWith({
      where: { matchId: 'match-xyz' },
      update: {},
      create: expect.objectContaining({
        matchId: 'match-xyz',
        playedAt: new Date('2026-07-14T08:00:00.000Z'),
        telemetryUrl: 'https://telemetry.example.com/match.json',
      }),
    });

    expect(mockPrisma.roster.createMany).toHaveBeenCalledTimes(1);
    const rosterRows = (mockPrisma.roster.createMany as jest.Mock).mock.calls[0][0].data;
    expect(rosterRows).toHaveLength(2);
    expect(rosterRows[0]).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        matchId: 'match-xyz',
        rank: 3,
        won: false,
      })
    );
    expect(rosterRows[1]).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        matchId: 'match-xyz',
        rank: 10,
        won: false,
      })
    );
    expect(rosterRows[0].id).not.toBe(rosterRows[1].id);

    expect(mockPrisma.participant.createMany).toHaveBeenCalledTimes(1);
    const participantRows = (mockPrisma.participant.createMany as jest.Mock).mock.calls[0][0].data;
    expect(participantRows).toHaveLength(3);
    expect(participantRows[0]).toEqual(
      expect.objectContaining({
        matchId: 'match-xyz',
        rosterId: rosterRows[0].id,
        pubgId: 'account.1',
        name: 'Player1',
      })
    );
    expect(participantRows[1]).toEqual(
      expect.objectContaining({
        matchId: 'match-xyz',
        rosterId: rosterRows[0].id,
        pubgId: 'account.2',
        name: 'TeamMate',
      })
    );
    expect(participantRows[2]).toEqual(
      expect.objectContaining({
        matchId: 'match-xyz',
        rosterId: rosterRows[1].id,
        pubgId: 'account.3',
        name: 'Opponent',
      })
    );
  });

  it('skips createMany calls when rosters or participants are empty', async () => {
    (mockPrisma.$transaction as jest.Mock).mockImplementation((fn) => fn(mockPrisma));
    (mockPrisma.match.upsert as jest.Mock).mockResolvedValue({ matchId: 'match-empty' });
    const interpreted = {
      ...interpreter.interpret(makeMatchResponse()),
      matchId: 'match-empty',
      rosters: [],
      participants: [],
    };

    await repo.saveMatch(interpreted);

    expect(mockPrisma.roster.createMany).not.toHaveBeenCalled();
    expect(mockPrisma.participant.createMany).not.toHaveBeenCalled();
  });

  it('atomically replaces child rows when the same match is saved again', async () => {
    const participantDeleteMany = mockPrisma.participant.deleteMany as jest.Mock;
    const rosterDeleteMany = mockPrisma.roster.deleteMany as jest.Mock;
    const rosterCreateMany = mockPrisma.roster.createMany as jest.Mock;
    const participantCreateMany = mockPrisma.participant.createMany as jest.Mock;
    (mockPrisma.$transaction as jest.Mock).mockImplementation((fn) => fn(mockPrisma));
    (mockPrisma.match.upsert as jest.Mock).mockResolvedValue({ matchId: 'match-xyz' });
    participantDeleteMany.mockResolvedValue({ count: 3 });
    rosterDeleteMany.mockResolvedValue({ count: 2 });
    rosterCreateMany.mockResolvedValue({ count: 2 });
    participantCreateMany.mockResolvedValue({ count: 3 });
    const interpreted = interpreter.interpret(makeMatchResponse());

    await repo.saveMatch(interpreted);
    await repo.saveMatch(interpreted);

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
    expect(participantDeleteMany).toHaveBeenCalledTimes(2);
    expect(participantDeleteMany).toHaveBeenNthCalledWith(1, {
      where: { matchId: 'match-xyz' },
    });
    expect(rosterDeleteMany).toHaveBeenCalledTimes(2);
    expect(rosterDeleteMany).toHaveBeenNthCalledWith(1, {
      where: { matchId: 'match-xyz' },
    });
    expect(rosterCreateMany).toHaveBeenCalledTimes(2);
    expect(participantCreateMany).toHaveBeenCalledTimes(2);
    expect(participantDeleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      rosterDeleteMany.mock.invocationCallOrder[0]
    );
    expect(rosterDeleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      rosterCreateMany.mock.invocationCallOrder[0]
    );
    expect(rosterCreateMany.mock.invocationCallOrder[0]).toBeLessThan(
      participantCreateMany.mock.invocationCallOrder[0]
    );
    expect(participantDeleteMany.mock.invocationCallOrder[1]).toBeGreaterThan(
      participantCreateMany.mock.invocationCallOrder[0]
    );
    expect(participantDeleteMany.mock.invocationCallOrder[1]).toBeLessThan(
      rosterDeleteMany.mock.invocationCallOrder[1]
    );
    expect(rosterDeleteMany.mock.invocationCallOrder[1]).toBeLessThan(
      rosterCreateMany.mock.invocationCallOrder[1]
    );
  });

  it('rolls back the transaction when an error occurs midway through saveMatch', async () => {
    const persistedMatches: string[] = [];
    const persistedRosters: unknown[] = [];
    const persistedParticipants: unknown[] = [];

    const txPrisma = {
      $transaction: jest.fn(async (fn: (tx: PrismaClient) => Promise<void>) => {
        const stagedMatches: string[] = [];
        const stagedRosters: unknown[] = [];
        const stagedParticipants: unknown[] = [];
        const tx = {
          match: {
            upsert: jest.fn(async ({ where }: { where: { matchId: string } }) => {
              stagedMatches.push(where.matchId);
              return { matchId: where.matchId };
            }),
          },
          participant: {
            deleteMany: jest.fn(async () => ({ count: 0 })),
            createMany: jest.fn(async () => {
              throw new Error('participant batch insert failed');
            }),
          },
          roster: {
            deleteMany: jest.fn(async () => ({ count: 0 })),
            createMany: jest.fn(async ({ data }: { data: unknown[] }) => {
              stagedRosters.push(...data);
              return { count: data.length };
            }),
          },
        } as unknown as PrismaClient;

        await fn(tx);
        // Only committed if callback resolves without throwing
        persistedMatches.push(...stagedMatches);
        persistedRosters.push(...stagedRosters);
        persistedParticipants.push(...stagedParticipants);
      }),
    } as unknown as PrismaClient;

    const txRepo = new MatchRepository(txPrisma);
    const interpreted = interpreter.interpret(makeMatchResponse());

    await expect(txRepo.saveMatch(interpreted)).rejects.toThrow('participant batch insert failed');
    expect(persistedMatches).toHaveLength(0);
    expect(persistedRosters).toHaveLength(0);
    expect(persistedParticipants).toHaveLength(0);
  });

  it('finds a match by matchId', async () => {
    (mockPrisma.match.findUnique as jest.Mock).mockResolvedValue({ matchId: 'match-xyz' });
    const result = await repo.findMatch('match-xyz');
    expect(result?.matchId).toBe('match-xyz');
  });
});
