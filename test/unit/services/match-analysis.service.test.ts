import { PubgClient, type TelemetryEvent } from '@j03fr0st/pubg-ts';
import { SeasonCacheRepository } from '../../../src/data/repositories/season-cache.repository';
import { TelemetryRepository } from '../../../src/data/repositories/telemetry.repository';
import { CoachingPipelineService } from '../../../src/services/coaching-pipeline.service';
import {
  type MatchAnalysisDependencies,
  MatchAnalysisService,
} from '../../../src/services/match-analysis.service';
import { PlayerStatsService } from '../../../src/services/player-stats.service';
import { TelemetryProcessorService } from '../../../src/services/telemetry-processor.service';
import type { MatchAnalysis, PlayerAnalysis } from '../../../src/types/analytics-results.types';
import { CURRENT_TELEMETRY_ANALYSIS_VERSION } from '../../../src/types/telemetry-cache.types';
import * as logger from '../../../src/utils/logger';
import {
  MATCH_PLAYED_AT,
  makeMatchParticipantStats,
  makeMatchSummary,
} from '../../fixtures/match-summary.fixture';

function createDependencies(): MatchAnalysisDependencies {
  const pubgClient = new PubgClient({ apiKey: 'test-api-key', shard: 'steam' });
  const prisma = {} as never;
  return {
    pubgClient,
    telemetryRepository: new TelemetryRepository(prisma),
    telemetryProcessor: new TelemetryProcessorService(),
    playerStatsService: new PlayerStatsService(
      pubgClient,
      'steam',
      new SeasonCacheRepository(prisma)
    ),
    coachingPipeline: new CoachingPipelineService({
      analyze: () => [],
      narrate: async () => ({ sections: [] }),
    }),
  };
}

function createPlayerAnalysis(playerName: string, accountId: string): PlayerAnalysis {
  return {
    playerName,
    accountId,
    matchStartTime: new Date(MATCH_PLAYED_AT.getTime()),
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
    totalDamageDealt: 320,
    totalDamageTaken: 110,
    kdRatio: 2,
    avgKillDistance: 65,
    headshotPercentage: 50,
    killsPerMinute: 0.1,
  };
}

function createMatchAnalysis(
  matchId: string,
  entries: Array<[string, PlayerAnalysis]>
): MatchAnalysis {
  return {
    matchId,
    playerAnalyses: new Map(entries),
    processingTimeMs: 12,
    totalEventsProcessed: 50,
  };
}

