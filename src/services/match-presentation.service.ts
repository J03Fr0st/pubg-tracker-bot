import {
  DAMAGE_CAUSER_NAME,
  GAME_MODES,
  type LogItemPickupFromCarepackage,
  type LogPlayerKillV2,
  type LogPlayerMakeGroggy,
  type LogPlayerRevive,
  type LogPlayerUseFlareGun,
  MAP_NAMES,
} from '@j03fr0st/pubg-ts';
import { EmbedBuilder } from 'discord.js';
import type {
  AssistInfo,
  KillChain,
  MatchAnalysis,
  PlayerAnalysis,
  SpecialEvent,
} from '../types/analytics-results.types';
import type { CoachingNarration } from '../types/coaching.types';
import type {
  AnalyzedMatch,
  MatchParticipantStats,
  MatchSummary,
  MatchSummaryPlayer,
  MatchSummaryRoster,
} from '../types/match.types';
import { DamageInfoUtils } from '../utils/damage-info.util';
import { MatchColorUtil } from '../utils/match-colors.util';
import type {
  LobbyDifficultyResult,
  OpponentDifficultyResult,
} from '../utils/match-difficulty.util';

/** Map side length in 1km grid squares; maps not listed are 8km. */
const MAP_GRID_SIZE_KM: Record<string, number> = {
  Chimera_Main: 3,
  Heaven_Main: 1,
  Savage_Main: 4,
  Summerland_Main: 2,
};
const GRID_SQUARE_CM = 100_000;

export interface MatchAssetLookup {
  getMapName?(mapCode: string): string | undefined;
  getGameModeName?(gameModeCode: string): string | undefined;
  getDamageCauserName?(weaponCode: string): string | undefined;
}

export class MatchPresentationService {
  public constructor(private readonly assets?: MatchAssetLookup) {}

  public createEmbeds(analyzedMatch: AnalyzedMatch): EmbedBuilder[] {
    const {
      summary,
      matchAnalysis,
      opponentDifficulty,
      lobbyDifficulty,
      seasonStats,
      coachingNarration,
    } = analyzedMatch;
    const { matchId, players } = summary;
    const matchColor = MatchColorUtil.generateMatchColor(matchId);

    const mainEmbed = this.createMainEmbed(
      summary,
      matchColor,
      lobbyDifficulty,
      opponentDifficulty
    );
    const participantStats = this.buildParticipantStatsMap(summary.lobbyPlayers);
    const playerEmbeds = players.map((player) => {
      const analysis = this.findPlayerAnalysis(matchAnalysis, player);
      return analysis
        ? this.createEnhancedPlayerEmbed(
            player,
            analysis,
            matchColor,
            matchId,
            summary.mapName,
            participantStats,
            seasonStats
          )
        : this.createBasicPlayerEmbed(player, matchColor, matchId);
    });
    const coachingEmbeds = coachingNarration
      ? this.buildCoachingEmbeds(coachingNarration, matchColor)
      : [];

    return [mainEmbed, ...playerEmbeds, ...coachingEmbeds];
  }

  private createMainEmbed(
    summary: MatchSummary,
    matchColor: number,
    lobbyDifficulty?: LobbyDifficultyResult,
    opponentDifficulty?: OpponentDifficultyResult
  ): EmbedBuilder {
    const { mapName, gameMode, playedAt, matchId } = summary;
    const dateString = playedAt
      .toLocaleTimeString('en-ZA', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'Africa/Johannesburg',
      })
      .replace(',', '');

    const mainDescriptionLines = [
      `⏰ **${dateString}**`,
      `🗺️ **${this.formatMapName(mapName)}** • ${this.formatGameMode(gameMode)}`,
    ];

