import type { GameMode, PubgClient, Shard } from '@j03fr0st/pubg-ts';
import type {
  SeasonCacheRepository,
  UpsertSeasonCacheData,
} from '../data/repositories/season-cache.repository';
import { debug, warn } from '../utils/logger';

export interface SeasonStatsResult {
  kd: number;
  adr: number;
}

export interface PlayerStatsServiceOptions {
  seasonIdTtlMs?: number;
  now?: () => number;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_SEASON_ID_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const SEASON_STATS_BATCH_SIZE = 10;

interface PubgModeStats {
  kills?: number;
  losses?: number;
  roundsPlayed?: number;
  damageDealt?: number;
  wins?: number;
}

interface ModeStatsLookupResult {
  accountId: string;
  modeStats?: PubgModeStats;
  availableGameModes: string[];
}

export class PlayerStatsService {
  private currentSeasonId: string | null = null;
  private currentSeasonIdFetchedAt: number | null = null;
  private readonly seasonIdTtlMs: number;
  private readonly now: () => number;

  public constructor(
    private readonly pubgClient: PubgClient,
    private readonly platform: Shard,
    private readonly repository: SeasonCacheRepository,
    options?: PlayerStatsServiceOptions
  ) {
    this.seasonIdTtlMs = options?.seasonIdTtlMs ?? DEFAULT_SEASON_ID_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  private async ensureSeasonId(): Promise<string> {
    const currentTime = this.now();
    if (
      this.currentSeasonId &&
      this.currentSeasonIdFetchedAt !== null &&
      currentTime - this.currentSeasonIdFetchedAt < this.seasonIdTtlMs
    ) {
      return this.currentSeasonId;
    }

    try {
      const response = await this.pubgClient.seasons.getCurrentSeason();
      const fetchedSeasonId = response.data?.[0]?.id;
      if (!fetchedSeasonId) {
        throw new Error('No current season returned from PUBG API');
      }
      this.currentSeasonId = fetchedSeasonId;
      this.currentSeasonIdFetchedAt = currentTime;
      debug(`Current season ID: ${this.currentSeasonId}`);
      return this.currentSeasonId;
    } catch (err) {
      if (this.currentSeasonId) {
        warn(
          `Failed to refresh current season ID; falling back to cached season ${this.currentSeasonId}: ${err}`
        );
        return this.currentSeasonId;
      }
      throw err;
    }
  }

  public async getSeasonStats(
    accountIds: string[],
    gameMode: string
  ): Promise<Map<string, SeasonStatsResult>> {
    const results = new Map<string, SeasonStatsResult>();
    if (accountIds.length === 0) return results;

    const seasonId = await this.ensureSeasonId();
    const now = this.now();

    debug('Season stats lookup started', {
      platform: this.platform,
      gameMode,
      seasonId,
      accountCount: accountIds.length,
      accountIds,
    });

    // Check cache
    const cached = await this.repository.findByAccountIds(
      accountIds,
      this.platform,
      seasonId,
      gameMode
    );

    const freshIds = new Set<string>();
    for (const entry of cached) {
      const age = now - new Date(entry.cachedAt).getTime();
      if (age < CACHE_TTL_MS) {
        results.set(entry.accountId, { kd: entry.kd, adr: entry.adr });
        freshIds.add(entry.accountId);
      }
    }

    // Fetch missing/stale from API
    const toFetch = accountIds.filter((id) => !freshIds.has(id));
    debug('Season stats cache check complete', {
      requestedCount: accountIds.length,
      cachedCount: cached.length,
      freshCount: freshIds.size,
      apiFetchCount: toFetch.length,
    });

    if (toFetch.length === 0) {
      debug('Season stats lookup complete from cache', {
        resultCount: results.size,
      });
      return results;
    }

    debug(`Fetching season stats for ${toFetch.length} players from API`);
    const upserts: UpsertSeasonCacheData[] = [];

    const batches = this.chunk(toFetch, SEASON_STATS_BATCH_SIZE);
    await Promise.all(
      batches.map((batch) =>
        this.fetchAndStoreBatchStats(batch, seasonId, gameMode, results, upserts)
      )
    );

    debug('Season stats lookup complete', {
      requestedCount: accountIds.length,
      resultCount: results.size,
      apiFetchCount: toFetch.length,
      apiBatchCount: batches.length,
      apiResultCount: upserts.length,
      missingAccountIds: accountIds.filter((id) => !results.has(id)),
    });

    // Cache results
    if (upserts.length > 0) {
      this.repository
        .upsertStats(upserts)
        .catch((err) => warn(`Failed to cache season stats: ${err}`));
    }

    return results;
  }

  private async fetchAndStoreBatchStats(
    accountIds: string[],
    seasonId: string,
    gameMode: string,
    results: Map<string, SeasonStatsResult>,
    upserts: UpsertSeasonCacheData[]
  ): Promise<void> {
    try {
      const statsResults = await this.fetchBatchModeStats(accountIds, seasonId, gameMode);
      for (const { accountId, modeStats, availableGameModes } of statsResults) {
        try {
          if (!modeStats) {
            debug('Season stats missing game mode stats for account', {
              accountId,
              gameMode,
              availableGameModes,
            });
            continue;
          }

          const roundsPlayed = modeStats.roundsPlayed ?? 0;
          if (roundsPlayed === 0) {
            // No games played in this exact mode this season - kd/adr would
            // read as 0, which looks like a weak opponent rather than "no data".
            debug('Season stats has no rounds played for account/gameMode', {
              accountId,
              gameMode,
            });
            continue;
          }

          const kills = modeStats.kills ?? 0;
          const damageDealt = modeStats.damageDealt ?? 0;
          const deaths = modeStats.losses ?? 0;
          const kd = deaths > 0 ? kills / deaths : kills;
          const adr = damageDealt / roundsPlayed;

          const rounded = {
            kd: Math.round(kd * 100) / 100,
            adr: Math.round(adr),
          };

          results.set(accountId, rounded);
          upserts.push({
            platform: this.platform,
            accountId,
            seasonId,
            gameMode,
            kd: rounded.kd,
            adr: rounded.adr,
            wins: modeStats.wins ?? 0,
            games: roundsPlayed,
          });
        } catch (err) {
          warn(`Failed to process season stats for ${accountId}: ${err}`);
        }
      }
    } catch (err) {
      warn(`Failed to fetch season stats batch for ${accountIds.join(', ')}: ${err}`);
    }
  }

  private async fetchBatchModeStats(
    accountIds: string[],
    seasonId: string,
    gameMode: string
  ): Promise<ModeStatsLookupResult[]> {
    const response = await this.pubgClient.players.getPlayerSeasonStatsBatch({
      playerIds: accountIds,
      seasonId,
      gameMode: gameMode as GameMode,
    });

    const playerSeasons = Array.isArray(response.data) ? response.data : [response.data];

    return playerSeasons.map((playerSeason) => {
      const gameModeStats = playerSeason?.attributes?.gameModeStats as
        | Record<string, PubgModeStats>
        | undefined;
      return {
        accountId: playerSeason?.relationships?.player?.data?.id ?? playerSeason?.id ?? '',
        modeStats: gameModeStats?.[gameMode],
        availableGameModes: gameModeStats ? Object.keys(gameModeStats) : [],
      };
    });
  }

  private chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size));
    }
    return chunks;
  }
}
