import { courseStats, findSplitCandidate, sliceLineAtStop, type Course, type Leg } from './course';
import type { Line, LineMetadata } from './types';

export interface CourseChange {
  courseId: string;
  name: string;
  oldTotalM: number;
  newTotalM: number;
}

export interface Reconciled {
  courses: Course[];
  changes: CourseChange[];
}

const sameLine = (a: Line, b: Line) => JSON.stringify(a) === JSON.stringify(b);

/** Swaps each line leg for the current dataset's version of the same line. Split legs re-slice at their split stop; lines/stops no longer present keep their old copy. */
export function refreshLegs(legs: Leg[], lines: Line[], parentHashes?: ReadonlyMap<string, string>): Leg[] {
  const byKey = new Map(lines.map((l) => [l.key, l]));
  return legs.map((leg) => {
    if (leg.kind !== 'line') return leg;
    const cur = byKey.get(leg.line.key);
    if (!cur) return leg;
    if (leg.part) {
      const candidate = findSplitCandidate(cur, leg.part.splitStopName, leg.part.splitStopCoord);
      if (!candidate) return leg;
      const hash = parentHashes?.get(cur.key) ?? leg.part.parentGeometryHash;
      const [h1, h2] = sliceLineAtStop(cur, candidate, hash);
      const sliced = leg.part.half === 1 ? h1 : h2;
      const refreshed = { ...sliced, reversed: leg.reversed };
      return sameLine(refreshed.line, leg.line) && JSON.stringify(refreshed.part) === JSON.stringify(leg.part)
        ? leg
        : refreshed;
    }
    return !sameLine(cur, leg.line) ? { ...leg, line: cur } : leg;
  });
}

/** Line keys in a course whose split stop is no longer present in the refreshed dataset. */
export function missingSplitStopKeys(course: Course, lines: Line[]): string[] {
  const byKey = new Map(lines.map((l) => [l.key, l]));
  const out: string[] = [];
  for (const leg of course.legs) {
    if (leg.kind !== 'line' || !leg.part) continue;
    const cur = byKey.get(leg.line.key);
    if (cur && !findSplitCandidate(cur, leg.part.splitStopName, leg.part.splitStopCoord)) {
      out.push(leg.line.key);
    }
  }
  return out;
}

/** Line keys in a course that the dataset no longer contains. */
export function missingLineKeys(course: Course, lines: LineMetadata[]): string[] {
  const keys = new Set(lines.map((l) => l.key));
  return course.legs.flatMap((l) => (l.kind === 'line' && !keys.has(l.line.key) ? [l.line.key] : []));
}

export function previewRefresh(course: Course, lines: Line[]): CourseChange | null {
  const legs = refreshLegs(course.legs, lines);
  if (legs.every((l, i) => l === course.legs[i])) return null;
  return { courseId: course.id, name: course.name, oldTotalM: courseStats(course.legs).totalM, newTotalM: courseStats(legs).totalM };
}

/**
 * Monthly update: courses that are not completed and not pinned adopt the current route data.
 * Completed and pinned courses stay exactly as they are.
 */
export function reconcileCourses(courses: Course[], lines: Line[], now = new Date().toISOString()): Reconciled {
  const changes: CourseChange[] = [];
  const next = courses.map((c) => {
    if (c.status === 'Completed' || c.pinned) return c;
    const change = previewRefresh(c, lines);
    if (!change) return c;
    changes.push(change);
    return { ...c, legs: refreshLegs(c.legs, lines), updatedAt: now };
  });
  return { courses: changes.length ? next : courses, changes };
}
