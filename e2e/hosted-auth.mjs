import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(url) {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server at ${url} did not become healthy in time`);
}

async function attachVirtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return cdp;
}

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rb-hosted-e2e-'));
const distDir = path.join(tmpDir, 'dist');
const dataDir = path.join(tmpDir, 'data');
let serverProc = null;
let browser = null;

try {
  // Build remote-mode frontend & server
  execFileSync('npx', ['vite', 'build', '--outDir', distDir], {
    env: { ...process.env, VITE_STORAGE_MODE: 'remote' },
    stdio: 'pipe',
  });
  execFileSync('npm', ['run', 'build:server'], { stdio: 'pipe' });

  const port = await getFreePort();
  const baseUrl = `http://localhost:${port}`;
  const serverEnv = {
    ...process.env,
    PUBLIC_URL: baseUrl,
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dataDir,
    DIST_DIR: distDir,
    BOOTSTRAP_INVITE: 'e2e-bootstrap-token',
  };

  serverProc = spawn(process.execPath, ['dist-server/index.js'], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLogs = '';
  serverProc.stdout.on('data', (d) => { serverLogs += d.toString(); });
  serverProc.stderr.on('data', (d) => { serverLogs += d.toString(); });

  await waitForHealth(baseUrl);
  if (!serverLogs.includes('?invite=e2e-bootstrap-token')) {
    throw new Error(`Expected bootstrap invite link in server stdout, got:\n${serverLogs}`);
  }

  browser = await chromium.launch();

  // ---- Context 1: Alice (first user via bootstrap invite) ----
  const ctx1 = await browser.newContext({ locale: 'en-GB', viewport: { width: 1280, height: 800 } });
  // Emulate a real user browser so first-visit tour auto-start is exercised
  await ctx1.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });
  const page1 = await ctx1.newPage();
  const errors1 = [];
  page1.on('pageerror', (e) => errors1.push(e.message));
  await page1.route('**/tile.openstreetmap.org/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }),
  );
  await attachVirtualAuthenticator(page1);

  // 1. Unauthenticated gate (must not render the app sheet or auto-start the tour)
  await page1.goto(baseUrl, { waitUntil: 'networkidle' });
  await page1.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ state: 'visible' });
  if ((await page1.locator('.tour').count()) > 0) {
    throw new Error('Expected onboarding tour not to render on the sign-in screen');
  }
  if ((await page1.locator('.sheet').count()) > 0) {
    throw new Error('Expected app sheet not to render on the sign-in screen');
  }

  // 2. Redeem bootstrap invite and register Alice's passkey
  await page1.goto(`${baseUrl}/?invite=e2e-bootstrap-token`, { waitUntil: 'domcontentloaded' });
  await page1.getByLabel('Your runner name').fill('Alice');
  await page1.getByRole('button', { name: 'Register passkey' }).click();

  // Verify app loaded and first-visit tour auto-starts only after signing in
  await page1.getByRole('button', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 15000 });
  if (new URL(page1.url()).searchParams.has('invite')) {
    throw new Error('Expected ?invite= to be cleared from URL after registration');
  }
  await page1.locator('.tour').waitFor({ state: 'visible', timeout: 5000 });
  await page1.getByRole('button', { name: 'Skip' }).click();
  await page1.locator('.tour').waitFor({ state: 'hidden' });

  // 3. Reload preserves session and does not reopen the dismissed tour
  await page1.reload({ waitUntil: 'domcontentloaded' });
  await page1.getByRole('button', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 15000 });
  if ((await page1.locator('.tour').count()) > 0) {
    throw new Error('Expected dismissed tour not to reappear after reload');
  }

  // 4. Open Settings, verify signed-in name, create invite for Bob
  await page1.getByRole('button', { name: 'Settings' }).click();
  await page1.getByText('Signed in as Alice').waitFor({ state: 'visible' });
  await page1.getByRole('button', { name: 'Create invite' }).click();
  const inviteInput = page1.locator('input[readonly]');
  await inviteInput.waitFor({ state: 'visible' });
  const bobInviteUrl = await inviteInput.inputValue();
  if (!bobInviteUrl.startsWith(`${baseUrl}/?invite=`)) {
    throw new Error(`Unexpected invite URL: ${bobInviteUrl}`);
  }

  // 5. Sign out and sign back in with passkey
  await page1.getByRole('button', { name: 'Sign out' }).click();
  await page1.getByRole('button', { name: 'Sign in with passkey' }).waitFor({ state: 'visible' });
  await page1.getByRole('button', { name: 'Sign in with passkey' }).click();
  await page1.getByRole('button', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 15000 });

  // ---- Context 2: Bob (second user via Alice's invite) ----
  const ctx2 = await browser.newContext({ locale: 'en-GB', viewport: { width: 1280, height: 800 } });
  const page2 = await ctx2.newPage();
  const errors2 = [];
  page2.on('pageerror', (e) => errors2.push(e.message));
  await page2.route('**/tile.openstreetmap.org/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }),
  );
  await attachVirtualAuthenticator(page2);

  await page2.goto(bobInviteUrl, { waitUntil: 'domcontentloaded' });
  await page2.getByLabel('Your runner name').fill('Bob');
  await page2.getByRole('button', { name: 'Register passkey' }).click();
  await page2.getByRole('button', { name: 'Settings' }).waitFor({ state: 'visible', timeout: 15000 });
  const skipTour2 = page2.getByRole('button', { name: 'Skip' });
  if (await skipTour2.isVisible().catch(() => false)) await skipTour2.click();

  await page2.getByRole('button', { name: 'Settings' }).click();
  await page2.getByText('Signed in as Bob').waitFor({ state: 'visible' });
  await page2.getByText('Alice').first().waitFor({ state: 'visible' });

  // 7. CLI lockout recovery smoke check
  const cliOut = execFileSync(process.execPath, ['dist-server/cli.js', 'recovery', 'Bob'], {
    env: serverEnv,
    encoding: 'utf8',
  });
  if (!cliOut.includes(`${baseUrl}/?invite=`)) {
    throw new Error(`Expected recovery URL from CLI, got:\n${cliOut}`);
  }

  if (errors1.length || errors2.length) {
    throw new Error(`Page errors detected: ${JSON.stringify({ errors1, errors2 })}`);
  }

  console.log('ok  hosted-auth: bootstrap passkey, reload session, invite second user, sign-out/sign-in, and CLI recovery');
} finally {
  if (browser) await browser.close().catch(() => {});
  if (serverProc && !serverProc.killed) serverProc.kill('SIGTERM');
  rmSync(tmpDir, { recursive: true, force: true });
}
