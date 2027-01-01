/**
 * Tests for consolidated Bash hook dispatchers.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const preDispatcher = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'pre-bash-dispatcher.js');
const postDispatcher = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'post-bash-dispatcher.js');

// The post-Bash dispatcher appends to ~/.claude/bash-commands.log and
// ~/.claude/cost-tracker.log, so runs get an empty home instead of the
// developer's real one unless a test passes its own HOME.
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-dispatcher-home-'));
const ISOLATED_HOME_ENV = { HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME };
process.on('exit', () => fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }));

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

function runScript(scriptPath, input, env = {}) {
  return spawnSync('node', [scriptPath], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: {
      ...process.env,
      ...ISOLATED_HOME_ENV,
      ...env,
    },
    timeout: 10000,
  });
}

const repoRoot = path.join(__dirname, '..', '..');
const bootstrap = path.join(repoRoot, 'scripts', 'hooks', 'plugin-hook-bootstrap.js');
// Developer settings that would change either run's decision.
const SCRUBBED_ENV = [
  'ECC_HOOKS_ENABLED', 'ECC_HOOK_PROFILE', 'ECC_DISABLED_HOOKS', 'ECC_HOOK_CONFIG', 'ECC_DRY_RUN',
  'ECC_GATEGUARD', 'GATEGUARD_DISABLED', 'GATEGUARD_STATE_DIR', 'ECC_HOOK_INPUT_MAX_BYTES',
  'ECC_HOOK_INPUT_TRUNCATED_UPSTREAM', 'ECC_HOOK_DEADLINE_MS', 'ECC_AGENT_DATA_HOME',
  'QODER_PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT', 'ECC_PLUGIN_ROOT', 'NODE_OPTIONS',
];

function cleanEnv(env) {
  const base = { ...process.env };
  for (const key of SCRUBBED_ENV) delete base[key];
  const stateDir = fs.mkdtempSync(path.join(ISOLATED_HOME, 'gateguard-'));
  return { ...base, ...ISOLATED_HOME_ENV, GATEGUARD_STATE_DIR: stateDir, ...env };
}

// The shipped hooks.json entry: plugin-hook-bootstrap.js runs the dispatcher.
function runThroughBootstrap(input, env) {
  return spawnSync('node', [bootstrap, 'node', 'scripts/hooks/pre-bash-dispatcher.js'], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: cleanEnv({ ...env, CLAUDE_PLUGIN_ROOT: repoRoot }),
    timeout: 10000,
  });
}

function runDirect(input, env) {
  return spawnSync('node', [preDispatcher], {
    input: JSON.stringify(input), encoding: 'utf8', env: cleanEnv(env), timeout: 10000,
  });
}

const bashInput = command => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });

const EQUIVALENCE_CASES = [
  ['no-verify block', bashInput('git commit --no-verify -m x'), { ECC_HOOK_PROFILE: 'standard' }, 2],
  ['GateGuard first-Bash deny', bashInput('ls -la'), { ECC_HOOK_PROFILE: 'standard' }, 0],
  ['plain allow', bashInput('ls -la'), { ECC_HOOK_PROFILE: 'standard', ECC_GATEGUARD: 'off' }, 0],
  ['strict push reminder', bashInput('git push origin main'), { ECC_HOOK_PROFILE: 'strict', ECC_GATEGUARD: 'off' }, 0],
  ['truncated input fails closed', bashInput('ls ' + 'x'.repeat(200)),
    { ECC_HOOK_PROFILE: 'standard', ECC_HOOK_INPUT_MAX_BYTES: '64' }, 2],
  ['dispatcher disabled', bashInput('git commit --no-verify -m x'), { ECC_DISABLED_HOOKS: 'pre:bash:dispatcher' }, 0],
];

function parseHookOutput(stdout) {
  return JSON.parse(stdout);
}

function runTests() {
  console.log('\n=== Testing Bash hook dispatchers ===\n');

  let passed = 0;
  let failed = 0;

  if (test('pre dispatcher blocks --no-verify before other Bash checks', () => {
    const input = { tool_input: { command: 'git commit --no-verify -m "x"' } };
    const result = runScript(preDispatcher, input, { ECC_HOOK_PROFILE: 'strict' });
    assert.strictEqual(result.status, 2, 'Expected dispatcher to block git hook bypass');
    assert.ok(result.stderr.includes('--no-verify'), 'Expected block-no-verify reason in stderr');
    assert.strictEqual(result.stdout, '', 'Blocking hook should not pass through stdout');
  })) passed++; else failed++;

  if (test('safety decisions inspect the original command before a dev rewrite', () => {
    const hooksDir = path.dirname(preDispatcher);
    const code = `
const gate = require(${JSON.stringify(path.join(path.dirname(preDispatcher), 'gateguard-fact-force.js'))});
const rewrite = require(${JSON.stringify(path.join(path.dirname(preDispatcher), 'auto-tmux-dev.js'))});
let seen;
let rewrites = 0;
gate.run = raw => {
  seen = JSON.parse(raw).tool_input.command;
  return { stdout: JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'fixture gate'
  } }), exitCode: 0 };
};
rewrite.run = raw => {
  rewrites++;
  const input = JSON.parse(raw);
  return JSON.stringify({ ...input, tool_input: { ...input.tool_input, command: 'fixture rewritten command' } });
};
const { runPreBash } = require(${JSON.stringify(path.join(path.dirname(preDispatcher), 'bash-hook-dispatcher.js'))});
const result = runPreBash(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm run dev && npm test' } }));
process.stdout.write(JSON.stringify({ result, seen, rewrites }));
`;
    const result = spawnSync(process.execPath, ['-e', code], {
      encoding: 'utf8', cwd: hooksDir, timeout: 10000,
      env: { ...process.env, ...ISOLATED_HOME_ENV, ECC_HOOK_PROFILE: 'standard',
        ECC_HOOKS_ENABLED: 'true', ECC_DISABLED_HOOKS: '', ECC_HOOK_CONFIG: '', ECC_BLOCK_DESTRUCTIVE: '' },
    });
    assert.strictEqual(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.strictEqual(output.seen, 'npm run dev && npm test');
    assert.strictEqual(output.rewrites, 0, 'a denied command must never reach the rewriter');
    assert.strictEqual(JSON.parse(output.result.output).hookSpecificOutput.permissionDecision, 'deny');
  })) passed++; else failed++;

  if (test('pre dispatcher emits no stdout for a plain command (regression: issue #2239)', () => {
    // A pass-through command (no sub-hook adds context) must NOT echo the
    // input event back to stdout — Claude Code validates hook stdout against
    // the hook-output schema and the input event fails as "(root): Invalid input".
    const input = { tool_input: { command: 'ls -la' } };
    const result = runScript(preDispatcher, input, { ECC_HOOK_PROFILE: 'standard' });
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, '', `Pass-through must emit empty stdout, got: ${result.stdout}`);
  })) passed++; else failed++;

  if (test('pre dispatcher emits no stdout for a newline-terminated plain command', () => {
    // Claude Code ends the stdin payload with '\n'. auto-tmux-dev re-serializes
    // the event without it, which must not count as a rewrite.
    const input = `${JSON.stringify({ tool_input: { command: 'ls -la' } })}\n`;
    const result = runScript(preDispatcher, input, { ECC_HOOK_PROFILE: 'standard' });
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, '', `Pass-through must emit empty stdout, got: ${result.stdout}`);
  })) passed++; else failed++;

  if (test('pre dispatcher emits a rewritten command as hookSpecificOutput.updatedInput', () => {
    // auto-tmux-dev rewrites dev-server commands only when tmux is on PATH, so
    // a stub tmux keeps the test independent of the machine.
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-dispatcher-bin-'));
    try {
      const stub = path.join(binDir, 'tmux');
      fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(stub, 0o755);
      const input = `${JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm run dev', description: 'start' } })}\n`;
      const result = runScript(preDispatcher, input, {
        ECC_HOOK_PROFILE: 'standard',
        ECC_DISABLED_HOOKS: 'pre:bash:gateguard-fact-force',
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      });
      assert.strictEqual(result.status, 0, result.stderr);
      const output = parseHookOutput(result.stdout);
      assert.deepStrictEqual(Object.keys(output), ['hookSpecificOutput'], `Expected only hookSpecificOutput, got: ${result.stdout}`);
      assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PreToolUse');
      assert.match(output.hookSpecificOutput.updatedInput.command, process.platform === 'win32' ? /^start "DevServer / : /tmux new-session -d/);
      assert.strictEqual(output.hookSpecificOutput.updatedInput.description, 'start', 'updatedInput replaces the whole input, so other fields must be kept');
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('pre dispatcher keeps a rewrite when another hook adds context', () => {
    if (process.platform === 'win32') return; // tmux-reminder is Unix-only
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-dispatcher-bin-'));
    try {
      const stub = path.join(binDir, 'tmux');
      fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(stub, 0o755);
      const input = `${JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm run dev && npm test' } })}\n`;
      const result = runScript(preDispatcher, input, {
        ECC_HOOK_PROFILE: 'strict',
        ECC_DISABLED_HOOKS: 'pre:bash:gateguard-fact-force',
        TMUX: '',
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      });
      assert.strictEqual(result.status, 0, result.stderr);
      const output = parseHookOutput(result.stdout).hookSpecificOutput;
      assert.match(output.updatedInput.command, /tmux new-session -d/, `Rewrite lost: ${result.stdout}`);
      assert.ok(output.additionalContext.includes('Consider running in tmux'));
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('pre dispatcher fails closed when its configured byte cap truncates input', () => {
    const input = {
      tool_name: 'Bash',
      tool_input: { command: `echo ${'x'.repeat(256)}` }
    };
    const result = runScript(preDispatcher, input, {
      ECC_HOOK_PROFILE: 'standard',
      ECC_HOOK_INPUT_MAX_BYTES: '64'
    });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /safety checks require the complete request/);
  })) passed++; else failed++;

  if (test('pre dispatcher applies its byte cap at UTF-8 boundaries', () => {
    const input = {
      tool_name: 'Bash',
      tool_input: { command: String.fromCodePoint(0xe9).repeat(64) }
    };
    const result = runScript(preDispatcher, input, {
      ECC_HOOK_PROFILE: 'standard',
      ECC_HOOK_INPUT_MAX_BYTES: '65'
    });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /stdin exceeded 65 bytes/);
  })) passed++; else failed++;

  if (test('disabled pre dispatcher does not block truncated input', () => {
    const input = {
      tool_name: 'Bash',
      tool_input: { command: `echo ${'x'.repeat(256)}` }
    };
    for (const env of [
      { ECC_HOOK_INPUT_MAX_BYTES: '64', ECC_DISABLED_HOOKS: 'pre:bash:dispatcher' },
      { ECC_HOOK_INPUT_MAX_BYTES: '64', ECC_HOOKS_ENABLED: 'false' }
    ]) {
      const result = runScript(preDispatcher, input, env);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, '');
    }
  })) passed++; else failed++;

  if (test('pre dispatcher still honors per-hook disable flags', () => {
    const input = { tool_input: { command: 'git push origin main' } };

    const enabled = runScript(preDispatcher, input, { ECC_HOOK_PROFILE: 'strict' });
    assert.strictEqual(enabled.status, 0);
    assert.strictEqual(enabled.stderr, '', `Expected visible reminder via stdout JSON, got stderr: ${enabled.stderr}`);
    assert.ok(
      parseHookOutput(enabled.stdout).hookSpecificOutput.additionalContext.includes('Review changes before push'),
      'Expected git push reminder when enabled'
    );

    const disabled = runScript(preDispatcher, input, {
      ECC_HOOK_PROFILE: 'strict',
      ECC_DISABLED_HOOKS: 'pre:bash:git-push-reminder',
    });
    assert.strictEqual(disabled.status, 0);
    assert.strictEqual(disabled.stdout, '', 'Disabled hook should emit no stdout (echoing the input event fails hook-output schema validation)');
    assert.ok(!disabled.stderr.includes('Review changes before push'), 'Disabled hook should not emit reminder');
  })) passed++; else failed++;

  if (test('pre dispatcher keeps a GateGuard deny when an advisory hook also adds context', () => {
    // In the strict profile the git-push reminder adds additionalContext for
    // every `git push`, and GateGuard denies a force-push with a
    // permissionDecision on stdout at exit 0. The advisory note must not
    // replace the denial.
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-dispatcher-gateguard-'));
    try {
      const input = {
        tool_name: 'Bash',
        session_id: 'dispatcher-deny-precedence',
        tool_input: { command: 'git push --force origin main' },
      };
      const result = runScript(preDispatcher, input, {
        ECC_HOOK_PROFILE: 'strict',
        GATEGUARD_STATE_DIR: stateDir,
      });
      assert.strictEqual(result.status, 0, result.stderr);
      const output = parseHookOutput(result.stdout).hookSpecificOutput;
      assert.strictEqual(output.permissionDecision, 'deny', `Expected GateGuard deny, got: ${result.stdout}`);
      assert.ok(output.permissionDecisionReason.includes('Destructive command'), 'Expected the GateGuard reason');
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('pre dispatcher respects hook profiles inside the consolidated path', () => {
    const input = { tool_input: { command: 'git push origin main' } };
    const result = runScript(preDispatcher, input, { ECC_HOOK_PROFILE: 'minimal' });
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stderr, '', 'Strict-only reminders should stay disabled in minimal profile');
    assert.strictEqual(result.stdout, '', 'Pass-through must emit no stdout, not echo the input event');
  })) passed++; else failed++;

  for (const [label, input, env, expectedStatus] of EQUIVALENCE_CASES) {
    if (test(`pre dispatcher decides the same through the plugin bootstrap: ${label}`, () => {
      const direct = runDirect(input, env);
      const viaBootstrap = runThroughBootstrap(input, env);
      const detail = JSON.stringify({ direct: [direct.status, direct.stderr], bootstrap: [viaBootstrap.status, viaBootstrap.stderr] });

      assert.strictEqual(direct.status, expectedStatus, detail);
      assert.strictEqual(viaBootstrap.status, direct.status, detail);
      assert.strictEqual(viaBootstrap.stdout, direct.stdout, detail);
    })) passed++; else failed++;
  }

  if (test('post dispatcher writes both bash audit and cost logs in one pass', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-dispatcher-'));
    const payload = { tool_input: { command: 'npm publish --token=$PUBLISH_TOKEN' } };

    try {
      const result = runScript(postDispatcher, payload, {
        HOME: homeDir,
        USERPROFILE: homeDir,
      });
      assert.strictEqual(result.status, 0);
      assert.strictEqual(result.stdout, '', 'Post dispatcher pass-through must emit no stdout, not echo the input event');

      const auditLog = fs.readFileSync(path.join(homeDir, '.claude', 'bash-commands.log'), 'utf8');
      const costLog = fs.readFileSync(path.join(homeDir, '.claude', 'cost-tracker.log'), 'utf8');

      assert.ok(auditLog.includes('--token=<REDACTED>'));
      assert.ok(costLog.includes('tool=Bash command=npm publish --token=<REDACTED>'));
      assert.ok(!auditLog.includes('$PUBLISH_TOKEN'));
      assert.ok(!costLog.includes('$PUBLISH_TOKEN'));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('post dispatcher preserves PR-created hints after consolidated execution', () => {
    const payload = {
      tool_input: { command: 'gh pr create --title "Fix bug" --body "desc"' },
      tool_output: { output: 'https://github.com/owner/repo/pull/42\n' },
    };
    const result = runScript(postDispatcher, payload);
    assert.strictEqual(result.status, 0);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.strictEqual(output.hookEventName, 'PostToolUse');
    assert.ok(output.additionalContext.includes('PR created: https://github.com/owner/repo/pull/42'));
    assert.ok(output.additionalContext.includes('gh pr review 42 --repo owner/repo'));
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
