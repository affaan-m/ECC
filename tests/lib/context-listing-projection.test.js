'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { withFixture, write, update } = require('./helpers/context-fixture');
const { trySymlink } = require('./helpers/symlink-support');
const store = require('../../scripts/lib/context-profile-store');
const { projectListing } = require('../../scripts/lib/context-listing-projection');
const { runWithSettingsLock } = require('../../scripts/lib/install/claude-settings-lock');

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

test('a linked skill folder counts like any other', () => fixture(({ root, userSkills, projectSkills, run, install }) => {
  install(projectSkills, 'feature');
  install(root, 'feature', { folder: 'elsewhere', description: 'Mine.' });
  fs.mkdirSync(userSkills, { recursive: true });
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(userSkills, 'feature'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = run({ dryRun: true });
  assert.deepEqual([result.add, result.conflict], [[], 1]);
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
    fixture(({ projectSkills, settings, stateRoot, run, install }) => {
      install(projectSkills, 'feature');
      for (const extra of [{ dryRun: true }, {}]) assert.throws(() => run(extra), /profile set .*--target claude/);
      assert.equal(fs.existsSync(settings), false);
      assert.equal(fs.existsSync(path.join(stateRoot, 'listing-projections')), false);
    }, options);
  }
});

test('a store needing recovery is refused', () => fixture(({ stateRoot, projectSkills, settings, run, install }) => {
  install(projectSkills, 'feature');
  fs.writeFileSync(path.join(stateRoot, '.lock'), '{}');
  for (const extra of [{ dryRun: true }, {}]) assert.throws(() => run(extra), /recover/i);
  assert.equal(fs.existsSync(settings), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'listing-projections')), false);
}));

test('a stale profile previews as stale and refuses to apply', () => fixture(({ repoRoot, projectSkills, settings, run, install }) => {
  install(projectSkills, 'feature');
  write(repoRoot, 'skills/shared/SKILL.md', '---\nname: shared\ndescription: Changed upstream.\n---\n\n# shared\n');
  assert.equal(run({ dryRun: true }).stale, true);
  assert.throws(() => run(), /stale/);
  assert.equal(fs.existsSync(settings), false);
}));

test('with no ECC copy in either folder the command explains that plugin installs ignore overrides', () => fixture(({ projectSkills, project, run, install }) => {
  install(projectSkills, 'my-notes', { description: 'Mine.' });
  assert.throws(() => run({ dryRun: true }), error => /plugin/.test(error.message) && !/--remove/.test(error.message));
  fs.rmSync(path.join(project, '.claude'), { recursive: true });
  assert.throws(() => run(), /plugin/);
  assert.equal(fs.existsSync(path.join(project, '.claude')), false);
}));

test('copies from another ECC version are named as the reason, not a plugin install', () => fixture(({ userSkills, projectSkills, run, install }) => {
  install(projectSkills, 'ecc-guide', { folder: 'my-guide', description: 'An older text.' });
  install(projectSkills, 'feature', { description: 'An older text.' });
  install(userSkills, 'feature', { description: 'An older text.' });
  install(projectSkills, 'my-notes');
  for (const extra of [{}, { dryRun: true }]) {
    assert.throws(() => run(extra), error => /description: 2,/.test(error.message) && /version/.test(error.message)
      && !/plugin/.test(error.message));
  }
}));

test('a skill the user set in another settings file is not overridden from the local one', () => fixture(({ home, project, projectSkills, settings, run, install }) => {
  for (const name of ['feature', 'shared', 'alpha']) install(projectSkills, name);
  const user = path.join(home, '.claude', 'settings.json');
  const shared = path.join(project, '.claude', 'settings.json');
  saveSettings(user, { skillOverrides: { feature: 'off', unrelated: 'off' } });
  saveSettings(shared, { skillOverrides: { shared: 'user-invocable-only' } });
  const before = [bytesOf(user), bytesOf(shared)];
  const preview = run({ dryRun: true });
  assert.deepEqual([preview.add, preview.kept], [['alpha'], ['feature', 'shared']]);
  assert.deepEqual([run().kept, run().status], [['feature', 'shared'], 'unchanged']);
  assert.deepEqual(readJson(settings), { skillOverrides: { alpha: 'name-only' } });
  // Set there after ECC wrote its key: the key ECC wrote would hide it.
  saveSettings(user, { skillOverrides: { alpha: 'off', feature: 'off' } });
  const released = run();
  assert.deepEqual([released.remove, released.kept, bytesOf(shared)], [['alpha'], ['feature', 'shared'], before[1]]);
  assert.deepEqual(run().kept, ['alpha', 'feature', 'shared']);
  assert.equal(readJson(settings).skillOverrides, undefined);
}));

