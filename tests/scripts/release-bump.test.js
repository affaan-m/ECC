/**
 * Behavioral test for the version-bump half of scripts/release.sh.
 *
 * release.test.js and release-heading.test.js read release.sh as text or run
 * one embedded helper, so a bump that stops halfway, or one that misses a
 * manifest added after the script was last touched, still passes them. This
 * file runs every line of release.sh before its verification step, on a
 * throwaway copy of the repository, then holds the result to the same checks
 * the release relies on. Nothing here commits, tags or pushes: the run stops
 * before the script's first git write.
 *
 * Runs standalone: node tests/scripts/release-bump.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveWindowsBashCandidates } = require('../../scripts/lib/windows-bash');

const repoRoot = path.join(__dirname, '..', '..');
const source = fs.readFileSync(path.join(repoRoot, 'scripts', 'release.sh'), 'utf8');
const VERIFY_MARKER = '# Verify the bumped release surface';
// Generous: the bump rebuilds pi/core and rewrites two lockfiles.
const CHILD_TIMEOUT_MS = 180000;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return Object.assign(env, extra);
}

function run(command, args, cwd, env = cleanEnv()) {
  const result = spawnSync(command, args, {
    cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: CHILD_TIMEOUT_MS,
  });
  if (result.error) throw result.error;
  return result;
}

function mustRun(command, args, cwd, env) {
  const result = run(command, args, cwd, env);
  assert.strictEqual(result.status, 0, `${command} ${args.join(' ')} failed\n${result.stdout}\n${result.stderr}`);
  return result;
}

function nextMinor(version) {
  const match = /^(\d+)\.(\d+)\.\d+/.exec(version);
  assert.ok(match, `package.json version ${version} is not semver`);
  return `${match[1]}.${Number(match[2]) + 1}.0`;
}

/** Copy every tracked file (as it is in the working tree) into a fresh git repo on main. */
function copyRepo(target, scratch) {
  const hooks = path.join(scratch, 'hooks');
  const globalConfig = path.join(scratch, 'gitconfig');
  fs.mkdirSync(hooks);
  fs.writeFileSync(globalConfig, '');
  const listed = mustRun('git', ['ls-files', '-z'], repoRoot).stdout.split('\0').filter(Boolean);
  for (const file of listed) {
    const from = path.join(repoRoot, file);
    if (!fs.existsSync(from)) continue;
    const to = path.join(target, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  // A developer's global hooks (core.hooksPath) must not run in the copy.
  const env = cleanEnv({
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_AUTHOR_NAME: 'release-bump-test',
    GIT_AUTHOR_EMAIL: 'release-bump-test@example.invalid',
    GIT_COMMITTER_NAME: 'release-bump-test',
    GIT_COMMITTER_EMAIL: 'release-bump-test@example.invalid',
  });
  mustRun('git', ['init', '-q', '-b', 'main'], target, env);
  // Borrow this checkout's objects so the copy resolves the same history: the
  // manifest test reads files at the commit the Grok marketplace pins.
  const commonDir = mustRun('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], repoRoot).stdout.trim();
  fs.writeFileSync(
    path.join(target, '.git', 'objects', 'info', 'alternates'),
    `${path.join(commonDir, 'objects').replace(/\\/g, '/')}\n`
  );
  mustRun('git', ['config', 'core.hooksPath', hooks], target, env);
  mustRun('git', ['config', 'core.autocrlf', 'false'], target, env);
  // -f: some tracked files (.opencode/package-lock.json) match .gitignore.
  mustRun('git', ['add', '-A', '-f'], target, env);
  mustRun('git', ['commit', '-q', '--no-gpg-sign', '-m', 'fixture'], target, env);
  return env;
}

/** Top-level "version" of every tracked JSON file that still says `version`. */
function jsonFilesAtVersion(root, version, env) {
  const files = mustRun('git', ['ls-files', '-z', '--', '*.json'], root, env).stdout.split('\0').filter(Boolean);
  return files.filter(file => {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    } catch {
      return false;
    }
    return parsed && typeof parsed === 'object' && parsed.version === version;
  });
}

function findBash() {
  const candidates = resolveWindowsBashCandidates(['bash']);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim() === 'ok') return candidate;
  }
  return null;
}

