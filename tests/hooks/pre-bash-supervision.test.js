/**
 * The plugin bootstrap runs the pre-Bash dispatcher in-process only when no
 * enabled hook can start a child process for the command. Blocking routes
 * (the strict-profile commit check runs git and linters) go to a supervised
 * child that the bootstrap can kill when the overall time budget runs out.
 *
 * Listed in the CLAUDE.md serial run: the deadline assertions measure time.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.join(__dirname, '..', '..');
const bootstrap = path.join(repoRoot, 'scripts', 'hooks', 'plugin-hook-bootstrap.js');
const preDispatcher = path.join(repoRoot, 'scripts', 'hooks', 'pre-bash-dispatcher.js');
const dispatcherModule = path.join(repoRoot, 'scripts', 'hooks', 'bash-hook-dispatcher.js');

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-pre-bash-supervision-'));
process.on('exit', () => fs.rmSync(SANDBOX, { recursive: true, force: true }));

// Developer settings that would change a routing or hook decision.
const SCRUBBED_ENV = [
  'ECC_HOOKS_ENABLED', 'ECC_HOOK_PROFILE', 'ECC_DISABLED_HOOKS', 'ECC_HOOK_CONFIG', 'ECC_DRY_RUN',
  'ECC_GATEGUARD', 'GATEGUARD_DISABLED', 'GATEGUARD_STATE_DIR', 'ECC_HOOK_INPUT_MAX_BYTES',
  'ECC_HOOK_INPUT_TRUNCATED_UPSTREAM', 'ECC_HOOK_DEADLINE_MS', 'ECC_AGENT_DATA_HOME',
  'QODER_PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT', 'ECC_PLUGIN_ROOT', 'NODE_OPTIONS',
];

const STALL_SECONDS = 20;
const DEADLINE_MS = 1500;
// Node startup for the bootstrap and its child, generous for loaded CI hosts.
// Still far below the stall, so passing proves the deadline cut it short.
const STARTUP_ALLOWANCE_MS = 6000;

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

// A `git` that hangs, as a commit check on a stuck repository or a slow
// filesystem would. It writes a marker first so a test can tell it ran.
function createStalledGitDir() {
  const binDir = fs.mkdtempSync(path.join(SANDBOX, 'bin-'));
  const marker = path.join(binDir, 'git-ran');
  fs.writeFileSync(path.join(binDir, 'git'), `#!/bin/sh\necho "$@" >> '${marker}'\nexec sleep ${STALL_SECONDS}\n`);
  fs.chmodSync(path.join(binDir, 'git'), 0o755);
  return { binDir, marker };
}

// Appends this process's pid to a file in every Node process it is loaded in.
function createProcessTracer() {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'trace-'));
  const log = path.join(dir, 'pids');
  const tracer = path.join(dir, 'tracer.js');
  fs.writeFileSync(tracer, `require('fs').appendFileSync(${JSON.stringify(log)}, process.pid + '\\n');\n`);
  return { nodeOptions: `--require ${JSON.stringify(tracer).slice(1, -1)}`, count: () => readLines(log).length };
}

function readLines(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

function cleanEnv(env) {
  const base = { ...process.env };
  for (const key of SCRUBBED_ENV) delete base[key];
  return {
    ...base,
    HOME: SANDBOX,
    USERPROFILE: SANDBOX,
    GATEGUARD_STATE_DIR: fs.mkdtempSync(path.join(SANDBOX, 'gateguard-')),
    ...env,
  };
}

const bashInput = command => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

// The shipped hooks.json route: plugin-hook-bootstrap.js -> pre-bash-dispatcher.js.
function runThroughBootstrap(command, env) {
  const started = Date.now();
  const result = spawnSync('node', [bootstrap, 'node', 'scripts/hooks/pre-bash-dispatcher.js'], {
    input: bashInput(command),
    encoding: 'utf8',
    cwd: SANDBOX,
    env: cleanEnv({ ...env, CLAUDE_PLUGIN_ROOT: repoRoot }),
    timeout: (STALL_SECONDS + 10) * 1000,
  });
  return { ...result, elapsedMs: Date.now() - started };
}

function runDirect(command, env) {
  return spawnSync('node', [preDispatcher], {
    input: bashInput(command), encoding: 'utf8', cwd: SANDBOX, env: cleanEnv(env), timeout: 10000,
  });
}

function strictEnvWithStalledGit(extra = {}) {
  const { binDir, marker } = createStalledGitDir();
  const env = {
    ECC_HOOK_PROFILE: 'strict',
    ECC_GATEGUARD: 'off',
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    ...extra,
  };
  return { env, marker };
}

function diagnostic(result) {
  return JSON.stringify({ status: result.status, elapsedMs: result.elapsedMs, stderr: result.stderr });
}

function routingTests() {
  const { PRE_BASH_HOOKS, preBashMayBlock } = require(dispatcherModule);
  const results = [];
  const withProfile = (profile, fn) => {
    const previous = process.env.ECC_HOOK_PROFILE;
    process.env.ECC_HOOK_PROFILE = profile;
    try { return fn(); } finally {
      if (previous === undefined) delete process.env.ECC_HOOK_PROFILE; else process.env.ECC_HOOK_PROFILE = previous;
    }
  };

  results.push(test('every pre-Bash hook declares whether it may run a child process', () => {
    for (const hook of PRE_BASH_HOOKS) {
      assert.strictEqual(typeof hook.mayRunChildProcess, 'function', hook.id);
    }
  }));

  const cases = [
    ['strict git commit runs git and linters', 'strict', bashInput('git commit -m "feat: x"'), true],
    ['standard git commit has no commit check', 'standard', bashInput('git commit -m "feat: x"'), false],
    ['strict plain command', 'strict', bashInput('ls -la'), false],
    ['strict push reminder is pure', 'strict', bashInput('git push origin main'), false],
    ['dev server runs which tmux', 'standard', bashInput('npm run dev'), process.platform !== 'win32'],
    ['unparseable payload', 'standard', '{not json', true],
    ['non-string command', 'strict', JSON.stringify({ tool_input: { command: ['git commit'] } }), true],
  ];
  for (const [label, profile, raw, expected] of cases) {
    results.push(test(`preBashMayBlock: ${label}`, () => {
      assert.strictEqual(withProfile(profile, () => preBashMayBlock(raw)), expected);
    }));
  }

  results.push(test('preBashMayBlock treats a hook without a declaration as blocking', () => {
    PRE_BASH_HOOKS.push({ id: 'pre:bash:test-undeclared', run: raw => raw });
    try {
      assert.strictEqual(withProfile('standard', () => preBashMayBlock(bashInput('ls'))), true);
    } finally {
      PRE_BASH_HOOKS.pop();
    }
  }));
  return results;
}

function stallTests() {
  const results = [];
  if (process.platform === 'win32') {
    console.log('  - skipped stalled-git tests: the stub git is a POSIX shell script');
    return results;
  }

  results.push(test('a stalled strict commit check ends within the overall time budget', () => {
    const { env, marker } = strictEnvWithStalledGit({ ECC_HOOK_DEADLINE_MS: String(Date.now() + DEADLINE_MS) });
    const result = runThroughBootstrap('git commit -m "feat: x"', env);

    assert.ok(readLines(marker).length > 0, `the commit check should have reached git: ${diagnostic(result)}`);
    assert.ok(result.elapsedMs < DEADLINE_MS + STARTUP_ALLOWANCE_MS, diagnostic(result));
    assert.strictEqual(result.status, 0, diagnostic(result));
    assert.ok(result.stderr.includes('Hook child deadline expired'), diagnostic(result));
    assert.ok(!result.stderr.includes('No staged files found'), diagnostic(result));
    assert.ok(!result.stderr.includes('PASS: All checks passed'), diagnostic(result));
  }));

  results.push(test('a commit command runs in a supervised child; a plain one stays in-process', () => {
    const commit = createProcessTracer();
    const plain = createProcessTracer();
    const deadline = String(Date.now() + DEADLINE_MS);
    runThroughBootstrap('git commit -m "feat: x"',
      strictEnvWithStalledGit({ ECC_HOOK_DEADLINE_MS: deadline, NODE_OPTIONS: commit.nodeOptions }).env);
    runThroughBootstrap('ls -la', strictEnvWithStalledGit({ NODE_OPTIONS: plain.nodeOptions }).env);

    assert.strictEqual(commit.count(), 2, 'bootstrap plus one supervised child');
    assert.strictEqual(plain.count(), 1, 'bootstrap only');
  }));

  const denyCases = [
    ['in-process push deny', 'git push --no-verify origin main', 1],
    ['supervised commit deny', 'git commit --no-verify -m "feat: x"', 2],
  ];
  for (const [label, command, expectedProcesses] of denyCases) {
    results.push(test(`with git stalled, an ordinary deny still reaches the caller: ${label}`, () => {
      const tracer = createProcessTracer();
      const { env, marker } = strictEnvWithStalledGit({ NODE_OPTIONS: tracer.nodeOptions });
      const viaBootstrap = runThroughBootstrap(command, env);
      const direct = runDirect(command, strictEnvWithStalledGit().env);

      assert.strictEqual(viaBootstrap.status, 2, diagnostic(viaBootstrap));
      assert.strictEqual(viaBootstrap.status, direct.status, diagnostic(viaBootstrap));
      assert.strictEqual(viaBootstrap.stdout, direct.stdout);
      assert.ok(viaBootstrap.stderr.includes('--no-verify'), diagnostic(viaBootstrap));
      assert.deepStrictEqual(readLines(marker), [], 'the deny must come before any git call');
      assert.strictEqual(tracer.count(), expectedProcesses);
    }));
  }
  return results;
}

function runTests() {
  console.log('\n=== Testing pre-Bash in-process supervision ===\n');
  const results = [...routingTests(), ...stallTests()];
  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