test('other settings files are read from CLAUDE_CONFIG_DIR, and a broken one stops only apply', () => installed(({ root, home, settings, run }) => {
  const config = path.join(root, 'config');
  const env = { CLAUDE_CONFIG_DIR: config };
  saveSettings(path.join(home, '.claude', 'settings.json'), { skillOverrides: { feature: 'off' } });
  saveSettings(path.join(config, 'settings.json'), { skillOverrides: { shared: 'off' } });
  assert.deepEqual(run({ env }).add, ['feature']);
  for (const content of ['{ not json', '{"skillOverrides":[]}']) {
    saveSettings(path.join(config, 'settings.json'), content);
    const bytes = bytesOf(settings);
    assert.throws(() => run({ env }), error => error.message.includes(path.join(config, 'settings.json')));
    assert.equal(bytesOf(settings), bytes);
  }
  assert.equal(run({ env, remove: true }).status, 'removed');
}));

test('a missing project directory and a .claude that leaves the project are refused', t => fixture(({ root, project, run }) => {
  assert.throws(() => run({ dryRun: true, projectDir: path.join(root, 'absent') }), /ENOENT|project/i);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(project, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => run({ dryRun: true }), /outside/);
  t.diagnostic('refused');
}));

test('a .claude linked to another folder of the same project is refused, dry run included', () => fixture(({ project, userSkills, run, install }) => {
  install(userSkills, 'feature');
  const inside = path.join(project, 'config');
  fs.mkdirSync(inside);
  fs.symlinkSync(inside, path.join(project, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const extra of [{ dryRun: true }, {}, { remove: true }]) assert.throws(() => run(extra), /symlink/);
  assert.deepEqual(fs.readdirSync(inside), []);
}));

test('a case variant of the project path shares one receipt', { skip: process.platform !== 'win32' }, () => fixture(({ project, projectSkills, run, install }) => {
  install(projectSkills, 'feature');
  const variant = project.replace(/^[a-z]:/i, drive => drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase());
  assert.notEqual(variant, project);
  assert.equal(run({ dryRun: true, projectDir: variant.toUpperCase() }).receiptPath, run({ dryRun: true }).receiptPath);
}));

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const saveSettings = (file, value) => write(path.dirname(file), path.basename(file),
  typeof value === 'string' ? value : `${JSON.stringify(value, null, 4)}\n`);
const bytesOf = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const owned = result => readJson(result.receiptPath).keys;

// Two routed ECC copies installed in the project: the common starting point.
function installed(callback, options) {
  return fixture(context => {
    for (const name of ['feature', 'shared']) context.install(context.projectSkills, name);
    return callback(context);
  }, options);
}

test('apply writes owned keys and a receipt, and a second apply writes nothing', () => installed(({ settings, run }) => {
  const applied = run();
  assert.equal(applied.status, 'applied');
  assert.deepEqual(readJson(settings), { skillOverrides: { feature: 'name-only', shared: 'name-only' } });
  assert.deepEqual(owned(applied), ['feature', 'shared']);
  const receipt = readJson(applied.receiptPath);
  assert.deepEqual([receipt.settingsPath, receipt.createdSettingsFile, receipt.profileId], [settings, true, 'lean@1']);

  const before = [bytesOf(settings), bytesOf(applied.receiptPath), fs.statSync(applied.receiptPath).mtimeMs];
  const again = run();
  assert.equal(again.status, 'unchanged');
  assert.deepEqual([again.add, again.remove, again.kept], [[], [], []]);
  assert.deepEqual([bytesOf(settings), bytesOf(applied.receiptPath), fs.statSync(applied.receiptPath).mtimeMs], before);
}));

test('dry runs and no-change runs write nothing and create no directory', () => installed(({ stateRoot, project, settings, run }) => {
  fs.rmSync(path.join(project, '.claude', 'skills'), { recursive: true });
  const config = path.join(project, '..', 'config');
  write(config, 'skills/feature/SKILL.md', '---\nname: feature\ndescription: Help with feature.\n---\n');
  const env = { CLAUDE_CONFIG_DIR: config };
  fs.rmdirSync(path.join(project, '.claude'));
  assert.equal(run({ env, dryRun: true }).status, 'proposed');
  assert.equal(run({ env, dryRun: true, remove: true }).status, 'proposed');
  assert.equal(run({ env, remove: true }).status, 'unchanged');
  assert.equal(fs.existsSync(path.join(project, '.claude')), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'listing-projections')), false);
  assert.equal(fs.existsSync(settings), false);
}));

