/**
 * GateGuard first-touch checks for files a Bash command writes through a
 * redirect or tee (#4688), through run-with-flags.js.
 *
 * Run with: node tests/hooks/gateguard-shell-writes.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const runner = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'run-with-flags.js');
const SESSION_ID = 'gateguard-shell-writes-test';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateguard-shell-writes-'));
const stateDir = path.join(root, 'state');
// The hook skips targets in the OS temp folder, so the hook's temp folder is kept apart from the project.
const hookTmp = path.join(root, 'tmp');
const project = path.join(root, 'project');

let passed = 0;
let failed = 0;

function test(name, fn) {
  reset();
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

function reset() {
  for (const dir of [stateDir, hookTmp, project]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(project, 'src'));
  fs.writeFileSync(path.join(project, 'src', 'existing.js'), 'module.exports = 1;\n');
}

/** Mark the once-per-session routine Bash gate as passed, and any other keys checked. */
function routinePassed(...checked) {
  const state = { checked: ['__bash_session__', ...checked], last_active: Date.now() };
  fs.writeFileSync(path.join(stateDir, `state-${SESSION_ID}.json`), JSON.stringify(state));
}

function runShellHook(command, { env = {}, tool = 'Bash' } = {}) {
  const hookId = tool === 'PowerShell' ? 'pre:powershell:gateguard-fact-force' : 'pre:bash:gateguard-fact-force';
  const result = spawnSync('node', [runner, hookId, 'scripts/hooks/gateguard-fact-force.js', 'standard,strict'], {
    input: JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: project }),
    encoding: 'utf8',
    env: {
      ...process.env,
      ECC_HOOK_PROFILE: 'standard',
      GATEGUARD_EXTERNAL_CONTRACT_QUESTION: '',
      GATEGUARD_BASH_ROUTINE_DISABLED: '',
      GATEGUARD_BASH_WRITES_DISABLED: '',
      GATEGUARD_EXEMPT_GLOBS: '',
      GATEGUARD_STATE_DIR: stateDir,
      CLAUDE_SESSION_ID: SESSION_ID,
      CLAUDE_PROJECT_DIR: project,
      TMPDIR: hookTmp,
      TEMP: hookTmp,
      TMP: hookTmp,
      ...env,
    },
    timeout: 15000,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout;
}

/** The denial reason, or null when the command was allowed. */
function denial(stdout) {
  let output = null;
  try {
    output = JSON.parse(stdout);
  } catch (_) {
    return null;
  }
  const hook = output && output.hookSpecificOutput;
  return hook && hook.permissionDecision === 'deny' ? hook.permissionDecisionReason : null;
}

console.log('\n=== Testing GateGuard Bash write targets ===\n');

const HEREDOC_WRITE = "cat > app/Foo.php <<'EOF'\n<?php\nclass Foo {}\nEOF";

test('a file a here-document redirect creates is gated like Write, then the retry passes', () => {
  routinePassed();
  const reason = denial(runShellHook(HEREDOC_WRITE));
  assert.ok(reason, 'the first write of a new file should be denied');
  assert.match(reason, /Before creating app\/Foo\.php, present these facts/);
  assert.strictEqual(denial(runShellHook(HEREDOC_WRITE)), null, 'the retry after the facts should pass');
});

test('appending to an existing file is gated like Edit', () => {
  routinePassed();
  const reason = denial(runShellHook('echo "module.exports = 2;" >> src/existing.js'));
  assert.match(reason || '', /Before editing src\/existing\.js/);
});

test('a tee target is gated', () => {
  routinePassed();
  assert.match(denial(runShellHook('printf x | tee -a notes/report.md')) || '', /notes\/report\.md/);
});

test('a target already checked, by Write or an earlier command, passes', () => {
  routinePassed(path.join(project, 'app', 'Foo.php'));
  assert.strictEqual(denial(runShellHook(HEREDOC_WRITE)), null);
});

test('devices, descriptors, the temp folder and paths outside the project are not gated', () => {
  routinePassed();
  const outside = path.join(root, 'elsewhere.txt');
  for (const command of ['make > /dev/null 2>&1', `echo x > ${path.join(hookTmp, 'scratch.txt')}`, `echo x > ${outside}`, 'echo x > $OUT']) {
    assert.strictEqual(denial(runShellHook(command)), null, command);
  }
});

test('an exempt glob and GATEGUARD_BASH_WRITES_DISABLED skip the check', () => {
  routinePassed();
  assert.strictEqual(denial(runShellHook(HEREDOC_WRITE, { env: { GATEGUARD_EXEMPT_GLOBS: 'app/**' } })), null);
  assert.strictEqual(denial(runShellHook(HEREDOC_WRITE, { env: { GATEGUARD_BASH_WRITES_DISABLED: '1' } })), null);
});

test('the check also runs when the routine gate is disabled', () => {
  assert.match(denial(runShellHook(HEREDOC_WRITE, { env: { GATEGUARD_BASH_ROUTINE_DISABLED: '1' } })) || '', /app\/Foo\.php/);
});

test('the routine gate still asks first, then the write, then the command runs', () => {
  assert.match(denial(runShellHook(HEREDOC_WRITE)) || '', /Before the first Bash command/);
  assert.match(denial(runShellHook(HEREDOC_WRITE)) || '', /Before creating app\/Foo\.php/);
  assert.strictEqual(denial(runShellHook(HEREDOC_WRITE)), null);
});

test('the recovery hint names the Bash hook and the narrow switch', () => {
  routinePassed();
  const reason = denial(runShellHook(HEREDOC_WRITE, { env: { ECC_SHOW_RECOVERY_HINTS: '1' } })) || '';
  assert.match(reason, /pre:bash:gateguard-fact-force/);
  assert.match(reason, /GATEGUARD_BASH_WRITES_DISABLED=1/);
});

test('PowerShell redirects are unchanged', () => {
  routinePassed();
  assert.strictEqual(denial(runShellHook('echo x > app/Foo.php', { tool: 'PowerShell' })), null);
});

fs.rmSync(root, { recursive: true, force: true });
console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
