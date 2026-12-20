import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { splitDataset } from '../../src/domain/catalog';
import { pathLengthM } from '../../src/domain/geo';
import {
  connectorKey,
  coordinateDistanceM,
  distanceToPathM,
  identityKey,
  lineIdentity,
  parseRunnableManifestSection,
  parseRunnablePayload,
  RUNNABLE_CATEGORIES,
  RUNNABLE_POLICY,
  validCoordinates,
  type Coordinates,
  type PreparedPath,
  type RouteIdentity,
  type RunnableBuildMetadata,
  type RunnableConnector,
  type RunnablePayload,
  type RunnableRoute,
  type UnavailableReason,
} from '../../src/domain/runnable';
import type { AssetDescriptor, Category, Dataset, Line } from '../../src/domain/types';

export const VALHALLA_DIGEST = 'sha256:4fd114eb1d26b8fc2f43bcb3df234c1b63a0bf13c277405e5943d5361dc575de';
export const VALHALLA_IMAGE = `ghcr.io/valhalla/valhalla@${VALHALLA_DIGEST}`;
export const ENGINE_ID = `valhalla@${VALHALLA_DIGEST}`;

export type WayTags = Record<string, string>;

interface MatchedPoint {
  type: string;
  edge_index?: number;
  begin_route_discontinuity?: boolean;
  end_route_discontinuity?: boolean;
}

export interface MatchedEdge {
  way_id: number;
  begin_shape_index: number;
  end_shape_index: number;
  discontinuity?: boolean;
  begin_discontinuity?: boolean;
  end_discontinuity?: boolean;
}

export interface Trace {
  coordinates: Coordinates;
  edges: MatchedEdge[];
  points: MatchedPoint[];
}

export interface Candidate {
  trace: Trace;
  reference: Coordinates;
}

export type CandidateResult =
  | { status: 'candidate'; candidate: Candidate }
  | { status: 'unavailable'; reason: UnavailableReason };

export interface ConfiguredConnectorPair {
  fromKey: string;
  fromReversed: boolean;
  toKey: string;
  toReversed: boolean;
  note?: string;
}

export interface PedestrianEngine {
  match(reference: Coordinates, stops?: Coordinates): Promise<CandidateResult>;
  route(from: [number, number], to: [number, number]): Promise<CandidateResult>;
}

export async function command(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: env ? { ...process.env, ...env } : process.env,
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolvePromise(Buffer.concat(chunks).toString()) : reject(new Error(`${program} exited with ${code}`)),
    );
  });
}

export async function fileHash(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const denied = new Set(['no', 'private', 'customers', 'destination', 'delivery', 'agricultural', 'forestry', 'permit']);
const allowedFoot = new Set(['yes', 'designated', 'permissive']);
const highways = new Set([
  'footway',
  'pedestrian',
  'path',
  'steps',
  'cycleway',
  'residential',
  'living_street',
  'service',
  'unclassified',
  'tertiary',
  'tertiary_link',
  'secondary',
  'secondary_link',
  'primary',
  'primary_link',
  'track',
]);

/** Conservative policy: missing, conditional and unsupported access is not proof of pedestrian access. */
export function pedestrianWay(tags: WayTags | undefined): boolean {
  if (
    !tags ||
    !highways.has(tags.highway) ||
    tags.route === 'ferry' ||
    tags.ferry !== undefined ||
    Object.entries(tags).some(([k]) => /^(?:access|foot|highway):conditional$/.test(k)) ||
    denied.has(tags.access) ||
    denied.has(tags.foot) ||
    tags.construction !== undefined ||
    tags.highway === 'construction' ||
    tags.indoor === 'yes'
  ) {
    return false;
  }
  if (tags.foot !== undefined && !allowedFoot.has(tags.foot)) return false;
  if (['primary', 'primary_link', 'secondary', 'secondary_link', 'cycleway'].includes(tags.highway)) {
    return allowedFoot.has(tags.foot) || ['yes', 'both', 'left', 'right'].includes(tags.sidewalk);
  }
  if (tags.highway === 'service' && ['driveway', 'parking_aisle'].includes(tags.service)) {
    return allowedFoot.has(tags.foot);
  }
  if (tags.tunnel === 'yes' && !allowedFoot.has(tags.foot) && !['footway', 'pedestrian', 'path'].includes(tags.highway)) {
    return false;
  }
  return true;
}

export function decodePolyline(encoded: string): Coordinates {
  let index = 0;
  let lat = 0;
  let lon = 0;
  const read = () => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (index >= encoded.length || shift > 30) throw new Error('Invalid Valhalla polyline');
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) throw new Error('Invalid Valhalla polyline');
      result |= (byte & 31) << shift;
      shift += 5;
    } while (byte >= 32);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  const coordinates: Coordinates = [];
  while (index < encoded.length) {
    lat += read();
    lon += read();
    coordinates.push([lon / 1e6, lat / 1e6]);
  }
  if (!validCoordinates(coordinates)) throw new Error('Invalid Valhalla shape');
  return coordinates;
}

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseTrace(v: unknown): Trace {
  if (!record(v) || typeof v.shape !== 'string') throw new Error('Invalid Valhalla trace attributes');
  const points =
    v.matched_points === undefined && Array.isArray(v.edges)
      ? v.edges.map((_, edge_index) => ({ type: 'matched', edge_index }))
      : v.matched_points;
  return parseTraceParts(decodePolyline(v.shape), v.edges, points);
}

