import { describe, expect, it } from 'vitest';
import { contentHash } from './catalog';
import type { Course, LineLeg } from './course';
import {
  deviationPaths,
  lineIdentity,
  parseRunnableManifestSection,
  parseRunnablePayload,
  reviewRunnable,
  reviewRunnableLine,
  RUNNABLE_ATTRIBUTION,
  RUNNABLE_POLICY,
  runnableFileName,
  runnableTcxFileName,
  runnableToGpx,
  runnableToTcx,
  stopCoverage,
  type Coordinates,
  type RunnableConnector,
  type RunnablePayload,
  type RunnableRoute,
} from './runnable';
import type { Category, Line } from './types';

const makeLine = (key: string, category: Category, coordinates: Coordinates): Line => ({
  key,
  number: key,
  label: `Line ${key}`,
  category,
  tags: [],
  from: 'Start',
  to: 'End',
  lengthM: 200,
  via: ['Start', 'End'],
  coordinates,
});

const makeLeg = (line: Line, reversed = false): LineLeg => ({ kind: 'line', line, reversed });

const makeCourse = (legs: Course['legs']): Course => ({
  id: 'c1',
  name: 'Morning Run',
  status: 'NotCompleted',
  completedAt: null,
  pinned: false,
  legs,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
});

async function makePayload(category: Category, routes: RunnableRoute[], connectors: RunnableConnector[] = []) {
  const payload: RunnablePayload = { schemaVersion: 1, category, routes, connectors };
  const text = JSON.stringify(payload);
  const hash = await contentHash(text);
  return {
    payload,
    text,
    descriptor: {
      file: `extras/runnable/${category}.${hash}.json`,
      hash,
      count: routes.length,
      bytes: new TextEncoder().encode(text).length,
    },
  };
}

describe('runnable manifest and payload parsing', () => {
  it('returns null when a shared manifest only contains elevation', () => {
    const section = parseRunnableManifestSection({
      schemaVersion: 1,
      transitRelease: 'a'.repeat(64),
      buildVersion: 'cop-dem-glo30-v1',
      elevation: {},
    });
    expect(section).toBeNull();
  });

  it('validates runnable manifest metadata and asset descriptors', async () => {
    const line = makeLine('59', 'stadsbuss', [[11.97, 57.7], [11.972, 57.7]]);
    const id = await lineIdentity(line, false);
    const { descriptor } = await makePayload('stadsbuss', [
      { ...id, status: 'available', coordinates: [[11.97, 57.7], [11.972, 57.7]] },
    ]);
    const manifest = {
      schemaVersion: 1,
      transitRelease: 'a'.repeat(64),
      runnableBuild: {
        osmHash: 'b'.repeat(64),
        osmDate: '2026-10-30T21:24:51Z',
        engine: 'valhalla@sha256:' + 'c'.repeat(64),
        policy: RUNNABLE_POLICY,
      },
      runnable: { stadsbuss: descriptor },
    };
    expect(parseRunnableManifestSection(manifest)?.runnable.stadsbuss).toEqual(descriptor);
    expect(() =>
      parseRunnableManifestSection({ ...manifest, runnable: { ferry: { ...descriptor, file: `extras/runnable/ferry.${descriptor.hash}.json` } } }),
    ).toThrow();
    expect(() =>
      parseRunnableManifestSection({ ...manifest, runnableBuild: { ...manifest.runnableBuild, engine: 'valhalla:latest' } }),
    ).toThrow();
  });

  it('validates route membership, duplicates, and connector origin continuity in payloads', async () => {
    const lineA = makeLine('59', 'stadsbuss', [[11.97, 57.7], [11.972, 57.7]]);
    const lineB = makeLine('60', 'stadsbuss', [[11.973, 57.7], [11.975, 57.7]]);
    const idA = await lineIdentity(lineA, false);
    const idB = await lineIdentity(lineB, false);
    const good = await makePayload(
      'stadsbuss',
      [
        { ...idA, status: 'available', coordinates: [[11.97, 57.7], [11.972, 57.7]] },
        { ...idB, status: 'available', coordinates: [[11.973, 57.7], [11.975, 57.7]] },
      ],
      [{ from: idA, to: idB, status: 'available', coordinates: [[11.972, 57.7], [11.973, 57.7]] }],
    );
    expect((await parseRunnablePayload(good.text, good.descriptor, 'stadsbuss', new Set(['59', '60']))).routes).toHaveLength(2);

    await expect(
      parseRunnablePayload(good.text, good.descriptor, 'stadsbuss', new Set(['59'])),
    ).rejects.toThrow(/Unknown route/);

    const badOrigin = await makePayload(
      'stadsbuss',
      [{ ...idA, status: 'available', coordinates: [[11.97, 57.7], [11.972, 57.7]] }],
      [{ from: idA, to: idB, status: 'available', coordinates: [[11.9725, 57.7], [11.973, 57.7]] }],
    );
    await expect(parseRunnablePayload(badOrigin.text, badOrigin.descriptor, 'stadsbuss')).rejects.toThrow(/connector origin/);
  });
});

