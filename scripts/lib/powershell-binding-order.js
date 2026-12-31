'use strict';

/**
 * Source order and scope of PowerShell variable bindings and calls.
 *
 * A call runs what its variable holds when the call happens, so a block that is
 * assigned later, or only in a child scope, says nothing about it. The
 * classifier records each binding and call with the place it runs at, and
 * `evaluateCalls` answers which blocks the calls may run and whether one of
 * them may run something else.
 *
 * A position is an array of UTF-16 offsets. The first is an offset in the
 * scanned source; text that is parsed again (`iex`, an alias, `-Command`) adds
 * one for each level, so it stays where its caller is.
 */

// Events one evaluation may read. Past it the calls are reported as unknown.
const MAX_ORDER_STEPS = 5000000;

/**
 * Where a level of text runs: the positions of its callers (`pins`), the offset
 * of the text in the text it was cut from (`base`), the child scopes and the
 * branches around it, and the function or stored block it is the body of.
 */
const ROOT_SITE = Object.freeze({ pins: Object.freeze([]), base: 0, scope: '', branch: '', owner: null });
const END_POSITION = Object.freeze([Number.POSITIVE_INFINITY]);

function positionAt(site, offset) {
  return [...site.pins, site.base + offset];
}

function comparePositions(left, right) {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return left.length - right.length;
}

// The number of leading entries of a sorted list for which `isBefore` holds.
function countBefore(sorted, isBefore) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isBefore(sorted[middle])) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The site of text cut out of this level at `offset`. A `child` scope keeps its
 * assignments to itself. A `branch` may run or not. Anything else is `same`.
 */
function nestedSite(site, offset, kind) {
  const id = `${positionAt(site, offset).join('.')}/`;
  return Object.freeze({
    ...site,
    base: site.base + offset,
    scope: kind === 'child' ? `${site.scope}${id}` : site.scope,
    branch: kind === 'branch' ? `${site.branch}${id}` : site.branch,
  });
}

// The site of text that is not cut from the source. It runs where its caller is.
function payloadSite(site, position) {
  return Object.freeze({ ...site, pins: position, base: 0 });
}

// The site of a command handed to another process.
function processSite(site, position) {
  return Object.freeze({ ...site, scope: `${site.scope}p${position.join('.')}/` });
}

// The site of a function or stored block defined at `offset`, when it runs.
function bodySite(site, offset, name) {
  const body = nestedSite(site, offset + 1, 'child');
  return Object.freeze({ ...body, owner: Object.freeze({ name, scope: body.scope }) });
}

// The scope an assignment to `name` reaches. A `script:` or `global:` name is
// shared by the child scopes of its process.
function bindingScope(site, name) {
  if (!/^\$(?:global|script):/i.test(name)) return site.scope;
  return site.scope.match(/^(?:.*p[\d.]+\/)?/)[0];
}

function createBindingTimeline() {
  return { events: new Map(), calls: [], invocations: [] };
}

function addEvent(timeline, name, event) {
  const events = timeline.events.get(name);
  if (events) events.push(event);
  else timeline.events.set(name, [event]);
}

function addBlockBinding(timeline, definition) {
  const { position, scope, branch, functionName } = definition;
  addEvent(timeline, functionName, Object.freeze({ position, scope, branch, definition }));
}

function addValueBinding(timeline, name, site, position) {
  const scope = bindingScope(site, name);
  addEvent(timeline, name, Object.freeze({ position, scope, branch: site.branch, definition: null }));
}

// `trusted` says that the scan took the name for a known script block.
function addCall(timeline, name, site, position, trusted) {
  timeline.calls.push(Object.freeze({ name, site, position, trusted }));
  addInvocation(timeline, name, site, position);
}

function addInvocation(timeline, name, site, position) {
  timeline.invocations.push(Object.freeze({ name, site, owner: site.owner?.name ?? null, position }));
}

// Give each name the position of the first seed that reaches it.
function spreadPositions(seeds, callees) {
  const reached = new Map();
  for (const { name, position } of seeds) {
    const pending = [name];
    while (pending.length > 0) {
      const current = pending.pop();
      if (reached.has(current)) continue;
      reached.set(current, position);
      for (const callee of callees.get(current) || []) pending.push(callee);
    }
  }
  return reached;
}