test('a user value for a wanted key is left alone and never becomes ECC owned', () => installed(({ settings, run }) => {
  saveSettings(settings, { skillOverrides: { feature: 'name-only' } });
  const applied = run();
  assert.deepEqual([applied.add, applied.kept], [['shared'], ['feature']]);
  assert.deepEqual(owned(applied), ['shared']);
  run({ remove: true });
  assert.deepEqual(readJson(settings), { skillOverrides: { feature: 'name-only' } });
}));

test('an edited ECC key is kept, forgotten, and stays the user\'s', () => installed(({ settings, run }) => {
  run();
  saveSettings(settings, { skillOverrides: { feature: 'off', shared: 'name-only' } });
  const bytes = bytesOf(settings);
  const again = run();
  assert.deepEqual([again.status, again.kept], ['unchanged', ['feature']]);
  assert.equal(bytesOf(settings), bytes);
  assert.deepEqual(owned(again), ['shared']);
  saveSettings(settings, { skillOverrides: { feature: 'name-only', shared: 'name-only' } });
  run({ remove: true });
  assert.deepEqual(readJson(settings), { skillOverrides: { feature: 'name-only' } });
}));

test('keys no longer wanted are removed only while still name-only', () => installed(({ projectSkills, settings, run, install }) => {
  install(projectSkills, 'alpha');
  run();
  saveSettings(settings, { skillOverrides: { alpha: 'off', feature: 'name-only', shared: 'name-only' } });
  for (const name of ['alpha', 'feature']) fs.rmSync(path.join(projectSkills, name), { recursive: true });
  const preview = run({ dryRun: true });
  assert.deepEqual([preview.status, preview.add, preview.remove, preview.kept], ['proposed', [], ['feature'], ['alpha']]);
  const applied = run();
  assert.deepEqual([applied.status, applied.remove, applied.kept], ['applied', ['feature'], ['alpha']]);
  assert.deepEqual(readJson(settings), { skillOverrides: { alpha: 'off', shared: 'name-only' } });
  assert.deepEqual(owned(applied), ['shared']);
}));

test('a deleted ECC key is added again', () => installed(({ settings, run }) => {
  run();
  saveSettings(settings, { skillOverrides: { shared: 'name-only' } });
  assert.deepEqual(run().add, ['feature']);
  assert.deepEqual(readJson(settings).skillOverrides, { shared: 'name-only', feature: 'name-only' });
}));

test('unparseable settings and a non-object skillOverrides are refused byte for byte', () => installed(({ settings, run }) => {
  const first = run();
  const receipt = bytesOf(first.receiptPath);
  for (const content of ['{ not json', '{"skillOverrides":["feature"]}', '{"skillOverrides":null}', '[]']) {
    saveSettings(settings, content);
    for (const extra of [{}, { dryRun: true }, { remove: true }]) {
      assert.throws(() => run(extra), /settings|skillOverrides/i, content);
      assert.equal(bytesOf(settings), content);
      assert.equal(bytesOf(first.receiptPath), receipt);
    }
  }
}));

const crash = point => ({ onCheckpoint(name) { if (name === point) throw new Error(`crash at ${point}`); } });

for (const point of ['intent-written', 'settings-written']) {
  test(`an apply interrupted at ${point} completes on rerun and reverses on remove`, () => {
    for (const recovery of ['apply', 'remove']) {
      installed(({ projectSkills, settings, run, install }) => {
        saveSettings(settings, { model: 'opus' });
        run();
        fs.rmSync(path.join(projectSkills, 'feature'), { recursive: true });
        install(projectSkills, 'alpha');
        assert.throws(() => run(crash(point)), /crash/);
        if (recovery === 'apply') {
          const result = run();
          assert.deepEqual(readJson(settings), { model: 'opus', skillOverrides: { shared: 'name-only', alpha: 'name-only' } });
          assert.deepEqual(owned(result), ['alpha', 'shared']);
        } else {
          assert.equal(run({ remove: true }).status, 'removed');
          assert.deepEqual(readJson(settings), { model: 'opus' });
        }
      });
    }
  });

  test(`a first apply interrupted at ${point} leaves no file behind after remove`, () => installed(({ settings, run }) => {
    assert.throws(() => run(crash(point)), /crash/);
    const removed = run({ remove: true });
    assert.equal(removed.status, 'removed');
    assert.equal(fs.existsSync(settings), false);
    assert.equal(fs.existsSync(removed.receiptPath), false);
  }));
}

