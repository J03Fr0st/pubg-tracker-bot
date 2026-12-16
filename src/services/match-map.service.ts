import type {
  AssetCatalog,
  Character,
  GameState,
  TelemetryEvent,
  Vehicle,
} from '@j03fr0st/pubg-ts';
import sharp from 'sharp';
import type { MatchSummary } from '../types/match.types';

type MapCatalog = Pick<AssetCatalog, 'getMapDimensions' | 'getMapName'>;

interface Point {
  x: number;
  y: number;
}
interface MapEvent extends TelemetryEvent {
  gameState?: GameState;
  character?: Character;
  vehicle?: Vehicle;
  itemPackage?: { location?: Point };
  killer?: Character;
  victim?: Character;
}

const size = 1024;
const trailColors = ['#39ebff', '#ff89de', '#ffb443', '#aaff60'];
interface Zone {
  center: Point;
  radius: number;
  phase: number;
}
const icons = {
  Drop: '<circle r="10" fill="#42efff"/>',
  Crate:
    '<rect x="-10" y="-10" width="20" height="20" fill="#ffcc48"/><path d="M0 -10V10M-10 0H10"/>',
  Kill: '<path d="M0 -14L12 0L0 14L-12 0Z" fill="#bcff66"/>',
  Death:
    '<path d="M-9 -9L9 9M-9 9L9 -9" stroke-width="10"/><path d="M-9 -9L9 9M-9 9L9 -9" stroke="#ff526d" stroke-width="5"/>',
};
type Marker = keyof typeof icons;

export function collectMapData(
  summary: Pick<MatchSummary, 'mapName' | 'players'>,
  events: MapEvent[],
  assets: MapCatalog
) {
  const dimensions = assets.getMapDimensions(summary.mapName);
  if (!dimensions || summary.mapName === 'Range_Main') return;
  const name = summary.mapName === 'Baltic_Main' ? 'Erangel' : assets.getMapName(summary.mapName);
  const { widthCm, heightCm } = dimensions;
  const players = new Set(summary.players.map((player) => player.pubgId));
  const drops = new Map<string, Point>();
  const markers: { kind: Marker; point: Point }[] = [];
  const flights = new Map<number, Point[]>();
  const zones = new Map<number, Zone>();
  const segments = new Map<string, Point[][]>();
  const dead = new Set<string>();
  function recordPosition(id: string, point: Point, landing = false) {
    const tracks = segments.get(id) ?? [];
    if (landing || !tracks.length) tracks.push([]);
    const track = tracks[tracks.length - 1];
    const last = track[track.length - 1];
    if (!last || Math.hypot(point.x - last.x, point.y - last.y) >= 1) track.push(point);
    segments.set(id, tracks);
  }
  function project(location?: Point) {
    if (!location) return;
    const { x, y } = location;
    if (
      !(
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        x >= 0 &&
        y >= 0 &&
        x <= widthCm &&
        y <= heightCm &&
        x + y > 0
      )
    )
      return;
    return { x: (x * size) / widthCm, y: (y * size) / heightCm };
  }
  for (const event of events) {
    const { character, vehicle } = event;
    switch (event._T) {
      case 'LogGameStatePeriodic': {
        const state = event.gameState;
        const phase = Math.floor(event.common?.isGame);
        if (!state || !(phase >= 1) || zones.has(phase)) break;
        // The warning circle is the next white zone. The current boundary moves during shrink.
        const center = project(state.poisonGasWarningPosition);
        const radius = state.poisonGasWarningRadius;
        if (center && radius > 0 && radius <= widthCm) {
          zones.set(phase, { center, radius: (radius * size) / widthCm, phase });
        }
        break;
      }
      case 'LogVehicleLeave':
      case 'LogPlayerPosition': {
        const point = project(character?.location);
        if (!point || !character) break;
        if (
          !vehicle ||
          !(
            vehicle.vehicleType === 'TransportAircraft' ||
            /^(Dummy)?TransportAircraft/i.test(vehicle.vehicleId)
          )
        ) {
          const id = character.accountId;
          if (
            event._T === 'LogPlayerPosition' &&
            players.has(id) &&
            !dead.has(id) &&
            (segments.has(id) || event.common?.isGame >= 1)
          ) {
            recordPosition(id, point);
          }
          break;
        }
        const id = vehicle.vehicleUniqueId;
        const route = flights.get(id) ?? [];
        route.push(point);
        flights.set(id, route);
        break;
      }
      case 'LogParachuteLanding': {
        const point = project(character?.location);
        if (!point || !character?.accountId) break;
        if (players.has(character.accountId)) {
          dead.delete(character.accountId);
          recordPosition(character.accountId, point, true);
        }
        if (drops.has(character.accountId) || event.common?.isGame >= 2) break;
        drops.set(character.accountId, point);
        if (players.has(character.accountId)) markers.push({ kind: 'Drop', point });
        break;
      }
      case 'LogCarePackageLand': {
        const point = project(event.itemPackage?.location);
        if (point) markers.push({ kind: 'Crate', point });
        break;
      }
      case 'LogPlayerKill':
      case 'LogPlayerKillV2': {
        const point = project(event.victim?.location);
        if (!event.victim) break;
        const id = event.victim.accountId;
        if (players.has(id)) {
          dead.add(id);
          if (!point) break;
          if (segments.has(id)) recordPosition(id, point);
          markers.push({ kind: 'Death', point });
        } else if (point && event.killer && players.has(event.killer.accountId))
          markers.push({ kind: 'Kill', point });
        break;
      }
    }
  }
  const routes = [];
  for (const points of flights.values()) {
    const start = points[0];
    const end = points[points.length - 1];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 30) continue;
    routes.push({ start, angle: (Math.atan2(dy, dx) * 180) / Math.PI, distance });
  }
  const trails = summary.players.flatMap((player, index) => {
    const tracks = segments.get(player.pubgId)?.filter((track) => track.length > 1);
    if (!tracks?.length) return [];
    return [{ name: player.name, color: trailColors[index % trailColors.length], tracks }];
  });
  if (drops.size || markers.length || routes.length || zones.size || trails.length)
    return {
      name,
      widthCm,
      drops,
      markers,
      routes,
      trails,
      zones: [...zones.values()].sort((a, b) => a.phase - b.phase),
    };
}

