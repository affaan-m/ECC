'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test: nodeTest } = require('node:test');
const { createGitRunner } = require('../../scripts/lib/worktree-lifecycle/git');
const { buildLifecycleReport, planCleanup, STATES } = require('../../scripts/lib/worktree-lifecycle/lifecycle');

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

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-refs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'repo');
  const linked = path.join(root, 'linked');
  fs.mkdirSync(main);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'empty.gitconfig'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid'
  };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  try {
    git(main, 'init', '-q', '-b', 'main');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return t.skip('git unavailable');
    throw error;
  }
  const commit = (cwd, text) => {
    fs.writeFileSync(path.join(cwd, 'docs'), text + '\n');
    git(cwd, 'add', 'docs');
    git(cwd, 'commit', '-qm', text);
  };
  commit(main, 'base');
  git(main, 'worktree', 'add', '-q', '-b', 'docs', linked);
  return { main, linked, git, commit };
}

test('a worktree branch stays unmerged when a path or tag has the same name', t => {
  const fixture = createFixture(t);
  if (!fixture) return;
  const { main, linked, git, commit } = fixture;
  commit(linked, 'linked change');
  commit(main, 'main change');

  const before = buildLifecycleReport(main).worktrees.find(w => w.branch === 'docs');
  assert.equal(before.lastCommitMs, Number(git(linked, 'log', '-1', '--format=%ct', 'HEAD', '--')) * 1000);

  git(main, 'update-ref', 'refs/remotes/origin/main', 'refs/heads/main');
  git(main, 'tag', 'docs', 'HEAD~1');
  git(main, 'tag', 'main', 'refs/heads/docs');
  git(main, 'tag', 'origin/main', 'refs/heads/docs');
  const linkedBase = buildLifecycleReport(main, { baseBranch: 'refs/heads/docs' });
  assert.equal(linkedBase.worktrees.find(w => w.branch === 'docs').state, STATES.MAIN);

  for (const baseBranch of ['main', 'origin/main', 'refs/heads/main']) {
    const report = buildLifecycleReport(main, { baseBranch });
    const worktree = report.worktrees.find(w => w.branch === 'docs');
    assert.equal(worktree.ahead, 1);
    assert.equal(worktree.behind, 1);
    assert.equal(worktree.state, STATES.CONFLICT);
    assert.deepEqual(planCleanup(report).remove, []);
  }
});

test('cleanup keeps a worktree that gained a commit after it was listed', t => {
  const fixture = createFixture(t);
  if (!fixture) return;
  const { main, linked, commit } = fixture;
  const git = createGitRunner(main);
  const snapshot = git.listWorktrees();
  assert.deepEqual(planCleanup(buildLifecycleReport(main)).remove.map(w => w.branch), ['docs']);

  commit(linked, 'concurrent change');
  const report = buildLifecycleReport(main, {}, { git: { ...git, listWorktrees: () => snapshot } });
  const worktree = report.worktrees.find(w => w.branch === 'docs');
  assert.equal(worktree.dirty, false);
  assert.equal(worktree.state, STATES.IDLE);
  assert.deepEqual(planCleanup(report).keep.map(w => w.branch), ['docs']);
  assert.deepEqual(planCleanup(report).remove, []);
  assert.equal(worktree.ahead, null);
  assert.equal(worktree.behind, null);
  assert.equal(buildLifecycleReport(main).worktrees.find(w => w.branch === 'docs').ahead, 1);
});

test('cleanup handles a missing worktree without hiding a moved branch', t => {
  const fixture = createFixture(t);
  if (!fixture) return;
  const { main, linked, git, commit } = fixture;
  const runner = createGitRunner(main);
  const snapshot = runner.listWorktrees();
  const reportFromSnapshot = () => buildLifecycleReport(main, {}, {
    git: { ...runner, listWorktrees: () => snapshot }
  });

  fs.rmSync(linked, { recursive: true, force: true });
  assert.deepEqual(planCleanup(reportFromSnapshot()).remove.map(w => w.branch), ['docs']);

  commit(main, 'main change');
  git(main, 'update-ref', 'refs/heads/docs', 'main');
  const moved = reportFromSnapshot().worktrees.find(w => w.branch === 'docs');
  assert.equal(moved.state, STATES.IDLE);
  assert.deepEqual(planCleanup(reportFromSnapshot()).remove, []);
});
