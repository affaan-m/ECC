'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const checker = path.join(root, 'scripts/ci/check-phase0-freeze.js');
const adapterPath = 'manifests/adapter-freeze.json';
const skillPath = 'manifests/core-25-skills.json';
const load = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function fixtureFile(cwd, file) {
  assert.ok(!path.isAbsolute(file) && !file.includes('\\'));
  const full = path.resolve(cwd, file);
  assert.ok(full.startsWith(cwd + path.sep), 'fixture file must stay inside its temporary repository');
  return full;
}

test('fixture paths cannot escape the temporary repository', () => {
  const cwd = path.resolve('isolated');
  for (const file of ['../outside', '.pi/../../outside', '..\\outside', path.resolve('elsewhere')]) {
    assert.throws(() => fixtureFile(cwd, file), assert.AssertionError);
  }
});

function fixture(t) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-phase0-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const cwd = path.join(temp, 'repo');
  fs.mkdirSync(cwd);
  // Git for Windows cannot open Node's null-device path as a config file.
  const config = path.join(temp, 'gitconfig');
  fs.writeFileSync(config, '');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const write = (file, data = 'legacy\n') => {
    const full = fixtureFile(cwd, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const policy = load(adapterPath);
  const inventory = load(skillPath);
  const skills = { ...inventory,
    registry: { ...inventory.registry, skills: ['skill:extra'] },
    deprecation: { ...inventory.deprecation, skills: [] } };
  git('init', '-q', '--template=');
  for (const dir of [...policy.harnessDirectories, ...policy.compatibilityDirectories]) {
    assert.match(dir, /^\.?[a-z][a-z0-9-]*$/);
    assert.notEqual(dir, '.git');
    write(dir + '/old');
  }
  for (const { id } of skills.core.skills) {
    assert.match(id, /^skill:[a-z0-9][a-z0-9-]*$/);
    write('skills/' + id.slice(6) + '/SKILL.md');
  }
  write('skills/extra/SKILL.md');
  for (const file of ['scripts/old.js', 'rules/old.md', 'commands/old.md', 'elsewhere.md']) write(file);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline');
  const freeze = { ...policy, baseline: git('rev-parse', 'HEAD'), generatedFiles: [], typedEntries: [] };
  write(adapterPath, freeze);
  write(skillPath, skills);
  const run = (pin = freeze.baseline) => {
    const args = pin === null ? [checker] : [
      '-e', 'process.exitCode = require(process.argv[1]).main(process.argv[2])', checker, pin,
    ];
    const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, out: result.stdout, err: result.stderr };
  };
  return { cwd, git, write, run, freeze, skills };
}

function passes(result) {
  assert.equal(result.status, 0, result.err);
  assert.equal(result.err, '');
  assert.match(result.out, /Phase 0/);
}

function fails(result, pattern) {
  assert.equal(result.status, 1, result.err || result.out);
  assert.match(result.err, pattern);
}

test('canonical inventory covers every skill exactly once and retains the lean discovery kernel', () => {
  const { core, registry, deprecation } = load(skillPath);
  const ids = core.skills.map(skill => skill.id);
  const actual = [...ids, ...registry.skills, ...deprecation.skills.map(skill => skill.id)];
  const expected = fs.readdirSync(path.join(root, 'skills'))
    .filter(dir => fs.existsSync(path.join(root, 'skills', dir, 'SKILL.md')))
    .map(dir => 'skill:' + dir).sort();
  assert.equal(ids.length, 25);
  assert.deepEqual(actual.sort(), expected);
  for (const id of load('manifests/context-profiles/lean@1.json').selection.required) assert.ok(ids.includes(id));
  for (const skill of deprecation.skills) assert.ok([...ids, ...registry.skills].includes(skill.replacement));
});

