'use strict';

const assert = require('assert');
const {
  ROOT_SITE,
  addBlockBinding,
  addCall,
  addInvocation,
  addValueBinding,
  bodySite,
  comparePositions,
  createBindingTimeline,
  evaluateCalls,
  nestedSite,
  payloadSite,
  positionAt,
  processSite,
} = require('../../scripts/lib/powershell-binding-order');

console.log('=== Testing powershell-binding-order.js ===\n');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    failed += 1;
  }
}

function block(timeline, functionName, offset, site = ROOT_SITE) {
  const definition = Object.freeze({
    functionName,
    position: positionAt(site, offset),
    scope: site.scope,
    branch: site.branch,
  });
  addBlockBinding(timeline, definition);
  return definition;
}

const value = (timeline, name, offset, site = ROOT_SITE) =>
  addValueBinding(timeline, name, site, positionAt(site, offset));
const call = (timeline, name, offset, site = ROOT_SITE) =>
  addCall(timeline, name, site, positionAt(site, offset), true);

function assertResult(timeline, expectedBlocks, unbound) {
  const result = evaluateCalls(timeline);
  assert.deepStrictEqual([...result.definitions].map(definition => definition.position),
    expectedBlocks.map(definition => definition.position));
  assert.strictEqual(result.unbound, unbound, 'unbound');
  assert.strictEqual(result.exceeded, false, 'exceeded');
}

test('orders positions, with text parsed again staying where its caller is', () => {
  const payload = payloadSite(ROOT_SITE, [20]);
  assert.ok(comparePositions([20], positionAt(payload, 0)) < 0);
  assert.ok(comparePositions(positionAt(payload, 500), [21]) < 0);
  assert.strictEqual(comparePositions(positionAt(payload, 3), [20, 3]), 0);
});

test('a binding made after a call does not decide it', () => {
  const timeline = createBindingTimeline();
  value(timeline, '$b', 0);
  call(timeline, '$b', 10);
  block(timeline, '$b', 20);
  assertResult(timeline, [], true);
});

test('a later binding replaces an earlier one for later calls only', () => {
  const timeline = createBindingTimeline();
  const first = block(timeline, '$b', 0);
  call(timeline, '$b', 10);
  const second = block(timeline, '$b', 20);
  call(timeline, '$b', 30);
  value(timeline, '$b', 40);
  assertResult(timeline, [first, second], false);
  call(timeline, '$b', 50);
  assertResult(timeline, [first, second], true);
});

test('a child scope keeps its bindings and reads those around it', () => {
  const timeline = createBindingTimeline();
  const child = nestedSite(ROOT_SITE, 100, 'child');
  const outer = block(timeline, '$b', 0);
  call(timeline, '$b', 10, child);
  value(timeline, '$b', 20, child);
  call(timeline, '$b', 200);
  assertResult(timeline, [outer], false);
  call(timeline, '$b', 30, child);
  assertResult(timeline, [outer], true);
});

test('a binding in a branch adds to what a call may find', () => {
  const timeline = createBindingTimeline();
  const branch = nestedSite(ROOT_SITE, 100, 'branch');
  const first = block(timeline, '$b', 0);
  const second = block(timeline, '$b', 5, branch);
  call(timeline, '$b', 200);
  assertResult(timeline, [first, second], false);
  value(timeline, '$b', 10, branch);
  call(timeline, '$b', 201);
  assertResult(timeline, [first, second], true);
});

test('a call in a body is read from the first to the last invocation of the body', () => {
  const body = bodySite(ROOT_SITE, 0, 'f');
  const run = (offsets) => {
    const timeline = createBindingTimeline();
    call(timeline, '$b', 5, body);
    const definition = block(timeline, '$b', 50);
    for (const offset of offsets) addInvocation(timeline, 'f', ROOT_SITE, [offset]);
    return { timeline, definition };
  };

  const after = run([60]);
  assertResult(after.timeline, [after.definition], false);
  assertResult(run([40]).timeline, [], true);
  const never = run([]);
  assertResult(never.timeline, [never.definition], false);

  const between = run([60, 80]);
  value(between.timeline, '$b', 70);
  assertResult(between.timeline, [between.definition], true);
});

