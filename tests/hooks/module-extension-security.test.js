'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');

// Virtual filesystem paths keep cmd.exe metacharacter cases portable, including
// characters which Windows cannot create as actual filenames. Real hook code
// runs below; subprocess calls are recorded before anything could execute.
const root = path.resolve(path.parse(process.cwd()).root, 'ecc-module-security');
const home = path.join(root, 'home');
const extensions = ['mjs', 'cjs', 'mts', 'cts'];

function runHook(hook, filePath) {
  const filename = path.resolve(__dirname, '../../scripts/hooks', `${hook}.js`);
  const actualRequire = createRequire(filename);
  const module = { exports: {} };
  const calls = [];
  const record = (bin, args, options = {}) => { calls.push({ bin, args: Array.from(args), options }); return { status: 0 }; };
  const requireHook = request => {
    if (request === 'fs') return { existsSync: () => true, readFileSync: () => `${filePath}\n`, unlinkSync: () => {} };
    if (request === 'os') return { tmpdir: () => root, homedir: () => home };
    if (request === 'child_process') return { spawnSync: record, execFileSync: record };
    if (request === '../lib/resolve-formatter') return {
      findProjectRoot: () => root, detectFormatter: () => 'prettier',
      resolveFormatterBin: () => ({ bin: 'prettier.cmd', prefix: [] }),
    };
    if (request === './pre-bash-commit-quality') {
      const helper = actualRequire(request);
      return {
        ...helper,
        runLinterCommand: (command, args, options = {}) => {
          const invocation = helper.getLinterInvocation(command, args, options.platform);
          const overrides = { ...options };
          delete overrides.platform;
          return record(invocation.command, invocation.args, {
            ...invocation.options, ...overrides, shell: false
          });
        }
      };
    }
    return actualRequire(request);
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: requireHook, module,
    process: { ...process, platform: 'win32', cwd: () => root, stderr: { write: () => {} } },
  }, { filename });
  const input = JSON.stringify({ session_id: 'security', tool_input: { file_path: filePath } });
  assert.strictEqual(module.exports.run(input), input);
  return calls;
}

// A Windows .cmd shim runs through cmd.exe, which reads each argument from an
// ECC_LINTER_TOKEN_<n> environment value. Return the argv the shim receives.
function shimArgv(call) {
  if (!call.options.windowsVerbatimArguments) return [call.bin, ...call.args];
  const env = call.options.env || {};
  const argv = [];
  for (let index = 0; `ECC_LINTER_TOKEN_${index}` in env; index++) argv.push(env[`ECC_LINTER_TOKEN_${index}`]);
  return argv;
}

let passed = 0;
let failed = 0;
function test(name, callback) {
  try {
    callback();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

for (const extension of extensions) {
  test(`.${extension} paths reach Windows formatter shims only as literal arguments`, () => {
    for (const character of ['&', '|', '<', '>', '^', '%', '!', '(', ')', ' ', '$', ';', '`']) {
      const file = path.join(root, `edited${character}module.${extension}`);
      for (const hook of ['post-edit-format', 'stop-format-typecheck']) {
        const calls = runHook(hook, file);
        const formatter = calls.filter(call => call.args[0] !== 'tsc');
        assert.deepStrictEqual(formatter.map(shimArgv), [['prettier.cmd', '--write', file]], `${hook} formats ${JSON.stringify(character)}`);
        const [{ bin, args, options }] = formatter;
        assert.strictEqual(options.shell, false, `${hook} must not add a second shell`);
        assert.strictEqual(options.windowsVerbatimArguments, true);
        assert.ok([bin, ...args].every(part => !part.includes('module')), `${hook} keeps the path out of cmd.exe source`);
        const references = shimArgv(formatter[0]).map((_, index) => `"%ECC_LINTER_TOKEN_${index}%"`);
        assert.strictEqual(args[args.length - 1], `"${references.join(' ')}"`, `${hook} quotes every argument reference`);
        for (const call of calls.filter(call => call.args[0] === 'tsc')) assert.deepStrictEqual(call.args, ['tsc', '--noEmit', '--pretty', 'false']);
      }
    }
  });
  test(`.${extension} paths that could end their quotes never reach a formatter`, () => {
    // The Stop accumulator holds one path per line, so a newline only reaches the Edit hook.
    for (const [character, hooks] of [['"', ['post-edit-format', 'stop-format-typecheck']],
      ['\r', ['post-edit-format', 'stop-format-typecheck']], ['\n', ['post-edit-format']]]) {
      const file = path.join(root, `edited${character}module.${extension}`);
      for (const hook of hooks) {
        const formatter = runHook(hook, file).filter(call => call.args[0] !== 'tsc');
        assert.deepStrictEqual(formatter, [], `${hook} refuses ${JSON.stringify(character)}`);
      }
    }
  });
  test(`.${extension} plugin-clone edits never reach Stop formatters or typecheck`, () => {
    const safe = path.join(root, `safe.${extension}`);
    assert.ok(runHook('stop-format-typecheck', safe).some(call => shimArgv(call)[0] === 'prettier.cmd'));
    for (const base of [root, home]) {
      const pluginFile = path.join(base, '.claude', 'plugins', 'installed', `source.${extension}`);
      assert.strictEqual(runHook('stop-format-typecheck', pluginFile).length, 0);
    }
  });
}

console.log(`\nPassed: ${passed}, Failed: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
