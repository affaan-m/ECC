import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDemoGateway, Gateway, Registry } from '../src/index.js';

const spec = {
  id: 'demo.read', domain: 'demo', description: 'Read an item',
  input: { key: 'string' }
} as const;
const capabilities = [spec.id];

function host() {
  const registry = new Registry();
  registry.register(spec, ({ key }) => ({
    key, nested: [{ visible: true, accessToken: 'synthetic' }], password: 'synthetic'
  }));
  return new Gateway(registry, capabilities);
}

test('composes typed calls with deterministic ordering, even for Promise.all', async () => {
  const code = `const items = await Promise.all(['b','a'].map(key => call('demo.read', { key })));
    return items.map(item => ({ key: item.key, fields: Object.keys(item).sort(), inner: Object.keys(item.nested[0]) }));`;
  const result = await host().execute({ code, capabilities });
  assert.deepEqual(result, {
    ok: true,
    value: ['b', 'a'].map(key => ({ key, fields: ['key', 'nested'], inner: ['visible'] })),
    truncated: false,
    trace: [{ step: 1, tool: spec.id, status: 'ok' }, { step: 2, tool: spec.id, status: 'ok' }]
  });
});

test('does not share guest globals or expose host modules, processes, or network', async () => {
  const gateway = host();
  const first = await gateway.execute({ code: 'globalThis.previous = 7; return previous', capabilities: [] });
  assert.ok(first.ok);
  const probe = 'return [typeof previous, typeof process, typeof require, typeof fetch, typeof WebSocket, typeof Buffer]';
  const result = await gateway.execute({ code: probe, capabilities: [] });
  assert.ok(result.ok);
  assert.deepEqual(result.value, Array(6).fill('undefined'));
  const imported = await gateway.execute({ code: "return await import('node:fs')", capabilities: [] });
  assert.equal(imported.ok, false);
});

test('fails closed on malformed requests, unknown capabilities, ungranted and missing requests', async () => {
  const gateway = host();
  for (const bad of [
    { code: '', capabilities: [] }, { code: 'return 1', capabilities: ['*'] },
    { code: 'return 1', capabilities: [...capabilities, ...capabilities] },
    { code: 'return 1', capabilities, timeoutMs: 0 }, { code: 'return 1', capabilities, timeoutMs: 5001 },
    { code: 'x'.repeat(16385), capabilities: [] }, { code: 'return 1', capabilities, extra: true }
  ]) {
    const result = await gateway.execute(bad);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_REQUEST');
  }
  const denied = await gateway.execute({ code: "return await call('demo.read', {key:'x'})", capabilities: [] });
  assert.ok(!denied.ok);
  assert.equal(denied.error.code, 'CAPABILITY_DENIED');
  const unknown = await createDemoGateway().execute({ code: 'return 1', capabilities: ['github.search_issues'] });
  assert.ok(!unknown.ok);
  assert.equal(unknown.error.code, 'CAPABILITY_DENIED');
});

test('validates closed argument types and ignores no adapter failures', async () => {
  const registry = new Registry();
  let invocations = 0;
  registry.register(spec, () => {
    invocations++;
    throw new Error('sensitive detail');
  });
  const grants = [spec.id];
  const gateway = new Gateway(registry, grants);
  grants.length = 0;
  for (const args of ['{}', '{ key: 7 }', '{ key: "x", extra: 1 }', 'null', '[]']) {
    const result = await gateway.execute({ code: `return await call('demo.read', ${args})`, capabilities });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_ARGUMENTS');
  }
  assert.equal(invocations, 0);
  const bad = await gateway.execute({ code: "return await call('demo.read', {key: 'do not log'})", capabilities });
  assert.ok(!bad.ok);
  assert.equal(bad.error.code, 'TOOL_FAILED');
  assert.doesNotMatch(JSON.stringify(bad), /sensitive detail|do not log|stack|node_modules/);
  assert.equal(invocations, 1);
});

test('filters before truncation and never splits UTF-8 or exceeds the serialized value budget', async () => {
  const gateway = host();
  const run = (code: string) => gateway.execute({ code, capabilities: [] });
  const first = await run('return {z: String.fromCodePoint(0x1f499).repeat(2000), a: 1, headers: {authorization: "synthetic"}}');
  const second = await run('return {a: 1, headers: {authorization: "synthetic"}, z: String.fromCodePoint(0x1f499).repeat(2000)}');
  assert.ok(first.ok && first.truncated);
  assert.deepEqual(first, second);
  assert.equal(typeof first.value, 'string');
  assert.doesNotMatch(String(first.value), /synthetic|\uFFFD/);
  assert.ok(Buffer.byteLength(JSON.stringify(first.value)) <= 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(first.value)) > 4050);
  const escaped = await run('return String.fromCharCode(34).repeat(6000)');
  assert.ok(escaped.ok && escaped.truncated);
  assert.ok(Buffer.byteLength(JSON.stringify(escaped.value)) <= 4096);
});

