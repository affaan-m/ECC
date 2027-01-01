/**
 * Tests for scripts/hooks/post-edit-accumulator.js and
 *           scripts/hooks/stop-format-typecheck.js
 *
 * Run with: node tests/hooks/stop-format-typecheck.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const accumulator = require('../../scripts/hooks/post-edit-accumulator');
const {
  getPerBatchBudgetMs,
  getTotalBudgetMs,
  isPluginClonePath,
  diagnosticMatchesFile,
  parseAccumulator,
} = require('../../scripts/hooks/stop-format-typecheck');


function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;

// Keep accumulator fixtures private, including subprocess hook invocations.
const accumulatorTempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-stop-fixtures-')));
const originalTempEnv = Object.fromEntries(['TMPDIR', 'TMP', 'TEMP'].map(key => [key, process.env[key]]));
for (const key of Object.keys(originalTempEnv)) process.env[key] = accumulatorTempRoot;
process.on('exit', () => fs.rmSync(accumulatorTempRoot, { recursive: true, force: true }));

// Use a unique session ID for tests so we don't pollute real sessions
const TEST_SESSION_ID = `test-${Date.now()}`;
const origSessionId = process.env.CLAUDE_SESSION_ID;
const origEccSessionId = process.env.ECC_SESSION_ID;
process.env.CLAUDE_SESSION_ID = TEST_SESSION_ID;
delete process.env.ECC_SESSION_ID;

function getAccumFile() {
  return path.join(accumulatorTempRoot, `ecc-edited-${TEST_SESSION_ID}.txt`);
}

function cleanAccumFile() {
  try { fs.unlinkSync(getAccumFile()); } catch { /* doesn't exist */ }
}

// ── post-edit-accumulator.js ─────────────────────────────────────

console.log('\npost-edit-accumulator: pass-through behavior');
console.log('=============================================\n');

if (test('returns original input unchanged', () => {
  cleanAccumFile();
  const input = JSON.stringify({ tool_input: { file_path: '/tmp/x.ts' } });
  const result = accumulator.run(input);
  assert.strictEqual(result, input);
  cleanAccumFile();
})) passed++; else failed++;

if (test('returns original input for invalid JSON', () => {
  cleanAccumFile();
  const input = 'not json';
  const result = accumulator.run(input);
  assert.strictEqual(result, input);
})) passed++; else failed++;

if (test('returns original input when no file_path', () => {
  cleanAccumFile();
  const input = JSON.stringify({ tool_input: { command: 'ls' } });
  const result = accumulator.run(input);
  assert.strictEqual(result, input);
  cleanAccumFile();
})) passed++; else failed++;

console.log('\npost-edit-accumulator: file accumulation');
console.log('=========================================\n');

if (test('creates accumulator file for a .ts file', () => {
  cleanAccumFile();
  const input = JSON.stringify({ tool_input: { file_path: '/tmp/foo.ts' } });
  accumulator.run(input);
  const accumFile = getAccumFile();
  assert.ok(fs.existsSync(accumFile), 'accumulator file should exist');
  const lines = fs.readFileSync(accumFile, 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.includes('/tmp/foo.ts'));
  cleanAccumFile();
})) passed++; else failed++;

if (test('accumulates multiple files across calls', () => {
  cleanAccumFile();
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/a.ts' } }));
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/b.tsx' } }));
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/c.js' } }));
  const lines = fs.readFileSync(getAccumFile(), 'utf8').split('\n').filter(Boolean);
  assert.deepStrictEqual(lines, ['/tmp/a.ts', '/tmp/b.tsx', '/tmp/c.js']);
  cleanAccumFile();
})) passed++; else failed++;

if (test('all appended paths are preserved including duplicates (dedup is Stop hook responsibility)', () => {
  cleanAccumFile();
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/a.ts' } }));
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/b.ts' } }));
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/a.ts' } })); // duplicate
  const lines = fs.readFileSync(getAccumFile(), 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 3); // all three appends land
  assert.strictEqual(new Set(lines).size, 2); // two unique paths
  cleanAccumFile();
})) passed++; else failed++;

if (test('accumulates Write tool file_path', () => {
  cleanAccumFile();
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/new-file.ts' } }));
  const lines = fs.readFileSync(getAccumFile(), 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.includes('/tmp/new-file.ts'));
  cleanAccumFile();
})) passed++; else failed++;

if (test('accumulates MultiEdit edits array paths', () => {
  cleanAccumFile();
  accumulator.run(JSON.stringify({
    tool_input: {
      edits: [
        { file_path: '/tmp/multi-a.ts', old_string: 'a', new_string: 'b' },
        { file_path: '/tmp/multi-b.tsx', old_string: 'c', new_string: 'd' },
        { file_path: '/tmp/skip.md', old_string: 'e', new_string: 'f' }
      ]
    }
  }));
  const lines = fs.readFileSync(getAccumFile(), 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.includes('/tmp/multi-a.ts'));
  assert.ok(lines.includes('/tmp/multi-b.tsx'));
  assert.ok(!lines.includes('/tmp/skip.md'), 'non-JS/TS should be excluded');
  cleanAccumFile();
})) passed++; else failed++;

if (test('does not create accumulator file for non-JS/TS files', () => {
  cleanAccumFile();
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/README.md' } }));
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/styles.css' } }));
  assert.ok(!fs.existsSync(getAccumFile()), 'no accumulator for non-JS/TS files');
})) passed++; else failed++;

if (test('handles .tsx and .jsx extensions', () => {
  cleanAccumFile();
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/comp.tsx' } }));
  accumulator.run(JSON.stringify({ tool_input: { file_path: '/tmp/comp.jsx' } }));
  const lines = fs.readFileSync(getAccumFile(), 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.includes('/tmp/comp.tsx'));
  assert.ok(lines.includes('/tmp/comp.jsx'));
  cleanAccumFile();
})) passed++; else failed++;