describe('MatchAnalysisService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns only summary without telemetry work when telemetryUrl is absent', async () => {
    const deps = createDependencies();
    const getTelemetry = jest.spyOn(deps.telemetryRepository, 'getTelemetry');
    const downloadTelemetry = jest.spyOn(deps.pubgClient.matches, 'getTelemetry');
    const processTelemetry = jest.spyOn(deps.telemetryProcessor, 'processMatchTelemetry');
    const getSeasonStats = jest.spyOn(deps.playerStatsService, 'getSeasonStats');
    const runCoaching = jest.spyOn(deps.coachingPipeline, 'run');
    const debugSpy = jest.spyOn(logger, 'debug').mockImplementation();
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'no-telemetry-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      players: [
        {
          name: 'SoloPlayer',
          pubgId: 'account.solo',
          stats: makeMatchParticipantStats(),
        },
      ],
    });

    const result = await service.analyze(summary);

    expect(result).toEqual({ summary });
    expect(debugSpy).toHaveBeenCalledWith(expect.any(String), {
      matchId: 'no-telemetry-match',
      outcome: 'no_telemetry_url',
    });
    expect(getTelemetry).not.toHaveBeenCalled();
    expect(downloadTelemetry).not.toHaveBeenCalled();
    expect(processTelemetry).not.toHaveBeenCalled();
    expect(getSeasonStats).not.toHaveBeenCalled();
    expect(runCoaching).not.toHaveBeenCalled();
  });

  it('reuses a v2 cache hit with full player coverage without PUBG download or reprocessing', async () => {
    const deps = createDependencies();
    const rawEvents: TelemetryEvent[] = [
      { _D: MATCH_PLAYED_AT.toISOString(), _T: 'LogMatchStart' } as TelemetryEvent,
    ];
    const cachedAnalysis = createMatchAnalysis('cached-v2-match', [
      ['account.alpha', createPlayerAnalysis('Alpha', 'account.alpha')],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'hit',
      matchAnalysis: cachedAnalysis,
      rawEvents,
      analysisVersion: CURRENT_TELEMETRY_ANALYSIS_VERSION,
    });
    const saveTelemetry = jest.spyOn(deps.telemetryRepository, 'saveTelemetry');
    const downloadTelemetry = jest.spyOn(deps.pubgClient.matches, 'getTelemetry');
    const processTelemetry = jest.spyOn(deps.telemetryProcessor, 'processMatchTelemetry');
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    const coachingNarration = {
      sections: [{ playerName: 'Alpha', lines: ['Hold high ground before rotating.'] }],
    };
    const runCoaching = jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({
      kind: 'ok',
      insights: [],
      narration: coachingNarration,
    });
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'cached-v2-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/cached-v2-match',
      players: [
        {
          name: 'Alpha',
          pubgId: 'account.alpha',
          stats: makeMatchParticipantStats(),
        },
      ],
      monitoredAccountIds: ['account.alpha'],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(result.matchAnalysis).toBe(cachedAnalysis);
    expect(result.coachingNarration).toEqual(coachingNarration);
    expect(downloadTelemetry).not.toHaveBeenCalled();
    expect(processTelemetry).not.toHaveBeenCalled();
    expect(saveTelemetry).not.toHaveBeenCalled();
    expect(runCoaching).toHaveBeenCalledWith(
      cachedAnalysis,
      [{ name: 'Alpha', accountId: 'account.alpha' }],
      rawEvents
    );
  });

  it('recomputes only missing players from cached rawEvents on a partial v2 cache hit and merges results', async () => {
    const deps = createDependencies();
    const rawEvents: TelemetryEvent[] = [
      { _D: MATCH_PLAYED_AT.toISOString(), _T: 'LogMatchStart' } as TelemetryEvent,
    ];
    const alphaAnalysis = createPlayerAnalysis('Alpha', 'account.alpha');
    const bravoAnalysis = createPlayerAnalysis('Bravo', 'account.bravo');
    const cachedAnalysis = createMatchAnalysis('partial-hit-match', [
      ['account.alpha', alphaAnalysis],
    ]);
    const incrementalAnalysis = createMatchAnalysis('partial-hit-match', [
      ['account.bravo', bravoAnalysis],
    ]);

    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'hit',
      matchAnalysis: cachedAnalysis,
      rawEvents,
      analysisVersion: CURRENT_TELEMETRY_ANALYSIS_VERSION,
    });
    const saveTelemetry = jest
      .spyOn(deps.telemetryRepository, 'saveTelemetry')
      .mockResolvedValue(undefined);
    const downloadTelemetry = jest.spyOn(deps.pubgClient.matches, 'getTelemetry');
    const processTelemetry = jest
      .spyOn(deps.telemetryProcessor, 'processMatchTelemetry')
      .mockResolvedValue(incrementalAnalysis);
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({ kind: 'empty' });
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'partial-hit-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/partial-hit-match',
      players: [
        { name: 'Alpha', pubgId: 'account.alpha', stats: makeMatchParticipantStats() },
        { name: 'Bravo', pubgId: 'account.bravo', stats: makeMatchParticipantStats() },
      ],
      monitoredAccountIds: ['account.alpha', 'account.bravo'],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(downloadTelemetry).not.toHaveBeenCalled();
    expect(processTelemetry).toHaveBeenCalledWith(
      rawEvents,
      'partial-hit-match',
      summary.playedAt,
      [{ name: 'Bravo', accountId: 'account.bravo' }]
    );
    expect(result.matchAnalysis?.playerAnalyses.get('account.alpha')).toBe(alphaAnalysis);
    expect(result.matchAnalysis?.playerAnalyses.get('account.bravo')).toBe(bravoAnalysis);
    expect(saveTelemetry).toHaveBeenCalledWith(rawEvents, result.matchAnalysis);
  });

  it('recomputes from cached rawEvents and upgrades to v2 on legacy v1 cache hits', async () => {
    const deps = createDependencies();
    const rawEvents: TelemetryEvent[] = [
      { _D: MATCH_PLAYED_AT.toISOString(), _T: 'LogMatchStart' } as TelemetryEvent,
    ];
    const legacyAnalysis = createMatchAnalysis('legacy-v1-match', [
      ['LegacyPlayer', createPlayerAnalysis('LegacyPlayer', '')],
    ]);
    const upgradedAnalysis = createMatchAnalysis('legacy-v1-match', [
      ['account.legacy', createPlayerAnalysis('LegacyPlayer', 'account.legacy')],
    ]);

    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'hit',
      matchAnalysis: legacyAnalysis,
      rawEvents,
      analysisVersion: 1,
    });
    const saveTelemetry = jest
      .spyOn(deps.telemetryRepository, 'saveTelemetry')
      .mockResolvedValue(undefined);
    const downloadTelemetry = jest.spyOn(deps.pubgClient.matches, 'getTelemetry');
    const processTelemetry = jest
      .spyOn(deps.telemetryProcessor, 'processMatchTelemetry')
      .mockResolvedValue(upgradedAnalysis);
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({ kind: 'empty' });
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'legacy-v1-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/legacy-v1-match',
      players: [
        { name: 'LegacyPlayer', pubgId: 'account.legacy', stats: makeMatchParticipantStats() },
      ],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(downloadTelemetry).not.toHaveBeenCalled();
    expect(processTelemetry).toHaveBeenCalledWith(rawEvents, 'legacy-v1-match', summary.playedAt, [
      { name: 'LegacyPlayer', accountId: 'account.legacy' },
    ]);
    expect(saveTelemetry).toHaveBeenCalledWith(rawEvents, upgradedAnalysis);
    expect(result.matchAnalysis).toBe(upgradedAnalysis);
  });

  it('computes analysis from cached rawEvents without PUBG download on raw_only cache result', async () => {
    const deps = createDependencies();
    const rawEvents: TelemetryEvent[] = [
      { _D: MATCH_PLAYED_AT.toISOString(), _T: 'LogMatchStart' } as TelemetryEvent,
    ];
    const computedAnalysis = createMatchAnalysis('raw-only-match', [
      ['account.raw', createPlayerAnalysis('RawPlayer', 'account.raw')],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'raw_only',
      rawEvents,
      reason: 'invalid matchStartTime',
    });
    const saveTelemetry = jest
      .spyOn(deps.telemetryRepository, 'saveTelemetry')
      .mockResolvedValue(undefined);
    const downloadTelemetry = jest.spyOn(deps.pubgClient.matches, 'getTelemetry');
    const processTelemetry = jest
      .spyOn(deps.telemetryProcessor, 'processMatchTelemetry')
      .mockResolvedValue(computedAnalysis);
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({ kind: 'empty' });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'raw-only-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/raw-only-match',
      players: [{ name: 'RawPlayer', pubgId: 'account.raw', stats: makeMatchParticipantStats() }],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(downloadTelemetry).not.toHaveBeenCalled();
    expect(processTelemetry).toHaveBeenCalledWith(rawEvents, 'raw-only-match', summary.playedAt, [
      { name: 'RawPlayer', accountId: 'account.raw' },
    ]);
    expect(saveTelemetry).toHaveBeenCalledWith(rawEvents, computedAnalysis);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        matchId: 'raw-only-match',
        outcome: 'raw_only',
        reason: 'invalid matchStartTime',
      })
    );
    expect(result.matchAnalysis).toBe(computedAnalysis);
  });

  it('downloads telemetry from PUBG on corrupt cache and caches the recomputed analysis', async () => {
    const deps = createDependencies();
    const rawEvents: TelemetryEvent[] = [
      { _D: MATCH_PLAYED_AT.toISOString(), _T: 'LogMatchStart' } as TelemetryEvent,
    ];
    const computedAnalysis = createMatchAnalysis('corrupt-match', [
      ['account.corrupt', createPlayerAnalysis('CorruptPlayer', 'account.corrupt')],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'corrupt',
      reason: 'rawEvents must be an array',
    });
    const saveTelemetry = jest
      .spyOn(deps.telemetryRepository, 'saveTelemetry')
      .mockResolvedValue(undefined);
    const downloadTelemetry = jest
      .spyOn(deps.pubgClient.matches, 'getTelemetry')
      .mockResolvedValue(rawEvents);
    const processTelemetry = jest
      .spyOn(deps.telemetryProcessor, 'processMatchTelemetry')
      .mockResolvedValue(computedAnalysis);
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({ kind: 'empty' });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'corrupt-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/corrupt-match',
      players: [
        { name: 'CorruptPlayer', pubgId: 'account.corrupt', stats: makeMatchParticipantStats() },
      ],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        matchId: 'corrupt-match',
        outcome: 'corrupt',
        reason: 'rawEvents must be an array',
      })
    );
    expect(downloadTelemetry).toHaveBeenCalledWith('corrupt-match');
    expect(processTelemetry).toHaveBeenCalledWith(rawEvents, 'corrupt-match', summary.playedAt, [
      { name: 'CorruptPlayer', accountId: 'account.corrupt' },
    ]);
    expect(saveTelemetry).toHaveBeenCalledWith(rawEvents, computedAnalysis);
    expect(result.matchAnalysis).toBe(computedAnalysis);
  });

  it('downloads telemetry on cache miss and succeeds even if saving cache fails', async () => {
    const deps = createDependencies();
    const rawEvents: TelemetryEvent[] = [];
    const computedAnalysis = createMatchAnalysis('miss-match', [
      ['account.miss', createPlayerAnalysis('MissPlayer', 'account.miss')],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({ kind: 'miss' });
    const saveTelemetry = jest
      .spyOn(deps.telemetryRepository, 'saveTelemetry')
      .mockRejectedValue(new Error('disk full'));
    const downloadTelemetry = jest
      .spyOn(deps.pubgClient.matches, 'getTelemetry')
      .mockResolvedValue(rawEvents);
    jest
      .spyOn(deps.telemetryProcessor, 'processMatchTelemetry')
      .mockResolvedValue(computedAnalysis);
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({ kind: 'empty' });
    jest.spyOn(logger, 'debug').mockImplementation();
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'miss-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/miss-match',
      players: [{ name: 'MissPlayer', pubgId: 'account.miss', stats: makeMatchParticipantStats() }],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(downloadTelemetry).toHaveBeenCalledWith('miss-match');
    expect(saveTelemetry).toHaveBeenCalledWith(rawEvents, computedAnalysis);
    expect(result.matchAnalysis).toBe(computedAnalysis);
  });

  it('passes only monitored players to coachingPipeline, excluding unmonitored teammates', async () => {
    const deps = createDependencies();
    const rawEvents: TelemetryEvent[] = [];
    const cachedAnalysis = createMatchAnalysis('monitored-coaching-match', [
      ['account.monitored', createPlayerAnalysis('MonitoredPlayer', 'account.monitored')],
      ['account.teammate', createPlayerAnalysis('RandomTeammate', 'account.teammate')],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'hit',
      matchAnalysis: cachedAnalysis,
      rawEvents,
      analysisVersion: CURRENT_TELEMETRY_ANALYSIS_VERSION,
    });
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    const runCoaching = jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({
      kind: 'ok',
      insights: [],
      narration: {
        sections: [{ playerName: 'MonitoredPlayer', lines: ['Smoke before reviving.'] }],
      },
    });
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'monitored-coaching-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/monitored-coaching-match',
      players: [
        {
          name: 'MonitoredPlayer',
          pubgId: 'account.monitored',
          stats: makeMatchParticipantStats(),
        },
        {
          name: 'RandomTeammate',
          pubgId: 'account.teammate',
          stats: makeMatchParticipantStats(),
        },
      ],
      monitoredAccountIds: ['account.monitored'],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(runCoaching).toHaveBeenCalledWith(
      cachedAnalysis,
      [{ name: 'MonitoredPlayer', accountId: 'account.monitored' }],
      rawEvents
    );
    expect(result.coachingNarration?.sections).toEqual([
      { playerName: 'MonitoredPlayer', lines: ['Smoke before reviving.'] },
    ]);
  });

  it('computes opponent and lobby difficulty and degrades gracefully on season stats errors', async () => {
    const deps = createDependencies();
    const trackedAnalysis = createPlayerAnalysis('TrackedPlayer', 'account.tracked');
    trackedAnalysis.killEvents = JSON.parse(
      JSON.stringify([
        {
          _D: '2026-07-14T08:01:00.000Z',
          _T: 'LogPlayerKillV2',
          killer: { name: 'TrackedPlayer', accountId: 'account.tracked' },
          victim: { name: 'EnemyA', accountId: 'account.enemy-a' },
        },
        {
          _D: '2026-07-14T08:02:00.000Z',
          _T: 'LogPlayerKillV2',
          killer: { name: 'TrackedPlayer', accountId: 'account.tracked' },
          victim: { name: 'EnemyB', accountId: 'account.enemy-b' },
        },
      ])
    );
    const matchAnalysis = createMatchAnalysis('difficulty-match', [
      ['account.tracked', trackedAnalysis],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'hit',
      matchAnalysis,
      rawEvents: [],
      analysisVersion: CURRENT_TELEMETRY_ANALYSIS_VERSION,
    });
    const seasonStatsSpy = jest
      .spyOn(deps.playerStatsService, 'getSeasonStats')
      .mockResolvedValueOnce(
        new Map([
          ['account.enemy-a', { kd: 1.5, adr: 225 }],
          ['account.enemy-b', { kd: 1.5, adr: 225 }],
        ])
      )
      .mockResolvedValueOnce(new Map([['account.tracked', { kd: 2, adr: 300 }]]));
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({ kind: 'empty' });
    const service = new MatchAnalysisService(deps);
    const trackedPlayer = {
      name: 'TrackedPlayer',
      pubgId: 'account.tracked',
      stats: makeMatchParticipantStats(),
    };
    const summary = makeMatchSummary({
      matchId: 'difficulty-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/difficulty-match',
      players: [trackedPlayer],
      lobbyPlayers: [
        trackedPlayer,
        { name: 'EnemyA', pubgId: 'account.enemy-a', stats: makeMatchParticipantStats() },
        { name: 'BotPlayer', pubgId: 'ai.bot-1', stats: makeMatchParticipantStats() },
      ],
    });

    const result = await service.analyze(summary);

    expect(seasonStatsSpy).toHaveBeenNthCalledWith(
      1,
      ['account.enemy-a', 'account.enemy-b'],
      'squad'
    );
    expect(seasonStatsSpy).toHaveBeenNthCalledWith(2, ['account.tracked'], 'squad');
    expect(result.opponentDifficulty).toEqual({
      score: 75,
      label: 'Hard',
      opponentCount: 2,
    });
    expect(result.lobbyDifficulty).toEqual({
      score: 58,
      label: 'Standard',
      playerCount: 3,
      humanCount: 2,
      botCount: 1,
    });
    expect(result.seasonStats?.get('account.enemy-a')).toEqual({ kd: 1.5, adr: 225 });
    expect(result.seasonStats?.get('account.tracked')).toEqual({ kd: 2, adr: 300 });
  });

  it('warns and preserves match analysis when playerStatsService fails', async () => {
    const deps = createDependencies();
    const trackedAnalysis = createPlayerAnalysis('TrackedPlayer', 'account.tracked');
    trackedAnalysis.killEvents = JSON.parse(
      JSON.stringify([
        {
          _D: '2026-07-14T08:01:00.000Z',
          _T: 'LogPlayerKillV2',
          killer: { name: 'TrackedPlayer', accountId: 'account.tracked' },
          victim: { name: 'EnemyA', accountId: 'account.enemy-a' },
        },
      ])
    );
    const matchAnalysis = createMatchAnalysis('stats-failure-match', [
      ['account.tracked', trackedAnalysis],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'hit',
      matchAnalysis,
      rawEvents: [],
      analysisVersion: CURRENT_TELEMETRY_ANALYSIS_VERSION,
    });
    jest
      .spyOn(deps.playerStatsService, 'getSeasonStats')
      .mockRejectedValue(new Error('PUBG stats rate limited'));
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({ kind: 'empty' });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'stats-failure-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/stats-failure-match',
      players: [
        { name: 'TrackedPlayer', pubgId: 'account.tracked', stats: makeMatchParticipantStats() },
      ],
      lobbyPlayers: [
        { name: 'TrackedPlayer', pubgId: 'account.tracked', stats: makeMatchParticipantStats() },
      ],
    });

    const result = await service.analyze(summary);

    expect(result.matchAnalysis).toBe(matchAnalysis);
    expect(result.opponentDifficulty).toBeUndefined();
    expect(result.lobbyDifficulty).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ matchId: 'stats-failure-match' })
    );
  });

  it('omits coaching narration when coaching pipeline fails without losing match analysis', async () => {
    const deps = createDependencies();
    const matchAnalysis = createMatchAnalysis('coaching-failed-match', [
      ['account.coached', createPlayerAnalysis('CoachedPlayer', 'account.coached')],
    ]);
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({
      kind: 'hit',
      matchAnalysis,
      rawEvents: [],
      analysisVersion: CURRENT_TELEMETRY_ANALYSIS_VERSION,
    });
    jest.spyOn(deps.playerStatsService, 'getSeasonStats').mockResolvedValue(new Map());
    jest.spyOn(deps.coachingPipeline, 'run').mockResolvedValue({
      kind: 'failed',
      stage: 'narrate',
      reason: 'provider timeout',
    });
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation();
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'coaching-failed-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/coaching-failed-match',
      players: [
        { name: 'CoachedPlayer', pubgId: 'account.coached', stats: makeMatchParticipantStats() },
      ],
      lobbyPlayers: [],
    });

    const result = await service.analyze(summary);

    expect(result.matchAnalysis).toBe(matchAnalysis);
    expect(result.coachingNarration).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        matchId: 'coaching-failed-match',
        stage: 'narrate',
        reason: 'provider timeout',
      })
    );
  });

  it('degrades gracefully to basic summary when telemetry download fails', async () => {
    const deps = createDependencies();
    jest.spyOn(deps.telemetryRepository, 'getTelemetry').mockResolvedValue({ kind: 'miss' });
    jest
      .spyOn(deps.pubgClient.matches, 'getTelemetry')
      .mockRejectedValue(new Error('telemetry CDN 503'));
    const runCoaching = jest.spyOn(deps.coachingPipeline, 'run');
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation();
    const service = new MatchAnalysisService(deps);
    const summary = makeMatchSummary({
      matchId: 'download-failed-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/download-failed-match',
      players: [
        { name: 'FallbackPlayer', pubgId: 'account.fallback', stats: makeMatchParticipantStats() },
      ],
    });

    const result = await service.analyze(summary);

    expect(result).toEqual({ summary });
    expect(runCoaching).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        matchId: 'download-failed-match',
        reason: 'telemetry CDN 503',
      })
    );
  });
});
