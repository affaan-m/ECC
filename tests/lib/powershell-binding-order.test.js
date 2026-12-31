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
  const before = run(1, 9);
  assertResult(before.timeline, [before.known], true);
  const after = run(9, 1);
  assertResult(after.timeline, [after.known], false);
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
