import { haversineM, pathLengthM, type LatLon } from './geo';
import { lineLabel, localeTag, t } from '../i18n';
import { compareLineNumbers, type Line } from './types';

export type CourseStatus = 'NotCompleted' | 'Completed';
export type RouteStatus = 'NotPlanned' | 'NotCompleted' | 'Completed';

export interface RoutePart {
  /** Which half of the canonical (unreversed) line: 1 or 2. */
  half: 1 | 2;
  /** SHA-256 geometry hash of the full parent line, used to look up Elevation & Runnable GPX sidecars. */
  parentGeometryHash: string;
  /** Bus stop name (from line.viaAt) where the route is split. */
  splitStopName: string;
  /** Coordinates [lon, lat] of the split stop, used to disambiguate loops/repeated stop names on share & refresh. */
  splitStopCoord: [number, number];
  /** Canonical coordinate index where the parent line was sliced. */
  splitCoordIndex: number;
  /** Distance (m) along the canonical parent line where the split occurs, used for Elevation slicing. */
  splitDistanceM: number;
}

export interface SplitCandidate {
  stopIndex: number;
  name: string;
  coord: [number, number];
  splitCoordIndex: number;
  splitDistanceM: number;
  half1LengthM: number;
  half2LengthM: number;
}

/** A bus route run in one direction. The route is copied in, so the course survives data updates. */
export interface LineLeg {
  kind: 'line';
  line: Line;
  reversed: boolean;
  /** Present when this leg is one half of a split route (plan 086). */
  part?: RoutePart;
}

/** A leg without map geometry, with a distance typed in by hand. */
export interface ManualLeg {
  kind: 'manual';
  id: string;
  label: string;
  lengthM: number | null;
}

export type Leg = LineLeg | ManualLeg;

export interface Course {
  id: string;
  name: string;
  status: CourseStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** Set when a completed course was unlocked: it keeps its old route data until the user updates it. */
  pinned?: boolean;
  /** Names of the people who ran it (from the shared people list). Older courses have none. */
  participants?: string[];
  legs: Leg[];
}

export interface Option {
  line: Line;
  reversed: boolean;
  /** Straight-line distance from the current end; null when there is no known end to measure from. */
  gapM: number | null;
  /** True for the nearest route when nothing lies within the radius; it is offered anyway. */
  outside?: boolean;
}

export interface Gap {
  /** The gap lies between legs[afterIndex] and legs[afterIndex + 1]. */
  afterIndex: number;
  m: number;
}

export interface CourseStats {
  totalM: number;
  gaps: Gap[];
  gapM: number;
  /** True when a manual leg has no distance yet, so the total is a lower bound. */
  incomplete: boolean;
  startName: string | null;
  endName: string | null;
}

export const GAP_NOTE_THRESHOLD_M = 100;

const point = ([lon, lat]: [number, number]): LatLon => ({ lat, lon });

export function orientedCoordinates(leg: LineLeg): [number, number][] {
  return leg.reversed ? [...leg.line.coordinates].reverse() : leg.line.coordinates;
}

export function legStart(leg: Leg): LatLon | null {
  if (leg.kind === 'manual') return null;
  const c = leg.line.coordinates;
  return point(leg.reversed ? c[c.length - 1] : c[0]);
}

export function legEnd(leg: Leg): LatLon | null {
  if (leg.kind === 'manual') return null;
  const c = leg.line.coordinates;
  return point(leg.reversed ? c[0] : c[c.length - 1]);
}

export function legStartName(leg: Leg): string {
  return leg.kind === 'manual' ? leg.label : leg.reversed ? leg.line.to : leg.line.from;
}

export function legEndName(leg: Leg): string {
  return leg.kind === 'manual' ? leg.label : leg.reversed ? leg.line.from : leg.line.to;
}

export function legLabel(leg: Leg): string {
  if (leg.kind === 'manual') return leg.label;
  const base = lineLabel(leg.line);
  return leg.part ? `${base} (${leg.part.half}/2)` : base;
}

export function legLengthM(leg: Leg): number {
  return leg.kind === 'manual' ? (leg.lengthM ?? 0) : leg.line.lengthM;
}

