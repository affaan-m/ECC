import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatch } from '../src/dispatch.js';
import { Registry } from '../src/index.js';
import { filterJson, present } from '../src/results.js';

test('adapter byte accounting stops traversal before expanding all repeated references', async () => {
  const registry = new Registry();
  const key = 'demo.test';
  let reachedTail = false;
  const tail = new Proxy({}, { ownKeys: () => { reachedTail = true; return []; } });
  const value = 'x'.repeat(32768);
  registry.register({ id: key, domain: 'demo', description: 'Large result', input: {} }, () =>
    [value, value, value, tail]);
  const grants = new Set([key]);
  const access = { registry, grants, requested: grants, signal: new AbortController().signal };
  await assert.rejects(dispatch(access, key, {}), { code: 'RESULT_LIMIT' });
  assert.equal(reachedTail, false);
});

test('filtering removes reserved and sensitive field names at any depth before clipping', () => {
  const data = JSON.parse('{"z":0,"apiKey":"synthetic","a":[{"password":true,"Authorization":"x","nested":{"cookie":"x","ok":true}}],"__proto__":{}}');
  const safe = filterJson(data);
  assert.equal(JSON.stringify(safe), '{"a":[{"nested":{"ok":true}}],"z":0}');
  assert.deepEqual(present({ key: 'z', token: 'x'.repeat(5000) }), {
    value: { key: 'z' }, truncated: false
  });
  for (const value of [undefined, Number.NaN, new Map(), 1n, { get a() { throw new Error('must not read'); } }]) {
    assert.throws(() => filterJson(value), { code: 'INVALID_RESULT' });
  }
});

test('preserves exact JSON byte boundaries for ASCII and multibyte values', () => {
  const exact = 'x'.repeat(4094);
  assert.deepEqual(present(exact), { value: exact, truncated: false });
  assert.equal(present(`${exact}y`).truncated, true);
  assert.equal(present('é'.repeat(2047)).truncated, false);
  assert.equal(present('é'.repeat(2048)).truncated, true);
});
