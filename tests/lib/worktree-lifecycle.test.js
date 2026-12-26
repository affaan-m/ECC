'use strict';

const assert = require('assert');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createGitRunner } = require('../../scripts/lib/worktree-lifecycle/git');
const {
  STATES,
  analyzeWorktree,
  classifyWorktree,
  buildLifecycleReport,
  planCleanup
} = require('../../scripts/lib/worktree-lifecycle/lifecycle');
const { parseArgs, usage, formatReport, main } = require('../../scripts/worktree-lifecycle');

console.log('=== Testing worktree-lifecycle ===\n');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL - ${name}`);
    console.log(`        ${error && error.message}`);
  }
}

function captureStdout(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

const NOW = 1_750_000_000_000;
const DAY = 86_400_000;

// Build a fake git runner from a scripted command table. Keys are the joined
// argv; values are { status, stdout }. Lets us drive the whole state machine
// deterministically with zero real git.
function fakeGit(repoRoot, table, perPathDirty = {}) {
  const runImpl = (args, opts = {}) => {
    // isDirty runs status --porcelain with cwd set to the worktree path.
    if (args[0] === 'status' && args[1] === '--porcelain') {
      const dirty = perPathDirty[opts.cwd] === true;
      return { status: 0, stdout: dirty ? ' M file.js\n' : '', stderr: '' };
    }
    const key = args.join(' ');
    if (Object.prototype.hasOwnProperty.call(table, key)) {
      return { stderr: '', stdout: '', status: 0, ...table[key] };
    }
    return { status: 1, stdout: '', stderr: `unscripted: ${key}` };
  };
  return createGitRunner(repoRoot, runImpl);
}

test('classifyWorktree maps git facts to lifecycle states', () => {
  const opt = { staleThresholdMs: 7 * DAY, nowMs: NOW };
  assert.strictEqual(classifyWorktree({ isMain: true }, opt), STATES.MAIN);
  assert.strictEqual(classifyWorktree({ branch: null, detached: true }, opt), STATES.DETACHED);
  assert.strictEqual(classifyWorktree({ branch: 'x', dirty: true }, opt), STATES.DIRTY);
  assert.strictEqual(classifyWorktree({ branch: 'x', aheadBehind: { ahead: 0, behind: 3 } }, opt), STATES.MERGED);
  assert.strictEqual(classifyWorktree({ branch: 'x', aheadBehind: { ahead: 2, behind: 0 }, conflict: true }, opt), STATES.CONFLICT);
  assert.strictEqual(classifyWorktree({ branch: 'x', aheadBehind: { ahead: 2, behind: 0 }, conflict: false }, opt), STATES.MERGE_READY);
  assert.strictEqual(classifyWorktree({ branch: 'x', aheadBehind: { ahead: 0, behind: 0 }, lastCommitMs: NOW - 30 * DAY }, opt), STATES.MERGED);
  // unmerged (ahead>0) + old + no conflict => STALE (salvage candidate)
  assert.strictEqual(classifyWorktree({ branch: 'x', aheadBehind: { ahead: 2, behind: 0 }, conflict: false, lastCommitMs: NOW - 30 * DAY }, opt), STATES.STALE);
  // unmerged + recent => MERGE_READY
  assert.strictEqual(classifyWorktree({ branch: 'x', aheadBehind: { ahead: 2, behind: 0 }, conflict: false, lastCommitMs: NOW - 1 * DAY }, opt), STATES.MERGE_READY);
});

test('git.listWorktrees parses porcelain output', () => {
  const git = fakeGit('/repo', {
    'worktree list --porcelain -z': {
      stdout: [
        'worktree /repo', 'HEAD abc', 'branch refs/heads/main', '',
        'worktree /repo/.wt/feature', 'HEAD def', 'branch refs/heads/feature', '',
        'worktree /repo/.wt/detached', 'HEAD 999', 'detached', ''
      ].join('\0')
    }
  });
  const list = git.listWorktrees();
  assert.strictEqual(list.length, 3);
  assert.strictEqual(list[1].branch, 'feature');
  assert.strictEqual(list[2].detached, true);
});

test('git.predictMergeConflicts: clean merge (exit 0) and conflict (exit !=0)', () => {
  const clean = fakeGit('/repo', {
    'merge-tree --write-tree --name-only -z main feature': { status: 0, stdout: 'treeoid\0' }
  });
  assert.strictEqual(clean.predictMergeConflicts('feature', 'main').conflicted, false);

  const conflicted = fakeGit('/repo', {
    'merge-tree --write-tree --name-only -z main feature': {
      status: 1,
      stdout: '0123456789012345678901234567890123456789\0src/app.js\0src/util.js\0'
    }
  });
  const result = conflicted.predictMergeConflicts('feature', 'main');
  assert.strictEqual(result.conflicted, true);
  assert.deepStrictEqual(result.files, ['src/app.js', 'src/util.js']);
});

test('git.listWorktrees fails instead of returning an empty successful listing', () => {
  for (const result of [
    { status: 129, stdout: '', stderr: "error: unknown switch `z'" },
    { status: 128, stdout: '', stderr: 'fatal: not a git repository' }
  ]) {
    const git = createGitRunner('/repo', () => result);
    assert.throws(() => git.listWorktrees(), error =>
      error.message.includes('Git 2.36+') && error.message.includes(result.stderr));
  }
});

