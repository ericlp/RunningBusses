import { createHash } from 'node:crypto';

const hash = (text) => createHash('sha256').update(text).digest('hex');

export function splitFixture(dataset) {
  const files = new Map();
  const descriptor = (prefix, value) => {
    const text = JSON.stringify(value);
    const digest = hash(text);
    const file = `${prefix}.${digest}.json`;
    files.set(file, text);
    return { file, hash: digest, count: value.lines.length, bytes: Buffer.byteLength(text) };
  };
  const catalog = descriptor('catalog', { schemaVersion: 2, lines: dataset.lines.map(({ coordinates, viaAt, ...metadata }) => metadata) });
  const categories = {};
  for (const category of ['stadsbuss', 'stombuss', 'express', 'industri', 'other-bus', 'tram', 'ferry']) {
    categories[category] = descriptor(`categories/${category}`, {
      schemaVersion: 2, category, lines: dataset.lines.filter((l) => l.category === category).map((l) => ({
        key: l.key, coordinates: l.coordinates, ...(l.viaAt !== undefined ? { viaAt: l.viaAt } : {}),
      })),
    });
  }
  const { feedVersion, referenceDate, generatedAt } = dataset;
  const release = hash(JSON.stringify({ feedVersion, referenceDate, catalog, categories }));
  const manifest = { schemaVersion: 2, release, feedVersion, referenceDate, generatedAt, lineCount: dataset.lines.length, catalog, categories };
  files.set('catalog-manifest.json', JSON.stringify(manifest));
  return { manifest, files };
}

function elevationFixture(dataset, transitRelease) {
  const files = new Map();
  const elevation = {};
  for (const category of ['stadsbuss', 'stombuss', 'express', 'industri', 'tram']) {
    const profiles = dataset.lines.filter((line) => line.category === category).map((line) => ({
      schemaVersion: 1,
      routeKey: line.key,
      geometryHash: hash(JSON.stringify(line.coordinates)),
      lengthM: line.lengthM,
      samples: [
        { distanceM: 0, elevationM: 5, estimated: false },
        { distanceM: line.lengthM / 2, elevationM: 10, estimated: false },
        { distanceM: line.lengthM, elevationM: 15, estimated: false },
      ],
    }));
    if (!profiles.length) continue;
    const text = JSON.stringify({ schemaVersion: 1, category, profiles });
    const digest = hash(text);
    const file = `extras/elevation/${category}.${digest}.json`;
    files.set(file, text);
    elevation[category] = { file, hash: digest, count: profiles.length, bytes: Buffer.byteLength(text) };
  }
  const manifest = {
    schemaVersion: 1,
    transitRelease,
    buildVersion: 'browser-test',
    source: {
      name: 'Copernicus DEM GLO-30 Public (digital surface model)',
      attribution: 'Copernicus DEM test fixture.',
      licence: 'Copernicus DEM Licence',
      note: 'Fixture values are synthetic tests, not published terrain measurements.',
    },
    elevation,
  };
  files.set('route-extras-manifest.json', JSON.stringify(manifest));
  return files;
}

function runnableFixture(dataset, transitRelease, existingManifest) {
  const files = new Map();
  const runnable = {};
  const byKey = new Map(dataset.lines.map((l) => [l.key, l]));
  const idOf = (line, reversed) => ({ key: line.key, geometryHash: hash(JSON.stringify(line.coordinates)), reversed });
  for (const category of ['stadsbuss', 'stombuss', 'express', 'industri', 'tram']) {
    const lines = dataset.lines.filter((line) => line.category === category);
    if (!lines.length) continue;
    const routes = [];
    const connectors = [];
    for (const line of lines) {
      for (const reversed of [false, true]) {
        const id = idOf(line, reversed);
        if (line.key === '61') {
          routes.push({ ...id, status: 'unavailable', reason: 'access' });
          continue;
        }
        const base = reversed ? [...line.coordinates].reverse() : [...line.coordinates];
        if (line.key === '59' && !reversed) {
          // Include a >50m midpoint detour and an endpoint slightly offset from 60's start to test connector assembly.
          routes.push({
            ...id,
            status: 'available',
            coordinates: [base[0], [11.975, 57.701], [11.9795, 57.7002]],
          });
        } else if (line.key === '60' && !reversed) {
          routes.push({
            ...id,
            status: 'available',
            coordinates: [[11.9802, 57.7002], [11.985, 57.7], base[base.length - 1]],
          });
        } else {
          const mid = [(base[0][0] + base[base.length - 1][0]) / 2, (base[0][1] + base[base.length - 1][1]) / 2];
          routes.push({ ...id, status: 'available', coordinates: [base[0], mid, base[base.length - 1]] });
        }
      }
    }
    if (category === 'stadsbuss' && byKey.has('59') && byKey.has('60')) {
      connectors.push({
        from: idOf(byKey.get('59'), false),
        to: idOf(byKey.get('60'), false),
        status: 'available',
        coordinates: [[11.9795, 57.7002], [11.9798, 57.7003], [11.9802, 57.7002]],
      });
    }
    const text = JSON.stringify({ schemaVersion: 1, category, routes, connectors });
    const digest = hash(text);
    const file = `extras/runnable/${category}.${digest}.json`;
    files.set(file, text);
    runnable[category] = { file, hash: digest, count: routes.length, bytes: Buffer.byteLength(text) };
  }
  const manifest = {
    ...(existingManifest ?? { schemaVersion: 1, transitRelease }),
    runnableBuild: {
      osmHash: 'a'.repeat(64),
      osmDate: '2026-10-30T21:24:51Z',
      engine: `valhalla@sha256:${'b'.repeat(64)}`,
      policy: 'pedestrian-v1',
    },
    runnable,
  };
  files.set('route-extras-manifest.json', JSON.stringify(manifest));
  return files;
}

export async function serveFixture(context, dataset, { elevation = false, runnable = false } = {}) {
  const split = splitFixture(dataset);
  let existingManifest = null;
  if (elevation) {
    for (const [file, text] of elevationFixture(dataset, split.manifest.release)) {
      split.files.set(file, text);
      if (file === 'route-extras-manifest.json') existingManifest = JSON.parse(text);
    }
  }
  if (runnable) {
    for (const [file, text] of runnableFixture(dataset, split.manifest.release, existingManifest)) {
      split.files.set(file, text);
    }
  }
  await context.route('**/data/**', (route) => {
    const file = new URL(route.request().url()).pathname.split('/data/')[1];
    return split.files.has(file) ? route.fulfill({ contentType: 'application/json', body: split.files.get(file) }) : route.abort();
  });
  return split;
}

export async function readStored(page, key) {
  return page.evaluate(async (key) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('running-busses', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('kv').objectStore('kv').get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  }, key);
}

export async function writeStored(page, entries) {
  await page.evaluate(async (entries) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('running-busses', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite');
        for (const [key, value] of entries) tx.objectStore('kv').put(value, key);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }, entries);
}
