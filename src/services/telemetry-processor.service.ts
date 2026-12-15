import {
  DAMAGE_CAUSER_NAME,
  DamageInfoUtils,
  type LogItemPickupFromCarepackage,
  type LogItemUse,
  type LogPlayerKillV2,
  type LogPlayerMakeGroggy,
  type LogPlayerRevive,
  type LogPlayerTakeDamage,
  type LogPlayerUseFlareGun,
  type LogWeaponFireCount,
  type TelemetryEvent,
} from '@j03fr0st/pubg-ts';

import type {
  AssistInfo,
  KillChain,
  MatchAnalysis,
  PlayerAnalysis,
  SpecialEvent,
  TrackedPlayerIdentity,
  WeaponStats,
} from '../types/analytics-results.types';
import { debug } from '../utils/logger';

/** Secret room / basement keys and key cards, e.g. Item_BTSecretRoom_Key_C, Item_Secuity_KeyCard_C. */
const KEY_ITEM_PATTERN = /_Key(Card)?_C$/;
const PICKUP_WINDOW_MS = 10_000;
const PICKUP_RADIUS_CM = 300;

export class TelemetryProcessorService {
  private isPlayerMatch(
    character: { accountId?: string; name?: string } | undefined | null,
    identity: TrackedPlayerIdentity
  ): boolean {
    if (!character) return false;

    if (identity.accountId && character.accountId) {
      return character.accountId === identity.accountId;
    }

    return this.isPlayerNameMatch(character.name, identity.name);
  }
  /**
   * Performs robust player name matching to handle potential inconsistencies in telemetry data.
   *
   * Handles cases like:
   * - Exact matches
   * - Case differences
   * - Leading/trailing whitespace
   * - Special character variations
   *
   * @param telemetryName - Name from telemetry event (may be null/undefined)
   * @param trackedName - Name we're tracking
   * @returns true if names match, false otherwise
   */
  private isPlayerNameMatch(
    telemetryName: string | undefined | null,
    trackedName: string
  ): boolean {
    if (!telemetryName || !trackedName) return false;

    // Exact match first
    if (telemetryName === trackedName) return true;

    // Case-insensitive match
    if (telemetryName.toLowerCase() === trackedName.toLowerCase()) return true;

    // Trim whitespace and try again
    const trimmedTelemetry = telemetryName.trim();
    const trimmedTracked = trackedName.trim();
    if (trimmedTelemetry.toLowerCase() === trimmedTracked.toLowerCase()) return true;

    return false;
  }
  /**
   * Processes raw telemetry data for a match and returns enhanced analytics for tracked players.
   *
   * This method analyzes various telemetry events (kills, damage, knockdowns, etc.) to provide
   * detailed combat statistics, weapon performance metrics, kill chains, and assist calculations.
   *
   * @param telemetryData - Array of raw telemetry events from PUBG API
   * @param matchId - Unique identifier for the match
   * @param matchStartTime - Timestamp when the match started
   * @param trackedPlayerNames - List of player names to analyze (only these players will be processed)
   * @returns Promise resolving to MatchAnalysis containing detailed player analytics
   *
   * @example
   * ```typescript
   * const analysis = await processor.processMatchTelemetry(
   *   telemetryEvents,
   *   'match-123',
   *   new Date('2024-01-01T10:00:00Z'),
   *   ['PlayerName1', 'PlayerName2']
   * );
   *
   * const playerStats = analysis.playerAnalyses.get('PlayerName1');
   * console.log(`Player dealt ${playerStats.totalDamageDealt} damage`);
   * ```
   */
  public async processMatchTelemetry(
    telemetryData: TelemetryEvent[], // Use existing union type
    matchId: string,
    matchStartTime: Date,
    trackedPlayers: Array<TrackedPlayerIdentity | string>
  ): Promise<MatchAnalysis> {
    const startTime = Date.now();

    // Filter events by type using existing interfaces
    const killEvents = telemetryData.filter((e) => e._T === 'LogPlayerKillV2') as LogPlayerKillV2[];
    const knockdownEvents = telemetryData.filter(
      (e) => e._T === 'LogPlayerMakeGroggy'
    ) as LogPlayerMakeGroggy[];
    const damageEvents = telemetryData.filter(
      (e) => e._T === 'LogPlayerTakeDamage'
    ) as LogPlayerTakeDamage[];
    // Removed attackEvents collection as it was unused
    const reviveEvents = telemetryData.filter(
      (e) => e._T === 'LogPlayerRevive'
    ) as LogPlayerRevive[];
    const fireCountEvents = telemetryData.filter(
      (e) => e._T === 'LogWeaponFireCount'
    ) as LogWeaponFireCount[];
    const specialEvents = telemetryData
      .filter(
        (e): e is SpecialEvent =>
          (e._T === 'LogItemUse' && KEY_ITEM_PATTERN.test((e as LogItemUse).item?.itemId ?? '')) ||
          e._T === 'LogItemPickupFromCarepackage' ||
          e._T === 'LogPlayerUseFlareGun'
      )
      .filter((event) => event._D && Number.isFinite(Date.parse(event._D)))
      .sort((a, b) => Date.parse(a._D!) - Date.parse(b._D!));

    const playerAnalyses = new Map<string, PlayerAnalysis>();

    // Process each tracked player
    for (const trackedPlayer of trackedPlayers) {
      const identity =
        typeof trackedPlayer === 'string' ? { name: trackedPlayer, accountId: '' } : trackedPlayer;
      const analysis = this.analyzePlayer(
        identity,
        killEvents,
        knockdownEvents,
        damageEvents,
        reviveEvents,
        fireCountEvents,
        specialEvents,
        matchStartTime
      );

      const analysisKey = identity.accountId || identity.name;
      playerAnalyses.set(analysisKey, analysis);
    }

    return {
      matchId,
      playerAnalyses,
      processingTimeMs: Date.now() - startTime,
      totalEventsProcessed: telemetryData.length,
    };
  }

