import { contentHash, parseAsset } from './catalog';
import { orientedCoordinates, type Course, type LineLeg } from './course';
import { haversineM, pathLengthM } from './geo';
import { gpxFileName } from './gpx';
import { CATEGORIES, type AssetDescriptor, type Category, type Line } from './types';

export type Coordinates = [number, number][];
export const RUNNABLE_CATEGORIES: readonly Category[] = ['stadsbuss', 'stombuss', 'express', 'industri', 'tram'];
export const RUNNABLE_ATTRIBUTION = '© OpenStreetMap contributors, ODbL; routing by Valhalla';
export const RUNNABLE_POLICY = 'pedestrian-v1';
export const STOP_PASS_RADIUS_M = 50;

export type UnavailableReason =
  | 'unpublished'
  | 'historical'
  | 'manual'
  | 'ferry'
  | 'coverage'
  | 'connection'
  | 'matching'
  | 'access'
  | 'disconnected'
  | 'deviation';

export interface RouteIdentity {
  key: string;
  geometryHash: string;
  reversed: boolean;
}

export type PreparedPath =
  | { status: 'available'; coordinates: Coordinates }
  | { status: 'unavailable'; reason: UnavailableReason };

export type RunnableRoute = RouteIdentity & PreparedPath;
export type RunnableConnector = { from: RouteIdentity; to: RouteIdentity } & PreparedPath;

export interface RunnablePayload {
  schemaVersion: 1;
  category: Category;
  routes: RunnableRoute[];
  connectors: RunnableConnector[];
}

export interface RunnableBuildMetadata {
  osmHash: string;
  osmDate: string;
  engine: string;
  policy: string;
}

export interface RunnableManifestSection {
  transitRelease: string;
  build: RunnableBuildMetadata;
  runnable: Partial<Record<Category, AssetDescriptor>>;
}

export interface ReviewPart {
  label: string;
  kind: 'leg' | 'connector';
  path: PreparedPath;
  lengthM: number | null;
  referenceLengthM: number | null;
  deviations: Coordinates[];
  stopsPassed: number;
  stopsTotal: number;
  missedStops: string[];
}

export interface RunnableReview {
  parts: ReviewPart[];
  coordinates: Coordinates | null;
  lengthM: number | null;
  referenceLengthM: number;
  stopsPassed: number;
  stopsTotal: number;
  missedStops: string[];
}

export const identityKey = (identity: RouteIdentity): string =>
  JSON.stringify([identity.key, identity.geometryHash, identity.reversed]);

export const connectorKey = (from: RouteIdentity, to: RouteIdentity): string =>
  JSON.stringify([identityKey(from), identityKey(to)]);

export async function lineIdentity(line: Pick<Line, 'key' | 'coordinates'>, reversed = false): Promise<RouteIdentity> {
  return {
    key: line.key,
    geometryHash: await contentHash(JSON.stringify(line.coordinates)),
    reversed,
  };
}

export async function routeIdentity(leg: LineLeg): Promise<RouteIdentity> {
  return lineIdentity(leg.line, leg.reversed);
}

export const coordinateDistanceM = (a: readonly [number, number], b: readonly [number, number]): number =>
  haversineM({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] });

const samePoint = (a: readonly [number, number], b: readonly [number, number]): boolean =>
  a[0] === b[0] && a[1] === b[1];

const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

const identity = (v: unknown): v is RouteIdentity =>
  object(v) && typeof v.key === 'string' && v.key.length > 0 && hash(v.geometryHash) && typeof v.reversed === 'boolean';

const reasons: readonly UnavailableReason[] = [
  'unpublished',
  'historical',
  'manual',
  'ferry',
  'coverage',
  'connection',
  'matching',
  'access',
  'disconnected',
  'deviation',
];

export function validCoordinates(v: unknown): v is Coordinates {
  return (
    Array.isArray(v) &&
    v.length >= 2 &&
    v.every(
      (p) =>
        Array.isArray(p) &&
        p.length === 2 &&
        p.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
        Math.abs(p[0]) <= 180 &&
        Math.abs(p[1]) <= 90,
    )
  );
}

