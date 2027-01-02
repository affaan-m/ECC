'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, summary } = require('./helpers/mini-test-runner');

function checkCleanupPlan(root) {
  const repo = path.join(root, 'main');
  fs.mkdirSync(repo);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'empty.gitconfig'),
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z'
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  git('init', '-q', '-b', 'main');
  const commit = (cwd, message) => git('-C', cwd, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-q', '--allow-empty', '-m', message);
  commit(repo, 'base');
  const merged = path.join(root, 'merged');
  const stale = path.join(root, 'stale');
  git('worktree', 'add', '-q', '-b', 'merged', merged);
  git('worktree', 'add', '-q', '-b', 'stale', stale);
  commit(stale, 'unique work');
  const plan = () => execFileSync(process.execPath, [
    path.join(__dirname, '../../scripts/worktree-lifecycle.js'), '--repo', repo, '--cleanup-plan'
  ], { env, encoding: 'utf8' });

  git('worktree', 'lock', merged);
  git('worktree', 'lock', '--reason', 'on portable storage', stale);
  const locked = plan();
  assert.match(locked, /Safe to remove \(0\)/);
  assert.match(locked, /Salvage first, then remove \(0\)/);
  assert.match(locked, /Kept \(2\)/);

  git('worktree', 'unlock', merged);
  git('worktree', 'unlock', stale);
  const unlocked = plan();
  assert.match(unlocked, /Safe to remove \(1\):\s+merged\s+-/);
  assert.match(unlocked, /Salvage first, then remove \(1\):\s+stale\s+-/);
}

const { error } = spawnSync('git', ['--version'], { stdio: 'ignore' });
if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) {
  console.log('Skipped: git unavailable');
  summary(0, 0);
} else {
  const passed = test('cleanup keeps locked worktrees until unlocked, with and without a lock reason', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-locked-'));
    try {
      checkCleanupPlan(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  summary(passed ? 1 : 0, passed ? 0 : 1);
}
