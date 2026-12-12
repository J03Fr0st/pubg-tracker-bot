import { type MatchResponse, PubgClient } from '@j03fr0st/pubg-ts';
import { MatchRepository } from '../../../src/data/repositories/match.repository';
import type { MatchAnalysisService } from '../../../src/services/match-analysis.service';
import { MatchInterpreter } from '../../../src/services/match-interpreter.service';
import {
  type MatchProcessingDependencies,
  MatchProcessingService,
} from '../../../src/services/match-processing.service';
import type { AnalyzedMatch, InterpretedMatch } from '../../../src/types/match.types';
import * as logger from '../../../src/utils/logger';
import {
  MATCH_PLAYED_AT,
  makeMatchParticipantStats,
  makeMatchSummary,
} from '../../fixtures/match-summary.fixture';

function createInterpretedMatch(matchId: string): InterpretedMatch {
  return {
    matchId,
    gameMode: 'squad',
    mapName: 'Baltic_Main',
    duration: 1800,
    isCustomMatch: false,
    seasonState: 'progress',
    shardId: 'steam',
    telemetryUrl: `https://telemetry.example/${matchId}`,
    playedAt: new Date(MATCH_PLAYED_AT.getTime()),
    participants: [
      {
        participantId: 'part-1',
        pubgId: 'account.alpha',
        name: 'Alpha',
        stats: makeMatchParticipantStats({ kills: 3, winPlace: 2 }),
      },
      {
        participantId: 'part-2',
        pubgId: 'account.bravo',
        name: 'Bravo',
        stats: makeMatchParticipantStats({ kills: 1, winPlace: 2 }),
      },
    ],
    rosters: [
      {
        rosterId: 'roster-1',
        rank: 2,
        won: false,
        participantIds: ['part-1', 'part-2'],
      },
    ],
  };
}

function createDependencies(): MatchProcessingDependencies {
  const pubgClient = new PubgClient({ apiKey: 'test-api-key', shard: 'steam' });
  const prisma = {} as never;
  return {
    pubgClient,
    matchRepository: new MatchRepository(prisma),
    matchInterpreter: new MatchInterpreter(),
    matchAnalysis: {
      analyze: jest.fn(async (summary) => ({ summary })),
    } as unknown as MatchAnalysisService,
  };
}

describe('MatchProcessingService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fetches, interprets, persists match BEFORE analyzing, and returns the processed result', async () => {
    const deps = createDependencies();
    const rawResponse = { data: { id: 'manual-match' }, included: [] } as unknown as MatchResponse;
    const interpreted = createInterpretedMatch('manual-match');
    const callOrder: string[] = [];

    const getMatch = jest
      .spyOn(deps.pubgClient.matches, 'getMatch')
      .mockImplementation(async () => {
        callOrder.push('getMatch');
        return rawResponse;
      });
    const interpret = jest.spyOn(deps.matchInterpreter, 'interpret').mockImplementation(() => {
      callOrder.push('interpret');
      return interpreted;
    });
    const saveMatch = jest.spyOn(deps.matchRepository, 'saveMatch').mockImplementation(async () => {
      callOrder.push('saveMatch');
    });
    const analyzed: AnalyzedMatch = {
      summary: makeMatchSummary({
        matchId: 'manual-match',
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        players: [],
      }),
    };
    const analyze = jest
      .spyOn(deps.matchAnalysis, 'analyze')
      .mockImplementation(async (summary) => {
        callOrder.push('analyze');
        return { ...analyzed, summary };
      });

    const service = new MatchProcessingService(deps);
    const result = await service.loadAndAnalyzeMatch('manual-match', ['account.alpha']);

    expect(getMatch).toHaveBeenCalledWith('manual-match');
    expect(interpret).toHaveBeenCalledWith(rawResponse);
    expect(saveMatch).toHaveBeenCalledWith(interpreted);
    expect(analyze).toHaveBeenCalledWith(result.summary);
    expect(callOrder).toEqual(['getMatch', 'interpret', 'saveMatch', 'analyze']);
    expect(result.match).toBe(interpreted);
    expect(result.summary?.matchId).toBe('manual-match');
    expect(result.summary?.monitoredAccountIds).toEqual(['account.alpha']);
    expect(result.analyzedMatch?.summary).toBe(result.summary);
  });

  it('uses provided interpretedMatch without calling PUBG API getMatch', async () => {
    const deps = createDependencies();
    const interpreted = createInterpretedMatch('preloaded-match');
    const getMatch = jest.spyOn(deps.pubgClient.matches, 'getMatch');
    const interpret = jest.spyOn(deps.matchInterpreter, 'interpret');
    const saveMatch = jest.spyOn(deps.matchRepository, 'saveMatch').mockResolvedValue(undefined);
    const analyze = jest
      .spyOn(deps.matchAnalysis, 'analyze')
      .mockImplementation(async (summary) => ({ summary }));

    const service = new MatchProcessingService(deps);
    const result = await service.loadAndAnalyzeMatch('preloaded-match', ['account.alpha'], {
      interpretedMatch: interpreted,
    });

    expect(getMatch).not.toHaveBeenCalled();
    expect(interpret).not.toHaveBeenCalled();
    expect(saveMatch).toHaveBeenCalledWith(interpreted);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(result.match).toBe(interpreted);
    expect(result.summary?.matchId).toBe('preloaded-match');
    expect(result.analyzedMatch).not.toBeNull();
  });

  it('returns null summary and analyzedMatch when no monitored players participated', async () => {
    const deps = createDependencies();
    const interpreted = createInterpretedMatch('unmonitored-match');
    jest.spyOn(deps.matchRepository, 'saveMatch').mockResolvedValue(undefined);
    const analyze = jest.spyOn(deps.matchAnalysis, 'analyze');

    const service = new MatchProcessingService(deps);
    const result = await service.loadAndAnalyzeMatch('unmonitored-match', ['account.other'], {
      interpretedMatch: interpreted,
    });

    expect(result).toEqual({
      match: interpreted,
      summary: null,
      analyzedMatch: null,
    });
    expect(analyze).not.toHaveBeenCalled();
  });

  it('logs a warning and continues with analysis when persisting the match fails', async () => {
    const deps = createDependencies();
    const interpreted = createInterpretedMatch('persist-fail-match');
    jest
      .spyOn(deps.matchRepository, 'saveMatch')
      .mockRejectedValue(new Error('postgres connection reset'));
    const analyze = jest
      .spyOn(deps.matchAnalysis, 'analyze')
      .mockImplementation(async (summary) => ({ summary }));
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();

    const service = new MatchProcessingService(deps);
    const result = await service.loadAndAnalyzeMatch('persist-fail-match', ['account.alpha'], {
      interpretedMatch: interpreted,
    });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        matchId: 'persist-fail-match',
        reason: 'postgres connection reset',
      })
    );
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(result.summary?.matchId).toBe('persist-fail-match');
    expect(result.analyzedMatch).not.toBeNull();
  });
});
