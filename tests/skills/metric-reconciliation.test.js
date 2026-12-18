'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.resolve(__dirname, '../../skills/metric-reconciliation/scripts/bridge_check.py');
const valid = {
  opening: { system: 'a', value: 100 },
  closing: { system: 'b', value: 95 },
  items: [{ item: 'refunds', amount: -5, evidence: 'refund rows' }],
  tolerance: 0.01,
};

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed += 1;
  }
}

function run(bridge, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-metric-bridge-'));
  try {
    const file = path.join(dir, 'bridge.json');
    fs.writeFileSync(file, JSON.stringify(bridge));
    return spawnSync('python3', [script, file, ...args], { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('accepts a balanced evidence-backed bridge', () => {
  const result = run(valid);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /BALANCED/);
});

test('leaves an unbalanced residual open', () => {
  const result = run({ ...valid, closing: { system: 'b', value: 90 } });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /UNEXPLAINED/);
});

test('requires evidence even when amounts balance', () => {
  const result = run({ ...valid, items: [{ item: 'refunds', amount: -5 }] });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /lacks evidence/);
});

test('requires opening and closing values', () => {
  const result = run({ ...valid, opening: { system: 'a' } });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /values are required/);
});

test('rejects non-finite amounts', () => {
  const result = run({ ...valid, items: [{ item: 'bad', amount: 'NaN', evidence: 'fixture' }] });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /must be finite/);
});

test('rejects a negative tolerance', () => {
  const result = run({ ...valid, tolerance: -0.01 });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /must be nonnegative/);
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