test('the phase boundary is pinned and includes all 22 harnesses and three compatibility roots', () => {
  const freeze = load(adapterPath);
  assert.equal(freeze.baseline, '2cf567c031dc11b42375b90924b6bbeed6bed43e');
  assert.equal(freeze.harnessDirectories.length, 22);
  assert.deepEqual(freeze.compatibilityDirectories, ['legacy-command-shims', 'pi', 'plugins']);
  assert.equal(freeze.policy, 'generated-only');
});

test('old edits, deletions, TypeScript, adjacent names and non-prose remain compatible', t => {
  const { write, cwd, run } = fixture(t);
  for (const file of ['scripts/old.js', 'commands/old.md', '.agents/old', 'scripts/new.ts',
    'rules/new.json', 'commands-extra/notes.md', '.cursor-tools/free', '.github/workflows/new.yml',
    'docs/rules/free.md', 'plugins-other/notes.md']) write(file, 'changed\n');
  fs.unlinkSync(path.join(cwd, 'rules/old.md'));
  passes(run());
});

test('staged renames, nested untracked files and committed additions fail together in stable order', t => {
  const { git, write, run } = fixture(t);
  write('scripts/sub/new.js', '// @generated\n');
  git('add', 'scripts/sub/new.js');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'new');
  git('mv', 'elsewhere.md', 'rules/renamed.md');
  write('commands/nested/prose.MD', '---\nschema: yes\n---\n');
  write('rules/deep/file.markdown');
  write('commands/nested/alias.mdwn');
  write('scripts/space here.JS');
  write('.claude/nested/file', '// @generated\n');
  const result = run();
  fails(result, /scripts\/sub\/new\.js/);
  for (const name of ['rules/renamed.md', 'rules/deep/file.markdown', 'commands/nested/prose.MD',
    'commands/nested/alias.mdwn',
    'scripts/space here.JS', '.claude/nested/file']) assert.ok(result.err.includes(name), result.err);
  assert.deepEqual(run(), result);
});

test('every frozen surface rejects unapproved files, even when marked generated', t => {
  const { write, freeze, run } = fixture(t);
  const dirs = [...freeze.harnessDirectories, ...freeze.compatibilityDirectories];
  for (const dir of dirs) write(dir + '/new.txt', '// @generated\n');
  const result = run();
  fails(result, /generated/i);
  for (const dir of dirs) assert.ok(result.err.includes(dir + '/new.txt'), result.err);
});

test('generated approvals bind one new path to an existing generator and exact content', t => {
  const { write, freeze, run } = fixture(t);
  const content = 'generated output\n';
  const generatedFiles = ['scripts/generated.js', '.cursor/shim', 'pi/plugin.ts']
    .map(file => ({ path: file, generator: 'scripts/old.js', sha256: digest(content) }));
  for (const entry of generatedFiles) write(entry.path, content);
  write(adapterPath, { ...freeze, generatedFiles });
  passes(run());
  write('.cursor/shim', 'manual edit\n');
  fails(run(), /\.cursor\/shim.*sha256/i);
  write('.cursor/shim', content);
  write('.cursor/other', content);
  fails(run(), /\.cursor\/other/);
});

test('missing, duplicate, stale and unsafe generation approvals fail closed', t => {
  const { write, freeze, run } = fixture(t);
  const entry = { path: '.pi/new', generator: 'scripts/old.js', sha256: digest('legacy\n') };
  write(entry.path);
  for (const [generatedFiles, error] of [
    [[{ ...entry, generator: 'scripts/missing.js' }], /generator/i],
    [[entry, entry], /duplicate/i],
    [[{ ...entry, path: '.pi/typo' }], /\.pi\/typo/],
    [[{ ...entry, generator: '../outside' }], /generator/i],
    [[{ ...entry, path: 'rules/bypass.md' }], /rules\/bypass.md/],
  ]) {
    write(adapterPath, { ...freeze, generatedFiles });
    fails(run(), error);
  }
});

