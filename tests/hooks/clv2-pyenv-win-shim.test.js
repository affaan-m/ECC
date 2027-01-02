/**
 * Tests for observe.sh running the interpreter behind a pyenv-win shim instead
 * of the shim itself.
 *
 * pyenv-win puts shims named python3/python in <root>/shims. Under Git Bash
 * the shim is a shell script that runs `pyenv exec`, a batch file, and cmd.exe
 * cuts an argument at its first newline. Every `python -c` in observe.sh
 * passes a multi-line program, so through the shim each call fails with
 * "IndentationError: unexpected indent". observe.sh therefore runs
 * <root>/versions/<version>/python.exe, with the version read from the first
 * line of <root>/version.
 *
 * Stand-in shims and interpreters are shell scripts that log which one ran and
 * the CLV2_PYTHON_CMD observe.sh exported for detect-project.sh. They answer
 * observe.sh's first Python call with an agent id, so the hook exits right
 * after it and nothing else runs.
 *
 * Run with: node tests/hooks/clv2-pyenv-win-shim.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const observeShPath = path.join(repoRoot, 'skills', 'continuous-learning-v2', 'hooks', 'observe.sh');

const probe = spawnSync('bash', ['-c', 'printf "%s" "$OSTYPE"'], { encoding: 'utf8' });
if (probe.status !== 0 || (process.platform === 'win32' && !/^(msys|cygwin)/.test(probe.stdout || ''))) {
  console.log('Skipping CLv2 pyenv-win shim tests: no POSIX bash on PATH\n');
  process.exit(0);
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    failed++;
  }
}

// Converts the Windows paths Node hands over into POSIX paths, wraps the few
// system tools observe.sh needs before it exits in one dir, and runs observe.sh
// with only that dir and the test's dirs on PATH, so no real Python is found.
const DRIVER = `
conv() { case "$OSTYPE" in msys*|cygwin*) cygpath -u "$1" ;; *) printf '%s\\n' "$1" ;; esac; }
tools="$(conv "$T_TOOLS")"
for t in cat dirname basename sed mkdir git; do
  printf '#!/bin/sh\\nexec "%s" "$@"\\n' "$(command -v "$t")" > "$tools/$t"
  chmod +x "$tools/$t"
done
new_path=""
IFS='|' read -ra parts <<< "$T_PATH"
for p in "\${parts[@]}"; do new_path="\${new_path:+$new_path:}$(conv "$p")"; done
target="$(conv "$T_TARGET")"
export CLV2_HOMUNCULUS_DIR="$(conv "$T_HOME")"
export T_LOG="$(conv "$T_LOG")"
PATH="$new_path:$tools"
printf '%s' "$T_INPUT" | "$BASH" "$target" post
`;

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-clv2-pyenv-win-'));
  const pyenv = path.join(root, 'User Home', '.pyenv', 'pyenv-win');
  const dirs = {
    root,
    pyenv,
    shims: path.join(pyenv, 'shims'),
    regular: path.join(root, 'regular'),
    tools: path.join(root, 'tools'),
    home: path.join(root, 'homunculus'),
    log: path.join(root, 'calls.log')
  };
  for (const dir of [dirs.shims, dirs.regular, dirs.tools, dirs.home]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dirs;
}

function writePython(dir, name, label) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, name),
    `#!/bin/sh\necho "${label}|$CLV2_PYTHON_CMD" >> "$T_LOG"\ncase "$2" in *agent_id*) printf 'stand-in-subagent\\nfalse\\n.' ;; esac\n`,
    { mode: 0o755 }
  );
}

function installVersion(dirs, version, { versionFile = `${version}\n` } = {}) {
  writePython(path.join(dirs.pyenv, 'versions', version), 'python.exe', `interpreter-${version}`);
  fs.writeFileSync(path.join(dirs.pyenv, 'version'), versionFile);
}

function run(dirs, pathDirs, env = {}) {
  const baseEnv = { ...process.env };
  for (const key of ['CLV2_PYTHON_CMD', 'CLV2_CONFIG', 'CLV2_NO_PROJECT', 'CLAUDE_PROJECT_DIR', 'ECC_HOOK_PROFILE', 'ECC_SKIP_OBSERVE', 'PYTHON_MANAGER_DEFAULT', 'LOCALAPPDATA']) {
    delete baseEnv[key];
  }
  const result = spawnSync('bash', ['-c', DRIVER], {
    encoding: 'utf8',
    env: {
      ...baseEnv,
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      T_INPUT: JSON.stringify({ cwd: '' }),
      ...env,
      T_PATH: pathDirs.join('|'),
      T_TOOLS: dirs.tools,
      T_TARGET: observeShPath,
      T_HOME: dirs.home,
      T_LOG: dirs.log
    }
  });
  assert.strictEqual(result.status, 0, `observe.sh failed: ${result.stderr}`);
  return fs.existsSync(dirs.log)
    ? fs.readFileSync(dirs.log, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split('|'))
    : [];
}

function withTree(fn) {
  const dirs = makeTree();
  try {
    fn(dirs);
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
}

console.log('\n=== Testing CLv2 pyenv-win shim ===\n');

test('runs the interpreter behind a pyenv-win python3 shim', () => withTree(dirs => {
  writePython(dirs.shims, 'python3', 'shim');
  installVersion(dirs, '3.11.9');
  const calls = run(dirs, [dirs.shims]);
  assert.deepStrictEqual(calls.map(c => c[0]), ['interpreter-3.11.9']);
  assert.ok(/\/pyenv-win\/versions\/3\.11\.9\/python\.exe$/.test(calls[0][1]),
    `CLV2_PYTHON_CMD passed to detect-project.sh should be the interpreter, got ${calls[0][1]}`);
}));

test('runs the interpreter behind a pyenv-win python shim when python3 is absent', () => withTree(dirs => {
  writePython(dirs.shims, 'python', 'shim');
  installVersion(dirs, '3.12.0');
  assert.deepStrictEqual(run(dirs, [dirs.shims]).map(c => c[0]), ['interpreter-3.12.0']);
}));

// pyenv-win writes the version file with CRLF line endings, and lists every
// global version on its own line; the first one is the default.
test('reads the first line of a CRLF version file', () => withTree(dirs => {
  writePython(dirs.shims, 'python3', 'shim');
  installVersion(dirs, '3.12.0');
  installVersion(dirs, '3.11.9', { versionFile: '3.11.9\r\n3.12.0\r\n' });
  assert.deepStrictEqual(run(dirs, [dirs.shims]).map(c => c[0]), ['interpreter-3.11.9']);
}));

// Windows and macOS filesystems ignore case, so a PATH entry spelled in another
// case names the same shims directory there. On a case-sensitive filesystem it
// would be another directory, so the case only runs where case is ignored.
test('matches a pyenv-win shims directory spelled in another case', () => withTree(dirs => {
  const other = path.join(dirs.root, 'User Home', '.pyenv', 'Pyenv-Win', 'Shims');
  if (!fs.existsSync(other)) {
    console.log('    (skipped: temp filesystem is case-sensitive)');
    return;
  }
  writePython(dirs.shims, 'python3', 'shim');
  installVersion(dirs, '3.11.9');
  assert.deepStrictEqual(run(dirs, [other]).map(c => c[0]), ['interpreter-3.11.9']);
}));

test('prefers a regular python over a python3 shim with no interpreter behind it', () => withTree(dirs => {
  writePython(dirs.shims, 'python3', 'shim');
  writePython(dirs.regular, 'python', 'regular');
  assert.deepStrictEqual(run(dirs, [dirs.shims, dirs.regular]), [['regular', 'python']]);
}));

test('keeps the shim when it is the only Python and its interpreter is not found', () => withTree(dirs => {
  writePython(dirs.shims, 'python3', 'shim');
  fs.writeFileSync(path.join(dirs.pyenv, 'version'), '3.9.0\n');
  assert.deepStrictEqual(run(dirs, [dirs.shims]), [['shim', 'python3']]);
}));

test('does not follow a version file that names a path', () => withTree(dirs => {
  writePython(dirs.shims, 'python3', 'shim');
  writePython(path.join(dirs.root, 'elsewhere'), 'python.exe', 'elsewhere');
  fs.writeFileSync(path.join(dirs.pyenv, 'version'), '../../../elsewhere\n');
  assert.deepStrictEqual(run(dirs, [dirs.shims]).map(c => c[0]), ['shim']);
}));

test('leaves a python3 outside pyenv-win alone', () => withTree(dirs => {
  writePython(dirs.regular, 'python3', 'regular');
  writePython(dirs.shims, 'python3', 'shim');
  installVersion(dirs, '3.11.9');
  assert.deepStrictEqual(run(dirs, [dirs.regular, dirs.shims]), [['regular', 'python3']]);
}));

test('an explicit CLV2_PYTHON_CMD still wins over the interpreter', () => withTree(dirs => {
  writePython(dirs.shims, 'python3', 'shim');
  installVersion(dirs, '3.11.9');
  assert.deepStrictEqual(run(dirs, [dirs.shims], { CLV2_PYTHON_CMD: 'python3' }), [['shim', 'python3']]);
}));

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