function prepared(v: unknown): v is PreparedPath {
  if (!object(v)) return false;
  if (v.status === 'available' && validCoordinates(v.coordinates)) {
    const coordinates = v.coordinates;
    return coordinates.slice(1).every((p, i) => coordinateDistanceM(coordinates[i], p) <= 1000);
  }
  return v.status === 'unavailable' && reasons.some((reason) => reason === v.reason) && !('coordinates' in v);
}

/**
 * Parses the optional runnable section from a shared route-extras-manifest.json.
 * Returns null when the manifest has no runnable section published yet.
 */
export function parseRunnableManifestSection(v: unknown): RunnableManifestSection | null {
  if (!object(v) || v.schemaVersion !== 1 || !hash(v.transitRelease)) {
    throw new Error('Invalid route extras manifest');
  }
  const hasBuild = v.runnableBuild !== undefined;
  const hasRunnable = v.runnable !== undefined;
  if (!hasBuild && !hasRunnable) return null;
  if (
    !object(v.runnableBuild) ||
    !hash(v.runnableBuild.osmHash) ||
    typeof v.runnableBuild.osmDate !== 'string' ||
    !Number.isFinite(Date.parse(v.runnableBuild.osmDate)) ||
    typeof v.runnableBuild.engine !== 'string' ||
    !v.runnableBuild.engine.startsWith('valhalla@sha256:') ||
    v.runnableBuild.policy !== RUNNABLE_POLICY ||
    !object(v.runnable)
  ) {
    throw new Error('Invalid runnable manifest section');
  }
  const runnable: Partial<Record<Category, AssetDescriptor>> = {};
  for (const [category, d] of Object.entries(v.runnable)) {
    const known = RUNNABLE_CATEGORIES.find((candidate) => candidate === category);
    if (
      !known ||
      !object(d) ||
      !hash(d.hash) ||
      d.file !== `extras/runnable/${known}.${d.hash}.json` ||
      !Number.isSafeInteger(d.bytes) ||
      Number(d.bytes) <= 0 ||
      Number(d.bytes) > 50_000_000 ||
      !Number.isSafeInteger(d.count) ||
      Number(d.count) < 0
    ) {
      throw new Error('Invalid runnable asset descriptor');
    }
    runnable[known] = {
      file: d.file,
      hash: d.hash,
      bytes: Number(d.bytes),
      count: Number(d.count),
    };
  }
  return {
    transitRelease: v.transitRelease,
    build: {
      osmHash: v.runnableBuild.osmHash,
      osmDate: v.runnableBuild.osmDate,
      engine: v.runnableBuild.engine,
      policy: v.runnableBuild.policy,
    },
    runnable,
  };
}

export async function parseRunnablePayload(
  text: string,
  descriptor: AssetDescriptor,
  category: Category,
  allowedRouteKeys?: ReadonlySet<string>,
): Promise<RunnablePayload> {
  const v = await parseAsset(text, descriptor);
  const route = (r: unknown): r is RunnableRoute => identity(r) && prepared(r);
  const connector = (r: unknown): r is RunnableConnector =>
    object(r) && identity(r.from) && identity(r.to) && prepared(r);
  if (
    !object(v) ||
    v.schemaVersion !== 1 ||
    v.category !== category ||
    !CATEGORIES.includes(category) ||
    !Array.isArray(v.routes) ||
    v.routes.length !== descriptor.count ||
    !v.routes.every(route) ||
    !Array.isArray(v.connectors) ||
    !v.connectors.every(connector)
  ) {
    throw new Error('Invalid runnable payload');
  }
  const routes = new Map<string, RunnableRoute>();
  for (const r of v.routes) {
    if (allowedRouteKeys && !allowedRouteKeys.has(r.key)) {
      throw new Error(`Unknown route in runnable payload: ${r.key}`);
    }
    const id = identityKey(r);
    if (routes.has(id)) throw new Error('Duplicate runnable identity');
    routes.set(id, r);
  }
  const seenConnectors = new Set<string>();
  for (const c of v.connectors) {
    const cid = connectorKey(c.from, c.to);
    if (seenConnectors.has(cid)) throw new Error('Duplicate runnable identity');
    seenConnectors.add(cid);
    const from = routes.get(identityKey(c.from));
    if (
      !from ||
      (c.status === 'available' &&
        (from.status !== 'available' || !samePoint(from.coordinates.at(-1)!, c.coordinates[0])))
    ) {
      throw new Error('Invalid connector origin');
    }
  }
  return { schemaVersion: 1, category, routes: v.routes, connectors: v.connectors };
}