// ── stop-format-typecheck: accumulator teardown ──────────────────

console.log('\nstop-format-typecheck: accumulator cleanup');
console.log('==========================================\n');

if (test('stop hook removes accumulator file after reading it', () => {
  cleanAccumFile();
  // Write a fake accumulator with a non-existent file so no real formatter runs
  fs.writeFileSync(getAccumFile(), '/nonexistent/file.ts\n', 'utf8');
  assert.ok(fs.existsSync(getAccumFile()), 'accumulator should exist before stop hook');

  // Require the stop hook and invoke main() directly via its stdin entry.
  // We simulate the stdin+stdout flow by spawning node and feeding empty stdin.
  const { execFileSync } = require('child_process');
  const stopScript = path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js');
  try {
    execFileSync('node', [stopScript], {
      input: '{}',
      env: { ...process.env, CLAUDE_SESSION_ID: TEST_SESSION_ID },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000
    });
  } catch {
    // tsc/formatter may fail for the nonexistent file — that's OK
  }

  assert.ok(!fs.existsSync(getAccumFile()), 'accumulator file should be deleted by stop hook');
})) passed++; else failed++;

if (test('stop hook is a no-op when no accumulator exists', () => {
  cleanAccumFile();
  const { execFileSync } = require('child_process');
  const stopScript = path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js');
  // Should exit cleanly with no errors
  execFileSync('node', [stopScript], {
    input: '{}',
    env: { ...process.env, CLAUDE_SESSION_ID: TEST_SESSION_ID },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 10000
  });
})) passed++; else failed++;

if (test('parseAccumulator deduplicates repeated paths', () => {
  const raw = '/tmp/a.ts\n/tmp/b.ts\n/tmp/a.ts\n/tmp/a.ts\n/tmp/c.js\n';
  const result = parseAccumulator(raw);
  assert.deepStrictEqual(result, ['/tmp/a.ts', '/tmp/b.ts', '/tmp/c.js']);
})) passed++; else failed++;

if (test('parseAccumulator ignores blank lines and trims whitespace', () => {
  const raw = '  /tmp/a.ts  \n\n/tmp/b.ts\n\n';
  const result = parseAccumulator(raw);
  assert.deepStrictEqual(result, ['/tmp/a.ts', '/tmp/b.ts']);
})) passed++; else failed++;

if (test('getTotalBudgetMs honors a bounded dispatcher budget', () => {
  assert.strictEqual(
    getTotalBudgetMs({ ECC_STOP_FORMAT_TYPECHECK_BUDGET_MS: '210000' }),
    210000
  );
  assert.strictEqual(
    getTotalBudgetMs({ ECC_STOP_FORMAT_TYPECHECK_BUDGET_MS: '999999' }),
    270000
  );
  assert.strictEqual(
    getTotalBudgetMs({ ECC_STOP_FORMAT_TYPECHECK_BUDGET_MS: 'invalid' }),
    270000
  );
})) passed++; else failed++;

if (test('getPerBatchBudgetMs always returns a positive child timeout', () => {
  assert.strictEqual(getPerBatchBudgetMs(210000, 2), 105000);
  assert.strictEqual(getPerBatchBudgetMs(210000, 210001), 1);
  assert.strictEqual(getPerBatchBudgetMs(210000, 0), 60000);
})) passed++; else failed++;

if (test('matches forward-slash TypeScript paths against Windows edited paths', () => {
  const candidates = new Set(['C:\\project\\src\\broken.ts', 'src\\broken.ts']);
  assert.strictEqual(diagnosticMatchesFile('src/broken.ts(1,14): error TS2322', candidates), true);
  assert.strictEqual(diagnosticMatchesFile('src/other.ts(1,14): error TS2322', candidates), false);

})) passed++; else failed++;

if (test('matches a diagnostic by the file it names, not by a substring of the line', () => {
  const rootIndex = new Set(['/project/index.ts', 'index.ts']);
  assert.strictEqual(diagnosticMatchesFile('index.ts(1,14): error TS2322: Type', rootIndex), true);
  assert.strictEqual(diagnosticMatchesFile('src/index.ts(1,14): error TS2322: Type', rootIndex), false);
  const utils = new Set(['/project/src/utils.ts', 'src/utils.ts']);
  assert.strictEqual(diagnosticMatchesFile('web/src/utils.ts(2,1): error TS2304: Cannot find name', utils), false);
  assert.strictEqual(diagnosticMatchesFile("app.ts(3,1): error TS2307: Cannot find module './src/utils.ts'", utils), false);
  assert.strictEqual(diagnosticMatchesFile('src/(group)/page.tsx(3,5): error TS2322', new Set(['src/(group)/page.tsx'])), true);
  assert.strictEqual(diagnosticMatchesFile("  Type 'string' is not assignable to type 'number'.", utils), false);
})) passed++; else failed++;