  /** Keeps the player's special events, with one care package entry per crate looted. */
  private filterSpecialEvents(
    events: SpecialEvent[],
    identity: TrackedPlayerIdentity
  ): SpecialEvent[] {
    const lootedCrates: Array<{
      id: number | undefined;
      time: number;
      location: { x: number; y: number } | undefined;
    }> = [];
    return events.filter((event) => {
      if (event._T === 'LogPlayerUseFlareGun') {
        return this.isPlayerMatch((event as LogPlayerUseFlareGun).attacker, identity);
      }
      if (!this.isPlayerMatch(event.character, identity)) return false;
      if (event._T !== 'LogItemPickupFromCarepackage') return true;
      const id = (event as LogItemPickupFromCarepackage).carePackageUniqueId;
      const location = event.character?.location;
      const time = Date.parse(event._D!);
      if (id != null && lootedCrates.some((crate) => crate.id === id)) return false;

      // Only infer a match when at least one pickup lacks a crate ID.
      const nearby = lootedCrates.find(
        (crate) =>
          (id == null || crate.id == null) &&
          time - crate.time <= PICKUP_WINDOW_MS &&
          location &&
          crate.location &&
          Math.hypot(location.x - crate.location.x, location.y - crate.location.y) <=
            PICKUP_RADIUS_CM
      );
      if (nearby) {
        nearby.id ??= id;
        return false;
      }
      lootedCrates.push({ id, time, location });
      return true;
    });
  }

