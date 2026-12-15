import type { PrismaClient } from '../../../generated/prisma/client';
import { TelemetryRepository } from '../../../src/data/repositories/telemetry.repository';
import type { MatchAnalysis } from '../../../src/types/analytics-results.types';
import { CURRENT_TELEMETRY_ANALYSIS_VERSION } from '../../../src/types/telemetry-cache.types';

const mockPrisma = {
  matchTelemetry: {
    upsert: jest.fn(),
    findUnique: jest.fn(),
  },
} as unknown as PrismaClient;

const makeAnalysis = (): MatchAnalysis => ({
  matchId: 'match-1',
  processingTimeMs: 42,
  totalEventsProcessed: 3,
  playerAnalyses: new Map([
    [
      'account.player-1',
      {
        playerName: 'Player1',
        accountId: 'account.player-1',
        matchStartTime: new Date('2026-07-14T08:00:00.000Z'),
        killEvents: [],
        knockdownEvents: [],
        damageEvents: [],
        reviveEvents: [],
        deathEvents: [],
        knockedDownEvents: [],
        specialEvents: [],
        weaponStats: [],
        killChains: [
          {
            startTime: new Date('2026-07-14T08:05:00.000Z'),
            kills: [],
            duration: 0,
            weaponsUsed: [],
            averageTimeBetweenKills: 0,
          },
        ],
        calculatedAssists: [],
        totalDamageDealt: 100,
        totalDamageTaken: 50,
        kdRatio: 2,
        avgKillDistance: 0,
        headshotPercentage: 0,
        killsPerMinute: 0,
      },
    ],
  ]),
});

const serializedPlayers = (key = 'Player1') => ({
  [key]: {
    ...makeAnalysis().playerAnalyses.get('account.player-1'),
    matchStartTime: '2026-07-14T08:00:00.000Z',
    killChains: [
      {
        ...makeAnalysis().playerAnalyses.get('account.player-1')?.killChains[0],
        startTime: '2026-07-14T08:05:00.000Z',
      },
    ],
  },
});

