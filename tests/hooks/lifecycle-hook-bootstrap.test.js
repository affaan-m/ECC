/**
 * Direct subprocess tests for scripts/hooks/lifecycle-hook-bootstrap.js.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LIFECYCLE_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'lifecycle-hook-bootstrap.js');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-hook-bootstrap-'));
}

function killRecordedProcess(pidFile) {
  if (!fs.existsSync(pidFile)) return;
  try {
    process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function cleanup(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function writeFile(root, relativePath, content) {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function runLifecycle(args = [], options = {}) {
  return spawnSync(process.execPath, [LIFECYCLE_SCRIPT, ...args], {
    input: options.input || '',
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: options.root || '',
      ECC_PLUGIN_ROOT: '',
      ECC_HOOK_DEADLINE_MS: '',
      ECC_HOOK_INPUT_MAX_BYTES: '',
      ECC_HOOK_INPUT_TRUNCATED_UPSTREAM: '',
      NODE_OPTIONS: '',
      ...(options.env || {}),
    },
    cwd: options.cwd || process.cwd(),
    timeout: 20000,
  });
}

function spawnDiagnostic(result) {
  return JSON.stringify({ status: result.status, signal: result.signal,
    error: result.error?.code || null, stderr: result.stderr });
}

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    return true;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function runTests() {
  console.log('\n=== Testing lifecycle-hook-bootstrap.js ===\n');

  let passed = 0;
  let failed = 0;

  if (test('lifecycle bootstrap runs the Canvas hook in-process instead of spawning a second node', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = async (hookId, relScriptPath, profilesCsv, input) => ({
  stdout: JSON.stringify({
    pid: process.pid, hookId, relScriptPath, profilesCsv, raw: input.raw,
    claudeRoot: process.env.CLAUDE_PLUGIN_ROOT, eccRoot: process.env.ECC_PLUGIN_ROOT,
    deadline: Number(process.env.ECC_HOOK_DEADLINE_MS),
  }),
  exitCode: 2,
});
`);
      const before = Date.now();
      const result = runLifecycle(['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'standard', '30000'], { root, input: 'payload' });
      const after = Date.now();
      const parsed = JSON.parse(result.stdout);

      assert.strictEqual(result.status, 2, result.stderr);
      assert.strictEqual(parsed.pid, result.pid, 'run-with-flags ran in a child process');
      assert.deepStrictEqual(
        [parsed.hookId, parsed.relScriptPath, parsed.profilesCsv, parsed.raw],
        ['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'standard', 'payload']
      );
      assert.strictEqual(path.resolve(parsed.claudeRoot), path.resolve(root));
      assert.strictEqual(path.resolve(parsed.eccRoot), path.resolve(root));
      assert.ok(parsed.deadline >= before + 30000 && parsed.deadline <= after + 30000, `deadline ${parsed.deadline}`);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap sets the input env before loading run-with-flags and forwards truncation', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
const loadMax = process.env.ECC_HOOK_INPUT_MAX_BYTES;
const loadTruncated = process.env.ECC_HOOK_INPUT_TRUNCATED_UPSTREAM;
module.exports.runHook = async (hookId, relScriptPath, profilesCsv, input) => ({
  stdout: JSON.stringify({ loadMax, loadTruncated, truncated: input.truncated,
    hookEventName: input.hookContext.hookEventName, rawLength: input.raw.length }),
  exitCode: 0,
});
`);
      const payload = JSON.stringify({ hook_event_name: 'Stop', padding: 'x'.repeat(400) });
      const result = runLifecycle(['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'standard', '30000'], {
        root, input: payload, env: { ECC_HOOK_INPUT_MAX_BYTES: '64' },
      });
      const parsed = JSON.parse(result.stdout);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(
        [parsed.loadMax, parsed.loadTruncated, parsed.truncated, parsed.hookEventName],
        ['64', '1', true, 'Stop']
      );
      assert.ok(parsed.rawLength <= 64, `raw length ${parsed.rawLength}`);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap still drops stdout that only echoes the hook input', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = async (hookId, relScriptPath, profilesCsv, input) => ({ stdout: input.raw, exitCode: 0 });
`);
      const result = runLifecycle(['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'standard', '30000'], { root, input: '{"a":1}' });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, '');
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap reports a throwing runner as a failed lifecycle runner', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = async () => { throw new Error('boom'); };
`);
      const result = runLifecycle(['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'standard', '30000'], { root, input: 'payload' });
      assert.strictEqual(result.status, 1, result.stderr);
      assert.strictEqual(result.stdout, '');
      assert.ok(result.stderr.includes('[Hook] lifecycle runner failed for stop:plan-canvas-pending: boom'), result.stderr);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap stops a synchronously stalled runner', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
`);
      const started = Date.now();
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '1000'], { root, input: 'payload' });
      const elapsed = Date.now() - started;
      assert.strictEqual(result.status, 1, spawnDiagnostic(result));
      assert.ok(elapsed < 6000, `took ${elapsed} ms`);
      assert.ok(result.stderr.includes('[Hook] lifecycle runner failed for stop:test: timed out after 1000 ms'), result.stderr);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap fails at once when startup has already used the whole budget', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = () => new Promise(() => { setInterval(() => {}, 1000); });
`);
      const clock = writeFile(root, 'fast-clock.js', `
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + (skew += 9000);
`);
      const started = Date.now();
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '8000'], {
        root,
        input: 'payload',
        env: { NODE_OPTIONS: `--require "${clock.replace(/\\/g, '/')}"` }
      });
      const elapsed = Date.now() - started;
      assert.strictEqual(result.status, 1, spawnDiagnostic(result));
      assert.ok(elapsed < 5000, `took ${elapsed} ms`);
      assert.ok(result.stderr.includes('[Hook] lifecycle runner failed for stop:test: timed out after 8000 ms'), result.stderr);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle command budgets fit their host timeouts, except the optional session summary', () => {
    const { hooks } = require('../../hooks/hooks.json');
    let checked = 0;
    for (const event of ['Stop', 'SessionEnd']) {
      for (const entry of hooks[event].flatMap(group => group.hooks)) {
        if (!entry.command?.includes('lifecycle-hook-bootstrap.js') || !entry.timeout) continue;
        if (entry.command.includes(' stop:session-end ')) continue;
        const budget = Number(entry.command.trim().split(/\s+/).at(-1));
        assert.ok(Number.isSafeInteger(budget) && budget > 0 && budget <= entry.timeout * 1000,
          `${event} internal budget ${budget} exceeds ${entry.timeout}s host timeout`);
        checked++;
      }
    }
    assert.ok(checked > 0, 'expected lifecycle commands with explicit host timeouts');
  })) passed++; else failed++;

  if (test('lifecycle bootstrap ignores an expired inherited deadline and ends the child before an earlier live one', () => {
    const root = createTempDir();
    try {
      writeFile(root, 'scripts/hooks/run-with-flags.js', 'process.stdout.write(process.env.ECC_HOOK_DEADLINE_MS);');
      const args = ['stop:test', 'scripts/hooks/noop.js', 'standard', '15000'];
      const before = Date.now();
      const stale = runLifecycle(args, { root, input: '{}', env: { ECC_HOOK_DEADLINE_MS: String(before - 500) } });
      assert.strictEqual(stale.status, 0, spawnDiagnostic(stale));
      assert.ok(Number(stale.stdout) >= before + 14500, stale.stdout);

      const live = Date.now() + 10000;
      const inherited = runLifecycle(args, { root, input: '{}', env: { ECC_HOOK_DEADLINE_MS: String(live) } });
      assert.strictEqual(inherited.status, 0, spawnDiagnostic(inherited));
      assert.strictEqual(Number(inherited.stdout), live - 500);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('a stalled Git stays within the lifecycle budget and leaves Canvas feedback deliverable', () => {
    const root = path.join(__dirname, '..', '..');
    const dir = createTempDir();
    const pidFile = path.join(dir, 'git.pid');
    try {
      const stall = writeFile(dir, 'stall-git.js', `
if (process.env.ECC_TEST_GIT || /^git\\.exe$/i.test(require('path').basename(process.execPath))) {
  require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000);
  process.exit(1);
}
`);
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      if (process.platform === 'win32') {
        fs.copyFileSync(process.execPath, path.join(bin, 'git.exe'));
      } else {
        fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nECC_TEST_GIT=1 exec "${process.execPath}" "${stall}"\n`, { mode: 0o755 });
      }
      const key = 'abcdef012345';
      const feedback = [{ kind: 'chat', text: 'queued feedback' }];
      const sessionsFile = writeFile(dir, path.join('canvas', 'sessions.json'), JSON.stringify({
        sessions: {
          [key]: {
            key, file: path.join(dir, 'plan.md'), mode: 'plan', status: 'feedback',
            updatedAt: '2026-01-01T00:00:00.000Z', pendingFeedback: feedback,
          },
        },
      }));
      const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') || 'PATH';
      const env = {
        [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}`,
        HOME: dir, USERPROFILE: dir, CLAUDE_PROJECT_DIR: '', CLV2_HOMUNCULUS_DIR: path.join(dir, 'homunculus'),
        ECC_PLAN_CANVAS_STATE_DIR: path.join(dir, 'canvas'), ECC_HOOK_PROFILE: 'standard', ECC_DISABLED_HOOKS: '',
        NODE_OPTIONS: `--require "${stall.replace(/\\/g, '/')}"`,
      };
      const runReal = (hookId, script, event, budget) => runLifecycle(
        [hookId, `scripts/hooks/${script}`, 'minimal,standard,strict', budget],
        { root, cwd: dir, env, input: JSON.stringify({ hook_event_name: event, session_id: 'stalled-git', cwd: dir }) }
      );
      const readQueue = () => JSON.parse(fs.readFileSync(sessionsFile, 'utf8')).sessions[key].pendingFeedback;

      const started = Date.now();
      const end = runReal('session:end:marker', 'session-end-marker.js', 'SessionEnd', '4000');
      const elapsed = Date.now() - started;
      assert.ok(fs.existsSync(pidFile), `the fixture never reached Git: ${spawnDiagnostic(end)}`);
      assert.ok(elapsed < 8000, `took ${elapsed} ms`);
      assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' });
      assert.match(end.stderr, /Observer Git deadline expired/);
      assert.deepStrictEqual(readQueue(), feedback);

      const stop = runReal('stop:plan-canvas-pending', 'plan-canvas-pending.js', 'Stop', '15000');
      assert.match(stop.stdout, /queued feedback/, spawnDiagnostic(stop));
      assert.deepStrictEqual(readQueue(), []);
    } finally {
      killRecordedProcess(pidFile);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap bounds the total time spent waiting for stdin', () => {
    const root = createTempDir();
    try {
      writeFile(root, 'scripts/hooks/run-with-flags.js', "process.stdout.write('unexpected dispatch');");
      const driver = writeFile(root, 'stdin-driver.js', `
const { spawn } = require('child_process');
const child = spawn(process.execPath, [${JSON.stringify(LIFECYCLE_SCRIPT)}, 'stop:test',
  'scripts/hooks/noop.js', 'standard', '300'], {
  stdio: ['pipe', 'inherit', 'inherit'],
  env: { ...process.env, CLAUDE_PLUGIN_ROOT: ${JSON.stringify(root)},
    ECC_HOOK_DEADLINE_MS: '', ECC_HOOK_INPUT_IDLE_TIMEOUT_MS: '0' },
});
child.stdin.on('error', () => {});
child.stdin.write('{');
const ceiling = setTimeout(() => { child.kill(); process.exitCode = 99; }, 3500);
child.on('close', code => { clearTimeout(ceiling); process.exitCode ??= code ?? 98; });
`);
      const result = spawnSync(process.execPath, [driver], { encoding: 'utf8', timeout: 5000 });
      assert.strictEqual(result.status, 1, spawnDiagnostic(result));
      assert.strictEqual(result.stdout, '');
      assert.match(result.stderr, /lifecycle runner failed.*timed out/);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('canvas feedback result is flushed even after an async delay', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = async () => {
  await new Promise(resolve => setTimeout(resolve, 4500));
  return { stdout: 'late', exitCode: 2 };
};
`);
      const result = runLifecycle(['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'standard', '9000'], {
        root, input: 'payload', env: { ECC_HOOK_DEADLINE_MS: String(Date.now() + 4000) },
      });
      assert.strictEqual(result.status, 2, spawnDiagnostic(result));
      assert.strictEqual(result.stdout, 'late');
      assert.match(result.stderr, /lifecycle hook stop:plan-canvas-pending finished after/);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap keeps Canvas feedback queued if the budget has already expired', () => {
    const stateDir = createTempDir();
    const projectDir = createTempDir();
    try {
      const key = 'abcdef012345';
      const sessionsFile = writeFile(stateDir, 'sessions.json', JSON.stringify({
        sessions: {
          [key]: {
            key, file: path.join(projectDir, 'plan.md'), mode: 'plan', status: 'feedback',
            updatedAt: '2026-01-01T00:00:00.000Z', pendingFeedback: [{ kind: 'chat', text: 'late feedback' }],
          },
        },
      }));
      const result = runLifecycle(
        ['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'minimal,standard,strict', '1'],
        {
          root: path.join(__dirname, '..', '..'),
          input: JSON.stringify({ hook_event_name: 'Stop', cwd: projectDir }),
          env: { ECC_PLAN_CANVAS_STATE_DIR: stateDir, ECC_HOOK_PROFILE: 'standard', ECC_DISABLED_HOOKS: '' },
        }
      );
      const queued = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')).sessions[key].pendingFeedback;
      assert.deepStrictEqual(queued, [{ kind: 'chat', text: 'late feedback' }]);
      assert.strictEqual(result.stdout, '');
    } finally {
      cleanup(stateDir);
      cleanup(projectDir);
    }
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