  /**
   * Analyzes telemetry events for a single player and calculates comprehensive combat statistics.
   *
   * This method processes all telemetry events related to the specified player, including:
   * - Kill and knockdown events
   * - Damage dealt and taken
   * - Weapon usage statistics
   * - Kill chain analysis
   * - Assist calculations
   *
   * @param playerName - Name of the player to analyze
   * @param allKills - All kill events from the match
   * @param allKnockdowns - All knockdown events from the match
   * @param allDamage - All damage events from the match
   * @param allAttacks - All attack events from the match
   * @param allRevives - All revive events from the match
   * @param allFireCounts - All weapon fire count events from the match
   * @param matchStartTime - Timestamp when the match started (used for timing calculations)
   * @returns PlayerAnalysis object with detailed statistics and raw event data
   */
  private analyzePlayer(
    identity: TrackedPlayerIdentity,
    allKills: LogPlayerKillV2[],
    allKnockdowns: LogPlayerMakeGroggy[],
    allDamage: LogPlayerTakeDamage[],
    allRevives: LogPlayerRevive[],
    allFireCounts: LogWeaponFireCount[],
    allSpecialEvents: SpecialEvent[],
    matchStartTime: Date
  ): PlayerAnalysis {
    const { name: playerName, accountId } = identity;
    // Debug: Log all unique killer names in telemetry
    const allKillerNames = [...new Set(allKills.map((k) => k.killer?.name).filter(Boolean))];
    debug('Tracked player telemetry analysis', {
      playerName,
      accountId,
      allKillerNames,
    });

    // Filter events for this player (using account ID when available, with name fallback)
    const playerKills = allKills.filter((k) => this.isPlayerMatch(k.killer, identity));
    const playerKnockdowns = allKnockdowns.filter((k) => this.isPlayerMatch(k.attacker, identity));
    const playerDamageDealt = allDamage.filter((d) => this.isPlayerMatch(d.attacker, identity));
    const playerDamageTaken = allDamage.filter((d) => this.isPlayerMatch(d.victim, identity));
    const playerRevives = allRevives.filter((r) => this.isPlayerMatch(r.reviver, identity));
    const playerFireCounts = allFireCounts.filter((f) => this.isPlayerMatch(f.character, identity));
    const playerSpecialEvents = this.filterSpecialEvents(allSpecialEvents, identity);

    // Debug: Log filtered results
    debug('Filtered telemetry events for player', {
      playerName,
      accountId,
      kills: playerKills.length,
      knockdowns: playerKnockdowns.length,
      damageEvents: playerDamageDealt.length,
      firstFewKills: playerKills.slice(0, 3).map((k) => ({
        victim: k.victim?.name,
        killer: k.killer?.name,
        timestamp: k._D,
        weapon: this.getKillDamageCauserName(k),
      })),
    });

    // Events where player is the victim
    const playerDeaths = allKills.filter((k) => this.isPlayerMatch(k.victim, identity));
    const playerKnockedDown = allKnockdowns.filter((k) => this.isPlayerMatch(k.victim, identity));

    // Calculate weapon statistics
    const weaponStats = this.calculateWeaponStats(
      playerKills,
      playerKnockdowns,
      playerDamageDealt,
      playerFireCounts
    );

    // Analyze kill chains
    const killChains = this.analyzeKillChains(playerKills);

    // Calculate assists
    const calculatedAssists = this.calculateAssists(identity, allKills, allDamage, allKnockdowns);

    // Calculate summary stats
    const totalDamageDealt = playerDamageDealt.reduce((sum, d) => sum + d.damage, 0);
    const totalDamageTaken = playerDamageTaken.reduce((sum, d) => sum + d.damage, 0);
    const kdRatio =
      playerDeaths.length > 0 ? playerKills.length / playerDeaths.length : playerKills.length;

    // Calculate average kill distance, filtering out invalid distances
    const validKillDistances = playerKills
      .map((k) => k.distance)
      .filter((distance) => distance != null && !Number.isNaN(distance) && distance > 0);

    const avgKillDistance =
      validKillDistances.length > 0
        ? validKillDistances.reduce((sum, distance) => sum + distance, 0) /
          validKillDistances.length /
          100
        : 0;

    const headshotKills = playerKills.filter((k) => k.damageReason === 'HeadShot').length;
    const headshotPercentage =
      playerKills.length > 0 ? (headshotKills / playerKills.length) * 100 : 0;

    return {
      playerName,
      accountId,
      matchStartTime, // Include the actual match start time
      // Store raw events (using existing types!)
      killEvents: playerKills,
      knockdownEvents: playerKnockdowns,
      damageEvents: playerDamageDealt,
      reviveEvents: playerRevives,
      // Events where player is the victim
      deathEvents: playerDeaths,
      knockedDownEvents: playerKnockedDown,
      specialEvents: playerSpecialEvents,
      // Calculated analytics
      weaponStats,
      killChains,
      calculatedAssists,
      totalDamageDealt,
      totalDamageTaken,
      kdRatio,
      avgKillDistance,
      headshotPercentage,
      killsPerMinute: 0, // Calculate based on match duration
    };
  }

