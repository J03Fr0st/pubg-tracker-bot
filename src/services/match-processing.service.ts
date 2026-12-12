import type { PubgClient } from '@j03fr0st/pubg-ts';
import type { MatchRepository } from '../data/repositories/match.repository';
import type { AnalyzedMatch, InterpretedMatch, MatchSummary } from '../types/match.types';
import { warn } from '../utils/logger';
import type { MatchAnalysisService } from './match-analysis.service';
import type { MatchInterpreter } from './match-interpreter.service';

export interface MatchProcessingDependencies {
  pubgClient: PubgClient;
  matchRepository: MatchRepository;
  matchInterpreter: MatchInterpreter;
  matchAnalysis: MatchAnalysisService;
}

export interface ProcessedMatchResult {
  match: InterpretedMatch;
  summary: MatchSummary | null;
  analyzedMatch: AnalyzedMatch | null;
}

export class MatchProcessingService {
  public constructor(private readonly deps: MatchProcessingDependencies) {}

  public async loadAndAnalyzeMatch(
    matchId: string,
    monitoredAccountIds: readonly string[],
    options?: { interpretedMatch?: InterpretedMatch }
  ): Promise<ProcessedMatchResult> {
    const match =
      options?.interpretedMatch ??
      this.deps.matchInterpreter.interpret(await this.deps.pubgClient.matches.getMatch(matchId));

    try {
      await this.deps.matchRepository.saveMatch(match);
    } catch (err) {
      warn('Failed to persist interpreted match before telemetry analysis', {
        matchId: match.matchId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }

    const summary = this.deps.matchInterpreter.createSummary(match, monitoredAccountIds);
    if (!summary) {
      return { match, summary: null, analyzedMatch: null };
    }

    const analyzedMatch = await this.deps.matchAnalysis.analyze(summary);
    return { match, summary, analyzedMatch };
  }
}
