/**
 * Lifecycle fixtures for the AtomCode install target (skills-only).
 *
 * Each scenario is isolated in a temp home directory. Together they verify that
 * an ECC-managed skill install under ~/.atomcode is discoverable, repairable,
 * and uninstallable, while user-owned configuration (~/.atomcode/config.toml,
 * .mcp.json) and user-written skills are preserved throughout. Mirrors the
 * OpenCode home-target lifecycle fixtures in install-lifecycle.test.js.
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  buildDoctorReport,
  discoverInstalledStates,
  repairInstalledStates,
  uninstallInstalledStates,
} = require('../../scripts/lib/install-lifecycle');
const {
  createInstallState,
  writeInstallState,
} = require('../../scripts/lib/install-state');

const REPO_ROOT = path.join(__dirname, '..', '..');
const CURRENT_PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')
).version;
const CURRENT_MANIFEST_VERSION = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'manifests', 'install-modules.json'), 'utf8')
).version;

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

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function writeState(filePath, options) {
  const state = createInstallState(options);
  writeInstallState(filePath, state);
  return state;
}

// User-owned files ECC must never touch: config.toml, .mcp.json, and a
// hand-written skill that is not part of any managed operation.
function writeUserFiles(homeDir) {
  const targetRoot = path.join(homeDir, '.atomcode');
  fs.mkdirSync(path.join(targetRoot, 'skills', 'my-user-skill'), { recursive: true });
  fs.writeFileSync(path.join(targetRoot, 'config.toml'), '# user configuration\n');
  fs.writeFileSync(path.join(targetRoot, '.mcp.json'), `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
  fs.writeFileSync(
    path.join(targetRoot, 'skills', 'my-user-skill', 'SKILL.md'),
    '---\nname: my-user-skill\ndescription: user owned\n---\n'
  );
  return {
    configToml: path.join(targetRoot, 'config.toml'),
    mcpJson: path.join(targetRoot, '.mcp.json'),
    userSkill: path.join(targetRoot, 'skills', 'my-user-skill', 'SKILL.md'),
  };
}

// Capture original contents so every lifecycle phase is checked against what
// the user actually wrote, not merely that the path still exists — existence
// alone would miss truncation or overwrite.
function snapshotUserFiles(userFiles) {
  const contents = new Map();
  for (const [label, filePath] of Object.entries(userFiles)) {
    contents.set(label, fs.readFileSync(filePath, 'utf8'));
  }
  return contents;
}

function assertUserFilesPreserved(userFiles, originalContents) {
  for (const [label, filePath] of Object.entries(userFiles)) {
    assert.ok(fs.existsSync(filePath), `user file should be preserved: ${label} (${filePath})`);
    const before = originalContents.get(label);
    if (before === undefined) continue;
    const after = fs.readFileSync(filePath, 'utf8');
    assert.strictEqual(
      after,
      before,
      `user file content should be unchanged: ${label} (${filePath})`
    );
  }
}

function createAtomcodeStateOptions(homeDir, overrides = {}) {
  const targetRoot = overrides.targetRoot || path.join(homeDir, '.atomcode');
  const installStatePath = overrides.installStatePath || path.join(targetRoot, 'ecc-install-state.json');
  const sourceRelativePath = overrides.sourceRelativePath || path.join('skills', 'accessibility', 'SKILL.md');
  const sourcePath = path.join(REPO_ROOT, sourceRelativePath);
  const destinationPath = overrides.destinationPath || path.join(targetRoot, 'skills', 'accessibility', 'SKILL.md');
  return {
    adapter: { id: 'atomcode-home', target: 'atomcode', kind: 'home' },
    targetRoot,
    installStatePath,
    request: {
      profile: null,
      modules: ['skill-accessibility'],
      includeComponents: [],
      excludeComponents: [],
      legacyLanguages: [],
      legacyMode: false,
      ...(overrides.request || {}),
    },
    resolution: {
      selectedModules: ['skill-accessibility'],
      skippedModules: [],
      ...(overrides.resolution || {}),
    },
    operations: overrides.operations || [{
      kind: 'copy-file',
      moduleId: 'skill-accessibility',
      sourcePath,
      sourceRelativePath,
      destinationPath,
      strategy: 'preserve-relative-path',
      ownership: 'managed',
      scaffoldOnly: false,
      contentSha256: crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex'),
    }],
    source: {
      repoVersion: CURRENT_PACKAGE_VERSION,
      repoCommit: null,
      manifestVersion: CURRENT_MANIFEST_VERSION,
      ...(overrides.source || {}),
    },
  };
}

function materializeManagedSkill(options) {
  fs.mkdirSync(path.dirname(options.operations[0].destinationPath), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, options.operations[0].sourceRelativePath),
    options.operations[0].destinationPath
  );
}

console.log('=== Testing AtomCode install lifecycle ===\n');

test('discovers and doctors an installed atomcode skill while preserving user files', () => {
  const homeDir = createTempDir('atomcode-lifecycle-home-');
  const projectRoot = createTempDir('atomcode-lifecycle-project-');

  try {
    const userFiles = writeUserFiles(homeDir);
    const originalContents = snapshotUserFiles(userFiles);
    const options = createAtomcodeStateOptions(homeDir);
    materializeManagedSkill(options);
    writeState(options.installStatePath, options);

    const records = discoverInstalledStates({ homeDir, projectRoot, targets: ['atomcode'] });
    assert.strictEqual(records.length, 1, 'expected one discovered atomcode install');
    assert.strictEqual(records[0].exists, true);
    assert.strictEqual(records[0].installStatePath, options.installStatePath);

    const doctor = buildDoctorReport({ repoRoot: REPO_ROOT, homeDir, projectRoot, targets: ['atomcode'] });
    assert.strictEqual(doctor.results.length, 1);
    assert.strictEqual(doctor.results[0].status, 'ok');
    assert.strictEqual(doctor.summary.errorCount, 0);
    assert.strictEqual(doctor.results[0].installStatePath, options.installStatePath);

    assertUserFilesPreserved(userFiles, originalContents);
  } finally {
    cleanup(homeDir);
    cleanup(projectRoot);
  }
});

test('repair restores a missing managed skill and preserves user config and skills', () => {
  const homeDir = createTempDir('atomcode-lifecycle-home-');
  const projectRoot = createTempDir('atomcode-lifecycle-project-');

  try {
    const userFiles = writeUserFiles(homeDir);
    const originalContents = snapshotUserFiles(userFiles);
    const options = createAtomcodeStateOptions(homeDir);
    // The managed skill file is deliberately absent (deleted/corrupted scenario).
    writeState(options.installStatePath, options);
    assert.ok(!fs.existsSync(options.operations[0].destinationPath), 'precondition: managed file absent');

    const result = repairInstalledStates({ repoRoot: REPO_ROOT, homeDir, projectRoot, targets: ['atomcode'] });
    assert.strictEqual(result.results.length, 1);
    assert.strictEqual(result.results[0].status, 'repaired');
    assert.strictEqual(result.results[0].error, null);
    assert.strictEqual(result.results[0].stateRefreshed, true);
    assert.ok(fs.existsSync(options.operations[0].destinationPath), 'managed skill should be restored by repair');

    assertUserFilesPreserved(userFiles, originalContents);
  } finally {
    cleanup(homeDir);
    cleanup(projectRoot);
  }
});

test('uninstall removes the managed skill and state while preserving user config and skills', () => {
  const homeDir = createTempDir('atomcode-lifecycle-home-');
  const projectRoot = createTempDir('atomcode-lifecycle-project-');

  try {
    const userFiles = writeUserFiles(homeDir);
    const originalContents = snapshotUserFiles(userFiles);
    const options = createAtomcodeStateOptions(homeDir);
    materializeManagedSkill(options);
    writeState(options.installStatePath, options);

    const uninstall = uninstallInstalledStates({ homeDir, projectRoot, targets: ['atomcode'] });
    assert.strictEqual(uninstall.results[0].status, 'uninstalled');
    assert.ok(!fs.existsSync(options.operations[0].destinationPath), 'managed skill should be removed');
    assert.ok(!fs.existsSync(options.installStatePath), 'install state should be removed');

    assertUserFilesPreserved(userFiles, originalContents);
  } finally {
    cleanup(homeDir);
    cleanup(projectRoot);
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
