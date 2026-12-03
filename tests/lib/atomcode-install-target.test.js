/**
 * Contract tests for the AtomCode install target.
 *
 * AtomCode is a home-scoped target: ECC assets are copied into ~/.atomcode.
 * These tests lock down the adapter contract, the registry wiring, and the
 * module filter that keeps another harness's configuration out of the root.
 */

'use strict';

const assert = require('assert');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const atomcodeAdapter = require(path.join(REPO_ROOT, 'scripts', 'lib', 'install-targets', 'atomcode-home'));
const { getInstallTargetAdapter } = require(path.join(REPO_ROOT, 'scripts', 'lib', 'install-targets', 'registry'));
const { SUPPORTED_INSTALL_TARGETS } = require(path.join(REPO_ROOT, 'scripts', 'lib', 'install-manifests'));

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${error.message}`);
    failed += 1;
  }
}

const HOME = path.join(path.sep, 'home', 'tester');

console.log('=== Testing AtomCode install target ===\n');

test('registry resolves the atomcode target and adapter id', () => {
  assert.strictEqual(getInstallTargetAdapter('atomcode').id, 'atomcode-home');
  assert.strictEqual(getInstallTargetAdapter('atomcode-home').id, 'atomcode-home');
  assert.strictEqual(atomcodeAdapter.target, 'atomcode');
  assert.strictEqual(atomcodeAdapter.kind, 'home');
});

test('atomcode is a supported install target', () => {
  assert.ok(SUPPORTED_INSTALL_TARGETS.includes('atomcode'));
});

test('install root is the AtomCode home directory', () => {
  assert.strictEqual(
    atomcodeAdapter.resolveRoot({ homeDir: HOME, repoRoot: REPO_ROOT }),
    path.join(HOME, '.atomcode')
  );
});

test('install state lives under the AtomCode root', () => {
  assert.strictEqual(
    atomcodeAdapter.getInstallStatePath({ homeDir: HOME, repoRoot: REPO_ROOT }),
    path.join(HOME, '.atomcode', 'ecc-install-state.json')
  );
});

test('another harness module is rejected by the target', () => {
  assert.strictEqual(atomcodeAdapter.supportsModule({ id: 'hermes-hooks' }), false);
  assert.strictEqual(atomcodeAdapter.supportsModule({ id: 'config-health' }), false);
});

test('shared catalog modules are accepted by the target', () => {
  for (const id of ['rules-core', 'agents-core', 'commands-core', 'platform-configs', 'workflow-quality']) {
    assert.strictEqual(atomcodeAdapter.supportsModule({ id }), true, id);
  }
});

test('rules module lands under the AtomCode root', () => {
  const operations = atomcodeAdapter.planOperations({
    repoRoot: REPO_ROOT,
    homeDir: HOME,
    modules: [{ id: 'rules-core', paths: ['rules'] }],
  });

  assert.ok(operations.length > 0, 'expected operations for the rules module');
  for (const operation of operations) {
    assert.ok(
      operation.destinationPath.startsWith(path.join(HOME, '.atomcode') + path.sep),
      `unexpected destination: ${operation.destinationPath}`
    );
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
