import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { baseUrl, checkPageErrors, fixture, prepareContext, waitLegs } from './setup.mjs';

const browser = await chromium.launch();
const baseURL = baseUrl.replace(/\/$/, '');
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'sv-SE', serviceWorkers: 'block', acceptDownloads: true });
  await prepareContext(context, fixture, { runnable: true });
  const routingRequests = [];
  context.on('request', (req) => {
    const url = req.url();
    if (/valhalla|openstreetmap\.de|fossgis/i.test(url)) routingRequests.push(url);
  });

  const page = await context.newPage();
  const checkErrors = checkPageErrors(page);

  // Verify line-card runnable preview and "Visa på kartan" collapsing the phone sheet
  await page.goto(`${baseURL}/#line=59`);
  await page.waitForSelector('.line-card');
  await page.getByRole('button', { name: 'Löpbar GPX' }).click();
  await page.waitForSelector('.line-card .runnable-parts');
  assert.match(await page.locator('.line-card .runnable-body').innerText(), /Hållplatser passerade: 2 av 2/, 'shows line stop coverage');
  await page.getByRole('button', { name: 'Visa på kartan' }).click();
  assert.equal(await page.locator('.sheet.snap0').count(), 1, 'collapses phone sheet to peek when viewing on map');

  await page.getByRole('button', { name: 'Planera' }).click();
  await page.getByRole('button', { name: 'Skapa bana' }).click();

  // Build a connected two-leg course: 59 (forward) -> 60 (forward)
  await page.locator('.sheet .list button').filter({ hasText: '59' }).first().click();
  await waitLegs(page, 1);
  await page.locator('.sheet .list button').filter({ hasText: '60' }).first().click();
  await waitLegs(page, 2);
  await page.locator('.strip button.primary').click();
  await page.locator('.modal input').fill('Löpbar tvåetapp');
  await page.locator('.modal button.primary').click();
  await page.waitForSelector('.course .details');

  await page.getByRole('button', { name: 'Löpbar GPX' }).click();
  await page.waitForSelector('.runnable-parts');
  const body = await page.locator('.runnable-body').innerText();
  assert.match(body, /Löpbar sträcka:/, 'shows runnable distance comparison');
  assert.match(body, /Hållplatser passerade:/, 'shows course stop coverage');
  assert.match(body, /Koppling 1 → 2/, 'shows connector distance');
  assert.match(body, /avvikelse > 50 m/, 'reports >50 m deviation');
  assert.match(body, /OpenStreetMap contributors, ODbL; routing by Valhalla/, 'shows attribution');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Ladda ned löpbar GPX' }).click(),
  ]);
  assert.match(download.suggestedFilename(), /-runnable\.gpx$/);
  const gpx = await readFile(await download.path(), 'utf8');
  assert.equal((gpx.match(/<trkseg>/g) ?? []).length, 1, 'exports a single continuous track segment');
  assert.match(gpx, /<type>running<\/type>/, 'marks GPX track as running');
  assert.doesNotMatch(gpx, /<wpt\b/, 'omits GPX waypoints so Garmin Connect does not create unnamed pins');
  assert.match(gpx, /11\.979800/, 'includes validated connector geometry');
  assert.match(gpx, /OpenStreetMap contributors, ODbL; routing by Valhalla/, 'includes GPX metadata attribution');

  const [tcxDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Ladda ned löpbar TCX (Garmin)' }).click(),
  ]);
  assert.match(tcxDownload.suggestedFilename(), /-runnable\.tcx$/);
  const tcx = await readFile(await tcxDownload.path(), 'utf8');
  assert.match(tcx, /<TrainingCenterDatabase /, 'exports Garmin TCX format');
  assert.match(tcx, /<CoursePoint><Name>Start<\/Name>/, 'exports passed bus stops as named TCX course points');
  assert.match(tcx, /11\.979800/, 'includes validated connector geometry in TCX');
  assert.equal(await page.getByRole('link', { name: 'Redigera i gpx.studio' }).getAttribute('href'), 'https://gpx.studio/app');

  // Build a second course containing line 61 (marked unavailable: access) to verify blocked export
  await page.getByRole('button', { name: 'Skapa bana' }).click();
  await page.locator('.sheet .list button').filter({ hasText: '61' }).first().click();
  await waitLegs(page, 1);
  await page.locator('.strip button.primary').click();
  await page.locator('.modal input').fill('Blockerad bana');
  await page.locator('.modal button.primary').click();
  await page.waitForSelector('.course .details');

  await page.getByRole('button', { name: 'Löpbar GPX' }).click();
  await page.waitForSelector('.runnable-parts');
  const blocked = await page.locator('.runnable-body').innerText();
  assert.match(blocked, /kan inte exporteras/, 'explains why runnable export is blocked');
  assert.match(blocked, /Saknar tillåten gångåtkomst/, 'surfaces explicit unavailable reason');
  assert.equal(await page.getByRole('button', { name: 'Ladda ned löpbar GPX' }).count(), 0, 'hides runnable download when blocked');
  assert.equal(await page.getByRole('button', { name: 'Exportera GPX' }).count(), 1, 'keeps original bus-reference GPX available');

  assert.deepEqual(routingRequests, [], 'makes no runtime routing server requests');
  checkErrors();
  await context.close();
  console.log('ok  runnable: review, connector GPX export, blocked course, and zero runtime routing requests');
} finally {
  await browser.close();
}