describe('TelemetryRepository', () => {
  const repo = new TelemetryRepository(mockPrisma);

  beforeEach(() => jest.clearAllMocks());

  it('writes the current-version cache envelope', async () => {
    (mockPrisma.matchTelemetry.upsert as jest.Mock).mockResolvedValue({});

    await repo.saveTelemetry([{ _T: 'LogMatchStart' } as never], makeAnalysis());

    expect(mockPrisma.matchTelemetry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { matchId: 'match-1' },
        create: expect.objectContaining({
          matchId: 'match-1',
          playerAnalyses: expect.objectContaining({
            version: CURRENT_TELEMETRY_ANALYSIS_VERSION,
            matchId: 'match-1',
          }),
        }),
      })
    );
  });

  it('stores compact telemetry without returning the payload and restores every event in order', async () => {
    const events = Array.from({ length: 1200 }, (_, i) => ({
      _T: 'LogPlayerPosition',
      character: { name: 'Player一', location: { x: i, y: 10000, z: 50 } },
    }));
    await repo.saveTelemetry(events as never, makeAnalysis());
    const write = (mockPrisma.matchTelemetry.upsert as jest.Mock).mock.calls[0][0];
    expect(write.select).toEqual({ matchId: true });
    expect(JSON.stringify(write.create.rawEvents).length).toBeLessThan(
      JSON.stringify(events).length / 2
    );
    expect(write.update.rawEvents).toEqual(write.create.rawEvents);
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue(write.create);
    const result = await repo.getTelemetry('match-1');
    expect(result.kind).toBe('hit');
    if (result.kind !== 'hit') throw new Error('expected cache hit');
    expect(result.rawEvents).toEqual(events);
  });

  it('treats damaged compressed telemetry as a corrupt cache entry', async () => {
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents: { encoding: 'gzip-json-v1', chunks: ['broken'] },
    });
    expect(await repo.getTelemetry('match-1')).toMatchObject({
      kind: 'corrupt',
      reason: 'Invalid compressed telemetry',
    });
  });

  it('serializes analysis dates in the cache envelope', async () => {
    (mockPrisma.matchTelemetry.upsert as jest.Mock).mockResolvedValue({});

    await repo.saveTelemetry([{ _T: 'LogMatchStart' } as never], makeAnalysis());

    const upsert = (mockPrisma.matchTelemetry.upsert as jest.Mock).mock.calls[0][0];
    expect(upsert.update.playerAnalyses).toEqual(upsert.create.playerAnalyses);
    expect(mockPrisma.matchTelemetry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          playerAnalyses: expect.objectContaining({
            version: CURRENT_TELEMETRY_ANALYSIS_VERSION,
            players: {
              'account.player-1': expect.objectContaining({
                matchStartTime: '2026-07-14T08:00:00.000Z',
                killChains: [expect.objectContaining({ startTime: '2026-07-14T08:05:00.000Z' })],
              }),
            },
          }),
        }),
      })
    );
  });

  it('returns a cache miss when no persisted telemetry exists', async () => {
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue(null);

    const result = await repo.getTelemetry('match-xyz');

    expect(result).toEqual({ kind: 'miss' });
    expect(mockPrisma.matchTelemetry.findUnique).toHaveBeenCalledWith({
      where: { matchId: 'match-xyz' },
      select: { rawEvents: true, playerAnalyses: true },
    });
  });

  it('hydrates a version 2 row with analysisVersion 2', async () => {
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents: [{ _T: 'LogMatchStart' }],
      playerAnalyses: {
        version: 2,
        matchId: 'match-1',
        processingTimeMs: 42,
        totalEventsProcessed: 3,
        players: serializedPlayers('account.player-1'),
      },
    });

    const result = await repo.getTelemetry('match-1');

    expect(result.kind).toBe('hit');
    if (result.kind !== 'hit') throw new Error('expected cache hit');
    expect(result.analysisVersion).toBe(2);
    expect(
      result.matchAnalysis.playerAnalyses.get('account.player-1')?.matchStartTime
    ).toBeInstanceOf(Date);
    expect(
      result.matchAnalysis.playerAnalyses.get('account.player-1')?.killChains[0].startTime
    ).toBeInstanceOf(Date);
  });

  it('defaults specialEvents to an empty array for version 2 rows written before it existed', async () => {
    const { specialEvents: _omitted, ...legacyPlayer } = serializedPlayers().Player1;
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents: [{ _T: 'LogMatchStart' }],
      playerAnalyses: {
        version: 2,
        matchId: 'match-1',
        processingTimeMs: 42,
        totalEventsProcessed: 3,
        players: { 'account.player-1': legacyPlayer },
      },
    });

    const result = await repo.getTelemetry('match-1');

    expect(result.kind).toBe('hit');
    if (result.kind !== 'hit') throw new Error('expected cache hit');
    expect(result.analysisVersion).toBe(2);
    expect(result.matchAnalysis.playerAnalyses.get('account.player-1')?.specialEvents).toEqual([]);
  });

  it('hydrates the legacy unversioned player map with analysisVersion 1', async () => {
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents: [],
      playerAnalyses: serializedPlayers(),
    });

    await expect(repo.getTelemetry('match-legacy')).resolves.toMatchObject({
      kind: 'hit',
      analysisVersion: 1,
    });
  });

  it('hydrates a legacy player named version without treating it as an envelope', async () => {
    const rawEvents = [{ _T: 'LogMatchStart' }];
    const legacyPlayer = { ...serializedPlayers().Player1, playerName: 'version' };
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents,
      playerAnalyses: { version: legacyPlayer },
    });

    const result = await repo.getTelemetry('match-legacy-version');

    expect(result.kind).toBe('hit');
    if (result.kind !== 'hit') throw new Error('expected cache hit');
    expect(result.analysisVersion).toBe(1);
    expect(result.rawEvents).toEqual(rawEvents);
    expect(result.matchAnalysis.matchId).toBe('match-legacy-version');
    expect(result.matchAnalysis.processingTimeMs).toBe(0);
    expect(result.matchAnalysis.totalEventsProcessed).toBe(1);
    expect([...result.matchAnalysis.playerAnalyses.keys()]).toEqual(['version']);
    expect(result.matchAnalysis.playerAnalyses.get('version')?.playerName).toBe('version');
    expect(result.matchAnalysis.playerAnalyses.get('version')?.matchStartTime).toBeInstanceOf(Date);
    expect(
      result.matchAnalysis.playerAnalyses.get('version')?.killChains[0].startTime
    ).toBeInstanceOf(Date);
  });

  it('hydrates Date fields from a version 1 row with analysisVersion 1', async () => {
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents: [{ _T: 'LogMatchStart' }],
      playerAnalyses: {
        version: 1,
        matchId: 'match-1',
        processingTimeMs: 42,
        totalEventsProcessed: 3,
        players: serializedPlayers(),
      },
    });

    const result = await repo.getTelemetry('match-1');

    expect(result.kind).toBe('hit');
    if (result.kind !== 'hit') throw new Error('expected cache hit');
    expect(result.analysisVersion).toBe(1);
    expect(result.matchAnalysis.playerAnalyses.get('Player1')?.matchStartTime).toBeInstanceOf(Date);
    expect(
      result.matchAnalysis.playerAnalyses.get('Player1')?.killChains[0].startTime
    ).toBeInstanceOf(Date);
  });

  it.each([
    [null, 'playerAnalyses must be an object'],
    [{ version: 99 }, 'unsupported telemetry cache version 99'],
    [{ version: 1, matchId: 'match-1', players: [] }, 'players must be an object'],
    [{ version: 2, matchId: 'match-1', players: [] }, 'players must be an object'],
    [
      {
        version: 2,
        matchId: 'match-1',
        processingTimeMs: 0,
        totalEventsProcessed: 0,
        players: { Player1: { ...serializedPlayers().Player1, matchStartTime: 'not-a-date' } },
      },
      'invalid matchStartTime',
    ],
  ])(
    'returns raw_only preserving rawEvents when playerAnalyses is invalid (%p)',
    async (playerAnalyses, reason) => {
      const rawEvents = [{ _T: 'LogMatchStart' }];
      (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
        rawEvents,
        playerAnalyses,
      });

      await expect(repo.getTelemetry('match-1')).resolves.toEqual({
        kind: 'raw_only',
        rawEvents,
        reason,
      });
    }
  );

  it('classifies non-array rawEvents as corrupt', async () => {
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents: 'not-an-array',
      playerAnalyses: serializedPlayers(),
    });

    await expect(repo.getTelemetry('match-1')).resolves.toEqual({
      kind: 'corrupt',
      reason: 'rawEvents must be an array',
    });
  });

  it('classifies raw events without a string _T as corrupt', async () => {
    (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
      rawEvents: [{}],
      playerAnalyses: serializedPlayers(),
    });

    await expect(repo.getTelemetry('match-1')).resolves.toEqual({
      kind: 'corrupt',
      reason: 'rawEvents entries must contain a string _T',
    });
  });

  it.each([
    ['killEvents', {}, 'killEvents must be an array'],
    ['knockdownEvents', {}, 'knockdownEvents must be an array'],
    ['damageEvents', {}, 'damageEvents must be an array'],
    ['reviveEvents', {}, 'reviveEvents must be an array'],
    ['deathEvents', {}, 'deathEvents must be an array'],
    ['knockedDownEvents', {}, 'knockedDownEvents must be an array'],
    ['weaponStats', {}, 'weaponStats must be an array'],
    ['killChains', {}, 'killChains must be an array'],
    ['calculatedAssists', {}, 'calculatedAssists must be an array'],
    ['totalDamageDealt', Number.POSITIVE_INFINITY, 'totalDamageDealt must be a finite number'],
    ['totalDamageTaken', Number.POSITIVE_INFINITY, 'totalDamageTaken must be a finite number'],
    ['kdRatio', Number.POSITIVE_INFINITY, 'kdRatio must be a finite number'],
    ['avgKillDistance', Number.POSITIVE_INFINITY, 'avgKillDistance must be a finite number'],
    ['headshotPercentage', Number.POSITIVE_INFINITY, 'headshotPercentage must be a finite number'],
    ['killsPerMinute', Number.POSITIVE_INFINITY, 'killsPerMinute must be a finite number'],
  ])(
    'returns raw_only for an invalid %s player field when rawEvents are valid',
    async (field, invalidValue, reason) => {
      const rawEvents = [{ _T: 'LogMatchStart' }];
      (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
        rawEvents,
        playerAnalyses: {
          Player1: { ...serializedPlayers().Player1, [field]: invalidValue },
        },
      });

      await expect(repo.getTelemetry('match-1')).resolves.toEqual({
        kind: 'raw_only',
        rawEvents,
        reason,
      });
    }
  );

  it.each([
    ['kills', {}, 'kill chain kills must be an array'],
    ['weaponsUsed', {}, 'kill chain weaponsUsed must be an array'],
    ['weaponsUsed', [42], 'kill chain weaponsUsed must contain strings'],
    ['duration', Number.POSITIVE_INFINITY, 'kill chain duration must be a finite number'],
    [
      'averageTimeBetweenKills',
      Number.POSITIVE_INFINITY,
      'kill chain averageTimeBetweenKills must be a finite number',
    ],
  ])(
    'returns raw_only for an invalid %s kill-chain field when rawEvents are valid',
    async (field, invalidValue, reason) => {
      const rawEvents = [{ _T: 'LogMatchStart' }];
      const player = serializedPlayers().Player1;
      (mockPrisma.matchTelemetry.findUnique as jest.Mock).mockResolvedValue({
        rawEvents,
        playerAnalyses: {
          Player1: {
            ...player,
            killChains: [{ ...player.killChains[0], [field]: invalidValue }],
          },
        },
      });

      await expect(repo.getTelemetry('match-1')).resolves.toEqual({
        kind: 'raw_only',
        rawEvents,
        reason,
      });
    }
  );
});