  /**
   * Calculates comprehensive weapon performance statistics from multiple telemetry event types.
   *
   * Combines data from kills, knockdowns, damage events, attacks, and fire counts to provide
   * detailed weapon analytics including accuracy, lethality, efficiency, and damage metrics.
   *
   * @param kills - Kill events performed by the player
   * @param knockdowns - Knockdown events performed by the player
   * @param damage - Damage events caused by the player
   * @param attacks - Attack events performed by the player
   * @param fireCounts - Weapon fire count events for the player
   * @returns Array of WeaponStats sorted by kill count (most kills first)
   */
  private calculateWeaponStats(
    kills: LogPlayerKillV2[],
    knockdowns: LogPlayerMakeGroggy[],
    damage: LogPlayerTakeDamage[],
    fireCounts: LogWeaponFireCount[]
  ): WeaponStats[] {
    const weaponMap = new Map<string, Partial<WeaponStats>>();

    // Process kills
    for (const kill of kills) {
      const weaponName = this.getReadableWeaponName(this.getKillDamageCauserName(kill));
      const stats = weaponMap.get(weaponName) || {
        weaponName,
        kills: 0,
        knockdowns: 0,
        damageDealt: 0,
        shotsFired: 0,
        hits: 0,
        longestKill: 0,
      };

      stats.kills = (stats.kills || 0) + 1;
      stats.longestKill = Math.max(stats.longestKill || 0, kill.distance / 100);

      weaponMap.set(weaponName, stats);
    }

    // Process knockdowns
    for (const knockdown of knockdowns) {
      const weaponName = this.getReadableWeaponName(knockdown.damageCauserName);
      const stats = weaponMap.get(weaponName) || {
        weaponName,
        kills: 0,
        knockdowns: 0,
        damageDealt: 0,
        shotsFired: 0,
        hits: 0,
        longestKill: 0,
      };

      stats.knockdowns = (stats.knockdowns || 0) + 1;

      weaponMap.set(weaponName, stats);
    }

    // Process damage events
    for (const dmg of damage) {
      const weaponName = this.getReadableWeaponName(dmg.damageCauserName);
      const stats = weaponMap.get(weaponName) || {
        weaponName,
        kills: 0,
        knockdowns: 0,
        damageDealt: 0,
        shotsFired: 0,
        hits: 0,
        longestKill: 0,
      };

      stats.damageDealt = (stats.damageDealt || 0) + dmg.damage;
      stats.hits = (stats.hits || 0) + 1;

      weaponMap.set(weaponName, stats);
    }

    // Process fire count events
    for (const fireCount of fireCounts) {
      if (fireCount.weaponId && fireCount.fireCount) {
        const weaponName = this.getReadableWeaponName(fireCount.weaponId);
        const stats = weaponMap.get(weaponName) || {
          weaponName,
          kills: 0,
          knockdowns: 0,
          damageDealt: 0,
          shotsFired: 0,
          hits: 0,
          longestKill: 0,
        };

        stats.shotsFired = (stats.shotsFired || 0) + fireCount.fireCount;

        weaponMap.set(weaponName, stats);
      }
    }

    // Calculate final metrics and convert to WeaponStats[]
    const weaponStats: WeaponStats[] = [];
    for (const [weaponName, stats] of weaponMap) {
      // Skip "Unknown Weapon" entries to avoid showing placeholder stats
      if (weaponName === 'Unknown Weapon') {
        continue;
      }

      const shots = stats.shotsFired || 0;
      const hits = stats.hits || 0;
      const kills = stats.kills || 0;

      weaponStats.push({
        weaponName,
        kills,
        knockdowns: stats.knockdowns || 0,
        damageDealt: stats.damageDealt || 0,
        shotsFired: shots,
        hits,
        longestKill: stats.longestKill || 0,
        averageDistance: 0, // Calculate from damage events
        accuracy: shots > 0 ? (hits / shots) * 100 : 0,
        lethality: hits > 0 ? (kills / hits) * 100 : 0,
        efficiency: shots > 0 ? (kills / shots) * 100 : 0,
      });
    }

    return weaponStats.sort((a, b) => b.kills - a.kills);
  }

