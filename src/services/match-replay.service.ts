import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AssetCatalog, FlexibleDamageInfo, TelemetryEvent } from '@j03fr0st/pubg-ts';
import type { MatchSummary } from '../types/match.types';
import { DamageInfoUtils } from '../utils/damage-info.util';
import { collectMapData } from './match-map.service';

let rendering = false;

const MAX_DISCORD_REPLAY_BYTES = 10 * 1024 * 1024;

const REPLAY_EVENT_TYPES = new Set([
  'LogMatchStart',
  'LogGameStatePeriodic',
  'LogPlayerPosition',
  'LogParachuteLanding',
  'LogCarePackageSpawn',
  'LogCarePackageLand',
  'LogVehicleRide',
  'LogVehicleLeave',
  'LogHeal',
  'LogItemEquip',
  'LogItemUnequip',
  'LogArmorDestroy',
  'LogPlayerUseThrowable',
  'LogPlayerTakeDamage',
  'LogPlayerKill',
  'LogPlayerKillV2',
  'LogPlayerMakeGroggy',
  'LogPlayerRevive',
]);

type ReplayAssetCatalog = Pick<
  AssetCatalog,
  'getDamageCauserName' | 'getItemName' | 'getVehicleName'
>;

type ThrowableKind = 'smoke' | 'frag' | 'molotov' | 'flash' | 'bz';

type GearSlot =
  | { slot: 'weapon'; itemId: string; name: string }
  | { slot: 'helmet' | 'vest'; level: number };

function pickPoint(point: unknown) {
  if (!point || typeof point !== 'object') return undefined;
  const { x, y } = point as { x?: unknown; y?: unknown };
  if (typeof x !== 'number' || typeof y !== 'number') return undefined;
  return { x, y };
}

function pickActor(actor: Record<string, unknown> | undefined) {
  if (!actor) return undefined;
  const out: Record<string, unknown> = {
    name: actor.name,
    teamId: actor.teamId,
    health: actor.health,
  };
  if (typeof actor.isDBNO === 'boolean') out.isDBNO = actor.isDBNO;
  if (typeof actor.isInVehicle === 'boolean') out.isInVehicle = actor.isInVehicle;
  const location = pickPoint(actor.location);
  if (location) out.location = location;
  return out;
}

function isTransportOrParachute(vehicle: Record<string, unknown> | undefined) {
  if (!vehicle) return false;
  const vehicleType = typeof vehicle.vehicleType === 'string' ? vehicle.vehicleType : '';
  const vehicleId = typeof vehicle.vehicleId === 'string' ? vehicle.vehicleId : '';
  return (
    vehicleType === 'TransportAircraft' ||
    vehicleType === 'Parachute' ||
    /TransportAircraft|Parachute/i.test(vehicleId)
  );
}

function isUsableCauser(causerId: unknown): causerId is string {
  return (
    typeof causerId === 'string' &&
    causerId.length > 0 &&
    causerId !== 'None' &&
    !/^Player(?:Female|Male)_A_C$/i.test(causerId)
  );
}

function resolveWeaponName(
  causerId: unknown,
  assets: Pick<AssetCatalog, 'getDamageCauserName'>,
  damageTypeCategory?: unknown
): string | undefined {
  if (
    causerId === 'TslGameModeBase_BattleRoyaleBP_C' ||
    (damageTypeCategory === 'Damage_BlueZone' && !isUsableCauser(causerId))
  ) {
    return 'Bluezone';
  }
  if (!isUsableCauser(causerId)) return undefined;
  const resolved = assets.getDamageCauserName(causerId);
  if (resolved === 'Molotov Cocktail Fire Field' || resolved === 'Molotov Cocktail') {
    return 'Molotov';
  }
  if (resolved === 'Molotov Fire Damage' || resolved === 'Molotov Fire') {
    return 'Molotov';
  }
  if (resolved === 'Frag Grenade') return 'Frag';
  if (resolved === 'Bluezone Grenade') return 'BZ Grenade';
  if (resolved === 'Panzerfaust Projectile') return 'Panzerfaust';
  return resolved;
}

function extractKillDamageInfo(raw: Record<string, unknown>) {
  const candidates = [raw.killerDamageInfo, raw.finishDamageInfo, raw.dBNODamageInfo];
  let fallback: { damageCauserName?: string; damageTypeCategory?: string } | undefined;

  for (const candidate of candidates) {
    const info = DamageInfoUtils.getFirst(candidate as FlexibleDamageInfo | undefined);
    if (!info) continue;
    fallback ??= info;
    if (isUsableCauser(info.damageCauserName)) return info;
  }

  if (fallback) return fallback;
  return {
    damageCauserName: typeof raw.damageCauserName === 'string' ? raw.damageCauserName : undefined,
    damageTypeCategory:
      typeof raw.damageTypeCategory === 'string' ? raw.damageTypeCategory : undefined,
  };
}