// Accumulate overlapping Gaussian kernels before mapping density to colour.
function heatmap(points: Iterable<Point>) {
  const density = new Float32Array(size * size);
  const radius = 46;
  for (const point of points) {
    const cx = Math.round(point.x);
    const cy = Math.round(point.y);
    for (let y = Math.max(0, cy - radius); y < Math.min(size, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x < Math.min(size, cx + radius); x++) {
        density[y * size + x] += Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 480);
      }
    }
  }
  const pixels = Buffer.alloc(size * size * 4);
  density.forEach((value, i) => {
    if (value < 0.025) return;
    pixels[i * 4] = 255;
    pixels[i * 4 + 1] = Math.max(35, 235 - 55 * value);
    pixels[i * 4 + 2] = 24;
    pixels[i * 4 + 3] = Math.min(217, value * 160);
  });
  return { input: pixels, raw: { width: size, height: size, channels: 4 as const } };
}

export async function renderMatchMap(
  summary: Pick<MatchSummary, 'mapName' | 'players'>,
  events: TelemetryEvent[],
  assets: MapCatalog
) {
  const data = collectMapData(summary, events, assets);
  if (!data) return;
  const { name, widthCm, drops, markers, routes, trails, zones } = data;
  const gridCount = Math.max(1, Math.round(widthCm / 100_000));
  const step = size / gridCount;
  const gridLines = Array.from({ length: gridCount - 1 }, (_, i) => {
    const pos = ((i + 1) * step).toFixed(1);
    return `M${pos} 0V${size}M0 ${pos}H${size}`;
  }).join('');
  const gridLabels = Array.from({ length: gridCount }, (_, i) => {
    const center = (i + 0.5) * step;
    const col = String.fromCharCode(65 + i);
    const row = String.fromCharCode(65 + gridCount + i);
    return (
      `<rect x="${(center - 14).toFixed(1)}" y="6" width="28" height="24" rx="4" fill="#101924" fill-opacity="0.72"/>` +
      `<text x="${center.toFixed(1)}" y="24" text-anchor="middle">${col}</text>` +
      `<rect x="6" y="${(center - 12).toFixed(1)}" width="28" height="24" rx="4" fill="#101924" fill-opacity="0.72"/>` +
      `<text x="20" y="${(center + 6).toFixed(1)}" text-anchor="middle">${row}</text>`
    );
  }).join('');
  const grid = `<g>${
    gridLines
      ? `<path d="${gridLines}" stroke="#101924" stroke-opacity="0.3" stroke-width="2.5"/><path d="${gridLines}" stroke="white" stroke-opacity="0.32" stroke-width="1.2"/>`
      : ''
  }<g fill="#f3f8fc" font-family="DejaVu Sans, sans-serif" font-size="18" font-weight="bold">${gridLabels}</g></g>`;
  const rings = zones
    .map(({ center, radius, phase }, index) => {
      const latest = index === zones.length - 1;
      const circle = `cx="${center.x}" cy="${center.y}" r="${radius}" fill="none"`;
      const labelX = center.x + (center.x > size / 2 ? -1 : 1) * radius;
      return `<g opacity="${latest ? 1 : 0.8}">
      <circle ${circle} stroke="#101924" stroke-width="${latest ? 6 : 4}"/>
      <circle ${circle} stroke="white" stroke-width="${latest ? 4 : 2}"/>
      ${
        radius >= 55
          ? `<circle cx="${labelX}" cy="${center.y}" r="13" fill="#101924" stroke="white"/>
      <text x="${labelX}" y="${center.y + 6}" text-anchor="middle" fill="white" font-size="17" font-weight="bold">${phase}</text>`
          : ''
      }
    </g>`;
    })
    .join('');
  const movement = trails
    .map(({ color, tracks }) => {
      const path = tracks
        .map((track) => `M${track.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}`)
        .join(' ');
      return `<g fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d="${path}" stroke="#101924" stroke-width="7"/>
      <path d="${path}" stroke="${color}" stroke-width="4"/>
    </g>`;
    })
    .join('');
  const keys = trails.map(({ name, color }) => {
    const label = name
      .slice(0, 18)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return `<path d="M0 0H34" stroke="${color}" stroke-width="6" stroke-linecap="round"/><text x="48" y="7">${label}</text>`;
  });
  if (zones.length)
    keys.push(
      `<circle cx="17" r="12" stroke="white" stroke-width="3" fill="none"/><text x="48" y="7">Safe zones (${zones.length})</text>`
    );
  const footer = 80 + 48 * Math.ceil(keys.length / 3);
  const layerLegend = keys
    .map(
      (key, i) =>
        `<g transform="translate(${28 + (i % 3) * 330} ${1116 + Math.floor(i / 3) * 48})">${key}</g>`
    )
    .join('');
  const paths = routes
    .map(
      ({ start, angle, distance }) => `
    <g transform="translate(${start.x} ${start.y}) rotate(${angle})">
      <path d="M-1500 0H1500" stroke="#101924" stroke-width="7"/>
      <path d="M-1500 0H1500" stroke="white" stroke-width="4" stroke-dasharray="17 10"/>
      <path transform="translate(${distance / 2} 0)" d="M22 0L-13 -13L-6 0L-13 13Z" fill="white"/>
    </g>`
    )
    .join('');
  const icon = (kind: Marker, x: number, y: number) =>
    `<g transform="translate(${x} ${y})" stroke="#101924" stroke-width="3">${icons[kind]}</g>`;
  const legend = (Object.keys(icons) as Marker[])
    .map(
      (kind, i) =>
        `${icon(kind, 430 + i * 147, 1064)}<text x="${450 + i * 147}" y="1072">${kind}</text>`
    )
    .join('');
  const overlay =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="${size + footer}" font-family="DejaVu Sans, sans-serif">
    ${grid}
    ${paths}
    ${rings}
    ${movement}
    ${markers.map(({ kind, point }) => icon(kind, point.x, point.y)).join('')}
    <rect y="1024" width="1024" height="${footer}" fill="#101924"/>
    <defs><linearGradient id="heat"><stop stop-color="#ffe518"/><stop offset="1" stop-color="#ff2318"/></linearGradient></defs>
    <rect x="24" y="1056" width="85" height="16" fill="url(#heat)"/>
    <g fill="white" font-family="DejaVu Sans, sans-serif" font-size="23" font-weight="bold">
      <text x="124" y="1072">${drops.size} lobby landings</text>${legend}
      <g font-size="20">${layerLegend}</g>
    </g></svg>`);
  return sharp(`assets/maps/${name}.jpg`)
    .extend({ bottom: footer, background: '#101924' })
    .composite([{ ...heatmap(drops.values()), top: 0, left: 0 }, { input: overlay }])
    .png()
    .toBuffer();
}
