import { contentHash, parseAsset } from './catalog';
import { orientedCoordinates, splitCandidates, type Course, type LineLeg, type RoutePart, type SplitCandidate } from './course';
import type { CourseElevation } from './elevation';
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

export interface RunnableWaypoint {
  name: string;
  coord: [number, number];
  desc?: string;
}

export interface RunnableReview {
  parts: ReviewPart[];
  coordinates: Coordinates | null;
  lengthM: number | null;
  referenceLengthM: number;
  stopsPassed: number;
  stopsTotal: number;
  missedStops: string[];
  waypoints: RunnableWaypoint[];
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
  if (leg.part?.parentGeometryHash) {
    return {
      key: leg.line.key,
      geometryHash: leg.part.parentGeometryHash,
      reversed: leg.reversed,
    };
  }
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

/** Projects a point onto the nearest segment of a path, returning the snapped coordinate and distance in metres. */
export function nearestPointOnPath(
  point: readonly [number, number],
  path: Coordinates,
): { coord: [number, number]; distanceM: number } {
  const kx = 111320 * Math.cos((point[1] * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  let bestCoord: [number, number] = [path[0][0], path[0][1]];
  for (let i = 1; i < path.length; i++) {
    const ax = (path[i - 1][0] - point[0]) * kx;
    const ay = (path[i - 1][1] - point[1]) * ky;
    const dx = (path[i][0] - path[i - 1][0]) * kx;
    const dy = (path[i][1] - path[i - 1][1]) * ky;
    const denominator = dx * dx + dy * dy;
    const t = denominator === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / denominator));
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) {
      best = d;
      bestCoord = [
        path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t,
        path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t,
      ];
    }
  }
  return { coord: bestCoord, distanceM: best };
}

/** Point-to-path distance uses segments, not sparsely spaced route vertices. */
export function distanceToPathM(point: readonly [number, number], path: Coordinates): number {
  return nearestPointOnPath(point, path).distanceM;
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
): { passed: number; total: number; missed: string[]; waypoints: RunnableWaypoint[] } {
  if (!line.viaAt || line.viaAt.length === 0) return { passed: 0, total: 0, missed: [], waypoints: [] };
  const indices = Array.from({ length: line.viaAt.length }, (_, i) => i);
  if (reversed) indices.reverse();
  let passed = 0;
  const missed: string[] = [];
  const waypoints: RunnableWaypoint[] = [];
  for (const idx of indices) {
    const coord = line.viaAt[idx];
    const name = line.via[idx] ?? `#${idx + 1}`;
    const snapped = nearestPointOnPath(coord, path);
    if (snapped.distanceM <= radiusM) {
      passed++;
      waypoints.push({ name, coord: snapped.coord });
    } else {
      missed.push(name);
    }
  }
  return { passed, total: indices.length, missed, waypoints };
}

/** Filters a line's split stop candidates to stops the runnable track passes within STOP_PASS_RADIUS_M. */
export function eligibleSplitStops(line: Line, runnablePath?: Coordinates | null): SplitCandidate[] {
  if (!runnablePath || runnablePath.length < 2) return splitCandidates(line);
  return splitCandidates(line, (coord) => distanceToPathM(coord, runnablePath) <= STOP_PASS_RADIUS_M);
}

