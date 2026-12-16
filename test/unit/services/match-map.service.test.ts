import { AssetCatalog, type TelemetryEvent } from '@j03fr0st/pubg-ts';
import sharp from 'sharp';
import { collectMapData, renderMatchMap } from '../../../src/services/match-map.service';
import { makeMatchParticipantStats } from '../../fixtures/match-summary.fixture';

const assets = new AssetCatalog();
const summary = {
  mapName: 'Savage_Main',
  players: [{ name: 'Player', pubgId: 'p1', stats: makeMatchParticipantStats() }],
};
const character = (accountId: string, x = 204000) => ({ accountId, location: { x, y: 102000 } });
const landing = (id: string, x?: number) => ({
  _T: 'LogParachuteLanding',
  character: character(id, x),
});
const flight = (x: number, vehicleUniqueId = 1) => ({
  _T: 'LogVehicleLeave',
  character: character('p1', x),
  vehicle: { vehicleId: 'DummyTransportAircraft_C', vehicleUniqueId },
});
function collect(events: unknown[]) {
  return collectMapData(summary, events as TelemetryEvent[], assets);
}

it.each([
  ['Baltic_Main', 'Erangel', 409600],
  ['Erangel_Main', 'Erangel', 409600],
  ['Chimera_Main', 'Paramo', 153000],
  ['Heaven_Main', 'Haven', 51000],
] as const)('projects %s onto the centre of its bundled background', (mapName, name, x) => {
  const events = [landing('p1', x)] as unknown as TelemetryEvent[];
  const data = collectMapData({ ...summary, mapName }, events, assets);
  expect(data?.name).toBe(name);
  expect(data?.drops.get('p1')?.x).toBe(512);
});

it('aligns the Yasnaya fight with the same roof on the overview and replay', () => {
  const events = [
    {
      _T: 'LogPlayerKillV2',
      victim: { accountId: 'p1', location: { x: 566400, y: 249728 } },
    },
  ] as unknown as TelemetryEvent[];
  const map = collectMapData({ ...summary, mapName: 'Baltic_Main' }, events, assets);
  expect(map?.widthCm).toBe(819200);
  expect(map?.markers[0].point).toEqual({ x: 708, y: 312.16 });
});

it('projects the first valid landing per player and excludes late redeploys', () => {
  const data = collect([
    landing('p1'),
    landing('p1', 400000),
    landing('p2'),
    landing('p3', 500000),
    { ...landing('p4'), common: { isGame: 3 } },
  ]);
  expect(data?.drops.size).toBe(2);
  expect(data?.markers).toEqual([{ kind: 'Drop', point: { x: 512, y: 256 } }]);
});

it('separates aircraft, ignores cars and needs two distinct samples per route', () => {
  const data = collect([
    flight(102000),
    flight(204000, 2),
    flight(306000),
    flight(204000, 2),
    { ...flight(400000), vehicle: { vehicleId: 'Dacia_C', vehicleUniqueId: 1 } },
  ]);
  expect(data?.routes).toEqual([{ start: { x: 256, y: 256 }, distance: 512, angle: 0 }]);
});

it('places squad kills and deaths at victims and crates at touchdown', () => {
  const data = collect([
    { _T: 'LogPlayerKillV2', killer: character('p1'), victim: character('p2', 102000) },
    { _T: 'LogPlayerKillV2', victim: character('p1') },
    { _T: 'LogPlayerKillV2', killer: character('p3'), victim: character('p4') },
    { _T: 'LogCarePackageLand', itemPackage: { location: { x: 306000, y: 102000 } } },
  ]);
  expect(data?.markers).toEqual([
    { kind: 'Kill', point: { x: 256, y: 256 } },
    { kind: 'Death', point: { x: 512, y: 256 } },
    { kind: 'Crate', point: { x: 768, y: 256 } },
  ]);
});

it('omits unsupported or empty maps', () => {
  expect(collectMapData({ ...summary, mapName: 'unknown' }, [], assets)).toBeUndefined();
  expect(collect([flight(102000), landing('p1', Number.NaN)])).toBeUndefined();
});

const position = (id: string, x: number, phase = 1) => ({
  _T: 'LogPlayerPosition',
  character: character(id, x),
  common: { isGame: phase },
});
const zone = (phase: number, radius: number) => ({
  _T: 'LogGameStatePeriodic',
  common: { isGame: phase },
  gameState: {
    poisonGasWarningPosition: { x: 204000, y: 102000 },
    poisonGasWarningRadius: radius,
    safetyZonePosition: { x: 102000, y: 102000 },
    safetyZoneRadius: 204000,
  },
});

it('only tracks the squad on the ground, splitting tracks at death and redeployment', () => {
  const data = collect([
    position('p1', 10000, 0.1),
    landing('p1', 102000),
    position('p2', 204000),
    position('p2', 306000),
    position('p1', 204000),
    position('p1', 204001),
    { _T: 'LogPlayerKillV2', victim: character('p1', 306000) },
    position('p1', 408000),
    { ...landing('p1', 51000), common: { isGame: 4 } },
    position('p1', 102000),
  ]);
  expect(data?.trails).toHaveLength(1);
  expect(data?.trails[0].tracks).toEqual([
    [
      { x: 256, y: 256 },
      { x: 512, y: 256 },
      { x: 768, y: 256 },
    ],
    [
      { x: 128, y: 256 },
      { x: 256, y: 256 },
    ],
  ]);
  expect(data?.drops.size).toBe(1);
});

it('uses in-game samples when the landing is missing and ignores aircraft positions', () => {
  const data = collect([
    position('p1', 10000, 0),
    { ...flight(51000), _T: 'LogPlayerPosition', common: { isGame: 1 } },
    position('p1', 102000),
    position('p1', 204000),
  ]);
  expect(data?.trails[0].tracks).toEqual([
    [
      { x: 256, y: 256 },
      { x: 512, y: 256 },
    ],
  ]);
});

it('renders a trail and zone with an escaped player name and expanded legend', async () => {
  const events = [zone(1, 102000), position('p1', 102000), position('p1', 204000)];
  const map = await renderMatchMap(
    { ...summary, players: [{ ...summary.players[0], name: 'A&B<1>' }] },
    events,
    assets
  );
  expect(await sharp(map).metadata()).toMatchObject({ width: 1024, height: 1152 });
  const pixel = await sharp(map)
    .extract({ left: 400, top: 256, width: 1, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer();
  expect(pixel.toString('hex')).toBe('39ebff');
  // 4x4 Sanhok grid draws column/row label badges centered at 128px along the top/left edges.
  const baseBadge = await sharp('assets/maps/Sanhok.jpg')
    .extract({ left: 120, top: 10, width: 16, height: 16 })
    .removeAlpha()
    .raw()
    .toBuffer();
  const renderedBadge = await sharp(map)
    .extract({ left: 120, top: 10, width: 16, height: 16 })
    .removeAlpha()
    .raw()
    .toBuffer();
  expect(renderedBadge.equals(baseBadge)).toBe(false);
});

it('projects one white circle per phase, skipping invalid and pre-game samples', () => {
  const data = collect([
    zone(0.5, 204000),
    zone(1, 0),
    zone(1, 102000),
    zone(1.5, 102000),
    zone(2, 51000),
    zone(3, Number.NaN),
  ]);
  expect(data?.zones).toEqual([
    { center: { x: 512, y: 256 }, radius: 256, phase: 1 },
    { center: { x: 512, y: 256 }, radius: 128, phase: 2 },
  ]);
});