describe('deviation highlighting and course review', () => {
  it('highlights stretches that deviate more than 50 m from the reference bus route', () => {
    const reference: Coordinates = [[11.97, 57.7], [11.98, 57.7]];
    const runnable: Coordinates = [
      [11.97, 57.7],
      [11.973, 57.7001], // ~11 m off
      [11.975, 57.701],  // ~111 m off
      [11.978, 57.7001], // ~11 m off
      [11.98, 57.7],
    ];
    const deviations = deviationPaths(runnable, reference, 50);
    expect(deviations).toHaveLength(1);
    expect(deviations[0]).toEqual([
      [11.973, 57.7001],
      [11.975, 57.701],
      [11.978, 57.7001],
    ]);
  });

  it('assembles a single continuous track segment with validated connectors and exports GPX', async () => {
    const lineA = makeLine('59', 'stadsbuss', [[11.97, 57.7], [11.972, 57.7]]);
    const lineB = makeLine('1', 'tram', [[11.973, 57.7], [11.975, 57.7]]);
    const idA = await lineIdentity(lineA, false);
    const idB = await lineIdentity(lineB, true);
    const payloadA = (
      await makePayload(
        'stadsbuss',
        [{ ...idA, status: 'available', coordinates: [[11.97, 57.7], [11.972, 57.7]] }],
        [{ from: idA, to: idB, status: 'available', coordinates: [[11.972, 57.7], [11.9725, 57.7002], [11.975, 57.7]] }],
      )
    ).payload;
    const payloadB = (
      await makePayload('tram', [{ ...idB, status: 'available', coordinates: [[11.975, 57.7], [11.973, 57.7]] }])
    ).payload;

    const course = makeCourse([makeLeg(lineA, false), makeLeg(lineB, true)]);
    const review = await reviewRunnable(course, [payloadA, payloadB]);
    expect(review.parts.map((p) => p.path.status)).toEqual(['available', 'available', 'available']);
    expect(review.coordinates).toEqual([
      [11.97, 57.7],
      [11.972, 57.7],
      [11.9725, 57.7002],
      [11.975, 57.7],
      [11.973, 57.7],
    ]);
    expect(review.lengthM).toBeGreaterThan(0);

    const gpx = runnableToGpx(course.name, review);
    expect(gpx.match(/<trkseg>/g)).toHaveLength(1);
    expect(gpx).toContain(RUNNABLE_ATTRIBUTION);
    expect(runnableFileName(course)).toBe('morning-run-runnable.gpx');
  });

  it('blocks export with explicit reasons for historical snapshots, manual/ferry legs, and missing connectors', async () => {
    const currentLine = makeLine('59', 'stadsbuss', [[11.97, 57.7], [11.972, 57.7]]);
    const oldLine = makeLine('59', 'stadsbuss', [[11.97, 57.7], [11.9725, 57.7]]);
    const ferry = makeLine('vt.f1', 'ferry', [[11.96, 57.7], [11.965, 57.7]]);
    const idCurrent = await lineIdentity(currentLine, false);
    const payload = (
      await makePayload('stadsbuss', [{ ...idCurrent, status: 'available', coordinates: [[11.97, 57.7], [11.972, 57.7]] }])
    ).payload;

    const historicalReview = await reviewRunnable(makeCourse([makeLeg(oldLine)]), [payload]);
    expect(historicalReview.coordinates).toBeNull();
    expect(historicalReview.parts[0].path).toEqual({ status: 'unavailable', reason: 'historical' });
    expect(() => runnableToGpx('Old', historicalReview)).toThrow();

    const mixedReview = await reviewRunnable(
      makeCourse([
        makeLeg(currentLine),
        { kind: 'manual', id: 'm1', label: 'Manual 1', lengthM: 500 },
        makeLeg(ferry),
      ]),
      [payload],
    );
    expect(mixedReview.parts.map((p) => p.path)).toEqual([
      { status: 'available', coordinates: [[11.97, 57.7], [11.972, 57.7]] },
      { status: 'unavailable', reason: 'connection' },
      { status: 'unavailable', reason: 'manual' },
      { status: 'unavailable', reason: 'connection' },
      { status: 'unavailable', reason: 'ferry' },
    ]);
  });

  it('reports passed and missed bus stops in running order for both courses and single lines', async () => {
    const line: Line = {
      ...makeLine('59', 'stadsbuss', [[11.97, 57.7], [11.975, 57.7], [11.98, 57.7]]),
      via: ['Brunnsparken', 'Korsvägen', 'Liseberg'],
      viaAt: [
        [11.97, 57.7],
        [11.975, 57.7015], // ~167 m away from the runnable path
        [11.98, 57.7],
      ],
    };
    const id = await lineIdentity(line, false);
    const payload = (
      await makePayload('stadsbuss', [
        { ...id, status: 'available', coordinates: [[11.97, 57.7], [11.975, 57.7], [11.98, 57.7]] },
      ])
    ).payload;
    expect(stopCoverage([[11.97, 57.7], [11.98, 57.7]], line, false)).toEqual({
      passed: 2,
      total: 3,
      missed: ['Korsvägen'],
      waypoints: [
        { name: 'Brunnsparken', coord: [11.97, 57.7] },
        { name: 'Liseberg', coord: [11.98, 57.7] },
      ],
    });
    const review = await reviewRunnableLine(line, false, [payload]);
    expect(review.stopsPassed).toBe(2);
    expect(review.stopsTotal).toBe(3);
    expect(review.missedStops).toEqual(['Korsvägen']);
    const elevation = {
      points: [
        { distanceM: 0, courseDistanceM: 0, elevationM: 10, estimated: false },
        { distanceM: 200, courseDistanceM: 200, elevationM: 30, estimated: false },
      ],
      summary: {
        ascentM: 20,
        descentM: 0,
        lowestM: 10,
        highestM: 30,
        steepest200m: null,
        coveredM: 200,
        totalM: 200,
        incomplete: false,
      },
    };
    const gpx = runnableToGpx(line.label, review, elevation);
    expect(gpx).toContain('<type>running</type>');
    expect(gpx).not.toContain('<wpt');
    expect(gpx).toContain('<ele>10.0</ele>');
    expect(gpx).toContain('<ele>30.0</ele>');

    const tcx = runnableToTcx(line.label, review, elevation);
    expect(tcx).toContain('<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">');
    expect(tcx).toContain('<AltitudeMeters>10.0</AltitudeMeters>');
    expect(tcx).toContain('<AltitudeMeters>30.0</AltitudeMeters>');
    expect(tcx).toContain('<CoursePoint><Name>Brunnsparken</Name><Time>2026-01-01T00:00:00.000Z</Time>');
    expect(tcx).toContain('<PointType>Generic</PointType><Notes>Line 59</Notes></CoursePoint>');
    expect(tcx).toContain('<CoursePoint><Name>Liseberg</Name>');
    expect(tcx).not.toContain('Korsvägen');
    expect(runnableTcxFileName(makeCourse([{ kind: 'line', line, reversed: false }]))).toBe('morning-run-runnable.tcx');
  });
});
