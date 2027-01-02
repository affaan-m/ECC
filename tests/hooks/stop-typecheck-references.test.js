/**
 * Tests for scripts/hooks/stop-format-typecheck.js in projects whose
 * tsconfig.json lists no files and references other configs.
 *
 * Run with: node tests/hooks/stop-typecheck-references.test.js
 */

'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { getPerBatchBudgetMs, getTotalBudgetMs } = require('../../scripts/hooks/stop-format-typecheck');

const HOOK = path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js');
const SESSION_ID = `test-references-${Date.now()}`;
const EDITED_FILE_ERROR = "src/index.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
const STOP_EVENT = JSON.stringify({ session_id: SESSION_ID, hook_event_name: 'Stop', stop_hook_active: false });

// The hook reads its edit list from the temp folder, so give it a private one.
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-stop-references-')));
for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = tempRoot;
process.on('exit', () => fs.rmSync(tempRoot, { recursive: true, force: true }));
const accumFile = path.join(tempRoot, `ecc-edited-${SESSION_ID}.txt`);

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (err) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;

function writeFiles(root, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
}

function listFiles(root, dir = '') {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const name = path.posix.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(root, name) : [name];
  }).sort();
}

// An npx that runs whatever the current test wrote to tsc.js.
const binDir = path.join(tempRoot, 'bin');
const fakeTsc = path.join(binDir, 'tsc.js');
writeFiles(binDir, {
  npx: `#!/usr/bin/env node\nrequire(${JSON.stringify(fakeTsc)});\n`,
  'npx.cmd': `@echo off\r\nnode "${fakeTsc}" %*\r\n`,
});
fs.chmodSync(path.join(binDir, 'npx'), 0o755);

// Runs the Stop hook for an edited src/index.ts in a project with these files,
// where npx runs the script `tscSource`. Also returns the files it left behind.
function runStop(tscSource, files) {
  const root = fs.mkdtempSync(path.join(tempRoot, 'ts-'));
  const editedFile = path.join(root, 'src', 'index.ts');
  writeFiles(root, { 'src/index.ts': 'export const bad: number = "x";\n', ...files });
  fs.writeFileSync(fakeTsc, tscSource);
  const before = listFiles(root);
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  try {
    fs.writeFileSync(accumFile, editedFile + '\n');
    const result = childProcess.spawnSync(process.execPath, [HOOK], {
      input: STOP_EVENT,
      env: { ...process.env, [pathKey]: binDir + path.delimiter + process.env[pathKey] },
      encoding: 'utf8',
      timeout: 60000,
    });
    return { result, editedFile, leftBehind: listFiles(root).filter(name => !before.includes(name)) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// Runs the hook in this process for these edited files; spawnSync only records its calls.
function recordCompilerCalls(editedFiles) {
  const original = childProcess.spawnSync;
  const calls = [];
  childProcess.spawnSync = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, signal: null, stdout: '', stderr: '' };
  };
  try {
    delete require.cache[HOOK];
    fs.writeFileSync(accumFile, editedFiles.join('\n') + '\n');
    require(HOOK).run(STOP_EVENT);
  } finally {
    childProcess.spawnSync = original;
    delete require.cache[HOOK];
    fs.rmSync(accumFile, { force: true });
  }
  return calls;
}

console.log('\nstop-format-typecheck: referenced configs\n');

// Like the real tsc: a tsconfig.json with `"files": []` checks nothing and exits
// 0, and a run with -p reports `errors[config]`.
function tscWithProjects(errors) {
  return `const project = process.argv[process.argv.indexOf('-p') + 1];\n` +
    `const error = process.argv.includes('-p') ? (${JSON.stringify(errors)})[project] : '';\n` +
    'if (error) { console.log(error); process.exitCode = 2; }\n';
}

if (test('Stop checks the referenced configs when tsconfig.json lists no files, as in the Vite template', () => {
  const { result, editedFile } = runStop(tscWithProjects({
    'tsconfig.app.json': EDITED_FILE_ERROR,
    'tsconfig.vitest.json': EDITED_FILE_ERROR,
  }), {
    'tsconfig.json': '/* Angular starts with a comment. */\n{ "files": [], "references": [\n' +
      '  { "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" },\n' +
      '  { "path": "./tsconfig.vitest.json" }, // checks the same file again\n] }\n',
    'tsconfig.node.json': '{}',
    'tsconfig.app.json': '{}',
    'tsconfig.vitest.json': '{}',
  });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
})) passed++; else failed++;

if (test('Stop finds the error of a composite project with the real compiler and leaves no file behind', () => {
  const calls = path.join(tempRoot, 'calls.txt');
  const { result, editedFile, leftBehind } = runStop(
    `const args = process.argv.slice(2).filter(arg => !['--no-install', 'tsc'].includes(arg));\n` +
    `require('fs').appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');\n` +
    `const tsc = require('child_process').spawnSync(process.execPath, [${JSON.stringify(require.resolve('typescript/bin/tsc'))}, ...args], { encoding: 'utf8' });\n` +
    'process.stdout.write(tsc.stdout); process.exitCode = tsc.status;\n',
    {
      'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
      'tsconfig.app.json': '{ "compilerOptions": { "composite": true, "outDir": "out", "types": [] }, "include": ["src"] }',
    });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
  assert.match(fs.readFileSync(calls, 'utf8'), /^--noEmit --pretty false -p tsconfig\.app\.json --composite false .*\n$/);
  assert.deepStrictEqual(leftBehind, []);
})) passed++; else failed++;

if (test('Stop checks a referenced config in another folder, or with a space in its name', () => {
  const error = EDITED_FILE_ERROR.replace('src/index.ts', 'index.ts');
  for (const [project, output, files] of [
    ['tsconfig app.json', EDITED_FILE_ERROR, {
      'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig app.json" }] }',
      'tsconfig app.json': '{}',
    }],
    ['../tsconfig.app.json', error, {
      'src/tsconfig.json': '{ "files": [], "references": [{ "path": "../tsconfig.app.json" }] }',
      'tsconfig.app.json': '{ "include": ["src"] }',
    }],
    ...['"include": ["../src"]', '"include": ["../src/**/*.ts"]', '"files": ["../src/index.ts"]', '"include": ["${configDir}/../src/*"]'].map(list =>
      ['config/app.json', EDITED_FILE_ERROR, {
        'tsconfig.json': '{ "files": [], "references": [{ "path": "./config/app.json" }] }',
        'config/app.json': `{ ${list} }`,
      }]),
  ]) {
    const { result, editedFile } = runStop(tscWithProjects({ [project]: output }), files);
    assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile), JSON.stringify(files));
  }
})) passed++; else failed++;

