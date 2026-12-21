import { describe, expect, it } from 'vitest';
import { makeBackup, mergeCourses, parseBackup } from './backup';
import {
  canUnsplitLine,
  defaultSplitCandidate,
  legsConflict,
  routeInfo,
  sliceLineAtStop,
  splitCandidates,
  type Course,
  type LineLeg,
} from './course';
import { buildCourseElevation, elevationProfileId, routeGeometryHash, sliceElevationProfile, type ElevationProfile } from './elevation';
import { missingSplitStopKeys, refreshLegs } from './reconcile';
import { eligibleSplitStops, reviewRunnable, sliceRunnableTrack, type RunnablePayload } from './runnable';
import { decodeShare, encodeShare } from './share';
import { computeProgress } from './stats';
import type { Line } from './types';

function makeLongLine(): Line {
  // 5 coordinates along a straight east-west line (~4 km total), 4 stops (2 intermediate)
  const coordinates: [number, number][] = [
    [11.90, 57.70],
    [11.92, 57.70],
    [11.94, 57.70],
    [11.96, 57.70],
    [11.98, 57.70],
  ];
  return {
    key: '16',
    number: '16',
    label: '16',
    category: 'stombuss',
    tags: [],
    from: 'Start',
    to: 'End',
    lengthM: 4760,
    via: ['Start', 'Stop A', 'Midpoint', 'End'],
    viaAt: [
      [11.90, 57.70],
      [11.92, 57.70],
      [11.94, 57.70],
      [11.98, 57.70],
    ],
    coordinates,
  };
}

function makeCourse(id: string, name: string, leg: LineLeg, status: Course['status'] = 'NotCompleted', participants?: string[]): Course {
  return {
    id,
    name,
    status,
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    completedAt: status === 'Completed' ? '2026-12-20' : null,
    ...(participants ? { participants } : {}),
    legs: [leg],
  };
}