test('git.aheadBehind + lastCommitMs parse rev-list/log output', () => {
  const git = fakeGit('/repo', {
    'rev-list --left-right --count main...feature': { stdout: '3\t5\n' },
    'log -1 --format=%ct feature': { stdout: '1700000000\n' }
  });
  assert.deepStrictEqual(git.aheadBehind('feature', 'main'), { behind: 3, ahead: 5 });
  assert.strictEqual(git.lastCommitMs('feature'), 1700000000 * 1000);
  // missing branch => null
  assert.strictEqual(git.aheadBehind('ghost', 'main'), null);
});

function fullRepoGit() {
  const recent = Math.floor((NOW - 1 * DAY) / 1000);
  const old = Math.floor((NOW - 30 * DAY) / 1000);
  return fakeGit('/repo', {
    'worktree list --porcelain -z': {
      stdout: [
        'worktree /repo', 'HEAD a', 'branch refs/heads/main', '',
        'worktree /repo/.wt/ready', 'HEAD b', 'branch refs/heads/ready', '',
        'worktree /repo/.wt/conflict', 'HEAD c', 'branch refs/heads/conflict', '',
        'worktree /repo/.wt/merged', 'HEAD d', 'branch refs/heads/merged', '',
        'worktree /repo/.wt/stale', 'HEAD e', 'branch refs/heads/stale', '',
        'worktree /repo/.wt/dirty', 'HEAD f', 'branch refs/heads/dirty', ''
      ].join('\0')
    },
    // ready: 2 ahead, clean merge
    'rev-list --left-right --count main...ready': { stdout: '0\t2\n' },
    'log -1 --format=%ct ready': { stdout: `${recent}\n` },
    'merge-tree --write-tree --name-only -z main ready': { status: 0, stdout: 'tree\0' },
    // conflict: 2 ahead, conflicts
    'rev-list --left-right --count main...conflict': { stdout: '1\t2\n' },
    'log -1 --format=%ct conflict': { stdout: `${recent}\n` },
    'merge-tree --write-tree --name-only -z main conflict': { status: 1, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0src/x.js\0' },
    // merged: 0 ahead
    'rev-list --left-right --count main...merged': { stdout: '4\t0\n' },
    'log -1 --format=%ct merged': { stdout: `${recent}\n` },
    // stale: unmerged (2 ahead), clean merge, but old/inactive => salvage candidate
    'rev-list --left-right --count main...stale': { stdout: '0\t2\n' },
    'log -1 --format=%ct stale': { stdout: `${old}\n` },
    'merge-tree --write-tree --name-only -z main stale': { status: 0, stdout: 'tree\0' },
    // dirty: ahead but dirty (no merge-tree should run)
    'rev-list --left-right --count main...dirty': { stdout: '0\t1\n' },
    'log -1 --format=%ct dirty': { stdout: `${recent}\n` }
  }, { '/repo/.wt/dirty': true });
}

test('buildLifecycleReport classifies a full repo and builds queues', () => {
  const report = buildLifecycleReport('/repo', { baseBranch: 'main', staleThresholdMs: 7 * DAY, nowMs: NOW }, { git: fullRepoGit() });

  const byBranch = Object.fromEntries(report.worktrees.map(w => [w.branch, w.state]));
  assert.strictEqual(byBranch.main, 'main');
  assert.strictEqual(byBranch.ready, 'merge-ready');
  assert.strictEqual(byBranch.conflict, 'conflict');
  assert.strictEqual(byBranch.merged, 'merged');
  assert.strictEqual(byBranch.stale, 'stale');
  assert.strictEqual(byBranch.dirty, 'dirty');

  assert.strictEqual(report.aggregates.conflictCount, 1);
  assert.strictEqual(report.aggregates.staleCount, 1);
  assert.strictEqual(report.aggregates.mergeReadyCount, 1);
  assert.strictEqual(report.conflictQueue[0].conflictFiles[0], 'src/x.js');
});

test('planCleanup removes merged + stale-clean, preserves dirty + unmerged', () => {
  const report = buildLifecycleReport('/repo', { baseBranch: 'main', staleThresholdMs: 7 * DAY, nowMs: NOW }, { git: fullRepoGit() });
  const plan = planCleanup(report);

  const removeBranches = plan.remove.map(r => r.branch).sort();
  assert.deepStrictEqual(removeBranches, ['merged'], 'only fully-merged is auto-removable');

  const salvageBranches = plan.salvage.map(s => s.branch);
  assert.ok(salvageBranches.includes('stale'), 'stale (unmerged+old) goes to salvage, never blind delete');

  const keptBranches = plan.keep.map(k => k.branch);
  assert.ok(keptBranches.includes('dirty'), 'dirty preserved');
  assert.ok(keptBranches.includes('ready'), 'unmerged merge-ready preserved');
  assert.ok(keptBranches.includes('conflict'), 'conflict preserved');
});

test('CLI parseArgs handles flags and valued options', () => {
  const o = parseArgs(['node', 's', '--json', '--base', 'develop', '--stale-days', '14', '--repo', '/x']);
  assert.strictEqual(o.json, true);
  assert.strictEqual(o.baseBranch, 'develop');
  assert.strictEqual(o.staleDays, 14);
  assert.strictEqual(o.repoRoot, '/x');
  assert.strictEqual(parseArgs(['node', 's', '-h']).help, true);
  assert.strictEqual(parseArgs(['node', 's', '--conflicts']).conflictsOnly, true);
  assert.strictEqual(parseArgs(['node', 's', '--stale']).staleOnly, true);
  assert.strictEqual(parseArgs(['node', 's', '--cleanup-plan']).cleanupPlan, true);
});

test('formatReport renders default, conflicts, stale, and cleanup-plan views', () => {
  const report = buildLifecycleReport('/repo', { baseBranch: 'main', staleThresholdMs: 7 * DAY, nowMs: NOW }, { git: fullRepoGit() });
  assert.ok(formatReport(report).includes('Worktree Lifecycle'));
  assert.ok(formatReport(report, { conflictsOnly: true }).includes('Conflict queue'));
  assert.ok(formatReport(report, { staleOnly: true }).includes('Stale queue'));
  const cleanup = formatReport(report, { cleanupPlan: true });
  assert.ok(cleanup.includes('Safe to remove') && cleanup.includes('Kept'));
});

test('CLI usage() and main(--help) print help', () => {
  assert.ok(usage().includes('Usage: worktree-lifecycle'));
  const out = captureStdout(() => main(['node', 's', '--help']));
  assert.ok(out.includes('git merge-tree'));
});

test('CLI stays directly executable on POSIX', () => {
  if (process.platform === 'win32') {
    console.log('  (skipped POSIX executable-bit check on Windows)');
    return;
  }
  const script = path.join(__dirname, '..', '..', 'scripts', 'worktree-lifecycle.js');
  assert.ok((fs.statSync(script).mode & 0o111) !== 0, 'scripts/worktree-lifecycle.js must keep its executable bit');
  const out = execFileSync(script, ['--help'], { encoding: 'utf8' });
  assert.ok(out.includes('Usage: worktree-lifecycle'));
});

test('empty-queue branches: no conflicts / no stale render friendly messages', () => {
  const git = fakeGit('/repo', {
    'worktree list --porcelain -z': { stdout: 'worktree /repo\0HEAD a\0branch refs/heads/main\0' }
  });
  const report = buildLifecycleReport('/repo', { baseBranch: 'main', nowMs: NOW }, { git });
  assert.ok(formatReport(report, { conflictsOnly: true }).includes('No worktrees would conflict'));
  assert.ok(formatReport(report, { staleOnly: true }).includes('No stale worktrees'));
});


test('real git: whitespace in worktree paths cannot turn dirty work into cleanup candidates', () => {
  if (process.platform === 'win32') {
    console.log('  (skipped POSIX newline/trailing-space path fixture on Windows)');
    return;
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-paths-')));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  const git = args => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
  try {
    git(['init', '-q', '-b', 'main']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'fixture']);
    const fixtures = [
      { name: 'newline\nworker', branch: 'dirty-newline', dirty: true },
      { name: 'trailing ', branch: 'dirty-trailing', dirty: true },
      { name: 'ordinary-clean', branch: 'clean-control', dirty: false }
    ];
    for (const fixture of fixtures) {
      const directory = path.join(root, fixture.name);
      git(['worktree', 'add', '-q', '-b', fixture.branch, directory]);
      if (fixture.dirty) fs.writeFileSync(path.join(directory, 'dirty.txt'), 'uncommitted fixture\n');
    }
    const report = JSON.parse(execFileSync(process.execPath, [
      path.join(__dirname, '..', '..', 'scripts', 'worktree-lifecycle.js'), '--repo', root, '--json'
    ], { env, encoding: 'utf8' }));
    const plan = planCleanup(report);
    for (const fixture of fixtures) {
      const directory = path.join(root, fixture.name);
      const worktree = report.worktrees.find(entry => entry.branch === fixture.branch);
      assert.strictEqual(worktree.path, directory);
      assert.strictEqual(worktree.state, fixture.dirty ? STATES.DIRTY : STATES.MERGED);
      assert.strictEqual(worktree.dirty, fixture.dirty);
      assert.strictEqual(plan.remove.some(entry => entry.path === directory), !fixture.dirty);
      assert.strictEqual(plan.keep.some(entry => entry.path === directory), fixture.dirty);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real git: createGitRunner drives an actual repo (covers default spawn path)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-realgit-'));
  const cleanEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(dir, 'empty.gitconfig'),
  };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete cleanEnv[k];
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'], env: cleanEnv });
  try {
    fs.writeFileSync(path.join(dir, 'empty.gitconfig'), '');
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 't@e.st']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
    git(['add', '-A']);
    git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  } catch (e) {
    // Only a missing git binary skips the test; a broken fixture must fail it.
    if (!gitUnavailable(e)) {
      throw e;
    }
    console.log('  (skipped real-git: git unavailable)');
    return;
  }

  const runner = createGitRunner(dir);
  assert.strictEqual(runner.isGitRepo(), true);
  assert.strictEqual(runner.branchExists('main'), true);
  assert.strictEqual(runner.branchExists('nope'), false);
  assert.strictEqual(runner.isDirty(dir), false);

  const wts = runner.listWorktrees();
  assert.ok(wts.length >= 1 && wts[0].branch === 'main');

  // dirty detection
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  assert.strictEqual(runner.isDirty(dir), true);

  // lastCommitMs returns a real epoch-ms
  assert.ok(runner.lastCommitMs('main') > 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('git.predictMergeConflicts excludes merge-tree informational messages after the blank line', () => {
  const withMessages = fakeGit('/repo', {
    'merge-tree --write-tree --name-only -z main feature': {
      status: 1,
      stdout: [
        '0123456789abcdef0123456789abcdef01234567',
        'src/app.js',
        'src/with spaces.js',
        '',
        '1',
        '0123456789abcdef0123456789abcdef01234567',
        'Auto-merging src/app.js',
        'CONFLICT (content): Merge conflict in src/app.js',
        ''
      ].join('\0')
    }
  });
  assert.deepStrictEqual(withMessages.predictMergeConflicts('feature', 'main'), {
    conflicted: true,
    files: ['src/app.js', 'src/with spaces.js'],
    method: 'merge-tree'
  });

  const sha256MessageOnly = fakeGit('/repo', {
    'merge-tree --write-tree --name-only -z main feature': {
      status: 1,
      stdout: `${'a'.repeat(64)}\0\0CONFLICT (submodule): Merge conflict in sub\0`
    }
  });
  assert.deepStrictEqual(sha256MessageOnly.predictMergeConflicts('feature', 'main'), {
    conflicted: true,
    files: [],
    method: 'merge-tree'
  });
});

test('primary worktree stays main across non-base branches, Windows paths, and linked cwd', () => {
  const recent = Math.floor((NOW - DAY) / 1000);
  const git = fakeGit('c:\\Users\\dev\\repo\\packages\\app', {
    'worktree list --porcelain -z': {
      stdout: [
        'worktree C:/Users/dev/repo', 'HEAD aaa', 'branch refs/heads/topic-on-root', '',
        'worktree C:/Users/dev/repo-wt', 'HEAD bbb', 'branch refs/heads/ready', ''
      ].join('\0')
    },
    'rev-list --left-right --count main...topic-on-root': { stdout: '0\t0\n' },
    'log -1 --format=%ct topic-on-root': { stdout: `${recent}\n` },
    'rev-list --left-right --count main...ready': { stdout: '0\t1\n' },
    'log -1 --format=%ct ready': { stdout: `${recent}\n` },
    'merge-tree --write-tree --name-only -z main ready': { status: 0, stdout: 'tree\0' }
  });
  const report = buildLifecycleReport('C:\\Users\\dev\\repo-wt', { baseBranch: 'main', nowMs: NOW }, { git });
  assert.strictEqual(report.worktrees[0].state, STATES.MAIN);
  assert.strictEqual(report.worktrees[1].state, STATES.MERGE_READY);
  assert.deepStrictEqual(planCleanup(report).remove, []);

  const direct = analyzeWorktree(
    { path: 'C:/Users/dev/repo', branch: 'topic-on-root', head: 'aaa', detached: false },
    { baseBranch: 'main', staleThresholdMs: 7 * DAY, nowMs: NOW },
    git
  );
  assert.strictEqual(direct.state, STATES.MAIN);
  assert.throws(() => analyzeWorktree(
    { path: '/repo', branch: 'topic-on-root', head: 'aaa', detached: false },
    { baseBranch: 'main', staleThresholdMs: 7 * DAY, nowMs: NOW },
    fakeGit('/linked', {})
  ), /Unable to list worktrees safely/);
});

function fixtureEnv(emptyConfig) {
  const inheritedGitKeys = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']);
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !inheritedGitKeys.has(key))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig
  };
}

// Only a missing git binary is a reason to skip a real-git test; any other
// setup failure is a broken fixture and fails the test.
function gitUnavailable(error) {
  return Boolean(error) && (error.code === 'ENOENT' || error.code === 'EACCES');
}

function createRealWorktreeFixture(base) {
  const mainDir = path.join(base, 'main-repo');
  const conflictDir = path.join(base, 'wt-conflict');
  const mergedDir = path.join(base, 'wt-merged');
  const emptyConfig = path.join(base, 'empty.gitconfig');
  fs.mkdirSync(path.join(mainDir, 'sub'), { recursive: true });
  fs.writeFileSync(emptyConfig, '');
  const env = fixtureEnv(emptyConfig);
  const git = (args, cwd = mainDir) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 't@e.st']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(mainDir, 'app.js'), 'base\n');
  git(['add', 'app.js']);
  git(['commit', '-q', '-m', 'init']);
  git(['worktree', 'add', '-q', '-b', 'feat-conflict', conflictDir]);
  fs.writeFileSync(path.join(conflictDir, 'app.js'), 'conflict side\n');
  git(['add', 'app.js'], conflictDir);
  git(['commit', '-q', '-m', 'feat'], conflictDir);
  fs.writeFileSync(path.join(mainDir, 'app.js'), 'main side\n');
  git(['add', 'app.js']);
  git(['commit', '-q', '-m', 'main']);
  git(['worktree', 'add', '-q', '-b', 'feat-merged', mergedDir]);
  git(['checkout', '-q', '-b', 'topic-on-root']);
  return { mainDir, mergedDir, conflictDir, env };
}

