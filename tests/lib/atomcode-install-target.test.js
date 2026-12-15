/**
 * Contract tests for the AtomCode install target (skills-only).
 *
 * AtomCode is a home-scoped, skills-only target: ECC skill assets are copied
 * into ~/.atomcode/skills/, while Claude-format agents/commands/rules are NOT
 * installed because AtomCode's role files (~/.atomcode/agents/<role>.md) require
 * a different contract — `permission` (explore|worker) and `difficulty`
 * (simple|hard) — that ECC Claude agents do not carry, and unparseable role
 * files are silently skipped by AtomCode. These tests lock down the adapter
 * contract, the registry wiring, the skills-only module filter, and that skill
 * components resolve and land under the AtomCode root for the target.
 */

'use strict';

const assert = require('assert');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const atomcodeAdapter = require(path.join(REPO_ROOT, 'scripts', 'lib', 'install-targets', 'atomcode-home'));
const { getInstallTargetAdapter } = require(path.join(REPO_ROOT, 'scripts', 'lib', 'install-targets', 'registry'));
const {
  SUPPORTED_INSTALL_TARGETS,
  resolveInstallPlan,
} = require(path.join(REPO_ROOT, 'scripts', 'lib', 'install-manifests'));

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

test('non-skill modules are rejected by the target', () => {
  // AtomCode role files require permission/difficulty that ECC Claude agents
  // lack, and unparseable role files are skipped — so agents/commands/rules/
  // hooks/docs/orchestration assets are not installed for this target.
  const rejected = [
    { id: 'rules-core', kind: 'rules' },
    { id: 'agents-core', kind: 'agents' },
    { id: 'commands-core', kind: 'commands' },
    { id: 'platform-configs', kind: 'platform' },
    { id: 'hooks-runtime', kind: 'hooks' },
    { id: 'hermes-hooks', kind: 'hooks' },
    { id: 'docs-ja-jp', kind: 'docs' },
    { id: 'orchestration-core', kind: 'orchestration' },
  ];
  for (const mod of rejected) {
    assert.strictEqual(atomcodeAdapter.supportsModule(mod), false, mod.id);
  }
});

test('Claude-scoped skill module is rejected', () => {
  // config-health is kind:'skills' but ships Claude-only health scripts.
  assert.strictEqual(atomcodeAdapter.supportsModule({ id: 'config-health', kind: 'skills' }), false);
});

test('harness-agnostic skill modules are accepted', () => {
  const accepted = [
    { id: 'framework-language', kind: 'skills' },
    { id: 'database', kind: 'skills' },
    { id: 'workflow-quality', kind: 'skills' },
    { id: 'security', kind: 'skills' },
  ];
  for (const mod of accepted) {
    assert.strictEqual(atomcodeAdapter.supportsModule(mod), true, mod.id);
  }
});

test('skill module operations land under the AtomCode root', () => {
  const operations = atomcodeAdapter.planOperations({
    repoRoot: REPO_ROOT,
    homeDir: HOME,
    modules: [{ id: 'framework-language', kind: 'skills', paths: ['skills/framework-language'] }],
  });
  assert.ok(operations.length > 0, 'expected operations for the skill module');
  for (const operation of operations) {
    assert.ok(
      operation.destinationPath.startsWith(path.join(HOME, '.atomcode') + path.sep),
      `unexpected destination: ${operation.destinationPath}`
    );
  }
});

test('planner installs a synthetic single-skill component for atomcode under the root', () => {
  // Synthetic single-skill components list every SUPPORTED_INSTALL_TARGETS
  // entry (atomcode included); real skill bundles like skill:tdd-workflow map
  // to non-skill modules that the declared-only listing and kind filter exclude.
  const plan = resolveInstallPlan({
    includeComponentIds: ['skill:accessibility'],
    target: 'atomcode',
    homeDir: HOME,
    repoRoot: REPO_ROOT,
  });
  assert.ok(
    plan.selectedModuleIds.includes('skill-accessibility'),
    'single-skill component should resolve for atomcode'
  );
  const atomcodeRoot = path.join(HOME, '.atomcode');
  assert.ok(plan.operations.length > 0, 'expected planner operations');
  for (const operation of plan.operations) {
    assert.ok(
      operation.destinationPath.startsWith(atomcodeRoot + path.sep),
      `unexpected destination: ${operation.destinationPath}`
    );
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
