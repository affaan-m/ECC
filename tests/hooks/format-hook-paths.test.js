/**
 * Formatter hooks with real executable shims: .cmd on Windows, executable shell
 * scripts elsewhere. The project path has a space, and the edited files sit in a
 * Next.js route group, a TanStack/Remix `$param` route and a name carrying cmd.exe
 * metacharacters, so on Windows every path has to reach the shim as a literal.
 *
 * Run with: node tests/hooks/format-hook-paths.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const hooksDir = path.resolve(__dirname, '../../scripts/hooks');
const SESSION_ID = `format-paths-${process.pid}`;

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
  }
}

function withProject(formatter, fn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'format hook project ')));
  try {
    const binDir = path.join(root, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.writeFileSync(path.join(root, formatter === 'biome' ? 'biome.json' : '.prettierrc'), '{}');
    const files = [
      path.join(root, 'app', '(marketing)', 'page.jsx'),
      path.join(root, 'routes', 'posts.$postId.jsx'),
      path.join(root, 'src', 'edited %ECC_TEST_LITERAL% !ECC_TEST_LITERAL! & file.js')
    ];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'export const value=1;\n');
    }
    const capturePath = path.join(root, 'invocations.json');
    const runnerPath = path.join(root, 'fake formatter.js');
    fs.writeFileSync(runnerPath, [
      "const fs = require('fs');",
      "const path = require('path');",
      'const args = process.argv.slice(2);',
      'const file = process.env.ECC_TEST_CAPTURE;',
      "const calls = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];",
      'calls.push({ args, cwd: process.cwd() });',
      'fs.writeFileSync(file, JSON.stringify(calls));',
      "if (args.includes('--write')) for (const arg of args) if (path.isAbsolute(arg)) fs.appendFileSync(arg, 'formatted\\n');"
    ].join('\n'));
    const shimPath = path.join(binDir, formatter + (process.platform === 'win32' ? '.cmd' : ''));
    const quoteSh = value => "'" + value.replace(/'/g, "'\\''") + "'";
    fs.writeFileSync(shimPath, process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${runnerPath}" %*\r\n`
      : `#!/bin/sh\nexec ${quoteSh(process.execPath)} ${quoteSh(runnerPath)} "$@"\n`, { mode: 0o755 });
    const tempDir = path.join(root, 'tmp');
    fs.mkdirSync(tempDir);
    const env = {
      ...process.env,
      TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir,
      CLAUDE_SESSION_ID: SESSION_ID,
      ECC_TEST_CAPTURE: capturePath,
      ECC_TEST_LITERAL: 'must-not-expand'
    };
    delete env.ECC_SESSION_ID;
    const runHook = (script, input) => spawnSync(process.execPath, [path.join(hooksDir, script)], {
      cwd: root, input, env, encoding: 'utf8', timeout: 20000
    });
    const invocations = () => (fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, 'utf8')) : []);
    fn({ root, files, tempDir, runHook, invocations });
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

for (const formatter of ['prettier', 'biome']) {
  const writeArgs = formatter === 'biome' ? ['check', '--write'] : ['--write'];

  test(`Edit-time ${formatter} formats each file at its literal path`, () => {
    withProject(formatter, ({ root, files, runHook, invocations }) => {
      for (const file of files) {
        const input = JSON.stringify({ tool_input: { file_path: file } });
        const result = runHook('post-edit-format.js', input);
        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stdout, input, 'hook must pass its input through');
      }
      assert.deepStrictEqual(invocations(), files.map(file => ({ args: [...writeArgs, file], cwd: root })));
      for (const file of files) assert.strictEqual(fs.readFileSync(file, 'utf8'), 'export const value=1;\nformatted\n');
    });
  });

  test(`Stop ${formatter} formats the whole batch at its literal paths`, () => {
    withProject(formatter, ({ root, files, tempDir, runHook, invocations }) => {
      fs.writeFileSync(path.join(tempDir, `ecc-edited-${SESSION_ID}.txt`), files.join('\n') + '\n');
      const result = runHook('stop-format-typecheck.js', '{}');
      assert.ifError(result.error);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(!result.stderr.includes('unsafe path chars'), result.stderr);
      assert.deepStrictEqual(invocations(), [{ args: [...writeArgs, ...files], cwd: root }]);
      for (const file of files) assert.strictEqual(fs.readFileSync(file, 'utf8'), 'export const value=1;\nformatted\n');
    });
  });
}

console.log(`\nPassed: ${passed}, Failed: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
