import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RUNNABLE_CATEGORIES, RUNNABLE_POLICY } from '../src/domain/runnable';
import type { Dataset } from '../src/domain/types';
import {
  command,
  corridorBbox,
  ENGINE_ID,
  inspectPbf,
  loadConfiguredConnectors,
  prepareCorridorPbf,
  preparePedestrianPbf,
  prepareValhallaTiles,
  readWayTags,
  withValhallaService,
  writeRunnableSidecar,
} from './transit/runnable';

const SWEDEN_PBF_URL = 'https://download.geofabrik.de/europe/sweden-latest.osm.pbf';

async function downloadSwedenPbf(pbfPath: string, cacheDir: string): Promise<void> {
  mkdirSync(cacheDir, { recursive: true });
  const tmp = `${pbfPath}.tmp`;
  console.log(`Downloading ${SWEDEN_PBF_URL}...`);
  await command('curl', [
    '-fsSL',
    '--retry',
    '3',
    '-A',
    'RunningBusses/1.0 (+https://github.com/ericlp/RunningBusses)',
    '-o',
    tmp,
    SWEDEN_PBF_URL,
  ]);
  renameSync(tmp, pbfPath);
}

export async function buildRunnableData(
  root = new URL('..', import.meta.url).pathname,
  download = process.argv.includes('--download'),
): Promise<void> {
  const datasetPath = `${root}public/data/lines.json`;
  if (!existsSync(datasetPath)) throw new Error('Transit data is missing; run npm run data first.');
  const cacheDir = resolve(root, '.cache/runnable');
  const pbfPath = resolve(cacheDir, 'sweden.osm.pbf');
  if (download || !existsSync(pbfPath)) {
    if (!download) {
      throw new Error(`Missing OSM PBF at ${pbfPath}. Run with --download to fetch Geofabrik sweden-latest.osm.pbf.`);
    }
    await downloadSwedenPbf(pbfPath, cacheDir);
  }
  const dataset: Dataset = JSON.parse(readFileSync(datasetPath, 'utf8'));
  const coveredLines = dataset.lines.filter((line) => RUNNABLE_CATEGORIES.includes(line.category));
  const configuredPairs = loadConfiguredConnectors(`${root}config/runnable-connectors.json`);

  const startedAt = Date.now();
  console.log('Inspecting PBF metadata...');
  const { osmHash, osmDate } = await inspectPbf(pbfPath, cacheDir);
  const bbox = corridorBbox(coveredLines);
  console.log(`Corridor bbox: ${bbox.join(', ')} (OSM ${osmDate}, sha256:${osmHash.slice(0, 12)}...)`);

  const { corridorPbf, corridorHash } = await prepareCorridorPbf(pbfPath, osmHash, bbox, cacheDir);
  console.log(`Corridor PBF ready: ${corridorPbf}`);

  const { pedestrianPbf, pedestrianHash } = await preparePedestrianPbf(corridorPbf, corridorHash, cacheDir);
  console.log(`Pedestrian PBF ready: ${pedestrianPbf}`);

  const tilesRoot = await prepareValhallaTiles(pedestrianPbf, pedestrianHash, cacheDir);
  console.log(`Valhalla tiles ready: ${tilesRoot}`);

  await withValhallaService(tilesRoot, async (engine) => {
    await writeRunnableSidecar(dataset, `${root}public/data`, {
      engine,
      readTags: (wayIds) => readWayTags(corridorPbf, wayIds),
      build: { osmHash, osmDate, engine: ENGINE_ID, policy: RUNNABLE_POLICY },
      configuredPairs,
      candidateCacheDir: resolve(cacheDir, `candidates-${pedestrianHash}-v6`),
      concurrency: 4,
    });
  });

  console.log(`Runnable sidecar built in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  buildRunnableData().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
