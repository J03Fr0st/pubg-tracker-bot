import type {
  LogPlayerKillV2,
  LogPlayerMakeGroggy,
  LogPlayerRevive,
  LogPlayerTakeDamage,
  LogWeaponFireCount,
  TelemetryEvent,
} from '@j03fr0st/pubg-ts';
import { AssetCatalog } from '@j03fr0st/pubg-ts';
import { TelemetryProcessorService } from '../../../src/services/telemetry-processor.service';

describe('TelemetryProcessorService', () => {
  let telemetryProcessor: TelemetryProcessorService;

  beforeEach(() => {
    telemetryProcessor = new TelemetryProcessorService(new AssetCatalog());
  });

  describe('processMatchTelemetry', () => {
    it('should process basic telemetry data successfully', async () => {
      const mockKillEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'EnemyPlayer1' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000, // 150m in cm
        damageReason: 'HeadShot',
      } as LogPlayerKillV2;

      const mockDamageEvent = {
        _D: '2024-01-01T09:59:55.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'EnemyPlayer1' },
        damageCauserName: 'WeapAK47_C',
        damage: 50,
      } as LogPlayerTakeDamage;

      const telemetryData: TelemetryEvent[] = [mockKillEvent, mockDamageEvent];
      const matchStartTime = new Date('2024-01-01T09:30:00.000Z');
      const trackedPlayers = [{ name: 'TestPlayer1', accountId: 'account.test-player-1' }];

      const result = await telemetryProcessor.processMatchTelemetry(
        telemetryData,
        'test-match-123',
        matchStartTime,
        trackedPlayers
      );

      expect(result.matchId).toBe('test-match-123');
      expect(result.playerAnalyses.size).toBe(1);
      expect(result.totalEventsProcessed).toBe(2);
      expect(result.processingTimeMs).toBeGreaterThanOrEqual(0);

      const playerAnalysis = result.playerAnalyses.get('account.test-player-1');
      expect(playerAnalysis).toBeDefined();
      expect(playerAnalysis!.playerName).toBe('TestPlayer1');
      expect(playerAnalysis!.accountId).toBe('account.test-player-1');
      expect(playerAnalysis!.killEvents).toHaveLength(1);
      expect(playerAnalysis!.damageEvents).toHaveLength(1);
      expect(playerAnalysis!.deathEvents).toHaveLength(0); // No deaths in test data
      expect(playerAnalysis!.knockedDownEvents).toHaveLength(0); // No knockdowns in test data
      expect(playerAnalysis!.totalDamageDealt).toBe(50);
      expect(playerAnalysis!.avgKillDistance).toBe(150); // 15000cm / 100
    });

    it('should handle empty telemetry data', async () => {
      const result = await telemetryProcessor.processMatchTelemetry([], 'empty-match', new Date(), [
        'TestPlayer1',
      ]);

      expect(result.matchId).toBe('empty-match');
      expect(result.playerAnalyses.size).toBe(1);
      expect(result.totalEventsProcessed).toBe(0);

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.killEvents).toHaveLength(0);
      expect(playerAnalysis!.weaponStats).toHaveLength(0);
      expect(playerAnalysis!.killChains).toHaveLength(0);
    });

    it('should filter events by tracked players only', async () => {
      const mockKillEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'UntrackedPlayer' },
        victim: { name: 'TestPlayer1' },
        damageCauserName: 'WeapM416_C',
        distance: 10000,
        damageReason: 'NonSpecific',
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [mockKillEvent],
        'filtered-match',
        new Date(),
        ['TestPlayer1'] // Only tracking TestPlayer1, not UntrackedPlayer
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.killEvents).toHaveLength(0); // No kills by TestPlayer1
      expect(playerAnalysis!.totalDamageDealt).toBe(0);
    });
  });

  describe('weapon statistics calculation', () => {
    it('formats unknown codes when the asset catalog echoes the input', async () => {
      const event = {
        _T: 'LogPlayerTakeDamage',
        _D: '2024-01-01T10:00:00.000Z',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapUnknownItem_C',
        damage: 10,
      } as LogPlayerTakeDamage;
      const result = await telemetryProcessor.processMatchTelemetry(
        [event],
        'unknown-code',
        new Date(event._D as string),
        ['TestPlayer1']
      );
      expect(result.playerAnalyses.get('TestPlayer1')?.weaponStats[0].weaponName).toBe(
        'Unknown Item'
      );
    });

    it('should calculate weapon stats from multiple event types', async () => {
      const killEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        distance: 20000, // 200m
      } as LogPlayerKillV2;

      const knockdownEvent = {
        _D: '2024-01-01T10:00:05.000Z',
        _T: 'LogPlayerMakeGroggy',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'Enemy2' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000, // 150m
      } as LogPlayerMakeGroggy;

      const damageEvent = {
        _D: '2024-01-01T10:00:03.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        damage: 75,
      } as LogPlayerTakeDamage;

      const fireCountEvent = {
        _D: '2024-01-01T10:00:01.000Z',
        _T: 'LogWeaponFireCount',
        character: { name: 'TestPlayer1' },
        weaponId: 'WeapAK47_C',
        fireCount: 10,
      } as LogWeaponFireCount;

      const result = await telemetryProcessor.processMatchTelemetry(
        [killEvent, knockdownEvent, damageEvent, fireCountEvent],
        'weapon-stats-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.weaponStats).toHaveLength(1);

      const ak47Stats = playerAnalysis!.weaponStats[0];
      expect(ak47Stats.weaponName).toBe('AKM');
      expect(ak47Stats.kills).toBe(1);
      expect(ak47Stats.knockdowns).toBe(1);
      expect(ak47Stats.damageDealt).toBe(75);
      expect(ak47Stats.shotsFired).toBe(10);
      expect(ak47Stats.hits).toBe(1);
      expect(ak47Stats.longestKill).toBe(200); // 20000cm / 100
      expect(ak47Stats.accuracy).toBe(10); // 1 hit / 10 shots * 100
      expect(ak47Stats.efficiency).toBe(10); // 1 kill / 10 shots * 100
    });

    it('should extract kill weapon stats from nested finish damage info', async () => {
      const killEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        finishDamageInfo: {
          damageCauserName: 'WeapKar98k_C',
        },
        distance: 20000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [killEvent],
        'nested-finish-damage-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.weaponStats).toHaveLength(1);
      expect(playerAnalysis!.weaponStats[0]).toMatchObject({
        weaponName: 'Kar98k',
        kills: 1,
        longestKill: 200,
      });
    });

    it('should fallback to nested killer damage info and legacy kill weapon fields', async () => {
      const killerDamageKill = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        finishDamageInfo: null,
        killerDamageInfo: [
          {
            damageCauserName: 'WeapM24_C',
          },
        ],
        distance: 10000,
      } as LogPlayerKillV2;
      const legacyKill = {
        _D: '2024-01-01T10:00:15.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy2' },
        damageCauserName: 'WeapAK47_C',
        distance: 12000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [killerDamageKill, legacyKill],
        'fallback-kill-weapon-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.weaponStats.map((stats) => stats.weaponName)).toEqual(['M24', 'AKM']);
      expect(playerAnalysis!.killChains[0].weaponsUsed).toEqual(['M24', 'AKM']);
    });
  });

  describe('kill chain analysis', () => {
    it('should identify kill chains within time window', async () => {
      const kill1 = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapM416_C',
        distance: 10000,
      } as LogPlayerKillV2;

      const kill2 = {
        _D: '2024-01-01T10:00:15.000Z', // 15 seconds later
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy2' },
        damageCauserName: 'WeapM416_C',
        distance: 12000,
      } as LogPlayerKillV2;

      const kill3 = {
        _D: '2024-01-01T10:00:25.000Z', // 10 seconds after kill2
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy3' },
        damageCauserName: 'WeapAK47_C',
        distance: 8000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [kill1, kill2, kill3],
        'kill-chain-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.killChains).toHaveLength(1);

      const killChain = playerAnalysis!.killChains[0];
      expect(killChain.kills).toHaveLength(3);
      expect(killChain.duration).toBe(25); // 25 seconds
      expect(killChain.weaponsUsed).toEqual(['M416', 'AKM']);
    });

    it('should break chains when time window exceeded', async () => {
      const kill1 = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapM416_C',
        distance: 10000,
      } as LogPlayerKillV2;

      const kill2 = {
        _D: '2024-01-01T10:00:35.000Z', // 35 seconds later (exceeds 30s window)
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy2' },
        damageCauserName: 'WeapM416_C',
        distance: 12000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [kill1, kill2],
        'broken-chain-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.killChains).toHaveLength(0); // No chains with 2+ kills
    });
  });

  describe('assist calculation', () => {
    it('should calculate damage-based assists', async () => {
      const damageEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapM416_C',
        damage: 50,
      } as LogPlayerTakeDamage;

      const killEvent = {
        _D: '2024-01-01T10:00:08.000Z', // 8 seconds later (within 10s window)
        _T: 'LogPlayerKillV2',
        killer: { name: 'Teammate1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [damageEvent, killEvent],
        'assist-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.calculatedAssists).toHaveLength(1);

      const assist = playerAnalysis!.calculatedAssists[0];
      expect(assist.assistingPlayer).toBe('TestPlayer1');
      expect(assist.killedPlayer).toBe('Enemy1');
      expect(assist.damageDealt).toBe(50);
      expect(assist.assistType).toBe('damage');
      expect(assist.weapon).toBe('M416');
    });

    it('should calculate knockdown-based assists', async () => {
      const knockdownEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerMakeGroggy',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapSCAR_C',
        distance: 12000,
      } as LogPlayerMakeGroggy;

      const killEvent = {
        _D: '2024-01-01T10:00:05.000Z', // 5 seconds later
        _T: 'LogPlayerKillV2',
        killer: { name: 'Teammate1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [knockdownEvent, killEvent],
        'knockdown-assist-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.calculatedAssists).toHaveLength(1);

      const assist = playerAnalysis!.calculatedAssists[0];
      expect(assist.assistType).toBe('knockdown');
      expect(assist.weapon).toBe('SCAR');
    });

    it('should not count assists outside time window', async () => {
      const damageEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapM416_C',
        damage: 50,
      } as LogPlayerTakeDamage;

      const killEvent = {
        _D: '2024-01-01T10:00:15.000Z', // 15 seconds later (exceeds 10s window)
        _T: 'LogPlayerKillV2',
        killer: { name: 'Teammate1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [damageEvent, killEvent],
        'no-assist-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.calculatedAssists).toHaveLength(0);
    });

    it('should not count assists below damage threshold', async () => {
      const damageEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapM416_C',
        damage: 15, // Below 20 damage threshold
      } as LogPlayerTakeDamage;

      const killEvent = {
        _D: '2024-01-01T10:00:05.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'Teammate1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [damageEvent, killEvent],
        'low-damage-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.calculatedAssists).toHaveLength(0);
    });
  });

  describe('statistical calculations', () => {
    it('should calculate K/D ratio correctly', async () => {
      const killEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000,
      } as LogPlayerKillV2;

      const deathEvent = {
        _D: '2024-01-01T10:00:30.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'Enemy2' },
        victim: { name: 'TestPlayer1' },
        damageCauserName: 'WeapM416_C',
        distance: 12000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [killEvent, deathEvent],
        'kd-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.kdRatio).toBe(1.0); // 1 kill, 1 death = 1.0 K/D
    });

    it('should calculate headshot percentage', async () => {
      const headshotKill = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        damageReason: 'HeadShot',
        distance: 15000,
      } as LogPlayerKillV2;

      const bodyKill = {
        _D: '2024-01-01T10:00:15.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'TestPlayer1' },
        victim: { name: 'Enemy2' },
        damageCauserName: 'WeapAK47_C',
        damageReason: 'NonSpecific',
        distance: 12000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [headshotKill, bodyKill],
        'headshot-match',
        new Date(),
        ['TestPlayer1']
      );

      const playerAnalysis = result.playerAnalyses.get('TestPlayer1');
      expect(playerAnalysis!.headshotPercentage).toBe(50); // 1 out of 2 kills = 50%
    });
  });

  describe('edge cases', () => {
    it('should handle player with no events', async () => {
      const result = await telemetryProcessor.processMatchTelemetry(
        [],
        'empty-player-match',
        new Date(),
        ['SilentPlayer']
      );

      const playerAnalysis = result.playerAnalyses.get('SilentPlayer');
      expect(playerAnalysis).toBeDefined();
      expect(playerAnalysis!.killEvents).toHaveLength(0);
      expect(playerAnalysis!.weaponStats).toHaveLength(0);
      expect(playerAnalysis!.calculatedAssists).toHaveLength(0);
      expect(playerAnalysis!.totalDamageDealt).toBe(0);
      expect(playerAnalysis!.kdRatio).toBe(0);
    });

    it('should handle multiple tracked players', async () => {
      const killEvent1 = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'Player1' },
        victim: { name: 'Enemy1' },
        damageCauserName: 'WeapAK47_C',
        distance: 15000,
      } as LogPlayerKillV2;

      const killEvent2 = {
        _D: '2024-01-01T10:00:05.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'Player2' },
        victim: { name: 'Enemy2' },
        damageCauserName: 'WeapM416_C',
        distance: 12000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [killEvent1, killEvent2],
        'multi-player-match',
        new Date(),
        ['Player1', 'Player2']
      );

      expect(result.playerAnalyses.size).toBe(2);

      const player1Analysis = result.playerAnalyses.get('Player1');
      const player2Analysis = result.playerAnalyses.get('Player2');

      expect(player1Analysis!.killEvents).toHaveLength(1);
      expect(player2Analysis!.killEvents).toHaveLength(1);
      expect(player1Analysis!.avgKillDistance).toBe(150);
      expect(player2Analysis!.avgKillDistance).toBe(120);
    });
  });

  describe('account ID matching and keying', () => {
    it('matches telemetry events by accountId even when display name differs in telemetry', async () => {
      const accountId = 'account.renamed-123';
      const enemyAccountId = 'account.enemy-456';

      const killEvent = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'OldTelemetryName', accountId },
        victim: { name: 'EnemyOldName', accountId: enemyAccountId },
        damageCauserName: 'WeapAK47_C',
        distance: 10000,
        damageReason: 'HeadShot',
      } as LogPlayerKillV2;

      const knockdownEvent = {
        _D: '2024-01-01T09:59:55.000Z',
        _T: 'LogPlayerMakeGroggy',
        attacker: { name: 'OldTelemetryName', accountId },
        victim: { name: 'EnemyOldName', accountId: enemyAccountId },
        damageCauserName: 'WeapAK47_C',
        distance: 10000,
      } as LogPlayerMakeGroggy;

      const damageDealtEvent = {
        _D: '2024-01-01T09:59:50.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'OldTelemetryName', accountId },
        victim: { name: 'EnemyOldName', accountId: enemyAccountId },
        damageCauserName: 'WeapAK47_C',
        damage: 65,
      } as LogPlayerTakeDamage;

      const damageTakenEvent = {
        _D: '2024-01-01T10:00:10.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'Enemy2', accountId: 'account.enemy-789' },
        victim: { name: 'OldTelemetryName', accountId },
        damageCauserName: 'WeapM416_C',
        damage: 40,
      } as LogPlayerTakeDamage;

      const reviveEvent = {
        _D: '2024-01-01T10:00:20.000Z',
        _T: 'LogPlayerRevive',
        reviver: { name: 'OldTelemetryName', accountId },
        victim: { name: 'Teammate1', accountId: 'account.teammate-1' },
      } as LogPlayerRevive;

      const fireCountEvent = {
        _D: '2024-01-01T10:00:02.000Z',
        _T: 'LogWeaponFireCount',
        character: { name: 'OldTelemetryName', accountId },
        weaponId: 'WeapAK47_C',
        fireCount: 20,
      } as LogWeaponFireCount;

      const assistDamageEvent = {
        _D: '2024-01-01T10:01:00.000Z',
        _T: 'LogPlayerTakeDamage',
        attacker: { name: 'OldTelemetryName', accountId },
        victim: { name: 'VictimNameA', accountId: 'account.victim-999' },
        damageCauserName: 'WeapM416_C',
        damage: 45,
      } as LogPlayerTakeDamage;

      const assistKillEvent = {
        _D: '2024-01-01T10:01:05.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'Teammate1', accountId: 'account.teammate-1' },
        victim: { name: 'VictimNameB', accountId: 'account.victim-999' },
        damageCauserName: 'WeapM416_C',
        distance: 5000,
      } as LogPlayerKillV2;

      const knockedDownEvent = {
        _D: '2024-01-01T10:02:00.000Z',
        _T: 'LogPlayerMakeGroggy',
        attacker: { name: 'Enemy2', accountId: 'account.enemy-789' },
        victim: { name: 'OldTelemetryName', accountId },
        damageCauserName: 'WeapM416_C',
        distance: 5000,
      } as LogPlayerMakeGroggy;

      const deathEvent = {
        _D: '2024-01-01T10:02:05.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'Enemy2', accountId: 'account.enemy-789' },
        victim: { name: 'OldTelemetryName', accountId },
        damageCauserName: 'WeapM416_C',
        distance: 5000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [
          killEvent,
          knockdownEvent,
          damageDealtEvent,
          damageTakenEvent,
          reviveEvent,
          fireCountEvent,
          assistDamageEvent,
          assistKillEvent,
          knockedDownEvent,
          deathEvent,
        ],
        'account-id-match',
        new Date('2024-01-01T09:50:00.000Z'),
        [{ name: 'CurrentDisplayName', accountId }]
      );

      expect(result.playerAnalyses.has(accountId)).toBe(true);
      expect(result.playerAnalyses.has('CurrentDisplayName')).toBe(false);

      const analysis = result.playerAnalyses.get(accountId)!;
      expect(analysis.playerName).toBe('CurrentDisplayName');
      expect(analysis.accountId).toBe(accountId);
      expect(analysis.killEvents).toHaveLength(1);
      expect(analysis.knockdownEvents).toHaveLength(1);
      expect(analysis.damageEvents).toHaveLength(2);
      expect(analysis.totalDamageDealt).toBe(110);
      expect(analysis.totalDamageTaken).toBe(40);
      expect(analysis.reviveEvents).toHaveLength(1);
      expect(analysis.knockedDownEvents).toHaveLength(1);
      expect(analysis.deathEvents).toHaveLength(1);
      expect(analysis.calculatedAssists).toHaveLength(1);
      expect(analysis.calculatedAssists[0]).toMatchObject({
        assistingPlayer: 'CurrentDisplayName',
        damageDealt: 45,
        assistType: 'damage',
      });
      expect(analysis.weaponStats.find((w) => w.weaponName === 'AKM')?.shotsFired).toBe(20);
    });

    it('does not match another account sharing the same display name when both accountIds are present', async () => {
      const imposterKill = {
        _D: '2024-01-01T10:00:00.000Z',
        _T: 'LogPlayerKillV2',
        killer: { name: 'SameName', accountId: 'account.other-player' },
        victim: { name: 'Enemy1', accountId: 'account.enemy-1' },
        damageCauserName: 'WeapAK47_C',
        distance: 10000,
      } as LogPlayerKillV2;

      const result = await telemetryProcessor.processMatchTelemetry(
        [imposterKill],
        'strict-account-id-match',
        new Date(),
        [{ name: 'SameName', accountId: 'account.real-player' }]
      );

      const analysis = result.playerAnalyses.get('account.real-player')!;
      expect(analysis.killEvents).toHaveLength(0);
    });
  });

  describe('special events', () => {
    const looter = { name: 'Looter', accountId: 'account.looter' };
    const start = new Date('2024-01-01T10:00:00Z');
    const pickup = (seconds: number, x: number, carePackageUniqueId?: number) => ({
      _T: 'LogItemPickupFromCarepackage',
      _D: new Date(start.getTime() + seconds * 1000).toISOString(),
      character: { ...looter, location: { x, y: 20000, z: 0 } },
      carePackageUniqueId,
    });

    it('keeps the earliest valid pickup even after missing, malformed or out-of-order times', async () => {
      const first = pickup(1, 10000, 7);
      const events = [
        { ...first, _D: undefined },
        { ...first, _D: 'invalid' },
        pickup(2, 10000, 7),
        first,
      ] as unknown as TelemetryEvent[];
      const result = await telemetryProcessor.processMatchTelemetry(events, 'match', start, [
        looter,
      ]);
      expect(result.playerAnalyses.get(looter.accountId)?.specialEvents).toEqual([first]);
    });

    it('groups nearby pickups without IDs but preserves distant, later and distinct crates', async () => {
      const first = pickup(1, 10000);
      const distant = pickup(3, 15000);
      const later = pickup(60, 10000);
      const crateA = pickup(90, 10000, 7);
      const crateB = pickup(91, 10000, 8);
      const events = [
        first,
        pickup(2, 10050),
        distant,
        later,
        crateA,
        crateB,
        pickup(92, 10000),
      ] as unknown as TelemetryEvent[];
      const result = await telemetryProcessor.processMatchTelemetry(events, 'match', start, [
        looter,
      ]);
      expect(result.playerAnalyses.get(looter.accountId)?.specialEvents).toEqual([
        first,
        distant,
        later,
        crateA,
        crateB,
      ]);
    });

    it('collects key uses, one entry per looted care package, and flare gun shots for the player', async () => {
      const player = { name: 'Looter', accountId: 'account.looter' };
      const other = { name: 'Other', accountId: 'account.other' };
      const events = [
        {
          _T: 'LogItemUse',
          _D: '2024-01-01T10:01:00.000Z',
          character: player,
          item: { itemId: 'Item_BTSecretRoom_Key_C' },
        },
        {
          _T: 'LogItemUse',
          _D: '2024-01-01T10:01:05.000Z',
          character: player,
          item: { itemId: 'Item_Heal_Bandage_C' },
        },
        {
          _T: 'LogItemUse',
          _D: '2024-01-01T10:01:10.000Z',
          character: other,
          item: { itemId: 'Item_Tiger_Key_C' },
        },
        {
          _T: 'LogItemPickupFromCarepackage',
          _D: '2024-01-01T10:10:00.000Z',
          character: player,
          carePackageUniqueId: 7,
          item: { itemId: 'Item_Weapon_AWM_C' },
        },
        {
          _T: 'LogItemPickupFromCarepackage',
          _D: '2024-01-01T10:10:01.000Z',
          character: player,
          carePackageUniqueId: 7,
          item: { itemId: 'Item_Ghillie_01_C' },
        },
        { _T: 'LogPlayerUseFlareGun', _D: '2024-01-01T10:12:00.000Z', attacker: player },
        { _T: 'LogPlayerUseFlareGun', _D: '2024-01-01T10:12:30.000Z', attacker: other },
      ] as unknown as TelemetryEvent[];

      const result = await telemetryProcessor.processMatchTelemetry(
        events,
        'special-match',
        new Date('2024-01-01T10:00:00.000Z'),
        [player]
      );

      const specialEvents = result.playerAnalyses.get('account.looter')!.specialEvents;
      expect(specialEvents.map((event) => event._T)).toEqual([
        'LogItemUse',
        'LogItemPickupFromCarepackage',
        'LogPlayerUseFlareGun',
      ]);
    });

    it('normalizes name-only actors for deduplication and ignores whitespace-only names', async () => {
      const events = [
        {
          _T: 'LogPlayerUseFlareGun',
          _D: '2024-01-01T10:01:00.000Z',
          attacker: { name: '   ' },
        },
        {
          _T: 'LogItemPickupFromCarepackage',
          _D: '2024-01-01T10:02:00.000Z',
          character: { name: 'Looter', location: { x: 10000, y: 20000, z: 0 } },
          carePackageUniqueId: 9,
        },
        {
          _T: 'LogItemPickupFromCarepackage',
          _D: '2024-01-01T10:02:01.000Z',
          character: { name: '  looter  ', location: { x: 10000, y: 20000, z: 0 } },
          carePackageUniqueId: 9,
        },
      ] as unknown as TelemetryEvent[];

      const result = await telemetryProcessor.processMatchTelemetry(events, 'name-norm', start, [
        'Looter',
      ]);

      expect(result.lobbySpecialEvents).toEqual([events[1]]);
      expect(result.playerAnalyses.get('Looter')?.specialEvents).toEqual([events[1]]);
    });
  });
});