/** Point-to-path distance uses segments, not sparsely spaced route vertices. */
export function distanceToPathM(point: readonly [number, number], path: Coordinates): number {
  const kx = 111320 * Math.cos((point[1] * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    const ax = (path[i - 1][0] - point[0]) * kx;
    const ay = (path[i - 1][1] - point[1]) * ky;
    const dx = (path[i][0] - path[i - 1][0]) * kx;
    const dy = (path[i][1] - path[i - 1][1]) * ky;
    const denominator = dx * dx + dy * dy;
    const t = denominator === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / denominator));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

export function deviationPaths(path: Coordinates, reference: Coordinates, thresholdM = 50): Coordinates[] {
  const result: Coordinates[] = [];
  let current: Coordinates = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const midpoint: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const differs = [a, midpoint, b].some((p) => distanceToPathM(p, reference) > thresholdM);
    if (differs) {
      if (!current.length) current.push(a);
      current.push(b);
    } else if (current.length) {
      result.push(current);
      current = [];
    }
  }
  if (current.length) result.push(current);
  return result;
}

export function stopCoverage(
  path: Coordinates,
  line: Pick<Line, 'via' | 'viaAt'>,
  reversed = false,
  radiusM = STOP_PASS_RADIUS_M,
): { passed: number; total: number; missed: string[] } {
  if (!line.viaAt || line.viaAt.length === 0) return { passed: 0, total: 0, missed: [] };
  const indices = Array.from({ length: line.viaAt.length }, (_, i) => i);
  if (reversed) indices.reverse();
  let passed = 0;
  const missed: string[] = [];
  for (const idx of indices) {
    const coord = line.viaAt[idx];
    const name = line.via[idx] ?? `#${idx + 1}`;
    if (distanceToPathM(coord, path) <= radiusM) passed++;
    else missed.push(name);
  }
  return { passed, total: indices.length, missed };
}

