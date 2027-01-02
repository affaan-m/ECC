import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { serve } from '../src/sandbox.js';

// Exercise the worker entry point over a real MessagePort in this process, so
// coverage also records code that a forcibly terminated worker cannot flush.
test('a fresh QuickJS context bridges only serialized data in FIFO order', async t => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  const code = "return await Promise.all([1, 2].map(n => call('a.b', { n })))";
  const run = serve(port1, { code, timeoutMs: 2000 });
  for (const n of [1, 2]) {
    const [request] = await once(port2, 'message');
    assert.deepEqual(request, { type: 'call', payload: JSON.stringify({ id: 'a.b', input: { n } }) });
    port2.postMessage(JSON.stringify(n * 3));
  }
  assert.deepEqual(await once(port2, 'message'), [{ type: 'result', payload: '[3,6]' }]);
  await run;
});

test('worker rejects malformed and incomplete programs using only public error codes', async t => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  for (const [code, expected] of [
    ['broken )', 'INVALID_CODE'], ['throw 1', 'EXECUTION_FAILED'],
    ['return undefined', 'INVALID_RESULT'], ['await new Promise(() => {})', 'STALLED'],
    ["call('a.b', {}); return true", 'UNAWAITED_CALL'],
    ["return await call('a.b', {text:'x'.repeat(18000)})", 'INVALID_ARGUMENTS'],
    ["return await Promise.all(Array(9).fill(0).map(() => call('a.b', {})))", 'CALL_LIMIT'],
    ["return 'x'.repeat(300000)", 'RESULT_LIMIT']
  ] as const) {
    const run = serve(port1, { code, timeoutMs: 2000 });
    assert.deepEqual(await once(port2, 'message'), [{ type: 'error', code: expected }]);
    await run;
  }
});