function parseTraceParts(coordinates: Coordinates, edges: unknown, points: unknown): Trace {
  if (
    !Array.isArray(edges) ||
    !Array.isArray(points) ||
    !edges.every(
      (edge): edge is MatchedEdge =>
        record(edge) &&
        Number.isSafeInteger(edge.way_id) &&
        Number(edge.way_id) > 0 &&
        Number.isSafeInteger(edge.begin_shape_index) &&
        Number.isSafeInteger(edge.end_shape_index) &&
        ['discontinuity', 'begin_discontinuity', 'end_discontinuity'].every(
          (k) => edge[k] === undefined || typeof edge[k] === 'boolean',
        ),
    ) ||
    !points.every(
      (point): point is MatchedPoint =>
        record(point) &&
        ['matched', 'interpolated', 'unmatched'].includes(String(point.type)) &&
        (point.edge_index === undefined || (Number.isSafeInteger(point.edge_index) && Number(point.edge_index) >= 0)) &&
        ['begin_route_discontinuity', 'end_route_discontinuity'].every(
          (k) => point[k] === undefined || typeof point[k] === 'boolean',
        ),
    )
  ) {
    throw new Error('Invalid Valhalla trace attributes');
  }
  return { coordinates, edges, points };
}

export function continuousTrace(trace: Trace): boolean {
  if (
    !trace.edges.length ||
    !trace.points.length ||
    trace.points.some((p) => p.type === 'unmatched' || p.begin_route_discontinuity || p.end_route_discontinuity) ||
    trace.edges.some((e) => e.discontinuity || e.begin_discontinuity || e.end_discontinuity) ||
    trace.coordinates.slice(1).some((p, i) => coordinateDistanceM(trace.coordinates[i], p) > 1000)
  ) {
    return false;
  }
  let end = 0;
  for (const edge of trace.edges) {
    if (
      edge.begin_shape_index !== end ||
      edge.end_shape_index <= edge.begin_shape_index ||
      edge.end_shape_index >= trace.coordinates.length
    ) {
      return false;
    }
    end = edge.end_shape_index;
  }
  let previous = -1;
  for (const point of trace.points) {
    if (point.edge_index === undefined || point.edge_index < previous || point.edge_index >= trace.edges.length) {
      return false;
    }
    previous = point.edge_index;
  }
  return end === trace.coordinates.length - 1;
}

export function validateCandidate(candidate: Candidate, tags: Map<number, WayTags>, connector = false): PreparedPath {
  const { trace, reference } = candidate;
  if (!continuousTrace(trace)) return { status: 'unavailable', reason: 'disconnected' };
  if (trace.edges.some((edge) => !pedestrianWay(tags.get(edge.way_id)))) {
    return { status: 'unavailable', reason: 'access' };
  }
  const maxEndpointM = connector ? 10 : 40;
  if (
    coordinateDistanceM(reference[0], trace.coordinates[0]) > maxEndpointM ||
    coordinateDistanceM(reference.at(-1)!, trace.coordinates.at(-1)!) > maxEndpointM
  ) {
    return { status: 'unavailable', reason: 'matching' };
  }
  if (!connector) {
    const refLen = pathLengthM(reference);
    const maxLen = Math.max(refLen * 1.4, refLen + 1500);
    if (
      pathLengthM(trace.coordinates) > maxLen ||
      reference.some((p) => distanceToPathM(p, trace.coordinates) > 2000)
    ) {
      return { status: 'unavailable', reason: 'deviation' };
    }
  }
  if (connector) {
    // Connector endpoints are validated within maxEndpointM of the actual route endpoints.
    // Preserve exact endpoint coordinates when within sub-metre/graph-snap tolerance.
    const coordinates: Coordinates = [
      reference[0],
      ...trace.coordinates.slice(
        coordinateDistanceM(reference[0], trace.coordinates[0]) < 0.01 ? 1 : 0,
        coordinateDistanceM(reference.at(-1)!, trace.coordinates.at(-1)!) < 0.01 ? -1 : undefined,
      ),
      reference.at(-1)!,
    ];
    return { status: 'available', coordinates };
  }
  return { status: 'available', coordinates: trace.coordinates };
}

export function sampleTrace(reference: Coordinates, intervalM = 40): Coordinates {
  const points: Coordinates = [reference[0]];
  for (let i = 1; i < reference.length; i++) {
    const a = reference[i - 1];
    const b = reference[i];
    const steps = Math.max(1, Math.ceil(coordinateDistanceM(a, b) / intervalM));
    for (let step = 1; step <= steps; step++) {
      points.push([a[0] + ((b[0] - a[0]) * step) / steps, a[1] + ((b[1] - a[1]) * step) / steps]);
    }
  }
  return points;
}

/**
 * Detects out-and-back spurs or sharp U-turns on a candidate guided segment.
 * Used to ensure optional between-stop guidance never introduces highway-chasing double-backs.
 */
export function hasDoubleBack(coordinates: Coordinates): boolean {
  if (coordinates.length < 3) return false;
  const cumDist: number[] = [0];
  for (let i = 1; i < coordinates.length; i++) {
    cumDist.push(cumDist[i - 1] + coordinateDistanceM(coordinates[i - 1], coordinates[i]));
  }
  // Check for sharp U-turn between non-trivial consecutive bearings.
  let prevVec: [number, number] | null = null;
  const kx = 111320 * Math.cos((coordinates[0][1] * Math.PI) / 180);
  const ky = 110540;
  for (let i = 1; i < coordinates.length; i++) {
    const dx = (coordinates[i][0] - coordinates[i - 1][0]) * kx;
    const dy = (coordinates[i][1] - coordinates[i - 1][1]) * ky;
    const len = Math.hypot(dx, dy);
    if (len < 3) continue;
    const ux = dx / len;
    const uy = dy / len;
    if (prevVec && prevVec[0] * ux + prevVec[1] * uy < -0.866) return true;
    prevVec = [ux, uy];
  }
  // Check for lollipop/spur retracing: path travels >= 30 m and returns within 18 m of an earlier point.
  for (let i = 0; i < coordinates.length; i++) {
    for (let j = i + 2; j < coordinates.length; j++) {
      const span = cumDist[j] - cumDist[i];
      if (span < 30) continue;
      if (span > 1200) break;
      if (coordinateDistanceM(coordinates[i], coordinates[j]) <= 18) return true;
    }
  }
  return false;
}

