import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import type { TelemetryEvent } from '@j03fr0st/pubg-ts';
import type { Prisma, PrismaClient } from '../../../generated/prisma/client';
import type { KillChain, MatchAnalysis, PlayerAnalysis } from '../../types/analytics-results.types';
import {
  CURRENT_TELEMETRY_ANALYSIS_VERSION,
  type TelemetryCacheReadResult,
} from '../../types/telemetry-cache.types';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const EVENTS_PER_CHUNK = 512;
const RAW_ENCODING = 'gzip-json-v1';

// Serialize one batch at a time so Prisma never receives the full event tree.
async function packEvents(events: TelemetryEvent[]) {
  const chunks: string[] = [];
  for (let i = 0; i < events.length; i += EVENTS_PER_CHUNK) {
    const json = JSON.stringify(events.slice(i, i + EVENTS_PER_CHUNK));
    chunks.push((await compress(json)).toString('base64'));
  }
  return { encoding: RAW_ENCODING, chunks };
}

async function unpackEvents(chunks: unknown): Promise<unknown[]> {
  if (!Array.isArray(chunks)) throw new Error('Missing chunks');
  const events: unknown[] = [];
  for (const chunk of chunks) {
    if (typeof chunk !== 'string') throw new Error('Invalid chunk');
    const json = await decompress(Buffer.from(chunk, 'base64'));
    const batch: unknown = JSON.parse(json.toString('utf8'));
    if (!Array.isArray(batch)) throw new Error('Invalid event batch');
    for (const event of batch) events.push(event);
  }
  return events;
}

interface StoredTelemetryAnalysis {
  version: number;
  matchId: string;
  processingTimeMs: number;
  totalEventsProcessed: number;
  players: Record<string, StoredPlayerAnalysis>;
}

