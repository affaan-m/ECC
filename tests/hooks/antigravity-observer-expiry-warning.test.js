'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('observer warns when expiry fails and still checks existing leases', t => {
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const available = spawnSync(bash, ['-c', 'exit 0'], { encoding: 'utf8', timeout: 5000 });
  if (available.error?.code === 'ENOENT' || available.status !== 0) {
    t.skip('a working bash is required for observer shell behavior');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-expiry-warning-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'active.json'), '{}');
  const source = fs.readFileSync(path.resolve(__dirname, '../../skills/continuous-learning-v2/agents/observer-loop.sh'), 'utf8');
  const start = source.indexOf('has_active_session_leases() {');
  const end = source.indexOf('\nlatest_activity_epoch()', start);
  assert.ok(start >= 0 && end > start);
  const script = `node() { return 1; }\n${source.slice(start, end)}\nhas_active_session_leases`;
  const shellRoot = process.platform === 'win32'
    ? root.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replace(/\\/g, '/') : root;
  const result = spawnSync(bash, ['-c', script], {
    env: { ...process.env, SCRIPT_DIR: shellRoot, SESSION_LEASE_DIR: shellRoot, LOG_FILE: `${shellRoot}/observer log.txt` }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(path.join(root, 'observer log.txt'), 'utf8'), /observer.*lease.*expir/i);
  const fallback = spawnSync(bash, ['-c', script], {
    env: { ...process.env, SCRIPT_DIR: shellRoot, SESSION_LEASE_DIR: shellRoot, LOG_FILE: '' }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stderr, /observer.*lease.*expir/i);
});