    const effectiveRosters = this.resolveEffectiveRosters(summary);
    if (effectiveRosters.length === 1) {
      const roster = effectiveRosters[0];
      const rank = roster.teamRank > 0 ? roster.teamRank : summary.teamRank;
      const teamRankText = rank ? `#${rank}` : 'N/A';
      const totalDamage = roster.players.reduce((acc, player) => acc + player.stats.damageDealt, 0);
      const totalKills = roster.players.reduce((acc, player) => acc + player.stats.kills, 0);
      const totalDBNOs = roster.players.reduce((acc, player) => acc + player.stats.DBNOs, 0);

      mainDescriptionLines.push(
        '',
        '**Team Performance**',
        `🏆 Placement: **${teamRankText}**`,
        `👥 Squad Size: **${roster.players.length} players**`,
        '',
        '**Combat Summary**',
        `⚔️ Total Kills: **${totalKills}**`,
        `🔻 Total Knocks: **${totalDBNOs}**`,
        `💥 Total Damage: **${Math.round(totalDamage)}**`
      );
      if (lobbyDifficulty) {
        mainDescriptionLines.push(this.formatLobbyDifficulty(lobbyDifficulty));
      }
      if (opponentDifficulty) {
        mainDescriptionLines.push(this.formatOpponentDifficulty(opponentDifficulty));
      }
    } else {
      for (const [index, roster] of effectiveRosters.entries()) {
        const teamRankText = roster.teamRank > 0 ? `#${roster.teamRank}` : 'N/A';
        const squadWord = roster.players.length === 1 ? 'player' : 'players';
        const totalDamage = roster.players.reduce(
          (acc, player) => acc + player.stats.damageDealt,
          0
        );
        const totalKills = roster.players.reduce((acc, player) => acc + player.stats.kills, 0);
        const totalDBNOs = roster.players.reduce((acc, player) => acc + player.stats.DBNOs, 0);

        mainDescriptionLines.push(
          '',
          `**Team ${index + 1} (Placement ${teamRankText})**`,
          `👥 Squad Size: **${roster.players.length} ${squadWord}**`,
          `⚔️ Total Kills: **${totalKills}**`,
          `🔻 Total Knocks: **${totalDBNOs}**`,
          `💥 Total Damage: **${Math.round(totalDamage)}**`
        );
      }

      if (lobbyDifficulty || opponentDifficulty) {
        mainDescriptionLines.push('');
        if (lobbyDifficulty) {
          mainDescriptionLines.push(this.formatLobbyDifficulty(lobbyDifficulty));
        }
        if (opponentDifficulty) {
          mainDescriptionLines.push(this.formatOpponentDifficulty(opponentDifficulty));
        }
      }
    }