test('real git: primary worktree on a non-base branch stays protected and conflictFiles omits prose', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-main-conflict-'));
  try {
    let dirs;
    try {
      dirs = createRealWorktreeFixture(base);
    } catch (error) {
      if (!gitUnavailable(error)) {
        throw error;
      }
      console.log('  (skipped real-git fixture: git unavailable)');
      return;
    }
    for (const cwd of [path.join(dirs.mainDir, 'sub'), dirs.mergedDir]) {
      const report = buildLifecycleReport(cwd, { baseBranch: 'main' });
      const byBranch = Object.fromEntries(report.worktrees.map(w => [w.branch, w]));
      assert.strictEqual(byBranch['topic-on-root'].state, STATES.MAIN);
      assert.strictEqual(byBranch['feat-merged'].state, STATES.MERGED);
      assert.strictEqual(byBranch['feat-conflict'].state, STATES.CONFLICT);
      if (byBranch['feat-conflict'].conflictMethod === 'merge-tree') {
        assert.deepStrictEqual(byBranch['feat-conflict'].conflictFiles, ['app.js']);
      }
      assert.deepStrictEqual(planCleanup(report).remove.map(item => item.branch), ['feat-merged']);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('real git: a worktree whose status cannot be read is not offered for removal', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-unreadable-'));
  try {
    let dirs;
    try {
      dirs = createRealWorktreeFixture(base);
    } catch (error) {
      if (!gitUnavailable(error)) {
        throw error;
      }
      console.log('  (skipped real-git fixture: git unavailable)');
      return;
    }
    const cleanupPlan = () => planCleanup(JSON.parse(execFileSync(process.execPath, [
      path.join(__dirname, '..', '..', 'scripts', 'worktree-lifecycle.js'), '--repo', dirs.mainDir, '--json'
    ], { env: dirs.env, encoding: 'utf8' })));
    const lists = (entries, branch) => entries.some(entry => entry.branch === branch);
    assert.ok(lists(cleanupPlan().remove, 'feat-merged'), 'a readable merged worktree is removable');

    fs.writeFileSync(path.join(dirs.mergedDir, 'new.txt'), 'uncommitted\n');
    fs.writeFileSync(path.join(dirs.mainDir, '.git', 'worktrees', path.basename(dirs.mergedDir), 'index'), 'damaged');
    const plan = cleanupPlan();
    assert.ok(!lists(plan.remove, 'feat-merged'), 'an unreadable worktree is not removable');
    assert.ok(lists(plan.keep, 'feat-merged'), 'an unreadable worktree is kept');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('real git: a missing linked worktree directory never reports a conflicting branch as merge-ready', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-missing-dir-'));
  try {
    let dirs;
    try {
      dirs = createRealWorktreeFixture(base);
    } catch (error) {
      if (!gitUnavailable(error)) {
        throw error;
      }
      console.log('  (skipped real-git fixture: git unavailable)');
      return;
    }
    fs.rmSync(dirs.conflictDir, { recursive: true, force: true });

    const report = JSON.parse(execFileSync(process.execPath, [
      path.join(__dirname, '..', '..', 'scripts', 'worktree-lifecycle.js'), '--repo', dirs.mainDir, '--json'
    ], { env: dirs.env, encoding: 'utf8' }));
    const conflict = report.worktrees.find(entry => entry.branch === 'feat-conflict');
    assert.ok(conflict, 'the missing worktree is still listed');
    assert.strictEqual(conflict.state, STATES.CONFLICT);
    // Git older than 2.38 has no `merge-tree --write-tree`, so the legacy probe
    // reports the conflict without file names; only the modern probe names them.
    if (conflict.conflictMethod === 'merge-tree') {
      assert.deepStrictEqual(conflict.conflictFiles, ['app.js']);
    } else {
      // A missing file list is only acceptable from the legacy probe.
      assert.strictEqual(conflict.conflictMethod, 'merge-tree-legacy');
      console.log('  (conflict verified without file names: legacy merge-tree)');
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('real git: conflict file names come back whole, including hex, space, tab and newline names', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-wl-filenames-'));
  try {
    const repo = path.join(base, 'repo');
    const emptyConfig = path.join(base, 'empty.gitconfig');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(emptyConfig, '');
    const env = fixtureEnv(emptyConfig);
    const git = (args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    // Windows cannot create files whose names contain control characters, so the
    // tab and newline cases only run on POSIX. The hex and space cases stay on
    // every platform.
    const controlCharacterNames = process.platform === 'win32' ? [] : ['tab\tname.txt', 'line\nbreak.txt'];
    if (process.platform === 'win32') {
      console.log('  (skipped tab/newline filename cases on Windows)');
    }
    const names = [
      '0123456789abcdef0123456789abcdef01234567',
      'f'.repeat(64),
      ...controlCharacterNames,
      'plain name.txt'
    ];
    try {
      git(['init', '-q', '-b', 'main']);
    } catch (error) {
      if (!gitUnavailable(error)) {
        throw error;
      }
      console.log('  (skipped real-git fixture: git unavailable)');
      return;
    }
    git(['config', 'user.email', 't@e.st']);
    git(['config', 'user.name', 'Test']);
    for (const name of names) {
      fs.writeFileSync(path.join(repo, name), 'base\n');
    }
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'init']);
    git(['checkout', '-q', '-b', 'feat']);
    for (const name of names) {
      fs.writeFileSync(path.join(repo, name), 'feature side\n');
    }
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'feat']);
    git(['checkout', '-q', 'main']);
    for (const name of names) {
      fs.writeFileSync(path.join(repo, name), 'main side\n');
    }
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'main']);

    const result = createGitRunner(repo).predictMergeConflicts('feat', 'main');
    assert.strictEqual(result.conflicted, true);
    if (result.method === 'merge-tree-legacy') {
      // Git older than 2.38 has no `--write-tree`, so the legacy probe cannot
      // report file names; any other non-modern method (merge-tree-error, or a
      // method this test does not know) must still fail here.
      console.log('  (skipped filename assertions: legacy merge-tree has no file list)');
      return;
    }
    assert.strictEqual(result.method, 'merge-tree');
    assert.deepStrictEqual([...result.files].sort(), [...names].sort());
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('direct analysis resolves the primary worktree when a record has no isMain marker', () => {
  const recent = Math.floor((NOW - DAY) / 1000);
  const list = {
    'worktree list --porcelain -z': {
      stdout: [
        'worktree /repo', 'HEAD aaa', 'branch refs/heads/topic-on-root', '',
        'worktree /repo/.wt/linked', 'HEAD bbb', 'branch refs/heads/ready', ''
      ].join('\0')
    },
    'rev-list --left-right --count main...ready': { stdout: '0\t1\n' },
    'log -1 --format=%ct ready': { stdout: `${recent}\n` },
    'merge-tree --write-tree --name-only -z main ready': { status: 0, stdout: 'tree\0' }
  };
  for (const caller of ['/repo/packages/app', '/repo/.wt/linked', '/repo']) {
    const git = fakeGit(caller, list);
    const primary = analyzeWorktree(
      { path: '/repo', branch: 'topic-on-root', head: 'aaa', detached: false },
      { baseBranch: 'main', staleThresholdMs: 7 * DAY, nowMs: NOW },
      git
    );
    assert.strictEqual(primary.state, STATES.MAIN, `caller ${caller}`);
    assert.deepStrictEqual(planCleanup({ worktrees: [primary] }), { remove: [], salvage: [], keep: [] });
  }
});

test('git.predictMergeConflicts reports a probe that could not run instead of a clean merge', () => {
  const git = createGitRunner('/repo', (args) => {
    if (args[0] === 'merge-tree') {
      return { status: 128, stdout: '', stderr: 'fatal: not a git repository' };
    }
    return { status: 1, stdout: '', stderr: 'unscripted' };
  });
  const result = git.predictMergeConflicts('feature', 'main');
  assert.strictEqual(result.conflicted, true);
  assert.strictEqual(result.method, 'merge-tree-error');
});

test('git.predictMergeConflicts keeps modern probe failures when the legacy form succeeds', () => {
  const git = createGitRunner('/repo', (args) => {
    if (args[0] !== 'merge-tree') {
      return { status: 1, stdout: '', stderr: 'unscripted' };
    }
    if (args.includes('--write-tree')) {
      return { status: 128, stdout: '', stderr: 'fatal: refusing to merge unrelated histories\n' };
    }
    // The legacy command answers 0 with no conflict markers here, so reading it
    // as a clean merge would turn a failed probe into a merge-ready branch.
    return { status: 0, stdout: '', stderr: '' };
  });
  const result = git.predictMergeConflicts('feature', 'main');
  assert.strictEqual(result.conflicted, true);
  assert.strictEqual(result.method, 'merge-tree-error');
});

test('git.predictMergeConflicts falls back to the legacy probe only when --write-tree is unsupported', () => {
  const calls = [];
  const git = createGitRunner('/repo', (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'merge-base') {
      return { status: 0, stdout: 'abc1234\n', stderr: '' };
    }
    if (args[0] !== 'merge-tree') {
      return { status: 1, stdout: '', stderr: 'unscripted' };
    }
    if (args.includes('--write-tree')) {
      return { status: 129, stdout: '', stderr: "error: unknown option `write-tree'\nusage: git merge-tree <base-tree> <branch1> <branch2>\n" };
    }
    return { status: 0, stdout: 'changed in both\n+<<<<<<< .our\nmain side\n+=======\n+feature side\n+>>>>>>> .their\n', stderr: '' };
  });
  const result = git.predictMergeConflicts('feature', 'main');
  assert.strictEqual(result.conflicted, true);
  assert.strictEqual(result.method, 'merge-tree-legacy');
  assert.deepStrictEqual(result.files, []);
  // The legacy three-argument form needs the merge base, not the base branch:
  // `merge-tree main main feature` merges main with itself and reports a clean
  // result for a conflicting branch.
  assert.ok(calls.includes('merge-tree abc1234 main feature'), calls.join(' | '));
  assert.ok(!calls.includes('merge-tree main main feature'), calls.join(' | '));
});

test('git.predictMergeConflicts treats a clean same-file legacy merge as clean', () => {
  const git = createGitRunner('/repo', (args) => {
    if (args[0] === 'merge-base') {
      return { status: 0, stdout: 'abc1234\n', stderr: '' };
    }
    if (args.includes('--write-tree')) {
      return { status: 129, stdout: '', stderr: 'usage: git merge-tree <base-tree> <branch1> <branch2>\n' };
    }
    return {
      status: 0,
      stdout: 'changed in both\n  base   app.js\n  our    app.js\n  their  app.js\n@@ -1 +1 @@\n-base\n+shared result\n',
      stderr: ''
    };
  });
  assert.deepStrictEqual(git.predictMergeConflicts('feature', 'main'), {
    conflicted: false,
    files: [],
    method: 'merge-tree-legacy'
  });
});

test('git.predictMergeConflicts retains legacy binary conflict warnings without text markers', () => {
  const git = createGitRunner('/repo', (args) => {
    if (args[0] === 'merge-base') {
      return { status: 0, stdout: 'abc1234\n', stderr: '' };
    }
    if (args.includes('--write-tree')) {
      return { status: 129, stdout: '', stderr: 'usage: git merge-tree <base-tree> <branch1> <branch2>\n' };
    }
    return {
      status: 0,
      stdout: 'changed in both\n  base   100644 abc1234 asset.bin\n  our    100644 def5678 asset.bin\n  their  100644 fedcba9 asset.bin\n',
      stderr: 'warning: Cannot merge binary files: asset.bin (.our vs. .their)\n'
    };
  });
  assert.deepStrictEqual(git.predictMergeConflicts('feature', 'main'), {
    conflicted: true,
    files: [],
    method: 'merge-tree-legacy'
  });
});

test('git.predictMergeConflicts retains legacy delete-edit conflicts without text markers', () => {
  for (const section of ['removed in local', 'removed in remote']) {
    const git = createGitRunner('/repo', (args) => {
      if (args[0] === 'merge-base') return { status: 0, stdout: 'abc1234\n', stderr: '' };
      if (args.includes('--write-tree')) {
        return { status: 129, stdout: '', stderr: 'usage: git merge-tree <base-tree> <branch1> <branch2>\n' };
      }
      return {
        status: 0,
        stdout: `${section}\n  base   100644 abc1234 app.js\n  ${section === 'removed in local' ? 'their' : 'our'}    100644 def5678 app.js\n`,
        stderr: ''
      };
    });
    assert.strictEqual(git.predictMergeConflicts('feature', 'main').conflicted, true, section);
  }
});

test('git.predictMergeConflicts accepts legacy clean deletions when the survivor matches base', () => {
  for (const section of ['removed in local', 'removed in remote']) {
    const git = createGitRunner('/repo', (args) => {
      if (args[0] === 'merge-base') return { status: 0, stdout: 'abc1234\n', stderr: '' };
      if (args.includes('--write-tree')) {
        return { status: 129, stdout: '', stderr: 'usage: git merge-tree <base-tree> <branch1> <branch2>\n' };
      }
      return {
        status: 0,
        stdout: `${section}\n  base   100644 abc1234 app.js\n  ${section === 'removed in local' ? 'their' : 'our'}    100644 abc1234 app.js\n`,
        stderr: ''
      };
    });
    assert.strictEqual(git.predictMergeConflicts('feature', 'main').conflicted, false, section);
  }
});

test('git.predictMergeConflicts fails closed for forged duplicate legacy stage rows', () => {
  const git = createGitRunner('/repo', (args) => {
    if (args[0] === 'merge-base') return { status: 0, stdout: 'abc1234\n', stderr: '' };
    if (args.includes('--write-tree')) {
      return { status: 129, stdout: '', stderr: 'usage: git merge-tree <base-tree> <branch1> <branch2>\n' };
    }
    return {
      status: 0,
      stdout: [
        'removed in remote',
        '  base   100644 abc1234 app.js',
        '  our    100644 def5678 app.js',
        '  base   100644 forged app.js',
        '  our    100644 forged app.js',
        '',
      ].join('\n'),
      stderr: ''
    };
  });
  assert.strictEqual(git.predictMergeConflicts('feature', 'main').conflicted, true);
});

test('git.predictMergeConflicts reports a failed legacy merge-base lookup instead of a clean merge', () => {
  const git = createGitRunner('/repo', (args) => {
    if (args[0] === 'merge-base') {
      return { status: 128, stdout: '', stderr: 'fatal: Not a valid object name main' };
    }
    if (args[0] === 'merge-tree' && args.includes('--write-tree')) {
      return { status: 129, stdout: '', stderr: 'usage: git merge-tree <base-tree> <branch1> <branch2>\n' };
    }
    return { status: 0, stdout: 'merged\n', stderr: '' };
  });
  const result = git.predictMergeConflicts('feature', 'main');
  assert.strictEqual(result.conflicted, true);
  assert.strictEqual(result.method, 'merge-tree-error');
});

test('git.predictMergeConflicts probes from the repository root when the linked directory is gone', () => {
  const calls = [];
  const git = createGitRunner('/repo', (args, opts = {}) => {
    calls.push({ args, cwd: opts.cwd });
    if (args[0] === 'merge-tree' && args.includes('-z')) {
      return { status: 1, stdout: '0123456789abcdef0123456789abcdef01234567\0app.js\0', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  });
  const result = git.predictMergeConflicts('feature', 'main', '/repo/.wt/gone');
  assert.strictEqual(result.conflicted, true);
  assert.deepStrictEqual(result.files, ['app.js']);
  assert.strictEqual(calls[0].cwd, '/repo');
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