test('bounds call count and guest output, including unobserved promises', async () => {
  const gateway = host();
  const many = await gateway.execute({ capabilities, code: `
    for(let i=0;i<9;i++) await call("demo.read", {key:String(i)});
    return true;` });
  assert.ok(!many.ok);
  assert.equal(many.error.code, 'CALL_LIMIT');
  assert.equal(many.trace.length, 8);
  const huge = await gateway.execute({ capabilities, code: "return 'x'.repeat(300000)" });
  assert.ok(!huge.ok);
  assert.equal(huge.error.code, 'RESULT_LIMIT');
  const detached = await gateway.execute({ capabilities, code: "call('demo.read', {key:'x'}); return 1" });
  assert.ok(!detached.ok);
  assert.equal(detached.error.code, 'UNAWAITED_CALL');
});

test('reports syntax, runtime, non-JSON, stalled and CPU-bound programs without guest text', async () => {
  const gateway = host();
  for (const [code, expected] of [
    ['return )', 'INVALID_CODE'], ['throw new Error("sensitive detail")', 'EXECUTION_FAILED'],
    ['return undefined', 'INVALID_RESULT'], ['await new Promise(() => {})', 'STALLED'],
    ['while(true) {}', 'TIMEOUT']
  ] as const) {
    const result = await gateway.execute({ code, capabilities: [], timeoutMs: expected === 'TIMEOUT' ? 200 : 2000 });
    assert.ok(!result.ok);
    assert.equal(result.error.code, expected);
    assert.doesNotMatch(JSON.stringify(result), /sensitive detail|stack|while\(true\)/);
  }
  assert.equal((await gateway.execute({ code: 'return 2 + 2', capabilities: [] })).ok, true);
});

test('timeouts abort adapters and forbid later calls or trace mutation', async () => {
  const registry = new Registry();
  let calls = 0;
  let aborted = false;
  registry.register(spec, (_args, signal) => new Promise(resolve => {
    calls++;
    signal.addEventListener('abort', () => { aborted = true; resolve(1); }, { once: true });
  }));
  const gateway = new Gateway(registry, capabilities);
  const code = "await call('demo.read', {key:'a'}); return await call('demo.read', {key:'b'})";
  const result = await gateway.execute({ code, capabilities, timeoutMs: 600 });
  assert.ok(!result.ok);
  assert.equal(result.error.code, 'TIMEOUT');
  assert.equal(aborted, true);
  const snapshot = JSON.stringify(result);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(result), snapshot);
  assert.equal(calls, 1);
  const cancelled = await gateway.execute({ code, capabilities }, AbortSignal.abort());
  assert.ok(!cancelled.ok);
  assert.equal(cancelled.error.code, 'CANCELLED');
  assert.equal(calls, 1);
});

test('enforces concurrent execution cap, observes in-flight cancellation and recovers slots', async () => {
  const gateway = host();
  const abort = new AbortController();
  const request = { code: 'while(true) {}', capabilities: [] };
  const tasks = Array.from({ length: 4 }, () => gateway.execute(request, abort.signal));
  const busy = await gateway.execute(request);
  assert.ok(!busy.ok);
  assert.equal(busy.error.code, 'BUSY');
  abort.abort();
  for (const task of tasks) {
    const result = await task;
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'CANCELLED');
  }
  assert.equal((await gateway.execute({ ...request, code: 'return true' })).ok, true);
});

test('rejects oversized intermediate values and strictly bounds nested or adversarial JSON', async () => {
  const registry = new Registry();
  registry.register(spec, () => 'x'.repeat(70_000));
  const gateway = new Gateway(registry, capabilities);
  const result = await gateway.execute({ capabilities, code: "return await call('demo.read', {key:'x'})" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, 'RESULT_LIMIT');
  for (const code of [
    'let x=0; for(let i=0; i<40; i++) x=[x]; return x',
    'return Array(20000).fill(0)'
  ]) {
    const deep = await gateway.execute({ capabilities, code });
    assert.ok(!deep.ok);
    assert.equal(deep.error.code, 'RESULT_LIMIT');
  }
});

test('rejects a parallel overflow or oversized call before dispatch, even if the guest catches it', async () => {
  const gateway = host();
  for (const [code, expected] of [
    ["return await Promise.all(Array.from({length:9}, () => call('demo.read', {key:'x'})))", 'CALL_LIMIT'],
    ["return await call('demo.read', {key:'a'.repeat(18000)}).catch(() => null)", 'INVALID_ARGUMENTS']
  ] as const) {
    const result = await gateway.execute({ code, capabilities });
    assert.ok(!result.ok);
    assert.equal(result.error.code, expected);
    assert.deepEqual(result.trace, []);
  }
});

test('rejects unsupported JSON results instead of silently changing values', async () => {
  for (const code of ['return { x: undefined }', 'return [NaN]', 'return 1n', 'const x = {}; x.x = x; return x']) {
    const result = await host().execute({ code, capabilities: [] });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_RESULT');
  }
});