  /**
   * Identifies and analyzes kill chains (multiple kills within a short time window).
   *
   * A kill chain is defined as 2 or more kills within 30 seconds of each other.
   * This method tracks consecutive kills and calculates timing statistics for each chain.
   *
   * @param kills - Array of kill events performed by the player, sorted chronologically
   * @returns Array of KillChain objects representing multi-kill sequences
   */
  private analyzeKillChains(kills: LogPlayerKillV2[]): KillChain[] {
    if (kills.length < 2) return [];

    const CHAIN_TIME_WINDOW = 30 * 1000; // 30 seconds
    const chains: KillChain[] = [];
    const sortedKills = [...kills].sort(
      (a, b) => new Date(a._D!).getTime() - new Date(b._D!).getTime()
    );

    let currentChain: LogPlayerKillV2[] = [];
    let chainStartTime: Date | null = null;

    for (let i = 0; i < sortedKills.length; i++) {
      const kill = sortedKills[i];
      const killTime = new Date(kill._D!);

      if (currentChain.length === 0) {
        currentChain = [kill];
        chainStartTime = killTime;
      } else {
        const timeSinceLastKill =
          killTime.getTime() - new Date(currentChain[currentChain.length - 1]._D!).getTime();

        if (timeSinceLastKill <= CHAIN_TIME_WINDOW) {
          currentChain.push(kill);
        } else {
          // End current chain if it has 2+ kills
          if (currentChain.length >= 2) {
            chains.push(this.createKillChain(currentChain, chainStartTime!));
          }
          currentChain = [kill];
          chainStartTime = killTime;
        }
      }
    }

    // Add final chain
    if (currentChain.length >= 2) {
      chains.push(this.createKillChain(currentChain, chainStartTime!));
    }

    return chains;
  }

  private createKillChain(kills: LogPlayerKillV2[], startTime: Date): KillChain {
    const endTime = new Date(kills[kills.length - 1]._D!);
    const duration = endTime.getTime() - startTime.getTime();
    const averageTimeBetweenKills = duration / (kills.length - 1);
    const weaponsUsed = [
      ...new Set(kills.map((k) => this.getReadableWeaponName(this.getKillDamageCauserName(k)))),
    ];

    return {
      startTime,
      kills, // Store the actual LogPlayerKillV2 events!
      duration: duration / 1000, // Convert to seconds
      weaponsUsed,
      averageTimeBetweenKills: averageTimeBetweenKills / 1000, // Convert to seconds
    };
  }