test('a remove interrupted after the settings write finishes on rerun', () => installed(({ settings, run }) => {
  const applied = run();
  assert.throws(() => run({ remove: true, ...crash('settings-written') }), /crash/);
  assert.equal(run({ remove: true }).status, 'removed');
  assert.equal(fs.existsSync(settings), false);
  assert.equal(fs.existsSync(applied.receiptPath), false);
}));

test('the file ECC created stays ECC\'s across applies, and survives once the user adds to it', () => {
  for (const addition of [null, { model: 'opus' }]) {
    installed(({ projectSkills, settings, run, install }) => {
      run();
      install(projectSkills, 'alpha');
      assert.equal(readJson(run().receiptPath).createdSettingsFile, true);
      if (addition) saveSettings(settings, { ...readJson(settings), ...addition });
      assert.equal(run({ remove: true }).status, 'removed');
      assert.deepEqual(addition ? readJson(settings) : fs.existsSync(settings), addition || false);
    });
  }
});

test('a settings file the user already had is never deleted', () => installed(({ settings, run }) => {
  saveSettings(settings, {});
  run();
  run({ remove: true });
  assert.deepEqual(readJson(settings), {});
}));

test('an empty skillOverrides the user already had is put back', () => {
  for (const before of [{ skillOverrides: {} }, { model: 'opus' }]) {
    installed(({ projectSkills, settings, run, install }) => {
      saveSettings(settings, before);
      run();
      install(projectSkills, 'alpha');
      run();
      run({ remove: true });
      assert.deepEqual(readJson(settings), before);
    });
  }
});

test('an apply that only narrows the receipt remembers what ECC created', () => installed(({ settings, run }) => {
  run();
  saveSettings(settings, { skillOverrides: { feature: 'off', shared: 'name-only' } });
  const narrowed = run();
  assert.deepEqual([narrowed.status, owned(narrowed)], ['unchanged', ['shared']]);
  const { createdSettingsFile, createdOverrides } = readJson(narrowed.receiptPath);
  assert.deepEqual([createdSettingsFile, createdOverrides], [true, true]);
}));

test('an apply that takes every key back also keeps that empty skillOverrides', () => installed(({ project, settings, run }) => {
  saveSettings(settings, { skillOverrides: {} });
  run();
  saveSettings(path.join(project, '.claude', 'settings.json'), { skillOverrides: { feature: 'off', shared: 'off' } });
  assert.deepEqual(run().remove, ['feature', 'shared']);
  assert.deepEqual(readJson(settings), { skillOverrides: {} });
}));

test('remove works when the profile is stale, needs recovery, or no ECC copy remains', () => installed((context) => {
  const { repoRoot, stateRoot, projectSkills, settings, run } = context;
  run();
  write(repoRoot, 'skills/shared/SKILL.md', '---\nname: shared\ndescription: Changed upstream.\n---\n\n# shared\n');
  fs.rmSync(projectSkills, { recursive: true });
  fs.writeFileSync(path.join(stateRoot, '.lock'), '{}');
  const preview = run({ dryRun: true, remove: true });
  assert.deepEqual([preview.status, preview.remove], ['proposed', ['feature', 'shared']]);
  assert.equal(fs.existsSync(settings), true);
  assert.equal(run({ remove: true }).status, 'removed');
  assert.equal(fs.existsSync(settings), false);
}));

test('once every copy is gone, apply refuses and points at --remove', () => installed(({ projectSkills, settings, run }) => {
  run();
  const bytes = bytesOf(settings);
  fs.rmSync(projectSkills, { recursive: true });
  assert.throws(() => run(), /--remove/);
  assert.throws(() => run({ dryRun: true }), /--remove/);
  assert.equal(bytesOf(settings), bytes);
}));