function classifyThrowable(itemId: string): ThrowableKind | undefined {
  if (/BluezoneGrenade/i.test(itemId)) return 'bz';
  if (/SmokeBomb|M79/i.test(itemId)) return 'smoke';
  if (/Grenade/i.test(itemId)) return 'frag';
  if (/Molotov/i.test(itemId)) return 'molotov';
  if (/FlashBang/i.test(itemId)) return 'flash';
  return undefined;
}

function parseArmorLevel(itemId: string): number {
  const match = /Lv([123])/i.exec(itemId);
  return match ? Number(match[1]) : 0;
}

function parseEquipmentSlot(
  item: { itemId?: string; category?: string; subCategory?: string } | undefined,
  assets: Pick<AssetCatalog, 'getItemName'>
): GearSlot | undefined {
  if (!item?.itemId) return undefined;
  if (item.category === 'Weapon' && item.subCategory === 'Main') {
    return { slot: 'weapon', itemId: item.itemId, name: assets.getItemName(item.itemId) };
  }
  if (item.category === 'Equipment' && item.subCategory === 'Headgear') {
    return { slot: 'helmet', level: parseArmorLevel(item.itemId) };
  }
  if (item.category === 'Equipment' && item.subCategory === 'Vest') {
    return { slot: 'vest', level: parseArmorLevel(item.itemId) };
  }
  return undefined;
}

function compactGameState(gameState: Record<string, unknown>) {
  return {
    safetyZonePosition: gameState.safetyZonePosition,
    safetyZoneRadius: gameState.safetyZoneRadius,
    poisonGasWarningPosition: gameState.poisonGasWarningPosition,
    poisonGasWarningRadius: gameState.poisonGasWarningRadius,
    redZonePosition: gameState.redZonePosition,
    redZoneRadius: gameState.redZoneRadius,
    blackZonePosition: gameState.blackZonePosition,
    blackZoneRadius: gameState.blackZoneRadius,
    numAlivePlayers: gameState.numAlivePlayers,
  };
}