  /**
   * Calculates assist contributions for kills performed by other players.
   *
   * An assist is awarded when a player:
   * - Deals at least 20 damage to a victim within 10 seconds of their death, OR
   * - Knocks down a victim within 10 seconds of their death
   *
   * Both damage and knockdown assists can be combined for a single kill.
   *
   * @param playerName - Name of the player to calculate assists for
   * @param allKills - All kill events from the match
   * @param allDamage - All damage events from the match
   * @param allKnockdowns - All knockdown events from the match
   * @returns Array of AssistInfo objects representing valid assist contributions
   */
  private calculateAssists(
    identity: TrackedPlayerIdentity,
    allKills: LogPlayerKillV2[],
    allDamage: LogPlayerTakeDamage[],
    allKnockdowns: LogPlayerMakeGroggy[]
  ): AssistInfo[] {
    const assists: AssistInfo[] = [];
    const ASSIST_TIME_WINDOW = 10 * 1000; // 10 seconds
    const MIN_DAMAGE_THRESHOLD = 20;

    for (const kill of allKills) {
      if (this.isPlayerMatch(kill.killer, identity)) continue; // Skip player's own kills

      const killTime = new Date(kill._D!).getTime();
      const victimName = kill.victim?.name;
      const victimAccountId = kill.victim?.accountId;
      if (!victimName && !victimAccountId) continue;

      const victimIdentity: TrackedPlayerIdentity = {
        name: victimName ?? '',
        accountId: victimAccountId ?? '',
      };

      // Find damage dealt by this player to the victim before the kill
      const playerDamageToVictim = allDamage.filter(
        (d) =>
          this.isPlayerMatch(d.attacker, identity) &&
          this.isPlayerMatch(d.victim, victimIdentity) &&
          new Date(d._D!).getTime() < killTime &&
          killTime - new Date(d._D!).getTime() <= ASSIST_TIME_WINDOW
      );

      // Find knockdowns by this player on the victim
      const playerKnockdownsOfVictim = allKnockdowns.filter(
        (k) =>
          this.isPlayerMatch(k.attacker, identity) &&
          this.isPlayerMatch(k.victim, victimIdentity) &&
          new Date(k._D!).getTime() < killTime &&
          killTime - new Date(k._D!).getTime() <= ASSIST_TIME_WINDOW
      );

      const totalDamage = playerDamageToVictim.reduce((sum, d) => sum + d.damage, 0);
      const hasKnockdown = playerKnockdownsOfVictim.length > 0;

      if (totalDamage >= MIN_DAMAGE_THRESHOLD || hasKnockdown) {
        // Calculate total damage to victim from all players for percentage
        const allDamageToVictim = allDamage
          .filter(
            (d) =>
              this.isPlayerMatch(d.victim, victimIdentity) && new Date(d._D!).getTime() < killTime
          )
          .reduce((sum, d) => sum + d.damage, 0);

        const assistType =
          totalDamage >= MIN_DAMAGE_THRESHOLD && hasKnockdown
            ? 'both'
            : hasKnockdown
              ? 'knockdown'
              : 'damage';

        const weapon =
          playerDamageToVictim.length > 0
            ? this.getReadableWeaponName(playerDamageToVictim[0].damageCauserName)
            : playerKnockdownsOfVictim.length > 0
              ? this.getReadableWeaponName(playerKnockdownsOfVictim[0].damageCauserName)
              : 'Unknown';

        assists.push({
          assistingPlayer: identity.name,
          killedPlayer: victimName ?? victimAccountId ?? 'Unknown',
          damageDealt: totalDamage,
          damagePercentage: allDamageToVictim > 0 ? (totalDamage / allDamageToVictim) * 100 : 0,
          assistType,
          weapon,
        });
      }
    }

    return assists;
  }

  /**
   * Converts internal weapon codes to human-readable weapon names.
   *
   * Uses the DAMAGE_CAUSER_NAME dictionary from @j03fr0st/pubg-ts for accurate mappings,
   * with fallback formatting for unknown weapon codes.
   *
   * @param weaponCode - Internal weapon identifier (e.g., 'WeapAK47_C')
   * @returns Human-readable weapon name (e.g., 'AKM')
   *
   * @example
   * ```typescript
   * getReadableWeaponName('WeapAK47_C') // Returns 'AKM'
   * getReadableWeaponName('WeapM416_C') // Returns 'M416'
   * getReadableWeaponName('UnknownWeap_C') // Returns 'Unknown Weap'
   * ```
   */
  private getReadableWeaponName(weaponCode: string): string {
    // Handle null/undefined weapon codes
    if (!weaponCode) {
      return 'Unknown Weapon';
    }

    // Use existing pubg-ts dictionary
    const pubgDictionaryName = DAMAGE_CAUSER_NAME?.[weaponCode];
    if (pubgDictionaryName) {
      return pubgDictionaryName;
    }

    // Fallback formatting
    return weaponCode
      .replace(/^Weap/, '')
      .replace(/_C$/, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .trim();
  }

  private getKillDamageCauserName(kill: LogPlayerKillV2): string {
    const finishDamage = DamageInfoUtils.getFirst(kill.finishDamageInfo)?.damageCauserName;
    if (finishDamage && finishDamage !== 'None') {
      return finishDamage;
    }

    const killerDamage = DamageInfoUtils.getFirst(kill.killerDamageInfo)?.damageCauserName;
    if (killerDamage && killerDamage !== 'None') {
      return killerDamage;
    }

    return (kill as LogPlayerKillV2 & { damageCauserName?: string }).damageCauserName ?? '';
  }
}
