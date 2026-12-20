import { describe, expect, it } from 'vitest';
import { lineIdentity, RUNNABLE_POLICY, type Coordinates } from '../../src/domain/runnable';
import type { Dataset, Line } from '../../src/domain/types';
import {
  continuousTrace,
  createRunnableSidecar,
  decodePolyline,
  enumerateConnectorPairs,
  hasDoubleBack,
  parseTrace,
  pedestrianWay,
  sliceReferenceBetween,
  validateCandidate,
  type CandidateResult,
  type PedestrianEngine,
  type Trace,
  type WayTags,
} from './runnable';

const makeLine = (key: string, category: Line['category'], coordinates: Coordinates): Line => ({
  key,
  number: key,
  label: `Line ${key}`,
  category,
  tags: [],
  from: 'A',
  to: 'B',
  lengthM: 200,
  via: ['A', 'B'],
  coordinates,
});

const traceOf = (coordinates: Coordinates, wayId = 100): Trace => ({
  coordinates,
  edges: [{ way_id: wayId, begin_shape_index: 0, end_shape_index: coordinates.length - 1 }],
  points: coordinates.map(() => ({ type: 'matched', edge_index: 0 })),
});

describe('pedestrianWay access policy', () => {
  it('allows footways, residential streets, and secondary roads with sidewalks', () => {
    expect(pedestrianWay({ highway: 'footway' })).toBe(true);
    expect(pedestrianWay({ highway: 'residential' })).toBe(true);
    expect(pedestrianWay({ highway: 'secondary', sidewalk: 'both' })).toBe(true);
    expect(pedestrianWay({ highway: 'cycleway', foot: 'designated' })).toBe(true);
  });

  it('rejects motorways, ferries, conditional access, private ways, and primary roads without sidewalks', () => {
    expect(pedestrianWay(undefined)).toBe(false);
    expect(pedestrianWay({ highway: 'motorway' })).toBe(false);
    expect(pedestrianWay({ highway: 'footway', route: 'ferry' })).toBe(false);
    expect(pedestrianWay({ highway: 'residential', access: 'private' })).toBe(false);
    expect(pedestrianWay({ highway: 'residential', 'foot:conditional': 'no @ winter' })).toBe(false);
    expect(pedestrianWay({ highway: 'primary' })).toBe(false);
    expect(pedestrianWay({ highway: 'residential', tunnel: 'yes' })).toBe(false);
    expect(pedestrianWay({ highway: 'footway', tunnel: 'yes' })).toBe(true);
  });
});

function encodePolyline6(coords: Coordinates): string {
  let out = '';
  let prevLat = 0;
  let prevLon = 0;
  const encodeValue = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const [lon, lat] of coords) {
    const ilat = Math.round(lat * 1e6);
    const ilon = Math.round(lon * 1e6);
    encodeValue(ilat - prevLat);
    encodeValue(ilon - prevLon);
    prevLat = ilat;
    prevLon = ilon;
  }
  return out;
}

describe('trace continuity and candidate validation', () => {
  it('decodes Valhalla polyline6 coordinates', () => {
    const coords: Coordinates = [[11.97, 57.7], [11.971, 57.701]];
    expect(decodePolyline(encodePolyline6(coords))).toEqual(coords);
  });

  it('rejects discontinuities, unmatched points, and denied edges', () => {
    const coords: Coordinates = [[11.97, 57.7], [11.971, 57.7]];
    const tags = new Map<number, WayTags>([
      [100, { highway: 'footway' }],
      [200, { highway: 'motorway' }],
    ]);
    expect(validateCandidate({ trace: traceOf(coords, 100), reference: coords }, tags)).toEqual({
      status: 'available',
      coordinates: coords,
    });
    expect(validateCandidate({ trace: traceOf(coords, 200), reference: coords }, tags)).toEqual({
      status: 'unavailable',
      reason: 'access',
    });

    const broken: Trace = {
      ...traceOf(coords, 100),
      points: [{ type: 'matched', edge_index: 0 }, { type: 'unmatched' }],
    };
    expect(continuousTrace(broken)).toBe(false);
    expect(validateCandidate({ trace: broken, reference: coords }, tags)).toEqual({
      status: 'unavailable',
      reason: 'disconnected',
    });
  });

  it('accepts edge_walk traces without matched_points and enforces the 1.4x / +1.5 km length cap', () => {
    const shortCoords: Coordinates = [[11.97, 57.7], [11.975, 57.7]];
    const walked = parseTrace({
      shape: encodePolyline6(shortCoords),
      edges: [{ way_id: 100, begin_shape_index: 0, end_shape_index: 1 }],
    });
    expect(continuousTrace(walked)).toBe(true);

    // ~4.85 km reference (sampled every 500 m so vertices are <1 km apart)
    const ref: Coordinates = Array.from({ length: 11 }, (_, i) => [11.97 + i * 0.008, 57.7]);
    // ~7.5 km detour (> 1.4x of ~4.85 km) should be rejected as deviation
    const inflated: Coordinates = [
      ...Array.from({ length: 6 }, (_, i) => [11.97 + i * 0.008, 57.7 + i * 0.005] as [number, number]),
      ...Array.from({ length: 5 }, (_, i) => [12.01 + (i + 1) * 0.008, 57.725 - (i + 1) * 0.005] as [number, number]),
    ];
    const tags = new Map<number, WayTags>([[100, { highway: 'footway' }]]);
    expect(validateCandidate({ trace: traceOf(inflated, 100), reference: ref }, tags)).toEqual({
      status: 'unavailable',
      reason: 'deviation',
    });
  });

  it('detects out-and-back spurs and sharp U-turns while allowing normal turns', () => {
    const smoothL: Coordinates = [
      [11.97, 57.7],
      [11.972, 57.7],
      [11.972, 57.702],
    ];
    expect(hasDoubleBack(smoothL)).toBe(false);

    const hairpin: Coordinates = [
      [11.97, 57.7],
      [11.971, 57.7],
      [11.9701, 57.70001],
    ];
    expect(hasDoubleBack(hairpin)).toBe(true);

    const spur: Coordinates = [
      [11.97, 57.7],
      [11.97, 57.7005],
      [11.97015, 57.7005],
      [11.9701, 57.70005],
      [11.972, 57.7],
    ];
    expect(hasDoubleBack(spur)).toBe(true);
  });

  it('slices reference geometry monotonically between consecutive anchors', () => {
    const loopRef: Coordinates = [
      [11.97, 57.7],
      [11.975, 57.7],
      [11.975, 57.705],
      [11.97, 57.705],
      [11.97, 57.7],
    ];
    const first = sliceReferenceBetween(loopRef, loopRef[0], loopRef[2], 0);
    expect(first.endIdx).toBe(2);
    expect(first.segment).toEqual(loopRef.slice(0, 3));
    const second = sliceReferenceBetween(loopRef, loopRef[2], loopRef[4], first.endIdx);
    expect(second.endIdx).toBe(4);
    expect(second.segment).toEqual(loopRef.slice(2, 5));
  });
});

