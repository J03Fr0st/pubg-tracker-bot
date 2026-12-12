import type { TelemetryEvent } from '@j03fr0st/pubg-ts';
import type { MatchAnalysis } from './analytics-results.types';

export const CURRENT_TELEMETRY_ANALYSIS_VERSION = 2;

export interface TelemetryCacheHit {
  kind: 'hit';
  matchAnalysis: MatchAnalysis;
  rawEvents: TelemetryEvent[];
  analysisVersion: number;
}

export interface TelemetryCacheRawOnly {
  kind: 'raw_only';
  rawEvents: TelemetryEvent[];
  reason: string;
}

export type TelemetryCacheReadResult =
  | TelemetryCacheHit
  | TelemetryCacheRawOnly
  | { kind: 'miss' }
  | { kind: 'corrupt'; reason: string };