test('a body invoked by a body is read where the outer one is invoked', () => {
  const timeline = createBindingTimeline();
  const outerBody = bodySite(ROOT_SITE, 0, 'f');
  const innerBody = bodySite(ROOT_SITE, 10, 'g');
  value(timeline, '$b', 20);
  addInvocation(timeline, 'g', outerBody, [5]);
  call(timeline, '$b', 15, innerBody);
  addInvocation(timeline, 'f', ROOT_SITE, [30]);
  const later = block(timeline, '$b', 40);
  assertResult(timeline, [], true);
  addInvocation(timeline, 'g', ROOT_SITE, [50]);
  assertResult(timeline, [later], true);
});

test('a body reads the scopes it is invoked from', () => {
  const run = (valueOffset, invokeOffset) => {
    const timeline = createBindingTimeline();
    const known = block(timeline, '$b', 0);
    const body = bodySite(ROOT_SITE, 20, 'g');
    const caller = nestedSite(ROOT_SITE, 60, 'child');
    call(timeline, '$b', 5, body);
    value(timeline, '$b', valueOffset, caller);
    addInvocation(timeline, 'g', caller, positionAt(caller, invokeOffset));
    return { timeline, known };
  };
  // The value replaced the block before the body ran, so the block is not read.
  assertResult(run(1, 9).timeline, [], true);
  const after = run(9, 1);
  assertResult(after.timeline, [after.known], false);
});

// `g` calls `$b`, and `f` invokes `g` after `bind` has filled the body of `f`.
function calledThrough(bind) {
  const timeline = createBindingTimeline();
  const callee = bodySite(ROOT_SITE, 20, 'g');
  const caller = bodySite(ROOT_SITE, 40, 'f');
  call(timeline, '$b', 5, callee);
  const bound = bind(timeline, caller);
  addInvocation(timeline, 'g', caller, positionAt(caller, 30));
  return { timeline, caller, bound };
}

test('a caller that is certain to bind the variable hides the scopes around it', () => {
  for (const outer of [value, block]) {
    const { timeline, bound } = calledThrough((made, caller) => block(made, '$b', 2, caller));
    outer(timeline, '$b', 0);
    addInvocation(timeline, 'f', ROOT_SITE, [90]);
    assertResult(timeline, [bound], false);
  }
});

test('a caller is read at its current binding, not one it replaced', () => {
  const replaced = calledThrough((made, caller) => {
    value(made, '$b', 2, caller);
    return block(made, '$b', 4, caller);
  });
  addInvocation(replaced.timeline, 'f', ROOT_SITE, [90]);
  assertResult(replaced.timeline, [replaced.bound], false);

  const unknown = calledThrough((made, caller) => {
    const first = block(made, '$b', 2, caller);
    value(made, '$b', 4, caller);
    return first;
  });
  addInvocation(unknown.timeline, 'f', ROOT_SITE, [90]);
  assertResult(unknown.timeline, [], true);
});

test('a binding in a branch of a caller leaves the scopes that invoke it in play', () => {
  const inBranch = (made, caller) => block(made, '$b', 2, nestedSite(caller, 2, 'branch'));
  const unbound = calledThrough(inBranch);
  addInvocation(unbound.timeline, 'f', ROOT_SITE, [90]);
  assertResult(unbound.timeline, [unbound.bound], true);

  const known = calledThrough(inBranch);
  const outer = block(known.timeline, '$b', 0);
  addInvocation(known.timeline, 'f', ROOT_SITE, [90]);
  assertResult(known.timeline, [known.bound, outer], false);
});

test('every invocation of a body is read', () => {
  const { timeline, bound } = calledThrough((made, caller) => block(made, '$b', 2, caller));
  addInvocation(timeline, 'f', ROOT_SITE, [90]);
  assertResult(timeline, [bound], false);
  addInvocation(timeline, 'g', bodySite(ROOT_SITE, 60, 'h'), [65]);
  addInvocation(timeline, 'h', ROOT_SITE, [95]);
  assertResult(timeline, [bound], true);
});

