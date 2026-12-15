import { EmbedBuilder } from 'discord.js';
import { MatchPresentationService } from '../../../src/services/match-presentation.service';
import type { MatchAnalysis, PlayerAnalysis } from '../../../src/types/analytics-results.types';
import type { AnalyzedMatch } from '../../../src/types/match.types';
import {
  createEmbedBatches,
  MAX_EMBED_TEXT_PER_MESSAGE,
  MAX_EMBEDS_PER_MESSAGE,
} from '../../../src/utils/embed-batching.util';
import { MatchColorUtil } from '../../../src/utils/match-colors.util';
import {
  MATCH_PLAYED_AT,
  makeMatchParticipantStats,
  makeMatchSummary,
  makeMatchSummaryRoster,
} from '../../fixtures/match-summary.fixture';

function createPlayerAnalysis(
  playerName: string,
  accountId: string,
  overrides: Partial<PlayerAnalysis> = {}
): PlayerAnalysis {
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
    totalDamageDealt: 450,
    totalDamageTaken: 125,
    kdRatio: 2,
    avgKillDistance: 80,
    headshotPercentage: 50,
    killsPerMinute: 0.1,
    ...overrides,
  };
}

function createMatchAnalysis(
  matchId: string,
  entries: Array<[string, PlayerAnalysis]>
): MatchAnalysis {
  return {
    matchId,
    playerAnalyses: new Map(entries),
    processingTimeMs: 5,
    totalEventsProcessed: 10,
  };
}