// The first and last position each name can be invoked at. A call inside a
// body happens when that body is invoked.
function invocationRanges(invocations) {
  const callees = new Map();
  for (const { name, owner } of invocations) {
    if (owner === null) continue;
    if (callees.has(owner)) callees.get(owner).add(name);
    else callees.set(owner, new Set([name]));
  }
  const seeds = invocations.filter(invocation => invocation.owner === null)
    .sort((left, right) => comparePositions(left.position, right.position));
  const first = spreadPositions(seeds, callees);
  const last = spreadPositions([...seeds].reverse(), callees);
  return new Map([...first].map(([name, min]) => [name, { min, max: last.get(name) }]));
}

// The variable a member or index reference belongs to.
function baseVariable(name) {
  const match = name.match(/^(?:\$\{[^}]+\}|\$(?:[a-z_][\w-]*:)?[a-z_][\w-]*)/i);
  return match ? match[0] : name;
}

// Its own events in source order, with the assignments to the variable that a
// member belongs to.
function eventsFor(timeline, name, cache) {
  const cached = cache.get(name);
  if (cached) return cached;
  const base = baseVariable(name);
  const events = [
    ...(timeline.events.get(name) || []),
    ...(base === name ? [] : (timeline.events.get(base) || []).filter(event => !event.definition)),
  ].sort((left, right) => comparePositions(left.position, right.position));
  cache.set(name, events);
  return events;
}

// The bindings one kind of call can see, built once for all calls of that kind:
// the last certain one up to each entry, the number of assigned values before
// each entry, and the next entry whose block is still to be collected.
function createView(events, call, isVisible) {
  const list = events.filter(isVisible);
  const certain = [];
  const values = [0];
  let last = -1;
  list.forEach((event, index) => {
    if (call.site.branch.startsWith(event.branch)) last = index;
    certain.push(last);
    values.push(values[index] + (event.definition ? 0 : 1));
  });
  return { list, certain, values, next: list.map((_, index) => index) };
}

function viewFor(work, events, call, part, isVisible) {
  const key = JSON.stringify([call.name, call.site.scope, call.site.branch, call.site.owner?.scope ?? null, part]);
  let view = work.views.get(key);
  if (!view) {
    work.steps += events.length + 1;
    if (work.steps > MAX_ORDER_STEPS) return createView([], call, isVisible);
    view = createView(events, call, isVisible);
    work.views.set(key, view);
  }
  return view;
}

function uncollected(next, index) {
  let current = index;
  while (current < next.length && next[current] !== current) {
    next[current] = next[next[current]] ?? next.length;
    current = next[current];
  }
  return current;
}

// Collect the blocks bound in `[from, to)` of a view, each of them once, and
// say whether a value was assigned there.
function collect(work, view, from, to) {
  const { list, next, values } = view;
  for (let index = uncollected(next, from); index < to; index = uncollected(next, index + 1)) {
    if (list[index].definition) work.definitions.add(list[index].definition);
    next[index] = index + 1;
  }
  return to > from && values[to] > values[from];
}

const countEarlier = (view, position) =>
  countBefore(view.list, event => comparePositions(event.position, position) < 0);

// What a call finds just before `position`: the last certain binding and those
// after it that may have happened.
function valueBefore(work, view, position) {
  const count = countEarlier(view, position);
  const last = count === 0 ? -1 : view.certain[count - 1];
  const hasValue = collect(work, view, Math.max(last, 0), count);
  return { hasValue, isUnbound: count === 0, isCertain: last !== -1 };
}

// A call in a body finds what the variable holds at any time from the first to
// the last invocation of that body.
function valueWhileInvoked(work, view, range) {
  const atFirst = valueBefore(work, view, range.min);
  const meanwhile = collect(work, view, countEarlier(view, range.min), countEarlier(view, range.max));
  return { hasValue: atFirst.hasValue || meanwhile, isUnbound: atFirst.isUnbound };
}

