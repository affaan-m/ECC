/**
 * Tests for scripts/hooks/check-console-log.js: which modified files it reports.
 *
 * Run with: node tests/hooks/check-console-log.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'check-console-log.js');

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));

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

// Runs the hook in a fresh repository where the given files are newly staged
// with the supplied contents, and returns the files it warned about.
function warnedFilesWithContents(contentsByFile) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-console-log-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env });
    git('init', '--quiet');
    git('commit', '--quiet', '--allow-empty', '-m', 'init');
    for (const [file, content] of Object.entries(contentsByFile)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
    }
    git('add', '--all');
    const result = spawnSync(process.execPath, [HOOK], { cwd: repo, env, input: '{}', encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    return [...result.stderr.matchAll(/console\.log found in (.+)$/gm)].map(match => match[1]).sort();
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// Runs the hook in a fresh repository where the given files are newly staged,
// each with a console.log, and returns the files it warned about.
function warnedFiles(files) {
  return warnedFilesWithContents(
    Object.fromEntries(files.map(file => [file, 'console.log("debug");\n']))
  );
}

console.log('\n=== Testing check-console-log.js ===\n');

const results = [
  test('skips files under a scripts/ directory at any depth', () => {
    assert.deepStrictEqual(warnedFiles(['scripts/build.js', 'packages/web/scripts/release.ts']), []);
  }),
  test('reports files in directories whose names only end in "scripts"', () => {
    const files = ['app/assets/javascripts/cart.js', 'src/transcripts/parse.ts'];
    assert.deepStrictEqual(warnedFiles(files), files);
  }),
  test('checks ESM and CommonJS modules as well as .js and .ts files', () => {
    const files = ['src/app.mjs', 'src/legacy.cjs', 'src/mod.mts', 'src/mod.cts'];
    assert.deepStrictEqual(warnedFiles(files), [...files].sort());
  }),
  test('ignores console.log in comments, strings, templates, and regex literals', () => {
    const clean = [
      '// console.log("old debug");',
      '/* console.log("block"); */',
      'const sample = \'console.log("in a string")\';',
      'const url = "http://example.com/console.log";',
      'const label = `console.log in template text ${1 + 1}`;',
      'const pattern = /console.log/;',
      'const logger = console.logger;',
      'const other = myconsole.log;',
      'export { sample, url, label, pattern, logger, other };',
    ].join('\n');
    assert.deepStrictEqual(warnedFilesWithContents({ 'src/clean.js': clean }), []);
  }),
  test('still reports real calls after strings, comments, and optional chaining', () => {
    const contents = {
      'src/plain.js': 'console.log("debug");\n',
      'src/optional.js': 'const log = console?.log;\nlog?.("debug");\n',
      'src/spaced.ts': 'console . log("debug");\n',
      'src/template.mjs': 'const out = `value: ${console.log("debug")}`;\n',
      'src/global.cjs': 'globalThis.console.log("debug");\n',
    };
    assert.deepStrictEqual(warnedFilesWithContents(contents), Object.keys(contents).sort());
  }),
  test('skips ESM and CommonJS test and config files', () => {
    const files = ['src/foo.test.mjs', 'src/bar.spec.cjs', 'vite.config.mjs'];
    assert.deepStrictEqual(warnedFiles(files), []);
  })
];

const passed = results.filter(Boolean).length;
console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${results.length - passed}`);
process.exit(passed === results.length ? 0 : 1);