describe('split route into two parts (plan 086)', () => {
  it('finds eligible intermediate stops, picks midpoint default, and slices cleanly', async () => {
    const line = makeLongLine();
    const candidates = splitCandidates(line);
    expect(candidates.map((c) => c.name)).toEqual(['Stop A', 'Midpoint']);
    const def = defaultSplitCandidate(candidates, line.lengthM)!;
    expect(def.name).toBe('Midpoint');

    const hash = await routeGeometryHash(line.coordinates);
    const [h1, h2] = sliceLineAtStop(line, def, hash);
    expect(h1.part?.half).toBe(1);
    expect(h2.part?.half).toBe(2);
    expect(h1.line.from).toBe('Start');
    expect(h1.line.to).toBe('Midpoint');
    expect(h2.line.from).toBe('Midpoint');
    expect(h2.line.to).toBe('End');
    expect(h1.line.lengthM + h2.line.lengthM).toBeGreaterThan(4500);

    // A line with only start & end stops cannot be split
    const noMiddle: Line = { ...line, via: ['Start', 'End'], viaAt: [line.viaAt![0], line.viaAt![3]] };
    expect(splitCandidates(noMiddle)).toEqual([]);
  });

  it('enforces complementary-half ownership, status derivation, auto-revert, and unsplit', async () => {
    const line = makeLongLine();
    const cand = defaultSplitCandidate(splitCandidates(line), line.lengthM)!;
    const hash = await routeGeometryHash(line.coordinates);
    const [h1, h2] = sliceLineAtStop(line, cand, hash);

    expect(legsConflict(h1, h2)).toBe(false);
    expect(legsConflict(h1, h1)).toBe(true);
    expect(legsConflict(h1, { kind: 'line', line, reversed: false })).toBe(true);

    const c1 = makeCourse('c1', '16 (1/2)', h1, 'NotCompleted');
    const c2 = makeCourse('c2', '16 (2/2)', h2, 'NotCompleted');

    expect(canUnsplitLine('16', [c1, c2])).toBe(true);
    expect(routeInfo('16', [c1, c2]).status).toBe('NotCompleted');
    expect(routeInfo('16', [c1, c2]).parts?.done).toBe(0);

    // Completing Half 1 leaves overall route NotCompleted (1/2 done) and locks unsplit
    const c1Done = makeCourse('c1', '16 (1/2)', h1, 'Completed', ['Alice']);
    expect(routeInfo('16', [c1Done, c2]).status).toBe('NotCompleted');
    expect(routeInfo('16', [c1Done, c2]).parts?.done).toBe(1);
    expect(canUnsplitLine('16', [c1Done, c2])).toBe(false);

    // Completing Half 2 marks overall route Completed (2/2 done)
    const c2Done = makeCourse('c2', '16 (2/2)', h2, 'Completed', ['Alice', 'Bob']);
    expect(routeInfo('16', [c1Done, c2Done]).status).toBe('Completed');
    expect(routeInfo('16', [c1Done, c2Done]).parts?.done).toBe(2);

    // Deleting both courses reverts automatically to NotPlanned
    expect(routeInfo('16', []).status).toBe('NotPlanned');
  });

  it('computes overall and per-person progress without double-counting split lines', async () => {
    const line = makeLongLine();
    const cand = defaultSplitCandidate(splitCandidates(line), line.lengthM)!;
    const hash = await routeGeometryHash(line.coordinates);
    const [h1, h2] = sliceLineAtStop(line, cand, hash);

    // Alice ran both halves; Bob ran only Half 2
    const c1 = makeCourse('c1', '16 (1/2)', h1, 'Completed', ['Alice']);
    const c2 = makeCourse('c2', '16 (2/2)', h2, 'Completed', ['Alice', 'Bob']);
    const progress = computeProgress([c1, c2], [line], ['Alice', 'Bob'], 5, ['stombuss']);

    expect(progress.total.lines).toBe(1);
    expect(progress.total.doneLines).toBe(1);

    const alice = progress.people.find((p) => p.name === 'Alice')!;
    const bob = progress.people.find((p) => p.name === 'Bob')!;
    expect(alice.completedLines).toBe(1);
    expect(alice.distanceM).toBe(h1.line.lengthM + h2.line.lengthM);
    expect(bob.completedLines).toBe(0);
    expect(bob.distanceM).toBe(h2.line.lengthM);
  });

  it('round-trips split courses through backups, merge, share links, and reconciliation', async () => {
    const line = makeLongLine();
    const cand = defaultSplitCandidate(splitCandidates(line), line.lengthM)!;
    const hash = await routeGeometryHash(line.coordinates);
    const [h1, h2] = sliceLineAtStop(line, cand, hash);

    const c1 = makeCourse('c1', '16 (1/2)', h1, 'Completed', ['Alice']);
    const c2 = makeCourse('c2', '16 (2/2)', h2, 'NotCompleted');

    // Backup round-trip & merge
    const parsed = parseBackup(JSON.stringify(makeBackup([c1, c2], 500, ['Alice'])));
    expect(parsed.ok).toBe(true);
    const merged = mergeCourses([c1], [c2], {});
    expect(merged.conflicts).toHaveLength(0);
    expect(merged.courses).toHaveLength(2);

    // Share link round-trip populates parentGeometryHash
    const payload = await encodeShare([c1, c2], '2026-12-20');
    const decoded = await decodeShare(payload, [line]);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.shared.backup.courses).toHaveLength(2);
      const leg1 = decoded.shared.backup.courses[0].legs[0] as LineLeg;
      expect(leg1.part?.half).toBe(1);
      expect(leg1.part?.splitStopName).toBe('Midpoint');
      expect(leg1.part?.parentGeometryHash).toBe(hash);
    }

    // Reconciliation re-slices on refreshed geometry and flags disappeared split stops
    const shiftedLine: Line = {
      ...line,
      coordinates: line.coordinates.map(([lon, lat]) => [lon, lat + 0.0002]),
      viaAt: line.viaAt!.map(([lon, lat]) => [lon, lat + 0.0002]),
    };
    const refreshed = refreshLegs([h1], [shiftedLine]);
    expect((refreshed[0] as LineLeg).line.coordinates[0][1]).toBeCloseTo(57.7002, 4);

    const withoutMidpoint: Line = {
      ...line,
      via: ['Start', 'Stop A', 'End'],
      viaAt: [line.viaAt![0], line.viaAt![1], line.viaAt![3]],
    };
    expect(missingSplitStopKeys(c1, [withoutMidpoint])).toEqual(['16']);
  });

  it('slices parent elevation profiles and runnable tracks for split legs', async () => {
    const line = makeLongLine();
    const cand = defaultSplitCandidate(splitCandidates(line), line.lengthM)!;
    const hash = await routeGeometryHash(line.coordinates);
    const [h1, h2] = sliceLineAtStop(line, cand, hash);

    const parentProfile: ElevationProfile = {
      schemaVersion: 1,
      routeKey: line.key,
      geometryHash: hash,
      lengthM: 4760,
      samples: [
        { distanceM: 0, elevationM: 10, estimated: false },
        { distanceM: 2380, elevationM: 30, estimated: false },
        { distanceM: 4760, elevationM: 20, estimated: false },
      ],
    };
    const sliced1 = sliceElevationProfile(parentProfile, h1.part!);
    expect(sliced1.samples[0].distanceM).toBe(0);
    expect(sliced1.samples.at(-1)!.distanceM).toBeCloseTo(h1.part!.splitDistanceM, 1);

    const profiles = new Map([[elevationProfileId(line.key, hash), parentProfile]]);
    const courseElev = await buildCourseElevation({ legs: [h1] }, profiles);
    expect(courseElev.summary.incomplete).toBe(false);
    expect(courseElev.summary.lowestM).toBeCloseTo(10, 0);

    // Runnable stop filtering & track slicing (forward and reversed)
    const runnableForward: [number, number][] = [
      [11.90, 57.70],
      [11.94, 57.70], // passes Midpoint, skips Stop A (~1.2 km off if Stop A were moved)
      [11.98, 57.70],
    ];
    const lineWithOffStop: Line = {
      ...line,
      viaAt: [
        [11.90, 57.70],
        [11.92, 57.71], // ~1.1 km away from runnableForward
        [11.94, 57.70],
        [11.98, 57.70],
      ],
    };
    const eligible = eligibleSplitStops(lineWithOffStop, runnableForward);
    expect(eligible.map((c) => c.name)).toEqual(['Midpoint']);

    const slicedFwd = sliceRunnableTrack(runnableForward, h1.part!, false);
    expect(slicedFwd).toEqual([[11.90, 57.70], [11.94, 57.70]]);

    const runnableRev: [number, number][] = [...runnableForward].reverse();
    const slicedRev = sliceRunnableTrack(runnableRev, h1.part!, true);
    expect(slicedRev).toEqual([[11.94, 57.70], [11.90, 57.70]]);

    const payload: RunnablePayload = {
      schemaVersion: 1,
      category: 'stombuss',
      routes: [
        { key: '16', geometryHash: hash, reversed: false, status: 'available', coordinates: runnableForward },
      ],
      connectors: [],
    };
    const review = await reviewRunnable(makeCourse('c1', '16 (1/2)', h1), [payload]);
    expect(review.coordinates).toEqual([[11.90, 57.70], [11.94, 57.70]]);

    // Chaining another leg at the mid-route split stop reports missing connector explicitly
    const chainedReview = await reviewRunnable(
      { ...makeCourse('c1', 'Chained', h1), legs: [h1, { ...h2, line: { ...h2.line, key: '16' } }] },
      [payload],
    );
    expect(chainedReview.parts[1].kind).toBe('connector');
  });
});