test('both rule and command entries require matching local schemas and a typed instance', t => {
  const { write, freeze, run } = fixture(t);
  const schema = { type: 'object', required: ['limit'], properties: { limit: { type: 'integer' } } };
  const typedEntries = ['rules', 'commands'].map(dir => ({
    path: dir + '/new.md', schema: 'schemas/' + dir + '/new.schema.json', spec: { limit: 4 },
  }));
  for (const entry of typedEntries) {
    write(entry.path);
    write(entry.schema, schema);
  }
  write(adapterPath, { ...freeze, typedEntries: [...typedEntries, typedEntries[0]] });
  fails(run(), /duplicate/i);
  write(adapterPath, { ...freeze, typedEntries: [{ ...typedEntries[0], path: 'rules/missing.md' }] });
  fails(run(), /missing.md/);
  write(adapterPath, { ...freeze, typedEntries });
  passes(run());
  const [rule, command] = typedEntries;
  for (const bad of [{ spec: { limit: '4' } }, { schema: command.schema },
    { schema: 'schemas/rules/missing.schema.json' }, { schema: 'schemas/rules/../unrelated.schema.json' }]) {
    write(adapterPath, { ...freeze, typedEntries: [{ ...rule, ...bad }, command] });
    fails(run(), /schema|typedEntries/i);
  }
  write(adapterPath, { ...freeze, typedEntries });
  write(rule.schema, { ...schema, $async: true });
  fails(run(), /synchronous/i);
  for (const invalid of [{}, { type: 'object', properties: {}, required: [] }, { type: 'nonsense' }]) {
    write(rule.schema, invalid);
    fails(run(), /schema/i);
  }
});

test('a checked script must pass strict type checking without executing the script', t => {
  const { write, run } = fixture(t);
  const header = '#!/usr/bin/env node\n// @ts-check\n';
  write('scripts/example.js', header + '/** @type {string} */\nconst example = "// @ts-nocheck";\n');
  write('scripts/typed.js', header + '/** @param {number} x */\nfunction twice(x) { return x * 2; }\nthrow Error("do not run");\n');
  passes(run());
  write('scripts/wrong.js', header + '/** @type {number} */\nconst bad = "wrong";\n');
  write('scripts/implicit.js', header + 'function untyped(value) { return value; }\n');
  write('scripts/disabled.js', header + '// @ts-nocheck\n');
  write('scripts/uppercase.js', header + '// @TS-NOCHECK\nfunction upper(x) { return x; }\n');
  write('scripts/space.js', header + '//\u00a0@ts-nocheck\nfunction space(x) { return x; }\n');
  write('scripts/multiline.js', header + '/* @ts-ignore */\nfunction multi(x) { return x; }\n');
  write('scripts/expected.js', header + '/* @ts-expect-error */\nfunction expected(x) { return x; }\n');
  write('scripts/nested.js', header + 'function run() {\n// @ts-ignore\nreturn missing;\n}\n');
  write('scripts/spoof.js', 'const text = "// @ts-check";\n');
  const result = run();
  fails(result, /wrong\.js.*TS2322/);
  assert.match(result.err, /implicit\.js.*TS7006/);
  assert.match(result.err, /disabled\.js/);
  assert.match(result.err, /spoof\.js/);
  for (const file of ['uppercase', 'space', 'multiline', 'expected', 'nested']) {
    assert.ok(result.err.includes('scripts/' + file + '.js'), result.err);
  }
});

test('a symlink cannot supply approved output bytes', { skip: process.platform === 'win32' }, t => {
  const { cwd, write, freeze, run } = fixture(t);
  fs.symlinkSync('../elsewhere.md', path.join(cwd, '.pi/new'));
  write(adapterPath, { ...freeze, generatedFiles: [
    { path: '.pi/new', generator: 'scripts/old.js', sha256: digest('legacy\n') },
  ] });
  fails(run(), /regular file|symlink/i);
});