function runTests() {
  console.log('\n=== Testing release.sh version bump on a repository copy ===\n');

  const bash = findBash();
  if (!bash) {
    // Every CI runner has bash; a lookup that breaks there must not pass quietly.
    if (process.env.CI) {
      console.log('  ✗ no usable bash on PATH in CI');
      console.log('\nResults: Passed: 0, Failed: 1');
      process.exit(1);
    }
    console.log('  - skipped: no usable bash on PATH');
    console.log('\nResults: Passed: 0, Failed: 0');
    process.exit(0);
  }

  const markerIndex = source.indexOf(VERIFY_MARKER);
  const oldVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
  const newVersion = nextMinor(oldVersion);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-release-bump-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-release-bump-git-'));
  let passed = 0;
  let failed = 0;
  let bump = null;
  const dateBeforeBump = new Date().toISOString().slice(0, 10);

  try {
    if (test('release.sh keeps its verification marker after the bump steps', () => {
      assert.ok(markerIndex > 0, `release.sh should contain "${VERIFY_MARKER}"`);
      assert.ok(markerIndex < source.indexOf('\ngit add '), 'verification should start before the first git write');
    })) passed++; else failed++;

    const env = copyRepo(root, scratch);
    // The tracked-file fixture has no install step, so resolve dependencies
    // from the tested checkout while keeping all repository writes isolated.
    env.NODE_PATH = [path.join(repoRoot, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    // A file, not `bash -c`: Windows argument quoting mangles a long program.
    const bumpScript = path.join(scratch, 'release-bump.sh');
    fs.writeFileSync(bumpScript, source.slice(0, markerIndex).replace(/\r\n/g, '\n'));

    if (test(`every bump step in release.sh succeeds (${oldVersion} -> ${newVersion})`, () => {
      bump = run(bash, [bumpScript, newVersion], root, env);
      assert.strictEqual(bump.status, 0, `release.sh bump stopped:\n${bump.stdout}\n${bump.stderr}`);
    })) passed++; else failed++;

    if (test('the bumped copy passes tests/plugin-manifest.test.js', () => {
      assert.ok(bump && bump.status === 0, 'bump did not complete');
      const manifest = run(process.execPath, ['tests/plugin-manifest.test.js'], root, env);
      const failures = (manifest.stdout.match(/^\s*✗ .*$/gm) || []).join('\n');
      assert.strictEqual(manifest.status, 0, `plugin-manifest.test.js failed after the bump:\n${failures || manifest.stdout.slice(-2000)}`);
    })) passed++; else failed++;

    if (test('the root README current-release line matches the bumped version and date', () => {
      assert.ok(bump && bump.status === 0, 'bump did not complete');
      const line = fs.readFileSync(path.join(root, 'README.md'), 'utf8').split('\n')
        .find(value => value.startsWith('Current release:'));
      assert.ok(line && line.startsWith(`Current release: **${newVersion}** (`), line);
      assert.match(line, /\(\d{4}-\d{2}-\d{2}\)\./);
      const date = line.match(/\((\d{4}-\d{2}-\d{2})\)\./)[1];
      assert.ok(date >= dateBeforeBump && date <= new Date().toISOString().slice(0, 10), line);
    })) passed++; else failed++;

    if (test('the bumped copy passes scripts/build-pi-core.js --check', () => {
      assert.ok(bump && bump.status === 0, 'bump did not complete');
      const check = run(process.execPath, ['scripts/build-pi-core.js', '--check'], root, env);
      assert.strictEqual(check.status, 0, `pi/core drifted after the bump:\n${check.stdout}\n${check.stderr}`);
    })) passed++; else failed++;

    if (test('the release commit stages every file the bump changed', () => {
      assert.ok(bump && bump.status === 0, 'bump did not complete');
      const lfSource = source.replace(/\r\n/g, '\n');
      const addLine = lfSource.match(/^git add (.+)$/m);
      assert.ok(addLine, 'release.sh should stage the release commit with one git add line');
      // Expand the git add arguments with release.sh's own path assignments.
      const assignments = lfSource.match(/^[A-Z][A-Z0-9_]*="[^"]*"$/gm) || [];
      const listScript = path.join(scratch, 'release-staged.sh');
      fs.writeFileSync(listScript, `set -eu\n${assignments.join('\n')}\nprintf '%s\\n' ${addLine[1]}\n`);
      const staged = mustRun(bash, [listScript], root, env).stdout.split('\n').filter(Boolean);
      const changed = mustRun('git', ['status', '--porcelain', '--untracked-files=all'], root, env).stdout
        .split('\n').filter(Boolean).map(line => line.slice(3));
      assert.ok(changed.length > 0, 'the bump should change files');
      const unstaged = changed.filter(file => !staged.some(entry => file === entry || file.startsWith(`${entry}/`)));
      assert.deepStrictEqual(unstaged, [], 'release.sh changes files its release commit would leave out');
    })) passed++; else failed++;

    if (test('no tracked JSON manifest keeps the old version', () => {
      assert.ok(bump && bump.status === 0, 'bump did not complete');
      assert.deepStrictEqual(jsonFilesAtVersion(root, oldVersion, env), []);
    })) passed++; else failed++;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