interface StoredPlayerAnalysis extends Omit<PlayerAnalysis, 'matchStartTime' | 'killChains'> {
  matchStartTime: string;
  killChains: Array<Omit<KillChain, 'startTime'> & { startTime: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDate(value: unknown, field: string): Date | string {
  if (typeof value !== 'string') return `${field} must be a string`;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? `invalid ${field}` : date;
}

function hydratePlayer(value: unknown): PlayerAnalysis | string {
  if (!isRecord(value)) return 'player analysis must be an object';
  if (typeof value.playerName !== 'string') return 'playerName must be a string';
  const matchStartTime = parseDate(value.matchStartTime, 'matchStartTime');
  if (typeof matchStartTime === 'string') return matchStartTime;

  const arrayFields = [
    'killEvents',
    'knockdownEvents',
    'damageEvents',
    'reviveEvents',
    'deathEvents',
    'knockedDownEvents',
    'weaponStats',
    'calculatedAssists',
  ] as const;
  for (const field of arrayFields) {
    if (!Array.isArray(value[field])) return `${field} must be an array`;
  }
  const rawKillChains = value.killChains;
  if (!Array.isArray(rawKillChains)) return 'killChains must be an array';

  const finiteNumberFields = [
    'totalDamageDealt',
    'totalDamageTaken',
    'kdRatio',
    'avgKillDistance',
    'headshotPercentage',
    'killsPerMinute',
  ] as const;
  for (const field of finiteNumberFields) {
    if (typeof value[field] !== 'number' || !Number.isFinite(value[field])) {
      return `${field} must be a finite number`;
    }
  }

  const killChains: KillChain[] = [];
  for (const rawChain of rawKillChains) {
    if (!isRecord(rawChain)) return 'kill chain must be an object';
    if (!Array.isArray(rawChain.kills)) return 'kill chain kills must be an array';
    if (!Array.isArray(rawChain.weaponsUsed)) {
      return 'kill chain weaponsUsed must be an array';
    }
    if (!rawChain.weaponsUsed.every((weapon) => typeof weapon === 'string')) {
      return 'kill chain weaponsUsed must contain strings';
    }
    if (typeof rawChain.duration !== 'number' || !Number.isFinite(rawChain.duration)) {
      return 'kill chain duration must be a finite number';
    }
    if (
      typeof rawChain.averageTimeBetweenKills !== 'number' ||
      !Number.isFinite(rawChain.averageTimeBetweenKills)
    ) {
      return 'kill chain averageTimeBetweenKills must be a finite number';
    }
    const startTime = parseDate(rawChain.startTime, 'kill chain startTime');
    if (typeof startTime === 'string') return startTime;
    killChains.push({ ...rawChain, startTime } as unknown as KillChain);
  }

  if (value.specialEvents !== undefined && !Array.isArray(value.specialEvents)) {
    return 'specialEvents must be an array';
  }
  const specialEvents = value.specialEvents ?? [];

  return { ...value, matchStartTime, killChains, specialEvents } as unknown as PlayerAnalysis;
}

export class TelemetryRepository {
  public constructor(private readonly prisma: PrismaClient) {}

  public async saveTelemetry(
    rawEvents: TelemetryEvent[],
    matchAnalysis: MatchAnalysis
  ): Promise<void> {
    const players = Object.fromEntries(
      [...matchAnalysis.playerAnalyses].map(([name, analysis]) => [
        name,
        {
          ...analysis,
          matchStartTime: analysis.matchStartTime.toISOString(),
          killChains: analysis.killChains.map((chain) => ({
            ...chain,
            startTime: chain.startTime.toISOString(),
          })),
        },
      ])
    );
    const stored: StoredTelemetryAnalysis = {
      version: CURRENT_TELEMETRY_ANALYSIS_VERSION,
      matchId: matchAnalysis.matchId,
      processingTimeMs: matchAnalysis.processingTimeMs,
      totalEventsProcessed: matchAnalysis.totalEventsProcessed,
      players,
    };

    const data = {
      rawEvents: await packEvents(rawEvents),
      playerAnalyses: stored as unknown as Prisma.InputJsonValue,
    };
    await this.prisma.matchTelemetry.upsert({
      where: { matchId: matchAnalysis.matchId },
      update: data,
      create: { matchId: matchAnalysis.matchId, ...data },
      select: { matchId: true },
    });
  }

  public async getTelemetry(matchId: string): Promise<TelemetryCacheReadResult> {
    const row = await this.prisma.matchTelemetry.findUnique({
      where: { matchId },
      select: { rawEvents: true, playerAnalyses: true },
    });
    if (!row) return { kind: 'miss' };
    // Older rows store a plain JSON array.
    let decoded: unknown = row.rawEvents;
    if (isRecord(decoded) && decoded.encoding === RAW_ENCODING) {
      try {
        decoded = await unpackEvents(decoded.chunks);
      } catch {
        return { kind: 'corrupt', reason: 'Invalid compressed telemetry' };
      }
    }
    if (!Array.isArray(decoded)) {
      return { kind: 'corrupt', reason: 'rawEvents must be an array' };
    }
    if (!decoded.every((event) => isRecord(event) && typeof event._T === 'string')) {
      return { kind: 'corrupt', reason: 'rawEvents entries must contain a string _T' };
    }

    const rawEvents = decoded as TelemetryEvent[];
    if (!isRecord(row.playerAnalyses)) {
      return { kind: 'raw_only', rawEvents, reason: 'playerAnalyses must be an object' };
    }

    const stored = row.playerAnalyses;
    const version = typeof stored.version === 'number' ? stored.version : undefined;
    const versioned =
      Number.isInteger(version) &&
      version !== undefined &&
      version >= 1 &&
      version <= CURRENT_TELEMETRY_ANALYSIS_VERSION;
    if (version !== undefined && !versioned) {
      return {
        kind: 'raw_only',
        rawEvents,
        reason: `unsupported telemetry cache version ${String(version)}`,
      };
    }
    const players = versioned ? stored.players : stored;
    if (!isRecord(players)) {
      return { kind: 'raw_only', rawEvents, reason: 'players must be an object' };
    }

    let hydratedMatchId = matchId;
    let processingTimeMs = 0;
    let totalEventsProcessed = rawEvents.length;
    if (versioned) {
      if (typeof stored.matchId !== 'string') {
        return { kind: 'raw_only', rawEvents, reason: 'matchId must be a string' };
      }
      if (
        typeof stored.processingTimeMs !== 'number' ||
        !Number.isFinite(stored.processingTimeMs)
      ) {
        return { kind: 'raw_only', rawEvents, reason: 'processingTimeMs must be a finite number' };
      }
      if (
        typeof stored.totalEventsProcessed !== 'number' ||
        !Number.isFinite(stored.totalEventsProcessed)
      ) {
        return {
          kind: 'raw_only',
          rawEvents,
          reason: 'totalEventsProcessed must be a finite number',
        };
      }
      hydratedMatchId = stored.matchId;
      processingTimeMs = stored.processingTimeMs;
      totalEventsProcessed = stored.totalEventsProcessed;
    }

    const playerAnalyses = new Map<string, PlayerAnalysis>();
    for (const [key, rawPlayer] of Object.entries(players)) {
      const player = hydratePlayer(rawPlayer);
      if (typeof player === 'string') return { kind: 'raw_only', rawEvents, reason: player };
      playerAnalyses.set(key, player);
    }

    return {
      kind: 'hit',
      rawEvents,
      analysisVersion: version ?? 1,
      matchAnalysis: {
        matchId: hydratedMatchId,
        processingTimeMs,
        totalEventsProcessed,
        playerAnalyses,
      },
    };
  }
}