describe('connector enumeration and sidecar assembly', () => {
  it('prepares both directions, enumerates <=500m and configured pairs, and validates access', async () => {
    const lineA = makeLine('59', 'stadsbuss', [[11.97, 57.7], [11.972, 57.7]]);
    const lineB = makeLine('1', 'tram', [[11.973, 57.7], [11.975, 57.7]]); // ~60 m from lineA end
    const lineC = makeLine('60', 'stadsbuss', [[11.99, 57.7], [11.992, 57.7]]); // >1 km away
    const dataset: Dataset = {
      schemaVersion: 1,
      feedVersion: 'test',
      referenceDate: '20261220',
      generatedAt: '2026-12-20T00:00:00Z',
      lines: [lineA, lineB, lineC],
    };

    const engine: PedestrianEngine = {
      match: async (reference): Promise<CandidateResult> => ({
        status: 'candidate',
        candidate: { trace: traceOf(reference, 100), reference },
      }),
      route: async (from, to): Promise<CandidateResult> => {
        const mid: [number, number] = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
        return {
          status: 'candidate',
          candidate: { trace: traceOf([from, mid, to], 100), reference: [from, to] },
        };
      },
    };

    const sidecar = await createRunnableSidecar(dataset, {
      engine,
      readTags: async () => new Map([[100, { highway: 'footway' }]]),
      build: {
        osmHash: 'a'.repeat(64),
        osmDate: '2026-10-30T21:24:51Z',
        engine: `valhalla@sha256:${'b'.repeat(64)}`,
        policy: RUNNABLE_POLICY,
      },
      configuredPairs: [{ fromKey: '59', fromReversed: false, toKey: '60', toReversed: false }],
    });

    expect(Object.keys(sidecar.runnable).sort()).toEqual(['stadsbuss', 'tram']);
    const stadsbuss = JSON.parse(sidecar.files.get(sidecar.runnable.stadsbuss!.file)!);
    expect(stadsbuss.routes).toHaveLength(4); // 2 lines x 2 directions
    // 59(f)->1(f) within 500m, plus configured 59(f)->60(f), plus 59(f)->1(r) if within 500m
    const id59f = await lineIdentity(lineA, false);
    const id60f = await lineIdentity(lineC, false);
    expect(
      stadsbuss.connectors.some(
        (c: { from: typeof id59f; to: typeof id60f; status: string }) =>
          c.from.key === '59' && c.to.key === '60' && c.status === 'available',
      ),
    ).toBe(true);

    // Ensure enumerateConnectorPairs excludes same-line pairs.
    const pairs = enumerateConnectorPairs(
      [
        { category: 'stadsbuss', identity: id59f, path: { status: 'available', coordinates: lineA.coordinates } },
        { category: 'stadsbuss', identity: await lineIdentity(lineA, true), path: { status: 'available', coordinates: [...lineA.coordinates].reverse() } },
      ],
      [],
      500,
    );
    expect(pairs).toHaveLength(0);
  });
});