test('remove refuses a state root that is not an ECC store', () => installed(({ root, settings, run }) => {
  const elsewhere = path.join(root, 'elsewhere');
  // Private, so that POSIX gets past the store's permission check to its marker.
  fs.mkdirSync(elsewhere, { mode: 0o700 });
  assert.throws(() => run({ remove: true, stateRoot: elsewhere }), /ECC/);
  assert.throws(() => run({ remove: true, stateRoot: path.join(root, 'absent') }), /ECC/);
  assert.equal(fs.existsSync(settings), false);
}));

test('remove without a receipt says so and names what it left', () => installed(({ repoRoot, root, project, settings, run }) => {
  run();
  const bytes = bytesOf(settings);
  const moved = path.join(root, 'moved');
  const otherStore = path.join(root, 'other-store');
  store.applyStore({ repoRoot, stateRoot: otherStore, target: 'claude' });
  const check = (extra, file) => {
    for (const dryRun of [true, false]) {
      const result = run({ remove: true, dryRun, ...extra });
      assert.deepEqual([result.status, result.remove, result.kept], ['no-receipt', [], ['feature', 'shared']]);
      assert.equal(bytesOf(file), bytes);
    }
  };
  check({ stateRoot: otherStore }, settings);
  fs.renameSync(project, moved);
  check({ projectDir: moved }, path.join(moved, '.claude', 'settings.local.json'));
}));

test('remove leaves no .claude that apply had to create, and keeps one that was there', () => fixture(({ project, userSkills, run, install }) => {
  const claudeDir = path.join(project, '.claude');
  install(userSkills, 'feature');
  run();
  install(userSkills, 'alpha');
  assert.deepEqual(run().add, ['alpha']);
  run({ remove: true });
  assert.equal(fs.existsSync(claudeDir), false);
  // The user deleted the folder; undoing must not bring an empty one back.
  run();
  fs.rmSync(claudeDir, { recursive: true });
  run({ remove: true });
  assert.equal(fs.existsSync(claudeDir), false);
  // Created by ECC, used by someone else since.
  run();
  write(claudeDir, 'notes.md', 'mine');
  run({ remove: true });
  assert.deepEqual(fs.readdirSync(claudeDir), ['notes.md']);
  fs.rmSync(path.join(claudeDir, 'notes.md'));
  run();
  run({ remove: true });
  assert.deepEqual(fs.readdirSync(claudeDir), []);
  // There before ECC, then deleted by the user: again nothing to bring back.
  run();
  fs.rmSync(claudeDir, { recursive: true });
  run({ remove: true });
  assert.equal(fs.existsSync(claudeDir), false);
}));

test('a changed stored selection moves the keys with it, and remove works for any stored target', () => installed(({ repoRoot, stateRoot, projectSkills, settings, run, install }) => {
  install(projectSkills, 'alpha');
  assert.deepEqual(run().add, ['alpha', 'feature', 'shared']);
  store.applyStore({ repoRoot, stateRoot, target: 'claude', include: ['skill:alpha'], exclude: ['skill:feature'] });
  const moved = run();
  assert.deepEqual([moved.add, moved.remove], [[], ['alpha']]);
  store.applyStore({ repoRoot, stateRoot, target: 'codex' });
  assert.throws(() => run(), /--target claude/);
  assert.equal(run({ remove: true }).status, 'removed');
  assert.equal(fs.existsSync(settings), false);
}));

// Runs `action` once, the first time the projection reaches `point`.
const during = (point, action) => {
  let pending = true;
  return { onCheckpoint(name) { if (pending && name === point) { pending = false; action(); } } };
};

test('a run that waited behind another one starts from what that one wrote', () => installed(({ projectSkills, settings, run, install }) => {
  // Every name-only key in the file is on the receipt, so remove finds them all.
  const result = run(during('planned', () => { install(projectSkills, 'alpha'); run(); }));
  assert.deepEqual(owned(result), Object.keys(readJson(settings).skillOverrides).sort());
  for (const name of ['alpha', 'shared']) fs.rmSync(path.join(projectSkills, name), { recursive: true });
  run(during('planned', () => { install(projectSkills, 'beta'); run(); }));
  assert.deepEqual(owned(result), Object.keys(readJson(settings).skillOverrides).sort());
  install(projectSkills, 'shared');
  run(during('planned', () => run({ remove: true })));
  assert.deepEqual(owned(result), Object.keys(readJson(settings).skillOverrides).sort());
  run({ remove: true, ...during('planned', () => saveSettings(settings, { model: 'opus', skillOverrides: { feature: 'off', shared: 'name-only' } })) });
  assert.deepEqual(readJson(settings), { model: 'opus', skillOverrides: { feature: 'off' } });
}));

