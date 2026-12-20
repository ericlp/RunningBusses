# 086 – Split a long route into two parts

Status: todo (independent of [083](083-self-hosted-group-edition.md); works in both static GitHub Pages and self-hosted modes).

Goal: let a runner split a single long bus/tram route (for example a >20 km stombuss) into two shorter runnable halves so it can be planned and completed across two separate courses (e.g. ~10 km each while recovering from an injury).

## Why static transit files stay static

The published dataset (`public/data/`) remains immutable. Splitting a route is a **user-level course/leg decision** stored inside `UserStore` (IndexedDB in static mode, SQLite in hosted mode), not a modification of the transit files.

## Decisions

- **Strictly 2 halves, stop-only splitting:**
  - A route can be split into **2 halves** (no re-splitting into 3+ parts).
  - Splitting is allowed **only at an intermediate bus stop** (`viaAt` from [043](043-stop-markers.md)); routes without intermediate stops cannot be split.
  - When runnable GPX ([064](064-runnable-gpx.md)) is available for the line, **filter selectable split stops to stops the runnable track actually passes within `STOP_PASS_RADIUS_M`** (50 m) so both halves can slice the precomputed runnable track cleanly without runtime Valhalla routing.
  - Default the picker to the eligible stop closest to the midpoint by distance and preview both halves' lengths (e.g. `10.4 km` + `11.1 km`).
- **Data model (`src/domain/course.ts`):**
  - Extend `LineLeg` with an optional `part` descriptor when a leg represents one half of a line:
    ```ts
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
    ```
  - A partial `LineLeg` snapshots its `line` with the **sliced** `coordinates`, updated `from` / `to` endpoint names (using `splitStopName` at the cut), and recomputed `lengthM` for that half, while keeping the original `line.key`.
  - Existing unsplit legs have `part === undefined` — 100% backward compatible with existing courses.
- **Course membership, deletion & unsplitting:**
  - An unsplit leg for `line.key` conflicts with any other leg for `line.key`.
  - Half 1 and Half 2 sharing the same split stop may belong to **different courses** (completed on different dates or by different runners), and neither half can appear twice across courses or inside the same draft.
  - **Deleting a course with one half:** if Half 2 is still in another course, Half 1 becomes an available unplanned half. Once **0 halves** remain in any course, the route **automatically reverts** to a normal full line.
  - **Explicit Unsplit:** while neither half is in a `Completed` course, offer an "Unsplit" action to rejoin the line.
- **GPX export scope:**
  - GPX exports remain strictly on **routes and courses** as today (no arbitrary ad-hoc half-route export outside courses).
  - Split legs may be standalone one-leg courses or chained with other lines in a multi-leg course. Standalone split courses get full sliced runnable GPX; chaining another line directly at a mid-route split stop reports the missing precomputed connector explicitly in runnable review (bus-reference GPX remains available).
- **Route status, map & progress (kept simple):**
  - **Overall route status:** `Completed` **only** when both Half 1 and Half 2 are in completed courses; `NotCompleted` when at least one half is planned or completed (and not both completed).
  - **Browse map stays simple:** keep one status colour / one polyline per `line.key` on the browse map (no splitting one line into two differently-coloured tappable segments in `MapView.tsx`). When a course containing a half is selected in Plan mode, the map highlights that half's sliced geometry as usual.
  - **Per-person progress (`stats.ts`):**
    - A line counts toward a person's **completed line count** only when that person is listed as a participant on **both halves**.
    - A person's **completed kilometres** always sums the exact `lengthM` of each completed half they ran.
  - Show a subtle partial indicator (e.g. `1/2 delar klara` / `1/2 parts done`) in the line card and progress panel without double-counting the line in category totals.
- **Reconciliation, Elevation & Runnable GPX:**
  - **Reconciliation:** match `splitStopName` + nearest `splitStopCoord` on the updated line's `viaAt` stops to re-slice both halves and refresh `parentGeometryHash` / `splitCoordIndex` / `splitDistanceM`; flag for manual review if the stop disappeared.
  - **Elevation ([062](062-elevation-profile.md)):** look up the parent route's profile via `part.parentGeometryHash`, slice to `[0, splitDistanceM]` or `[splitDistanceM, parentLengthM]`, and shift distances to start at `0`.
  - **Runnable GPX ([064](064-runnable-gpx.md)):** look up the parent route's runnable track via `part.parentGeometryHash` + `reversed`, then slice at the coordinate closest to `part.splitStopCoord` (guaranteed within `STOP_PASS_RADIUS_M` by the stop filter).
- **Backups & share links:**
  - Backups serialize `part` as an optional field on `LineLeg` (validated on import; older backups without `part` load unchanged).
  - Share links extend `CompactLeg` optionally with `[half, splitStopName, lon, lat]` so the recipient snaps to the matching stop on their dataset without fragile coordinate indices.
- **All user-visible strings** added to `sv`, `en`, and `fr`.

## Validation

- Unit tests in `src/domain/`: `course.test.ts` (stop-only 2-way split, complementary-half uniqueness, auto-revert on delete, unsplit, stats), `stats.test.ts` (overall + per-person line count vs. km, no double-counting), `reconcile.test.ts` (stop + coord matching), `backup.test.ts`, `share.test.ts` (stop-based share round-trip), `elevation.test.ts` (`parentGeometryHash` lookup + slicing), `runnable.test.ts` (stop filtering + track slicing).
- New Playwright E2E journey (`e2e/split-route.mjs` registered in `e2e/run.mjs`) covering splitting a long route at an eligible stop, completing Half 1, verifying partial status, completing Half 2, and verifying full completion.
