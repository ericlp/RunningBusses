# 080 – Disable `other-bus` import

## Problem

Both the November and December 2026 monthly transit refreshes failed because Västtrafik's GTFS feed included regional non-Gothenburg bus routes (`other-bus`) absent from the public line registry (`9011014200900000`–`9011014201000000` in November; `9011014117100000`–`9011014118600000` in December). `other-bus` accounted for 692 routes (~12 MB) that are unlikely to be used, while causing recurring monthly refresh failures.

## Decision

Disable `other-bus` at import time via `"includeOtherBuses": false` in `config/lines.json`, without removing or rewriting `other-bus` support in the app, schema-2 split catalogue, offline cache, or UI.

- `scripts/transit/routes.ts` skips `other-bus` routes in `unclassifiedRoute`, `auditedPublicBus`, and `selectRoute` when `includeOtherBuses === false`.
- Gothenburg categories (`stadsbuss`, `stombuss`, `express`, `industri`, `tram`) and `ferry` remain imported and fail-closed on public registry, replacement-bus, and alias checks.
- The `other-bus` split payload remains a valid schema-2 asset with `count: 0`.
- Re-enabling regional buses only requires setting `"includeOtherBuses": true` in `config/lines.json`.
- E2E journeys that exercise `other-bus` (`e2e/category-data.mjs`, `e2e/regional.mjs`) fall back to synthetic `other-bus` fixture lines when `public/data/lines.json` contains none.
