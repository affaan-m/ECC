'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolvePython } = require('../lib/helpers/windows-test-env');

const python = resolvePython();
assert.ok(python, 'Python 3 is required to test the metric bridge checker');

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
    return spawnSync(python.command, [...python.prefix, script, file, ...args], { encoding: 'utf8' });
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

for (const evidence of [null, false, 7, {}, []]) {
  test(`rejects non-string evidence: ${JSON.stringify(evidence)}`, () => {
    const result = run({ ...valid, items: [{ amount: -5, evidence }] });
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /lacks evidence/);
  });
}

test('requires an explicit adjustment amount', () => {
  const result = run({ ...valid, closing: { value: 100 }, items: [{ evidence: 'fixture' }] });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /amount is required/);
});

test('accepts an explicit zero adjustment', () => {
  const result = run({ ...valid, closing: { value: 100 }, items: [{ amount: 0, evidence: 'no adjustment' }] });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('accepts a decimal residual exactly at tolerance', () => {
  const result = run({ opening: { value: 100 }, closing: { value: 99.99 }, items: [], tolerance: 0.01 });
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
});

test('balances decimal sums at zero tolerance', () => {
  const result = run({ opening: { value: 0.1 }, closing: { value: 0.3 }, items: [{ amount: 0.2, evidence: 'fixture' }], tolerance: 0 });
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
});

test('preserves significant digits when adding a zero adjustment', () => {
  const value = '10000000000000000000000000000.01';
  const result = run({ opening: { value }, closing: { value }, items: [{ amount: 0, evidence: 'unchanged' }], tolerance: 0 });
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
});

test('preserves a decimal tolerance override', () => {
  const result = run({ opening: { value: 100 }, closing: { value: 99.99 }, items: [], tolerance: 0 }, ['--tolerance', '0.01']);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
});

test('rejects a boolean adjustment amount', () => {
  const result = run({ ...valid, closing: { value: 101 }, items: [{ amount: true, evidence: 'fixture' }] });
  assert.strictEqual(result.status, 1);
});

test('prints a sub-cent residual and tolerance without rounding them to zero', () => {
  const result = run({ opening: { value: 1.004 }, closing: { value: 1 }, items: [], tolerance: 0.001 });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /OPENING\s+1\.004/);
  assert.match(result.stdout, /residual 0\.004 \(tolerance 0\.001\): UNEXPLAINED/);
});

test('prints precise adjustments and closing totals', () => {
  const result = run({ opening: { value: 1 }, closing: { value: 1.0005 }, items: [{ item: 'fine adjustment', amount: 0.0005, evidence: 'fixture' }], tolerance: 0 });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /fine adjustment\s+0\.0005/);
  assert.match(result.stdout, /CLOSING\s+1\.0005/);
});

for (const value of ['1e-1000100', '1e1000000', '1'.repeat(1025)]) {
  test(`rejects unsupported decimal complexity: ${value.slice(0, 20)}`, () => {
    const result = run({ opening: { value }, closing: { value }, items: [], tolerance: 0 });
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /invalid bridge: .*supported decimal limits/);
    assert.strictEqual(result.stdout, '');
    assert.doesNotMatch(result.stderr, /Traceback/);
  });
}

for (const value of ['1e-1024', '1e1024', '1'.repeat(1024)]) {
  test(`keeps supported decimal boundaries exact: ${value.slice(0, 20)}`, () => {
    const result = run({ opening: { value }, closing: { value }, items: [{ amount: 0, evidence: 'unchanged' }], tolerance: 0 });
    assert.strictEqual(result.status, 0, result.stderr);
  });
}

test('validates every adjustment before printing the report', () => {
  const result = run({ ...valid, items: [{ amount: '1e-2048', evidence: 'fixture' }] });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /supported decimal limits/);
  assert.strictEqual(result.stdout, '');
});

test('keeps accepted large and tiny values exact in one bridge', () => {
  const result = run({ opening: { value: '1e1024' }, closing: { value: '1e1024' }, items: [{ amount: '1e-1024', evidence: 'fixture' }], tolerance: 0 });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /residual 1E-1024/);
  assert.match(result.stdout, /UNEXPLAINED/);
});

test('rejects a billion-scale exponent before starting arithmetic', () => {
  const source = String.raw`
import importlib.util
import sys
spec = importlib.util.spec_from_file_location('checker', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
def forbid_arithmetic(*args):
    raise AssertionError('arithmetic reached unsupported input')
module.exact_sum = forbid_arithmetic
try:
    module.check({'opening': {'value': 1}, 'closing': {'value': 1},
                  'items': [{'amount': '1e-1000000000', 'evidence': 'fixture'}]})
except ValueError as error:
    assert 'supported decimal limits' in str(error)
else:
    raise AssertionError('unsupported exponent accepted')
`;
  const result = spawnSync(python.command, [...python.prefix, '-c', source, script], { encoding: 'utf8', timeout: 5000 });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '');
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
