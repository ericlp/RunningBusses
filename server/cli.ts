import path from 'node:path';
import { loadConfig } from './config.js';
import { StateDb } from './db.js';

const [, , command, ...args] = process.argv;

if (command !== 'recovery' || args.length === 0) {
  console.error('Usage: node dist-server/cli.js recovery <runner-name>');
  process.exit(1);
}

const runnerName = args.join(' ').trim();
const config = loadConfig();
const db = new StateDb(path.join(config.dataDir, 'runningbusses.db'));

try {
  const user = db.getUserByName(runnerName);
  if (!user) {
    console.error(`No member found with name "${runnerName}".`);
    process.exit(1);
  }
  const invite = db.createInvite({
    kind: 'recovery',
    targetUserId: user.id,
    ttlMs: config.inviteTtlMs,
  });
  console.log(`One-time passkey recovery link for ${user.personName} (valid 24h):`);
  console.log(`${config.origin}/?invite=${invite.token}`);
} finally {
  db.close();
}
