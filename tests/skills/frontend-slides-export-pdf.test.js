#!/usr/bin/env node
/**
 * Stubbed run of skills/frontend-slides/scripts/export-pdf.sh: npm, npx and
 * node are replaced by stubs, so no network or browser is needed.
 *
 * Run with: node tests/skills/frontend-slides-export-pdf.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'skills', 'frontend-slides', 'scripts', 'export-pdf.sh');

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

function withStubbedExport(htmlRelPath, fn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slides-export-')));
  try {
    const bin = path.join(root, 'bin');
    const work = path.join(root, 'work');
    const logPath = path.join(root, 'stub.log');
    const scriptCopy = path.join(root, 'captured-script.mjs');
    const browser = path.join(root, 'fake browser');
    const notExecutable = path.join(root, 'not-executable');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.dirname(path.join(work, htmlRelPath)), { recursive: true });
    // npm/npx/open/xdg-open succeed without doing anything and record their arguments.
    for (const name of ['npm', 'npx', 'open', 'xdg-open']) {
      fs.writeFileSync(
        path.join(bin, name),
        '#!/bin/sh\n'
          + `printf '%s' '${name}' >> "$STUB_LOG"\n`
          + 'for arg in "$@"; do printf \'\\t%s\' "$arg" >> "$STUB_LOG"; done\n'
          + 'printf \'\\n\' >> "$STUB_LOG"\n'
          + 'exit 0\n',
        { mode: 0o755 }
      );
    }
    // node stub records its args, keeps a copy of the generated script, verifies the
    // served HTML exists, then writes the PDF to the output path argument.
    fs.writeFileSync(
      path.join(bin, 'node'),
      '#!/bin/sh\n'
        + '{ printf \'node\'; for arg in "$@"; do printf \'\\t%s\' "$arg"; done; printf \'\\n\'; } >> "$STUB_LOG"\n'
        + 'cp "$1" "$STUB_SCRIPT_COPY" || exit 4\n'
        + '[ -f "$2/$3" ] || exit 3\n'
        + 'printf "%%PDF-stub" > "$4"\n',
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(work, htmlRelPath), '<html></html>\n');
    fs.writeFileSync(browser, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(notExecutable, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    const run = (args, extraEnv = {}) => {
      fs.rmSync(logPath, { force: true });
      fs.rmSync(scriptCopy, { force: true });
      return spawnSync('bash', [SCRIPT, ...args], {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...extraEnv,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          STUB_LOG: logPath,
          STUB_SCRIPT_COPY: scriptCopy,
        },
      });
    };
    fn({ work, root, run, logPath, scriptCopy, browser, notExecutable });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runGeneratedLaunches(scriptCopy, browserArg) {
  const source = fs.readFileSync(scriptCopy, 'utf8');
  const selector = source.match(/^const BROWSER_PATH = process\.argv\[\d+\] \|\| '';$/m);
  assert.ok(selector, 'generated script is missing the browser path selector');
  const launchFunction = source.match(/^async function launchBrowser\(\) \{[\s\S]*?^\}$/m);
  assert.ok(launchFunction, 'generated script is missing launchBrowser');
  const calls = [];
  const sandbox = {
    process: { argv: ['node', 'export-slides.mjs', '', '', '', '', '', '', browserArg] },
    chromium: {
      launch(...args) {
        calls.push(JSON.stringify(args));
        return {};
      },
    },
  };
  vm.runInNewContext(
    `${selector[0]}\n${launchFunction[0]}\nlaunchBrowser();\nlaunchBrowser();\n`,
    sandbox
  );
  return calls.map((call) => JSON.parse(call));
}

function runTests() {
  console.log('\n=== Testing frontend-slides export-pdf.sh ===\n');

  if (process.platform === 'win32') {
    console.log('  - skipped: bash script test on Windows');
    console.log('\nPassed: 0');
    console.log('Failed: 0');
    return;
  }

  let passed = 0;
  let failed = 0;

  if (test('writes a relative output path next to the caller, not into the deleted temp dir', () => {
    withStubbedExport('presentation.html', ({ work, run }) => {
      const result = run(['./presentation.html', './slides.pdf']);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.ok(fs.existsSync(path.join(work, 'slides.pdf')), 'slides.pdf was not written to the working directory');
    });
  })) passed++; else failed++;

  if (test('resolves nested relative input and output paths when CDPATH is exported', () => {
    withStubbedExport(path.join('decks', 'presentation.html'), ({ work, run }) => {
      const result = run(['decks/presentation.html', 'exports/slides.pdf'], { CDPATH: '.' });
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.ok(fs.existsSync(path.join(work, 'exports', 'slides.pdf')), 'exports/slides.pdf was not written');
    });
  })) passed++; else failed++;

  if (test('default run still installs Playwright Chromium', () => {
    withStubbedExport('presentation.html', ({ work, run, logPath, scriptCopy }) => {
      const result = run(['./presentation.html']);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.ok(fs.existsSync(path.join(work, 'presentation.pdf')));
      const log = fs.readFileSync(logPath, 'utf8');
      assert.match(log, /^npx\tplaywright\tinstall\tchromium$/m);
      const nodeLine = log.split('\n').find((line) => line.startsWith('node\t'));
      assert.ok(nodeLine, 'node was not invoked');
      assert.strictEqual(nodeLine.split('\t')[8], '');
      const generated = fs.readFileSync(scriptCopy, 'utf8');
      assert.strictEqual((generated.match(/await launchBrowser\(\)/g) || []).length, 2);
      assert.deepStrictEqual(runGeneratedLaunches(scriptCopy, ''), [[], []]);
    });
  })) passed++; else failed++;

  if (test('--browser uses the executable for both launches and skips Chromium download', () => {
    withStubbedExport('presentation.html', ({ work, run, logPath, scriptCopy, browser }) => {
      const result = run(['./presentation.html', '--browser', browser]);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.ok(fs.existsSync(path.join(work, 'presentation.pdf')));
      const log = fs.readFileSync(logPath, 'utf8');
      assert.match(log, /^npm\tinstall\tplaywright$/m);
      assert.doesNotMatch(log, /^npx\t/m);
      const nodeLine = log.split('\n').find((line) => line.startsWith('node\t'));
      assert.ok(nodeLine, 'node was not invoked');
      assert.strictEqual(nodeLine.split('\t')[8], browser);
      const generated = fs.readFileSync(scriptCopy, 'utf8');
      assert.strictEqual((generated.match(/await launchBrowser\(\)/g) || []).length, 2);
      assert.deepStrictEqual(runGeneratedLaunches(scriptCopy, browser), [
        [{ executablePath: browser }],
        [{ executablePath: browser }],
      ]);
    });
  })) passed++; else failed++;

  if (test('--browser= resolves a relative path before changing to the temp directory', () => {
    withStubbedExport('presentation.html', ({ work, run, logPath, browser }) => {
      const result = run(['./presentation.html', '--browser=../fake browser']);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.ok(fs.existsSync(path.join(work, 'presentation.pdf')));
      const nodeLine = fs.readFileSync(logPath, 'utf8')
        .split('\n')
        .find((line) => line.startsWith('node\t'));
      assert.ok(nodeLine, 'node was not invoked');
      assert.strictEqual(nodeLine.split('\t')[8], browser);
    });
  })) passed++; else failed++;

  if (test('--browser resolves dash-leading and symlinked paths to the validated file', () => {
    withStubbedExport('presentation.html', ({ work, run, logPath }) => {
      const dashBrowser = path.join(work, '-browser');
      fs.writeFileSync(dashBrowser, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const dashResult = run(['./presentation.html', '--browser', '-browser']);
      assert.strictEqual(dashResult.status, 0, dashResult.stdout + dashResult.stderr);
      let nodeLine = fs.readFileSync(logPath, 'utf8')
        .split('\n')
        .find((line) => line.startsWith('node\t'));
      assert.ok(nodeLine, 'node was not invoked for a dash-leading browser path');
      assert.strictEqual(nodeLine.split('\t')[8], dashBrowser);

      fs.mkdirSync(path.join(work, 'real', 'sub'), { recursive: true });
      const validatedBrowser = path.join(work, 'real', 'browser');
      fs.writeFileSync(validatedBrowser, '#!/bin/sh\n# validated target\n', { mode: 0o755 });
      const otherBrowser = path.join(work, 'browser');
      fs.writeFileSync(otherBrowser, '#!/bin/sh\n# different logical target\n', { mode: 0o755 });
      fs.symlinkSync(path.join('real', 'sub'), path.join(work, 'link'), 'dir');
      const symlinkResult = run(['./presentation.html', '--browser', 'link/../browser']);
      assert.strictEqual(symlinkResult.status, 0, symlinkResult.stdout + symlinkResult.stderr);
      nodeLine = fs.readFileSync(logPath, 'utf8')
        .split('\n')
        .find((line) => line.startsWith('node\t'));
      assert.ok(nodeLine, 'node was not invoked for a symlinked browser path');
      assert.strictEqual(nodeLine.split('\t')[8], validatedBrowser);
    });
  })) passed++; else failed++;

  if (test('bad browser paths fail clearly before installing anything or creating the output directory', () => {
    withStubbedExport('presentation.html', ({ work, root, run, logPath, notExecutable }) => {
      const missing = path.join(root, 'missing-browser');
      const missingResult = run(['./presentation.html', 'missing-output/slides.pdf', '--browser', missing]);
      assert.strictEqual(missingResult.status, 1);
      assert.match(missingResult.stderr, /Browser executable not found:/);
      assert.ok(!fs.existsSync(logPath), 'stubbed install or export commands ran for a missing path');
      assert.ok(!fs.existsSync(path.join(work, 'missing-output')), 'output directory was created for a missing browser path');

      const nonExecResult = run(['./presentation.html', 'nonexec-output/slides.pdf', '--browser', notExecutable]);
      assert.strictEqual(nonExecResult.status, 1);
      assert.match(nonExecResult.stderr, /Browser file is not executable:/);
      assert.ok(!fs.existsSync(logPath), 'stubbed install or export commands ran for a non-executable path');
      assert.ok(!fs.existsSync(path.join(work, 'nonexec-output')), 'output directory was created for a non-executable browser path');

      const directoryResult = run(['./presentation.html', 'directory-output/slides.pdf', '--browser', root]);
      assert.strictEqual(directoryResult.status, 1);
      assert.match(directoryResult.stderr, /Browser path is not a regular file:/);
      assert.ok(!fs.existsSync(logPath), 'stubbed install or export commands ran for a non-regular browser path');
      assert.ok(!fs.existsSync(path.join(work, 'directory-output')), 'output directory was created for a non-regular browser path');
    });
  })) passed++; else failed++;

  if (test('--browser without a path fails clearly', () => {
    withStubbedExport('presentation.html', ({ run, logPath }) => {
      const result = run(['./presentation.html', '--browser']);
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /Missing value for --browser/);
      assert.ok(!fs.existsSync(logPath));
    });
  })) passed++; else failed++;

  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);
  process.exitCode = failed > 0 ? 1 : 0;
}

runTests();