test('two removes at once end with one removed and one with nothing to do', () => installed(({ settings, run }) => {
  run();
  const second = run({ remove: true, ...during('planned', () => assert.equal(run({ remove: true }).status, 'removed')) });
  assert.equal(second.status, 'unchanged');
  assert.equal(fs.existsSync(settings), false);
}));

test('an edit made while the settings are being written is merged, not lost', () => installed(({ settings, run }) => {
  const applied = run(during('intent-written', () => saveSettings(settings, { model: 'opus', skillOverrides: { feature: 'off' } })));
  assert.deepEqual([applied.add, applied.kept], [['shared'], ['feature']]);
  assert.deepEqual(readJson(settings), { model: 'opus', skillOverrides: { feature: 'off', shared: 'name-only' } });
  const { createdSettingsFile, createdOverrides } = readJson(applied.receiptPath);
  assert.deepEqual([owned(applied), createdSettingsFile, createdOverrides], [['shared'], false, false]);
}));

test('nothing is written while another ECC process holds the settings lock', () => installed(({ stateRoot, settings, run }) => {
  runWithSettingsLock(settings, () => assert.throws(() => run(), /Another ECC process/));
  assert.equal(fs.existsSync(settings), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'listing-projections')), false);
  const { receiptPath } = run();
  const before = [bytesOf(settings), bytesOf(receiptPath)];
  runWithSettingsLock(settings, () => assert.throws(() => run({ remove: true }), /Another ECC process/));
  assert.deepEqual([bytesOf(settings), bytesOf(receiptPath)], before);
  // Runs that would touch only the receipt never reach the settings writer's own lock.
  saveSettings(settings, { skillOverrides: { feature: 'off', shared: 'off' } });
  for (const extra of [{}, { remove: true }]) {
    runWithSettingsLock(settings, () => assert.throws(() => run(extra), /Another ECC process/));
    assert.equal(bytesOf(receiptPath), before[1]);
  }
}));

test('a profile changed while applying stops the apply', () => installed(({ repoRoot, stateRoot, settings, run }) => {
  const change = () => store.applyStore({ repoRoot, stateRoot, target: 'claude', include: ['skill:feature'] });
  assert.throws(() => run(during('planned', change)), /profile changed.*run it again/i);
  assert.equal(fs.existsSync(settings), false);
  assert.deepEqual(run().add, ['shared']);
}));

test('a profile update caught halfway stops the apply', () => {
  for (const point of ['planned', 'intent-written']) {
    installed(({ stateRoot, settings, run }) => {
      const lock = path.join(stateRoot, '.lock');
      assert.throws(() => run(during(point, () => fs.writeFileSync(lock, '{}'))), /profile changed.*run it again/i, point);
      assert.equal(fs.existsSync(settings), false);
      // Seen on taking the lock, not even the receipt is written.
      if (point === 'planned') assert.equal(fs.existsSync(path.join(stateRoot, 'listing-projections')), false);
      fs.rmSync(lock);
      assert.deepEqual(run().add, ['feature', 'shared']);
    });
  }
});

test('a profile changed after the intent receipt stops the apply, and a rerun follows the new one', () => installed(({ repoRoot, stateRoot, settings, run }) => {
  const change = () => store.applyStore({ repoRoot, stateRoot, target: 'claude', include: ['skill:feature'] });
  assert.throws(() => run(during('intent-written', change)), /profile changed.*run it again/i);
  assert.equal(fs.existsSync(settings), false);
  const rerun = run();
  assert.deepEqual([rerun.add, owned(rerun)], [['shared'], ['shared']]);
}));

