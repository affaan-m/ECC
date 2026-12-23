'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { withFixture, write, update } = require('./helpers/context-fixture');
const store = require('../../scripts/lib/context-profile-store');
const { projectListing } = require('../../scripts/lib/context-listing-projection');

// The fixture's kernel skills are selected by Lean; everything else is routed.
const EXTRA = ['alpha', 'beta'];

// Every folder the projection reads or writes is a temporary one, and env and
// homeDir are always passed, so the real Claude home is never touched.
function fixture(callback, { exclude = ['skill:shared'], target = 'claude', configured = true } = {}) {
  return withFixture(repoRoot => {
    for (const id of EXTRA) write(repoRoot, `skills/${id}/SKILL.md`, `---\nname: ${id}\ndescription: Help with ${id}.\n---\n\n# ${id}\n`);
    update(repoRoot, 'manifests/install-modules.json', value => ({ ...value, modules: value.modules.map(module => ({
      ...module, paths: [...module.paths, ...EXTRA.map(id => `skills/${id}`)] })) }));
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ecc-listing-'));
    const stateRoot = path.join(root, 'managed');
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    fs.mkdirSync(home);
    fs.mkdirSync(project);
    const userSkills = path.join(home, '.claude', 'skills');
    const projectSkills = path.join(project, '.claude', 'skills');
    const settings = path.join(project, '.claude', 'settings.local.json');
    const run = (extra = {}) => projectListing({ repoRoot, stateRoot, projectDir: project, env: {}, homeDir: home, ...extra });
    // Copy a fixture skill the way an install would, optionally diverging from it.
    const install = (skills, name, { folder = name, declared = name, description = `Help with ${name}.`, content } = {}) => {
      write(skills, `${folder}/SKILL.md`, content ?? `---\nname: ${declared}\ndescription: ${description}\n---\n\n# ${name}\n`);
    };
    try {
      if (configured) store.applyStore({ repoRoot, stateRoot, target, exclude });
      return callback({ repoRoot, root, stateRoot, home, project, userSkills, projectSkills, settings, run, install });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('selected skills get no key; routed and excluded ECC copies are proposed as name-only', () => fixture(({ projectSkills, settings, run, install }) => {
  for (const name of ['ecc-guide', 'feature', 'shared']) install(projectSkills, name);
  const result = run({ dryRun: true });
  assert.equal(result.status, 'proposed');
  assert.deepEqual(result.add, ['feature', 'shared']);
  assert.deepEqual(result.remove, []);
  assert.deepEqual(result.kept, []);
  assert.equal(result.stale, false);
  assert.equal(result.settingsPath, settings);
  assert.equal(path.dirname(result.receiptPath).endsWith('listing-projections'), true);
  // alpha and beta are routed but not installed.
  assert.deepEqual([result.conflict, result.descriptionDiffers, result.absent], [0, 0, 2]);
  assert.ok(result.limitations.some(line => /plugin/i.test(line)));
}));

test('a skill is owned only when every same-named copy is unmodified ECC and all three names agree', () => fixture(({ userSkills, projectSkills, run, install }) => {
  install(projectSkills, 'ecc-guide');
  // Conflict: an ECC copy in one folder, another skill of that name in the other.
  install(projectSkills, 'feature');
  install(userSkills, 'feature', { description: 'Mine.' });
  // Conflict: the other one is unreadable and only its folder name is known.
  install(userSkills, 'shared');
  install(projectSkills, 'shared', { content: '---\nname: [\n---\n' });
  // Conflict: the other one only declares the name.
  install(projectSkills, 'alpha');
  install(userSkills, 'alpha', { folder: 'something-else', description: 'Mine.' });
  // A copy under another folder name is not one the override key would reach.
  install(projectSkills, 'beta', { folder: 'beta-copy' });
  const result = run({ dryRun: true });
  assert.deepEqual(result.add, []);
  assert.deepEqual([result.conflict, result.descriptionDiffers, result.absent], [3, 1, 0]);
}));

test('a descriptionless skill and a changed description are never owned; two ECC copies are', () => fixture(({ userSkills, projectSkills, run, install }) => {
  install(userSkills, 'feature');
  install(projectSkills, 'feature');
  install(projectSkills, 'shared', { content: '---\nname: shared\n---\n' });
  install(projectSkills, 'alpha', { description: 'Rewritten.' });
  const result = run({ dryRun: true });
  assert.deepEqual(result.add, ['feature']);
  assert.deepEqual([result.conflict, result.descriptionDiffers, result.absent], [0, 2, 1]);
}));

test('the user folder follows CLAUDE_CONFIG_DIR, and the project folder may be the same one', () => fixture(({ root, home, project, run, install }) => {
  const config = path.join(root, 'config');
  install(path.join(config, 'skills'), 'feature');
  install(path.join(home, '.claude', 'skills'), 'shared');
  assert.deepEqual(run({ dryRun: true, env: { CLAUDE_CONFIG_DIR: config } }).add, ['feature']);
  assert.deepEqual(run({ dryRun: true }).add, ['shared']);
  install(path.join(project, '.claude', 'skills'), 'alpha');
  const same = run({ dryRun: true, env: { CLAUDE_CONFIG_DIR: path.join(project, '.claude') } });
  assert.deepEqual([same.add, same.conflict], [['alpha'], 0]);
}));

test('an unconfigured or non-Claude store is refused and says how to set it', () => {
  for (const options of [{ configured: false }, { target: 'codex' }]) {
    fixture(({ projectSkills, run, install }) => {
      install(projectSkills, 'feature');
      assert.throws(() => run({ dryRun: true }), /profile set .*--target claude/);
    }, options);
  }
});

test('a store needing recovery is refused', () => fixture(({ stateRoot, projectSkills, run, install }) => {
  install(projectSkills, 'feature');
  fs.writeFileSync(path.join(stateRoot, '.lock'), '{}');
  assert.throws(() => run({ dryRun: true }), /recover/i);
}));

test('a stale profile previews as stale and refuses to apply', () => fixture(({ repoRoot, projectSkills, settings, run, install }) => {
  install(projectSkills, 'feature');
  write(repoRoot, 'skills/shared/SKILL.md', '---\nname: shared\ndescription: Changed upstream.\n---\n\n# shared\n');
  assert.equal(run({ dryRun: true }).stale, true);
  assert.throws(() => run(), /stale/);
  assert.equal(fs.existsSync(settings), false);
}));

test('with no ECC copy in either folder the command explains that plugin installs ignore overrides', () => fixture(({ projectSkills, project, run, install }) => {
  install(projectSkills, 'feature', { description: 'Mine.' });
  assert.throws(() => run({ dryRun: true }), error => /plugin/.test(error.message) && !/--remove/.test(error.message));
  fs.rmSync(path.join(project, '.claude'), { recursive: true });
  assert.throws(() => run(), /plugin/);
  assert.equal(fs.existsSync(path.join(project, '.claude')), false);
}));

test('a missing project directory and a .claude that leaves the project are refused', t => fixture(({ root, project, run }) => {
  assert.throws(() => run({ dryRun: true, projectDir: path.join(root, 'absent') }), /ENOENT|project/i);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(project, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => run({ dryRun: true }), /outside/);
  t.diagnostic('refused');
}));

test('a case variant of the project path shares one receipt', { skip: process.platform !== 'win32' }, () => fixture(({ project, projectSkills, run, install }) => {
  install(projectSkills, 'feature');
  const variant = project.replace(/^[a-z]:/i, drive => drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase());
  assert.notEqual(variant, project);
  assert.equal(run({ dryRun: true, projectDir: variant.toUpperCase() }).receiptPath, run({ dryRun: true }).receiptPath);
}));