if (test('On Windows the name of a referenced config never becomes part of the cmd.exe command', () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'ts-'));
  const name = 'tsconfig & calc.json';
  writeFiles(root, { 'a.ts': '', 'tsconfig.json': `{ "files": [], "references": [{ "path": "./${name}" }] }`, [name]: '{}' });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let calls;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    calls = recordCompilerCalls([path.join(root, 'a.ts')]);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  assert.strictEqual(calls.length, 1);
  // Unquoted: a quoted npx.cmd looks for npm in the current folder (#4512).
  assert.strictEqual(calls[0].command, 'npx.cmd');
  assert.ok(calls[0].args.includes('"%ECC_TSC_PROJECT%"'), calls[0].args.join(' '));
  assert.ok(!calls[0].args.join(' ').includes('calc'), calls[0].args.join(' '));
  assert.strictEqual(calls[0].options.env.ECC_TSC_PROJECT, name);
})) passed++; else failed++;

if (test('The real npx starts the compiler of the project with the referenced config', () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'ts-'));
  const editedFile = path.join(root, 'src', 'index.ts');
  writeFiles(root, {
    'package.json': '{ "name": "app", "version": "1.0.0" }',
    'src/index.ts': '',
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig app.json" }] }',
    'tsconfig app.json': '{}',
    'node_modules/fake-tsc.js': tscWithProjects({ 'tsconfig app.json': EDITED_FILE_ERROR }),
    'node_modules/.bin/tsc': "#!/usr/bin/env node\nrequire('../fake-tsc.js');\n",
    'node_modules/.bin/tsc.cmd': '@echo off\r\nnode "%~dp0..\\fake-tsc.js" %*\r\n',
  });
  fs.chmodSync(path.join(root, 'node_modules/.bin/tsc'), 0o755);
  fs.writeFileSync(accumFile, editedFile + '\n');
  const result = childProcess.spawnSync(process.execPath, [HOOK], { input: STOP_EVENT, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile), result.stderr);
})) passed++; else failed++;