describe('MatchPresentationService', () => {
  it('renders single-roster main and basic player embeds synchronously without analysis', () => {
    const service = new MatchPresentationService();
    const summary = makeMatchSummary({
      matchId: 'basic-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      teamRank: 2,
      players: [
        {
          name: 'BasicPlayer',
          pubgId: 'account.basic',
          stats: makeMatchParticipantStats({
            DBNOs: 2,
            assists: 1,
            damageDealt: 321.4,
            headshotKills: 1,
            kills: 2,
            longestKill: 87.6,
            timeSurvived: 900,
            walkDistance: 1250,
          }),
        },
      ],
    });

    const embeds = service.createEmbeds({ summary });

    expect(embeds).toHaveLength(2);
    expect(embeds[0].data.title).toBe('🎮 PUBG Match Summary');
    expect(embeds[0].data.description).toContain('⏰ **2026/07/14 10:00**');
    expect(embeds[0].data.description).toContain('🗺️ **Erangel (Remastered)** • Squad TPP');
    expect(embeds[0].data.description).toContain('**Team Performance**');
    expect(embeds[0].data.description).toContain('🏆 Placement: **#2**');
    expect(embeds[0].data.description).toContain('👥 Squad Size: **1 players**');
    expect(embeds[0].data.description).toContain('**Combat Summary**');
    expect(embeds[0].data.description).toContain('⚔️ Total Kills: **2**');
    expect(embeds[0].data.description).toContain('🔻 Total Knocks: **2**');
    expect(embeds[0].data.description).toContain('💥 Total Damage: **321**');
    expect(embeds[0].data.timestamp).toBe(summary.playedAt.toISOString());
    expect(embeds[0].data.color).toBe(MatchColorUtil.generateMatchColor('basic-match'));
    expect(embeds[1].data).toMatchObject({
      title: 'Player: BasicPlayer',
      description: expect.stringContaining('💥 Damage: 321 (1 assists)'),
    });
  });

  it('preserves missing rank as N/A and falls back to custom asset lookup or raw codes', () => {
    const service = new MatchPresentationService({
      getMapName: (code) => (code === 'Custom_Map' ? 'Custom Arena' : ''),
      getGameModeName: () => '',
    });
    const summary = makeMatchSummary({
      matchId: 'fallback-labels',
      mapName: 'Custom_Map',
      gameMode: 'unknown-mode',
      players: [
        {
          name: 'FormatPlayer',
          pubgId: 'account.format',
          stats: makeMatchParticipantStats(),
        },
      ],
    });

    const [mainEmbed] = service.createEmbeds({ summary });

    expect(mainEmbed.data.description).toContain('🗺️ **Custom Arena** • unknown-mode');
    expect(mainEmbed.data.description).toContain('🏆 Placement: **N/A**');
  });

  it('renders difficulty lines, kill chains, calculated assists, and coaching embeds', () => {
    const service = new MatchPresentationService();
    const playerAnalysis = createPlayerAnalysis('AcePlayer', 'account.ace', {
      killChains: [
        {
          startTime: new Date(MATCH_PLAYED_AT.getTime()),
          kills: [{ _T: 'LogPlayerKillV2' }, { _T: 'LogPlayerKillV2' }] as never,
          duration: 6.4,
          weaponsUsed: ['M416'],
          averageTimeBetweenKills: 6.4,
        },
      ],
      calculatedAssists: [
        {
          assistingPlayer: 'AcePlayer',
          killedPlayer: 'EnemyOne',
          damageDealt: 65,
          damagePercentage: 65,
          assistType: 'both',
          weapon: 'M416',
        },
      ],
    });
    const analyzedMatch: AnalyzedMatch = {
      summary: makeMatchSummary({
        matchId: 'enhanced-match',
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        teamRank: 1,
        players: [
          {
            name: 'AcePlayer',
            pubgId: 'account.ace',
            stats: makeMatchParticipantStats({ kills: 4, headshotKills: 2, damageDealt: 450 }),
          },
          {
            name: 'BasicTeammate',
            pubgId: 'account.basic-mate',
            stats: makeMatchParticipantStats({ kills: 1, damageDealt: 120 }),
          },
        ],
      }),
      matchAnalysis: createMatchAnalysis('enhanced-match', [['account.ace', playerAnalysis]]),
      lobbyDifficulty: {
        score: 50,
        label: 'Standard',
        playerCount: 2,
        humanCount: 1,
        botCount: 1,
      },
      opponentDifficulty: {
        score: 75,
        label: 'Hard',
        opponentCount: 2,
      },
      coachingNarration: {
        sections: [
          {
            playerName: 'AcePlayer',
            title: 'Decisive mistake',
            lines: ['Smoke the ridge before crossing into phase 5.'],
          },
        ],
      },
    };

    const embeds = service.createEmbeds(analyzedMatch);
    const mainDescription = embeds[0].data.description ?? '';

    expect(embeds).toHaveLength(4);
    expect(mainDescription).toContain(
      '🏟️ Lobby Difficulty: **Standard** (50/100, 2 players: 1 human, 1 bot)'
    );
    expect(mainDescription).toContain('⚔️ Opponent Difficulty: **Hard** (75/100, 2 opponents)');
    expect(mainDescription.indexOf('Lobby Difficulty:')).toBeLessThan(
      mainDescription.indexOf('Opponent Difficulty:')
    );

    expect(embeds[1].data.description).toContain('⚔️ **COMBAT STATS**');
    expect(embeds[1].data.description).toContain('**KILL CHAINS**');
    expect(embeds[1].data.description).toContain('🔥 Best: **2 kills** (6.4s)');
    expect(embeds[1].data.description).toContain('**CALCULATED ASSISTS**');
    expect(embeds[1].data.description).toContain('⭐ Combined: **1**');

    expect(embeds[2].data.title).toBe('Player: BasicTeammate');
    expect(embeds[2].data.description).not.toContain('⚔️ **COMBAT STATS**');

    expect(embeds[3].data.title).toBe('Coaching: AcePlayer');
    expect(embeds[3].data.description).not.toContain('**AcePlayer - Decisive mistake**');
    expect(embeds[3].data.description).toContain('Smoke the ridge before crossing into phase 5.');
  });

  it('groups compact coaching sections into one embed per player', () => {
    const coachingNarration: AnalyzedMatch['coachingNarration'] = {
      sections: [
        {
          playerName: 'CachedPlayer',
          title: 'Decisive mistake',
          lines: [
            '⚠️ **DECISIVE MISTAKE** · `23:43`',
            '• You took 93 damage while dealing 0.',
            '🎯 **DO THIS**',
            'Reposition before exposing again.',
          ],
        },
        {
          playerName: 'CachedPlayer',
          title: 'Pattern to fix',
          lines: [
            '⚠️ **PATTERN TO FIX** · `24:03`',
            '• Armor broke.',
            '🎯 **DO THIS**',
            'Disengage.',
          ],
        },
        {
          playerName: 'Teammate',
          title: 'Decisive mistake',
          lines: [
            '⚠️ **DECISIVE MISTAKE** · `11:35`',
            '• Lost the trade.',
            '🎯 **DO THIS**',
            'Use cover.',
          ],
        },
      ],
    };
    const service = new MatchPresentationService();
    const summary = makeMatchSummary({
      matchId: 'coaching-format',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/coaching-format',
      players: [
        {
          name: 'CachedPlayer',
          pubgId: 'account.cached',
          stats: makeMatchParticipantStats(),
        },
      ],
    });

    const embeds = service.createEmbeds({ summary, coachingNarration });
    const coachingEmbeds = embeds.filter((embed) => embed.data.title?.startsWith('Coaching:'));

    expect(coachingEmbeds.map((embed) => embed.data.title)).toEqual([
      'Coaching: CachedPlayer',
      'Coaching: Teammate',
    ]);
    expect(coachingEmbeds[0].data.description).toContain('⚠️ **DECISIVE MISTAKE** · `23:43`');
    expect(coachingEmbeds[0].data.description).toContain('\n\n⚠️ **PATTERN TO FIX** · `24:03`');
    expect(coachingEmbeds[0].data.description).not.toContain('CachedPlayer - Decisive mistake');
    expect(coachingEmbeds[1].data.description).toContain('• Lost the trade.');
  });

  it('keeps each coaching description within the Discord safety limit', () => {
    const coachingNarration: AnalyzedMatch['coachingNarration'] = {
      sections: [{ playerName: 'CachedPlayer', lines: ['x'.repeat(4000)] }],
    };
    const service = new MatchPresentationService();
    const summary = makeMatchSummary({
      matchId: 'long-coaching',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      telemetryUrl: 'https://telemetry.example/long-coaching',
      players: [
        {
          name: 'CachedPlayer',
          pubgId: 'account.cached',
          stats: makeMatchParticipantStats(),
        },
      ],
    });

    const embeds = service.createEmbeds({ summary, coachingNarration });
    const coaching = embeds.find((embed) => embed.data.title === 'Coaching: CachedPlayer');

    expect(coaching?.data.description).toHaveLength(3900);
    expect(coaching?.data.description?.endsWith('...')).toBe(true);
  });

  it('looks up player analysis by pubgId even when the display name differs', () => {
    const service = new MatchPresentationService();
    const analysis = createPlayerAnalysis('OldDisplayName', 'account.renamed', {
      totalDamageDealt: 777,
    });
    const analyzedMatch: AnalyzedMatch = {
      summary: makeMatchSummary({
        matchId: 'renamed-match',
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        players: [
          {
            name: 'NewDisplayName',
            pubgId: 'account.renamed',
            stats: makeMatchParticipantStats({ kills: 3, damageDealt: 777 }),
          },
        ],
      }),
      matchAnalysis: createMatchAnalysis('renamed-match', [['account.renamed', analysis]]),
    };

    const embeds = service.createEmbeds(analyzedMatch);

    expect(embeds[1].data.title).toBe('Player: NewDisplayName');
    expect(embeds[1].data.description).toContain('⚔️ **COMBAT STATS**');
    expect(embeds[1].data.description).toContain('💥 Damage Dealt: **777**');
  });

  it('renders opposing multi-roster teams independently without combining their statistics', () => {
    const service = new MatchPresentationService();
    const rosterOnePlayers = [
      {
        name: 'AlphaOne',
        pubgId: 'account.alpha-1',
        stats: makeMatchParticipantStats({ kills: 4, DBNOs: 3, damageDealt: 600, winPlace: 1 }),
      },
      {
        name: 'AlphaTwo',
        pubgId: 'account.alpha-2',
        stats: makeMatchParticipantStats({ kills: 1, DBNOs: 1, damageDealt: 220, winPlace: 1 }),
      },
    ];
    const rosterTwoPlayers = [
      {
        name: 'BravoOne',
        pubgId: 'account.bravo-1',
        stats: makeMatchParticipantStats({ kills: 2, DBNOs: 1, damageDealt: 310, winPlace: 4 }),
      },
    ];
    const summary = makeMatchSummary({
      matchId: 'opposing-rosters-match',
      mapName: 'Baltic_Main',
      gameMode: 'squad',
      players: [...rosterOnePlayers, ...rosterTwoPlayers],
      rosters: [
        makeMatchSummaryRoster({
          rosterId: 'roster-1',
          teamRank: 1,
          players: rosterOnePlayers,
          monitoredAccountIds: ['account.alpha-1'],
        }),
        makeMatchSummaryRoster({
          rosterId: 'roster-2',
          teamRank: 4,
          players: rosterTwoPlayers,
          monitoredAccountIds: ['account.bravo-1'],
        }),
      ],
      monitoredAccountIds: ['account.alpha-1', 'account.bravo-1'],
    });

    const embeds = service.createEmbeds({
      summary,
      lobbyDifficulty: {
        score: 62,
        label: 'Standard',
        playerCount: 50,
        humanCount: 45,
        botCount: 5,
      },
    });
    const description = embeds[0].data.description ?? '';

    expect(description).not.toContain('**Team Performance**');
    expect(description).not.toContain('Squad Size: **3 players**');
    expect(description).not.toContain('Total Kills: **7**');
    expect(description).toContain('**Team 1 (Placement #1)**');
    expect(description).toContain('👥 Squad Size: **2 players**');
    expect(description).toContain('⚔️ Total Kills: **5**');
    expect(description).toContain('🔻 Total Knocks: **4**');
    expect(description).toContain('💥 Total Damage: **820**');
    expect(description).toContain('**Team 2 (Placement #4)**');
    expect(description).toContain('👥 Squad Size: **1 player**');
    expect(description).toContain('⚔️ Total Kills: **2**');
    expect(description).toContain('🔻 Total Knocks: **1**');
    expect(description).toContain('💥 Total Damage: **310**');
    expect(description).toContain(
      '🏟️ Lobby Difficulty: **Standard** (62/100, 50 players: 45 humans, 5 bots)'
    );
    expect(embeds).toHaveLength(4);
  });

  it('keeps long enhanced timelines within the 4096-character Discord description limit', () => {
    const service = new MatchPresentationService();
    const playerAnalysis = createPlayerAnalysis('TimelinePlayer', 'account.timeline', {
      killEvents: JSON.parse(
        JSON.stringify(
          Array.from({ length: 100 }, (_, index) => ({
            _D: new Date(Date.UTC(2026, 6, 14, 8, index, 0)).toISOString(),
            _T: 'LogPlayerKillV2',
            killer: { name: 'TimelinePlayer', accountId: 'account.timeline' },
            victim: {
              name: `EnemyWithAnIntentionallyLongName${index}`,
              accountId: `account.enemy-${index}`,
              teamId: index + 2,
            },
            damageCauserName: 'WeapBerylM762_C',
            distance: 4200,
          }))
        )
      ),
    });
    const analyzedMatch: AnalyzedMatch = {
      summary: makeMatchSummary({
        matchId: 'timeline-match',
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        players: [
          {
            name: 'TimelinePlayer',
            pubgId: 'account.timeline',
            stats: makeMatchParticipantStats(),
          },
        ],
        lobbyPlayers: [],
      }),
      matchAnalysis: createMatchAnalysis('timeline-match', [['account.timeline', playerAnalysis]]),
    };

    const embeds = service.createEmbeds(analyzedMatch);
    const description = embeds[1].data.description ?? '';

    expect(description).toContain('**TIMELINE**');
    expect(description.length).toBeLessThanOrEqual(4096);
    expect(description).toMatch(
      /⏰ Survival: 0min • 0\.0km\n\n🎯 \[2D Replay\]\(https:\/\/pubg\.sh\/TimelinePlayer\/steam\/timeline-match\)$/
    );
    const timeline = description.split('\n\n⏰ Survival:')[0].split('**TIMELINE**\n')[1];
    expect((timeline.match(/\[/g) ?? []).length).toBe((timeline.match(/\]/g) ?? []).length);
    expect((timeline.match(/\(/g) ?? []).length).toBe((timeline.match(/\)/g) ?? []).length);
  });
});

