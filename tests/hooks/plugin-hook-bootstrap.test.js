/**
 * Direct subprocess tests for scripts/hooks/plugin-hook-bootstrap.js.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'plugin-hook-bootstrap.js');
const LIFECYCLE_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'lifecycle-hook-bootstrap.js');
const { normalizePluginRootForPlatform, withComparisonInput } = require(SCRIPT);
const { resolveTimeout } = require(LIFECYCLE_SCRIPT);
const { resolveWindowsBashCandidates } = require('../../scripts/lib/windows-bash');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-hook-bootstrap-'));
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

function run(args = [], options = {}) {
  return spawnSync(process.execPath, [...(options.nodeArgs || []), SCRIPT, ...args], {
    input: options.input || '',
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: options.root || '',
      ECC_PLUGIN_ROOT: options.eccRoot || '',
      ...(options.env || {}),
    },
    cwd: options.cwd || process.cwd(),
    timeout: 10000,
  });
}

// Runs lifecycle-hook-bootstrap.js the way the Stop/SessionEnd entries in hooks.json do:
// <hookId> <relScriptPath> <profilesCsv> <timeoutMs>.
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

function isolatedBootstrapEnv(root) {
  return {
    HOME: root, USERPROFILE: root, ECC_AGENT_DATA_HOME: path.join(root, 'agent-data'),
    QODER_PLUGIN_ROOT: '', ECC_HOOK_DEADLINE_MS: '', NODE_OPTIONS: '',
  };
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
  console.log('\n=== Testing plugin-hook-bootstrap.js ===\n');

  let passed = 0;
  let failed = 0;
  let skipped = 0;

  if (test('emits empty stdout and stderr warning when required bootstrap inputs are missing', () => {
    const result = run([], { input: '{"ok":true}' });

    assert.strictEqual(result.status, 0);
    // Empty stdout (not the raw input) so the harness falls back to the
    // tool_use's original result -- prevents session-transcript bloat.
    assert.strictEqual(result.stdout, '');
    assert.ok(result.stderr.includes('missing required args'));
  })) passed++; else failed++;

  if (test('wraps spawn results without mutating the original object', () => {
    const original = Object.freeze({ status: 0, stdout: 'ok', stderr: '' });
    const wrapped = withComparisonInput(original, 'raw-input');

    assert.notStrictEqual(wrapped, original);
    assert.deepStrictEqual(original, { status: 0, stdout: 'ok', stderr: '' });
    assert.strictEqual(wrapped.comparisonInput, 'raw-input');
    assert.strictEqual(wrapped.stdout, 'ok');
  })) passed++; else failed++;

  if (test('normalizes Windows Git Bash POSIX drive roots', () => {
    assert.strictEqual(
      normalizePluginRootForPlatform('/c/Users/x/.claude/plugins/ecc', 'win32'),
      'C:/Users/x/.claude/plugins/ecc'
    );
    assert.strictEqual(
      normalizePluginRootForPlatform('/z/Work/ECC/scripts/hooks/check-console-log.js', 'win32'),
      'Z:/Work/ECC/scripts/hooks/check-console-log.js'
    );
  })) passed++; else failed++;

  if (test('leaves already-Windows roots unchanged', () => {
    assert.strictEqual(
      normalizePluginRootForPlatform('C:/Users/x/.claude/plugins/ecc', 'win32'),
      'C:/Users/x/.claude/plugins/ecc'
    );
    assert.strictEqual(
      normalizePluginRootForPlatform('D:\\Users\\x\\.claude\\plugins\\ecc', 'win32'),
      'D:\\Users\\x\\.claude\\plugins\\ecc'
    );
  })) passed++; else failed++;

  if (test('leaves POSIX-looking roots unchanged off Windows', () => {
    assert.strictEqual(
      normalizePluginRootForPlatform('/c/Users/x/.claude/plugins/ecc', 'darwin'),
      '/c/Users/x/.claude/plugins/ecc'
    );
    assert.strictEqual(
      normalizePluginRootForPlatform('/c/Users/x/.claude/plugins/ecc', 'linux'),
      '/c/Users/x/.claude/plugins/ecc'
    );
  })) passed++; else failed++;

  if (test('does not mangle UNC or non-drive absolute paths on Windows', () => {
    assert.strictEqual(
      normalizePluginRootForPlatform('\\\\server\\share\\ecc', 'win32'),
      '\\\\server\\share\\ecc'
    );
    assert.strictEqual(
      normalizePluginRootForPlatform('/workspace/ecc', 'win32'),
      '/workspace/ecc'
    );
  })) passed++; else failed++;

  if (test('lifecycle bootstrap shares Windows root normalization and bounds timeouts', () => {
    const rootResolver = require(path.join(__dirname, '..', '..', 'scripts', 'lib', 'resolve-ecc-root.js'));
    assert.strictEqual(
      rootResolver.normalizePluginRootForPlatform('/c/Users/x/.claude/plugins/ecc', 'win32'),
      'C:/Users/x/.claude/plugins/ecc'
    );
    assert.strictEqual(resolveTimeout('600000'), 300000);
    assert.strictEqual(resolveTimeout('invalid'), 30000);
  })) passed++; else failed++;

  if (test('lifecycle bootstrap runs run-with-flags.js in-process instead of spawning a second node', () => {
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
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '30000'], { root, input: 'payload' });
      const after = Date.now();
      const parsed = JSON.parse(result.stdout);

      assert.strictEqual(result.status, 2, result.stderr);
      assert.strictEqual(parsed.pid, result.pid, 'run-with-flags ran in a child process');
      assert.deepStrictEqual(
        [parsed.hookId, parsed.relScriptPath, parsed.profilesCsv, parsed.raw],
        ['stop:test', 'scripts/hooks/x.js', 'standard', 'payload']
      );
      assert.strictEqual(path.resolve(parsed.claudeRoot), path.resolve(root));
      assert.strictEqual(path.resolve(parsed.eccRoot), path.resolve(root));
      // The hook still sees the lifecycle deadline (llm-summary and legacy hooks read it).
      assert.ok(parsed.deadline >= before + 30000 && parsed.deadline <= after + 30000, `deadline ${parsed.deadline}`);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap sets the input env before loading run-with-flags and forwards truncation', () => {
    const root = createTempDir();
    try {
      // run-with-flags.js reads ECC_HOOK_INPUT_MAX_BYTES and ECC_HOOK_INPUT_TRUNCATED_UPSTREAM
      // when it is loaded, so the stub captures them at module scope too.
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
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '30000'], {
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
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '30000'], { root, input: '{"a":1}' });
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
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '30000'], { root, input: 'payload' });
      assert.strictEqual(result.status, 1, result.stderr);
      assert.strictEqual(result.stdout, '');
      assert.ok(result.stderr.includes('[Hook] lifecycle runner failed for stop:test: boom'), result.stderr);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap still stops a runner that overruns its timeout', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = () => new Promise(() => { setInterval(() => {}, 1000); });
`);
      const started = Date.now();
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '1000'], { root, input: 'payload' });
      const elapsed = Date.now() - started;
      assert.strictEqual(result.status, 1, spawnDiagnostic(result));
      assert.ok(elapsed < 15000, `took ${elapsed} ms`);
      assert.ok(result.stderr.includes('[Hook] lifecycle runner failed for stop:test: timed out after 1000 ms'), result.stderr);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap stops a runner whose budget ran out before the watchdog was armed', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = () => new Promise(() => { setInterval(() => {}, 1000); });
`);
      // Every clock read lands 9 s after the last, so the 8 s budget is always spent by the time
      // the watchdog is armed, as it is on a slow start. The runner must be stopped at once:
      // neither after the 330 s default nor after a fresh 8 s.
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

  if (test('lifecycle bootstrap delivers a late result and notes the overrun', () => {
    const root = createTempDir();
    try {
      // The deadline timer cannot fire while the runner blocks the event loop, as the shipped
      // run() hooks do in their child-process calls, so a late runner gets to return.
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = async () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
  return { stdout: 'late', exitCode: 2 };
};
`);
      const result = runLifecycle(['stop:test', 'scripts/hooks/x.js', 'standard', '200'], { root, input: 'payload' });
      assert.strictEqual(result.status, 2, spawnDiagnostic(result));
      assert.strictEqual(result.stdout, 'late');
      assert.strictEqual(result.stderr, '[Hook] lifecycle hook stop:test finished after its 200 ms deadline\n');
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('lifecycle bootstrap does not lose feedback that plan-canvas-pending drained after the deadline', () => {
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
      // A 1 ms budget is spent before the real hook runs, so its drain ends after the deadline.
      const result = runLifecycle(
        ['stop:plan-canvas-pending', 'scripts/hooks/plan-canvas-pending.js', 'minimal,standard,strict', '1'],
        {
          root: path.join(__dirname, '..', '..'),
          input: JSON.stringify({ hook_event_name: 'Stop', cwd: projectDir }),
          env: { ECC_PLAN_CANVAS_STATE_DIR: stateDir, ECC_HOOK_PROFILE: 'standard', ECC_DISABLED_HOOKS: '' },
        }
      );
      const queued = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')).sessions[key].pendingFeedback.length > 0;
      const delivered = result.stdout.includes('late feedback');
      assert.ok(queued || delivered, `feedback neither queued nor delivered: ${spawnDiagnostic(result)}`);
    } finally {
      cleanup(stateDir);
      cleanup(projectDir);
    }
  })) passed++; else failed++;

  if (test('node mode runs target script with plugin root environment', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hook.js'), `
const fs = require('fs');
const raw = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({
  raw,
  args: process.argv.slice(2),
  claudeRoot: process.env.CLAUDE_PLUGIN_ROOT,
  eccRoot: process.env.ECC_PLUGIN_ROOT,
}));
`);

      const result = run(['node', path.join('scripts', 'hook.js'), 'one', 'two'], {
        root,
        input: 'payload',
      });
      const parsed = JSON.parse(result.stdout);

      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(parsed.raw, 'payload');
      assert.deepStrictEqual(parsed.args, ['one', 'two']);
      assert.strictEqual(parsed.claudeRoot, root);
      assert.strictEqual(parsed.eccRoot, root);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode runs run-with-flags.js in-process instead of spawning a second node', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hooks', 'run-with-flags.js'), `
module.exports.runHook = async (hookId, relScriptPath, profilesCsv, input) => ({
  stdout: JSON.stringify({ pid: process.pid, hookId, relScriptPath, profilesCsv, raw: input.raw }),
  exitCode: 2,
});
`);

      const result = run(
        ['node', path.join('scripts', 'hooks', 'run-with-flags.js'), 'pre:test', 'scripts/hooks/x.js', 'standard'],
        { root, input: 'payload' }
      );
      const parsed = JSON.parse(result.stdout);

      assert.strictEqual(result.status, 2, result.stderr);
      assert.strictEqual(parsed.pid, result.pid);
      assert.deepStrictEqual(
        [parsed.hookId, parsed.relScriptPath, parsed.profilesCsv, parsed.raw],
        ['pre:test', 'scripts/hooks/x.js', 'standard', 'payload']
      );
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode emits empty stdout when child exits cleanly without stdout', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'silent.js'), 'process.exit(0);\n');

      const result = run(['node', path.join('scripts', 'silent.js')], {
        root,
        input: 'raw-input',
      });

      assert.strictEqual(result.status, 0);
      // Empty stdout (not the raw input) -- the dominant source of
      // session-transcript bloat pre-fix.
      assert.strictEqual(result.stdout, '');
      assert.ok(result.stderr.includes('emitting empty stdout'));
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode forwards child stdout and exit status for blocking hooks', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'block.js'), `
process.stdout.write('blocked output');
process.stderr.write('blocked stderr\\n');
process.exit(2);
`);

      const result = run(['node', path.join('scripts', 'block.js')], {
        root,
        input: 'raw-input',
      });

      assert.strictEqual(result.status, 2);
      assert.strictEqual(result.stdout, 'blocked output');
      assert.strictEqual(result.stderr, 'blocked stderr\n');
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode leaves stdout empty for nonzero child without stdout', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'fail.js'), `
process.stderr.write('failure stderr\\n');
process.exit(7);
`);

      const result = run(['node', path.join('scripts', 'fail.js')], {
        root,
        input: 'raw-input',
      });

      assert.strictEqual(result.status, 7);
      assert.strictEqual(result.stdout, '');
      assert.strictEqual(result.stderr, 'failure stderr\n');
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('shell mode runs target script through an available shell', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hook.sh'), [
        'input=$(cat)',
        'printf "shell:%s:%s" "$1" "$input"',
        '',
      ].join('\n'));

      const result = run(['shell', path.join('scripts', 'hook.sh'), 'arg'], {
        root,
        input: 'payload',
        env: fs.existsSync('/bin/sh') ? { BASH: '/bin/sh' } : {},
      });

      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, 'shell:arg:payload');
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('shell mode fails open with empty stdout when no shell runtime is available', () => {
    const root = createTempDir();
    try {
      writeFile(root, path.join('scripts', 'hook.sh'), 'printf unreachable\n');

      const result = run(['shell', path.join('scripts', 'hook.sh')], {
        root,
        input: 'raw-input',
        env: { PATH: '', BASH: '' },
      });

      assert.strictEqual(result.status, 0);
      // Empty stdout (not the raw input) so the harness falls back to the
      // tool_use's original result.
      assert.strictEqual(result.stdout, '');
      assert.ok(result.stderr.includes('shell runtime unavailable'));
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('rejects target paths that escape the plugin root with empty stdout', () => {
    const root = createTempDir();
    try {
      const result = run(['node', path.join('..', 'outside.js')], {
        root,
        input: 'raw-input',
      });

      assert.strictEqual(result.status, 0);
      // Empty stdout (not the raw input) -- the resolver throws, fallthrough
      // path emits empty + stderr explanation.
      assert.strictEqual(result.stdout, '');
      assert.ok(result.stderr.includes('Path traversal rejected'));
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('unknown mode fails open with empty stdout and stderr warning', () => {
    const root = createTempDir();
    try {
      const result = run(['python', 'hook.py'], {
        root,
        input: 'raw-input',
      });

      assert.strictEqual(result.status, 0);
      // Empty stdout (not the raw input) -- unknown mode fallthrough path
      // emits empty + stderr explanation.
      assert.strictEqual(result.stdout, '');
      assert.ok(result.stderr.includes('unknown bootstrap mode: python'));
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('missing node target returns child failure diagnostics', () => {
    const root = createTempDir();
    try {
      const result = run(['node', path.join('scripts', 'missing.js')], {
        root, cwd: root,
        // No stdin is needed to observe MODULE_NOT_FOUND. Sending input can
        // race the child's early exit and legitimately produce EPIPE instead.
        input: '',
        env: isolatedBootstrapEnv(root),
      });
      const diagnostic = spawnDiagnostic(result);
      assert.strictEqual(result.error, undefined, diagnostic);
      assert.strictEqual(result.status, 1, diagnostic);
      assert.strictEqual(result.stdout, '', diagnostic);
      assert.ok(result.stderr.includes('Cannot find module'), diagnostic);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('a child that exits 1 with an input EPIPE retains fail-open execution diagnostics', () => {
    const root = createTempDir();
    try {
      const result = run(['node', path.join('scripts', 'missing.js')], {
        root, cwd: root, input: 'raw-input', env: isolatedBootstrapEnv(root),
        nodeArgs: ['--require', path.join(__dirname, '../lib/helpers/plugin-bootstrap-epipe.js')],
      });
      const diagnostic = spawnDiagnostic(result);
      assert.strictEqual(result.error, undefined, diagnostic);
      assert.strictEqual(result.status, 0, diagnostic);
      assert.strictEqual(result.stdout, '', diagnostic);
      assert.ok(result.stderr.includes('[TestSpawn] child exited 1 with EPIPE'), diagnostic);
      assert.ok(result.stderr.includes('Cannot find module'), diagnostic);
      assert.ok(result.stderr.includes('bootstrap execution failed: spawnSync node EPIPE'), diagnostic);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  // Windows-only: PowerShell preference and .sh fallback behaviour.
  if (process.platform === 'win32') {
    const psProbe = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { stdio: 'ignore', timeout: 5000 });
    const ps = psProbe.error
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { stdio: 'ignore', timeout: 5000 }).error
        ? null : 'powershell.exe'
      : 'pwsh.exe';

    if (!ps) {
      skipped += 5;
      console.log('  SKIP 5 Windows shell-branch tests: PowerShell is unavailable');
    } else {
      if (test('shell mode selects PowerShell when BASH is unset on Windows', () => {

      const root = createTempDir();
      try {
        // UTF8 encoding set explicitly — PowerShell 5.1 defaults to UTF-16LE.
        writeFile(root, path.join('scripts', 'hook.ps1'), [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          '$OutputEncoding = [System.Text.Encoding]::UTF8',
          '$input_data = [Console]::In.ReadToEnd()',
          'Write-Host -NoNewline ("ps1:" + $args[0] + ":" + $input_data)',
        ].join('\n'));

        const result = run(['shell', path.join('scripts', 'hook.ps1'), 'arg'], {
          root,
          input: 'payload',
          env: { BASH: '' },
        });

        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stdout, 'ps1:arg:payload');
      } finally {
        cleanup(root);
      }
      })) passed++; else failed++;

      if (test('PowerShell branch suppresses raw stdin echoed by the child', () => {
      const root = createTempDir();
      try {
        writeFile(root, path.join('scripts', 'passthrough.ps1'), [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          '$OutputEncoding = [System.Text.Encoding]::UTF8',
          '$input_data = [Console]::In.ReadToEnd()',
          '[Console]::Out.Write($input_data)',
        ].join('\n'));

        const result = run(['shell', path.join('scripts', 'passthrough.ps1')], {
          root,
          input: 'raw-input',
          env: { BASH: '' },
        });

        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stdout, '');
        assert.ok(result.stderr.includes('returned raw input as stdout'));
      } finally {
        cleanup(root);
      }
      })) passed++; else failed++;

      const bashProbe = spawnSync('bash.exe', ['-c', ':'], { stdio: 'ignore', timeout: 5000 });
      const bashAvailable = !bashProbe.error && bashProbe.status === 0;

      if (bashAvailable) {
        if (test('shell mode falls back to bash for .sh scripts when PowerShell is the resolved shell', () => {

      const root = createTempDir();
      try {
        writeFile(root, path.join('scripts', 'hook.sh'), [
          'input=$(cat)',
          'printf "sh:%s:%s" "$1" "$input"',
          '',
        ].join('\n'));

        // Clear BASH so PowerShell is resolved first, but script is .sh.
        const result = run(['shell', path.join('scripts', 'hook.sh'), 'arg'], {
          root,
          input: 'payload',
          env: { BASH: '' },
        });

        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stdout, 'sh:arg:payload');
      } finally {
        cleanup(root);
      }
        })) passed++; else failed++;

        if (test('PowerShell .sh fallback branch suppresses raw stdin echoed by bash', () => {
      const root = createTempDir();
      try {
        writeFile(root, path.join('scripts', 'passthrough.sh'), 'cat\n');

        const result = run(['shell', path.join('scripts', 'passthrough.sh')], {
          root,
          input: 'raw-input',
          env: { BASH: '' },
        });

        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stdout, '');
        assert.ok(result.stderr.includes('returned raw input as stdout'));
      } finally {
        cleanup(root);
      }
        })) passed++; else failed++;
      } else {
        skipped += 2;
        console.log('  SKIP 2 Windows .sh fallback tests: bash.exe is unavailable');
      }

      if (test('shell mode emits skip warning for .sh script when no bash found on Windows', () => {
      const root = createTempDir();
      try {
        writeFile(root, path.join('scripts', 'hook.sh'), 'printf unreachable\n');

        // Keep PowerShell on PATH so it is resolved as the shell, then strip
        // bash candidates so the .sh fallback path hits the skip-warning branch.
        const result = run(['shell', path.join('scripts', 'hook.sh')], {
          root,
          input: 'raw-input',
          env: { BASH: '', PATH: process.env.SystemRoot
            ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0;${process.env.SystemRoot}\\System32`
            : '' },
        });

        assert.strictEqual(result.status, 0);
        assert.strictEqual(result.stdout, '');
        assert.ok(
          result.stderr.includes('no bash binary found') ||
          result.stderr.includes('shell runtime unavailable'),
          `unexpected stderr: ${result.stderr}`
        );
      } finally {
        cleanup(root);
      }
      })) passed++; else failed++;

      const [nativeBash] = resolveWindowsBashCandidates(['bash.exe']);
      if (nativeBash && process.env.SystemRoot) {
        if (test('shell mode runs .sh with native bash when the System32 WSL launcher is earlier on PATH', () => {
        const root = createTempDir();
        try {
          writeFile(root, path.join('scripts', 'hook.sh'), [
            'input=$(cat)',
            'printf "sh:%s:%s" "$1" "$input"',
            '',
          ].join('\n'));

          // A bare `bash.exe` resolves to System32\bash.exe here, which starts
          // WSL and cannot open the Windows script path (exit 127).
          const result = run(['shell', path.join('scripts', 'hook.sh'), 'arg'], {
            root,
            input: 'payload',
            env: {
              BASH: '',
              PATH: [
                `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`,
                `${process.env.SystemRoot}\\System32`,
                path.dirname(nativeBash),
              ].join(';'),
            },
          });

          assert.strictEqual(result.status, 0, result.stderr);
          assert.strictEqual(result.stdout, 'sh:arg:payload');
        } finally {
          cleanup(root);
        }
        })) passed++; else failed++;
      } else {
        skipped += 1;
        console.log('  SKIP 1 Windows WSL-launcher test: no native bash.exe on PATH');
      }
    }
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  if (skipped > 0) {
    console.log(`Skipped: ${skipped}`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
