'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const CLI = path.resolve(__dirname, '../../scripts/ecc.js');
const SKILLS = path.resolve(__dirname, '../../skills');

// One project with: a selected ECC skill (ecc-guide), a routed ECC skill
// (python-patterns), a routed ECC skill the user edited (python-testing) and a
// skill ECC does not own (my-notes). The Claude user folder is an empty temp
// directory, so nothing on the machine running the test is read or written.
function listingFixture(run) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ecc-listing-cli-'));
  const stateRoot = path.join(root, 'managed');
  const project = path.join(root, 'project');
  const claudeHome = path.join(root, 'claude-home');
  const settingsPath = path.join(project, '.claude', 'settings.local.json');
  const skillDir = name => path.join(project, '.claude', 'skills', name);
  fs.mkdirSync(claudeHome, { recursive: true });
  for (const name of ['ecc-guide', 'python-patterns', 'python-testing']) {
    fs.mkdirSync(skillDir(name), { recursive: true });
    fs.copyFileSync(path.join(SKILLS, name, 'SKILL.md'), path.join(skillDir(name), 'SKILL.md'));
  }
  const edited = path.join(skillDir('python-testing'), 'SKILL.md');
  fs.writeFileSync(edited, fs.readFileSync(edited, 'utf8')
    .replace(/^description:.*$/m, 'description: Locally rewritten by the user.'));
  fs.mkdirSync(skillDir('my-notes'), { recursive: true });
  fs.writeFileSync(path.join(skillDir('my-notes'), 'SKILL.md'),
    '---\nname: my-notes\ndescription: Personal notes skill that ECC does not own.\n---\n\n# Notes\n');

  const invoke = args => {
    const child = spawnSync(process.execPath, [CLI, 'profile', ...args, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        HOME: claudeHome, USERPROFILE: claudeHome, CLAUDE_CONFIG_DIR: claudeHome },
    });
    assert.ok(child.stdout, child.stderr || child.error?.message);
    return { code: child.status, response: JSON.parse(child.stdout) };
  };
  const listing = (...extra) => invoke(['listing', '--state-root', stateRoot, '--project', project, ...extra]);
  const readSettings = () => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  try {
    const setup = invoke(['set', 'lean', '--state-root', stateRoot, '--target', 'claude']);
    assert.equal(setup.code, 0, setup.response.summary);
    return run({ root, stateRoot, project, settingsPath, listing, readSettings });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('dry run proposes name-only for the routed ECC copy and writes nothing', () => listingFixture(({ project, settingsPath, stateRoot, listing }) => {
  const preview = listing('--dry-run');
  assert.equal(preview.code, 0, preview.response.summary);
  assert.equal(preview.response.listing.status, 'proposed');
  assert.deepEqual(preview.response.listing.add, ['python-patterns']);
  assert.deepEqual(preview.response.listing.remove, []);
  assert.equal(preview.response.listing.descriptionDiffers, 1);
  assert.equal(fs.existsSync(settingsPath), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'listing-projections')), false);
  assert.deepEqual(fs.readdirSync(path.join(project, '.claude')), ['skills']);
}));

test('apply writes only owned keys, is idempotent, and remove restores a project ECC created the file for', () => listingFixture(({ settingsPath, listing, readSettings }) => {
  const applied = listing();
  assert.equal(applied.code, 0, applied.response.summary);
  assert.equal(applied.response.listing.status, 'applied');
  assert.deepEqual(readSettings(), { skillOverrides: { 'python-patterns': 'name-only' } });

  const before = fs.readFileSync(settingsPath);
  const again = listing();
  assert.equal(again.code, 0, again.response.summary);
  assert.equal(again.response.listing.status, 'unchanged');
  assert.deepEqual(fs.readFileSync(settingsPath), before);

  const removed = listing('--remove');
  assert.equal(removed.code, 0, removed.response.summary);
  assert.equal(removed.response.listing.status, 'removed');
  assert.equal(fs.existsSync(settingsPath), false);
}));

test('existing settings and user-owned override keys survive apply and remove', () => listingFixture(({ settingsPath, listing, readSettings }) => {
  const original = { permissions: { allow: ['Bash(ls)'] }, skillOverrides: { 'my-notes': 'off' } };
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(original, null, 2)}\n`);

  const applied = listing();
  assert.equal(applied.code, 0, applied.response.summary);
  assert.deepEqual(readSettings(), { permissions: { allow: ['Bash(ls)'] },
    skillOverrides: { 'my-notes': 'off', 'python-patterns': 'name-only' } });

  const removed = listing('--remove');
  assert.equal(removed.code, 0, removed.response.summary);
  assert.deepEqual(readSettings(), original);
}));