if (test('Stop follows `extends` to see whether tsconfig.json lists files', () => {
  const references = '"references": [{ "path": "./tsconfig.app.json" }]';
  const run = files => runStop(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), { 'tsconfig.app.json': '{}', ...files });
  for (const files of [
    { 'tsconfig.json': `{ "extends": "./base", ${references} }`, 'base.json': '{ "files": [] }' },
    { 'tsconfig.json': `{ "extends": ["./base.json", "./other.json"], ${references} }`, 'base.json': '{ "files": [] }', 'other.json': '{}' },
    { 'tsconfig.json': `{ "extends": "@acme/tsconfig", ${references} }`, 'node_modules/@acme/tsconfig/tsconfig.json': '{ "extends": "./empty.json" }', 'node_modules/@acme/tsconfig/empty.json': '{ "files": [] }' },
  ]) {
    const { result, editedFile } = run(files);
    assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile), JSON.stringify(files));
  }
  // These do list files, or extend each other: tsconfig.json itself is checked, as without references.
  for (const files of [
    { 'tsconfig.json': `{ "extends": "./base.json", "files": [], ${references} }`, 'base.json': '{ "include": ["src"] }' },
    { 'tsconfig.json': `{ "extends": "./base.json", ${references} }`, 'base.json': '{ "extends": "./tsconfig.json" }' },
  ]) {
    const { result } = run(files);
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, JSON.stringify(files));
    assert.ok(!result.stderr.includes('stop-format-typecheck error'), result.stderr);
  }
})) passed++; else failed++;

if (test('Stop also checks tsconfig.json when a config it extends is not found', () => {
  const { result, editedFile } = runStop(
    `if (!process.argv.includes('-p')) { console.log(${JSON.stringify(EDITED_FILE_ERROR)}); process.exitCode = 2; }\n`, {
      'tsconfig.json': '{ "extends": "./missing.json", "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
      'tsconfig.app.json': '{}',
    });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
})) passed++; else failed++;

if (test('Stop skips referenced configs that cannot give a reliable result for the edited file', () => {
  const { result } = runStop(tscWithProjects({
    'tsconfig.spec.json': EDITED_FILE_ERROR,
    'packages/other/tsconfig.json': EDITED_FILE_ERROR,
  }), {
    'tsconfig.json': '{ "files": [], "include": [], "references": [' +
      '{ "path": "./tsconfig.spec.json" }, { "path": "./packages/other" }, { "path": "./missing.json" }] }',
    // Checked against the build output of tsconfig.lib.json, which can be old.
    'tsconfig.spec.json': '{ "references": [{ "path": "./tsconfig.lib.json" }] }',
    'packages/other/tsconfig.json': '{}',
  });
  assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
  assert.match(result.stderr, /check skipped for tsconfig\.spec\.json .*references of its own/);

  // An Angular workspace imports its own library from dist/.
  for (const paths of ['"my-lib": ["./dist/my-lib"]', '"my-lib": ["dist/my-lib/index"]', '"ui": ["../ui/build/src"]', '"my-lib": ["./dist"]', '"ui": ["./src/ui/dist/index.d.ts"]']) {
    const builtLibrary = runStop(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), {
      'tsconfig.json': `{ "compilerOptions": { "paths": { ${paths} } }, "files": [], "references": [{ "path": "./tsconfig.app.json" }] }`,
      'tsconfig.app.json': '{ "extends": "./tsconfig.json" }',
    });
    assert.strictEqual(JSON.parse(builtLibrary.result.stdout).decision, undefined, builtLibrary.result.stdout);
    assert.match(builtLibrary.result.stderr, /check skipped for tsconfig\.app\.json .*paths point to build output/);
  }

  const inheritedPaths = ownPaths => runStop(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'tsconfig.app.json': `{ "extends": "./base.json"${ownPaths} }`,
    'base.json': '{ "compilerOptions": { "paths": { "my-lib": ["./dist/my-lib/index.d.ts"] } } }',
  });
  assert.match(inheritedPaths('').result.stderr, /check skipped for tsconfig\.app\.json .*paths point to build output/);
  // Its own `paths` replace the inherited ones.
  const replaced = inheritedPaths(', "compilerOptions": { "paths": { "my-lib": ["./src/build/index.ts"] } }');
  assert.strictEqual(JSON.parse(replaced.result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', replaced.editedFile));

  const unusable = runStop(tscWithProjects({ 'missing.json': EDITED_FILE_ERROR }), {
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
  const local = runStop(fakeTsc, { ...configs, 'node_modules/.bin/vue-tsc': '' });
  assert.strictEqual(JSON.parse(local.result.stdout).reason, missing.replace('src/index.ts', local.editedFile));

  // The edited src/index.ts belongs to a package in src/, and the tools are one folder up.
  const inPackage = Object.fromEntries(Object.entries(configs).map(([name, text]) => [`src/${name}`, text]));
  const hoisted = runStop(fakeTsc.replace('src/index.ts', 'index.ts'), { ...inPackage, 'node_modules/.bin/vue-tsc': '' });
  assert.strictEqual(JSON.parse(hoisted.result.stdout).reason, missing.replace('src/index.ts', hoisted.editedFile));
})) passed++; else failed++;

if (test('Stop does not use the vue-tsc of a parent folder for a package with its own tsc', () => {
  const fakeTsc = `if (!process.argv.includes('vue-tsc')) { console.log(${JSON.stringify(EDITED_FILE_ERROR.replace('src/index.ts', 'index.ts'))}); process.exitCode = 2; }\n`;
  const { result, editedFile } = runStop(fakeTsc, {
    'src/tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'src/tsconfig.app.json': '{}',
    'src/node_modules/.bin/tsc': '',
    'node_modules/.bin/vue-tsc': '',
  });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));
})) passed++; else failed++;

