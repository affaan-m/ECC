'use strict';
/**
 * Tests for scripts/lib/gateguard-state.js.
 *
 * Run with: node tests/lib/gateguard-state.test.js
 */

const assert = require('assert');
const path = require('path');

const {
  getDenialCount,
  getCapAllowCount,
  getTrivialAllowCount,
  getRoutineReadonlyPassCount,
  getClassCounts,
  mergeClassCounts,
  incrementClassCount,
  dirGateKey,
  getDirGates,
  mergeDirGates,
  capDirGates,
  isDeniedCall,
  getBatchLocks,
  mergeBatchLocks,
  capBatchLocks
} = require(path.join(__dirname, '..', '..', 'scripts', 'lib', 'gateguard-state.js'));

console.log('=== Testing gateguard-state.js ===\n');

let passed = 0;
let failed = 0;

function test(desc, fn) {
  try {
    fn();
    console.log(`  ✓ ${desc}`);
    passed++;
  } catch (e) {
    console.log(`  ✗ ${desc}: ${e.message}`);
    failed++;
  }
}

test('trivial_allows reads as a non-negative integer', () => {
  assert.strictEqual(getTrivialAllowCount({ trivial_allows: 3 }), 3);
  for (const bad of [undefined, null, -1, 'x', NaN, Infinity, {}]) {
    assert.strictEqual(getTrivialAllowCount({ trivial_allows: bad }), 0, String(bad));
  }
  assert.strictEqual(getTrivialAllowCount(null), 0);
});

test('routine_readonly_passes reads as a non-negative integer', () => {
  assert.strictEqual(getRoutineReadonlyPassCount({ routine_readonly_passes: 4 }), 4);
  for (const bad of [undefined, null, -1, 'x', NaN, Infinity, {}]) {
    assert.strictEqual(getRoutineReadonlyPassCount({ routine_readonly_passes: bad }), 0, String(bad));
  }
  assert.strictEqual(getRoutineReadonlyPassCount(null), 0);
});

test('malformed or missing counters read as zero', () => {
  assert.strictEqual(getDenialCount(null), 0);
  assert.strictEqual(getDenialCount({ fact_force_denials: 'x' }), 0);
  assert.strictEqual(getDenialCount({ fact_force_denials: -3 }), 0);
  assert.strictEqual(getDenialCount({ fact_force_denials: 2.9 }), 2);
  assert.strictEqual(getCapAllowCount({ cap_allows: Infinity }), 0);
});

test('class counts reject prototype keys and non-numeric values', () => {
  const counts = getClassCounts(JSON.parse('{"denials_by_class":{"__proto__":5,"code":2,"test":"3","prose":0}}'), 'denials_by_class');
  assert.deepStrictEqual(Object.entries(counts), [['code', 2]]);
  assert.strictEqual(Object.getPrototypeOf(counts), null);
  assert.strictEqual(incrementClassCount(counts, 'constructor'), counts);
  assert.strictEqual(incrementClassCount(counts, 'code').code, 3);
  assert.strictEqual(mergeClassCounts(counts, { code: 1, test: 4 }).test, 4);
});

