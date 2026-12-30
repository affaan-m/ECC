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

test('harness-agnostic skill modules without platform dependencies are accepted', () => {
  const accepted = [
    { id: 'some-harness-agnostic-bundle', kind: 'skills', dependencies: ['skill-accessibility'] },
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

const SKILL_COLLECTIONS_REQUIRING_PLATFORM_ASSETS = [
  'framework-language',
  'database',
  'workflow-quality',
];

for (const moduleId of SKILL_COLLECTIONS_REQUIRING_PLATFORM_ASSETS) {
  test(`planner rejects ${moduleId} for atomcode instead of planning an empty install`, () => {
    // These skill collections transitively depend on platform-configs, which
    // atomcode does not install. They must be reported as unsupported (rejected
    // by the target filter), never silently resolve to zero operations.
    assert.strictEqual(
      atomcodeAdapter.supportsModule(
        { id: moduleId, kind: 'skills', dependencies: ['platform-configs'] },
        { repoRoot: REPO_ROOT }
      ),
      false,
      `${moduleId} should be rejected for atomcode`
    );
    assert.ok(
      !atomcodeAdapter.supportsModule(
        { id: 'skill-unified-memory', kind: 'skills', dependencies: ['platform-configs'] },
        { repoRoot: REPO_ROOT }
      ),
      'skill-unified-memory transitively requires platform-configs'
    );
  });
}

test('synthetic single-skill surface for config-health is excluded for atomcode', () => {
  assert.strictEqual(
    atomcodeAdapter.supportsModule({ id: 'config-health', kind: 'skills', paths: ['skills/config-health'] }),
    false
  );
  assert.strictEqual(
    atomcodeAdapter.supportsModule({
      id: 'skill-config-health',
      kind: 'skills',
      paths: ['skills/config-health'],
      synthetic: true,
    }),
    false
  );
});

test('manifest load failures propagate instead of silently skipping the dependency check', () => {
  // Repo directive: never silently swallow errors. A missing manifest must
  // surface rather than treat every skill as platform-independent.
  assert.throws(
    () => atomcodeAdapter.supportsModule(
      { id: 'skill-accessibility', kind: 'skills', dependencies: [] },
      { repoRoot: path.join(REPO_ROOT, 'does-not-exist') }
    ),
    /ENOENT|no such file/i
  );
});

test('skills without platform dependencies stay supported for atomcode', () => {
  assert.strictEqual(
    atomcodeAdapter.supportsModule(
      { id: 'skill-accessibility', kind: 'skills', dependencies: [] },
      { repoRoot: REPO_ROOT }
    ),
    true
  );
});

test('explicit skill selection resolves a skill already grouped in a broader module', () => {
  const plan = resolveInstallPlan({
    target: 'atomcode',
    repoRoot: REPO_ROOT,
    homeDir: HOME,
    includeComponentIds: ['skill:tdd-workflow'],
  });
  assert.deepStrictEqual(plan.selectedModuleIds, ['skill-tdd-workflow']);
  assert.strictEqual(plan.operations.length, 1);
  assert.strictEqual(plan.operations[0].sourceRelativePath, 'skills/tdd-workflow');
  const listed = require('../../scripts/lib/install-manifests').listInstallComponents({
    target: 'atomcode', repoRoot: REPO_ROOT, family: 'skill',
  }).find(component => component.id === 'skill:tdd-workflow');
  assert.ok(listed, 'a selectable skill must also be discoverable');
  assert.deepStrictEqual(listed.moduleIds, ['skill-tdd-workflow']);
});

test('unsupported profiles fail with skill-selection guidance instead of an empty successful plan', () => {
  for (const profileId of ['minimal', 'developer']) {
    assert.throws(() => resolveInstallPlan({
      target: 'atomcode', repoRoot: REPO_ROOT, homeDir: HOME, profileId,
    }), /AtomCode.*--skills/);
  }
});

test('fully unsupported explicit selections fail instead of producing empty plans', () => {
  for (const selection of [
    { includeComponentIds: ['skill:config-health'] },
    { moduleIds: ['framework-language'] },
  ]) {
    assert.throws(() => resolveInstallPlan({
      target: 'atomcode', repoRoot: REPO_ROOT, homeDir: HOME, ...selection,
    }), /AtomCode.*--skills/);
  }
});

test('legacy language installs fail with the supported skill-selection path', () => {
  const { createLegacyCompatInstallPlan } = require('../../scripts/lib/install-executor');
  assert.throws(() => createLegacyCompatInstallPlan({
    target: 'atomcode', sourceRoot: REPO_ROOT, homeDir: HOME,
    legacyLanguages: ['typescript'],
  }), /atomcode.*--skills/i);
});

test('every advertised AtomCode skill resolves to a nonempty skill-only plan', () => {
  const { listInstallComponents } = require('../../scripts/lib/install-manifests');
  for (const target of ['atomcode', null]) {
    const components = listInstallComponents({ repoRoot: REPO_ROOT, target, family: 'skill' })
      .filter(component => component.targets.includes('atomcode'));
    assert.ok(components.length > 0);
    assert.ok(!components.some(component => component.id === 'skill:config-health'));
    assert.ok(!components.some(component => component.id === 'skill:unified-memory'));
    for (const component of components) {
      const plan = resolveInstallPlan({
        target: 'atomcode', repoRoot: REPO_ROOT, homeDir: HOME,
        includeComponentIds: [component.id],
      });
      assert.ok(plan.operations.length > 0, component.id);
      assert.ok(plan.operations.every(operation => operation.sourceRelativePath.startsWith('skills/')));
    }
  }
});

test('unsupported exact skills name the rejected selection in their error', () => {
  for (const skill of ['config-health', 'unified-memory']) {
    assert.throws(() => resolveInstallPlan({
      target: 'atomcode', repoRoot: REPO_ROOT, homeDir: HOME,
      includeComponentIds: [`skill:${skill}`],
    }), new RegExp(`AtomCode.*skill-${skill}.*--skills`));
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
