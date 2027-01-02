const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const hook = require('../../scripts/hooks/pre-bash-commit-quality');

process.env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'].includes(key))
);

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function inTempRepo(fn) {
  const prevCwd = process.cwd();
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-bash-commit-quality-deadline-'));
  try {
    spawnSync('git', ['init'], { cwd: repoDir, stdio: 'pipe', encoding: 'utf8' });
    spawnSync('git', ['config', 'user.name', 'ECC Test'], { cwd: repoDir, stdio: 'pipe', encoding: 'utf8' });
    spawnSync('git', ['config', 'user.email', 'ecc@example.com'], { cwd: repoDir, stdio: 'pipe', encoding: 'utf8' });
    process.chdir(repoDir);
    return fn(repoDir);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

function captureConsoleError(fn) {
  const previousError = console.error;
  const lines = [];
  console.error = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    const result = fn();
    return { result, stderr: lines.join('\n') };
  } finally {
    console.error = previousError;
  }
}

function writeAndStage(repoDir, relativePath, content) {
  const filePath = path.join(repoDir, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  spawnSync('git', ['add', relativePath], { cwd: repoDir, stdio: 'pipe', encoding: 'utf8' });
}

function pathEnvKey() {
  return Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
}

function withEnv(overrides, fn) {
  const previous = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    process.env[key] = overrides[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (typeof previous[key] === 'string') process.env[key] = previous[key];
      else delete process.env[key];
    }
  }
}

let passed = 0;
let failed = 0;
let skipped = 0;

if (test('deadline failures report incomplete checks instead of success', () => {
  inTempRepo(repoDir => {
    writeAndStage(repoDir, 'index.js', 'function main() {\n  debugger;\n}\n');
    withEnv({ ECC_HOOK_DEADLINE_MS: String(Date.now() - 1) }, () => {
      assert.throws(() => hook.findFileIssues('index.js'), /Hook child deadline expired/);
      const input = JSON.stringify({ tool_input: { command: 'git commit -m "fix: test deadline"' } });
      const { result, stderr } = captureConsoleError(() => hook.evaluate(input));
      assert.strictEqual(result.exitCode, 0, 'the existing error policy remains nonblocking');
      assert.ok(stderr.includes('Hook child deadline expired'), stderr);
      assert.ok(!stderr.includes('No staged files found'), stderr);
      assert.ok(!stderr.includes('PASS: All checks passed'), stderr);
    });
  });
})) passed++; else failed++;

if (test('a later timeout preserves earlier commit-blocking errors', () => {
  if (process.platform === 'win32') {
    skipped++;
    return;
  }
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-quality-timeout-'));
  const fakeGit = path.join(binDir, 'git');
  fs.writeFileSync(fakeGit, [
    '#!/bin/sh',
    'case "$1" in',
    '  -c) printf "first.js\\0second.js\\0"; exit 0 ;;',
    '  show) if [ "$2" = ":first.js" ]; then printf "debugger;\\n"; exit 0; fi ;;',
    'esac',
    'sleep 5',
    '',
  ].join('\n'));
  fs.chmodSync(fakeGit, 0o755);
  try {
    withEnv({
      [pathEnvKey()]: `${binDir}${path.delimiter}${process.env[pathEnvKey()]}`,
      ECC_HOOK_DEADLINE_MS: String(Date.now() + 300),
    }, () => {
      const input = JSON.stringify({ tool_input: { command: 'git commit -m "fix: preserve known errors"' } });
      const { result, stderr } = captureConsoleError(() => hook.evaluate(input));
      assert.strictEqual(result.exitCode, 2, stderr);
      assert.ok(stderr.includes('debugger statement'), stderr);
      assert.ok(stderr.includes('Hook child deadline expired'), stderr);
    });
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
})) passed++; else failed++;

if (test('a linter timeout reports incomplete checking instead of a quality failure', () => {
  if (process.platform === 'win32') {
    skipped++;
    return;
  }
  inTempRepo(repoDir => {
    writeAndStage(repoDir, 'index.js', 'const clean = true;\n');
    const binDir = path.join(repoDir, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeLint = path.join(binDir, 'eslint');
    fs.writeFileSync(fakeLint, '#!/bin/sh\nsleep 5\n');
    fs.chmodSync(fakeLint, 0o755);
    withEnv({ ECC_HOOK_DEADLINE_MS: String(Date.now() + 300) }, () => {
      const input = JSON.stringify({ tool_input: { command: 'git commit -m "fix: bound linter"' } });
      const { result, stderr } = captureConsoleError(() => hook.evaluate(input));
      assert.strictEqual(result.exitCode, 0, stderr);
      assert.ok(stderr.includes('Hook child deadline expired'), stderr);
      assert.ok(!stderr.includes('ESLint Issues'), stderr);
      assert.ok(!stderr.includes('PASS: All checks passed'), stderr);
    });
  });
})) passed++; else failed++;

if (test('pylint and golint timeouts report incomplete checking', () => {
  if (process.platform === 'win32') {
    skipped++;
    return;
  }
  for (const [linter, fileName] of [['pylint', 'script.py'], ['golint', 'main.go']]) {
    inTempRepo(repoDir => {
      writeAndStage(repoDir, fileName, '# clean\n');
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), `commit-quality-${linter}-`));
      const fakeLint = path.join(binDir, linter);
      fs.writeFileSync(fakeLint, '#!/bin/sh\nsleep 5\n');
      fs.chmodSync(fakeLint, 0o755);
      try {
        withEnv({
          [pathEnvKey()]: `${binDir}${path.delimiter}${process.env[pathEnvKey()]}`,
          ECC_HOOK_DEADLINE_MS: String(Date.now() + 300),
        }, () => {
          const input = JSON.stringify({ tool_input: { command: 'git commit -m "fix: bound linter"' } });
          const { result, stderr } = captureConsoleError(() => hook.evaluate(input));
          assert.strictEqual(result.exitCode, 0, stderr);
          assert.ok(stderr.includes('Hook child deadline expired'), stderr);
          assert.ok(!stderr.includes('PASS: All checks passed'), stderr);
        });
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    });
  }
})) passed++; else failed++;

if (test('a later linter timeout preserves earlier linter failures', () => {
  if (process.platform === 'win32') {
    skipped++;
    return;
  }
  for (const [label, fileNames, failingLinter, timedOutLinter] of [
    ['ESLint', ['index.js', 'script.py'], 'eslint', 'pylint'],
    ['Pylint', ['script.py', 'main.go'], 'pylint', 'golint'],
  ]) {
    inTempRepo(repoDir => {
      for (const fileName of fileNames) {
        writeAndStage(repoDir, fileName, fileName.endsWith('.py') ? '# clean\n' : 'const clean = true;\n');
      }
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), `commit-quality-${label.toLowerCase()}-`));
      const failingPath = failingLinter === 'eslint'
        ? path.join(repoDir, 'node_modules', '.bin', 'eslint')
        : path.join(binDir, failingLinter);
      fs.mkdirSync(path.dirname(failingPath), { recursive: true });
      fs.writeFileSync(failingPath, '#!/bin/sh\nprintf "synthetic lint failure\\n"\nexit 1\n');
      fs.chmodSync(failingPath, 0o755);
      const timedOutPath = path.join(binDir, timedOutLinter);
      fs.writeFileSync(timedOutPath, '#!/bin/sh\nsleep 5\n');
      fs.chmodSync(timedOutPath, 0o755);
      try {
        withEnv({
          [pathEnvKey()]: `${binDir}${path.delimiter}${process.env[pathEnvKey()]}`,
          ECC_HOOK_DEADLINE_MS: String(Date.now() + 1000),
        }, () => {
          const input = JSON.stringify({ tool_input: { command: 'git commit -m "fix: preserve linter failures"' } });
          const { result, stderr } = captureConsoleError(() => hook.evaluate(input));
          assert.strictEqual(result.exitCode, 2, stderr);
          assert.ok(stderr.includes(`${label} Issues`), stderr);
          assert.ok(stderr.includes('synthetic lint failure'), stderr);
          assert.ok(stderr.includes('Hook child deadline expired'), stderr);
        });
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    });
  }
})) passed++; else failed++;

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
process.exit(failed > 0 ? 1 : 0);
