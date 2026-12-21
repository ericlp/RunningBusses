import path from 'node:path';
import { loadConfig } from './config.js';
import { StateDb } from './db.js';
import { createAppServer } from './http.js';

const config = loadConfig();
const dbPath = path.join(config.dataDir, 'runningbusses.db');
const db = new StateDb(dbPath);
const server = createAppServer(config, db);

server.listen(config.port, config.host, () => {
  console.log(`RunningBusses server listening on http://${config.host}:${config.port} (${config.origin})`);
  const bootstrap = db.ensureBootstrapInvite(config.inviteTtlMs, config.bootstrapInvite);
  if (bootstrap) {
    console.log('');
    console.log('No members registered yet. Open this one-time invite link to register the first passkey:');
    console.log(`  ${config.origin}/?invite=${bootstrap.token}`);
    console.log(`  (expires ${bootstrap.expiresAt})`);
    console.log('');
  }
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => {
    db.close();
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