export function courseStats(legs: Leg[]): CourseStats {
  const gaps: Gap[] = [];
  let lineSum = 0;
  let incomplete = false;
  legs.forEach((leg, i) => {
    lineSum += legLengthM(leg);
    if (leg.kind === 'manual' && leg.lengthM === null) incomplete = true;
    const next = legs[i + 1];
    if (!next) return;
    const a = legEnd(leg);
    const b = legStart(next);
    if (a && b) gaps.push({ afterIndex: i, m: haversineM(a, b) });
  });
  const gapM = gaps.reduce((s, g) => s + g.m, 0);
  return {
    totalM: lineSum + gapM,
    gaps,
    gapM,
    incomplete,
    startName: legs.length ? legStartName(legs[0]) : null,
    endName: legs.length ? legEndName(legs[legs.length - 1]) : null,
  };
}

export function formatDistance(m: number): string {
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toLocaleString(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
}

/** "9,7 km (200 m)": the bracket shows the summed gaps, only when they exceed 100 m. */
export function formatTotal(s: CourseStats): string {
  const base = formatDistance(s.totalM);
  const text = s.gapM > GAP_NOTE_THRESHOLD_M ? `${base} (${formatDistance(s.gapM)})` : base;
  return s.incomplete ? t('total.atLeast', { text }) : text;
}

/** Legs that can come next. With no legs, or after a manual leg, any unused line qualifies in both directions. */
export function nextOptions(lines: Line[], usedKeys: ReadonlySet<string>, legs: Leg[], radiusM: number): Option[] {
  const end = legs.length ? legEnd(legs[legs.length - 1]) : null;
  const out: Option[] = [];
  let nearest: Option | null = null;
  for (const line of lines) {
    if (usedKeys.has(line.key)) continue;
    for (const reversed of [false, true]) {
      if (!end) {
        out.push({ line, reversed, gapM: null });
        continue;
      }
      const start = legStart({ kind: 'line', line, reversed })!;
      const gapM = haversineM(end, start);
      if (gapM <= radiusM) out.push({ line, reversed, gapM });
      else if (!nearest || gapM < nearest.gapM!) nearest = { line, reversed, gapM, outside: true };
    }
  }
  // the nearest route is always offered, however far away, so the list is never a dead end
  if (nearest && out.length === 0) out.push(nearest);
  return out.sort((a, b) => (a.gapM ?? 0) - (b.gapM ?? 0) || compareLineNumbers(a.line.number, b.line.number));
}

export function usedLineKeys(courses: Course[], extra: Leg[] = []): Set<string> {
  const keys = new Set<string>();
  for (const leg of [...courses.flatMap((c) => c.legs), ...extra]) if (leg.kind === 'line') keys.add(leg.line.key);
  return keys;
}

export interface RoutePartsInfo {
  done: number;
  planned: number;
  total: 2;
  splitStopName: string;
  splitStopCoord: [number, number];
  courseIds: [string | null, string | null];
}

export interface RouteInfo {
  status: RouteStatus;
  courseId: string | null;
  courseName: string | null;
  parts?: RoutePartsInfo;
}

const SAME_STOP_TOLERANCE_M = 25;

/** Two line legs conflict if they claim the same full line, the same half, or halves with different split stops. */
export function legsConflict(a: LineLeg, b: LineLeg): boolean {
  if (a.line.key !== b.line.key) return false;
  if (!a.part || !b.part) return true;
  if (a.part.half === b.part.half) return true;
  if (a.part.splitStopName !== b.part.splitStopName) return true;
  const dist = haversineM(point(a.part.splitStopCoord), point(b.part.splitStopCoord));
  return dist > SAME_STOP_TOLERANCE_M;
}

export function courseLegsConflict(a: Course, b: Course): boolean {
  for (const la of a.legs) {
    if (la.kind !== 'line') continue;
    for (const lb of b.legs) {
      if (lb.kind === 'line' && legsConflict(la, lb)) return true;
    }
  }
  return false;
}

/** Finds all eligible intermediate bus stops where a full line can be split into two halves. */
export function splitCandidates(
  line: Line,
  isEligibleCoord?: (coord: [number, number]) => boolean,
): SplitCandidate[] {
  const coords = line.coordinates;
  const viaAt = line.viaAt;
  if (!viaAt || viaAt.length !== line.via.length || viaAt.length < 3 || coords.length < 3) return [];

  // Cumulative distance at each coordinate index along the canonical line
  const cumM: number[] = [0];
  for (let i = 1; i < coords.length; i++) {
    cumM.push(cumM[i - 1] + haversineM(point(coords[i - 1]), point(coords[i])));
  }

  const out: SplitCandidate[] = [];
  let minIdx = 1;
  for (let stopIndex = 1; stopIndex < viaAt.length - 1; stopIndex++) {
    const coord = viaAt[stopIndex];
    const name = line.via[stopIndex];
    if (!name) continue;
    if (isEligibleCoord && !isEligibleCoord(coord)) continue;

    // Nearest canonical coordinate index (monotonic search handles loops cleanly)
    let bestIdx = minIdx;
    let bestDist = Infinity;
    const stopPt = point(coord);
    for (let i = minIdx; i < coords.length - 1; i++) {
      const d = haversineM(point(coords[i]), stopPt);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (bestIdx < 1 || bestIdx >= coords.length - 1) continue;
    minIdx = bestIdx;

    const half1Coords = coords.slice(0, bestIdx + 1);
    const half2Coords = coords.slice(bestIdx);
    const half1LengthM = Math.round(pathLengthM(half1Coords));
    const half2LengthM = Math.round(pathLengthM(half2Coords));
    if (half1LengthM <= 0 || half2LengthM <= 0) continue;

    out.push({
      stopIndex,
      name,
      coord,
      splitCoordIndex: bestIdx,
      splitDistanceM: cumM[bestIdx],
      half1LengthM,
      half2LengthM,
    });
  }
  return out;
}

/** Picks the candidate whose split point is closest to half the route's total length. */
export function defaultSplitCandidate(candidates: readonly SplitCandidate[], lineLengthM: number): SplitCandidate | null {
  if (candidates.length === 0) return null;
  const target = lineLengthM / 2;
  let best = candidates[0];
  let bestDiff = Math.abs(best.half1LengthM - target);
  for (let i = 1; i < candidates.length; i++) {
    const diff = Math.abs(candidates[i].half1LengthM - target);
    if (diff < bestDiff) {
      best = candidates[i];
      bestDiff = diff;
    }
  }
  return best;
}

/** Finds the matching split stop on a (possibly refreshed) parent line by stop name + nearest coordinates. */
export function findSplitCandidate(
  line: Line,
  splitStopName: string,
  splitStopCoord: [number, number],
): SplitCandidate | null {
  const candidates = splitCandidates(line).filter((c) => c.name === splitStopName);
  if (candidates.length === 0) return null;
  const target = point(splitStopCoord);
  let best = candidates[0];
  let bestDist = haversineM(point(best.coord), target);
  for (let i = 1; i < candidates.length; i++) {
    const d = haversineM(point(candidates[i].coord), target);
    if (d < bestDist) {
      best = candidates[i];
      bestDist = d;
    }
  }
  return best;
}

/** Slices a full parent line at a chosen stop candidate into Half 1 and Half 2 LineLegs. */
export function sliceLineAtStop(
  line: Line,
  candidate: SplitCandidate,
  parentGeometryHash: string,
): [LineLeg, LineLeg] {
  const coords1 = line.coordinates.slice(0, candidate.splitCoordIndex + 1);
  const coords2 = line.coordinates.slice(candidate.splitCoordIndex);
  const via1 = line.via.slice(0, candidate.stopIndex + 1);
  const via2 = line.via.slice(candidate.stopIndex);
  const viaAt1 = line.viaAt ? line.viaAt.slice(0, candidate.stopIndex + 1) : undefined;
  const viaAt2 = line.viaAt ? line.viaAt.slice(candidate.stopIndex) : undefined;

  const line1: Line = {
    ...line,
    from: line.from,
    to: candidate.name,
    lengthM: Math.round(pathLengthM(coords1)),
    via: via1,
    ...(viaAt1 ? { viaAt: viaAt1 } : {}),
    coordinates: coords1,
  };
  const line2: Line = {
    ...line,
    from: candidate.name,
    to: line.to,
    lengthM: Math.round(pathLengthM(coords2)),
    via: via2,
    ...(viaAt2 ? { viaAt: viaAt2 } : {}),
    coordinates: coords2,
  };

  const basePart = {
    parentGeometryHash,
    splitStopName: candidate.name,
    splitStopCoord: candidate.coord,
    splitCoordIndex: candidate.splitCoordIndex,
    splitDistanceM: candidate.splitDistanceM,
  };
  return [
    { kind: 'line', line: line1, reversed: false, part: { ...basePart, half: 1 } },
    { kind: 'line', line: line2, reversed: false, part: { ...basePart, half: 2 } },
  ];
}

/** True when a split line has at least one half in a course and neither half is in a Completed course. */
export function canUnsplitLine(key: string, courses: readonly Course[]): boolean {
  let foundSplit = false;
  for (const c of courses) {
    for (const l of c.legs) {
      if (l.kind === 'line' && l.line.key === key && l.part) {
        if (c.status === 'Completed') return false;
        foundSplit = true;
      }
    }
  }
  return foundSplit;
}

export function routeInfo(key: string, courses: Course[]): RouteInfo {
  return routeStatuses(courses).get(key) ?? { status: 'NotPlanned', courseId: null, courseName: null };
}

export function routeStatuses(courses: Course[]): Map<string, RouteInfo> {
  const m = new Map<string, RouteInfo>();
  const splitEntries = new Map<
    string,
    {
      halves: Map<1 | 2, { courseId: string; courseName: string; completed: boolean; part: RoutePart }>;
    }
  >();

  for (const c of courses) {
    for (const l of c.legs) {
      if (l.kind !== 'line') continue;
      if (!l.part) {
        m.set(l.line.key, {
          status: c.status === 'Completed' ? 'Completed' : 'NotCompleted',
          courseId: c.id,
          courseName: c.name,
        });
      } else {
        const entry = splitEntries.get(l.line.key) ?? { halves: new Map() };
        entry.halves.set(l.part.half, {
          courseId: c.id,
          courseName: c.name,
          completed: c.status === 'Completed',
          part: l.part,
        });
        splitEntries.set(l.line.key, entry);
      }
    }
  }

  for (const [key, { halves }] of splitEntries) {
    if (m.has(key)) continue;
    const h1 = halves.get(1);
    const h2 = halves.get(2);
    const done = (h1?.completed ? 1 : 0) + (h2?.completed ? 1 : 0);
    const planned = (h1 ? 1 : 0) + (h2 ? 1 : 0);
    const sample = (h1 ?? h2)!;
    m.set(key, {
      status: done === 2 ? 'Completed' : 'NotCompleted',
      courseId: sample.courseId,
      courseName: sample.courseName,
      parts: {
        done,
        planned,
        total: 2,
        splitStopName: sample.part.splitStopName,
        splitStopCoord: sample.part.splitStopCoord,
        courseIds: [h1?.courseId ?? null, h2?.courseId ?? null],
      },
    });
  }

  return m;
}

export function sequenceLabel(legs: Leg[]): string {
  return legs.map(legLabel).join(' → ');
}

export const routeStatusLabel = (s: RouteStatus): string => t(`routeStatus.${s}`);

const hasLine = (legs: Leg[]) => legs.some((l) => l.kind === 'line');

/** Drops the first leg. Manual legs left at the front would have no start point, so they go too. */
export function removeFirst(legs: Leg[]): Leg[] {
  const rest = legs.slice(1);
  while (rest[0]?.kind === 'manual') rest.shift();
  return rest;
}

export function removeLast(legs: Leg[]): Leg[] {
  return legs.slice(0, -1);
}

export const canRemoveFirst = (legs: Leg[]) => hasLine(removeFirst(legs));
export const canRemoveLast = (legs: Leg[]) => legs.length > 1;

/** A split sits between legs[i - 1] and legs[i]; both halves must be non-empty and start with a real line. */
export function canSplitAt(legs: Leg[], i: number): boolean {
  return i >= 1 && i < legs.length && legs[i].kind === 'line';
}

export function splitAt(legs: Leg[], i: number): [Leg[], Leg[]] {
  if (!canSplitAt(legs, i)) throw new Error('Cannot split here');
  return [legs.slice(0, i), legs.slice(i)];
}

/** Reverses order and every line's direction. Not possible when a manual leg would end up first. */
export const canReverse = (legs: Leg[]) => legs.length > 0 && legs[legs.length - 1].kind === 'line';

export function reverseLegs(legs: Leg[]): Leg[] {
  if (!canReverse(legs)) throw new Error('Cannot reverse');
  return [...legs].reverse().map((l) => (l.kind === 'line' ? { ...l, reversed: !l.reversed } : l));
}
