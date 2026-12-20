'use strict';

const assert = require('assert');
const { test } = require('node:test');
const { analyzeWorktree } = require('../../scripts/lib/worktree-lifecycle/lifecycle');

const NOW = Date.parse('2026-05-01T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

test('direct analysis rejects a successful empty worktree listing', () => {
  const git = {
    repoRoot: '/repo',
    listWorktrees: () => [],
  };
  assert.throws(() => analyzeWorktree(
    { path: '/repo', branch: 'topic-on-root', head: 'aaa', detached: false },
    { baseBranch: 'main', staleThresholdMs: 7 * DAY, nowMs: NOW },
    git
  ), /Cannot identify primary worktree/);
});
