/**
 * Tests for scripts/hooks/block-destructive-ops.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const hook = require('../../scripts/hooks/block-destructive-ops');

const preDispatcher = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'pre-bash-dispatcher.js');

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (error) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

const optedIn = { env: { ECC_BLOCK_DESTRUCTIVE: '1' } };

function runHook(command, toolName = 'Bash', options = optedIn) {
  const result = hook.run(JSON.stringify({ tool_name: toolName, tool_input: { command } }), options);
  return typeof result === 'object' ? result : { exitCode: 0, stderr: '' };
}

// Child processes get a copy; the shared process.env is never mutated.
function childEnv(overrides, omit = []) {
  const env = { ...process.env, ...overrides };
  for (const key of omit) delete env[key];
  return env;
}

let passed = 0;
let failed = 0;

console.log('\nblock-destructive-ops hook tests');
console.log('\u2500'.repeat(50));

const blocked = [
  ['Bash', 'rm -rf build'],
  ['Bash', 'sudo rm -r -f /var/data'],
  ['Bash', 'git push --force origin feature'],
  ['Bash', 'git push origin +main'],
  ['Bash', 'git push --force-with-lease origin main'],
  ['Bash', 'git reset --hard HEAD~3'],
  ['Bash', 'git clean -fd'],
  ['Bash', 'echo ok && bash -c "rm -rf dist"'],
  ['PowerShell', 'Remove-Item -Recurse -Force C:\\work\\repo'],
  // A leading search must not exempt a destructive operation later in the line.
  ['Bash', 'grep -r truncate src/ && truncate -s 0 data.db'],
  ['Bash', 'rg truncate src; psql -c "drop table users"'],
  ['Bash', 'grep -r truncate $(truncate -s 0 data.db)'],
  ['Bash', 'rg --pre truncate pattern src'],
  ['Bash', 'grep x f\necho DROP TABLE users | psql'],
  ['Bash', 'grep x f\ntruncate -s0 f'],
  ['Bash', 'grep x f\r\ntruncate -s0 f'],
  // A bare CR is not a separator, so DROP<CR>TABLE stays one SQL phrase.
  ['Bash', 'echo DROP\rTABLE users\\; | python3 -c \'import sqlite3,sys; sqlite3.connect("data.db").executescript(sys.stdin.read())\''],
  // Search output piped into a SQL client or shell is executed, not displayed.
  ['Bash', 'grep -i truncate migration.sql | psql'],
  ['Bash', 'grep -i truncate migration.sql | head | sh'],
  // sort hands its temp data to --compress-program (any unique prefix, quoted or not).
  ['Bash', 'grep -i truncate m.sql | sort -S 1K --compress-program=psql'],
  ['Bash', 'grep -i truncate m.sql | sort -S 1K "--compress-p" psql'],
  ['Bash', 'grep -i truncate m.sql | sort -S 1K {--compress-program=psql,-u}'],
  ['Bash', 'echo "$(grep -i truncate migration.sql | psql)"'],
  // rg launches programs even when the option is quoted or escaped.
  ['Bash', 'rg "--pre" truncate pattern data.db'],
  ['Bash', 'rg --p\\re truncate pattern data.db'],
  ['Bash', "rg '--hostname-bin' truncate pattern src"],
  ['Bash', 'rg --hostname-b\\in truncate pattern src'],
  ['Bash', '/tmp/x/grep truncate t'],
  // SQL split across lines is still one statement.
  ['Bash', 'echo DROP\nTABLE users | sqlite3 data.db'],
  ['Bash', 'grep x f\necho DELETE\nFROM users | psql'],
  // Redirections, groups, substitutions and brace/glob expansion void the search exemption.
  ['Bash', 'grep truncate migration.sql > data.db'],
  ['Bash', 'grep truncate migration.sql | head > data.db'],
  ['Bash', '{ grep truncate m.sql; } | psql'],
  ['Bash', '(grep truncate m.sql | head) | sh'],
  ['Bash', 'grep truncate <(cat m.sql)'],
  ['Bash', 'rg --{pre,pre}=sh truncate m.sh'],
  ['Bash', 'rg --p* truncate src'],
  ['Bash', 'grep -i truncate m.sql | rg --pre=sh x m.sh'],
  // PowerShell keeps the conservative SQL match; the exemption follows Bash rules.
  ['PowerShell', 'grep -r truncate src/'],
  ['PowerShell', 'cat src/utils/truncate.ts'],
  ['PowerShell', 'git add src/utils/truncate.ts'],
  // #4500: real truncation, SQL-file execution, scripts, tasks, and unsafe flags stay blocked.
  ['Bash', 'cat truncate.sql | psql app'],
  ['Bash', 'docker exec -i db psql app < truncate.sql'],
  ['Bash', 'kubectl exec db -- psql -f truncate.sql'],
  ['Bash', 'echo -s 0 data.db | sudo -u git xargs bin/truncate'],
  ['Bash', 'git config alias.t !bin/truncate && git t -s 0 data.db'],
  ['Bash', './truncate.sh'],
  ['Bash', 'npm run truncate-db'],
  ['Bash', 'make truncate-db'],
  ['Bash', 'loader --mode=truncate-all'],
  ['Bash', 'truncate -s 0 data.db'],
  ['Bash', 'cat src/utils/truncate.ts > data.db'],
  ['Bash', 'cat src/utils/truncate.ts && truncate -s 0 data.db'],
  ['Bash', 'cat $(truncate -s 0 data.db)'],
  ['Bash', '/tmp/x/cat src/utils/truncate.ts'],
  ['Bash', "'cat' src/utils/truncate.ts"],
  ['Bash', 'FOO=1 cat src/utils/truncate.ts'],
  ['Bash', 'git -c core.fsmonitor=truncate status'],
  ['Bash', 'git --exec-path=/tmp/truncate status'],
  ['Bash', 'git log --output=data.db --grep=truncate'],
  ['Bash', 'git log --out=data.db --grep=truncate'],
  ['Bash', 'git diff --ext-diff src/utils/truncate.ts'],
  ['Bash', 'git diff --textconv src/utils/truncate.ts'],
  ['Bash', 'git push --force origin fix/truncate'],
  ['Bash', 'git push --receive-pack=truncate origin fix/truncate'],
  ['Bash', 'git push --receiv=truncate origin fix/truncate'],
  ['Bash', 'git merge -s truncate fix/truncate'],
  ['Bash', 'git mv -f src/a.ts src/utils/truncate.ts'],
  ['Bash', 'git branch -D fix/truncate'],
  ['Bash', 'git branch -f truncate HEAD'],
  ['Bash', 'git branch --delete --forc truncate'],
  ['Bash', 'git checkout -B truncate HEAD'],
  ['Bash', 'git switch -C truncate HEAD'],
  ['Bash', 'git switch --discard-chang truncate'],
  ['Bash', 'git push --force-with-l origin main truncate'],
  ['Bash', 'git checkout -- src/utils/truncate.ts'],
  ['Bash', 'git checkout truncate.txt'],
  ['Bash', 'git checkout --pathspec-from-file=truncate.txt'],
  ['Bash', 'git checkout -b fix/truncate --pathspec-from-file=paths.txt'],
  ['Bash', 'git add DROP TABLE users'],
  ['Bash', 'npx truncate-db'],
  ['Bash', 'npx -c truncate'],
  ['Bash', 'npx -c vitest run truncate.test.ts'],
  ['Bash', 'npx -p evil vitest run truncate.test.ts'],
  ['Bash', 'npx vitest run truncate.test.ts --outputFile=data.db'],
  ['Bash', 'npx vitest run truncate.sql'],
  ['Bash', 'vitest --reporter=./evil.js truncate.test.ts'],
  ['Bash', 'vitest --reporters=verbose truncate.test.ts'],
  ['Bash', 'npx jest --config=truncate.config.js'],
  ['Bash', 'npx jest --reporters=./truncate.js'],
  ['Bash', 'npx mocha --reporter ./truncate-reporter.js'],
  ['Bash', 'mocha --node-option=eval=1 truncate.test.js'],
  ['Bash', 'mocha -n eval=1 truncate.test.js'],
  ['Bash', 'npx vitest run truncate.test.ts --reporter=VERBOSE'],
  ['Bash', 'npm test -- -r ./truncate.js'],
  ['Bash', 'pnpm test -- -r ./truncate.js'],
  ['Bash', 'yarn test -- -c ./truncate.config.js'],
  ['Bash', 'bun test --preload=./evil.js truncate.test.ts'],
  ['Bash', 'node truncate.js'],
  ['Bash', 'node --test --test-reporter-destination=data.db tests/truncate.test.js'],
  ['Bash', 'node --test --test-reporter=./truncate.cjs ok.test.cjs'],
  ['Bash', 'node --test --test-reporter ./truncate.cjs ok.test.cjs'],
  ['Bash', 'node --test --test-reporter=SPEC tests/truncate.test.js'],
  ['Bash', 'node --test -r ./evil.js tests/truncate.test.js'],
  ['Bash', 'pytest --junit-xml=data.db -k truncate tests/'],
  ['Bash', 'pytest --debug=data.db -k truncate tests/'],
  ['Bash', 'pytest -p truncate test_ok.py'],
  ['Bash', 'pytest -ptruncate -k truncate test_ok.py'],
  ['Bash', 'pytest -vptruncate tests/truncate.py'],
  ['Bash', 'go test -exec truncate ./pkg/truncate'],
  ['Bash', 'go test ./pkg/truncate -test.cpuprofile=data.db'],
  ['Bash', 'git branch -C existing fix/truncate'],
  ['Bash', 'git push origin :fix/truncate'],
  ['Bash', 'vitest run truncate.test.ts --reporter=junit --outputFile.junit=data.db'],
  ['Bash', 'npm test -- --test-reporter=./truncate.cjs'],
  ['Bash', 'npm test -- --test-reporter-destination=truncate.txt'],
  ['Bash', 'go test -toolexec=./truncate.sh ./...'],
  ['Bash', 'go test -toolexec truncate ./pkg/truncate'],
  ['Bash', 'cat src/utils/truncate.ts | rg --pre=sh x'],
];

for (const [tool, command] of blocked) {
  if (test(`blocks ${tool}: ${command}`, () => {
    const r = runHook(command, tool);
    assert.strictEqual(r.exitCode, 2, `expected exit 2, got ${r.exitCode}`);
    assert.ok(r.stderr.includes('BLOCKED'), `stderr should contain BLOCKED: ${r.stderr}`);
  })) passed++; else failed++;
}

const allowed = [
  'ls -la',
  'rm notes.txt',
  'git push origin feature',
  'git push --force-with-lease origin feature',
  'git commit -m "explain why rm -rf was removed"',
  'echo "git push --force"',
  // SQL keywords used as search data.
  'grep -r truncate src/',
  'grep -rn "drop table" migrations/',
  'rg -i "delete from" src',
  'rg truncate src | head -5',
  'grep -ri truncate src | grep -v test | wc -l',
  "grep -rn truncate --include='*.sql' .",
  // #4500: file paths, branch names, and test-runner targets containing `truncate`.
  'git add src/utils/truncate.ts',
  'git add --force src/utils/truncate.ts',
  'git checkout -btruncateBranch',
  'git branch -c existing fix/truncate',
  'cat src/utils/truncate.ts',
  'npx vitest run truncate.test.ts',
  'git checkout -b fix/truncate-names',
  'git checkout -b fix/truncate',
  'git checkout -b truncate',
  'git checkout -btruncateBranch',
  'git checkout -btruncateBranch origin/truncate',
  'git add --pathspec-from-file=truncate-paths.txt',
  'git switch -c fix/truncate-names',
  'git diff src/utils/truncate.ts | head -20',
  'git log --grep=truncate',
  'git -C repo add src/utils/truncate.ts',
  'git --no-pager show HEAD:src/utils/truncate.ts',
  'git push -u origin fix/truncate-names',
  'cat src/truncate/index.ts',
  'cat src/utils/truncate.ts | wc -l',
  'npx jest -t truncate',
  'npx --no-install vitest run truncate.test.ts',
  'vitest run src/utils/truncate.test.ts',
  'vitest --reporter=verbose truncate.test.ts',
  'vitest --reporter verbose truncate.test.ts',
  'vitest -tcheck truncate.test.ts',
  'npm test -- truncate.test.ts',
  'npm test -- -tcheck truncate.test.ts',
  'bun test truncate.test.ts',
  'node --test --test-reporter=spec tests/truncate.test.js',
  'pytest tests/test_truncate.py -k truncate',
  'pytest -kcheck tests/truncate.py',
  'pytest -vkcheck tests/truncate.py',
  'cargo test --package utils truncate',
  'go test ./pkg/truncate',
  'go test --test.run=Truncate ./...',
];

for (const command of allowed) {
  if (test(`allows: ${command}`, () => {
    assert.strictEqual(runHook(command).exitCode, 0);
  })) passed++; else failed++;
}

if (test('allows everything when ECC_BLOCK_DESTRUCTIVE is unset', () => {
  assert.strictEqual(runHook('rm -rf build', 'Bash', { env: {} }).exitCode, 0);
})) passed++; else failed++;

if (test('passes unparseable input through unchanged', () => {
  assert.strictEqual(hook.run('not json', optedIn), 'not json');
})) passed++; else failed++;

if (test('pre dispatcher hard-blocks when opted in, even on retry', () => {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } });
  const env = childEnv({ ECC_HOOK_PROFILE: 'minimal', ECC_BLOCK_DESTRUCTIVE: '1' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = spawnSync('node', [preDispatcher], { input, encoding: 'utf8', env, timeout: 10000 });
    assert.strictEqual(r.status, 2, `attempt ${attempt + 1}: expected exit 2, got ${r.status}: ${r.stderr}`);
    assert.ok(r.stderr.includes('BLOCKED: destructive command'), `unexpected stderr: ${r.stderr}`);
  }
})) passed++; else failed++;

if (test('pre dispatcher leaves it off by default', () => {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } });
  const env = childEnv({ ECC_HOOK_PROFILE: 'minimal' }, ['ECC_BLOCK_DESTRUCTIVE']);
  const r = spawnSync('node', [preDispatcher], { input, encoding: 'utf8', env, timeout: 10000 });
  assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
})) passed++; else failed++;

if (test('pre dispatcher blocks before auto-tmux-dev rewrites a dev-server command', () => {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf build; npm run dev' } });
  const env = childEnv({ ECC_HOOK_PROFILE: 'standard', ECC_BLOCK_DESTRUCTIVE: '1', ECC_DISABLED_HOOKS: 'pre:bash:gateguard-fact-force' });
  const r = spawnSync('node', [preDispatcher], { input, encoding: 'utf8', env, timeout: 10000 });
  assert.strictEqual(r.status, 2, `expected exit 2, got ${r.status}: ${r.stdout}`);
  assert.ok(!r.stdout.includes('tmux') && !r.stdout.includes('cmd /k'), `command was rewritten: ${r.stdout}`);
})) passed++; else failed++;

const root = path.join(__dirname, '..', '..');

function powerShellEntry() {
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  const route = hooks.hooks.PreToolUse.find(entry => entry.matcher === 'PowerShell');
  return route.hooks.find(h => h.command.includes('pre:powershell:block-destructive-ops'));
}

if (test('configured PowerShell route hard-blocks on retry when opted in', () => {
  const entry = powerShellEntry();
  assert.ok(entry, 'PowerShell route should run block-destructive-ops');
  const input = JSON.stringify({ tool_name: 'PowerShell', tool_input: { command: 'Remove-Item -Recurse -Force C:/work/repo' } });
  const env = childEnv({ CLAUDE_PLUGIN_ROOT: root, ECC_HOOK_PROFILE: 'standard', ECC_BLOCK_DESTRUCTIVE: '1' }, ['ECC_DISABLED_HOOKS']);
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = spawnSync(entry.command, { cwd: root, env, input, encoding: 'utf8', shell: true, timeout: 15000 });
    assert.strictEqual(r.status, 2, `attempt ${attempt + 1}: expected exit 2, got ${r.status}: ${r.stderr}`);
  }
  delete env.ECC_BLOCK_DESTRUCTIVE;
  const off = spawnSync(entry.command, { cwd: root, env, input, encoding: 'utf8', shell: true, timeout: 15000 });
  assert.strictEqual(off.status, 0, `expected exit 0 when not opted in, got ${off.status}: ${off.stderr}`);
})) passed++; else failed++;

// Both PowerShell protection hooks, run as hooks.json registers them, against a
// private state and home directory. The commands are only classified.
if (test('configured PowerShell hooks deny an early or replaced script block call', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  const route = hooks.hooks.PreToolUse.find(entry => entry.matcher === 'PowerShell');
  const entryFor = id => route.hooks.find(h => h.command.includes(id));
  const gateguard = entryFor('pre:powershell:gateguard-fact-force');
  const blocker = entryFor('pre:powershell:block-destructive-ops');
  assert.ok(gateguard && blocker, 'PowerShell route should run both protection hooks');

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-ps-hooks-'));
  try {
    const env = childEnv({
      CLAUDE_PLUGIN_ROOT: root, ECC_HOOK_PROFILE: 'standard', ECC_BLOCK_DESTRUCTIVE: '1',
      GATEGUARD_STATE_DIR: path.join(scratch, 'state'), HOME: scratch, USERPROFILE: scratch,
      CLAUDE_SESSION_ID: 'powershell-binding-order', ECC_SESSION_ID: 'powershell-binding-order'
    }, ['ECC_DISABLED_HOOKS', 'ECC_GATEGUARD', 'GATEGUARD_DISABLED', 'CLAUDE_TRANSCRIPT_PATH', 'GATEGUARD_ALLOW_COMMAND_PROBES']);
    const spawn = (entry, command, extraEnv = {}) => spawnSync(entry.command, {
      cwd: root, env: { ...env, ...extraEnv }, shell: true, encoding: 'utf8', timeout: 15000,
      input: JSON.stringify({ tool_name: 'PowerShell', tool_input: { command }, session_id: 'powershell-binding-order' })
    });
    const decision = result => {
      assert.strictEqual(result.status, 0, result.stderr);
      // An allow writes nothing.
      return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision : 'allow';
    };
    const unsafe = [
      '$b = $env:P\n& $b -Force C:/tmp/demo\nforeach ($x in 1) { $x }\n$b = { Get-Date }',
      '`a`a`a`a;$b={1};$b=$env:P;& $b',
      '$b = { Remove-Item -Force C:/tmp/demo }\n& { $b = { Get-Date } }\n& $b',
      '$b = { Get-Date }\nfunction f { $b = $env:P; g }\nfunction g { & $b }\nf',
      // What a function finds in the scopes that invoke it: a replacement that
      // deletes, a caller that may bind nothing, and a second caller that does not.
      'function g { & $b }\nfunction f { $b = $env:P; $b = { Remove-Item -Force C:/tmp/demo }; g }\nf',
      'function g { & $b }\nfunction f { if ($x) { $b = { Get-Date } }; g }\nf',
      'function g { & $b }\nfunction f { g }\nfunction h { $b = { Get-Date }; g }\nf; h',
      `${Array.from({ length: 3000 }, (_, i) => `function f${i} { ${i === 2999 ? '& $b' : `f${i + 1}`} }`).join('\n')}\nfunction s { $b = $env:P; f0 }\ns`
    ];
    const benignCommands = [
      '$b = { Get-Date }\nforeach ($x in 1) { $x }\n& $b',
      // The caller's current block decides, whatever it replaced or is around it.
      '$b = $env:P\nfunction g { & $b }\nfunction f { $b = $env:P; $b = { Get-Date }; g }\nf'
    ];

    for (const command of unsafe) {
      assert.strictEqual(spawn(blocker, command).status, 2, `block-destructive-ops should deny ${command}`);
      assert.strictEqual(decision(spawn(gateguard, command)), 'deny', `GateGuard should deny ${command}`);
    }
    // The opt-in for version probes clears a probe, not an earlier unsafe call.
    const probes = { GATEGUARD_ALLOW_COMMAND_PROBES: '1' };
    const probe = '$p = (Get-Command python).Source; & $p --version';
    assert.strictEqual(spawn(blocker, probe).status, 2, 'a probe should be denied without the opt-in');
    assert.strictEqual(spawn(blocker, probe, probes).status, 0, 'a probe should pass with the opt-in');
    const early = `$p = $env:P\n& $p --version\n${probe}`;
    assert.strictEqual(spawn(blocker, early, probes).status, 2, 'block-destructive-ops should deny the early call');
    assert.strictEqual(decision(spawn(gateguard, early, probes)), 'deny', 'GateGuard should deny the early call');
    // The routine shell gate asks once; a benign command then goes through.
    for (const benign of benignCommands) {
      spawn(gateguard, benign);
      assert.notStrictEqual(decision(spawn(gateguard, benign)), 'deny', `GateGuard should allow ${benign}`);
      const allowed = spawn(blocker, benign);
      assert.strictEqual(allowed.status, 0, `block-destructive-ops should allow ${benign}: ${allowed.stderr}`);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
})) passed++; else failed++;

// Input over the cap is cut mid-JSON; the hook cannot parse it, so the
// runner must fail closed instead of letting a recursive delete through.
const truncatedInput = JSON.stringify({
  tool_name: 'PowerShell',
  tool_input: { command: 'Remove-Item -Recurse -Force C:/work/repo; # ' + 'x'.repeat(4096) }
});

if (test('PowerShell route blocks truncated input when opted in (GateGuard off, minimal)', () => {
  const entry = powerShellEntry();
  const env = childEnv(
    { CLAUDE_PLUGIN_ROOT: root, ECC_HOOK_PROFILE: 'minimal', ECC_GATEGUARD: 'off', ECC_HOOK_INPUT_MAX_BYTES: '512', ECC_BLOCK_DESTRUCTIVE: '1' },
    ['ECC_DISABLED_HOOKS']
  );
  const r = spawnSync(entry.command, { cwd: root, env, input: truncatedInput, encoding: 'utf8', shell: true, timeout: 15000 });
  assert.strictEqual(r.status, 2, `expected exit 2, got ${r.status}: ${r.stderr}`);
  assert.ok(r.stderr.includes('pre:powershell:block-destructive-ops'), `unexpected stderr: ${r.stderr}`);

  const off = spawnSync(entry.command, {
    cwd: root,
    env: childEnv({ ...env, ECC_BLOCK_DESTRUCTIVE: '' }),
    input: truncatedInput,
    encoding: 'utf8',
    shell: true,
    timeout: 15000
  });
  assert.strictEqual(off.status, 0, `expected exit 0 when not opted in, got ${off.status}: ${off.stderr}`);
})) passed++; else failed++;

if (test('pre dispatcher blocks truncated input with GateGuard off', () => {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf build # ' + 'x'.repeat(4096) } });
  const env = childEnv({ ECC_HOOK_PROFILE: 'minimal', ECC_GATEGUARD: 'off', ECC_HOOK_INPUT_MAX_BYTES: '512', ECC_BLOCK_DESTRUCTIVE: '1' });
  const r = spawnSync('node', [preDispatcher], { input, encoding: 'utf8', env, timeout: 10000 });
  assert.strictEqual(r.status, 2, `expected exit 2, got ${r.status}: ${r.stderr}`);
})) passed++; else failed++;

if (test('configured ripgrep needs an unambiguous leading no-config option for the search exemption', () => {
  const env = childEnv({
    ECC_HOOK_PROFILE: 'minimal', ECC_GATEGUARD: 'off', ECC_BLOCK_DESTRUCTIVE: '1',
    RIPGREP_CONFIG_PATH: path.join(root, 'review-ripgrep-config')
  });
  const cases = [
    ['rg truncate src', 2],
    ['grep truncate src | rg x', 2],
    ['rg -- --no-config truncate src', 2],
    ['rg -e --no-config truncate src', 2],
    ['rg --no-config truncate src', 0],
    ["rg '--no-config' truncate src", 0],
    ['grep truncate src | rg --no-config x', 0],
    ["rg --no-config truncate 'file|name'", 0],
    ['cat src/utils/truncate.ts | rg x', 2],
    ['cat src/utils/truncate.ts | rg --no-config x', 0],
  ];
  for (const [command, expected] of cases) {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
    const result = spawnSync(process.execPath, [preDispatcher], {
      input, encoding: 'utf8', env, timeout: 10000
    });
    assert.strictEqual(result.status, expected, `${command}: ${result.stderr}`);
  }
})) passed++; else failed++;

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
