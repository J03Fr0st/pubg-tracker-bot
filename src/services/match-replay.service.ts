import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AssetCatalog, TelemetryEvent } from '@j03fr0st/pubg-ts';
import type { MatchSummary } from '../types/match.types';
import { collectMapData } from './match-map.service';

let rendering = false;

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
        events,
      };
      await writeFile(join(dir, 'match.json'), JSON.stringify(input));
      await writeFile(join(dir, 'overview.png'), overview);
      await promisify(execFile)(
        process.platform === 'win32' ? 'python' : 'python3',
        ['scripts/render-replay.py', dir],
        { timeout: 120000 }
      );
      const video = await readFile(join(dir, 'replay.mp4'));
      if (video.length && video.length + overview.length <= 10 * 1024 * 1024) return video;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    rendering = false;
  }
}