export function compactReplayEvents(
  events: TelemetryEvent[],
  squadNames: Iterable<string>,
  assets: ReplayAssetCatalog
) {
  const squadSet = new Set(squadNames);
  const compacted: Record<string, unknown>[] = [];

  for (const event of events) {
    if (!REPLAY_EVENT_TYPES.has(event._T)) continue;
    const raw = event as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = { _T: event._T, _D: event._D };
    const character = raw.character as Record<string, unknown> | undefined;
    const victim = raw.victim as Record<string, unknown> | undefined;
    const killer = raw.killer as Record<string, unknown> | undefined;
    const attacker = raw.attacker as Record<string, unknown> | undefined;
    const reviver = raw.reviver as Record<string, unknown> | undefined;
    const vehicle = raw.vehicle as Record<string, unknown> | undefined;

    switch (event._T) {
      case 'LogMatchStart':
        compacted.push(out);
        break;
      case 'LogGameStatePeriodic': {
        if (raw.common) out.common = { isGame: (raw.common as { isGame?: number }).isGame };
        if (raw.gameState && typeof raw.gameState === 'object') {
          out.gameState = compactGameState(raw.gameState as Record<string, unknown>);
        }
        compacted.push(out);
        break;
      }
      case 'LogPlayerPosition': {
        if (raw.common) out.common = { isGame: (raw.common as { isGame?: number }).isGame };
        if (character) out.character = pickActor(character);
        if (vehicle) {
          out.vehicle = { vehicleId: vehicle.vehicleId, vehicleType: vehicle.vehicleType };
        }
        compacted.push(out);
        break;
      }
      case 'LogParachuteLanding': {
        if (raw.common) out.common = { isGame: (raw.common as { isGame?: number }).isGame };
        if (character) out.character = pickActor(character);
        compacted.push(out);
        break;
      }
      case 'LogVehicleRide': {
        if (isTransportOrParachute(vehicle)) break;
        if (character) out.character = pickActor(character);
        if (vehicle) {
          const vehicleId = typeof vehicle.vehicleId === 'string' ? vehicle.vehicleId : undefined;
          out.vehicle = {
            vehicleId,
            vehicleType: vehicle.vehicleType,
            name: vehicleId ? assets.getVehicleName(vehicleId) : undefined,
          };
        }
        compacted.push(out);
        break;
      }
      case 'LogVehicleLeave': {
        if (character) out.character = pickActor(character);
        if (vehicle) {
          out.vehicle = { vehicleId: vehicle.vehicleId, vehicleType: vehicle.vehicleType };
        }
        compacted.push(out);
        break;
      }
      case 'LogCarePackageSpawn':
      case 'LogCarePackageLand': {
        const itemPackage = raw.itemPackage as { location?: unknown } | undefined;
        const location = pickPoint(itemPackage?.location);
        if (location) out.itemPackage = { location };
        compacted.push(out);
        break;
      }
      case 'LogPlayerTakeDamage': {
        const damage = Number(raw.damage);
        if (!(damage > 0)) break;
        if (attacker) out.attacker = pickActor(attacker);
        if (victim) out.victim = pickActor(victim);
        out.damage = damage;
        out.damageTypeCategory = raw.damageTypeCategory;
        if (raw.attackId !== undefined) out.attackId = raw.attackId;
        const weaponName = resolveWeaponName(raw.damageCauserName, assets, raw.damageTypeCategory);
        if (weaponName) out.weaponName = weaponName;
        compacted.push(out);
        break;
      }
      case 'LogPlayerMakeGroggy': {
        if (attacker) out.attacker = pickActor(attacker);
        if (victim) out.victim = pickActor(victim);
        const groggyInfo = DamageInfoUtils.getFirst(
          raw.groggyDamage as FlexibleDamageInfo | undefined
        );
        const damageTypeCategory = raw.damageTypeCategory ?? groggyInfo?.damageTypeCategory;
        if (damageTypeCategory) out.damageTypeCategory = damageTypeCategory;
        const weaponName = resolveWeaponName(
          raw.damageCauserName ?? groggyInfo?.damageCauserName,
          assets,
          damageTypeCategory
        );
        if (weaponName) out.weaponName = weaponName;
        compacted.push(out);
        break;
      }
      case 'LogPlayerRevive': {
        if (reviver) out.reviver = pickActor(reviver);
        if (victim) out.victim = pickActor(victim);
        compacted.push(out);
        break;
      }
      case 'LogPlayerKill':
      case 'LogPlayerKillV2': {
        if (killer) out.killer = pickActor(killer);
        if (victim) out.victim = pickActor(victim);
        const killInfo = extractKillDamageInfo(raw);
        if (killInfo.damageTypeCategory) out.damageTypeCategory = killInfo.damageTypeCategory;
        const weaponName = resolveWeaponName(
          killInfo.damageCauserName,
          assets,
          killInfo.damageTypeCategory
        );
        if (weaponName) out.weaponName = weaponName;
        compacted.push(out);
        break;
      }
      case 'LogPlayerUseThrowable': {
        const weapon = raw.weapon as { itemId?: string } | undefined;
        const itemId = weapon?.itemId;
        if (!itemId) break;
        const throwableKind = classifyThrowable(itemId);
        if (!throwableKind) break;
        if (attacker) out.attacker = pickActor(attacker);
        if (raw.attackId !== undefined) out.attackId = raw.attackId;
        out.throwableKind = throwableKind;
        out.weaponName = assets.getItemName(itemId);
        compacted.push(out);
        break;
      }
      case 'LogHeal': {
        if (!character?.name) break;
        out.character = pickActor(character);
        out.healAmount = raw.healAmount;
        compacted.push(out);
        break;
      }
      case 'LogItemEquip':
      case 'LogItemUnequip': {
        const name = typeof character?.name === 'string' ? character.name : '';
        if (!squadSet.has(name)) break;
        const gear = parseEquipmentSlot(
          raw.item as { itemId?: string; category?: string; subCategory?: string } | undefined,
          assets
        );
        if (!gear) break;
        out.character = { name };
        out.gear = gear;
        compacted.push(out);
        break;
      }
      case 'LogArmorDestroy': {
        const name = typeof victim?.name === 'string' ? victim.name : '';
        if (!squadSet.has(name)) break;
        const item = raw.item as { itemId?: string; subCategory?: string } | undefined;
        const itemId = item?.itemId ?? '';
        const slot =
          item?.subCategory === 'Headgear' || /Head/i.test(itemId)
            ? 'helmet'
            : item?.subCategory === 'Vest' || /Armor/i.test(itemId)
              ? 'vest'
              : undefined;
        if (!slot) break;
        out.victim = { name };
        out.slot = slot;
        compacted.push(out);
        break;
      }
    }
  }

  return compacted;
}

export async function renderMatchReplay(
  summary: MatchSummary,
  events: TelemetryEvent[],
  assets: AssetCatalog,
  overview: Buffer
): Promise<Buffer | undefined> {
  if (rendering || !summary.players.length || summary.players.length > 4) return;
  const map = collectMapData(summary, events, assets);
  if (!map || !/^[a-zA-Z0-9_-]+$/.test(map.name)) return;
  rendering = true;
  try {
    const dir = await mkdtemp(join(tmpdir(), 'match-replay-'));
    try {
      const players = summary.players.map((p) => p.name);
      const input = {
        name: map.name,
        width: map.widthCm / 100,
        routes: map.routes,
        players,
        mode: summary.gameMode,
        rank: summary.teamRank,
        events: compactReplayEvents(events, players, assets),
      };
      await writeFile(join(dir, 'match.json'), JSON.stringify(input));
      await writeFile(join(dir, 'overview.png'), overview);
      try {
        await promisify(execFile)(
          process.platform === 'win32' ? 'python' : 'python3',
          ['scripts/render-replay.py', dir],
          { timeout: 180000 }
        );
      } catch (err) {
        const execErr = err as Error & { stderr?: string; killed?: boolean; signal?: string };
        const details =
          execErr.stderr?.trim() ||
          (execErr.killed ? `timed out (${execErr.signal ?? 'SIGTERM'})` : execErr.message);
        throw new Error(details);
      }
      const video = await readFile(join(dir, 'replay.mp4'));
      if (video.length && video.length <= MAX_DISCORD_REPLAY_BYTES) return video;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    rendering = false;
  }
}