test('dir gates keep valid class-prefixed entries, newest wins on merge, capped at 50', () => {
  const key = dirGateKey('code', '/p/src');
  const gates = getDirGates({
    dir_gates: {
      [key]: { turn: 't1', at: 10, first: '/p/src/a.js', ordinal: 1 },
      '/p/old-shape': { turn: null, at: 10, first: '/p/old-shape/a.js', ordinal: 1 },
      [dirGateKey('config', '/p/cfg')]: { turn: null, at: 10, first: '/p/cfg/a.json', ordinal: 1 },
      [dirGateKey('test', '/p/bad')]: { at: 'soon', first: '/p/bad/a.js' }
    }
  });
  assert.deepStrictEqual(Object.keys(gates), [key]);
  assert.deepStrictEqual({ ...gates[key] }, { turn: 't1', at: 10, first: '/p/src/a.js', ordinal: 1 }, 'no denied call unless one was recorded');
  const withDenied = fields => getDirGates({ dir_gates: { [key]: { turn: 't1', at: 10, first: '/p/src/a.js', ordinal: 1, ...fields } } })[key];
  assert.deepStrictEqual(
    { ...withDenied({ call: 'toolu_1', seen: 'msg_0' }) },
    { turn: 't1', at: 10, first: '/p/src/a.js', ordinal: 1, call: 'toolu_1', seen: 'msg_0' },
    'the denied call and the message seen at the denial are kept'
  );
  assert.strictEqual(withDenied({ call: 'toolu_1' }).seen, null, 'a denial before any assistant message');
  assert.strictEqual(withDenied({ call: 'toolu_1', seen: 7 }).seen, null, 'a malformed seen is read as none');
  for (const bad of ['', 7, null, { id: 'toolu_1' }, ['toolu_1'], 'x'.repeat(129)]) {
    const gate = withDenied({ call: bad, seen: 'msg_0' });
    assert.ok(gate && !('call' in gate) && !('seen' in gate), `malformed call dropped, gate kept: ${JSON.stringify(bad).slice(0, 40)}`);
  }
  const merged = mergeDirGates(gates, { [key]: { turn: 't2', at: 20, first: '/p/src/b.js', ordinal: 2 } });
  assert.strictEqual(merged[key].turn, 't2');
  const many = {};
  for (let i = 0; i < 60; i++) many[dirGateKey('code', `/p/d${i}`)] = { turn: null, at: i, first: `/p/d${i}/a.js`, ordinal: 1 };
  const capped = capDirGates(many);
  assert.strictEqual(Object.keys(capped).length, 50);
  assert.ok(!(dirGateKey('code', '/p/d0') in capped), 'oldest evicted');
});

test('settled inference survives state reads and stale concurrent merges for the same denial', () => {
  const key = dirGateKey('code', '/p/src');
  const live = { call: 'call-1', turn: 'turn-1', seen: null, at: 10, first: '/p/src/a.js', ordinal: 1 };
  const settled = { ...live, inference_ended: true };
  assert.strictEqual(getDirGates({ dir_gates: { [key]: settled } })[key].inference_ended, true);
  assert.strictEqual(getBatchLocks({ batch_locks: { '/p/a.js': settled } })['/p/a.js'].inference_ended, true);
  assert.ok(!getBatchLocks({ batch_locks: { '/p/a.js': { ...live, inference_ended: 'true' } } })['/p/a.js'].inference_ended);
  for (const merge of [mergeDirGates, mergeBatchLocks]) {
    assert.strictEqual(merge({ [key]: settled }, { [key]: live })[key].inference_ended, true, 'stale writer cannot reactivate inference');
    assert.strictEqual(merge({ [key]: live }, { [key]: settled })[key].inference_ended, true);
    assert.ok(!merge({ [key]: settled }, { [key]: { ...live, call: 'call-2', at: 11 } })[key].inference_ended, 'new denial starts its own inference');
  }
});

test('exact batch metadata supports nullable turns and survives stale merges', () => {
  const key = dirGateKey('code', '/p/src');
  const exact = { call: 'call-1', turn: null, seen: null, batch: 'message-1', at: 10, first: '/p/src/a.js', ordinal: 1 };
  assert.strictEqual(isDeniedCall(exact), true);
  assert.strictEqual(isDeniedCall({ ...exact, batch: undefined }), false);
  assert.strictEqual(getBatchLocks({ batch_locks: { '/p/a.js': exact } })['/p/a.js'].batch, 'message-1');
  assert.strictEqual(getDirGates({ dir_gates: { [key]: exact } })[key].batch, 'message-1');
  const unseen = { ...exact, turn: 'turn-1', batch: undefined };
  const learned = { ...unseen, batch: 'message-1', inference_ended: true };
  for (const merge of [mergeDirGates, mergeBatchLocks]) {
    assert.strictEqual(merge({ [key]: learned }, { [key]: unseen })[key].batch, 'message-1');
    assert.strictEqual(merge({ [key]: unseen }, { [key]: learned })[key].batch, 'message-1');
    assert.ok(!merge({ [key]: learned }, { [key]: { ...unseen, call: 'new-call', at: 11 } })[key].batch);
  }
});

