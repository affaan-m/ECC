/**
 * Tests for the hook watchdog: hook runners must not outlive the harness
 * process that spawned them.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  DEFAULT_HARD_DEADLINE_MS,
  installHookWatchdog,
  isProcessAlive,
  resolveDeadline,
} = require('../../scripts/hooks/hook-watchdog');

const RUNNER = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'run-with-flags.js');
const ORPHAN_EXIT_BUDGET_MS = 8000;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function fakeClock() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => { const t = { fn, ms, kind: 'once', unref() {} }; timers.push(t); return t; },
    setRepeating: (fn, ms) => { const t = { fn, ms, kind: 'repeat', unref() {} }; timers.push(t); return t; },
    clearTimer: t => { t.cleared = true; },
    clearRepeating: t => { t.cleared = true; },
  };
}

function harness(overrides = {}) {
  const clock = fakeClock();
  const exits = [];
  const messages = [];
  let ppid = overrides.ppid === undefined ? 4242 : overrides.ppid;
  const alive = new Set([4242]);
  const disarm = installHookWatchdog({
    label: 'test hook',
    env: overrides.env || {},
    now: () => 1000,
    getPpid: () => ppid,
    isAlive: pid => alive.has(pid),
    exit: code => exits.push(code),
    writeStderr: message => messages.push(message),
    ...clock,
  });
  return {
    clock, exits, messages, disarm, alive,
    setPpid: value => { ppid = value; },
    deadline: () => clock.timers.find(t => t.kind === 'once'),
    poll: () => clock.timers.find(t => t.kind === 'repeat'),
  };
}

function waitForExit(pid, budgetMs) {
  const started = Date.now();
  return new Promise(resolve => {
    const check = () => {
      if (!isProcessAlive(pid)) return resolve(Date.now() - started);
      if (Date.now() - started > budgetMs) return resolve(null);
      setTimeout(check, 100);
    };
    check();
  });
}

async function runTests() {
  console.log('\n=== Testing hook-watchdog ===\n');
  let passed = 0;
  let failed = 0;
  const record = ok => (ok ? passed++ : failed++);

  record(await test('default deadline sits above the longest hook timeout (300s)', () => {
    assert.ok(DEFAULT_HARD_DEADLINE_MS > 300000);
    assert.strictEqual(resolveDeadline(0, {}), DEFAULT_HARD_DEADLINE_MS);
  }));

  record(await test('an earlier inherited ECC_HOOK_DEADLINE_MS wins', () => {
    assert.strictEqual(resolveDeadline(1000, { ECC_HOOK_DEADLINE_MS: '6000' }), 6000);
  }));

  record(await test('a later, past or malformed inherited deadline is ignored', () => {
    const hard = 1000 + DEFAULT_HARD_DEADLINE_MS;
    assert.strictEqual(resolveDeadline(1000, { ECC_HOOK_DEADLINE_MS: String(hard + 5) }), hard);
    assert.strictEqual(resolveDeadline(1000, { ECC_HOOK_DEADLINE_MS: '500' }), hard);
    assert.strictEqual(resolveDeadline(1000, { ECC_HOOK_DEADLINE_MS: 'soon' }), hard);
  }));

  record(await test('stays quiet while the parent is alive', () => {
    const h = harness();
    h.poll().fn();
    h.poll().fn();
    assert.deepStrictEqual(h.exits, []);
  }));

  record(await test('exits 0 when the parent PID disappears (Windows orphan)', () => {
    const h = harness();
    h.alive.delete(4242);
    h.poll().fn();
    assert.deepStrictEqual(h.exits, [0]);
    assert.match(h.messages.join(''), /parent process 4242 is gone; exiting test hook/);
  }));

  record(await test('exits 0 when the process is re-parented (POSIX orphan)', () => {
    const h = harness();
    h.setPpid(1);
    h.poll().fn();
    assert.deepStrictEqual(h.exits, [0]);
  }));

  record(await test('exits 0 when the hard deadline fires', () => {
    const h = harness();
    assert.strictEqual(h.deadline().ms, DEFAULT_HARD_DEADLINE_MS);
    h.deadline().fn();
    assert.deepStrictEqual(h.exits, [0]);
    assert.match(h.messages.join(''), /deadline/);
  }));

  record(await test('fires at most once', () => {
    const h = harness();
    h.alive.delete(4242);
    h.poll().fn();
    h.deadline().fn();
    assert.deepStrictEqual(h.exits, [0]);
  }));

  record(await test('disarm clears both timers and suppresses exits', () => {
    const h = harness();
    h.disarm();
    assert.ok(h.deadline().cleared && h.poll().cleared);
    h.deadline().fn();
    assert.deepStrictEqual(h.exits, []);
  }));

  record(await test('no parent polling when started without a real parent', () => {
    const h = harness({ ppid: 1 });
    assert.strictEqual(h.poll(), undefined);
  }));

  record(await test('a throwing stderr write still exits', () => {
    const clock = fakeClock();
    const exits = [];
    installHookWatchdog({
      env: {}, now: () => 0, getPpid: () => 1, exit: code => exits.push(code),
      writeStderr: () => { throw new Error('EPIPE'); }, ...clock,
    });
    clock.timers[0].fn();
    assert.deepStrictEqual(exits, [0]);
  }));

  record(await test('isProcessAlive sees this process and not a dead one', async () => {
    assert.strictEqual(isProcessAlive(process.pid), true);
    const child = spawn(process.execPath, ['-e', '']);
    await new Promise(resolve => child.on('exit', resolve));
    assert.strictEqual(isProcessAlive(child.pid), false);
  }));

  record(await test('regression: runner waiting on stdin exits after its parent is killed', async () => {
    // The wrapper plays the bash.exe that Claude Code kills on timeout. It
    // starts the runner detached, because bash.exe (unlike node) does not take
    // its children down with it. The runner inherits the wrapper's stdin, and a
    // holder process keeps a copy of that pipe's write end, as a sibling process
    // that inherited the handle would. So the runner never sees EOF, and without
    // the watchdog it would wait on stdin forever.
    const wrapperFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-watchdog-')), 'wrapper.js');
    fs.writeFileSync(wrapperFile, [
      "const { spawn } = require('child_process');",
      "const runner = spawn(process.execPath, [process.argv[2], 'pre:test:watchdog', 'scripts/hooks/none.js', 'minimal'],",
      "  { stdio: ['inherit', 'ignore', 'ignore'], detached: true });",
      "process.stdout.write(runner.pid + '\\n');",
      "setInterval(() => {}, 1000);",
    ].join('\n'));
    const wrapper = spawn(process.execPath, [wrapperFile, RUNNER], { stdio: ['pipe', 'pipe', 'pipe'] });
    const holder = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ORPHAN_EXIT_BUDGET_MS * 2})`],
      { stdio: [wrapper.stdin, 'ignore', 'ignore'] });
    let wrapperStderr = '';
    wrapper.stderr.on('data', chunk => { wrapperStderr += chunk; });
    const runnerPid = await new Promise((resolve, reject) => {
      wrapper.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));
      wrapper.once('error', reject);
      wrapper.once('exit', code => reject(new Error(`wrapper exited early (${code}): ${wrapperStderr.trim()}`)));
    });
    try {
      assert.ok(isProcessAlive(runnerPid), 'runner should be running before the wrapper is killed');
      wrapper.kill('SIGKILL');
      const exitedAfter = await waitForExit(runnerPid, ORPHAN_EXIT_BUDGET_MS);
      assert.notStrictEqual(exitedAfter, null, `orphaned runner ${runnerPid} still alive after ${ORPHAN_EXIT_BUDGET_MS}ms`);
    } finally {
      try { process.kill(runnerPid, 'SIGKILL'); } catch { /* already gone */ }
      holder.kill('SIGKILL');
      wrapper.stdin.destroy();
      fs.rmSync(path.dirname(wrapperFile), { recursive: true, force: true });
    }
  }));

  record(await test('regression: legacy hook spawned by run-with-flags exits when run-with-flags is killed', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-legacy-orphan-'));
    const pidFile = path.join(tmpRoot, 'legacy.pid');
    const relHook = path.join('scripts', 'hooks', 'stalled-legacy.js');
    const hookFile = path.join(tmpRoot, relHook);
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.writeFileSync(hookFile, [
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `setInterval(() => {}, ${ORPHAN_EXIT_BUDGET_MS * 2});`,
    ].join('\n'));

    const runner = spawn(
      process.execPath,
      [RUNNER, 'stop:test-legacy-orphan', relHook, 'minimal,standard,strict'],
      {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: tmpRoot,
          ECC_PLUGIN_ROOT: tmpRoot,
          ECC_HOOK_PROFILE: 'standard',
          ECC_DISABLED_HOOKS: '',
          ECC_DRY_RUN: '0',
          ECC_HOOKS_ENABLED: 'true',
          ECC_HOOK_DEADLINE_MS: '',
        },
      }
    );
    runner.stdin.end('{}');

    let legacyPid = null;
    try {
      const start = Date.now();
      while (Date.now() - start < 4000) {
        if (fs.existsSync(pidFile)) {
          const parsed = Number(fs.readFileSync(pidFile, 'utf8').trim());
          if (Number.isInteger(parsed) && parsed > 0) {
            legacyPid = parsed;
            break;
          }
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(legacyPid && isProcessAlive(legacyPid), 'legacy child hook should be running before runner is killed');

      // Simulate an outer timeout or Windows TerminateProcess killing run-with-flags.js.
      runner.kill('SIGKILL');
      await new Promise(resolve => runner.once('exit', resolve));

      const exitedAfter = await waitForExit(legacyPid, ORPHAN_EXIT_BUDGET_MS);
      assert.notStrictEqual(
        exitedAfter,
        null,
        `orphaned legacy child ${legacyPid} still alive after ${ORPHAN_EXIT_BUDGET_MS}ms`
      );
    } finally {
      try { runner.kill('SIGKILL'); } catch { /* already gone */ }
      if (legacyPid) {
        try { process.kill(legacyPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }));

  record(await test('regression: legacy watchdog deadline reserves runner timeout margin', async () => {
    const { spawnSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-legacy-deadline-'));
    const deadlineFile = path.join(tmpRoot, 'legacy-deadline.txt');
    const relHook = path.join('scripts', 'hooks', 'report-deadline.js');
    const hookFile = path.join(tmpRoot, relHook);
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.writeFileSync(hookFile, [
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(deadlineFile)}, process.env.ECC_HOOK_DEADLINE_MS || '');`,
    ].join('\n'));

    try {
      const live = Date.now() + 10000;
      const result = spawnSync(
        process.execPath,
        [RUNNER, 'stop:test-deadline-margin', relHook, 'minimal,standard,strict'],
        {
          input: '{}',
          encoding: 'utf8',
          timeout: 5000,
          env: {
            ...process.env,
            CLAUDE_PLUGIN_ROOT: tmpRoot,
            ECC_PLUGIN_ROOT: tmpRoot,
            ECC_HOOK_PROFILE: 'standard',
            ECC_DISABLED_HOOKS: '',
            ECC_DRY_RUN: '0',
            ECC_HOOKS_ENABLED: 'true',
            ECC_HOOK_DEADLINE_MS: String(live),
          },
        }
      );
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(Number(fs.readFileSync(deadlineFile, 'utf8')), live - 500);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }));

  record(await test('regression: runner leaves cleanup time after the legacy child deadline', async () => {
    const { spawnSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-legacy-cleanup-'));
    const pidFile = path.join(tmpRoot, 'grandchild.pid');
    const relHook = path.join('scripts', 'hooks', 'deadline-aware-legacy.js');
    const hookFile = path.join(tmpRoot, relHook);
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    const grandchildSource = Buffer.from(`require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`).toString('base64');
    fs.writeFileSync(hookFile, [
      "const { spawnSync } = require('child_process');",
      'const deadline = Number(process.env.ECC_HOOK_DEADLINE_MS);',
      `spawnSync(process.execPath, ['-e', "eval(Buffer.from('${grandchildSource}', 'base64').toString())"], { timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL' });`,
    ].join('\n'));

    try {
      const result = spawnSync(
        process.execPath,
        [RUNNER, 'stop:test-cleanup-margin', relHook, 'minimal,standard,strict'],
        {
          input: '{}',
          encoding: 'utf8',
          timeout: 5000,
          env: {
            ...process.env,
            CLAUDE_PLUGIN_ROOT: tmpRoot,
            ECC_PLUGIN_ROOT: tmpRoot,
            ECC_HOOK_PROFILE: 'standard',
            ECC_DISABLED_HOOKS: '',
            ECC_DRY_RUN: '0',
            ECC_HOOKS_ENABLED: 'true',
            ECC_HOOK_DEADLINE_MS: String(Date.now() + 1200),
          },
        }
      );
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(fs.existsSync(pidFile), `deadline-aware grandchild did not start: ${result.stderr}`);
      const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.strictEqual(isProcessAlive(grandchildPid), false, `grandchild ${grandchildPid} survived the legacy cleanup deadline`);
    } finally {
      if (fs.existsSync(pidFile)) {
        const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }));

  record(await test('regression: run-with-flags kills a SIGTERM-ignoring legacy hook on deadline', async () => {
    const { spawnSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-legacy-sigkill-'));
    const pidFile = path.join(tmpRoot, 'legacy.pid');
    const relHook = path.join('scripts', 'hooks', 'ignore-sigterm.js');
    const hookFile = path.join(tmpRoot, relHook);
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.writeFileSync(hookFile, [
      "const fs = require('fs');",
      "process.on('SIGTERM', () => {});",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);",
    ].join('\n'));

    try {
      const started = Date.now();
      const result = spawnSync(
        process.execPath,
        [RUNNER, 'stop:test-sigkill', relHook, 'minimal,standard,strict'],
        {
          input: '{}',
          encoding: 'utf8',
          timeout: 10000,
          env: {
            ...process.env,
            CLAUDE_PLUGIN_ROOT: tmpRoot,
            ECC_PLUGIN_ROOT: tmpRoot,
            ECC_HOOK_PROFILE: 'standard',
            ECC_DISABLED_HOOKS: '',
            ECC_DRY_RUN: '0',
            ECC_HOOKS_ENABLED: 'true',
            ECC_HOOK_DEADLINE_MS: String(Date.now() + 800),
          },
        }
      );
      const elapsed = Date.now() - started;
      assert.strictEqual(result.status, 1, `expected timeout exit 1, got ${result.status}: ${result.stderr}`);
      assert.ok(elapsed < 700, `expected SIGKILL before the runner deadline, took ${elapsed}ms`);
      assert.ok(fs.existsSync(pidFile), 'legacy child did not start');
      const legacyPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.strictEqual(isProcessAlive(legacyPid), false, `legacy child ${legacyPid} survived timeout`);
    } finally {
      if (fs.existsSync(pidFile)) {
        const legacyPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        try { process.kill(legacyPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }));

  record(await test('preload consumes the watchdog flag for descendants', async () => {
    const { spawnSync } = require('child_process');
    const watchdog = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'hook-watchdog.js');
    const result = spawnSync(process.execPath, ['-r', watchdog, '-e', "process.stdout.write(process.env.ECC_HOOK_WATCHDOG_PRELOAD || '')"], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ECC_HOOK_WATCHDOG_PRELOAD: '1',
        ECC_HOOK_DEADLINE_MS: String(Date.now() + 10000),
      },
      timeout: 5000,
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '');
  }));

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