test('an apply refused at the last check leaves the receipt as it was', () => {
  installed(({ repoRoot, stateRoot, settings, run }) => {
    const change = include => () => store.applyStore({ repoRoot, stateRoot, target: 'claude', include });
    assert.throws(() => run(during('intent-written', change(['skill:feature']))), /profile changed/i);
    // Created by the user after the refusal, so ECC must not claim it.
    saveSettings(settings, { skillOverrides: {} });
    const { receiptPath } = run();
    const receipt = bytesOf(receiptPath);
    store.applyStore({ repoRoot, stateRoot, target: 'claude' });
    assert.throws(() => run(during('intent-written', change(['skill:shared']))), /profile changed/i);
    assert.equal(bytesOf(receiptPath), receipt);
    run({ remove: true });
    assert.deepEqual(readJson(settings), { skillOverrides: {} });
  });
  // Refused on the second attempt, after the first one left its intent receipt.
  installed(({ repoRoot, stateRoot, settings, run }) => {
    let attempts = 0;
    assert.throws(() => run({ onCheckpoint(name) {
      if (name !== 'intent-written') return;
      attempts += 1;
      if (attempts === 1) saveSettings(settings, { skillOverrides: {} });
      else store.applyStore({ repoRoot, stateRoot, target: 'claude', include: ['skill:feature'] });
    } }), /profile changed/i);
    assert.equal(attempts, 2);
    run();
    run({ remove: true });
    assert.deepEqual(readJson(settings), { skillOverrides: {} });
  });
});

test('skills and other settings files are read again under the lock and on a retry', () => {
  for (const point of ['planned', 'intent-written']) {
    installed(({ project, settings, run }) => {
      const result = run(during(point, () => {
        saveSettings(path.join(project, '.claude', 'settings.json'), { skillOverrides: { feature: 'off' } });
        // A changed local file is what makes the settings writer try again.
        saveSettings(settings, { model: 'opus' });
      }));
      assert.deepEqual([result.add, result.kept, owned(result)], [['shared'], ['feature'], ['shared']], point);
      assert.deepEqual(readJson(settings), { model: 'opus', skillOverrides: { shared: 'name-only' } });
    });
    installed(({ projectSkills, settings, run, install }) => {
      const result = run(during(point, () => {
        install(projectSkills, 'feature', { description: 'Rewritten.' });
        saveSettings(settings, { model: 'opus' });
      }));
      assert.deepEqual([result.add, result.descriptionDiffers], [['shared'], 1], point);
      assert.deepEqual(readJson(settings), { model: 'opus', skillOverrides: { shared: 'name-only' } });
    });
  }
});

test('projects sharing one state root stay independent', () => installed(({ repoRoot, root, stateRoot, home, settings, run, install }) => {
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  install(path.join(other, '.claude', 'skills'), 'alpha');
  const otherRun = extra => projectListing({ repoRoot, stateRoot, projectDir: other, env: {}, homeDir: home, ...extra });
  const first = run();
  const second = otherRun();
  assert.notEqual(first.receiptPath, second.receiptPath);
  run({ remove: true });
  assert.equal(fs.existsSync(settings), false);
  assert.deepEqual(readJson(second.settingsPath), { skillOverrides: { alpha: 'name-only' } });
  assert.equal(otherRun().status, 'unchanged');
  assert.equal(otherRun({ remove: true }).status, 'removed');
  assert.equal(fs.existsSync(second.settingsPath), false);
}));

test('a tampered receipt is refused and nothing is changed', () => installed(({ settings, run }) => {
  const applied = run();
  const receipt = readJson(applied.receiptPath);
  const bytes = bytesOf(settings);
  for (const tampered of ['{', { ...receipt, settingsPath: `${settings}.other` }, { ...receipt, keys: ['../x'] },
    { ...receipt, keys: 'feature' }, { ...receipt, schemaVersion: 'x' }, { ...receipt, extra: true },
    { ...receipt, createdSettingsFile: 'yes' }, { ...receipt, createdOverrides: 'yes' }, { ...receipt, carrierDigest: 'x' }, { ...receipt, profileId: 1 }, null]) {
    fs.writeFileSync(applied.receiptPath, typeof tampered === 'string' ? tampered : JSON.stringify(tampered));
    for (const extra of [{}, { remove: true }]) {
      assert.throws(() => run(extra), /receipt/i, JSON.stringify(tampered));
      assert.equal(bytesOf(settings), bytes);
    }
  }
}));

test('symlinked settings are refused and their target is untouched', t => installed(({ root, project, settings, run }) => {
  const target = path.join(root, 'real.json');
  fs.writeFileSync(target, '{}\n');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  if (!trySymlink(target, settings, 'file')) return t.skip('symlinks unavailable');
  for (const extra of [{}, { dryRun: true }, { remove: true }]) assert.throws(() => run(extra), /symlink/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{}\n');
}));
