import type {
  LogItemPickupFromCarepackage,
  LogItemUse,
  LogPlayerUseFlareGun,
  TelemetryEvent,
} from '@j03fr0st/pubg-ts';
import type { SpecialEvent } from '../types/analytics-results.types';

/** Secret room / basement keys and key cards, e.g. Item_BTSecretRoom_Key_C, Item_Secuity_KeyCard_C. */
const KEY_ITEM_PATTERN = /_Key(Card)?_C$/;
const PICKUP_WINDOW_MS = 10_000;
const PICKUP_RADIUS_CM = 300;

export function specialEventActor(event: SpecialEvent) {
  return event._T === 'LogPlayerUseFlareGun'
    ? (event as LogPlayerUseFlareGun).attacker
    : event.character;
}

interface LootedCrate {
  id: number | undefined;
  time: number;
  location: { x: number; y: number } | undefined;
}

export function collectSpecialEvents(telemetryData: TelemetryEvent[]): SpecialEvent[] {
  const specialEvents = telemetryData
    .filter(
      (e): e is SpecialEvent =>
        (e._T === 'LogItemUse' && KEY_ITEM_PATTERN.test((e as LogItemUse).item?.itemId ?? '')) ||
        e._T === 'LogItemPickupFromCarepackage' ||
        e._T === 'LogPlayerUseFlareGun'
    )
    .filter((event) => event._D && Number.isFinite(Date.parse(event._D)))
    .sort((a, b) => Date.parse(a._D!) - Date.parse(b._D!));

  const cratesByPlayer = new Map<string, LootedCrate[]>();
  return specialEvents.filter((event) => {
    const actor = specialEventActor(event);
    const player = actor?.accountId || actor?.name?.trim().toLowerCase();
    if (!player) return false;
    if (event._T !== 'LogItemPickupFromCarepackage') return true;

    let lootedCrates = cratesByPlayer.get(player);
    if (!lootedCrates) {
      lootedCrates = [];
      cratesByPlayer.set(player, lootedCrates);
    }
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
        Math.hypot(location.x - crate.location.x, location.y - crate.location.y) <= PICKUP_RADIUS_CM
    );
    if (nearby) {
      nearby.id ??= id;
      return false;
    }
    lootedCrates.push({ id, time, location });
    return true;
  });
}
