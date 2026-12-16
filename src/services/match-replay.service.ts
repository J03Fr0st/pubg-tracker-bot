import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AssetCatalog, TelemetryEvent } from '@j03fr0st/pubg-ts';
import type { MatchSummary } from '../types/match.types';
import { collectMapData } from './match-map.service';

let rendering = false;

const REPLAY_EVENT_TYPES = new Set([
  'LogMatchStart',
  'LogVehicleLeave',
  'LogGameStatePeriodic',
  'LogParachuteLanding',
  'LogCarePackageLand',
  'LogPlayerPosition',
  'LogItemPickup',
  'LogItemEquip',
  'LogHeal',
  'LogPlayerTakeDamage',
  'LogPlayerKill',
  'LogPlayerKillV2',
  'LogPlayerMakeGroggy',
  'LogPlayerRevive',
]);

function pickActor(actor: Record<string, unknown> | undefined) {
  if (!actor) return undefined;
  return {
    name: actor.name,
    teamId: actor.teamId,
    health: actor.health,
    location: actor.location,
  };
}

function compactReplayEvents(events: TelemetryEvent[]) {
  const compacted: Record<string, unknown>[] = [];
  for (const event of events) {
    if (!REPLAY_EVENT_TYPES.has(event._T)) continue;
    const raw = event as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = { _T: event._T, _D: event._D };
    if (raw.common) out.common = { isGame: (raw.common as { isGame?: number }).isGame };
    if (raw.character) out.character = pickActor(raw.character as Record<string, unknown>);
    if (raw.victim) out.victim = pickActor(raw.victim as Record<string, unknown>);
    if (raw.killer) out.killer = pickActor(raw.killer as Record<string, unknown>);
    if (raw.attacker) out.attacker = pickActor(raw.attacker as Record<string, unknown>);
    if (raw.reviver) out.reviver = pickActor(raw.reviver as Record<string, unknown>);
    if (raw.vehicle) {
      out.vehicle = { vehicleId: (raw.vehicle as { vehicleId?: string }).vehicleId };
    }
    if (raw.gameState) out.gameState = raw.gameState;
    if (raw.itemPackage) {
      out.itemPackage = { location: (raw.itemPackage as { location?: unknown }).location };
    }
    if (event._T === 'LogPlayerTakeDamage') {
      out.damage = raw.damage;
      out.damageTypeCategory = raw.damageTypeCategory;
    }
    compacted.push(out);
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
      const input = {
        name: map.name,
        width: map.widthCm / 100,
        routes: map.routes,
        players: summary.players.map((p) => p.name),
        mode: summary.gameMode,
        rank: summary.teamRank,
        events: compactReplayEvents(events),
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
      if (video.length && video.length + overview.length <= 10 * 1024 * 1024) return video;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    rendering = false;
  }
}