/**
 * Slices the bus reference polyline monotonically between two consecutive anchors.
 */
export function sliceReferenceBetween(
  reference: Coordinates,
  from: readonly [number, number],
  to: readonly [number, number],
  startHintIdx = 0,
): { segment: Coordinates; endIdx: number } {
  const nearestFrom = (point: readonly [number, number], start: number): number => {
    let best = start;
    let bestDist = Infinity;
    for (let i = start; i < reference.length; i++) {
      const d = coordinateDistanceM(point, reference[i]);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    return best;
  };
  const fromIdx = nearestFrom(from, Math.max(0, Math.min(startHintIdx, reference.length - 1)));
  const toIdx = nearestFrom(to, fromIdx);
  const segment = reference.slice(fromIdx, Math.max(fromIdx + 2, toIdx + 1));
  return {
    segment: segment.length >= 2 ? segment : [reference[fromIdx], reference[Math.min(reference.length - 1, fromIdx + 1)]],
    endIdx: toIdx,
  };
}

/** Finds the point on `refSeg` furthest from `candidate`, along with its distance in metres. */
function maxDriftFromReference(refSeg: Coordinates, candidate: Coordinates): { point: [number, number]; distanceM: number } {
  let bestDist = 0;
  let bestPoint: [number, number] = refSeg[0];
  for (const p of refSeg) {
    const d = distanceToPathM(p, candidate);
    if (d > bestDist) {
      bestDist = d;
      bestPoint = p;
    }
  }
  return { point: bestPoint, distanceM: bestDist };
}

export class LocalPedestrianEngine implements PedestrianEngine {
  constructor(private readonly url: string) {
    const parsed = new URL(url);
    if (parsed.hostname !== '127.0.0.1' || parsed.protocol !== 'http:') {
      throw new Error('Routing must use the local engine');
    }
  }

  private async request(path: string, body: Record<string, unknown>): Promise<unknown | null> {
    const response = await fetch(`${this.url}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    const value: unknown = await response.json();
    if (!response.ok) {
      // Input/coverage failures are route-level unavailable results; engine/resource failures abort the build.
      if (response.status === 400 && record(value) && [171, 172, 442, 443].includes(Number(value.error_code))) {
        return null;
      }
      throw new Error(`Valhalla ${path} HTTP ${response.status}: ${JSON.stringify(value)}`);
    }
    return value;
  }

  private options = {
    pedestrian: {
      use_ferry: 0,
      walkway_factor: 0.5,
      sidewalk_factor: 0.5,
      driveway_factor: 10,
      alley_factor: 5,
      walking_speed: 10,
    },
  };

  private async trace(coordinates: Coordinates, shapeMatch: 'map_snap' | 'walk_or_snap' = 'walk_or_snap'): Promise<Trace | null> {
    const value = await this.request('trace_attributes', {
      shape: coordinates.map(([lon, lat]) => ({ lon, lat })),
      costing: 'pedestrian',
      costing_options: this.options,
      shape_match: shapeMatch,
      trace_options: { search_radius: shapeMatch === 'walk_or_snap' ? 25 : 50, breakage_distance: 2000 },
      filters: {
        action: 'include',
        attributes: [
          'shape',
          'edge.way_id',
          'edge.begin_shape_index',
          'edge.end_shape_index',
          'matched.point',
          'matched.type',
          'matched.edge_index',
          'matched.begin_route_discontinuity',
          'matched.end_route_discontinuity',
        ],
      },
    });
    if (value === null || (record(value) && (value.shape === '' || (Array.isArray(value.edges) && value.edges.length === 0)))) {
      return null;
    }
    try {
      return parseTrace(value);
    } catch (e) {
      if (e instanceof Error && e.message === 'Invalid Valhalla shape') return null;
      throw e;
    }
  }

  async route(from: [number, number], to: [number, number]): Promise<CandidateResult> {
    return this.routeThrough([from, to]);
  }

  private async routeShape(
    locations: Array<{ lon: number; lat: number; type: 'break' | 'through' | 'via'; radius?: number }>,
  ): Promise<Coordinates | null> {
    const value = await this.request('route', {
      locations,
      costing: 'pedestrian',
      costing_options: this.options,
      directions_options: { units: 'kilometers' },
    });
    if (value === null) return null;
    if (
      !record(value) ||
      !record(value.trip) ||
      !Array.isArray(value.trip.legs) ||
      value.trip.legs.length !== 1 ||
      !record(value.trip.legs[0]) ||
      typeof value.trip.legs[0].shape !== 'string'
    ) {
      throw new Error('Invalid Valhalla route');
    }
    return decodePolyline(value.trip.legs[0].shape);
  }

  private async routeThrough(waypoints: Coordinates): Promise<CandidateResult> {
    const locations = waypoints.map(([lon, lat], i) => ({
      lon,
      lat,
      type: (i === 0 || i === waypoints.length - 1 ? 'break' : 'through') as 'break' | 'through',
      ...(i > 0 && i < waypoints.length - 1 ? { radius: 40 } : {}),
    }));
    const shape = await this.routeShape(locations);
    if (!shape) return { status: 'unavailable', reason: 'connection' };
    const trace = await this.trace(shape, 'walk_or_snap');
    if (!trace) return { status: 'unavailable', reason: 'matching' };
    return { status: 'candidate', candidate: { trace, reference: [waypoints[0], waypoints.at(-1)!] } };
  }

  /**
   * Routes a single inter-stop segment, optionally adding gentle walkable-street guidance
   * when the direct pedestrian path drifts >150 m from the bus reference without introducing double-backs.
   */
  private async routeGuidedSegment(
    from: [number, number],
    to: [number, number],
    refSeg: Coordinates,
    fromRadius: number,
    toRadius: number,
  ): Promise<Coordinates | null> {
    const direct = await this.routeShape([
      { lon: from[0], lat: from[1], type: 'break', radius: fromRadius },
      { lon: to[0], lat: to[1], type: 'break', radius: toRadius },
    ]);
    if (!direct) return null;

    let best = direct;
    let drift = maxDriftFromReference(refSeg, best);
    if (drift.distanceM <= 150) return best;

    const refLen = pathLengthM(refSeg);
    const maxGuidedLen = Math.max(refLen * 1.35, refLen + 250);
    const guides: [number, number][] = [];

    for (let pass = 0; pass < 2 && drift.distanceM > 150; pass++) {
      const candidateGuide = drift.point;
      if (guides.some((g) => coordinateDistanceM(g, candidateGuide) < 80)) break;

      // Order guides along refSeg so Valhalla traverses them monotonically.
      const nextGuides = [...guides, candidateGuide].sort((a, b) => {
        const idxA = refSeg.reduce((bestI, p, idx) =>
          coordinateDistanceM(p, a) < coordinateDistanceM(refSeg[bestI], a) ? idx : bestI, 0);
        const idxB = refSeg.reduce((bestI, p, idx) =>
          coordinateDistanceM(p, b) < coordinateDistanceM(refSeg[bestI], b) ? idx : bestI, 0);
        return idxA - idxB;
      });

      const guided = await this.routeShape([
        { lon: from[0], lat: from[1], type: 'break', radius: fromRadius },
        ...nextGuides.map((g) => ({ lon: g[0], lat: g[1], type: 'through' as const, radius: 40 })),
        { lon: to[0], lat: to[1], type: 'break', radius: toRadius },
      ]);
      if (!guided) break;

      const touchesGuide = distanceToPathM(candidateGuide, guided) <= 60;
      const reasonableLen = pathLengthM(guided) <= maxGuidedLen;
      const nextDrift = maxDriftFromReference(refSeg, guided);
      const improvesDrift = nextDrift.distanceM < drift.distanceM * 0.8;

      if (touchesGuide && reasonableLen && improvesDrift && !hasDoubleBack(guided)) {
        best = guided;
        guides.push(candidateGuide);
        drift = nextDrift;
      } else {
        break;
      }
    }
    return best;
  }

  async match(reference: Coordinates, stops?: Coordinates): Promise<CandidateResult> {
    if (reference.length < 2) return { status: 'unavailable', reason: 'matching' };
    const start = reference[0];
    const end = reference.at(-1)!;

    // Build ordered anchors: Start -> intermediate stops (deduplicated) -> End.
    const intermediates: [number, number][] = [];
    if (stops && stops.length > 2) {
      for (const stop of stops.slice(1, -1)) {
        const prev = intermediates.length > 0 ? intermediates.at(-1)! : start;
        if (coordinateDistanceM(prev, stop) < 25 || coordinateDistanceM(stop, end) < 25) continue;
        intermediates.push(stop);
      }
    }
    const anchors: [number, number][] = [start, ...intermediates, end];

    const coordinates: Coordinates = [];
    const edges: MatchedEdge[] = [];
    const appendTrace = (partCoords: Coordinates, partEdges: MatchedEdge[]) => {
      if (coordinates.length === 0) {
        coordinates.push(...partCoords);
        edges.push(...partEdges);
        return;
      }
      const offset = coordinates.length - 1;
      coordinates.push(...partCoords.slice(1));
      for (const edge of partEdges) {
        edges.push({
          way_id: edge.way_id,
          begin_shape_index: edge.begin_shape_index + offset,
          end_shape_index: edge.end_shape_index + offset,
        });
      }
    };

    let currentFrom = anchors[0];
    let isFirst = true;
    let refHintIdx = 0;

    for (let i = 1; i < anchors.length; i++) {
      const target = anchors[i];
      const isLast = i === anchors.length - 1;
      if (!isFirst && coordinateDistanceM(currentFrom, target) < 5) {
        if (!isLast) continue;
      }

      const { segment: refSeg, endIdx } = sliceReferenceBetween(reference, currentFrom, target, refHintIdx);
      const fromRadius = isFirst ? 35 : 0;
      const toRadius = isLast ? 35 : 40;

      const shape = await this.routeGuidedSegment(currentFrom, target, refSeg, fromRadius, toRadius);
      if (!shape) {
        // Intermediate stop is unreachable on the pedestrian network: skip it and continue to the next stop.
        if (!isLast) continue;
        return { status: 'unavailable', reason: 'connection' };
      }
      if (pathLengthM(shape) < 0.5) {
        refHintIdx = endIdx;
        if (!isLast) continue;
        break;
      }

      const segTrace = await this.trace(shape, 'walk_or_snap');
      if (!segTrace || !continuousTrace(segTrace)) {
        if (!isLast) continue;
        return { status: 'unavailable', reason: 'disconnected' };
      }

      // Ensure exact continuity with the previous segment's end coordinate.
      if (!isFirst && coordinateDistanceM(currentFrom, segTrace.coordinates[0]) > 5) {
        if (!isLast) continue;
        return { status: 'unavailable', reason: 'disconnected' };
      }

      appendTrace(segTrace.coordinates, segTrace.edges);
      currentFrom = coordinates.at(-1)!;
      isFirst = false;
      refHintIdx = endIdx;
    }

    if (coordinates.length < 2 || edges.length === 0) {
      return { status: 'unavailable', reason: 'matching' };
    }

    const merged: Trace = {
      coordinates,
      edges,
      points: edges.map((_, edge_index) => ({ type: 'matched', edge_index })),
    };
    return continuousTrace(merged)
      ? { status: 'candidate', candidate: { trace: merged, reference } }
      : { status: 'unavailable', reason: 'disconnected' };
  }
}

/** Fetch tags for exactly the matched way IDs from the same local PBF used to build tiles. */
export async function readWayTags(pbf: string, ids: number[]): Promise<Map<number, WayTags>> {
  const uniqueIds = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!uniqueIds.length) return new Map();
  mkdirSync(resolve('.cache/runnable'), { recursive: true });
  const directory = await mkdtemp(resolve('.cache/runnable/tags-'));
  try {
    await writeFile(join(directory, 'ids'), uniqueIds.map((id) => `w${id}`).join('\n') + '\n');
    await command('osmium', ['getid', pbf, '--id-file', join(directory, 'ids'), '-r', '-o', join(directory, 'ways.osm.pbf')]);
    await command('osmium', [
      'export',
      join(directory, 'ways.osm.pbf'),
      '-f',
      'geojsonseq',
      '--add-unique-id=type_id',
      '-o',
      join(directory, 'ways.jsonseq'),
    ]);
    const tags = new Map<number, WayTags>();
    for await (const line of createInterface({ input: createReadStream(join(directory, 'ways.jsonseq')), crlfDelay: Infinity })) {
      const cleaned = line.replace(/^\x1e/, '').trim();
      if (!cleaned) continue;
      const value: unknown = JSON.parse(cleaned);
      if (!record(value) || !record(value.properties)) throw new Error('Invalid osmium tag export');
      const properties = value.properties;
      const rawId = typeof value.id === 'string' ? value.id : typeof properties['@id'] === 'string' ? properties['@id'] : null;
      const id = rawId ? /^w(\d+)$/.exec(rawId) : null;
      if (!id) continue;
      const way: WayTags = {};
      for (const [key, val] of Object.entries(properties)) {
        if (!key.startsWith('@') && typeof val === 'string') way[key] = val;
      }
      tags.set(Number(id[1]), way);
    }
    return tags;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function readCandidate(file: string): Promise<CandidateResult> {
  const value: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!record(value)) throw new Error('Invalid runnable build cache');
  if (value.status === 'unavailable' && ['matching', 'connection', 'disconnected'].includes(String(value.reason))) {
    return { status: 'unavailable', reason: value.reason as UnavailableReason };
  }
  if (
    value.status !== 'candidate' ||
    !record(value.candidate) ||
    !validCoordinates(value.candidate.reference) ||
    !record(value.candidate.trace) ||
    !validCoordinates(value.candidate.trace.coordinates)
  ) {
    throw new Error('Invalid runnable build cache');
  }
  // Cache only raw engine responses; source access and continuity are always revalidated before publication.
  const trace = value.candidate.trace;
  const coordinates = trace.coordinates;
  if (!validCoordinates(coordinates)) throw new Error('Invalid runnable build cache');
  return {
    status: 'candidate',
    candidate: {
      reference: value.candidate.reference,
      trace: parseTraceParts(coordinates, trace.edges, trace.points),
    },
  };
}

export function loadConfiguredConnectors(path: string): ConfiguredConnectorPair[] {
  if (!existsSync(path)) return [];
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!record(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.pairs)) {
    throw new Error(`Invalid connector config: ${path}`);
  }
  return raw.pairs.map((item) => {
    if (
      !record(item) ||
      typeof item.fromKey !== 'string' ||
      typeof item.fromReversed !== 'boolean' ||
      typeof item.toKey !== 'string' ||
      typeof item.toReversed !== 'boolean'
    ) {
      throw new Error(`Invalid connector pair in ${path}`);
    }
    return {
      fromKey: item.fromKey,
      fromReversed: item.fromReversed,
      toKey: item.toKey,
      toReversed: item.toReversed,
      note: typeof item.note === 'string' ? item.note : undefined,
    };
  });
}

export interface PreparedRouteEntry {
  category: Category;
  identity: RouteIdentity;
  path: PreparedPath;
}

export interface ConnectorPair {
  from: PreparedRouteEntry;
  to: PreparedRouteEntry;
  fromEnd: [number, number];
  toStart: [number, number];
}

export function enumerateConnectorPairs(
  routes: readonly PreparedRouteEntry[],
  configuredPairs: readonly ConfiguredConnectorPair[],
  radiusM = 500,
): ConnectorPair[] {
  const available = routes.filter(
    (entry): entry is PreparedRouteEntry & { path: { status: 'available'; coordinates: Coordinates } } =>
      entry.path.status === 'available',
  );
  const byDir = new Map<string, (typeof available)[number]>();
  for (const entry of available) {
    byDir.set(`${entry.identity.key}:${entry.identity.reversed ? 'r' : 'f'}`, entry);
  }
  const seen = new Set<string>();
  const pairs: ConnectorPair[] = [];
  const add = (from: (typeof available)[number], to: (typeof available)[number]) => {
    if (from.identity.key === to.identity.key) return;
    const fromEnd = from.path.coordinates.at(-1)!;
    const toStart = to.path.coordinates[0];
    if (fromEnd[0] === toStart[0] && fromEnd[1] === toStart[1]) return;
    const key = connectorKey(from.identity, to.identity);
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ from, to, fromEnd, toStart });
  };

  for (const from of available) {
    const fromEnd = from.path.coordinates.at(-1)!;
    for (const to of available) {
      if (from.identity.key === to.identity.key) continue;
      const toStart = to.path.coordinates[0];
      if (coordinateDistanceM(fromEnd, toStart) <= radiusM) add(from, to);
    }
  }
  for (const configured of configuredPairs) {
    const from = byDir.get(`${configured.fromKey}:${configured.fromReversed ? 'r' : 'f'}`);
    const to = byDir.get(`${configured.toKey}:${configured.toReversed ? 'r' : 'f'}`);
    if (from && to) add(from, to);
  }
  return pairs;
}

export async function inspectPbf(pbfPath: string, cacheDir: string): Promise<{ osmHash: string; osmDate: string }> {
  const infoRaw = await command('osmium', ['fileinfo', '-j', pbfPath]);
  const info: unknown = JSON.parse(infoRaw);
  const timestamp =
    record(info) && record(info.header) && record(info.header.option) && typeof info.header.option.timestamp === 'string'
      ? info.header.option.timestamp
      : null;
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) {
    throw new Error(`PBF header lacks a valid timestamp: ${pbfPath}`);
  }
  const st = statSync(pbfPath);
  const metaFile = join(cacheDir, 'pbf-meta.json');
  if (existsSync(metaFile)) {
    try {
      const cached: unknown = JSON.parse(readFileSync(metaFile, 'utf8'));
      if (
        record(cached) &&
        cached.path === resolve(pbfPath) &&
        cached.size === st.size &&
        cached.mtimeMs === st.mtimeMs &&
        typeof cached.osmHash === 'string' &&
        /^[a-f0-9]{64}$/.test(cached.osmHash)
      ) {
        return { osmHash: cached.osmHash, osmDate: timestamp };
      }
    } catch {
      // Recompute on corrupt meta cache.
    }
  }
  const osmHash = await fileHash(pbfPath);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    metaFile,
    JSON.stringify({ path: resolve(pbfPath), size: st.size, mtimeMs: st.mtimeMs, osmHash, osmDate: timestamp }, null, 2) + '\n',
  );
  return { osmHash, osmDate: timestamp };
}

export function corridorBbox(lines: readonly Line[]): [number, number, number, number] {
  let minLon = 180;
  let maxLon = -180;
  let minLat = 90;
  let maxLat = -90;
  for (const line of lines) {
    for (const [lon, lat] of line.coordinates) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
  }
  // Generous connected corridor buffer (~6-7 km on every side) so detours never clip prematurely.
  const padLon = 0.12;
  const padLat = 0.07;
  return [
    Number((minLon - padLon).toFixed(4)),
    Number((minLat - padLat).toFixed(4)),
    Number((maxLon + padLon).toFixed(4)),
    Number((maxLat + padLat).toFixed(4)),
  ];
}

export async function prepareCorridorPbf(
  swedenPbf: string,
  osmHash: string,
  bbox: [number, number, number, number],
  cacheDir: string,
): Promise<{ corridorPbf: string; corridorHash: string }> {
  const key = createHash('sha256').update(`${osmHash}:${bbox.join(',')}`).digest('hex').slice(0, 16);
  const corridorPbf = join(cacheDir, `corridor-${key}.osm.pbf`);
  if (!existsSync(corridorPbf)) {
    mkdirSync(cacheDir, { recursive: true });
    const tmp = `${corridorPbf}.tmp.osm.pbf`;
    await command('osmium', ['extract', '-b', bbox.join(','), '--strategy=complete_ways', '--overwrite', swedenPbf, '-o', tmp]);
  const { renameSync } = await import('node:fs');
  renameSync(tmp, corridorPbf);
  }
  return { corridorPbf, corridorHash: key };
}

/**
 * Filters the corridor PBF to ways that pass pedestrianWay(), so Valhalla snaps bus shapes
 * onto parallel footways/sidewalks rather than forbidden multi-lane carriageways.
 * Post-validation still checks every matched way_id against the unmodified corridor PBF.
 */
export async function preparePedestrianPbf(
  corridorPbf: string,
  corridorHash: string,
  cacheDir: string,
): Promise<{ pedestrianPbf: string; pedestrianHash: string }> {
  const key = createHash('sha256').update(`${corridorHash}:${RUNNABLE_POLICY}:ped-v1`).digest('hex').slice(0, 16);
  const pedestrianPbf = join(cacheDir, `pedestrian-${key}.osm.pbf`);
  if (existsSync(pedestrianPbf)) return { pedestrianPbf, pedestrianHash: key };

  const tmpDir = await mkdtemp(resolve(cacheDir, 'ped-'));
  try {
    await command('osmium', ['tags-filter', corridorPbf, 'w/highway', '--overwrite', '-o', join(tmpDir, 'hw.osm.pbf')]);
    await command('osmium', [
      'export',
      join(tmpDir, 'hw.osm.pbf'),
      '-f',
      'geojsonseq',
      '--add-unique-id=type_id',
      '--overwrite',
      '-o',
      join(tmpDir, 'hw.jsonseq'),
    ]);
    const allowed: string[] = [];
    for await (const line of createInterface({ input: createReadStream(join(tmpDir, 'hw.jsonseq')), crlfDelay: Infinity })) {
      const cleaned = line.replace(/^\x1e/, '').trim();
      if (!cleaned) continue;
      const value: unknown = JSON.parse(cleaned);
      if (!record(value) || !record(value.properties)) continue;
      const rawId = typeof value.id === 'string' ? value.id : typeof value.properties['@id'] === 'string' ? value.properties['@id'] : null;
      if (!rawId || !/^w\d+$/.test(rawId)) continue;
      const tags: WayTags = {};
      for (const [k, v] of Object.entries(value.properties)) {
        if (!k.startsWith('@') && typeof v === 'string') tags[k] = v;
      }
      if (pedestrianWay(tags)) allowed.push(rawId);
    }
    await writeFile(join(tmpDir, 'ids.txt'), allowed.join('\n') + '\n');
    const tmpOut = `${pedestrianPbf}.tmp.osm.pbf`;
    await command('osmium', ['getid', corridorPbf, '--id-file', join(tmpDir, 'ids.txt'), '-r', '--overwrite', '-o', tmpOut]);
    const { renameSync } = await import('node:fs');
    renameSync(tmpOut, pedestrianPbf);
    return { pedestrianPbf, pedestrianHash: key };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export async function prepareValhallaTiles(corridorPbf: string, corridorHash: string, cacheDir: string): Promise<string> {
  const key = createHash('sha256').update(`${corridorHash}:${VALHALLA_DIGEST}`).digest('hex').slice(0, 16);
  const tilesRoot = resolve(cacheDir, `tiles-${key}`);
  const readyMarker = join(tilesRoot, '.ready');
  if (existsSync(readyMarker)) return tilesRoot;

  mkdirSync(join(tilesRoot, 'tiles'), { recursive: true });
  const configJson = await command('docker', [
    'run',
    '--rm',
    '--cpus=2',
    '--memory=4g',
    VALHALLA_IMAGE,
    'valhalla_build_config',
    '--mjolnir-tile-dir',
    '/data/tiles',
    '--mjolnir-tile-extract',
    '',
    '--mjolnir-traffic-extract',
    '',
    '--mjolnir-admin',
    '',
    '--mjolnir-timezone',
    '',
  ]);
  writeFileSync(join(tilesRoot, 'valhalla.json'), configJson);

  await command('docker', [
    'run',
    '--rm',
    '--cpus=2',
    '--memory=4g',
    '-v',
    `${tilesRoot}:/data`,
    '-v',
    `${resolve(corridorPbf)}:/input/corridor.osm.pbf:ro`,
    VALHALLA_IMAGE,
    'valhalla_build_tiles',
    '-c',
    '/data/valhalla.json',
    '/input/corridor.osm.pbf',
  ]);
  writeFileSync(readyMarker, `${new Date().toISOString()}\n`);
  return tilesRoot;
}

export async function withValhallaService<T>(tilesRoot: string, work: (engine: LocalPedestrianEngine) => Promise<T>): Promise<T> {
  const containerId = (
    await command('docker', [
      'run',
      '-d',
      '--rm',
      '--cpus=2',
      '--memory=4g',
      '-p',
      '127.0.0.1::8002',
      '-v',
      `${resolve(tilesRoot)}:/data:ro`,
      VALHALLA_IMAGE,
      'valhalla_service',
      '/data/valhalla.json',
      '2',
    ])
  ).trim();
  try {
    const portLine = (await command('docker', ['port', containerId, '8002/tcp'])).trim().split('\n')[0];
    const port = portLine.split(':').pop();
    if (!port || !/^\d+$/.test(port)) throw new Error(`Failed to resolve Valhalla port: ${portLine}`);
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) break;
      } catch {
        // Still starting.
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    const status = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(2000) });
    if (!status.ok) throw new Error(`Valhalla /status failed with HTTP ${status.status}`);
    return await work(new LocalPedestrianEngine(baseUrl));
  } finally {
    await command('docker', ['rm', '-f', containerId]).catch(() => {});
  }
}

async function mapConcurrent<T, R>(values: readonly T[], concurrency: number, work: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await work(values[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface BuildRunnableOptions {
  engine: PedestrianEngine;
  readTags: (wayIds: number[]) => Promise<Map<number, WayTags>>;
  build: RunnableBuildMetadata;
  configuredPairs?: readonly ConfiguredConnectorPair[];
  candidateCacheDir?: string;
  concurrency?: number;
}

export async function createRunnableSidecar(
  dataset: Dataset,
  options: BuildRunnableOptions,
): Promise<{
  transitRelease: string;
  build: RunnableBuildMetadata;
  runnable: Partial<Record<Category, AssetDescriptor>>;
  files: Map<string, string>;
}> {
  const transit = await splitDataset(dataset);
  const coveredLines = dataset.lines.filter((line) => RUNNABLE_CATEGORIES.includes(line.category));
  const concurrency = options.concurrency ?? 4;
  if (options.candidateCacheDir) mkdirSync(options.candidateCacheDir, { recursive: true });

  const cachedCall = async (cacheKey: string, compute: () => Promise<CandidateResult>): Promise<CandidateResult> => {
    if (!options.candidateCacheDir) return compute();
    const file = join(options.candidateCacheDir, `${cacheKey}.json`);
    if (existsSync(file)) {
      try {
        return await readCandidate(file);
      } catch {
        // Recompute on corrupt cache entry.
      }
    }
    const result = await compute();
    await writeFile(file, JSON.stringify(result));
    return result;
  };

  interface RouteTask {
    line: Line;
    reversed: boolean;
    identity: RouteIdentity;
    reference: Coordinates;
    stops?: Coordinates;
  }

  const routeTasks: RouteTask[] = [];
  for (const line of coveredLines) {
    for (const reversed of [false, true]) {
      const id = await lineIdentity(line, reversed);
      const reference: Coordinates = reversed ? [...line.coordinates].reverse() : [...line.coordinates];
      const stops: Coordinates | undefined = line.viaAt
        ? reversed
          ? [...line.viaAt].reverse()
          : [...line.viaAt]
        : undefined;
      routeTasks.push({ line, reversed, identity: id, reference, stops });
    }
  }

  const routeCandidates = await mapConcurrent(routeTasks, concurrency, async (task) => {
    const cacheKey = createHash('sha256')
      .update(
        JSON.stringify([
          'route',
          task.identity.geometryHash,
          task.reversed,
          options.build.osmHash,
          options.build.engine,
          options.build.policy,
        ]),
      )
      .digest('hex');
    const result = await cachedCall(cacheKey, () => options.engine.match(task.reference, task.stops));
    return { task, result };
  });

  // Collect way IDs for route candidates and validate routes first so connector endpoints use actual runnable endpoints.
  const routeWayIds: number[] = [];
  for (const { result } of routeCandidates) {
    if (result.status === 'candidate') {
      for (const edge of result.candidate.trace.edges) routeWayIds.push(edge.way_id);
    }
  }
  const routeTags = await options.readTags(routeWayIds);

  const preparedRoutes: PreparedRouteEntry[] = routeCandidates.map(({ task, result }) => ({
    category: task.line.category,
    identity: task.identity,
    path: result.status === 'candidate' ? validateCandidate(result.candidate, routeTags, false) : result,
  }));

  const connectorPairs = enumerateConnectorPairs(preparedRoutes, options.configuredPairs ?? [], 500);
  const connectorCandidates = await mapConcurrent(connectorPairs, concurrency, async (pair) => {
    const cacheKey = createHash('sha256')
      .update(
        JSON.stringify([
          'connector',
          pair.fromEnd,
          pair.toStart,
          options.build.osmHash,
          options.build.engine,
          options.build.policy,
        ]),
      )
      .digest('hex');
    const result = await cachedCall(cacheKey, () => options.engine.route(pair.fromEnd, pair.toStart));
    return { pair, result };
  });

  const connectorWayIds: number[] = [];
  for (const { result } of connectorCandidates) {
    if (result.status === 'candidate') {
      for (const edge of result.candidate.trace.edges) {
        if (!routeTags.has(edge.way_id)) connectorWayIds.push(edge.way_id);
      }
    }
  }
  const extraTags = await options.readTags(connectorWayIds);
  const allTags = new Map([...routeTags, ...extraTags]);

  const connectorsByCategory = new Map<Category, RunnableConnector[]>();
  for (const { pair, result } of connectorCandidates) {
    const path = result.status === 'candidate' ? validateCandidate(result.candidate, allTags, true) : result;
    const list = connectorsByCategory.get(pair.from.category) ?? [];
    list.push({ from: pair.from.identity, to: pair.to.identity, ...path });
    connectorsByCategory.set(pair.from.category, list);
  }

  const files = new Map<string, string>();
  const runnable: Partial<Record<Category, AssetDescriptor>> = {};
  for (const category of RUNNABLE_CATEGORIES) {
    const routes: RunnableRoute[] = preparedRoutes
      .filter((entry) => entry.category === category)
      .map((entry) => ({ ...entry.identity, ...entry.path }));
    if (!routes.length) continue;
    const connectors = connectorsByCategory.get(category) ?? [];
    const payload: RunnablePayload = { schemaVersion: 1, category, routes, connectors };
    const text = JSON.stringify(payload);
    const hash = createHash('sha256').update(text).digest('hex');
    const file = `extras/runnable/${category}.${hash}.json`;
    files.set(file, text);
    runnable[category] = { file, hash, count: routes.length, bytes: Buffer.byteLength(text) };
    const availableRoutes = routes.filter((r) => r.status === 'available').length;
    const availableConnectors = connectors.filter((c) => c.status === 'available').length;
    console.log(
      `Runnable ${category}: ${availableRoutes}/${routes.length} directions, ${availableConnectors}/${connectors.length} connectors`,
    );
  }

  return { transitRelease: transit.manifest.release, build: options.build, runnable, files };
}

export async function writeRunnableSidecar(
  dataset: Dataset,
  outDir: string,
  options: BuildRunnableOptions,
): Promise<void> {
  const { transitRelease, build, runnable, files } = await createRunnableSidecar(dataset, options);
  const extrasDir = `${outDir}/extras/runnable`;
  mkdirSync(extrasDir, { recursive: true });
  for (const [file, text] of files) writeFileSync(`${outDir}/${file}`, text);

  const manifestPath = `${outDir}/route-extras-manifest.json`;
  let merged: Record<string, unknown> = { schemaVersion: 1, transitRelease };
  if (existsSync(manifestPath)) {
    const existing: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (record(existing) && existing.transitRelease === transitRelease) {
      merged = { ...existing };
    }
  }
  merged.runnableBuild = build;
  merged.runnable = runnable;
  writeFileSync(manifestPath, JSON.stringify(merged, null, 2) + '\n');

  for (const filename of readdirSync(extrasDir)) {
    if (
      /^(stadsbuss|stombuss|express|industri|tram)\.[a-f0-9]{64}\.json$/.test(filename) &&
      !files.has(`extras/runnable/${filename}`)
    ) {
      unlinkSync(`${extrasDir}/${filename}`);
    }
  }
}

export async function validateRunnableSidecar(dataset: Dataset, outDir: string): Promise<void> {
  const manifestPath = `${outDir}/route-extras-manifest.json`;
  if (!existsSync(manifestPath)) return;
  const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const section = parseRunnableManifestSection(raw);
  if (!section) return;

  const transit = await splitDataset(dataset);
  if (section.transitRelease !== transit.manifest.release) {
    throw new Error('Runnable sidecar transit release mismatch');
  }
  const expectedCategories = RUNNABLE_CATEGORIES.filter((category) => dataset.lines.some((line) => line.category === category));
  if (Object.keys(section.runnable).length !== expectedCategories.length) {
    throw new Error('Runnable category coverage differs');
  }
  for (const category of expectedCategories) {
    const descriptor = section.runnable[category];
    if (!descriptor) throw new Error(`Missing runnable descriptor: ${category}`);
    const expectedLines = dataset.lines.filter((line) => line.category === category);
    const allowedKeys = new Set(expectedLines.map((line) => line.key));
    const text = readFileSync(`${outDir}/${descriptor.file}`, 'utf8');
    const payload = await parseRunnablePayload(text, descriptor, category, allowedKeys);
    if (payload.routes.length !== expectedLines.length * 2) {
      throw new Error(`Runnable direction count differs for ${category}: ${payload.routes.length} !== ${expectedLines.length * 2}`);
    }
    const routeIds = new Set(payload.routes.map((r) => identityKey(r)));
    for (const line of expectedLines) {
      for (const reversed of [false, true]) {
        const id = await lineIdentity(line, reversed);
        if (!routeIds.has(identityKey(id))) {
          throw new Error(`Missing runnable direction for ${line.key} (reversed=${reversed})`);
        }
      }
    }
  }
}