test('a long chain of callers and a cycle of them end', () => {
  const timeline = createBindingTimeline();
  const length = 20000;
  const bodies = Array.from({ length }, (_, index) => bodySite(ROOT_SITE, index * 10, `f${index}`));
  call(timeline, '$b', 5, bodies[length - 1]);
  for (let index = 0; index < length; index += 1) {
    const next = `f${(index + 1) % length}`;
    addInvocation(timeline, next, bodies[index], positionAt(bodies[index], 2));
  }
  const known = block(timeline, '$b', length * 10);
  addInvocation(timeline, 'f0', ROOT_SITE, [length * 10 + 5]);
  assertResult(timeline, [known], false);
  addInvocation(timeline, `f${length >> 1}`, ROOT_SITE, [1]);
  assertResult(timeline, [known], true);
});

test('a body that only uninvoked bodies invoke is read as if it ran last', () => {
  for (const names of [['f'], ['f', 'g']]) {
    const timeline = createBindingTimeline();
    const bodies = names.map((name, index) => bodySite(ROOT_SITE, 20 + index * 20, name));
    value(timeline, '$b', 1);
    call(timeline, '$b', 5, bodies[0]);
    bodies.forEach((body, index) => addInvocation(timeline, names[(index + 1) % names.length], body, positionAt(body, 9)));
    assertResult(timeline, [], true);
    const known = block(timeline, '$b', 90);
    assertResult(timeline, [known], false);
  }
});

test('many variables called through a long chain of callers stay within the budget', () => {
  const timeline = createBindingTimeline();
  const length = 1000;
  const bodies = Array.from({ length }, (_, index) => bodySite(ROOT_SITE, 10000 + index * 10, `f${index}`));
  const blocks = Array.from({ length: 500 }, (_, index) => block(timeline, `$v${index}`, index));
  for (let index = 0; index < length - 1; index += 1) {
    addInvocation(timeline, `f${index + 1}`, bodies[index], positionAt(bodies[index], 2));
  }
  blocks.forEach((_, index) => call(timeline, `$v${index}`, 5, bodies[length - 1]));
  addInvocation(timeline, 'f0', ROOT_SITE, [90000]);
  const startedAt = Date.now();
  const result = evaluateCalls(timeline);
  assert.strictEqual(result.exceeded, false);
  assert.strictEqual(result.unbound, false);
  assert.strictEqual(result.definitions.size, blocks.length);
  assert.ok(Date.now() - startedAt < 2000, 'evaluation took too long');
});

test('a command handed to another process keeps its bindings', () => {
  const timeline = createBindingTimeline();
  const other = processSite(payloadSite(ROOT_SITE, [10]), [10]);
  value(timeline, '$b', 0);
  block(timeline, '$b', 0, other);
  call(timeline, '$b', 20);
  assertResult(timeline, [], true);
});

test('a member takes the value of the variable it belongs to', () => {
  const timeline = createBindingTimeline();
  value(timeline, '$h', 0);
  call(timeline, '$h.a', 10);
  block(timeline, '$h.a', 20);
  assertResult(timeline, [], true);
});

test('calls that see the same bindings share the work', () => {
  const timeline = createBindingTimeline();
  const child = nestedSite(ROOT_SITE, 0, 'child');
  const branch = nestedSite(ROOT_SITE, 0, 'branch');
  const blocks = [];
  for (let index = 0; index < 3000; index += 1) value(timeline, '$b', index, child);
  for (let index = 0; index < 3000; index += 1) blocks.push(block(timeline, '$b', 3000 + index, branch));
  for (let index = 0; index < 3000; index += 1) call(timeline, '$b', 9000 + index);
  const result = evaluateCalls(timeline);
  assert.strictEqual(result.exceeded, false);
  assert.strictEqual(result.unbound, false);
  assert.strictEqual(result.definitions.size, blocks.length);
});

test('reports the calls as unknown when the work runs out', () => {
  const timeline = createBindingTimeline();
  for (let index = 0; index < 3000; index += 1) value(timeline, '$b', index);
  for (let index = 0; index < 3000; index += 1) {
    call(timeline, '$b', 5000 + index, nestedSite(ROOT_SITE, 5000 + index, 'child'));
  }
  const startedAt = Date.now();
  const result = evaluateCalls(timeline);
  assert.strictEqual(result.exceeded, true);
  assert.strictEqual(result.unbound, true);
  assert.ok(Date.now() - startedAt < 2000, 'bounded evaluation took too long');
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