/** Slices a parent route's runnable track at the coordinate closest to part.splitStopCoord. */
export function sliceRunnableTrack(
  coordinates: Coordinates,
  part: RoutePart,
  reversed: boolean,
  radiusM = STOP_PASS_RADIUS_M,
): Coordinates | null {
  if (coordinates.length < 2) return null;
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < coordinates.length; i++) {
    const d = coordinateDistanceM(coordinates[i], part.splitStopCoord);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  if (bestDist > radiusM) return null;
  // Unreversed track runs canonical start -> end: half 1 is [0..cut], half 2 is [cut..end].
  // Reversed track runs canonical end -> start: half 2 is [0..cut], half 1 is [cut..end].
  const takeFirstSegment = (!reversed && part.half === 1) || (reversed && part.half === 2);
  const sliced = takeFirstSegment
    ? coordinates.slice(0, Math.max(2, bestIdx + 1))
    : coordinates.slice(Math.min(coordinates.length - 2, bestIdx));
  return sliced.length >= 2 ? sliced : null;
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
    if (found) {
      const prep = toPrepared(found);
      if (prep.status === 'available' && leg.part) {
        const sliced = sliceRunnableTrack(prep.coordinates, leg.part, leg.reversed);
        return sliced ? { status: 'available', coordinates: sliced } : unavailable('matching');
      }
      return prep;
    }
    return unavailable(payloads.some((p) => p.routes.some((r) => r.key === leg.line.key)) ? 'historical' : missing);
  });

  let totalStopsPassed = 0;
  let totalStops = 0;
  const allMissedStops: string[] = [];
  const waypoints: RunnableWaypoint[] = [];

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
        : { passed: 0, total: 0, missed: [], waypoints: [] };
    totalStopsPassed += stops.passed;
    totalStops += stops.total;
    allMissedStops.push(...stops.missed);
    stops.waypoints.forEach((wpt, wptIdx) => {
      const prev = waypoints.at(-1);
      const isLegStart = wptIdx === 0 && course.legs.length > 1;
      const desc = leg ? `${leg.line.label}${isLegStart ? ' · Start' : ''}` : undefined;
      if (prev && (prev.name === wpt.name || coordinateDistanceM(prev.coord, wpt.coord) <= 30)) {
        if (isLegStart && desc) prev.desc = prev.desc ? `${prev.desc} → ${desc}` : desc;
        return;
      }
      waypoints.push({ ...wpt, ...(desc ? { desc } : {}) });
    });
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
      const fromLeg = course.legs[i];
      const toLeg = course.legs[i + 1];
      const fromEndsAtSplit = fromLeg.kind === 'line' && Boolean(fromLeg.part) &&
        ((!fromLeg.reversed && fromLeg.part!.half === 1) || (fromLeg.reversed && fromLeg.part!.half === 2));
      const toStartsAtSplit = toLeg.kind === 'line' && Boolean(toLeg.part) &&
        ((!toLeg.reversed && toLeg.part!.half === 2) || (toLeg.reversed && toLeg.part!.half === 1));
      if (samePoint(from.coordinates.at(-1)!, to.coordinates[0])) {
        path = { status: 'available', coordinates: [from.coordinates.at(-1)!, to.coordinates[0]] };
      } else if (!fromEndsAtSplit && !toStartsAtSplit) {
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
      waypoints,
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
    waypoints,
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

/** Maps optional course elevation samples onto runnable track coordinates by relative distance. */
export function sampleRunnableElevations(
  coordinates: Coordinates,
  elevation: CourseElevation | null | undefined,
): (number | null)[] | undefined {
  if (!elevation || elevation.points.length < 2 || elevation.summary.totalM <= 0 || coordinates.length < 2) {
    return undefined;
  }
  const runnableTotal = pathLengthM(coordinates);
  if (runnableTotal <= 0) return undefined;
  const pts = elevation.points;
  const result: (number | null)[] = [];
  let traversed = 0;
  let cursor = 0;
  for (let i = 0; i < coordinates.length; i++) {
    if (i > 0) traversed += coordinateDistanceM(coordinates[i - 1], coordinates[i]);
    const targetM = (traversed / runnableTotal) * elevation.summary.totalM;
    while (cursor < pts.length - 2 && pts[cursor + 1].courseDistanceM < targetM) cursor++;
    const a = pts[cursor];
    const b = pts[cursor + 1];
    if (a.elevationM !== null && b.elevationM !== null) {
      const span = b.courseDistanceM - a.courseDistanceM;
      const ratio = span <= 0 ? 0 : Math.max(0, Math.min(1, (targetM - a.courseDistanceM) / span));
      result.push(a.elevationM + (b.elevationM - a.elevationM) * ratio);
    } else {
      result.push(a.elevationM ?? b.elevationM);
    }
  }
  return result.some((v) => v !== null) ? result : undefined;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

export function runnableToGpx(name: string, review: RunnableReview, elevation?: CourseElevation | null): string {
  if (!review.coordinates || review.coordinates.length < 2 || review.parts.some((p) => p.path.status !== 'available')) {
    throw new Error('Runnable export is incomplete');
  }
  const elevations = sampleRunnableElevations(review.coordinates, elevation);
  const points = review.coordinates
    .map(([lon, lat], i) => {
      const ele = elevations?.[i];
      return ele != null
        ? `    <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"><ele>${ele.toFixed(1)}</ele></trkpt>`
        : `    <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"/>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Do you wanna chase buses?" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(name)}</name><desc>${esc(`${RUNNABLE_ATTRIBUTION}. Mapped pedestrian access is not a safety guarantee; review before running.`)}</desc></metadata>
  <trk><name>${esc(name)}</name><type>running</type><trkseg>
${points}
  </trkseg></trk>
</gpx>
`;
}

const TCX_START_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const TCX_PACE_M_PER_S = 1000 / 360; // nominal 6:00/km for synthetic monotonic timestamps

export function runnableToTcx(name: string, review: RunnableReview, elevation?: CourseElevation | null): string {
  if (!review.coordinates || review.coordinates.length < 2 || review.parts.some((p) => p.path.status !== 'available')) {
    throw new Error('Runnable export is incomplete');
  }
  const coords = review.coordinates;
  const elevations = sampleRunnableElevations(coords, elevation);
  const distances: number[] = [0];
  for (let i = 1; i < coords.length; i++) {
    distances.push(distances[i - 1] + coordinateDistanceM(coords[i - 1], coords[i]));
  }
  const totalDistanceM = distances[distances.length - 1];
  const times: string[] = distances.map((d) => new Date(TCX_START_MS + Math.round((d / TCX_PACE_M_PER_S) * 1000)).toISOString());
  const totalTimeSec = Math.max(1, Math.round(totalDistanceM / TCX_PACE_M_PER_S));

  const trackpoints = coords
    .map(([lon, lat], i) => {
      const ele = elevations?.[i];
      const alt = ele != null ? `<AltitudeMeters>${ele.toFixed(1)}</AltitudeMeters>` : '';
      return `          <Trackpoint><Time>${times[i]}</Time><Position><LatitudeDegrees>${lat.toFixed(6)}</LatitudeDegrees><LongitudeDegrees>${lon.toFixed(6)}</LongitudeDegrees></Position>${alt}<DistanceMeters>${distances[i].toFixed(1)}</DistanceMeters></Trackpoint>`;
    })
    .join('\n');

  let cursor = 0;
  const coursePoints = review.waypoints
    .map(({ name: wptName, coord, desc }) => {
      let bestIdx = cursor;
      let bestDist = Infinity;
      for (let i = cursor; i < coords.length; i++) {
        const d = coordinateDistanceM(coords[i], coord);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
          if (d < 1) break;
        }
      }
      cursor = bestIdx;
      const [lon, lat] = coords[bestIdx];
      const notes = desc ? `<Notes>${esc(desc)}</Notes>` : '';
      return `      <CoursePoint><Name>${esc(wptName)}</Name><Time>${times[bestIdx]}</Time><Position><LatitudeDegrees>${lat.toFixed(6)}</LatitudeDegrees><LongitudeDegrees>${lon.toFixed(6)}</LongitudeDegrees></Position><PointType>Generic</PointType>${notes}</CoursePoint>`;
    })
    .join('\n');

  const [startLon, startLat] = coords[0];
  const [endLon, endLat] = coords[coords.length - 1];
  const courseName = name.trim() || 'Course';
  const courseNotes = `${RUNNABLE_ATTRIBUTION}. Mapped pedestrian access is not a safety guarantee; review before running.`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Courses>
    <Course>
      <Name>${esc(courseName)}</Name>
      <Lap>
        <TotalTimeSeconds>${totalTimeSec}</TotalTimeSeconds>
        <DistanceMeters>${totalDistanceM.toFixed(1)}</DistanceMeters>
        <BeginPosition><LatitudeDegrees>${startLat.toFixed(6)}</LatitudeDegrees><LongitudeDegrees>${startLon.toFixed(6)}</LongitudeDegrees></BeginPosition>
        <EndPosition><LatitudeDegrees>${endLat.toFixed(6)}</LatitudeDegrees><LongitudeDegrees>${endLon.toFixed(6)}</LongitudeDegrees></EndPosition>
        <Intensity>Active</Intensity>
      </Lap>
      <Track>
${trackpoints}
      </Track>
      <Notes>${esc(courseNotes)}</Notes>
${coursePoints ? `${coursePoints}\n` : ''}    </Course>
  </Courses>
</TrainingCenterDatabase>
`;
}

export const runnableFileName = (course: Course): string => gpxFileName(course).replace(/\.gpx$/, '-runnable.gpx');
export const runnableTcxFileName = (course: Course): string => gpxFileName(course).replace(/\.gpx$/, '-runnable.tcx');
