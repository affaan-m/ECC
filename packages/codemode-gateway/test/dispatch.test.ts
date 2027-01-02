import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatch } from '../src/dispatch.js';
import { Registry } from '../src/index.js';

// Counterexample to trusting the model's list: a registered, requested tool with
// no host grant must have zero invocations, even with structurally valid input.
test('all 512 two-tool dispatch states agree with the authorization invariant', async () => {
  const ids: [string, string] = ['demo.a', 'demo.b'];
  const subsets = [[], [ids[0]], [ids[1]], ids];
  let accepted = 0;
  let explored = 0;
  for (const registered of subsets) {
    const registry = new Registry();
    const calls: string[] = [];
    for (const id of registered) {
      registry.register({ id, domain: 'demo', description: 'Demo tool', input: { value: 'integer' } }, input => {
        calls.push(id);
        return input.value;
      });
    }
    for (const grants of subsets) for (const requested of subsets) for (const id of ids) {
      for (const valid of [false, true]) for (const live of [false, true]) {
        const signal = live ? new AbortController().signal : AbortSignal.abort();
        const access = { registry, grants: new Set(grants), requested: new Set(requested), signal };
        const allowed = registered.includes(id) && grants.includes(id) && requested.includes(id) && valid && live;
        const before = calls.length;
        const response = dispatch(access, id, { value: valid ? 2 : '2' });
        if (allowed) {
          assert.equal(await response, 2);
          assert.equal(calls.at(-1), id);
          accepted++;
        } else {
          await assert.rejects(response);
        }
        assert.equal(calls.length - before, Number(allowed));
        explored++;
      }
    }
  }
  assert.equal(explored, 512);
  assert.equal(accepted, 16);
});

test('does not inspect a late adapter result after cancellation', async () => {
  const registry = new Registry();
  const controller = new AbortController();
  let traversed = false;
  registry.register({ id: 'demo.a', description: 'Demo', domain: 'test', input: {} }, async () => {
    await Promise.resolve();
    return new Proxy({}, { ownKeys: () => { traversed = true; return []; } });
  });
  const grants = new Set(['demo.a']);
  const task = dispatch({ registry, grants, requested: grants, signal: controller.signal }, 'demo.a', {});
  controller.abort();
  await assert.rejects(task, { code: 'CANCELLED' });
  assert.equal(traversed, false);
});
