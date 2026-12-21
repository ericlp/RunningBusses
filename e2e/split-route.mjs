import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { baseUrl, checkPageErrors, prepareContext } from './setup.mjs';

const splitFixture = {
  schemaVersion: 1,
  feedVersion: 'browser-test-split',
  referenceDate: '20261220',
  generatedAt: '2026-12-20T00:00:00Z',
  lines: [
    {
      key: '59',
      number: '59',
      label: '59',
      category: 'stadsbuss',
      tags: [],
      from: 'Start',
      to: 'End',
      via: ['Start', 'Stop A', 'Midpoint', 'End'],
      viaAt: [
        [11.90, 57.70],
        [11.92, 57.70],
        [11.94, 57.70],
        [11.98, 57.70],
      ],
      coordinates: [
        [11.90, 57.70],
        [11.92, 57.70],
        [11.94, 57.70],
        [11.96, 57.70],
        [11.98, 57.70],
      ],
      lengthM: 4760,
    },
  ],
};

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ locale: 'en-GB', viewport: { width: 1280, height: 800 } });
  await prepareContext(context, splitFixture);
  const page = await context.newPage();
  const assertNoErrors = checkPageErrors(page);

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  const skipTour = page.getByRole('button', { name: 'Skip' });
  if (await skipTour.isVisible().catch(() => false)) await skipTour.click();

  // Select line 59 and split it at the default midpoint stop
  await page.locator('.sheet .list button').first().click();
  await page.getByRole('button', { name: 'Split into 2 parts' }).click();
  const stopSelect = page.getByLabel('Split stop');
  await stopSelect.waitFor({ state: 'visible' });
  const selectedText = await stopSelect.locator('option:checked').textContent();
  assert.ok(selectedText?.includes('Midpoint'), `Expected Midpoint default stop, got: ${selectedText}`);

  await page.getByRole('button', { name: 'Create 2 courses' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.course').length === 2);

  // Check 0/2 parts done and Unsplit available in Browse mode
  await page.getByRole('button', { name: 'Map' }).click();
  await page.locator('.sheet .list button').first().click();
  await page.getByText('0/2 parts done').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Unsplit' }).waitFor({ state: 'visible' });

  // Complete Half 1
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await page.locator('.course').filter({ hasText: '59 (1/2)' }).click();
  await page.getByRole('button', { name: 'Mark as completed' }).click();
  await page.locator('.modal button.primary').click();

  // Verify partial status (Not completed, 1/2 parts done, Unsplit hidden)
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  await page.locator('.sheet .list button').first().click();
  await page.getByText('1/2 parts done').waitFor({ state: 'visible' });
  assert.equal(await page.getByRole('button', { name: 'Unsplit' }).count(), 0);

  // Complete Half 2
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await page.locator('.course').filter({ hasText: '59 (2/2)' }).click();
  await page.getByRole('button', { name: 'Mark as completed' }).click();
  await page.locator('.modal button.primary').click();

  // Verify full completion (Completed, 2/2 parts done) — unhide completed lines first
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  const hideCompleted = page.getByRole('button', { name: 'Hide completed' });
  if ((await hideCompleted.getAttribute('aria-pressed')) === 'true') await hideCompleted.click();
  await page.locator('.sheet .list button').first().click();
  await page.getByText('2/2 parts done').waitFor({ state: 'visible' });
  await page.locator('.line-card .status-Completed').waitFor({ state: 'visible' });

  assertNoErrors();
  console.log('ok  split-route: midpoint stop split, partial 1/2 status, unsplit lock, and full 2/2 completion');
} finally {
  await browser.close();
}