    return new EmbedBuilder()
      .setTitle('🎮 PUBG Match Summary')
      .setDescription(mainDescriptionLines.join('\n'))
      .setColor(matchColor)
      .setFooter({ text: `PUBG Match Tracker - ${matchId}` })
      .setTimestamp(playedAt);
  }

  private resolveEffectiveRosters(summary: MatchSummary): MatchSummaryRoster[] {
    if (summary.rosters && summary.rosters.length > 0) {
      return summary.rosters;
    }

    return [
      {
        rosterId: 'default',
        teamRank: summary.teamRank ?? 0,
        won: summary.teamRank === 1,
        players: summary.players,
        monitoredAccountIds: summary.monitoredAccountIds ?? [],
      },
    ];
  }

  private findPlayerAnalysis(
    matchAnalysis: MatchAnalysis | undefined,
    player: MatchSummaryPlayer
  ): PlayerAnalysis | undefined {
    if (!matchAnalysis) {
      return undefined;
    }

    return (
      (player.pubgId ? matchAnalysis.playerAnalyses.get(player.pubgId) : undefined) ??
      matchAnalysis.playerAnalyses.get(player.name)
    );
  }

  private formatMapName(mapCode: string): string {
    return MAP_NAMES?.[mapCode] || this.assets?.getMapName?.(mapCode) || mapCode;
  }

  private formatGameMode(gameModeCode: string): string {
    return (
      GAME_MODES?.[gameModeCode] || this.assets?.getGameModeName?.(gameModeCode) || gameModeCode
    );
  }

  private createBasicPlayerEmbed(
    player: MatchSummaryPlayer,
    matchColor: number,
    matchId: string
  ): EmbedBuilder {
    const { stats } = player;
    const survivalMinutes = Math.round(stats.timeSurvived / 60);
    const kmWalked = (stats.walkDistance / 1000).toFixed(1);
    const accuracy =
      stats.kills > 0 && stats.headshotKills > 0
        ? ((stats.headshotKills / stats.kills) * 100).toFixed(1)
        : '0';
    const basicStats = [
      `⚔️ Kills: ${stats.kills} (${stats.headshotKills} headshots)`,
      `🔻 Knocks: ${stats.DBNOs}`,
      `💥 Damage: ${Math.round(stats.damageDealt)} (${stats.assists} assists)`,
      `🎯 Headshot %: ${accuracy}%`,
      `⏰ Survival: ${survivalMinutes}min`,
      `📏 Longest Kill: ${Math.round(stats.longestKill)}m`,
      `👣 Distance: ${kmWalked}km`,
      stats.revives > 0 ? `🚑 Revives: ${stats.revives}` : '',
      `🎯 [2D Replay](https://pubg.sh/${player.name}/steam/${matchId})`,
    ]
      .filter(Boolean)
      .join('\n');

    return new EmbedBuilder()
      .setTitle(`Player: ${player.name}`)
      .setDescription(basicStats)
      .setColor(matchColor);
  }

  private createEnhancedPlayerEmbed(
    player: MatchSummaryPlayer,
    analysis: PlayerAnalysis,
    matchColor: number,
    matchId: string,
    mapName: string,
    participantStats: Map<
      string,
      Pick<MatchParticipantStats, 'kills' | 'damageDealt' | 'winPlace'>
    >,
    seasonStats?: Map<string, { kd: number; adr: number }>
  ): EmbedBuilder {
    const description = this.formatEnhancedStats(
      player,
      analysis,
      matchId,
      mapName,
      participantStats,
      seasonStats
    );

    return new EmbedBuilder()
      .setTitle(`Player: ${player.name}`)
      .setDescription(description)
      .setColor(matchColor);
  }

  private buildParticipantStatsMap(
    lobbyPlayers: MatchSummaryPlayer[]
  ): Map<string, Pick<MatchParticipantStats, 'kills' | 'damageDealt' | 'winPlace'>> {
    return new Map(
      lobbyPlayers.map((player) => [
        player.pubgId,
        {
          kills: player.stats.kills,
          damageDealt: player.stats.damageDealt,
          winPlace: player.stats.winPlace,
        },
      ])
    );
  }

  private formatEnhancedStats(
    player: MatchSummaryPlayer,
    analysis: PlayerAnalysis,
    matchId: string,
    mapName: string,
    participantStats: Map<
      string,
      Pick<MatchParticipantStats, 'kills' | 'damageDealt' | 'winPlace'>
    >,
    seasonStats?: Map<string, { kd: number; adr: number }>
  ): string {
    const { stats } = player;
    const leadingSections = [
      this.formatCombatStats(stats, analysis),
      this.formatKillChains(analysis.killChains),
      this.formatAssists(analysis.calculatedAssists),
    ].filter(Boolean);
    const trailingSections = [
      `⏰ Survival: ${Math.round(stats.timeSurvived / 60)}min • ${(stats.walkDistance / 1000).toFixed(1)}km`,
      `🎯 [2D Replay](https://pubg.sh/${player.name}/steam/${matchId})`,
    ];
    const fixedDescription = [...leadingSections, ...trailingSections].join('\n\n');
    const timelineBudget = 4096 - fixedDescription.length - 2;
    const timeline = this.fitTimelineToBudget(
      this.formatEnhancedTimeline(analysis, mapName, participantStats, seasonStats),
      timelineBudget
    );
    return [...leadingSections, timeline, ...trailingSections].filter(Boolean).join('\n\n');
  }

  private fitTimelineToBudget(timeline: string, budget: number): string {
    if (!timeline || budget <= 0) return '';
    if (timeline.length <= budget) return timeline;

    const [heading, ...eventLines] = timeline.split('\n');
    if (heading.length > budget) return '';

    const includedLines = [heading];
    for (const eventLine of eventLines) {
      const candidate = [...includedLines, eventLine, '…'].join('\n');
      if (candidate.length > budget) break;
      includedLines.push(eventLine);
    }

    if (includedLines.length <= eventLines.length) {
      includedLines.push('…');
    }
    return includedLines.join('\n');
  }

  private formatCombatStats(stats: MatchParticipantStats, analysis: PlayerAnalysis): string {
    return [
      '⚔️ **COMBAT STATS**',
      `🎯 Kills: **${stats.kills}** (${stats.headshotKills} HS)`,
      `💀 K/D Ratio: **${analysis.kdRatio.toFixed(2)}**`,
      `💥 Damage Dealt: **${analysis.totalDamageDealt.toFixed(0)}**`,
      `🩸 Damage Taken: **${analysis.totalDamageTaken.toFixed(0)}**`,
    ].join('\n');
  }

  private formatKillChains(chains: KillChain[]): string {
    if (!chains.length) return '';
    const bestChain = chains.reduce((best, current) =>
      current.kills.length > best.kills.length ? current : best
    );
    const multiKills = chains.reduce(
      (counts, chain) => {
        const killCount = chain.kills.length;
        if (killCount === 2) counts.doubles++;
        else if (killCount === 3) counts.triples++;
        else if (killCount >= 4) counts.quads++;
        return counts;
      },
      { doubles: 0, triples: 0, quads: 0 }
    );
    const elements: string[] = [];
    if (bestChain.kills.length >= 2) {
      elements.push(
        `🔥 Best: **${bestChain.kills.length} kills** (${bestChain.duration.toFixed(1)}s)`
      );
    }
    if (multiKills.doubles) elements.push(`⚡ Doubles: **${multiKills.doubles}**`);
    if (multiKills.triples) elements.push(`💫 Triples: **${multiKills.triples}**`);
    if (multiKills.quads) elements.push(`🌟 Quads+: **${multiKills.quads}**`);
    return elements.length > 0 ? `**KILL CHAINS**\n${elements.join(' • ')}` : '';
  }

  private formatAssists(assists: AssistInfo[]): string {
    if (!assists.length) return '';
    const assistTypes = assists.reduce(
      (counts, assist) => {
        counts[assist.assistType]++;
        return counts;
      },
      { damage: 0, knockdown: 0, both: 0 }
    );
    const elements = [`🤝 Total: **${assists.length}**`];
    if (assistTypes.damage) elements.push(`💥 Damage: **${assistTypes.damage}**`);
    if (assistTypes.knockdown) elements.push(`🔻 Knockdown: **${assistTypes.knockdown}**`);
    if (assistTypes.both) elements.push(`⭐ Combined: **${assistTypes.both}**`);
    return `**CALCULATED ASSISTS**\n${elements.join(' • ')}`;
  }

  private formatEnhancedTimeline(
    analysis: PlayerAnalysis,
    mapName: string,
    participantStats: Map<
      string,
      Pick<MatchParticipantStats, 'kills' | 'damageDealt' | 'winPlace'>
    >,
    seasonStats?: Map<string, { kd: number; adr: number }>
  ): string {
    const hasTimestamp = <T extends { _D?: string }>(event: T): event is T & { _D: string } =>
      typeof event._D === 'string' && event._D.length > 0;

    const priorityEvents = [
      ...analysis.killEvents.filter(hasTimestamp).map((event) => ({
        type: 'kill' as const,
        event,
        eventTime: event._D,
        time: new Date(event._D),
      })),
      ...analysis.knockdownEvents.filter(hasTimestamp).map((event) => ({
        type: 'knockdown' as const,
        event,
        eventTime: event._D,
        time: new Date(event._D),
      })),
      ...analysis.deathEvents.filter(hasTimestamp).map((event) => ({
        type: 'death' as const,
        event,
        eventTime: event._D,
        time: new Date(event._D),
      })),
      ...analysis.knockedDownEvents.filter(hasTimestamp).map((event) => ({
        type: 'knocked' as const,
        event,
        eventTime: event._D,
        time: new Date(event._D),
      })),
      ...analysis.reviveEvents.filter(hasTimestamp).map((event) => ({
        type: 'revive' as const,
        event,
        eventTime: event._D,
        time: new Date(event._D),
      })),
      ...analysis.specialEvents.filter(hasTimestamp).map((event) => ({
        type: 'special' as const,
        event,
        eventTime: event._D,
        time: new Date(event._D),
      })),
    ]
      .sort((left, right) => left.time.getTime() - right.time.getTime())
      .slice(0, 100);
    if (priorityEvents.length === 0) return '';

    const teamTag = (teamId?: number) => (teamId == null ? '' : ` [T${teamId}]`);
    const inlineStats = (accountId?: string) => {
      if (!accountId) return '';
      const match = participantStats.get(accountId);
      if (!match) return '';
      let text = ` — ${match.kills}K / ${Math.round(match.damageDealt)}dmg / #${match.winPlace}`;
      const season = seasonStats?.get(accountId);
      if (season) text += ` | ${season.kd} K/D, ${season.adr} ADR`;
      return text;
    };
    const timeline = priorityEvents.map(({ type, event, eventTime }) => {
      const matchTime = this.formatMatchTime(eventTime, analysis.matchStartTime);
      if (type === 'kill') {
        const kill = event as LogPlayerKillV2;
        const victimName = kill.victim?.name || 'Unknown Player';
        const { weapon, distance } = this.describeKillDamage(
          kill.killerDamageInfo,
          kill.damageCauserName,
          kill.distance
        );
        return `\`${matchTime}\` ⚔️ Killed [${this.sanitizePlayerNameForDiscord(victimName)}](https://pubg.op.gg/user/${encodeURIComponent(victimName)})${teamTag(kill.victim?.teamId)} (${weapon}, ${distance}m)${inlineStats(kill.victim?.accountId)}`;
      }
      if (type === 'knockdown' || type === 'knocked') {
        const knock = event as LogPlayerMakeGroggy;
        const other = type === 'knockdown' ? knock.victim : knock.attacker;
        const otherName = other?.name || 'Unknown Player';
        const { weapon, distance } = this.describeDamage(
          knock.groggyDamage,
          knock.damageCauserName,
          knock.distance
        );
        const verb = type === 'knockdown' ? 'Knocked' : 'Knocked by';
        return `\`${matchTime}\` 🔻 ${verb} [${this.sanitizePlayerNameForDiscord(otherName)}](https://pubg.op.gg/user/${encodeURIComponent(otherName)})${teamTag(other?.teamId)} (${weapon}, ${distance}m)${inlineStats(other?.accountId)}`;
      }
      if (type === 'revive') {
        const revive = event as LogPlayerRevive;
        const victimName = revive.victim?.name || 'Unknown Player';
        return `\`${matchTime}\` 🚑 Revived [${this.sanitizePlayerNameForDiscord(victimName)}](https://pubg.op.gg/user/${encodeURIComponent(victimName)})`;
      }
      if (type === 'special') {
        return `\`${matchTime}\` ${this.formatSpecialEvent(event as SpecialEvent, mapName)}`;
      }
      const death = event as LogPlayerKillV2;
      const killerName = death.killer?.name || 'Unknown Player';
      const { weapon, distance } = this.describeDamage(
        death.killerDamageInfo,
        death.damageCauserName,
        death.distance
      );
      return `\`${matchTime}\` ☠️ Killed by [${this.sanitizePlayerNameForDiscord(killerName)}](https://pubg.op.gg/user/${encodeURIComponent(killerName)})${teamTag(death.killer?.teamId)} (${weapon}, ${distance}m)${inlineStats(death.killer?.accountId)}`;
    });
    return `**TIMELINE**\n${timeline.join('\n')}`;
  }

  private formatSpecialEvent(event: SpecialEvent, mapName: string): string {
    if (event._T === 'LogPlayerUseFlareGun') {
      const { attacker } = event as LogPlayerUseFlareGun;
      return `🚨 Fired flare gun${this.formatPlace(attacker, mapName)}`;
    }
    if (event._T === 'LogItemPickupFromCarepackage') {
      const { character } = event as LogItemPickupFromCarepackage;
      return `📦 Looted care package${this.formatPlace(character, mapName)}`;
    }
    const keyName = event.item?.itemId.includes('KeyCard') ? 'key card' : 'secret room key';
    return `🗝️ Used ${keyName}${this.formatPlace(event.character, mapName)}`;
  }

  /** " @ Pochinki" from the telemetry zone, else the 1km map square such as " @ grid E-K". */
  private formatPlace(
    character: { zone?: string[]; location?: { x: number; y: number } } | undefined,
    mapName: string
  ): string {
    const zone = character?.zone?.find((name) => name.length > 0);
    if (zone) return ` @ ${zone.charAt(0).toUpperCase()}${zone.slice(1)}`;
    const location = character?.location;
    if (!location || !Number.isFinite(location.x) || !Number.isFinite(location.y)) return '';
    const size = MAP_GRID_SIZE_KM[mapName] ?? 8;
    const square = (cm: number) => Math.min(size - 1, Math.max(0, Math.floor(cm / GRID_SQUARE_CM)));
    // In-game grid: columns are lettered from A, rows continue the alphabet after the last column.
    const column = String.fromCharCode(65 + square(location.x));
    const row = String.fromCharCode(65 + size + square(location.y));
    return ` @ grid ${column}-${row}`;
  }

  private describeDamage(
    damageInfo: Parameters<typeof DamageInfoUtils.getFirst>[0] | undefined,
    fallbackCauser?: string,
    fallbackDistance?: number
  ): { weapon: string; distance: number } {
    const primary = damageInfo ? DamageInfoUtils.getFirst(damageInfo) : null;
    if (primary?.damageCauserName) {
      return {
        weapon: this.getReadableDamageCauserName(primary.damageCauserName),
        distance:
          primary.distance && !Number.isNaN(primary.distance)
            ? Math.round(primary.distance / 100)
            : 0,
      };
    }
    return {
      weapon: fallbackCauser ? this.getReadableDamageCauserName(fallbackCauser) : 'Unknown Weapon',
      distance:
        fallbackDistance && !Number.isNaN(fallbackDistance)
          ? Math.round(fallbackDistance / 100)
          : 0,
    };
  }

  private describeKillDamage(
    damageInfo: Parameters<typeof DamageInfoUtils.getFirst>[0] | undefined,
    fallbackCauser?: string,
    fallbackDistance?: number
  ): { weapon: string; distance: number } {
    const primary = damageInfo ? DamageInfoUtils.getFirst(damageInfo) : null;
    const weaponCode = primary?.damageCauserName ?? fallbackCauser;
    const rawDistance = primary?.distance || fallbackDistance;
    return {
      weapon: weaponCode ? this.getReadableDamageCauserName(weaponCode) : 'Unknown Weapon',
      distance: rawDistance && !Number.isNaN(rawDistance) ? Math.round(rawDistance / 100) : 0,
    };
  }

  private getReadableDamageCauserName(weaponCode: string): string {
    const dictionaryName = DAMAGE_CAUSER_NAME?.[weaponCode];
    if (dictionaryName) return dictionaryName;
    const assetName = this.assets?.getDamageCauserName?.(weaponCode);
    if (assetName && assetName !== weaponCode) return assetName;
    const commonWeapons: Record<string, string> = {
      WeapMk12_C: 'Mk12',
      WeapMini14_C: 'Mini 14',
      WeapAK47_C: 'AKM',
      WeapM416_C: 'M416',
      WeapSCAR_C: 'SCAR-L',
      WeapM16A4_C: 'M16A4',
      WeapKar98k_C: 'Kar98k',
      WeapAWM_C: 'AWM',
      WeapM24_C: 'M24',
      WeapWin94_C: 'Winchester',
      WeapUMP_C: 'UMP45',
      WeapVector_C: 'Vector',
      WeapTommyGun_C: 'Tommy Gun',
      WeapP18C_C: 'P18C',
      WeapP92_C: 'P92',
      WeapP1911_C: 'P1911',
      WeapSawnoff_C: 'Sawed-off',
      WeapS12K_C: 'S12K',
      WeapS1897_C: 'S1897',
      WeapS686_C: 'S686',
      WeapDP27_C: 'DP-27',
      WeapM249_C: 'M249',
      WeapMG3_C: 'MG3',
    };
    const formatted = weaponCode
      .replace(/^Weap/, '')
      .replace(/_C$/, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .trim();
    return commonWeapons[weaponCode] ?? (formatted || 'Unknown Weapon');
  }

  private formatMatchTime(eventTime: string, matchStart: Date): string {
    const relativeSeconds = Math.round(
      (new Date(eventTime).getTime() - matchStart.getTime()) / 1000
    );
    const minutes = Math.floor(relativeSeconds / 60);
    const seconds = relativeSeconds % 60;
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  }

  private sanitizePlayerNameForDiscord(playerName: string): string {
    if (!playerName) return 'Unknown Player';
    return playerName
      .replace(/[[\]()]/g, '')
      .replace(/[*~`|]/g, '\\$&')
      .trim();
  }

  private formatOpponentDifficulty(difficulty: OpponentDifficultyResult): string {
    const opponentWord = difficulty.opponentCount === 1 ? 'opponent' : 'opponents';
    return `⚔️ Opponent Difficulty: **${difficulty.label}** (${difficulty.score}/100, ${difficulty.opponentCount} ${opponentWord})`;
  }

  private formatLobbyDifficulty(difficulty: LobbyDifficultyResult): string {
    const playerWord = difficulty.playerCount === 1 ? 'player' : 'players';
    const humanWord = difficulty.humanCount === 1 ? 'human' : 'humans';
    const botWord = difficulty.botCount === 1 ? 'bot' : 'bots';
    return `🏟️ Lobby Difficulty: **${difficulty.label}** (${difficulty.score}/100, ${difficulty.playerCount} ${playerWord}: ${difficulty.humanCount} ${humanWord}, ${difficulty.botCount} ${botWord})`;
  }

  private buildCoachingEmbeds(narration: CoachingNarration, matchColor: number): EmbedBuilder[] {
    const maxDescriptionLength = 3900;
    const sectionsByPlayer = new Map<string, string[]>();

    for (const section of narration.sections) {
      const block = section.lines.join('\n').trim();
      if (!block) continue;
      const blocks = sectionsByPlayer.get(section.playerName) ?? [];
      blocks.push(block);
      sectionsByPlayer.set(section.playerName, blocks);
    }

    const embeds: EmbedBuilder[] = [];
    for (const [playerName, blocks] of sectionsByPlayer) {
      const descriptions: string[] = [];
      let currentDescription = '';

      for (const block of blocks) {
        const safeBlock =
          block.length <= maxDescriptionLength
            ? block
            : `${block.slice(0, maxDescriptionLength - 3)}...`;
        const nextDescription = currentDescription
          ? `${currentDescription}\n\n${safeBlock}`
          : safeBlock;
        if (nextDescription.length <= maxDescriptionLength) {
          currentDescription = nextDescription;
          continue;
        }
        descriptions.push(currentDescription);
        currentDescription = safeBlock;
      }

      if (currentDescription) descriptions.push(currentDescription);
      descriptions.forEach((description, index) => {
        const continuation = index === 0 ? '' : ` (${index + 1})`;
        embeds.push(
          new EmbedBuilder()
            .setTitle(`Coaching: ${playerName}${continuation}`)
            .setDescription(description)
            .setColor(matchColor)
        );
      });
    }

    return embeds;
  }
}
