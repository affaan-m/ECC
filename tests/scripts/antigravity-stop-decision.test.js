'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const bridgePath = path.resolve(__dirname, '../../scripts/hooks/antigravity-hook-bridge.js');

async function invokeStop(child, hook = 'stop:hookify-runtime') {
  let output = '';
  const module = { exports: {} };
  const imports = {
    'node:perf_hooks': require('node:perf_hooks'),
    fs, os: require('os'), path, crypto: require('crypto'),
    child_process: { spawnSync: () => child },
    './bash-hook-dispatcher': {}, './gateguard-fact-force': {},
    './doc-file-warning': {}, './post-edit-accumulator': {},
    '../lib/powershell-destructive-command': {},
    '../lib/hook-flags': { isHookEnabled: () => true, isDryRun: () => false, readManagedSetupConfig: () => ({}) },
    '../lib/antigravity-hook-groups': require('../../scripts/lib/antigravity-hook-groups'),
    '../lib/antigravity-dedupe': require('../../scripts/lib/antigravity-dedupe'),
    '../lib/observer-sessions': require('../../scripts/lib/observer-sessions'),
    './hook-input': { resolveMaxStdin: () => 1024, readStdinRaw: async () => ({ raw: '{}', truncated: false }) },
  };
  const requireStub = name => imports[name];
  requireStub.main = module;
  vm.runInNewContext(fs.readFileSync(bridgePath, 'utf8'), {
    require: requireStub, module, __dirname: path.dirname(bridgePath),
    process: { argv: ['node', bridgePath, '--mode', 'stop', '--hook', hook], env: {}, platform: process.platform, execPath: process.execPath, stdin: {}, stdout: { write: value => { output += value; } } },
  });
  await new Promise(resolve => setImmediate(resolve));
  return JSON.parse(output);
}

test('stop hookify block decisions become Antigravity continuations', async () => {
  const result = await invokeStop({ status: 0, stdout: JSON.stringify({ decision: 'block', reason: 'Finish the required checks' }), stderr: '' });
  assert.deepEqual(result, { decision: 'continue', reason: 'Finish the required checks' });
});

test('stop hookify diagnostics without a block do not cause a continuation loop', async () => {
  const result = await invokeStop({ status: 0, stdout: '', stderr: 'A rule was skipped' });
  assert.deepEqual(result, { decision: 'allow' });
});

test('stop evaluate-session block nudge becomes an Antigravity continuation', async () => {
  const result = await invokeStop(
    { status: 0, stdout: JSON.stringify({ decision: 'block', reason: '[ContinuousLearning] Session has 12 messages' }), stderr: '' },
    'stop:evaluate-session'
  );
  assert.deepEqual(result, { decision: 'continue', reason: '[ContinuousLearning] Session has 12 messages' });
});

test('stop evaluate-session advisory stderr without a block returns allow', async () => {
  const result = await invokeStop(
    { status: 0, stdout: '', stderr: '[ContinuousLearning] Session too short (5 messages)' },
    'stop:evaluate-session'
  );
  assert.deepEqual(result, { decision: 'allow' });
});

test('stop format-typecheck block decision on stdout becomes an Antigravity continuation', async () => {
  const result = await invokeStop(
    { status: 0, stdout: JSON.stringify({ decision: 'block', reason: 'Type error in app.ts:12' }), stderr: '' },
    'stop:format-typecheck'
  );
  assert.deepEqual(result, { decision: 'continue', reason: 'Type error in app.ts:12' });
});

test('stop format-typecheck echoed Stop payload without a block returns allow', async () => {
  const result = await invokeStop(
    { status: 0, stdout: JSON.stringify({ hook_event_name: 'Stop' }), stderr: '' },
    'stop:format-typecheck'
  );
  assert.deepEqual(result, { decision: 'allow' });
});

test('stop internal truncation and error stderr notices on exit 0 return allow', async () => {
  const truncation = await invokeStop(
    { status: 0, stdout: '', stderr: '[Hook] stop-format-typecheck: stdin exceeded 1MB; suppressing pass-through (fail-open)' },
    'stop:format-typecheck'
  );
  assert.deepEqual(truncation, { decision: 'allow' });
  const internalError = await invokeStop(
    { status: 0, stdout: '', stderr: '[Hook] check-console-log error: ENOENT' },
    'stop:check-console-log'
  );
  assert.deepEqual(internalError, { decision: 'allow' });
  const warning = await invokeStop(
    { status: 0, stdout: '', stderr: '[Hook] WARNING: console.log found in app.js' },
    'stop:check-console-log'
  );
  assert.deepEqual(warning, { decision: 'continue', reason: '[Hook] WARNING: console.log found in app.js' });
});