describe('createEmbedBatches', () => {
  it('splits batches when reaching MAX_EMBEDS_PER_MESSAGE or MAX_EMBED_TEXT_PER_MESSAGE', () => {
    const manyShortEmbeds = Array.from({ length: MAX_EMBEDS_PER_MESSAGE + 2 }, (_, index) =>
      new EmbedBuilder().setTitle(`Embed ${index}`).setDescription('short')
    );

    const byCount = createEmbedBatches(manyShortEmbeds);
    expect(byCount).toHaveLength(2);
    expect(byCount[0]).toHaveLength(MAX_EMBEDS_PER_MESSAGE);
    expect(byCount[1]).toHaveLength(2);

    const largeEmbedA = new EmbedBuilder().setDescription('a'.repeat(3500));
    const largeEmbedB = new EmbedBuilder().setDescription('b'.repeat(3500));
    const byText = createEmbedBatches([largeEmbedA, largeEmbedB]);
    expect(byText).toHaveLength(2);
    expect(byText[0]).toEqual([largeEmbedA]);
    expect(byText[1]).toEqual([largeEmbedB]);
  });

  it('throws when a single embed exceeds MAX_EMBED_TEXT_PER_MESSAGE', () => {
    const oversized = new EmbedBuilder()
      .setTitle('t'.repeat(256))
      .setDescription('d'.repeat(4000))
      .addFields({ name: 'f1', value: 'x'.repeat(1000) }, { name: 'f2', value: 'y'.repeat(1000) });

    expect(oversized.length).toBeGreaterThan(MAX_EMBED_TEXT_PER_MESSAGE);
    expect(() => createEmbedBatches([oversized])).toThrow(/exceeds Discord's 6000-character/);
  });
});

describe('MatchPresentationService special events', () => {
  it('logs special events in the player timeline with the zone or map grid square', () => {
    const service = new MatchPresentationService();
    const at = (minute: number) =>
      new Date(MATCH_PLAYED_AT.getTime() + minute * 60_000).toISOString();
    const character = (zone: string[], x: number, y: number) => ({
      name: 'SpecialPlayer',
      accountId: 'account.special',
      zone,
      location: { x, y, z: 0 },
    });
    const playerAnalysis = createPlayerAnalysis('SpecialPlayer', 'account.special', {
      specialEvents: [
        {
          _T: 'LogItemUse',
          _D: at(2),
          character: character(['pochinki'], 355111, 403822),
          item: { itemId: 'Item_BTSecretRoom_Key_C' },
        },
        {
          _T: 'LogItemPickupFromCarepackage',
          _D: at(15),
          character: character([], 148756, 354433),
        },
        { _T: 'LogPlayerUseFlareGun', _D: at(20), attacker: character([], 799999, 815000) },
      ] as unknown as PlayerAnalysis['specialEvents'],
    });
    const analyzedMatch: AnalyzedMatch = {
      summary: makeMatchSummary({
        matchId: 'special-match',
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        players: [
          { name: 'SpecialPlayer', pubgId: 'account.special', stats: makeMatchParticipantStats() },
        ],
        lobbyPlayers: [],
      }),
      matchAnalysis: createMatchAnalysis('special-match', [['account.special', playerAnalysis]]),
    };

    const description = service.createEmbeds(analyzedMatch)[1].data.description ?? '';

    expect(description).toContain(
      [
        '**TIMELINE**',
        '`02:00` 🗝️ Used secret room key @ Pochinki',
        '`15:00` 📦 Looted care package @ grid B-L',
        '`20:00` 🚨 Fired flare gun @ grid H-P',
      ].join('\n')
    );
  });
});