test('missing history, malformed manifest and tampered harness coverage cannot turn into success', t => {
  const { write, freeze, run } = fixture(t);
  fails(run(null), /baseline/i);
  write(adapterPath, { ...freeze, baseline: '0'.repeat(40) });
  fails(run('0'.repeat(40)), /Fetch full Git history/);
  write(adapterPath, '{');
  fails(run(), /adapter-freeze\.json/);
  write(adapterPath, { ...freeze, harnessDirectories: [...freeze.harnessDirectories.slice(1), '.other'] });
  fails(run(), /\.adal|harnessDirectories/);
  write(adapterPath, { ...freeze, policy: 'disabled' });
  fails(run(), /policy/);
});

test('skill drift, overlap, missing replacements and a non-25 core fail validation', t => {
  const { write, run, skills } = fixture(t);
  const { core, registry, deprecation } = skills;
  write(skillPath, { ...skills, core: { ...core, skills: core.skills.slice(1) } });
  fails(run(), /core/);
  write(skillPath, { ...skills, registry: { ...registry, skills: [core.skills[0].id] } });
  fails(run(), /duplicate/i);
  write(skillPath, { ...skills, deprecation: { ...deprecation,
    skills: [{ id: 'skill:missing', replacement: 'skill:absent' }] } });
  fails(run(), /replacement|missing/);
  write(skillPath, skills);
  write('skills/unlisted/SKILL.md');
  fails(run(), /skill:unlisted/);
});

test('all 32 combinations of path class, legacy status and validated evidence select the right gate', () => {
  const { gate } = require(checker);
  const frozen = new Set(['.pi']);
  const cases = ['.pi/new', 'scripts/new.js', 'rules/new.md', 'docs/new.md'];
  for (const file of cases) {
    for (let mask = 0; mask < 8; mask++) {
      const evidence = bit => new Set(mask & bit ? [file] : []);
      const checked = gate(file, { baseline: evidence(1), generated: evidence(2), typed: evidence(4), frozen });
      const requirements = [
        mask & 2 ? 'allow' : 'generated',
        mask & 2 ? 'allow' : 'typecheck',
        mask & 4 ? 'allow' : 'schema',
        'allow',
      ];
      assert.equal(checked, mask & 1 ? 'allow' : requirements[cases.indexOf(file)], file + ' ' + mask);
    }
  }
});

test('force-tracked ignored additions fail and diagnostics escape unusual path bytes', t => {
  const { write, git, run } = fixture(t);
  write('.gitignore', fs.readFileSync(path.join(root, '.gitignore'), 'utf8'));
  write('.vscode/extra');
  write('.opencode/agents/output.md');
  passes(run());
  git('add', '-f', '.vscode/extra', '.opencode/agents/output.md');
  if (process.platform !== 'win32') write('.pi/line\nbreak');
  const result = run();
  fails(result, /\.vscode\/extra/);
  assert.match(result.err, /\.opencode\/agents\/output\.md/);
  if (process.platform !== 'win32') assert.ok(result.err.includes('line\\nbreak'));
});

test('adapter root aliases stay frozen on case-insensitive filesystems', () => {
  const { gate } = require(checker);
  const policy = { baseline: new Set(), frozen: new Set(['.cursor', 'pi']), generated: new Set(), typed: new Set() };
  assert.equal(gate('.CURSOR/nested', policy), 'generated');
  assert.equal(gate('PI/new.ts', policy), 'generated');
});

test('both validation workflows and local validator commands run the guard', () => {
  const { scripts } = load('package.json');
  assert.equal(scripts['phase0:check'], 'node scripts/ci/check-phase0-freeze.js');
  for (const name of ['test', 'test:validators']) assert.match(scripts[name], /npm run phase0:check/);
  for (const name of ['ci', 'reusable-validate']) {
    const yaml = require('js-yaml');
    const file = path.join(root, '.github/workflows', name + '.yml');
    const { steps } = yaml.load(fs.readFileSync(file, 'utf8')).jobs.validate;
    assert.equal(steps.find(step => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'], 0);
    const guard = steps.find(step => step.run === 'npm run phase0:check');
    assert.ok(guard);
    assert.ok(!guard['continue-on-error'] && !guard.if);
  }
});
