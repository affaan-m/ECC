'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claimTurnDedupeSlot } = require('../../scripts/lib/antigravity-dedupe');
const { readManagedSetupConfig } = require('../../scripts/lib/hook-flags');

test('invalid dedupe cache fails open with a bounded warning', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'claims.json');
  fs.writeFileSync(file, '{');
  let warning = '';
  t.mock.method(process.stderr, 'write', chunk => { warning += chunk; return true; });
  assert.equal(claimTurnDedupeSlot('key', root), true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  assert.match(warning, /deduplication/i);
  assert.ok(warning.length < 1000);
});

test('missing scoped policy is silent but unsafe policy is reported', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-policy-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let warning = '';
  t.mock.method(process.stderr, 'write', chunk => { warning += chunk; return true; });
  assert.deepEqual(readManagedSetupConfig({ ECC_ANTIGRAVITY_HOOK_ROOT: root }), {});
  assert.equal(warning, '');
  fs.mkdirSync(path.join(root, 'ecc', 'setup.json'), { recursive: true });
  assert.deepEqual(readManagedSetupConfig({ ECC_ANTIGRAVITY_HOOK_ROOT: root }), {});
  assert.match(warning, /unable to read managed ECC hook config/i);
});
