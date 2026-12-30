'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { STATES, planCleanup } = require('../../scripts/lib/worktree-lifecycle/lifecycle');

test('cleanup keeps untracked work even when git status hides it', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-untracked-'));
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
  git('config', '--local', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(mergedDir, 'draft.txt'), 'work in progress');

  const report = JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, '..', '..', 'scripts', 'worktree-lifecycle.js'), '--repo', mainDir, '--json'
  ], { env, encoding: 'utf8' }));
  const worktree = report.worktrees.find(entry => entry.branch === 'feat-merged');
  assert.equal(worktree.state, STATES.DIRTY);
  const plan = planCleanup(report);
  assert.ok(plan.keep.some(entry => entry.branch === 'feat-merged'));
  assert.ok(!plan.remove.some(entry => entry.branch === 'feat-merged'));
});
