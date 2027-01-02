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
const { isProcessAlive } = require('../../scripts/hooks/hook-watchdog');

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

  const preBashRel = path.join('scripts', 'hooks', 'pre-bash-dispatcher.js');
  const reportPid = label => `process.stdout.write(JSON.stringify({ ${label}: process.pid }));`;

  if (test('node mode runs pre-bash-dispatcher.js runEntry in-process', () => {
    const root = createTempDir();
    try {
      writeFile(root, preBashRel, `
module.exports.needsSupervisedChild = () => false;
module.exports.runEntry = (raw, options) => ({
  stdout: JSON.stringify({ pid: process.pid, raw, options }),
  stderr: 'entry-stderr\\n',
  exitCode: 2,
});
`);
      const result = run(['node', 'scripts/hooks/pre-bash-dispatcher.js'],
        { root, input: 'payload', env: { ...isolatedBootstrapEnv(root), ECC_HOOK_INPUT_MAX_BYTES: '4096' } });
      const parsed = JSON.parse(result.stdout);

      assert.strictEqual(result.status, 2, spawnDiagnostic(result));
      assert.strictEqual(parsed.pid, result.pid, 'runEntry must run in the bootstrap process');
      assert.deepStrictEqual([parsed.raw, parsed.options], ['payload', { truncated: false, maxStdin: 4096 }]);
      assert.ok(result.stderr.includes('entry-stderr'), spawnDiagnostic(result));
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode still spawns an allowlisted entry that exports no runEntry', () => {
    const root = createTempDir();
    try {
      writeFile(root, preBashRel, `if (require.main === module) { ${reportPid('child')} }\n`);
      const result = run(['node', preBashRel], { root, input: 'payload', env: isolatedBootstrapEnv(root) });
      const parsed = JSON.parse(result.stdout);

      assert.strictEqual(result.status, 0, spawnDiagnostic(result));
      assert.notStrictEqual(parsed.child, result.pid, 'expected a spawned child');
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  const supervisedEntry = needsChildBody => `
module.exports.needsSupervisedChild = ${needsChildBody};
module.exports.runEntry = () => ({ stdout: JSON.stringify({ inProcess: process.pid }), stderr: '', exitCode: 0 });
if (require.main === module) { ${reportPid('child')} }
`;

  for (const [label, needsChildBody, diagnostic] of [
    ['needsSupervisedChild returns true', '(raw, options) => raw === "payload" && options.truncated === false', null],
    ['an entry exports no needsSupervisedChild', 'undefined', null],
    ['needsSupervisedChild throws', '() => { throw new Error("cannot classify"); }',
      'in-process routing check failed (cannot classify); spawning instead'],
  ]) {
    if (test(`node mode spawns an allowlisted entry when ${label}`, () => {
      const root = createTempDir();
      try {
        writeFile(root, preBashRel, supervisedEntry(needsChildBody));
        const result = run(['node', preBashRel], { root, input: 'payload', env: isolatedBootstrapEnv(root) });
        const parsed = JSON.parse(result.stdout);

        assert.strictEqual(result.status, 0, spawnDiagnostic(result));
        assert.ok(parsed.child && parsed.child !== result.pid, `expected a spawned child: ${result.stdout}`);
        if (diagnostic) assert.ok(result.stderr.includes(diagnostic), spawnDiagnostic(result));
      } finally {
        cleanup(root);
      }
    })) passed++; else failed++;
  }

  if (test('node mode kills a stalled supervised child at the inherited ECC_HOOK_DEADLINE_MS', () => {
    const root = createTempDir();
    try {
      writeFile(root, preBashRel, `
module.exports.needsSupervisedChild = () => true;
module.exports.runEntry = () => ({ stdout: '', stderr: '', exitCode: 0 });
if (require.main === module) {
  process.stdout.write(process.env.ECC_HOOK_DEADLINE_MS);
  const end = Date.now() + 20000;
  while (Date.now() < end) { /* synchronous stall */ }
}
`);
      const deadline = Date.now() + 1000;
      const started = Date.now();
      const result = run(['node', preBashRel],
        { root, input: 'payload', env: { ...isolatedBootstrapEnv(root), ECC_HOOK_DEADLINE_MS: String(deadline) } });
      const elapsed = Date.now() - started;

      assert.ok(elapsed < 8000, `expected the deadline to end the stall, took ${elapsed} ms`);
      assert.strictEqual(result.status, 0, spawnDiagnostic(result));
      assert.ok(/bootstrap execution failed/.test(result.stderr), spawnDiagnostic(result));
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode does not start a child once the inherited deadline has passed', () => {
    const root = createTempDir();
    try {
      writeFile(root, preBashRel, supervisedEntry('() => true'));
      const result = run(['node', preBashRel],
        { root, input: 'payload', env: { ...isolatedBootstrapEnv(root), ECC_HOOK_DEADLINE_MS: String(Date.now() - 1) } });

      assert.strictEqual(result.status, 0, spawnDiagnostic(result));
      assert.strictEqual(result.stdout, '', spawnDiagnostic(result));
      assert.ok(result.stderr.includes('time budget exhausted before'), spawnDiagnostic(result));
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode reserves margin on ECC_HOOK_DEADLINE_MS before its outer timeout', () => {
    const root = createTempDir();
    try {
      writeFile(root, preBashRel, `
module.exports.needsSupervisedChild = () => true;
module.exports.runEntry = () => ({ stdout: '', stderr: '', exitCode: 0 });
if (require.main === module) {
  process.stdout.write(process.env.ECC_HOOK_DEADLINE_MS || '');
}
`);
      const live = Date.now() + 10000;
      const result = run(['node', preBashRel],
        { root, input: 'payload', env: { ...isolatedBootstrapEnv(root), ECC_HOOK_DEADLINE_MS: String(live) } });

      assert.strictEqual(result.status, 0, spawnDiagnostic(result));
      assert.strictEqual(Number(result.stdout), live - 500, `expected 500ms reserve below ${live}, got ${result.stdout}`);
    } finally {
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode kills a stalled commit-quality Git child before the outer timeout', () => {
    if (process.platform === 'win32') {
      skipped++;
      console.log('  SKIP POSIX fake-Git process fixture');
      return;
    }
    const root = createTempDir();
    const pidFile = path.join(root, 'git.pid');
    let gitPid = null;
    try {
      const fakeGit = writeFile(root, 'bin/git', [
        '#!/bin/sh',
        `exec "${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)" "${pidFile}"`,
        '',
      ].join('\n'));
      fs.chmodSync(fakeGit, 0o755);
      const deadline = Date.now() + 1500;
      const result = run(['node', 'scripts/hooks/pre-bash-dispatcher.js'], {
        root: path.join(__dirname, '..', '..'),
        cwd: root,
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'git commit -m "fix: test timeout"' },
        }),
        env: {
          ...isolatedBootstrapEnv(root),
          ECC_HOOK_PROFILE: 'strict',
          ECC_HOOKS_ENABLED: 'true',
          ECC_DISABLED_HOOKS: '',
          ECC_DRY_RUN: '0',
          ECC_HOOK_DEADLINE_MS: String(deadline),
          PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
        },
      });

      assert.strictEqual(result.status, 0, spawnDiagnostic(result));
      assert.ok(fs.existsSync(pidFile), 'fake Git did not start');
      gitPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.strictEqual(isProcessAlive(gitPid), false, `fake Git ${gitPid} survived the supervised deadline`);
    } finally {
      if (gitPid) {
        try { process.kill(gitPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      cleanup(root);
    }
  })) passed++; else failed++;

  if (test('node mode spawns the entry when requiring it in-process throws', () => {
    const root = createTempDir();
    try {
      writeFile(root, preBashRel, `if (require.main !== module) throw new Error('no in-process');\n${reportPid('child')}\n`);
      const result = run(['node', preBashRel], { root, input: 'payload', env: isolatedBootstrapEnv(root) });
      const parsed = JSON.parse(result.stdout);

      assert.strictEqual(result.status, 0, spawnDiagnostic(result));
      assert.notStrictEqual(parsed.child, result.pid, 'expected a spawned child');
      assert.ok(result.stderr.includes('in-process load of scripts/hooks/pre-bash-dispatcher.js failed (no in-process)'),
        spawnDiagnostic(result));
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
