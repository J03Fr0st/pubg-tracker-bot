import { AssetCatalog, type TelemetryEvent } from '@j03fr0st/pubg-ts';
import { compactReplayEvents } from '../../../src/services/match-replay.service';
import { makeMatchParticipantStats, makeMatchSummary } from '../../fixtures/match-summary.fixture';

const assets = new AssetCatalog();

function actor(name: string, teamId = 1, extra: Record<string, unknown> = {}) {
  return {
    name,
    accountId: `account.${name.toLowerCase()}`,
    teamId,
    health: 100,
    location: { x: 102000, y: 204000, z: 3456 },
    isDBNO: false,
    isInVehicle: false,
    ...extra,
  };
}

describe('match-replay.service', () => {
  describe('compactReplayEvents', () => {
    it('drops unneeded events, keeps core fields, strips z, and preserves DBNO/vehicle flags', () => {
      const events = [
        {
          _T: 'LogMatchStart',
          _D: '2026-12-16T11:00:00Z',
          characters: [{ character: actor('SquadA') }],
        },
        {
          _T: 'LogItemPickup',
          _D: '2026-12-16T11:01:00Z',
          character: actor('SquadA'),
          item: { itemId: 'Item_Ammo_556mm_C' },
        },
        {
          _T: 'LogPlayerPosition',
          _D: '2026-12-16T11:01:10Z',
          common: { isGame: 1 },
          character: actor('SquadA', 1, { isDBNO: true, isInVehicle: true }),
          vehicle: { vehicleId: 'Uaz_A_01_C', vehicleType: 'WheeledVehicle', healthPercent: 90 },
        },
        {
          _T: 'LogPlayerTakeDamage',
          _D: '2026-12-16T11:01:20Z',
          attacker: actor('SquadA'),
          victim: actor('Enemy1', 2),
          damage: 0,
          damageTypeCategory: 'Damage_Gun',
          damageCauserName: 'WeapHK416_C',
        },
        {
          _T: 'LogPlayerTakeDamage',
          _D: '2026-12-16T11:01:25Z',
          attackId: 77,
          attacker: actor('SquadA'),
          victim: actor('Enemy1', 2, { health: 80 }),
          damage: 41,
          damageTypeCategory: 'Damage_Gun',
          damageCauserName: 'WeapHK416_C',
        },
      ] as unknown as TelemetryEvent[];

      const result = compactReplayEvents(events, ['SquadA'], assets);
      expect(result).toHaveLength(3);

      expect(result[0]).toEqual({ _T: 'LogMatchStart', _D: '2026-12-16T11:00:00Z' });
      expect(result[1]).toEqual({
        _T: 'LogPlayerPosition',
        _D: '2026-12-16T11:01:10Z',
        common: { isGame: 1 },
        character: {
          name: 'SquadA',
          teamId: 1,
          health: 100,
          isDBNO: true,
          isInVehicle: true,
          location: { x: 102000, y: 204000 },
        },
        vehicle: { vehicleId: 'Uaz_A_01_C', vehicleType: 'WheeledVehicle' },
      });
      expect(result[2]).toEqual({
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-16T11:01:25Z',
        attackId: 77,
        attacker: {
          name: 'SquadA',
          teamId: 1,
          health: 100,
          isDBNO: false,
          isInVehicle: false,
          location: { x: 102000, y: 204000 },
        },
        victim: {
          name: 'Enemy1',
          teamId: 2,
          health: 80,
          isDBNO: false,
          isInVehicle: false,
          location: { x: 102000, y: 204000 },
        },
        damage: 41,
        damageTypeCategory: 'Damage_Gun',
        weaponName: 'M416',
      });
    });

    it('resolves kill and knock weapons across killerDamageInfo, finishDamageInfo, dBNODamageInfo, and fallback', () => {
      const events = [
        {
          _T: 'LogPlayerMakeGroggy',
          _D: '2026-12-16T11:02:00Z',
          attacker: actor('SquadA'),
          victim: actor('Enemy1', 2, { health: 0 }),
          damageTypeCategory: 'Damage_Gun',
          damageCauserName: 'WeapKar98k_C',
        },
        {
          _T: 'LogPlayerKillV2',
          _D: '2026-12-16T11:02:05Z',
          killer: actor('SquadA'),
          victim: actor('Enemy1', 2),
          killerDamageInfo: {
            damageCauserName: 'WeapM24_C',
            damageTypeCategory: 'Damage_Gun',
          },
        },
        {
          _T: 'LogPlayerKillV2',
          _D: '2026-12-16T11:02:10Z',
          killer: actor('SquadA'),
          victim: actor('Enemy2', 2),
          killerDamageInfo: { damageCauserName: 'None', damageTypeCategory: 'Damage_None' },
          finishDamageInfo: {
            damageCauserName: 'ProjGrenade_C',
            damageTypeCategory: 'Damage_Explosion_Grenade',
          },
        },
        {
          _T: 'LogPlayerKillV2',
          _D: '2026-12-16T11:02:15Z',
          killer: actor('SquadA'),
          victim: actor('Enemy3', 2),
          dBNODamageInfo: [
            {
              damageCauserName: 'ProjMolotov_DamageField_Direct_C',
              damageTypeCategory: 'Damage_Molotov',
            },
          ],
        },
        {
          _T: 'LogPlayerKillV2',
          _D: '2026-12-16T11:02:20Z',
          victim: actor('SquadB'),
          damageTypeCategory: 'Damage_BlueZone',
          damageCauserName: 'TslGameModeBase_BattleRoyaleBP_C',
        },
      ] as unknown as TelemetryEvent[];

      const result = compactReplayEvents(events, ['SquadA', 'SquadB'], assets);
      expect(result.map((e) => ({ T: e._T, weapon: e.weaponName }))).toEqual([
        { T: 'LogPlayerMakeGroggy', weapon: 'Kar98k' },
        { T: 'LogPlayerKillV2', weapon: 'M24' },
        { T: 'LogPlayerKillV2', weapon: 'Frag' },
        { T: 'LogPlayerKillV2', weapon: 'Molotov' },
        { T: 'LogPlayerKillV2', weapon: 'Bluezone' },
      ]);
    });

    it('keeps lobby heals and limits weapon, helmet and vest updates to squad players', () => {
      const events = [
        {
          _T: 'LogHeal',
          _D: '2026-12-16T11:03:00Z',
          character: actor('Enemy1', 2, { health: 40 }),
          healAmount: 15,
        },
        {
          _T: 'LogHeal',
          _D: '2026-12-16T11:03:05Z',
          character: actor('SquadA', 1, { health: 40 }),
          healAmount: 15,
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:10Z',
          character: actor('Enemy1', 2),
          item: { itemId: 'Item_Weapon_M24_C', category: 'Weapon', subCategory: 'Main' },
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:11Z',
          character: actor('SquadA'),
          item: { itemId: 'Item_Weapon_M24_C', category: 'Weapon', subCategory: 'Main' },
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:12Z',
          character: actor('SquadA'),
          item: { itemId: 'Item_Head_F_01_Lv2_C', category: 'Equipment', subCategory: 'Headgear' },
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:13Z',
          character: actor('SquadA'),
          item: { itemId: 'Item_Armor_C_01_Lv3_C', category: 'Equipment', subCategory: 'Vest' },
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:14Z',
          character: actor('SquadA'),
          item: { itemId: 'Item_Back_F_01_Lv2_C', category: 'Equipment', subCategory: 'Backpack' },
        },
        {
          _T: 'LogItemUnequip',
          _D: '2026-12-16T11:03:15Z',
          character: actor('SquadA'),
          item: { itemId: 'Item_Weapon_M24_C', category: 'Weapon', subCategory: 'Main' },
        },
        {
          _T: 'LogArmorDestroy',
          _D: '2026-12-16T11:03:20Z',
          victim: actor('Enemy1', 2),
          item: { itemId: 'Item_Head_F_01_Lv2_C', subCategory: 'Headgear' },
        },
        {
          _T: 'LogArmorDestroy',
          _D: '2026-12-16T11:03:21Z',
          victim: actor('SquadA'),
          item: { itemId: 'Item_Head_F_01_Lv2_C', subCategory: 'Headgear' },
        },
        {
          _T: 'LogArmorDestroy',
          _D: '2026-12-16T11:03:22Z',
          victim: actor('SquadA'),
          item: { itemId: 'Item_Armor_C_01_Lv3_C', subCategory: 'Vest' },
        },
      ] as unknown as TelemetryEvent[];

      const result = compactReplayEvents(events, ['SquadA'], assets);
      expect(result).toEqual([
        {
          _T: 'LogHeal',
          _D: '2026-12-16T11:03:00Z',
          character: expect.objectContaining({ name: 'Enemy1', health: 40 }),
          healAmount: 15,
        },
        {
          _T: 'LogHeal',
          _D: '2026-12-16T11:03:05Z',
          character: {
            name: 'SquadA',
            teamId: 1,
            health: 40,
            isDBNO: false,
            isInVehicle: false,
            location: { x: 102000, y: 204000 },
          },
          healAmount: 15,
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:11Z',
          character: { name: 'SquadA' },
          gear: { slot: 'weapon', itemId: 'Item_Weapon_M24_C', name: 'M24' },
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:12Z',
          character: { name: 'SquadA' },
          gear: { slot: 'helmet', level: 2 },
        },
        {
          _T: 'LogItemEquip',
          _D: '2026-12-16T11:03:13Z',
          character: { name: 'SquadA' },
          gear: { slot: 'vest', level: 3 },
        },
        {
          _T: 'LogItemUnequip',
          _D: '2026-12-16T11:03:15Z',
          character: { name: 'SquadA' },
          gear: { slot: 'weapon', itemId: 'Item_Weapon_M24_C', name: 'M24' },
        },
        {
          _T: 'LogArmorDestroy',
          _D: '2026-12-16T11:03:21Z',
          victim: { name: 'SquadA' },
          slot: 'helmet',
        },
        {
          _T: 'LogArmorDestroy',
          _D: '2026-12-16T11:03:22Z',
          victim: { name: 'SquadA' },
          slot: 'vest',
        },
      ]);
    });

    it('classifies throwables, filters aircraft from VehicleRide, keeps aircraft VehicleLeave, and keeps CarePackageSpawn & redZone', () => {
      const events = [
        {
          _T: 'LogPlayerUseThrowable',
          _D: '2026-12-16T11:04:00Z',
          attackId: 10,
          attacker: actor('SquadA'),
          weapon: { itemId: 'Item_Weapon_SmokeBomb_C' },
        },
        {
          _T: 'LogPlayerUseThrowable',
          _D: '2026-12-16T11:04:01Z',
          attackId: 11,
          attacker: actor('SquadA'),
          weapon: { itemId: 'Item_Weapon_Grenade_C' },
        },
        {
          _T: 'LogPlayerUseThrowable',
          _D: '2026-12-16T11:04:02Z',
          attackId: 12,
          attacker: actor('SquadA'),
          weapon: { itemId: 'Item_Weapon_Molotov_C' },
        },
        {
          _T: 'LogPlayerUseThrowable',
          _D: '2026-12-16T11:04:03Z',
          attackId: 13,
          attacker: actor('SquadA'),
          weapon: { itemId: 'Item_Weapon_FlashBang_C' },
        },
        {
          _T: 'LogPlayerUseThrowable',
          _D: '2026-12-16T11:04:04Z',
          attackId: 14,
          attacker: actor('SquadA'),
          weapon: { itemId: 'Item_Weapon_BluezoneGrenade_C' },
        },
        {
          _T: 'LogVehicleRide',
          _D: '2026-12-16T11:04:10Z',
          character: actor('SquadA'),
          vehicle: { vehicleId: 'DummyTransportAircraft_C', vehicleType: 'TransportAircraft' },
        },
        {
          _T: 'LogVehicleRide',
          _D: '2026-12-16T11:04:11Z',
          character: actor('SquadA'),
          vehicle: { vehicleId: 'ParachutePlayer_C', vehicleType: 'Parachute' },
        },
        {
          _T: 'LogVehicleRide',
          _D: '2026-12-16T11:04:12Z',
          character: actor('SquadA'),
          vehicle: { vehicleId: 'Dacia_A_01_v2_C', vehicleType: 'WheeledVehicle' },
        },
        {
          _T: 'LogVehicleLeave',
          _D: '2026-12-16T11:04:13Z',
          character: actor('SquadA'),
          vehicle: { vehicleId: 'DummyTransportAircraft_C', vehicleType: 'TransportAircraft' },
        },
        {
          _T: 'LogCarePackageSpawn',
          _D: '2026-12-16T11:04:20Z',
          itemPackage: { location: { x: 300000, y: 400000, z: 30000 } },
        },
        {
          _T: 'LogGameStatePeriodic',
          _D: '2026-12-16T11:04:30Z',
          common: { isGame: 2 },
          gameState: {
            safetyZonePosition: { x: 400000, y: 400000, z: 0 },
            safetyZoneRadius: 250000,
            poisonGasWarningPosition: { x: 410000, y: 410000, z: 0 },
            poisonGasWarningRadius: 120000,
            redZonePosition: { x: 350000, y: 350000, z: 0 },
            redZoneRadius: 50000,
            blackZonePosition: { x: 0, y: 0, z: 0 },
            blackZoneRadius: 0,
            numAlivePlayers: 42,
            elapsedTime: 300,
          },
        },
      ] as unknown as TelemetryEvent[];

      const result = compactReplayEvents(events, ['SquadA'], assets);
      expect(
        result.filter((e) => e._T === 'LogPlayerUseThrowable').map((e) => e.throwableKind)
      ).toEqual(['smoke', 'frag', 'molotov', 'flash', 'bz']);
      expect(result.filter((e) => e._T === 'LogVehicleRide')).toEqual([
        {
          _T: 'LogVehicleRide',
          _D: '2026-12-16T11:04:12Z',
          character: {
            name: 'SquadA',
            teamId: 1,
            health: 100,
            isDBNO: false,
            isInVehicle: false,
            location: { x: 102000, y: 204000 },
          },
          vehicle: {
            vehicleId: 'Dacia_A_01_v2_C',
            vehicleType: 'WheeledVehicle',
            name: 'Dacia 1300',
          },
        },
      ]);
      expect(result.filter((e) => e._T === 'LogVehicleLeave')).toHaveLength(1);
      expect(result.find((e) => e._T === 'LogCarePackageSpawn')).toEqual({
        _T: 'LogCarePackageSpawn',
        _D: '2026-12-16T11:04:20Z',
        itemPackage: { location: { x: 300000, y: 400000 } },
      });
      const gs = result.find((e) => e._T === 'LogGameStatePeriodic')?.gameState as Record<
        string,
        unknown
      >;
      expect(gs.redZonePosition).toEqual({ x: 350000, y: 350000, z: 0 });
      expect(gs.redZoneRadius).toBe(50000);
      expect(gs.elapsedTime).toBeUndefined();
    });
  });

  describe('renderMatchReplay', () => {
    it('returns the video up to 10 MiB independently of the overview PNG size and rejects over 10 MiB', async () => {
      const underCap = Buffer.alloc(9 * 1024 * 1024);
      const overCap = Buffer.alloc(10 * 1024 * 1024 + 1);
      const overview = Buffer.alloc(2 * 1024 * 1024);

      const readFileMock = jest.fn().mockResolvedValueOnce(underCap).mockResolvedValueOnce(overCap);
      const execFileMock = jest.fn(
        (
          _file: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
        ) => cb(null, { stdout: '', stderr: '' })
      );

      jest.resetModules();
      jest.doMock('node:child_process', () => ({ execFile: execFileMock }));
      jest.doMock('node:fs/promises', () => ({
        mkdtemp: jest.fn().mockResolvedValue('/tmp/match-replay-test'),
        writeFile: jest.fn().mockResolvedValue(undefined),
        readFile: readFileMock,
        rm: jest.fn().mockResolvedValue(undefined),
      }));

      const { renderMatchReplay: isolatedRender } = await import(
        '../../../src/services/match-replay.service'
      );

      const summary = makeMatchSummary({
        matchId: 'match-replay-cap-test',
        gameMode: 'squad-fpp',
        mapName: 'Baltic_Main',
        players: [{ name: 'SquadA', pubgId: 'account.squada', stats: makeMatchParticipantStats() }],
      });
      const events = [
        {
          _T: 'LogParachuteLanding',
          _D: '2026-12-16T11:01:00Z',
          common: { isGame: 0.5 },
          character: actor('SquadA'),
        },
      ] as unknown as TelemetryEvent[];

      const first = await isolatedRender(summary, events, assets, overview);
      expect(first).toBe(underCap);

      const second = await isolatedRender(summary, events, assets, overview);
      expect(second).toBeUndefined();
    });
  });
});
