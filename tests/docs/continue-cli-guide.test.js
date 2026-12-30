/** Contract tests for the Continue CLI installation guide. */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const guide = fs.readFileSync(path.join(repoRoot, 'docs', 'CONTINUE-CLI-GUIDE.md'), 'utf8');
const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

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

console.log('\n=== Testing Continue CLI guide ===\n');

test('documents the native project skill install and lifecycle', () => {
  assert.ok(guide.includes('"$ECC_ROOT/install.sh" --target continue --skills tdd-workflow'));
  assert.ok(guide.includes('node "$ECC_ROOT/scripts/doctor.js" --target continue'));
  assert.ok(guide.includes('node "$ECC_ROOT/scripts/repair.js" --target continue'));
  assert.ok(guide.includes('node "$ECC_ROOT/scripts/uninstall.js" --target continue'));
  assert.ok(guide.includes('.continue/skills/'));
  assert.ok(guide.includes('npm view ecc-universal version'));
});

test('states the verified compatibility boundary without false parity claims', () => {
  assert.match(guide, /@continuedev\/cli v1\.5\.47/);
  assert.match(guide, /does not\s+configure/i);
  assert.match(guide, /config\.yaml/);
  assert.match(guide, /no tool restriction is claimed/i);
  assert.ok(!guide.includes('--profile'));
  assert.ok(!guide.includes('sumitbiranje/ecc'));
});

test('links the Continue target from the primary README', () => {
  assert.ok(readme.includes('--target continue --skills tdd-workflow'));
  assert.ok(readme.includes('[Continue CLI guide](docs/CONTINUE-CLI-GUIDE.md)'));
});

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
