import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AssetCatalog } from '@j03fr0st/pubg-ts';
import sharp from 'sharp';

const OUTPUT_DIR = join(process.cwd(), 'assets', 'maps');
const SKIP_MAP_IDS = new Set(['Range_Main', 'Erangel_Main']);

async function fetchDetailMaps() {
  const assets = new AssetCatalog();
  const targets = assets
    .getAllMaps()
    .filter(({ id }) => !SKIP_MAP_IDS.has(id))
    .map(({ id }) => {
      const name = id === 'Baltic_Main' ? 'Erangel' : assets.getMapName(id);
      const url = assets.getMapImageUrl(id, { resolution: 'high', labels: true });
      return { id, name, url };
    });

  let totalBytes = 0;

  for (const { id, name, url } of targets) {
    if (!url) {
      throw new Error(`Missing high-res map URL for ${id} (${name})`);
    }
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch ${id} (${name}) from ${url}: HTTP ${response.status}`);
    }
    const sourceBuffer = Buffer.from(await response.arrayBuffer());
    const outputBuffer = await sharp(sourceBuffer, { limitInputPixels: false })
      .resize(4096, 4096, { fit: 'fill', kernel: 'lanczos3' })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();

    const outPath = join(OUTPUT_DIR, `${name}-detail.jpg`);
    await writeFile(outPath, outputBuffer);
    totalBytes += outputBuffer.length;
    console.log(`${name}-detail.jpg: ${(outputBuffer.length / (1024 * 1024)).toFixed(2)} MiB`);
  }

  console.log(`Total detail map size: ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB`);
}

fetchDetailMaps().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
