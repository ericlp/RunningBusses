import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { Dataset } from '../src/domain/types';
import { formatRemovedRoutes, formatReport, validateDataset } from './transit/validate';
import { dirname } from 'node:path';
import { validateSplitAssets } from './transit/validate-split';
import { validateElevationSidecar } from './transit/elevation';
import { validateRunnableSidecar } from './transit/runnable';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];
const nextPath = arg('next') ?? 'public/data/lines.json';
const prevPath = arg('previous');

const next: Dataset = JSON.parse(readFileSync(nextPath, 'utf8'));
const previous: Dataset | null = prevPath && existsSync(prevPath) ? JSON.parse(readFileSync(prevPath, 'utf8')) : null;
const report = validateDataset(next, previous, { minLines: 30, allowRemoval: process.env.ALLOW_REMOVAL === '1' });
try {
  await validateSplitAssets(next, dirname(nextPath));
} catch (e) {
  report.errors.push(`Split assets: ${e instanceof Error ? e.message : e}`);
}
if (existsSync(`${dirname(nextPath)}/route-extras-manifest.json`)) {
  try {
    await validateElevationSidecar(next, dirname(nextPath));
  } catch (e) {
    report.errors.push(`Elevation sidecar: ${e instanceof Error ? e.message : e}`);
  }
  try {
    await validateRunnableSidecar(next, dirname(nextPath));
  } catch (e) {
    report.errors.push(`Runnable sidecar: ${e instanceof Error ? e.message : e}`);
  }
}
const text = formatReport(report, next) + formatRemovedRoutes(next, previous);
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
process.exit(report.errors.length ? 1 : 0);
