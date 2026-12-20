# 081 - Ephemeral port for browser journeys

## Context

`e2e/run.mjs` previously hardcoded port `4173` for `vite preview` and failed if
anything else was already listening on `4173`. Individual journey scripts also
hardcoded `http://localhost:4173/`. That prevented running browser journeys in
parallel across git worktrees or alongside a local `vite preview`.

## Decisions

- Start Vite's preview server via its programmatic `preview()` API in
  `e2e/run.mjs` on `127.0.0.1` with `port: 0` so the OS assigns an unused
  ephemeral port with no port-probing race.
- Verify readiness against the bound URL, pass `E2E_URL` and `E2E_PORT` to
  every spawned journey process, and close all connections and the preview
  server in `finally` / signal handlers.
- Export `resolveBaseUrl` and `baseUrl` from `e2e/setup.mjs` (reading `E2E_URL`,
  then `E2E_PORT`, falling back to `http://localhost:4173/` for standalone
  manual runs) and use it across all `e2e/*.mjs` scripts.
- Add unit tests in `e2e/runner.test.mjs` for `resolveBaseUrl`.

## Validation

Run `npm run typecheck`, `npm test`, `npm run build`, and `npm run e2e`
(including while another listener holds port `4173` to verify isolation).