export async function reviewRunnable(
  course: Course,
  payloads: readonly RunnablePayload[],
  missing: UnavailableReason = 'unpublished',
): Promise<RunnableReview> {
  const routes = new Map(payloads.flatMap((p) => p.routes).map((r) => [identityKey(r), r]));
  const connectors = new Map(payloads.flatMap((p) => p.connectors).map((c) => [connectorKey(c.from, c.to), c]));
  const ids = await Promise.all(course.legs.map((leg) => (leg.kind === 'line' ? routeIdentity(leg) : null)));
  const parts: ReviewPart[] = [];
  const unavailable = (reason: UnavailableReason): PreparedPath => ({ status: 'unavailable', reason });

  const toPrepared = (r: RunnableRoute | RunnableConnector): PreparedPath =>
    r.status === 'available' ? { status: 'available', coordinates: r.coordinates } : { status: 'unavailable', reason: r.reason };

  const paths = course.legs.map((leg, i): PreparedPath => {
    if (leg.kind === 'manual') return unavailable('manual');
    if (leg.line.category === 'ferry') return unavailable('ferry');
    if (!RUNNABLE_CATEGORIES.includes(leg.line.category)) return unavailable('coverage');
    const found = routes.get(identityKey(ids[i]!));
    if (found) return toPrepared(found);
    return unavailable(payloads.some((p) => p.routes.some((r) => r.key === leg.line.key)) ? 'historical' : missing);
  });

  let totalStopsPassed = 0;
  let totalStops = 0;
  const allMissedStops: string[] = [];

  const append = (
    label: string,
    kind: ReviewPart['kind'],
    path: PreparedPath,
    reference?: Coordinates,
    leg?: LineLeg,
  ) => {
    const stops =
      path.status === 'available' && leg
        ? stopCoverage(path.coordinates, leg.line, leg.reversed)
        : { passed: 0, total: 0, missed: [] };
    totalStopsPassed += stops.passed;
    totalStops += stops.total;
    allMissedStops.push(...stops.missed);
    parts.push({
      label,
      kind,
      path,
      lengthM: path.status === 'available' ? pathLengthM(path.coordinates) : null,
      referenceLengthM: reference ? pathLengthM(reference) : null,
      deviations: path.status === 'available' && reference ? deviationPaths(path.coordinates, reference) : [],
      stopsPassed: stops.passed,
      stopsTotal: stops.total,
      missedStops: stops.missed,
    });
  };

  let referenceLengthM = 0;
  course.legs.forEach((leg, i) => {
    const ref = leg.kind === 'line' ? orientedCoordinates(leg) : undefined;
    if (ref) referenceLengthM += pathLengthM(ref);
    else if (leg.kind === 'manual' && leg.lengthM != null) referenceLengthM += leg.lengthM;
    append(leg.kind === 'line' ? leg.line.label : leg.label, 'leg', paths[i], ref, leg.kind === 'line' ? leg : undefined);
    if (i === course.legs.length - 1) return;
    const from = paths[i];
    const to = paths[i + 1];
    let path: PreparedPath = unavailable('connection');
    if (from.status === 'available' && to.status === 'available') {
      if (samePoint(from.coordinates.at(-1)!, to.coordinates[0])) {
        path = { status: 'available', coordinates: [from.coordinates.at(-1)!, to.coordinates[0]] };
      } else {
        const found = connectors.get(connectorKey(ids[i]!, ids[i + 1]!));
        path = found ? toPrepared(found) : path;
        if (
          path.status === 'available' &&
          (!samePoint(path.coordinates[0], from.coordinates.at(-1)!) ||
            !samePoint(path.coordinates.at(-1)!, to.coordinates[0]))
        ) {
          path = unavailable('disconnected');
        }
      }
    }
    append(`${i + 1} → ${i + 2}`, 'connector', path);
  });

  if (!parts.length || parts.some((p) => p.path.status !== 'available')) {
    return {
      parts,
      coordinates: null,
      lengthM: null,
      referenceLengthM,
      stopsPassed: totalStopsPassed,
      stopsTotal: totalStops,
      missedStops: allMissedStops,
    };
  }

  const coordinates: Coordinates = [];
  for (const { path } of parts) {
    if (path.status !== 'available') throw new Error('Incomplete runnable review');
    for (const p of path.coordinates) {
      if (!coordinates.length || !samePoint(coordinates.at(-1)!, p)) coordinates.push(p);
    }
  }
  return {
    parts,
    coordinates,
    lengthM: pathLengthM(coordinates),
    referenceLengthM,
    stopsPassed: totalStopsPassed,
    stopsTotal: totalStops,
    missedStops: allMissedStops,
  };
}

export async function reviewRunnableLine(
  line: Line,
  reversed: boolean,
  payloads: readonly RunnablePayload[],
  missing: UnavailableReason = 'unpublished',
): Promise<RunnableReview> {
  const synthetic: Course = {
    id: `line:${line.key}`,
    name: line.label,
    status: 'NotCompleted',
    createdAt: '',
    updatedAt: '',
    completedAt: null,
    legs: [{ kind: 'line', line, reversed }],
  };
  return reviewRunnable(synthetic, payloads, missing);
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

export function runnableToGpx(name: string, review: RunnableReview): string {
  if (!review.coordinates || review.coordinates.length < 2 || review.parts.some((p) => p.path.status !== 'available')) {
    throw new Error('Runnable export is incomplete');
  }
  const points = review.coordinates
    .map(([lon, lat]) => `    <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"/>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Do you wanna chase buses?" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(name)}</name><desc>${esc(`${RUNNABLE_ATTRIBUTION}. Mapped pedestrian access is not a safety guarantee; review before running.`)}</desc></metadata>
  <trk><name>${esc(name)}</name><trkseg>
${points}
  </trkseg></trk>
</gpx>
`;
}

export const runnableFileName = (course: Course): string => gpxFileName(course).replace(/\.gpx$/, '-runnable.gpx');