if (test('Stop keeps using tsc for a tsconfig.json without references, also where vue-tsc is installed', () => {
  const fakeTsc = `if (!process.argv.includes('vue-tsc') && !process.argv.includes('-p')) { console.log(${JSON.stringify(EDITED_FILE_ERROR)}); process.exitCode = 2; }\n`;
  const { result, editedFile } = runStop(fakeTsc, { 'tsconfig.json': '{}', 'node_modules/.bin/vue-tsc': '' });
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
    const { result } = runStop(
      `if (process.argv.includes('-p')) { console.log(${JSON.stringify(falseError)}); process.exitCode = 2; }\n`,
      { ...solution, ...configs });
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
    assert.match(result.stderr, /check skipped for tsconfig\.app\.json/);
    assert.match(result.stderr, reason);
  }

  // The framework is named in the package.json above the package, or next to the referenced config.
  for (const configs of [
    { 'package.json': '{ "devDependencies": { "svelte": "5" } }', 'src/tsconfig.json': solution['tsconfig.json'], 'src/tsconfig.app.json': '{}', 'src/lib/App.svelte': '' },
    { 'package.json': '{ "devDependencies": { "svelte": "5" } }', 'src/tsconfig.json': solution['tsconfig.json'], 'src/tsconfig.app.json': '{}', 'src/env.d.ts': "declare module '*.svelte';" },
    { 'tsconfig.json': '{ "files": [], "references": [{ "path": "./src/tsconfig.app.json" }] }', 'src/tsconfig.app.json': '{}', 'src/package.json': '{ "devDependencies": { "svelte": "5" } }' },
  ]) {
    const { result } = runStop(
      `if (process.argv.includes('-p')) { console.log(${JSON.stringify(falseError)}); console.log(${JSON.stringify(falseError.replace('src/', ''))}); process.exitCode = 2; }\n`,
      configs);
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
    assert.match(result.stderr, /cannot read \.svelte files/);
  }
})) passed++; else failed++;