if (test('Stop reports a diagnostic only for its edited file and forwards it through the lifecycle runner', () => {
  const { spawnSync } = require('child_process');
  const projectDir = fs.mkdtempSync(path.join(accumulatorTempRoot, 'ts-project-'));
  const binDir = path.join(projectDir, 'bin');
  fs.mkdirSync(path.join(projectDir, 'src'));
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(projectDir, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(projectDir, 'index.ts'), 'export const ok = 1;\n');
  fs.writeFileSync(path.join(projectDir, 'src', 'index.ts'), 'export const bad: number = "x";\n');
  const diagnostic = "src/index.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
  const fakeTsc = path.join(binDir, 'fake-tsc.js');
  fs.writeFileSync(fakeTsc, `process.stdout.write(${JSON.stringify(`${diagnostic}\n`)});\nprocess.exitCode = 2;\n`);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'npx.cmd'), `@echo off\r\nnode "${fakeTsc}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(binDir, 'npx'), `#!/usr/bin/env node\nrequire(${JSON.stringify(fakeTsc)});\n`);
    fs.chmodSync(path.join(binDir, 'npx'), 0o755);
  }
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const stopScript = path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js');
  const runStop = (editedFile, input = '{}', args = [stopScript]) => {
    fs.writeFileSync(getAccumFile(), editedFile + '\n');
    return spawnSync(process.execPath, args, {
      input,
      env: {
        ...process.env,
        CLAUDE_SESSION_ID: TEST_SESSION_ID,
        CLAUDE_PLUGIN_ROOT: path.resolve(__dirname, '../..'),
        ECC_HOOKS_ENABLED: 'true',
        ECC_HOOK_PROFILE: 'standard',
        ECC_DISABLED_HOOKS: '',
        ECC_DRY_RUN: '',
        ECC_STOP_BUILD_FIX: '1',
        [pathKey]: binDir + path.delimiter + process.env[pathKey],
      },
      encoding: 'utf8',
      timeout: 10000,
    });
  };
  try {
    const root = runStop(path.join(projectDir, 'index.ts'));
    assert.ok(!root.stderr.includes('TypeScript errors'), root.stderr);
    const editedFile = path.join(projectDir, 'src', 'index.ts');
    const nested = runStop(editedFile);
    assert.ok(nested.stderr.includes('TypeScript errors in index.ts:\n' + diagnostic), nested.stderr);

    const input = JSON.stringify({ session_id: TEST_SESSION_ID, hook_event_name: 'Stop', stop_hook_active: false });
    const bootstrap = path.join(path.dirname(stopScript), 'lifecycle-hook-bootstrap.js');
    const result = runStop(editedFile, input, [
      bootstrap, 'stop:format-typecheck', 'scripts/hooks/stop-format-typecheck.js', 'standard,strict', '10000',
    ]);
    assert.strictEqual(result.status, 0, result.error?.message || result.stderr);
    const decision = JSON.parse(result.stdout);
    assert.strictEqual(decision.decision, 'block');
    assert.ok(decision.reason.includes('/build-fix'));
    assert.ok(decision.reason.endsWith(diagnostic.replace('src/index.ts', editedFile)));
  } finally {
    cleanAccumFile();
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
})) passed++; else failed++;

// Runs the Stop hook for an edited src/index.ts in a project whose tsc is the
// script `fakeTscSource`. Returns the hook's result and the edited file's path.
function runStopWithFakeTsc(fakeTscSource, extraEnv = {}, waitForExit = false, configs = { 'tsconfig.json': '{}' }) {
  const { spawnSync } = require('child_process');
  const projectDir = fs.mkdtempSync(path.join(accumulatorTempRoot, 'ts-fake-tsc-'));
  const exitMarker = path.join(projectDir, 'tsc-exited');
  const pidMarker = path.join(projectDir, 'tsc-pid');
  const binDir = path.join(projectDir, 'bin');
  fs.mkdirSync(path.join(projectDir, 'src'));
  fs.mkdirSync(binDir);
  for (const [name, text] of Object.entries(configs)) {
    fs.mkdirSync(path.dirname(path.join(projectDir, name)), { recursive: true });
    fs.writeFileSync(path.join(projectDir, name), text);
  }
  const editedFile = path.join(projectDir, 'src', 'index.ts');
  fs.writeFileSync(editedFile, 'export const bad: number = "x";\n');
  const fakeTsc = path.join(binDir, 'fake-tsc.js');
  const exitHook = waitForExit
    ? `const markTscExit = () => require('fs').writeFileSync(${JSON.stringify(exitMarker)}, 'done');\n` +
      `require('fs').writeFileSync(${JSON.stringify(pidMarker)}, String(process.pid));\n` +
      `process.on('SIGTERM', () => { markTscExit(); process.exit(0); });\nprocess.on('exit', markTscExit);\n`
    : '';
  fs.writeFileSync(fakeTsc, exitHook + fakeTscSource);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'npx.cmd'), `@echo off\r\nnode "${fakeTsc}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(binDir, 'npx'), `#!/usr/bin/env node\nrequire(${JSON.stringify(fakeTsc)});\n`);
    fs.chmodSync(path.join(binDir, 'npx'), 0o755);
  }
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  try {
    fs.writeFileSync(getAccumFile(), editedFile + '\n');
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js')], {
      input: JSON.stringify({ session_id: TEST_SESSION_ID, hook_event_name: 'Stop', stop_hook_active: false }),
      env: {
        ...process.env,
        CLAUDE_SESSION_ID: TEST_SESSION_ID,
        [pathKey]: binDir + path.delimiter + process.env[pathKey],
        ...extraEnv,
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    return { result, editedFile };
  } finally {
    cleanAccumFile();
    // On Windows a timed-out tsc can outlive its cmd.exe shim for a moment,
    // still holding the project as its working directory.
    if (waitForExit) {
      const deadline = Date.now() + 15000;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(exitMarker) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 50);
      assert.ok(fs.existsSync(exitMarker), 'fake tsc must exit before fixture cleanup');
      const pid = Number(fs.readFileSync(pidMarker, 'utf8'));
      const alive = () => {
        try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
      };
      const processDeadline = Date.now() + 15000;
      while (alive() && Date.now() < processDeadline) Atomics.wait(pause, 0, 0, 50);
      assert.ok(!alive(), 'fake tsc process must release its working directory');
    }
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
  }
}

const EDITED_FILE_ERROR = "src/index.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
const OTHER_FILE_ERROR = "src/legacy.ts(1,10): error TS7006: Parameter 'x' implicitly has an 'any' type.\n";

// A fake tsc that prints the edited file's error, then `count` pre-existing
// errors from another file, and fails.
function tscPrintingErrors(count) {
  return `process.stdout.write(${JSON.stringify(`${EDITED_FILE_ERROR}\n`)} + ${JSON.stringify(OTHER_FILE_ERROR)}.repeat(${count}));\n` +
    'process.exitCode = 2;\n';
}

