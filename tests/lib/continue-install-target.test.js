/**
 * Contract and lifecycle tests for the Continue CLI (`cn`) project target.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createManifestInstallPlan } = require('../../scripts/lib/install/plan');
const { applyInstallPlan } = require('../../scripts/lib/install/apply');
const {
  buildDoctorReport,
  repairInstalledStates,
  uninstallInstalledStates,
} = require('../../scripts/lib/install-lifecycle');
const { resolveInstallPlan } = require('../../scripts/lib/install-manifests');
const {
  getInstallTargetAdapter,
  planInstallTargetScaffold,
} = require('../../scripts/lib/install-targets/registry');
const { createLegacyCompatInstallPlan } = require('../../scripts/lib/install-executor');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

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

function createFixture() {
  return {
    homeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-continue-home-')),
    projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-continue-project-')),
  };
}

function cleanupFixture(fixture) {
  fs.rmSync(fixture.homeDir, { recursive: true, force: true });
  fs.rmSync(fixture.projectRoot, { recursive: true, force: true });
}

function createSkillPlan(fixture) {
  return createManifestInstallPlan({
    sourceRoot: REPO_ROOT,
    target: 'continue',
    includeComponentIds: ['skill:tdd-workflow'],
    projectRoot: fixture.projectRoot,
    homeDir: fixture.homeDir,
  });
}

console.log('\n=== Continue CLI install target tests ===\n');

test('registers a project adapter rooted at .continue', () => {
  const adapter = getInstallTargetAdapter('continue');
  const projectRoot = path.resolve('/workspace/app');

  assert.strictEqual(adapter.id, 'continue-project');
  assert.strictEqual(adapter.target, 'continue');
  assert.strictEqual(adapter.kind, 'project');
  assert.strictEqual(adapter.resolveRoot({ projectRoot }), path.join(projectRoot, '.continue'));
  assert.strictEqual(
    adapter.getInstallStatePath({ projectRoot }),
    path.join(projectRoot, '.continue', 'ecc-install-state.json')
  );
});

test('maps only canonical skill sources into the native Continue skills directory', () => {
  const projectRoot = path.resolve('/workspace/app');
  const plan = planInstallTargetScaffold({
    target: 'continue',
    repoRoot: REPO_ROOT,
    projectRoot,
    modules: [
      { id: 'skill-tdd-workflow', kind: 'skills', paths: ['skills/tdd-workflow'] },
      { id: 'agents-core', kind: 'agents', paths: ['AGENTS.md', 'agents', '.agents'] },
      { id: 'commands-core', kind: 'commands', paths: ['commands'] },
      { id: 'rules-core', kind: 'rules', paths: ['rules'] },
      { id: 'hooks-runtime', kind: 'hooks', paths: ['hooks'] },
      { id: 'platform-configs', kind: 'platform', paths: ['.continue', '.mcp.json'] },
    ],
  });

  assert.deepStrictEqual(plan.operations, [{
    kind: 'copy-path',
    moduleId: 'skill-tdd-workflow',
    sourceRelativePath: 'skills/tdd-workflow',
    destinationPath: path.join(projectRoot, '.continue', 'skills', 'tdd-workflow'),
    strategy: 'preserve-relative-path',
    ownership: 'managed',
    scaffoldOnly: true,
  }]);
});

test('rejects unsafe Continue skill source paths before planning writes', () => {
  for (const sourceRelativePath of [
    'skills/../AGENTS.md',
    'skills\\..\\AGENTS.md',
    '/tmp/skills/escape',
    'skills//escape',
  ]) {
    assert.throws(
      () => planInstallTargetScaffold({
        target: 'continue',
        repoRoot: REPO_ROOT,
        projectRoot: '/workspace/app',
        modules: [{ id: 'unsafe-skill', kind: 'skills', paths: [sourceRelativePath] }],
      }),
      /unsafe Continue CLI skill source path/i,
      sourceRelativePath
    );
  }
});

test('resolves a single-skill install without claiming unsupported profiles', () => {
  assert.throws(
    () => resolveInstallPlan({
      repoRoot: REPO_ROOT,
      target: 'continue',
      projectRoot: '/workspace/app',
    }),
    /Continue CLI.*--skills/i
  );
  const plan = resolveInstallPlan({
    repoRoot: REPO_ROOT,
    target: 'continue',
    projectRoot: '/workspace/app',
    includeComponentIds: ['skill:tdd-workflow'],
  });

  assert.deepStrictEqual(plan.selectedModuleIds, ['skill-tdd-workflow']);
  assert.deepStrictEqual(plan.skippedModuleIds, []);
  assert.strictEqual(plan.operations.length, 1);
  const existingExactModulePlan = resolveInstallPlan({
    repoRoot: REPO_ROOT,
    target: 'continue',
    projectRoot: '/workspace/app',
    includeComponentIds: ['skill:unified-memory'],
  });
  assert.deepStrictEqual(existingExactModulePlan.selectedModuleIds, ['skill-unified-memory']);
  assert.deepStrictEqual(
    existingExactModulePlan.operations.map(operation => operation.sourceRelativePath),
    ['skills/unified-memory']
  );
  assert.throws(
    () => resolveInstallPlan({
      repoRoot: REPO_ROOT,
      target: 'continue',
      projectRoot: '/workspace/app',
      profileId: 'minimal',
    }),
    /Continue CLI.*--skills/i
  );
  assert.throws(
    () => resolveInstallPlan({
      repoRoot: REPO_ROOT,
      target: 'continue',
      projectRoot: '/workspace/app',
      moduleIds: ['workflow-quality'],
    }),
    /Continue CLI.*--skills/i
  );
});

test('guides legacy language requests to the supported Continue skill surface', () => {
  assert.throws(
    () => createLegacyCompatInstallPlan({
      sourceRoot: REPO_ROOT,
      target: 'continue',
      legacyLanguages: ['typescript'],
      projectRoot: '/workspace/app',
    }),
    /--target continue --skills <id,...>/
  );
});

test('installs, diagnoses, repairs, and uninstalls a Continue skill', () => {
  const fixture = createFixture();
  try {
    const plan = createSkillPlan(fixture);
    applyInstallPlan(plan);

    const skillPath = path.join(fixture.projectRoot, '.continue', 'skills', 'tdd-workflow', 'SKILL.md');
    const statePath = path.join(fixture.projectRoot, '.continue', 'ecc-install-state.json');
    assert.ok(fs.existsSync(skillPath));
    assert.ok(fs.existsSync(statePath));

    const healthy = buildDoctorReport({
      repoRoot: REPO_ROOT,
      projectRoot: fixture.projectRoot,
      homeDir: fixture.homeDir,
      targets: ['continue'],
    });
    assert.strictEqual(healthy.results[0].status, 'ok');

    fs.unlinkSync(skillPath);
    const broken = buildDoctorReport({
      repoRoot: REPO_ROOT,
      projectRoot: fixture.projectRoot,
      homeDir: fixture.homeDir,
      targets: ['continue'],
    });
    assert.strictEqual(broken.results[0].status, 'error');

    const repaired = repairInstalledStates({
      repoRoot: REPO_ROOT,
      projectRoot: fixture.projectRoot,
      homeDir: fixture.homeDir,
      targets: ['continue'],
    });
    assert.strictEqual(repaired.results[0].status, 'repaired');
    assert.ok(fs.existsSync(skillPath));

    const uninstalled = uninstallInstalledStates({
      repoRoot: REPO_ROOT,
      projectRoot: fixture.projectRoot,
      homeDir: fixture.homeDir,
      targets: ['continue'],
    });
    assert.strictEqual(uninstalled.results[0].status, 'uninstalled');
    assert.ok(!fs.existsSync(skillPath));
    assert.ok(!fs.existsSync(statePath));
  } finally {
    cleanupFixture(fixture);
  }
});

test('never overwrites or claims a user-owned Continue skill file', () => {
  const fixture = createFixture();
  const skillPath = path.join(fixture.projectRoot, '.continue', 'skills', 'tdd-workflow', 'SKILL.md');
  try {
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, '# User-owned Continue skill\n', 'utf8');

    const result = applyInstallPlan(createSkillPlan(fixture));
    assert.strictEqual(fs.readFileSync(skillPath, 'utf8'), '# User-owned Continue skill\n');
    assert.ok(result.skippedOperations.some(operation => operation.destinationPath === skillPath));
    assert.ok(!result.statePreview.operations.some(operation => operation.destinationPath === skillPath));
  } finally {
    cleanupFixture(fixture);
  }
});

test('rejects a Continue skill file created after preflight without overwriting it', () => {
  const fixture = createFixture();
  const skillPath = path.join(fixture.projectRoot, '.continue', 'skills', 'tdd-workflow', 'SKILL.md');
  try {
    const plan = createSkillPlan(fixture);
    assert.throws(
      () => applyInstallPlan(plan, {
        beforeOperationWrite({ operation }) {
          if (operation.destinationPath === skillPath) {
            fs.writeFileSync(skillPath, '# Concurrent user-owned Continue skill\n', 'utf8');
          }
        },
      }),
      /user-owned file appeared.*after planning/i
    );
    assert.strictEqual(
      fs.readFileSync(skillPath, 'utf8'),
      '# Concurrent user-owned Continue skill\n'
    );
  } finally {
    cleanupFixture(fixture);
  }
});

test('preserves a modified managed Continue skill during uninstall', () => {
  const fixture = createFixture();
  const skillPath = path.join(fixture.projectRoot, '.continue', 'skills', 'tdd-workflow', 'SKILL.md');
  try {
    applyInstallPlan(createSkillPlan(fixture));
    fs.appendFileSync(skillPath, '\nUser change.\n', 'utf8');

    const result = uninstallInstalledStates({
      repoRoot: REPO_ROOT,
      projectRoot: fixture.projectRoot,
      homeDir: fixture.homeDir,
      targets: ['continue'],
    });
    assert.strictEqual(result.results[0].status, 'partial');
    assert.ok(fs.existsSync(skillPath));
    assert.ok(fs.existsSync(path.join(fixture.projectRoot, '.continue', 'ecc-install-state.json')));
  } finally {
    cleanupFixture(fixture);
  }
});

test('refuses a tampered install receipt that points outside .continue', () => {
  const fixture = createFixture();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-continue-outside-'));
  const userFile = path.join(outsideDir, 'user-notes.md');
  try {
    applyInstallPlan(createSkillPlan(fixture));
    fs.writeFileSync(userFile, '# Not ECC\n', 'utf8');
    const statePath = path.join(fixture.projectRoot, '.continue', 'ecc-install-state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(statePath, JSON.stringify({
      ...state,
      operations: state.operations.map(operation => ({ ...operation, destinationPath: outsideDir })),
    }, null, 2), 'utf8');

    const result = uninstallInstalledStates({
      repoRoot: REPO_ROOT,
      projectRoot: fixture.projectRoot,
      homeDir: fixture.homeDir,
      targets: ['continue'],
    });
    assert.strictEqual(result.results[0].status, 'error');
    assert.match(result.results[0].error, /outside the install root/i);
    assert.deepStrictEqual(result.results[0].removedPaths, []);
    assert.strictEqual(fs.readFileSync(userFile, 'utf8'), '# Not ECC\n');
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    cleanupFixture(fixture);
  }
});

test('does not write through a symlinked skill directory', () => {
  const fixture = createFixture();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-continue-outside-'));
  const outsideSkill = path.join(outsideDir, 'SKILL.md');
  try {
    fs.writeFileSync(outsideSkill, '# Outside skill\n', 'utf8');
    const skillsDir = path.join(fixture.projectRoot, '.continue', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(skillsDir, 'tdd-workflow'), 'dir');

    const result = applyInstallPlan(createSkillPlan(fixture));
    assert.strictEqual(fs.readFileSync(outsideSkill, 'utf8'), '# Outside skill\n');
    assert.deepStrictEqual(fs.readdirSync(outsideDir), ['SKILL.md']);
    assert.ok(!result.statePreview.operations.some(operation => (
      operation.destinationPath.startsWith(path.join(skillsDir, 'tdd-workflow'))
    )));
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    cleanupFixture(fixture);
  }
});

test('refuses to install through a symlinked .continue root', () => {
  const fixture = createFixture();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-continue-outside-'));
  try {
    fs.symlinkSync(outsideDir, path.join(fixture.projectRoot, '.continue'), 'dir');
    assert.throws(
      () => applyInstallPlan(createSkillPlan(fixture)),
      /symlinked path/i
    );
    assert.deepStrictEqual(fs.readdirSync(outsideDir), []);
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    cleanupFixture(fixture);
  }
});

test('refuses the receipt under a symlinked .continue root when every copy is skipped', () => {
  const fixture = createFixture();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-continue-outside-'));
  try {
    const userSkill = path.join(outsideDir, 'skills', 'tdd-workflow', 'SKILL.md');
    fs.mkdirSync(path.dirname(userSkill), { recursive: true });
    fs.writeFileSync(userSkill, 'User-authored skill\n');
    fs.symlinkSync(outsideDir, path.join(fixture.projectRoot, '.continue'), 'dir');
    assert.throws(
      () => applyInstallPlan(createSkillPlan(fixture)),
      /symlinked path/i
    );
    assert.ok(!fs.existsSync(path.join(outsideDir, 'ecc-install-state.json')));
    assert.strictEqual(fs.readFileSync(userSkill, 'utf8'), 'User-authored skill\n');
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    cleanupFixture(fixture);
  }
});

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
