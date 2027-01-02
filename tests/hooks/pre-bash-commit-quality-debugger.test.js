/**
 * Tests for the debugger check in scripts/hooks/pre-bash-commit-quality.js
 *
 * Run with: node tests/hooks/pre-bash-commit-quality-debugger.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const hook = require('../../scripts/hooks/pre-bash-commit-quality');

// A Git hook sets these for its own repository. Left in place, they would send
// the fixture repositories' Git calls, and the hook's own, there instead.
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete process.env[key];

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    failed += 1;
  }
}

/** Run `fn` in a temporary repository that has `files` staged. */
function withStagedFiles(files, fn) {
  const prevCwd = process.cwd();
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-quality-debugger-'));
  try {
    spawnSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repoDir, file), content, 'utf8');
    spawnSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });

    // An unstaged file has no issues either, so check that all of them were staged.
    const { stdout } = spawnSync('git', ['diff', '--cached', '--name-only'], { cwd: repoDir, encoding: 'utf8' });
    assert.deepStrictEqual(stdout.trim().split('\n').sort(), Object.keys(files).sort());

    process.chdir(repoDir);
    fn();
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

console.log('\nPre-Bash Commit Quality Debugger Tests');
console.log('======================================\n');

test('allows the word debugger in languages without a debugger statement', () => {
  const files = {
    'tool.py': 'def attach():\n    """Attach a debugger to the running process."""\n    return True\n',
    'main.go': 'package main\n\nvar debugger = "dlv"\n',
    'lib.rs': 'pub fn attach(debugger: &str) {}\n'
  };
  withStagedFiles(files, () => {
    for (const file of Object.keys(files)) assert.deepStrictEqual(hook.findFileIssues(file), [], `${file} should have no issues`);
  });
});

test('reports debugger statements in every JavaScript and TypeScript extension', () => {
  const files = { 'a.js': 'debugger;\n', 'b.jsx': 'debugger;\n', 'c.ts': 'debugger;\n', 'd.tsx': 'debugger;\n' };
  withStagedFiles(files, () => {
    for (const file of Object.keys(files)) assert.deepStrictEqual(hook.findFileIssues(file).map(i => i.type), ['debugger'], `${file} should report debugger`);
  });
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