if (test('Stop still checks a project whose package.json only mentions Vue or Svelte', () => {
  const { result, editedFile } = runStop(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'tsconfig.app.json': '{}',
    'package.json': '{ "description": "Like svelte", "keywords": ["vue", "svelte"], "dependencies": { "react": "19" } }',
  });
  assert.strictEqual(JSON.parse(result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', editedFile));

  // A workspace names Svelte for another package.
  const inWorkspace = runStop(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR.replace('src/index.ts', 'index.ts') }), {
    'package.json': '{ "devDependencies": { "svelte": "5" } }',
    'src/tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'src/tsconfig.app.json': '{ "include": ["."] }',
    'src/node_modules/lib/Lib.svelte': '',
    'site/App.svelte': '',
  });
  assert.strictEqual(JSON.parse(inWorkspace.result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', inWorkspace.editedFile));

  // A package.json that can't be read, here a folder, must not stop the hook.
  const unreadable = runStop(tscWithProjects({ 'tsconfig.app.json': EDITED_FILE_ERROR }), {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
    'tsconfig.app.json': '{}',
    'package.json/keep': '',
  });
  assert.strictEqual(JSON.parse(unreadable.result.stdout).reason, EDITED_FILE_ERROR.replace('src/index.ts', unreadable.editedFile));
})) passed++; else failed++;

if (test('Stop trusts no run that could not read a .vue or .svelte file, and logs it', () => {
  for (const [unreadable, extraFiles] of [
    ["src/main.ts(2,17): error TS2307: Cannot find module './App.vue'.", {}],
    ["src/main.ts(2,10): error TS2614: Module '\"*.vue\"' has no exported member 'x'.", {}],
    ["src/main.ts(2,8): error TS2882: Cannot find module or type declarations for side-effect import of './App.vue'.", {}],
    ["src/ns.ts(2,28): error TS2339: Property 'size' does not exist on type 'typeof import(\"*.svelte\")'.", {}],
    // vue-tsc cannot read a .svelte file either.
    ["src/ns.ts(2,28): error TS2339: Property 'size' does not exist on type 'typeof import(\"*.svelte\")'.", { 'node_modules/.bin/vue-tsc': '' }],
  ]) {
    const { result } = runStop(
      `console.log(${JSON.stringify(unreadable)}); console.log(${JSON.stringify(EDITED_FILE_ERROR)}); process.exitCode = 2;\n`,
      {
        'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
        'tsconfig.app.json': '{}',
        ...extraFiles,
      });
    assert.strictEqual(JSON.parse(result.stdout).decision, undefined, result.stdout);
    assert.match(result.stderr, /could not complete for tsconfig\.app\.json .*cannot read its \.vue or \.svelte files/);
  }
})) passed++; else failed++;

if (test('Stop keeps an ordinary error that only contains a .vue file name', () => {
  for (const type of ['"App.vue"', '"import App.vue"', '{ readonly module: "./App.vue"; }']) {
    const error = `src/index.ts(1,14): error TS2322: Type '${type}' is not assignable to type 'number'.`;
    const { result, editedFile } = runStop(tscWithProjects({ 'tsconfig.app.json': error }), {
      'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }',
      'tsconfig.app.json': '{}',
    });
    assert.strictEqual(JSON.parse(result.stdout).reason, error.replace('src/index.ts', editedFile));
  }
})) passed++; else failed++;

if (test('Stop logs why a referenced config could not be checked', () => {
  for (const [fakeTsc, reason, extraFiles] of [
    ["console.log('error TS5069: Option X cannot be specified.'); process.exitCode = 1;", /TS5069/, {}],
    ["console.log('tsconfig.app.json(7,39): error TS5102: Option baseUrl has been removed.'); process.exitCode = 1;", /TS5102/, {}],
    ["console.error('TypeError: not a function'); process.exitCode = 1;", /vue-tsc failed without a type error/, { 'node_modules/.bin/vue-tsc': '' }],
  ]) {
    const { result } = runStop(`${fakeTsc}\n`, {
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
  const root = fs.mkdtempSync(path.join(tempRoot, 'ts-'));
  writeFiles(root, {
    'plain/package.json': '{}',
    'plain/a.ts': '',
    'plain/tsconfig.json': '{}',
    'vite/package.json': '{}',
    'vite/b.ts': '',
    'vite/tsconfig.json': '{ "files": [], "references": [{ "path": "./one.json" }, { "path": "./two.json" }] }',
    'vite/one.json': '{}',
    'vite/two.json': '{}',
  });
  const timeouts = recordCompilerCalls(['plain/a.ts', 'vite/b.ts'].map(name => path.join(root, name)))
    .map(({ options }) => [path.basename(options.cwd), options.timeout]);
  // Four batches: a formatter and a type check for each of the two projects.
  const share = getPerBatchBudgetMs(getTotalBudgetMs(), 4);
  assert.deepStrictEqual(timeouts, [['plain', share], ['vite', Math.floor(share / 2)], ['vite', Math.floor(share / 2)]]);
})) passed++; else failed++;

console.log(`\n=== Test Results ===`);
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
console.log(`Total:  ${passed + failed}`);

process.exit(failed > 0 ? 1 : 0);
