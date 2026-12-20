'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { runCheckpoint } = require('../../scripts/lib/checkpoint-tests');

const reviewed = ['--reviewed-local-test'];
const fresh = 'PASS test, 3 passed, 0 failed (1 unit(s): 0 cached, 1 ran; Ran) in 50 ms; sandbox on';
const cached = 'FAIL test, 1 passed, 2 failed (1 unit(s): 1 cached, 0 ran; Hit) in 1 ms; sandbox on';

function check(stdout, status = 0) {
  return runCheckpoint(reviewed, {}, () => ({ stdout, status }));
}

test('invokes the reviewed test profile with a fixed version and no shell', () => {
  const report = runCheckpoint(reviewed, {}, (file, args, options) => {
    assert.equal(file, 'mise');
    assert.deepEqual(args, [
      '--no-config', 'x', 'aqua:Mattbusel/throng@0.5.20', '--',
      'throng', 'check', '--repo', '.', '--profile', 'test'
    ]);
    assert.equal(options.shell, false);
    return { status: 0, stdout: 'unit  ok  exit 0  3 passed  0 failed\r\n' + fresh + '\r\n' };
  });
  assert.deepEqual(report, { status: 0, passed: 3, failed: 0, cached: 0, executed: 1 });
});

test('keeps a cached failure blocking and separates mixed evidence', () => {
  assert.deepEqual(check(cached, 2), { status: 2, passed: 1, failed: 2, cached: 1, executed: 0 });
  const mixed = fresh.replace('1 unit(s): 0 cached, 1 ran; Ran', '2 unit(s): 1 cached, 1 ran; Partial');
  assert.deepEqual(check(mixed), { status: 0, passed: 3, failed: 0, cached: 1, executed: 1 });
});

test('never counts missing, unexpected, or inconsistent results as success', () => {
  for (const output of ['', 'PASS test', fresh.replace('3 passed', '0 passed'),
    fresh.replace('test', 'build'), fresh.replace('1 ran', '0 ran'),
    fresh.replace('Ran', 'RemoteHit'), cached]) {
    assert.notEqual(check(output).status, 0);
  }
  assert.equal(check('setup failed', 7).status, 7);
  assert.equal(check(fresh, null).status, 1);
});

test('no subprocess without review, with extra flags or with remote cache enabled', () => {
  for (const args of [[], ['--other'], [...reviewed, '--force']]) {
    assert.notEqual(runCheckpoint(args, {}, assert.fail).status, 0);
  }
  assert.notEqual(runCheckpoint(reviewed, { THRONG_REMOTE_CACHE_URL: 'enabled' }, assert.fail).status, 0);
});

test('missing mise reports a blocked checkpoint without leaking diagnostics', () => {
  const cli = require.resolve('../../scripts/lib/checkpoint-tests');
  const result = spawnSync(process.execPath, [cli, ...reviewed], {
    encoding: 'utf8', env: { PATH: '', SystemRoot: process.env.SystemRoot }
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { status: 1, blocked: 'check unavailable' });
  assert.equal(result.stderr, '');
});