test('batch locks keep valid { call, turn, seen, at } entries, newest wins on merge, capped at 50', () => {
  const lock = { call: 'toolu_1', turn: 'turn-1', seen: 'msg_0', at: 10 };
  const locks = getBatchLocks(JSON.parse(JSON.stringify({
    batch_locks: {
      '/p/a.js': { ...lock, extra: true },
      '/p/first.js': { call: 'toolu_2', turn: 'turn-1', at: 10 },
      '/p/odd-seen.js': { ...lock, seen: 7 },
      '/p/b.js': { ...lock, call: '' },
      '/p/c.js': { ...lock, call: 7 },
      '/p/long.js': { ...lock, call: 'x'.repeat(129) },
      '/p/d.js': { ...lock, at: 'soon' },
      '/p/no-turn.js': { ...lock, turn: null },
      '/p/old-shape.js': { batch: 'msg_1', at: 10 },
      '/p/e.js': 'toolu_3',
      constructor: lock
    }
  })));
  assert.deepStrictEqual(Object.entries(locks), [
    ['/p/a.js', lock],
    ['/p/first.js', { call: 'toolu_2', seen: null, turn: 'turn-1', at: 10 }],
    ['/p/odd-seen.js', { ...lock, seen: null }]
  ]);
  assert.strictEqual(Object.getPrototypeOf(locks), null);
  assert.deepStrictEqual(Object.keys(getBatchLocks(JSON.parse(`{"batch_locks":{"__proto__":${JSON.stringify(lock)}}}`))), []);
  assert.deepStrictEqual(Object.keys(getBatchLocks({ batch_locks: [] })), []);
  assert.deepStrictEqual(Object.keys(getBatchLocks(null)), []);
  assert.strictEqual(mergeBatchLocks(locks, { '/p/a.js': { ...lock, call: 'toolu_9', at: 20 } })['/p/a.js'].call, 'toolu_9');
  assert.strictEqual(mergeBatchLocks({ '/p/a.js': { ...lock, call: 'toolu_9', at: 20 } }, locks)['/p/a.js'].call, 'toolu_9', 'older entry never wins');
  const many = {};
  for (let i = 0; i < 60; i++) many[`/p/f${i}.js`] = { ...lock, call: `toolu_${i}`, at: i };
  const capped = capBatchLocks(many);
  assert.strictEqual(Object.keys(capped).length, 50);
  assert.ok(!('/p/f0.js' in capped), 'oldest evicted');
});

test('isDeniedCall accepts only what getBatchLocks reads back unchanged', () => {
  const denied = { call: 'toolu_1', turn: 'turn-1', seen: 'msg_0' };
  const long = 'x'.repeat(129);
  const readBack = entry => getBatchLocks({ batch_locks: { '/p/a.js': { ...entry, at: 10 } } })['/p/a.js'];
  for (const good of [denied, { ...denied, seen: null }, { ...denied, call: 'x'.repeat(128) }]) {
    assert.strictEqual(isDeniedCall(good), true, JSON.stringify(good).slice(0, 60));
    assert.deepStrictEqual({ ...readBack(good) }, { ...good, at: 10 });
  }
  const malformed = [null, 'toolu_1', [], {}, { call: 'toolu_1', turn: 'turn-1' }];
  const outOfShape = [{ call: long }, { call: '' }, { turn: long }, { turn: null }, { seen: long }, { seen: 7 }].map(fields => ({ ...denied, ...fields }));
  for (const bad of [...malformed, ...outOfShape]) {
    assert.strictEqual(isDeniedCall(bad), false, JSON.stringify(bad).slice(0, 60));
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
