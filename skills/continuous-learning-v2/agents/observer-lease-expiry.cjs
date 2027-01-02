'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_IDLE_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60000;
const ANTIGRAVITY_LEASE = /^[A-Za-z0-9_-]+\.(\d+)\.antigravity\.json$/;

function expireAntigravityLeases(dir, now = Date.now()) {
  if (!dir || path.basename(dir) !== '.observer-sessions') return;
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const match = ANTIGRAVITY_LEASE.exec(entry.name);
    if (entry.isFile() && match && now - (Number(match[1]) + 1) * MINUTE_MS >= MAX_IDLE_MS) {
      fs.rmSync(path.join(dir, entry.name), { force: true });
    }
  }
}

if (require.main === module) {
  expireAntigravityLeases(process.argv[2]);
}
