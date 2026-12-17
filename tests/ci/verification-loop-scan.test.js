'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '../..');
const canonical = path.join(root, 'skills/verification-loop/SKILL.md');
const copies = [
  '.agents/skills/verification-loop/SKILL.md',
  '.kiro/skills/verification-loop/SKILL.md',
  'pi/core/skills/verification-loop/SKILL.md'
];
const skill = fs.readFileSync(canonical, 'utf8');
function extractScan(text) {
  const start = text.indexOf('(\n# git grep needs');
  assert.ok(start >= 0);
  return text.slice(start, text.indexOf('\n```', start));
}
const script = extractScan(skill);
assert.ok(script.includes('scan_tracked'));
for (const copy of copies) assert.strictEqual(extractScan(fs.readFileSync(path.join(root, copy), 'utf8')), script);

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error.stack}`);
  }
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  return result;
}
function git(repo, args) {
  const result = run('git', args, { cwd: repo });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('tracked scan excludes gitlinks and deleted files and preserves binary locations', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-verification-scan-'));
  try {
    const repo = path.join(directory, 'repo');
    fs.mkdirSync(repo);
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'fixture@example.invalid']);
    git(repo, ['config', 'user.name', 'Verification Fixture']);
    for (let index = 0; index < 60; index += 1) {
      fs.writeFileSync(path.join(repo, `safe-${index}.js`), `module.exports = ${index};\n`);
    }
    fs.writeFileSync(path.join(repo, 'deleted.js'), 'module.exports = true;\n');
    fs.writeFileSync(path.join(repo, 'normal.js'), 'api_key = "synthetic"\n');
    const literalFile = process.platform === 'win32' ? 'star[literal].js' : 'star*literal.js';
    fs.writeFileSync(path.join(repo, literalFile), 'api_key = "synthetic"\n');
    fs.writeFileSync(path.join(repo, 'bracket[1].js'), 'api_key = "synthetic"\n');
    if (process.platform !== 'win32') fs.writeFileSync(path.join(repo, 'line\nbreak.js'), 'api_key = "synthetic"\n');
    fs.writeFileSync(path.join(repo, 'fixture.js'), Buffer.concat([
      Buffer.from('api_key = "synthetic"\n', 'utf8'), Buffer.from([0, 1, 2])
    ]));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'fixture']);
    const commit = git(repo, ['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(repo, 'vendor'));
    fs.writeFileSync(path.join(repo, 'vendor', 'ignored.js'), 'api_key = "gitlink-must-not-be-read"\n');
    git(repo, ['update-index', '--add', '--cacheinfo', `160000,${commit},vendor`]);
    fs.unlinkSync(path.join(repo, 'deleted.js'));
    const result = run('bash', ['-o', 'pipefail', '-c', script], { cwd: repo, timeout: 20000 });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /NOT run|formatter failed/);
    assert.match(result.stdout, /(?:^|\n)Binary file fixture\.js matches\n/);
    assert.match(result.stdout, /(?:^|\n)normal\.js:1\n/);
    if (process.platform !== 'win32') assert.match(result.stdout, /line\\nbreak\.js:1\n/);
    assert.doesNotMatch(result.stdout, /matches\\nnormal\.js/);
    assert.ok(result.stdout.includes(`${literalFile}:1`));
    assert.match(result.stdout, /bracket\[1\]\.js:1/);
    assert.match(result.stdout, /\d+ match\(es\) in tracked working-tree files/);
    const trackedList = result.stdout.split(' match(es) in tracked working-tree files')[0];
    assert.doesNotMatch(trackedList, /deleted\.js|vendor\/ignored\.js/);
    assert.doesNotMatch(result.stdout, /deleted\.js|synthetic|gitlink-must-not-be-read/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('binary records with embedded NUL are rejected without forwarding matched text', () => {
  const prefix = "  LC_ALL=C python3 -c 'import re, sys";
  const start = skill.indexOf(prefix) + prefix.length;
  const formatter = skill.slice(start, skill.indexOf('\n}\n# -c prints', start)).replace(/'$/, '');
  const result = run('python3', ['-c', formatter], {
    input: 'Binary file fixture.js matches\0',
    encoding: 'utf8'
  });
  assert.notStrictEqual(result.status, 0);
  assert.ok(!result.stdout.toString('utf8').includes('synthetic'));
});

test('formatter failure is reported as a blocked listing', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-verification-formatter-'));
  try {
    const repo = path.join(directory, 'repo');
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(repo);
    fs.mkdirSync(bin);
    git(repo, ['init', '-q']);
    fs.writeFileSync(path.join(repo, 'safe.js'), 'console.log("fixture");\n');
    git(repo, ['add', 'safe.js']);
    fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nexit 9\n', { mode: 0o755 });
    const result = run('bash', ['-o', 'pipefail', '-c', script], {
      cwd: repo,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
      timeout: 20000
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stderr, /formatter failed/);
    assert.doesNotMatch(result.stdout, /safe\.js:1/);
    assert.ok(!result.stdout.includes('\0'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

console.log(`Passed: ${passed}, Failed: ${failed}`);
process.exitCode = failed ? 1 : 0;
