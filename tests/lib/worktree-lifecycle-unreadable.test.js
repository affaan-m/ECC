'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test: nodeTest } = require('node:test');
const { createGitRunner } = require('../../scripts/lib/worktree-lifecycle/git');
const { planCleanup } = require('../../scripts/lib/worktree-lifecycle/lifecycle');

let passed = 0;
let failed = 0;

function test(name, fn) {
  nodeTest(name, t => {
    try {
      fn(t);
      passed += 1;
    } catch (error) {
      failed += 1;
      throw error;
    }
  });
}

after(() => console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`));

test('cleanup keeps a worktree whose status git cannot read', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-unreadable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mainDir = path.join(root, 'main');
  const mergedDir = path.join(root, 'merged');
  const emptyConfig = path.join(root, 'empty.gitconfig');
  fs.mkdirSync(mainDir);
  fs.writeFileSync(emptyConfig, '');

  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
    XDG_CONFIG_HOME: root
  };
  const git = (...args) => execFileSync('git', args, { cwd: mainDir, env });
  try {
    git('init', '-q', '-b', 'main');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return t.skip('git unavailable');
    throw error;
  }
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
  git('worktree', 'add', '-q', '-b', 'feat-merged', mergedDir);
  const cleanupPlan = () => planCleanup(JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, '..', '..', 'scripts', 'worktree-lifecycle.js'), '--repo', mainDir, '--json'
  ], { env, encoding: 'utf8' })));
  const lists = entries => entries.some(entry => entry.branch === 'feat-merged');
  assert.ok(lists(cleanupPlan().remove), 'a readable merged worktree is removable');

  fs.writeFileSync(path.join(mergedDir, 'draft.txt'), 'work in progress');
  fs.writeFileSync(path.join(mainDir, '.git', 'worktrees', path.basename(mergedDir), 'index'), 'damaged');
  const plan = cleanupPlan();
  assert.ok(!lists(plan.remove), 'an unreadable worktree is not removable');
  assert.ok(lists(plan.keep), 'an unreadable worktree is kept');
});

test('a failed status counts as dirty unless the worktree is confirmed gone', t => {
  const git = createGitRunner('/repo', () => ({ status: 1, stdout: '', stderr: 'failed' }));
  let code = 'EACCES';
  t.mock.method(fs, 'lstatSync', () => { throw Object.assign(new Error(code), { code }); });
  assert.equal(git.isDirty('/locked/worktree'), true);
  code = 'ENOENT';
  assert.equal(git.isDirty('/gone/worktree'), false);
});