function groupInvocations(invocations) {
  const byName = new Map();
  for (const invocation of invocations) {
    if (byName.has(invocation.name)) byName.get(invocation.name).push(invocation);
    else byName.set(invocation.name, [invocation]);
  }
  return byName;
}

// A body also reads the scopes it is invoked from, through any number of
// callers. Those around its definition are left to `valueWhileInvoked`. This
// collects the blocks bound there before each invocation, and says whether a
// value was assigned or any caller may leave the variable unbound.
function callersAssignValue(work, call, events) {
  const candidates = events.filter(event => !call.site.scope.startsWith(event.scope));
  work.steps += events.length + 1;
  if (candidates.length === 0) return { hasValue: false, isUnbound: true };

  let hasValue = false;
  const visit = ({ site, position, owner: caller }, seen) => {
    work.steps += candidates.length;
    if (work.steps > MAX_ORDER_STEPS) return true;
    const invocationCall = { ...call, site };
    const view = viewFor(work, candidates, invocationCall, `caller:${position.join('.')}`,
      event => site.scope.startsWith(event.scope));
    const value = valueBefore(work, view, position);
    if (value.hasValue) hasValue = true;
    if (value.isCertain) return false;
    if (caller === null || seen.has(caller)) return true;
    const parents = work.invocations.get(caller) || [];
    if (parents.length === 0) return true;
    const nextSeen = new Set(seen).add(caller);
    return parents.some(parent => visit(parent, nextSeen));
  };

  const { name: owner } = call.site.owner;
  const isUnbound = (work.invocations.get(owner) || [])
    .some(invocation => visit(invocation, new Set([owner])));
  return { hasValue, isUnbound };
}

// The same answer for every call to a variable at one place in a body.
function callerValue(work, call, events) {
  const key = JSON.stringify([call.name, call.site.scope, call.site.owner.name]);
  if (!work.callers.has(key)) work.callers.set(key, callersAssignValue(work, call, events));
  return work.callers.get(key);
}

// Every value the call can find. The body's own bindings come before those of
// the scopes around it.
function valueAt(work, call, events, ranges) {
  const { owner, scope } = call.site;
  const isVisible = event => scope.startsWith(event.scope);
  if (!owner) return valueBefore(work, viewFor(work, events, call, 'all', isVisible), call.position);

  const inBody = event => event.scope.startsWith(owner.scope);
  const own = valueBefore(work, viewFor(work, events, call, 'own',
    event => inBody(event) && isVisible(event)), call.position);
  if (own.isCertain) return own;
  const range = ranges.get(owner.name) ?? { min: END_POSITION, max: END_POSITION };
  const outer = valueWhileInvoked(work, viewFor(work, events, call, 'outer',
    event => !inBody(event) && isVisible(event)), range);
  const caller = callerValue(work, call, events);
  return {
    hasValue: outer.hasValue || own.hasValue || caller.hasValue,
    isUnbound: own.isUnbound && outer.isUnbound && caller.isUnbound,
  };
}

/**
 * Return the blocks the calls may run, whether a call that was taken for a
 * known block may run something else, and whether the work ran out.
 */
function evaluateCalls(timeline) {
  const work = {
    steps: 0,
    views: new Map(),
    callers: new Map(),
    invocations: groupInvocations(timeline.invocations),
    definitions: new Set(),
  };
  const { definitions } = work;
  let unbound = false;
  if (timeline.calls.length === 0) return { definitions, unbound, exceeded: false };

  const ranges = invocationRanges(timeline.invocations);
  const cache = new Map();
  for (const call of timeline.calls) {
    const value = valueAt(work, call, eventsFor(timeline, call.name, cache), ranges);
    if (work.steps > MAX_ORDER_STEPS) return { definitions, unbound: true, exceeded: true };
    if (call.trusted && (value.hasValue || value.isUnbound)) unbound = true;
  }
  return { definitions, unbound, exceeded: false };
}

module.exports = {
  ROOT_SITE,
  addBlockBinding,
  addCall,
  addInvocation,
  addValueBinding,
  bindingScope,
  bodySite,
  comparePositions,
  countBefore,
  createBindingTimeline,
  evaluateCalls,
  nestedSite,
  payloadSite,
  positionAt,
  processSite,
};