if (test('Stop still reports edited-file errors when tsc prints more than 1 MiB', () => {
  // About 1.6 MB, past Node's 1 MiB spawnSync default.
  const { result, editedFile } = runStopWithFakeTsc(tscPrintingErrors(20000));
  assert.ok(!result.stderr.includes('could not complete'), result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.strictEqual(decision.decision, 'block');
  assert.ok(decision.reason.endsWith(EDITED_FILE_ERROR.replace('src/index.ts', editedFile)), decision.reason);
})) passed++; else failed++;

if (test('Stop reports edited-file errors tsc printed before its output passed 64 MiB', () => {
  // About 65 MiB. Node stops tsc with ENOBUFS partway through.
  const count = Math.ceil((65 * 1024 * 1024) / OTHER_FILE_ERROR.length);
  const { result, editedFile } = runStopWithFakeTsc(tscPrintingErrors(count));
  assert.ok(result.stderr.includes('could not complete') && result.stderr.includes('ENOBUFS'), result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.strictEqual(decision.decision, 'block');
  assert.ok(decision.reason.endsWith(EDITED_FILE_ERROR.replace('src/index.ts', editedFile)), decision.reason);
})) passed++; else failed++;

// A fake tsc that prints the edited file's error, then errors from another
// file, then `lateError` with no line break, and fails. Its output passes
// 64 MiB `kept` characters into `lateError`.
function tscOverflowingInside(lateError, kept) {
  const head = `${EDITED_FILE_ERROR}\n`;
  const fill = 64 * 1024 * 1024 - kept - head.length;
  const count = Math.floor((fill - 1) / OTHER_FILE_ERROR.length);
  const pad = `${'x'.repeat(fill - count * OTHER_FILE_ERROR.length - 1)}\n`;
  return `process.stdout.write(${JSON.stringify(head)} + ${JSON.stringify(OTHER_FILE_ERROR)}.repeat(${count}) + ` +
    `${JSON.stringify(pad + lateError)});\nprocess.exitCode = 2;\n`;
}

if (test('Stop marks the edited-file error that tsc was printing when its output passed 64 MiB', () => {
  // The output passes 64 MiB inside the last error, after its message has
  // begun. Node keeps the read that crossed the limit, so wherever that read
  // ended, the kept part of the error reaches its message.
  const lateError = "src/index.ts(2,7): error TS2322: Type 'boolean' is not assignable to type 'number'.";
  const keptOfLateError = lateError.indexOf(': Type') + ': Type'.length;
  const { result, editedFile } = runStopWithFakeTsc(tscOverflowingInside(lateError, keptOfLateError));
  assert.ok(result.stderr.includes('ENOBUFS'), result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.strictEqual(decision.decision, 'block');
  const reasonLines = decision.reason.split('\n');
  const last = reasonLines.pop();
  assert.strictEqual(reasonLines.pop(), EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
  assert.ok(last.startsWith(lateError.slice(0, keptOfLateError).replace('src/index.ts', editedFile)), last);
  assert.ok(last.endsWith(' [truncated]'), last);
})) passed++; else failed++;

if (test('Stop keeps the mark when the Stop reason limit cuts a cut-off tsc error', () => {
  // With noErrorTruncation set, tsc prints types in full, so one error can run
  // to thousands of characters. Here the output passes 64 MiB 4,500
  // characters into such an error, past the 4,000 the Stop reason holds.
  const lateError = `src/index.ts(2,7): error TS2322: Type '{ ${'a: string; '.repeat(500)}}' is not assignable to type 'number'.`;
  const { result, editedFile } = runStopWithFakeTsc(tscOverflowingInside(lateError, 4500));
  assert.ok(result.stderr.includes('ENOBUFS'), result.stderr);
  const { reason } = JSON.parse(result.stdout);
  assert.strictEqual(reason.length, 4000);
  const reasonLines = reason.split('\n');
  const last = reasonLines.pop();
  assert.strictEqual(reasonLines.pop(), EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
  assert.ok(last.startsWith(`${editedFile}(2,7): error TS2322: Type '{ a: string; `), last.slice(0, 200));
  assert.ok(last.endsWith(' [truncated]'), last.slice(-40));
})) passed++; else failed++;

if (test('Stop leaves the last tsc error unmarked when tsc ends it without a line break', () => {
  const { result, editedFile } = runStopWithFakeTsc(
    `process.stdout.write(${JSON.stringify(EDITED_FILE_ERROR)});\nprocess.exitCode = 2;\n`
  );
  const { reason } = JSON.parse(result.stdout);
  assert.ok(reason.endsWith(EDITED_FILE_ERROR.replace('src/index.ts', editedFile)), reason);
})) passed++; else failed++;

if (test('Stop keeps the first 10 errors of an edited file in tsc order, by either path', () => {
  // Twelve errors for the edited file, every third one named by its full path,
  // each followed by an error from another file.
  const fakeTsc = [
    "const full = require('path').join(process.cwd(), 'src', 'index.ts');",
    'let out = "";',
    'for (let i = 1; i <= 12; i++) {',
    "  out += `${i % 3 === 0 ? full : 'src/index.ts'}(${i},1): error TS2322: Error ${i}.\\n`;",
    `  out += ${JSON.stringify(OTHER_FILE_ERROR)};`,
    '}',
    'process.stdout.write(out);',
    'process.exitCode = 2;',
    '',
  ].join('\n');
  const { result, editedFile } = runStopWithFakeTsc(fakeTsc);
  const { reason } = JSON.parse(result.stdout);
  const expected = Array.from({ length: 10 }, (_, i) => `${editedFile}(${i + 1},1): error TS2322: Error ${i + 1}.`);
  assert.deepStrictEqual(reason.split('\n').slice(-10), expected, reason);
  assert.ok(!reason.includes('Error 11.') && !reason.includes('Error 12.'), reason);
  assert.ok(result.stderr.includes('Error 10.') && !result.stderr.includes('Error 11.'), result.stderr);
})) passed++; else failed++;

if (test('Stop ignores the errors of a tsc run that timed out', () => {
  // The budget is split across the formatter and tsc batches, so tsc gets
  // about a second: time to print the error, not to finish.
  const hangingTsc = `process.stdout.write(${JSON.stringify(`${EDITED_FILE_ERROR}\n`)});\nsetTimeout(() => { process.exitCode = 2; }, 2500);\n`;
  const { result } = runStopWithFakeTsc(hangingTsc, { ECC_STOP_FORMAT_TYPECHECK_BUDGET_MS: '2000' }, true);
  assert.ok(result.stderr.includes('could not complete') && result.stderr.includes('ETIMEDOUT'), result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
})) passed++; else failed++;

if (test('Stop ignores error lines from a tsc run that exits 0', () => {
  const passingTsc = `process.stdout.write(${JSON.stringify(`${EDITED_FILE_ERROR}\n`)});\n`;
  const { result } = runStopWithFakeTsc(passingTsc);
  assert.ok(!result.stderr.includes('could not complete'), result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
})) passed++; else failed++;

if (test('Stop does not let npx download `tsc` when TypeScript is missing, and says so', () => {
  // What the real npx does without TypeScript: with --no-install it gives up,
  // otherwise it downloads and runs the deprecated npm package named `tsc`.
  const downloaded = path.join(accumulatorTempRoot, 'npx-downloaded-tsc');
  const { result } = runStopWithFakeTsc([
    "if (process.argv.includes('--no-install')) {",
    "  console.error('npm error npx canceled due to missing packages and no YES option: [\"tsc@2.0.4\"]');",
    '} else {',
    `  require('fs').writeFileSync(${JSON.stringify(downloaded)}, '');`,
    "  console.log('This is not the tsc command you are looking for');",
    '}',
    'process.exitCode = 1;',
    '',
  ].join('\n'));
  assert.ok(!fs.existsSync(downloaded), 'npx must not download a package');
  assert.ok(result.stderr.includes('is TypeScript installed?'), result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
})) passed++; else failed++;

// Like the real tsc: a tsconfig.json with `"files": []` checks nothing and exits
// 0, and a run with -p reports `errors[config]`.
function tscWithProjects(errors) {
  return `const project = process.argv[process.argv.indexOf('-p') + 1];\n` +
    `const error = process.argv.includes('-p') ? (${JSON.stringify(errors)})[project] : '';\n` +
    'if (error) { console.log(error); process.exitCode = 2; }\n';
}

if (test('Stop checks the referenced configs when tsconfig.json lists no files, as in the Vite template', () => {
  const { result, editedFile } = runStopWithFakeTsc(tscWithProjects({
    'tsconfig.app.json': EDITED_FILE_ERROR,
    'tsconfig.vitest.json': EDITED_FILE_ERROR,
  }), {}, false, {
    'tsconfig.json': '/* Angular starts with a comment. */\n{ "files": [], "references": [\n' +
      '  { "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" },\n' +
      '  { "path": "./tsconfig.vitest.json" }, // checks the same file again\n] }\n',
    'tsconfig.node.json': '{}',
    'tsconfig.app.json': '{}',
    'tsconfig.vitest.json': '{}',
  });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
})) passed++; else failed++;

if (test('Stop also checks a tsconfig.json that can inherit its file list, and leaves no .tsbuildinfo behind', () => {
  const { result, editedFile } = runStopWithFakeTsc(
    `const args = process.argv.slice(2).join(' ');\n` +
    `if (!args.includes('-p ')) { console.log(${JSON.stringify(EDITED_FILE_ERROR)}); process.exitCode = 2; }\n` +
    `else if (!args.includes('--composite false')) { console.log('src/index.ts(9,9): error TS1: wrote a .tsbuildinfo'); process.exitCode = 2; }\n`,
    {}, false, {
      'tsconfig.json': '{ "extends": "./base.json", "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
      'tsconfig.app.json': '{ "compilerOptions": { "composite": true } }',
    });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
})) passed++; else failed++;

if (test('Stop skips referenced configs that cannot give a reliable result for the edited file', () => {
  const { result } = runStopWithFakeTsc(tscWithProjects({
    'tsconfig.spec.json': EDITED_FILE_ERROR,
    'packages/other/tsconfig.json': EDITED_FILE_ERROR,
  }), {}, false, {
    'tsconfig.json': '{ "files": [], "include": [], "references": [' +
      '{ "path": "./tsconfig.spec.json" }, { "path": "./packages/other" }, { "path": "./missing.json" }] }',
    // Checked against the build output of tsconfig.lib.json, which can be old.
    'tsconfig.spec.json': '{ "references": [{ "path": "./tsconfig.lib.json" }] }',
    'packages/other/tsconfig.json': '{}',
  });
  assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
  assert.match(result.stderr, /check skipped for tsconfig\.spec\.json .*references of its own/);

  // An Angular workspace imports its own library from dist/.
  for (const paths of ['"my-lib": ["./dist/my-lib"]', '"my-lib": ["dist/my-lib/index"]']) {
    const builtLibrary = runStopWithFakeTsc(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), {}, false, {
      'tsconfig.json': `{ "compilerOptions": { "paths": { ${paths} } }, "files": [], "references": [{ "path": "./tsconfig.app.json" }] }`,
      'tsconfig.app.json': '{ "extends": "./tsconfig.json" }',
    });
    assert.strictEqual(JSON.parse(builtLibrary.result.stdout).decision, undefined, builtLibrary.result.stdout);
    assert.match(builtLibrary.result.stderr, /check skipped for tsconfig\.app\.json .*paths point to build output/);
  }

  const unusable = runStopWithFakeTsc(tscWithProjects({ 'missing.json': EDITED_FILE_ERROR }), {}, false, {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./missing.json" }] }',
  });
  assert.strictEqual(JSON.parse(unusable.result.stdout).decision, undefined, unusable.result.stdout);
  assert.match(unusable.result.stderr, /references no usable config/);
})) passed++; else failed++;

if (test('Stop uses vue-tsc where a Vue project has it, also in a parent folder, and keeps its errors about .vue files', () => {
  const missing = "src/index.ts(2,17): error TS2307: Cannot find module './Nope.vue'.";
  const fakeTsc = `if (process.argv.includes('vue-tsc')) { console.log(${JSON.stringify(missing)}); process.exitCode = 2; }\n`;
  const configs = {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'tsconfig.app.json': '{ "include": ["**/*.vue"] }',
  };
  const local = runStopWithFakeTsc(fakeTsc, {}, false, { ...configs, 'node_modules/.bin/vue-tsc': '' });
  assert.strictEqual(JSON.parse(local.result.stdout).reason, missing.replace('src/index.ts', local.editedFile));

  // The edited src/index.ts belongs to a package in src/, and the tools are one folder up.
  const inPackage = Object.fromEntries(Object.entries(configs).map(([name, text]) => [`src/${name}`, text]));
  const hoisted = runStopWithFakeTsc(fakeTsc.replace('src/index.ts', 'index.ts'), {}, false, { ...inPackage, 'node_modules/.bin/vue-tsc': '' });
  assert.strictEqual(JSON.parse(hoisted.result.stdout).reason, missing.replace('src/index.ts', hoisted.editedFile));
})) passed++; else failed++;

if (test('Stop does not use the vue-tsc of a parent folder for a package with its own tsc', () => {
  const fakeTsc = `if (!process.argv.includes('vue-tsc')) { console.log(${JSON.stringify(EDITED_FILE_ERROR.replace('src/index.ts', 'index.ts'))}); process.exitCode = 2; }\n`;
  const { result, editedFile } = runStopWithFakeTsc(fakeTsc, {}, false, {
    'src/tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'src/tsconfig.app.json': '{}',
    'src/node_modules/.bin/tsc': '',
    'node_modules/.bin/vue-tsc': '',
  });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
})) passed++; else failed++;

if (test('Stop skips Svelte projects, and Vue projects without vue-tsc, and says so', () => {
  // An error in correct code that does not name the .svelte or .vue file behind it.
  const falseError = "src/index.ts(3,33): error TS7006: Parameter 'id' implicitly has an 'any' type.";
  const solution = { 'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }' };
  for (const [configs, reason] of [
    [{ 'tsconfig.app.json': '{ "extends": "@tsconfig/svelte/tsconfig.json" }' }, /cannot read \.svelte files/],
    [{ 'tsconfig.app.json': '{}', 'package.json': '{ "devDependencies": { "svelte": "5" } }' }, /cannot read \.svelte files/],
    [{ 'tsconfig.app.json': '{ "include": ["src/**/*.svelte"] }', 'node_modules/.bin/vue-tsc': '' }, /cannot read \.svelte files/],
    [{ 'tsconfig.app.json': '{ "include": ["src/**/*.vue"] }' }, /cannot read \.vue files, and vue-tsc is not installed/],
  ]) {
    const { result } = runStopWithFakeTsc(
      `if (process.argv.includes('-p')) { console.log(${JSON.stringify(falseError)}); process.exitCode = 2; }\n`,
      {}, false, { ...solution, ...configs });
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
    assert.match(result.stderr, /check skipped for tsconfig\.app\.json/);
    assert.match(result.stderr, reason);
  }

  // The framework is named in the package.json above the package, or next to the referenced config.
  for (const configs of [
    { 'package.json': '{ "devDependencies": { "svelte": "5" } }', 'src/tsconfig.json': solution['tsconfig.json'], 'src/tsconfig.app.json': '{}' },
    { 'tsconfig.json': '{ "files": [], "references": [{ "path": "./src/tsconfig.app.json" }] }', 'src/tsconfig.app.json': '{}', 'src/package.json': '{ "devDependencies": { "svelte": "5" } }' },
  ]) {
    const { result } = runStopWithFakeTsc(
      `if (process.argv.includes('-p')) { console.log(${JSON.stringify(falseError)}); console.log(${JSON.stringify(falseError.replace('src/', ''))}); process.exitCode = 2; }\n`,
      {}, false, configs);
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
    assert.match(result.stderr, /cannot read \.svelte files/);
  }
})) passed++; else failed++;

if (test('Stop still checks a project whose package.json only mentions Vue or Svelte', () => {
  const { result, editedFile } = runStopWithFakeTsc(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), {}, false, {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'tsconfig.app.json': '{}',
    'package.json': '{ "description": "Like svelte", "keywords": ["vue", "svelte"], "dependencies": { "react": "19" } }',
  });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));

  // A package.json that can't be read, here a folder, must not stop the hook.
  const unreadable = runStopWithFakeTsc(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), {}, false, {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'tsconfig.app.json': '{}',
    'package.json/keep': '',
  });
  assert.strictEqual(JSON.parse(unreadable.result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', unreadable.editedFile));
})) passed++; else failed++;

if (test('Stop trusts no run that could not read a .vue or .svelte file, and logs it', () => {
  for (const [unreadable, extraFiles] of [
    ["src/main.ts(2,17): error TS2307: Cannot find module './App.vue'.", {}],
    ["src/ns.ts(2,28): error TS2339: Property 'size' does not exist on type 'typeof import(\"*.svelte\")'.", {}],
    // vue-tsc cannot read a .svelte file either.
    ["src/ns.ts(2,28): error TS2339: Property 'size' does not exist on type 'typeof import(\"*.svelte\")'.", { 'node_modules/.bin/vue-tsc': '' }],
  ]) {
    const { result } = runStopWithFakeTsc(
      `console.log(${JSON.stringify(unreadable)}); console.log(${JSON.stringify(EDITED_FILE_ERROR)}); process.exitCode = 2;\n`,
      {}, false, {
        'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
        'tsconfig.app.json': '{}',
        ...extraFiles,
      });
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
    assert.match(result.stderr, /could not complete for tsconfig\.app\.json .*cannot read its \.vue or \.svelte files/);
  }
})) passed++; else failed++;

if (test('Stop logs why a referenced config could not be checked', () => {
  for (const [fakeTsc, reason, extraFiles] of [
    ["console.log('error TS5069: Option X cannot be specified.'); process.exitCode = 1;", /TS5069/, {}],
    ["console.log('tsconfig.app.json(7,39): error TS5102: Option baseUrl has been removed.'); process.exitCode = 1;", /TS5102/, {}],
    ["console.error('TypeError: not a function'); process.exitCode = 1;", /vue-tsc failed without a type error/, { 'node_modules/.bin/vue-tsc': '' }],
  ]) {
    const { result } = runStopWithFakeTsc(`${fakeTsc}\n`, {}, false, {
      'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
      'tsconfig.app.json': '{}',
      ...extraFiles,
    });
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
    assert.match(result.stderr, /TypeScript check could not complete/);
    assert.match(result.stderr, reason);
  }
})) passed++; else failed++;

if (test('referenced configs share the time of their own folder and take none from another project', () => {
  const childProcess = require('child_process');
  const hookPath = require.resolve('../../scripts/hooks/stop-format-typecheck');
  const root = fs.mkdtempSync(path.join(accumulatorTempRoot, 'ts-budget-'));
  const files = ['plain/a.ts', 'vite/b.ts'].map(name => path.join(root, name));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  write('plain/package.json', '{}');
  write('plain/a.ts', '');
  write('plain/tsconfig.json', '{}');
  write('vite/package.json', '{}');
  write('vite/b.ts', '');
  write('vite/tsconfig.json', '{ "files": [], "references": [{ "path": "./one.json" }, { "path": "./two.json" }] }');
  write('vite/one.json', '{}');
  write('vite/two.json', '{}');

  const original = childProcess.spawnSync;
  const timeouts = { plain: [], vite: [] };
  childProcess.spawnSync = (_command, _args, options) => {
    timeouts[path.basename(options.cwd)].push(options.timeout);
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  try {
    delete require.cache[hookPath];
    fs.writeFileSync(getAccumFile(), files.join('\n') + '\n');
    require(hookPath).run(JSON.stringify({ session_id: TEST_SESSION_ID, hook_event_name: 'Stop' }));
  } finally {
    childProcess.spawnSync = original;
    delete require.cache[hookPath];
    cleanAccumFile();
    fs.rmSync(root, { recursive: true, force: true });
  }
  // Four batches: a formatter and a type check for each of the two projects.
  const share = getPerBatchBudgetMs(getTotalBudgetMs(), 4);
  assert.deepStrictEqual(timeouts, { plain: [share], vite: [Math.floor(share / 2), Math.floor(share / 2)] });
})) passed++; else failed++;

if (test('stop hook clears accumulator after processing duplicates', () => {
  cleanAccumFile();
  fs.writeFileSync(getAccumFile(), '/nonexistent/x.ts\n/nonexistent/x.ts\n/nonexistent/y.ts\n', 'utf8');
  const { execFileSync } = require('child_process');
  const stopScript = path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js');
  try {
    execFileSync('node', [stopScript], {
      input: '{}',
      env: { ...process.env, CLAUDE_SESSION_ID: TEST_SESSION_ID },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000
    });
  } catch { /* formatter/tsc may fail for nonexistent files */ }
  assert.ok(!fs.existsSync(getAccumFile()), 'accumulator cleared after stop hook');
})) passed++; else failed++;

if (test('stop hook passes stdin through unchanged', () => {
  cleanAccumFile();
  const { execFileSync } = require('child_process');
  const stopScript = path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js');
  const input = '{"stop_reason":"end_turn"}';
  const result = execFileSync('node', [stopScript], {
    input,
    env: { ...process.env, CLAUDE_SESSION_ID: TEST_SESSION_ID },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 10000
  });
  assert.strictEqual(result.toString(), input);
})) passed++; else failed++;

console.log('\nsession-scoped accumulator regression (#3460)');

function withPayloadSessions(fn) {
  const sessionA = `${TEST_SESSION_ID}-payload-a`;
  const sessionB = `${TEST_SESSION_ID}-payload-b`;
  const fileA = path.join(accumulatorTempRoot, `ecc-edited-${sessionA}.txt`);
  const fileB = path.join(accumulatorTempRoot, `ecc-edited-${sessionB}.txt`);
  try {
    cleanAccumFile();
    fn({ sessionA, sessionB, fileA, fileB });
  } finally {
    for (const file of [fileA, fileB]) fs.rmSync(file, { force: true });
    cleanAccumFile();
  }
}

if (test('stdin session IDs isolate edits from sibling sessions in the same cwd', () => {
  withPayloadSessions(({ sessionA, sessionB, fileA, fileB }) => {
    accumulator.run(JSON.stringify({ session_id: sessionA, tool_input: { file_path: '/nonexistent/a.ts' } }));
    accumulator.run(JSON.stringify({ session_id: sessionB, tool_input: { file_path: '/nonexistent/b.ts' } }));
    assert.strictEqual(fs.readFileSync(fileA, 'utf8'), '/nonexistent/a.ts\n');
    assert.strictEqual(fs.readFileSync(fileB, 'utf8'), '/nonexistent/b.ts\n');
    assert.ok(!fs.existsSync(getAccumFile()), 'stdin must override the environment session');
  });
})) passed++; else failed++;

if (test('Stop consumes only its stdin session accumulator and preserves pass-through', () => {
  withPayloadSessions(({ sessionA, sessionB, fileA, fileB }) => {
    fs.writeFileSync(fileA, '/nonexistent/a.ts\n');
    fs.writeFileSync(fileB, '/nonexistent/b.ts\n');
    const stopHook = require('../../scripts/hooks/stop-format-typecheck');
    const inputA = JSON.stringify({ session_id: sessionA, stop_reason: 'end_turn' });
    assert.strictEqual(stopHook.run(inputA), inputA);
    assert.ok(!fs.existsSync(fileA), 'completed session accumulator must be removed');
    assert.strictEqual(fs.readFileSync(fileB, 'utf8'), '/nonexistent/b.ts\n');
    stopHook.run(JSON.stringify({ session_id: sessionB }));
    assert.ok(!fs.existsSync(fileB), 'second session should consume its own accumulator');
  });
})) passed++; else failed++;

if (test('MultiEdit uses the same stdin session accumulator for every edit', () => {
  withPayloadSessions(({ sessionA, fileA }) => {
    accumulator.run(JSON.stringify({
      session_id: sessionA,
      tool_input: { edits: [{ file_path: '/nonexistent/a.ts' }, { file_path: '/nonexistent/b.js' }] }
    }));
    assert.strictEqual(fs.readFileSync(fileA, 'utf8'), '/nonexistent/a.ts\n/nonexistent/b.js\n');
  });
})) passed++; else failed++;

if (test('ECC_SESSION_ID precedes CLAUDE_SESSION_ID while preserving legacy filenames', () => {
  const rawId = `${TEST_SESSION_ID}/ecc.with spaces`;
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const file = path.join(accumulatorTempRoot, `ecc-edited-${safeId}.txt`);
  process.env.ECC_SESSION_ID = rawId;
  try {
    cleanAccumFile();
    accumulator.run(JSON.stringify({ tool_input: { file_path: '/nonexistent/ecc.ts' } }));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '/nonexistent/ecc.ts\n');
    assert.ok(!fs.existsSync(getAccumFile()));
    const stopHook = require('../../scripts/hooks/stop-format-typecheck');
    assert.strictEqual(stopHook.run('malformed JSON'), 'malformed JSON');
    assert.ok(!fs.existsSync(file), 'malformed Stop input must retain the environment fallback');
  } finally {
    delete process.env.ECC_SESSION_ID;
    fs.rmSync(file, { force: true });
    cleanAccumFile();
  }
})) passed++; else failed++;

if (test('stdin IDs keep the existing filename sanitizer and length limit', () => {
  const rawId = `${TEST_SESSION_ID}/../nested\\session ${'x'.repeat(100)}`;
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const file = path.join(accumulatorTempRoot, `ecc-edited-${safeId}.txt`);
  try {
    accumulator.run(JSON.stringify({ session_id: rawId, tool_input: { file_path: '/nonexistent/safe.ts' } }));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '/nonexistent/safe.ts\n');
    require('../../scripts/hooks/stop-format-typecheck').run(JSON.stringify({ session_id: rawId }));
    assert.ok(!fs.existsSync(file));
  } finally {
    fs.rmSync(file, { force: true });
    cleanAccumFile();
  }
})) passed++; else failed++;

// --- Plugin and marketplace clones are read, not owned: never format them ---

const FAKE_HOME = path.join(path.sep, 'home', 'someone');
const FAKE_CWD = path.join(path.sep, 'work', 'project');

if (test('skips a file inside the user-level plugin install root', () => {
  const p = path.join(FAKE_HOME, '.claude', 'plugins', 'cache', 'some-plugin', 'scripts', 'tool.js');
  assert.strictEqual(isPluginClonePath(p, FAKE_CWD, FAKE_HOME), true);
})) passed++; else failed++;

if (test('skips a file inside a marketplace clone', () => {
  const p = path.join(FAKE_HOME, '.claude', 'plugins', 'marketplaces', 'some-market', 'tests', 'a.test.js');
  assert.strictEqual(isPluginClonePath(p, FAKE_CWD, FAKE_HOME), true);
})) passed++; else failed++;

if (test('skips a file inside a project-local plugin install root', () => {
  const p = path.join(FAKE_CWD, '.claude', 'plugins', 'local-plugin', 'index.js');
  assert.strictEqual(isPluginClonePath(p, FAKE_CWD, FAKE_HOME), true);
})) passed++; else failed++;

if (test('still formats ordinary project files', () => {
  const p = path.join(FAKE_CWD, 'src', 'app.ts');
  assert.strictEqual(isPluginClonePath(p, FAKE_CWD, FAKE_HOME), false);
})) passed++; else failed++;

if (test('still formats the user own .claude config outside plugins', () => {
  const p = path.join(FAKE_HOME, '.claude', 'scripts', 'hooks', 'mine.js');
  assert.strictEqual(isPluginClonePath(p, FAKE_CWD, FAKE_HOME), false);
})) passed++; else failed++;

if (test('does not match a sibling directory sharing the prefix', () => {
  const p = path.join(FAKE_HOME, '.claude', 'plugins-backup', 'thing.js');
  assert.strictEqual(isPluginClonePath(p, FAKE_CWD, FAKE_HOME), false);
})) passed++; else failed++;

if (test('resolves traversal before deciding', () => {
  const p = path.join(FAKE_CWD, 'src', '..', '.claude', 'plugins', 'p', 'x.js');
  assert.strictEqual(isPluginClonePath(p, FAKE_CWD, FAKE_HOME), true);
})) passed++; else failed++;

fs.rmSync(accumulatorTempRoot, { recursive: true, force: true });
for (const [key, value] of Object.entries(originalTempEnv)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

// Restore env
if (origSessionId === undefined) {
  delete process.env.CLAUDE_SESSION_ID;
} else {
  process.env.CLAUDE_SESSION_ID = origSessionId;
}
if (origEccSessionId === undefined) {
  delete process.env.ECC_SESSION_ID;
} else {
  process.env.ECC_SESSION_ID = origEccSessionId;
}

console.log(`\n=== Test Results ===`);
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
console.log(`Total:  ${passed + failed}`);

process.exit(failed > 0 ? 1 : 0);
