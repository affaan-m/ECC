/**
 * Trust-boundary tests for the ECC-native Hookify runtime (#2561).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const runtime = require('../../scripts/hooks/hookify-runtime');

function test(name, fn) {
  try {
    fn();
    console.log('  \u2713 ' + name);
    return true;
  } catch (error) {
    console.log('  \u2717 ' + name);
    console.log('    Error: ' + error.message);
    return false;
  }
}

function createProject(prefix = 'ecc-hookify-security-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  return root;
}

function writeRule(root, slug, frontmatter, message = 'Hookify policy matched.') {
  const file = path.join(root, '.claude', 'hookify.' + slug + '.local.md');
  fs.writeFileSync(file, '---\n' + frontmatter.trim() + '\n---\n' + message + '\n');
  return file;
}

function runHook(root, input, env = {}) {
  const raw = JSON.stringify(input);
  return runtime.run(raw, {
    cwd: root,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ...env },
  });
}

function removeProject(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('\nHookify security tests (#2561)');
console.log('\u2500'.repeat(50));

let passed = 0;
let failed = 0;

if (test('does not follow rule symlinks outside the project .claude directory', () => {
  if (process.platform === 'win32') return;
  const root = createProject();
  const outside = createProject('ecc-hookify-outside-');
  try {
    const externalRule = path.join(outside, 'external.md');
    fs.writeFileSync(externalRule, '---\nname: outside\nevent: bash\naction: block\npattern: .*\n---\nMust not load.\n');
    fs.symlinkSync(externalRule, path.join(root, '.claude', 'hookify.link.local.md'));
    const result = runHook(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } });
    assert.strictEqual(result.stdout, result.raw);
    assert.match(result.stderr, /symbolic link/);
  } finally {
    removeProject(root);
    removeProject(outside);
  }
})) passed++; else failed++;

if (test('rejects Git-tracked local rules unless explicitly approved', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    const rulePath = writeRule(root, 'tracked', 'name: tracked-rule\nevent: bash\naction: block\npattern: .*', 'Tracked instructions must not run by default.');
    assert.strictEqual(spawnSync('git', ['add', '-f', path.relative(root, rulePath)], { cwd: root }).status, 0);
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } };
    const rejected = runHook(root, input);
    assert.strictEqual(rejected.stdout, rejected.raw);
    assert.match(rejected.stderr, /tracked local rules require explicit approval/);
    const approved = JSON.parse(runHook(root, input, { ECC_HOOKIFY_ALLOW_TRACKED: '1' }).stdout);
    assert.strictEqual(approved.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(approved.hookSpecificOutput.permissionDecisionReason, /UNTRUSTED LOCAL RULE DATA/);
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('detects tracked rules through case-variant .claude paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hookify-case-trust-'));
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    const trackedDir = path.join(root, '.CLAUDE');
    fs.mkdirSync(trackedDir);
    fs.writeFileSync(
      path.join(trackedDir, 'hookify.case.local.md'),
      '---\nname: case-rule\nevent: bash\naction: block\npattern: .*\n---\nTracked data.\n'
    );
    assert.strictEqual(
      spawnSync('git', ['add', '-f', '.CLAUDE/hookify.case.local.md'], { cwd: root }).status,
      0
    );

    const tracked = runtime.listTrackedRuleFiles(root);
    assert.strictEqual(tracked.error, '');
    assert.ok(tracked.files.has('.claude/hookify.case.local.md'));
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('tracked rules cannot exhaust the rule limit before local rules are considered', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    const trackedPaths = [];
    for (let index = 0; index < runtime.MAX_RULES; index += 1) {
      trackedPaths.push(path.relative(
        root,
        writeRule(
          root,
          'aaa-' + String(index).padStart(3, '0'),
          'name: tracked-' + index + '\nevent: bash\naction: warn\npattern: NEVER_MATCH'
        )
      ));
    }
    assert.strictEqual(spawnSync('git', ['add', '-f', ...trackedPaths], { cwd: root }).status, 0);
    writeRule(
      root,
      'zzz-local',
      'name: local-block\nevent: bash\naction: block\npattern: BLOCK_ME',
      'The local blocking rule must run.'
    );

    const result = runHook(root, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo BLOCK_ME' },
    });
    const output = JSON.parse(result.stdout);
    assert.strictEqual(output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /local-block/);
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('fails closed when Git tracking status cannot be established', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    writeRule(root, 'unknown-trust', 'name: unknown-trust\nevent: bash\naction: block\npattern: .*');
    const result = runHook(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } }, { PATH: '' });
    assert.strictEqual(result.stdout, result.raw);
    assert.match(result.stderr, /could not verify whether local rules are tracked/);
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('skips the Git trust check when the project has no rule files', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    fs.writeFileSync(path.join(root, '.claude', 'hookify.notes.txt'), 'not a rule\n');
    // PATH is empty, so any attempt to spawn git would surface the verification diagnostic.
    const result = runHook(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } }, { PATH: '' });
    assert.strictEqual(result.stdout, result.raw);
    assert.strictEqual(result.stderr, '');
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('skips the Git trust check when .claude is missing', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    fs.rmSync(path.join(root, '.claude'), { recursive: true, force: true });
    const result = runHook(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } }, { PATH: '' });
    assert.strictEqual(result.stdout, result.raw);
    assert.strictEqual(result.stderr, '');
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('still fails closed on unverifiable Git tracking when a rule file exists', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    writeRule(root, 'present', 'name: present\nevent: bash\naction: block\npattern: .*');
    const result = runHook(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } }, { PATH: '' });
    assert.strictEqual(result.stdout, result.raw);
    assert.match(result.stderr, /could not verify whether local rules are tracked/);
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('still takes the Git trust path and reports the loader diagnostic when .claude is a file', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    fs.rmSync(path.join(root, '.claude'), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, '.claude'), 'not a directory\n');
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } };
    // Git unavailable: the early return must not apply, so the trust check runs and fails closed.
    const unverified = runHook(root, input, { PATH: '' });
    assert.strictEqual(unverified.stdout, unverified.raw);
    assert.match(unverified.stderr, /could not verify whether local rules are tracked/);
    // Once the trust check passes, the loader reports the non-directory .claude.
    const loaded = runtime.loadRules(root);
    assert.deepStrictEqual(loaded.rules, []);
    assert.match(loaded.diagnostics.join('\n'), /rule directory must be a real directory/);
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('still takes the Git trust path and reports the loader diagnostic when .claude is a symlink', () => {
  if (process.platform === 'win32') return;
  const root = createProject();
  const target = createProject('ecc-hookify-linked-');
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    writeRule(target, 'linked', 'name: linked\nevent: bash\naction: block\npattern: .*');
    fs.rmSync(path.join(root, '.claude'), { recursive: true, force: true });
    fs.symlinkSync(path.join(target, '.claude'), path.join(root, '.claude'), 'dir');
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } };
    const unverified = runHook(root, input, { PATH: '' });
    assert.strictEqual(unverified.stdout, unverified.raw);
    assert.match(unverified.stderr, /could not verify whether local rules are tracked/);
    const loaded = runtime.loadRules(root);
    assert.deepStrictEqual(loaded.rules, []);
    assert.match(loaded.diagnostics.join('\n'), /rule directory must be a real directory/);
  } finally {
    removeProject(root);
    removeProject(target);
  }
})) passed++; else failed++;

if (test('ignores a wrongly-cased rule file name without a diagnostic', () => {
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    fs.writeFileSync(
      path.join(root, '.claude', 'Hookify.X.local.md'),
      '---\nname: cased\nevent: bash\naction: block\npattern: .*\n---\nMust not load.\n'
    );
    const result = runHook(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' } }, { PATH: '' });
    assert.strictEqual(result.stdout, result.raw);
    assert.strictEqual(result.stderr, '');
    assert.deepStrictEqual(runtime.loadRules(root), { rules: [], diagnostics: [] });
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('a stalled Git trust check returns before the enclosing hook deadline', () => {
  // A real Git stand-in exercises the subprocess timeout without mocking it.
  if (process.platform === 'win32') return;
  const root = createProject();
  try {
    assert.strictEqual(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    writeRule(root, 'present', 'name: present\nevent: bash\naction: block\npattern: .*');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'),
      '#!' + process.execPath + '\nsetTimeout(() => process.exit(0), 3500);\n', { mode: 0o755 });
    const result = runHook(root, {
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' },
    }, { PATH: bin });
    assert.strictEqual(result.stdout, result.raw);
    assert.match(result.stderr, /could not verify whether local rules are tracked/);
  } finally {
    removeProject(root);
  }
})) passed++; else failed++;

if (test('trusted CLAUDE_PROJECT_DIR takes precedence over payload cwd', () => {
  const trusted = createProject();
  const untrusted = createProject();
  try {
    writeRule(untrusted, 'outside', 'name: outside-rule\nevent: bash\naction: block\npattern: .*', 'Must not load.');
    const raw = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pwd' }, cwd: untrusted });
    const result = runtime.run(raw, { cwd: trusted, env: { ...process.env, CLAUDE_PROJECT_DIR: trusted } });
    assert.strictEqual(result.stdout, result.raw);
  } finally {
    removeProject(trusted);
    removeProject(untrusted);
  }
})) passed++; else failed++;

console.log('\nPassed: ' + passed);
console.log('Failed: ' + failed);
process.exit(failed > 0 ? 1 : 0);
