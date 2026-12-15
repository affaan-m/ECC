'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createManifestInstallPlan } = require('../../scripts/lib/install/plan');
const { applyInstallPlan } = require('../../scripts/lib/install/apply');
const { withHookConsent } = require('../../scripts/lib/install/hook-consent');
const { readInstallState } = require('../../scripts/lib/install-state');
const {
  buildDoctorReport,
  repairInstalledStates,
  uninstallInstalledStates,
} = require('../../scripts/lib/install-lifecycle');

const repoRoot = path.resolve(__dirname, '../..');
const helperFiles = [
  'setup-package-manager.js', 'lib/package-manager.js', 'lib/utils.js',
  'lib/agent-data-home.js', 'lib/path-safety.js', 'package.json',
];
let passed = 0;
let failed = 0;

function test(name, run) {
  try {
    run();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}\n    ${error.stack}`);
  }
}

function createDisposableContext() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc antigravity tdd '));
  const homeDir = path.join(temporary, 'clean home');
  const projectRoot = path.join(temporary, 'esm project');
  fs.mkdirSync(homeDir);
  fs.mkdirSync(projectRoot);
  fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({
    type: 'module', packageManager: 'pnpm@10.0.0',
  }));
  // Pass only execution essentials: no inherited credentials, Claude settings,
  // NODE_OPTIONS, BASH_ENV, or user hook configuration enter child processes.
  const env = {
    PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, 'config'),
    XDG_DATA_HOME: path.join(homeDir, 'data'),
    ECC_AGENT_DATA_HOME: path.join(homeDir, 'ecc-data'),
    NODE_PATH: '',
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
  };
  for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { temporary, homeDir, projectRoot, env };
}

function fixture(run) {
  const { temporary, homeDir, projectRoot, env } = createDisposableContext();
  try {
    const plan = withHookConsent(createManifestInstallPlan({
      sourceRoot: repoRoot, target: 'antigravity', profileId: 'minimal',
      homeDir, projectRoot, env,
    }), 'declined');
    applyInstallPlan(plan);
    run({ plan, env, homeDir, projectRoot, targetRoot: plan.targetRoot });
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function installedStepZero(targetRoot) {
  const skill = fs.readFileSync(path.join(targetRoot, 'skills/tdd-workflow/SKILL.md'), 'utf8');
  const step = skill.slice(skill.indexOf('### Step 0:'));
  const block = step.match(/```bash\r?\n([\s\S]*?)\r?\n\s*```/);
  assert.ok(block, 'Installed TDD skill must expose its Step 0 shell command');
  return block[1];
}

function assertDetectsProject(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /Package Manager:\s+pnpm\b/);
  assert.match(result.stdout, /Source:\s+package\.json\b/);
}

function runInstalledStep(context) {
  const command = installedStepZero(context.targetRoot);
  assert.match(command, /node\s+"?\.agents\/ecc\/scripts\/setup-package-manager\.js"?\s+--detect/);
  assert.doesNotMatch(command, /CLAUDE_PLUGIN_ROOT|CLAUDE_CONFIG_DIR|\$HOME\/\.claude/);
  // Windows need not have a configured Bash/WSL. Exercise the same installed
  // entrypoint there; Unix also executes the complete documented shell recipe.
  const executable = process.platform === 'win32' ? process.execPath : 'bash';
  const args = process.platform === 'win32'
    ? [path.join(context.targetRoot, 'ecc/scripts/setup-package-manager.js'), '--detect']
    : ['--noprofile', '--norc', '-c', command];
  assertDetectsProject(spawnSync(executable, args, {
    cwd: context.projectRoot, env: context.env, encoding: 'utf8', timeout: 10000,
  }));
}

console.log('=== Testing installed Antigravity TDD workflow ===');

test('minimal install runs the installed Step 0 from an ESM project with spaces and no Claude home', () => fixture(context => {
  assert.equal(fs.existsSync(path.join(context.targetRoot, 'hooks.json')), false);
  assert.equal(fs.existsSync(path.join(context.targetRoot, 'scripts/hooks')), false);
  runInstalledStep(context);
  assert.equal(fs.existsSync(path.join(context.homeDir, '.claude')), false);
}));

test('minimal install owns the complete CommonJS detector closure without hook runtime', () => fixture(context => {
  const state = readInstallState(context.plan.installStatePath);
  assert.equal(state.request.hookConsent, 'declined');
  for (const relativePath of helperFiles) {
    const destination = path.join(context.targetRoot, 'ecc', 'scripts', relativePath);
    assert.ok(fs.existsSync(destination), `Missing detector dependency: ${relativePath}`);
    assert.ok(state.operations.some(operation => operation.destinationPath === destination
      && operation.ownership === 'managed'), `Unmanaged detector dependency: ${relativePath}`);
  }
  const packageScope = JSON.parse(fs.readFileSync(path.join(context.targetRoot, 'ecc/scripts/package.json'), 'utf8'));
  assert.equal(packageScope.type, 'commonjs');
  assertDetectsProject(spawnSync(process.execPath, [
    path.join(context.targetRoot, 'ecc/scripts/setup-package-manager.js'), '--detect',
  ], { cwd: context.projectRoot, env: context.env, encoding: 'utf8', timeout: 10000 }));
}));

test('doctor and repair restore the detector, boundary, and TDD skill while uninstall preserves unmanaged files', () => fixture(context => {
  const helper = path.join(context.targetRoot, 'ecc/scripts/setup-package-manager.js');
  const boundary = path.join(context.targetRoot, 'ecc/scripts/package.json');
  const tddSkill = path.join(context.targetRoot, 'skills/tdd-workflow/SKILL.md');
  const lifecycle = {
    repoRoot, homeDir: context.homeDir, projectRoot: context.projectRoot,
    targets: ['antigravity'], env: context.env,
  };
  assert.equal(buildDoctorReport(lifecycle).results[0].status, 'ok');
  for (const managedFile of [helper, boundary, tddSkill]) {
    if (fs.existsSync(managedFile)) fs.unlinkSync(managedFile);
  }
  const missingReport = buildDoctorReport(lifecycle).results[0];
  assert.equal(missingReport.status, 'error');
  assert.ok(missingReport.issues.some(issue => issue.code === 'missing-managed-files'));
  const repaired = repairInstalledStates(lifecycle).results[0];
  assert.equal(repaired.status, 'repaired', repaired.error);
  assert.ok(fs.existsSync(helper), 'Repair must restore the managed detector');
  assert.equal(JSON.parse(fs.readFileSync(boundary, 'utf8')).type, 'commonjs');
  const repairedSkill = fs.readFileSync(tddSkill, 'utf8');
  assert.match(repairedSkill, /node \.agents\/ecc\/scripts\/setup-package-manager\.js --detect/);
  assert.doesNotMatch(repairedSkill, /CLAUDE_PLUGIN_ROOT/);
  assert.equal(buildDoctorReport(lifecycle).results[0].status, 'ok');
  runInstalledStep(context);
  const userFile = path.join(context.targetRoot, 'ecc/scripts/user-tool.js');
  const projectFile = path.join(context.projectRoot, 'user-notes.txt');
  const userScript = 'console.log(require("node:path").basename(__filename));\n';
  fs.writeFileSync(userFile, userScript);
  fs.writeFileSync(projectFile, 'project notes\n');
  const uninstalled = uninstallInstalledStates(lifecycle).results[0];
  // Keep the shared package scope while a user script still relies on it.
  assert.equal(uninstalled.status, 'partial', uninstalled.error);
  assert.ok(uninstalled.retainedPaths.includes(boundary));
  for (const relativePath of helperFiles.filter(file => file !== 'package.json')) {
    assert.equal(fs.existsSync(path.join(context.targetRoot, 'ecc', 'scripts', relativePath)), false,
      `Uninstall must remove managed detector file: ${relativePath}`);
  }
  assert.equal(fs.readFileSync(userFile, 'utf8'), userScript);
  const userResult = spawnSync(process.execPath, [userFile], {
    cwd: context.projectRoot, env: context.env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(userResult.status, 0, userResult.stderr);
  assert.match(userResult.stdout, /user-tool\.js/);
  assert.equal(fs.readFileSync(projectFile, 'utf8'), 'project notes\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(context.projectRoot, 'package.json'), 'utf8')).type, 'module');
  fs.unlinkSync(userFile);
  assert.equal(uninstallInstalledStates(lifecycle).results[0].status, 'uninstalled');
  assert.equal(fs.existsSync(boundary), false);
}));

test('refuses CommonJS boundary migration when pre-existing user ESM scripts or module boundary exist', () => {
  for (const scenario of [
    { file: 'user-esm.js', content: 'export const x = 1;\n', expectNoBoundary: true },
    { file: 'package.json', content: '{"type":"module"}\n', expectNoBoundary: false },
  ]) {
    const { temporary, homeDir, projectRoot, env } = createDisposableContext();
    try {
      const scriptsDir = path.join(projectRoot, '.agents/ecc/scripts');
      fs.mkdirSync(scriptsDir, { recursive: true });
      const userPath = path.join(scriptsDir, scenario.file);
      fs.writeFileSync(userPath, scenario.content);
      const plan = withHookConsent(createManifestInstallPlan({
        sourceRoot: repoRoot, target: 'antigravity', profileId: 'minimal',
        homeDir, projectRoot, env,
      }), 'declined');
      assert.throws(() => applyInstallPlan(plan), /Refusing CommonJS runtime migration/);
      assert.equal(fs.readFileSync(userPath, 'utf8'), scenario.content);
      if (scenario.expectNoBoundary) {
        assert.equal(fs.existsSync(path.join(scriptsDir, 'package.json')), false);
      }
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
});

test('preserves pre-existing user-owned helper and CommonJS boundary across install, repair, and uninstall', () => {
  const { temporary, homeDir, projectRoot, env } = createDisposableContext();
  try {
    const scriptsDir = path.join(projectRoot, '.agents/ecc/scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const userHelper = path.join(scriptsDir, 'setup-package-manager.js');
    const userBoundary = path.join(scriptsDir, 'package.json');
    const helperContent = 'USER OWNED HELPER SENTINEL\n';
    const boundaryContent = '{"type":"commonjs","private":true}\n';
    fs.writeFileSync(userHelper, helperContent);
    fs.writeFileSync(userBoundary, boundaryContent);
    const plan = withHookConsent(createManifestInstallPlan({
      sourceRoot: repoRoot, target: 'antigravity', profileId: 'minimal',
      homeDir, projectRoot, env,
    }), 'declined');
    applyInstallPlan(plan);
    assert.equal(fs.readFileSync(userHelper, 'utf8'), helperContent);
    assert.equal(fs.readFileSync(userBoundary, 'utf8'), boundaryContent);
    const state = readInstallState(plan.installStatePath);
    assert.ok(!state.operations.some(operation =>
      operation.destinationPath === userHelper || operation.destinationPath === userBoundary));
    const lifecycle = { repoRoot, homeDir, projectRoot, targets: ['antigravity'], env };
    const repaired = repairInstalledStates(lifecycle);
    assert.equal(repaired.summary.errorCount, 0, JSON.stringify(repaired));
    assert.equal(fs.readFileSync(userHelper, 'utf8'), helperContent);
    assert.equal(fs.readFileSync(userBoundary, 'utf8'), boundaryContent);
    const uninstalled = uninstallInstalledStates(lifecycle);
    assert.equal(uninstalled.summary.errorCount, 0, JSON.stringify(uninstalled));
    assert.equal(fs.readFileSync(userHelper, 'utf8'), helperContent);
    assert.equal(fs.readFileSync(userBoundary, 'utf8'), boundaryContent);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

console.log(`Results: Passed: ${passed}, Failed: ${failed}`);
process.exitCode = failed ? 1 : 0;
