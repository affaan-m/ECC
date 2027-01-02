'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');

// Thin, injectable git command layer. All git interaction in the lifecycle
// service goes through a runner so tests can feed canned output without a real
// repository. The default runner shells out with spawnSync.
// Git env vars that, if inherited (e.g. when this service runs inside a git
// hook), would override the -C/cwd target and point git at the host repo.
const INHERITED_GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

function hermeticGitEnv() {
  const env = { ...process.env };
  for (const key of INHERITED_GIT_ENV) {
    delete env[key];
  }
  return env;
}

function defaultRunImpl(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: options.cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    env: hermeticGitEnv()
  });

  return {
    status: typeof result.status === 'number' ? result.status : 1,
    stdout: result.stdout || '',
    stderr: result.stderr || (result.error ? result.error.message : '')
  };
}

function isDirectory(targetPath) {
  try {
    return Boolean(targetPath) && fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

// Only a path that is confirmed gone counts as missing; one that cannot be
// checked (a parent folder without access, for example) may still hold work.
function isMissing(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return false;
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
  }
}

// `git merge-tree --write-tree --name-only -z` writes the tree OID, then each
// conflicted path, then an empty record before its messages. Records are kept
// verbatim: a path is a filename, not a pattern, so 40- and 64-character hex
// names and names holding tabs or newlines come back exactly as git wrote them.
function parseModernConflictFiles(stdout) {
  const records = String(stdout || '').split('\0');
  const files = [];
  for (let i = 1; i < records.length; i += 1) {
    if (records[i] === '') {
      break;
    }
    files.push(records[i]);
  }
  return files;
}

function legacyDeletionConflict(output) {
  for (const match of String(output || '').matchAll(/^removed in (?:local|remote)\n((?: {2}.+\n?)+)/gm)) {
    const entries = new Map();
    for (const [line] of match[1].matchAll(/[^\n]+/g)) {
      const parsed = /^ {2}(base|our|their)\s+(.+)$/.exec(line);
      if (!parsed) return true;
      const [, stage, entry] = parsed;
      if (entries.has(stage)) return true;
      entries.set(stage, entry);
    }
    const base = entries.get('base');
    const survivors = ['our', 'their'].filter(stage => entries.has(stage));
    if (survivors.length !== 1) return true;
    const surviving = entries.get(survivors[0]);
    if (!base || !surviving || base !== surviving) return true;
  }
  return false;
}

function createGitRunner(repoRoot, runImpl = defaultRunImpl) {
  function run(args) {
    return runImpl(args, { cwd: repoRoot });
  }

  function succeeds(args) {
    return run(args).status === 0;
  }

  function stdoutOf(args) {
    const result = run(args);
    return result.status === 0 ? (result.stdout || '').trim() : '';
  }

  return {
    repoRoot,
    run,
    succeeds,

    isGitRepo() {
      return succeeds(['rev-parse', '--is-inside-work-tree']);
    },

    branchExists(branch) {
      return succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    },

    // Short revision names can resolve to tags before branches. Pin the base
    // once per report, keeping explicit refs and other revision expressions usable.
    resolveBase(base) {
      if (base.startsWith('refs/')) return base;
      return stdoutOf(['show-ref', '--verify', '--hash', `refs/heads/${base}`]) ||
        stdoutOf(['show-ref', '--verify', '--hash', `refs/remotes/${base}`]) || base;
    },

    // Git 2.36+ NUL-delimited porcelain preserves whitespace within paths.
    listWorktrees() {
      const result = run(['worktree', 'list', '--porcelain', '-z']);
      if (result.status !== 0) {
        const reason = (result.stderr || '').trim() || `git exited with status ${result.status}`;
        throw new Error(`Unable to list worktrees safely (Git 2.36+ required): ${reason}`);
      }

      const worktrees = [];
      let current = null;

      for (const line of (result.stdout || '').split('\0')) {
        if (line.startsWith('worktree ')) {
          if (current) {
            worktrees.push(current);
          }
          current = {
            path: line.slice('worktree '.length),
            branch: null,
            head: null,
            detached: false,
            bare: false,
            locked: false,
            isMain: worktrees.length === 0
          };
        } else if (current && line.startsWith('branch ')) {
          current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim();
        } else if (current && line.startsWith('HEAD ')) {
          current.head = line.slice('HEAD '.length).trim();
        } else if (current && line === 'detached') {
          current.detached = true;
        } else if (current && line === 'bare') {
          current.bare = true;
        } else if (current && (line === 'locked' || line.startsWith('locked '))) {
          current.locked = true;
        }
      }

      if (current) {
        worktrees.push(current);
      }

      return worktrees;
    },

    // Uncommitted changes in a worktree (status --porcelain over its own path).
    // When git cannot read a worktree, count it as dirty unless it is gone: a
    // cleanup plan must not call it safe to remove.
    isDirty(worktreePath) {
      const result = runImpl(['status', '--porcelain', '--untracked-files=normal'], { cwd: worktreePath });
      return result.status === 0 ? (result.stdout || '').trim().length > 0 : !isMissing(worktreePath);
    },

    // Commits a branch is ahead of / behind its base. Returns null if either
    // ref is missing (e.g. branch already merged-and-deleted).
    aheadBehind(branch, baseBranch) {
      const out = stdoutOf(['rev-list', '--left-right', '--count', `${baseBranch}...${branch}`]);
      const match = out.match(/^(\d+)\s+(\d+)$/);
      if (!match) {
        return null;
      }
      return { behind: Number(match[1]), ahead: Number(match[2]) };
    },

    headMatches(worktreePath, expectedHead, branch) {
      if (!expectedHead) return false;
      const result = runImpl(['rev-parse', '--verify', 'HEAD'], { cwd: worktreePath });
      if (result.status === 0) return (result.stdout || '').trim() === expectedHead;
      if (!branch || !isMissing(worktreePath)) return false;
      return stdoutOf(['rev-parse', '--verify', `refs/heads/${branch}`]) === expectedHead;
    },

    // Last commit time (epoch ms) on a branch.
    lastCommitMs(branch) {
      const out = stdoutOf(['log', '-1', '--format=%ct', branch]);
      const seconds = Number(out);
      return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
    },

    // Predict merge conflicts WITHOUT touching the working tree using
    // `git merge-tree`. Prefers the modern --write-tree form (Git 2.38+),
    // which exits non-zero and lists conflicted paths on conflict.
    predictMergeConflicts(branch, baseBranch, cwd = repoRoot) {
      // merge-tree reads only refs, so an unavailable linked worktree
      // directory falls back to the repository root instead of failing the
      // probe. A probe that cannot run is reported, never read as a clean merge.
      const probeCwd = isDirectory(cwd) ? cwd : repoRoot;
      const modern = runImpl(['merge-tree', '--write-tree', '--name-only', '-z', baseBranch, branch], { cwd: probeCwd });
      if (modern.status === 0) {
        return { conflicted: false, files: [], method: 'merge-tree' };
      }

      // Non-zero with parseable output => real conflict (modern form).
      if (modern.status === 1 && modern.stdout && /\S/.test(modern.stdout)) {
        return {
          conflicted: true,
          files: parseModernConflictFiles(modern.stdout),
          method: 'merge-tree'
        };
      }

      // Fallback to the legacy form only when this Git has no --write-tree.
      // Any other failure (for example "refusing to merge unrelated histories")
      // is a probe that could not run, never a clean merge.
      const modernUnsupported = modern.status === 129
        || /unknown option|unknown switch|usage:/i.test(modern.stderr || '');
      if (!modernUnsupported) {
        return { conflicted: true, files: [], method: 'merge-tree-error' };
      }

      // Legacy form (Git 2.36/2.37): `merge-tree <base> <branch1> <branch2>`
      // takes the merge base as its first argument. Passing the base branch
      // twice merges it with itself and always reports a clean result, so ask
      // git for the real merge base first.
      const mergeBase = runImpl(['merge-base', baseBranch, branch], { cwd: probeCwd });
      const mergeBaseSha = String(mergeBase.stdout || '').trim();
      if (mergeBase.status !== 0 || !mergeBaseSha) {
        return { conflicted: true, files: [], method: 'merge-tree-error' };
      }
      const legacy = runImpl(['merge-tree', mergeBaseSha, baseBranch, branch], { cwd: probeCwd });
      if (legacy.status !== 0) {
        return { conflicted: true, files: [], method: 'merge-tree-error' };
      }
      const hasMarkers = /^<{7}|^={7}|^>{7}/m.test(legacy.stdout || '')
        || /\+<{7}/m.test(legacy.stdout || '')
        || legacyDeletionConflict(legacy.stdout)
        || /Cannot merge binary files:/m.test(legacy.stderr || '');
      return { conflicted: hasMarkers, files: [], method: 'merge-tree-legacy' };
    }
  };
}

module.exports = {
  createGitRunner,
  defaultRunImpl
};
