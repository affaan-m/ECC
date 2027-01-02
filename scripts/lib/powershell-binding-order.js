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
  timeline.invocations.push(Object.freeze({ name, site, position }));
}

// The variable a member or index reference belongs to.
function baseVariable(name) {
  const match = name.match(/^(?:\$\{[^}]+\}|\$(?:[a-z_][\w-]*:)?[a-z_][\w-]*)/i);
  return match ? match[0] : name;
}

// Its own events in source order, with the assignments to the variable that a
// member belongs to.
function eventsFor(work, name) {
  const cached = work.events.get(name);
  if (cached) return cached;
  const base = baseVariable(name);
  const { events: all } = work.timeline;
  const events = [
    ...(all.get(name) || []),
    ...(base === name ? [] : (all.get(base) || []).filter(event => !event.definition)),
  ].sort((left, right) => comparePositions(left.position, right.position));
  work.events.set(name, events);
  return events;
}

// The bindings visible from one place, built once for every call and invocation
// there: the last certain one up to each entry, the number of assigned values
// before each entry, and the next entry whose block is still to be collected.
function createView(events, site, isVisible) {
  const list = events.filter(isVisible);
  const certain = [];
  const values = [0];
  let last = -1;
  list.forEach((event, index) => {
    if (site.branch.startsWith(event.branch)) last = index;
    certain.push(last);
    values.push(values[index] + (event.definition ? 0 : 1));
  });
  return { list, certain, values, next: list.map((_, index) => index) };
}

function viewFor(work, name, site, part, isVisible) {
  const key = [name, site.scope, site.branch, site.owner?.scope ?? '', part].join('\n');
  let view = work.views.get(key);
  if (!view) {
    const events = eventsFor(work, name);
    work.steps += events.length + 1;
    if (work.steps > MAX_ORDER_STEPS) return createView([], site, isVisible);
    view = createView(events, site, isVisible);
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

function groupInvocations(invocations) {
  const byName = new Map();
  for (const invocation of invocations) {
    if (byName.has(invocation.name)) byName.get(invocation.name).push(invocation);
    else byName.set(invocation.name, [invocation]);
  }
  return byName;
}

// The bodies that invoke something, each of them once.
function callingBodies(invocations) {
  const byScope = new Map();
  for (const { site: { owner } } of invocations) if (owner) byScope.set(owner.scope, owner);
  return [...byScope.values()];
}

// What a place outside every body finds just before `position`.
function valueInScope(work, name, site, position) {
  const view = viewFor(work, name, site, 'all', event => site.scope.startsWith(event.scope));
  return valueBefore(work, view, position);
}

// What a place in a body finds among the bindings of that body.
function valueInBody(work, name, site, position) {
  const { owner, scope } = site;
  const view = viewFor(work, name, site, 'own',
    event => event.scope.startsWith(owner.scope) && scope.startsWith(event.scope));
  return valueBefore(work, view, position);
}

// A body that nothing invokes is read as if it ran after everything around it.
function valueAround(work, name, site) {
  const { owner, scope } = site;
  const view = viewFor(work, name, site, 'outer',
    event => !event.scope.startsWith(owner.scope) && scope.startsWith(event.scope));
  return valueBefore(work, view, END_POSITION);
}

// The scopes the variable is bound in.
function bindingScopes(work, name) {
  if (!work.scopes.has(name)) {
    work.scopes.set(name, [...new Set(eventsFor(work, name).map(event => event.scope))]);
  }
  return work.scopes.get(name);
}

// Whether a body or a scope inside it binds the variable at all. Most bodies on
// the way to a call do not, and need no view to say so.
const bindsIn = (work, name, owner) =>
  bindingScopes(work, name).some(scope => scope.startsWith(owner.scope));

const PASSED_ON = Object.freeze({ hasValue: false, isUnbound: false, isCertain: false });

// What one invocation of a body holds where it is made. Outside every body
// that settles it. In a body it does only if the body is certain to bind the
// variable; otherwise the question is passed on to the scopes that invoke it.
function valueAtInvocation(work, name, { site, position }) {
  if (!site.owner) return { ...valueInScope(work, name, site, position), isCertain: true };
  if (!bindsIn(work, name, site.owner)) return PASSED_ON;
  return { ...valueInBody(work, name, site, position), isUnbound: false };
}

// What is known of the scopes that invoke each body, for one variable. A body
// is keyed by its scope. The flags say that a scope holds a value, that one may
// hold nothing, and that the question was settled somewhere.
function invokersOf(work, name) {
  if (!work.invokers.has(name)) {
    work.invokers.set(name, { read: new Set(), askers: new Map(), flags: [new Set(), new Set(), new Set()] });
  }
  return work.invokers.get(name);
}

// Read the invocations of a body and of every body the question is passed on
// to, each of them once, and return the bodies it reached.
function readInvokers(work, name, site) {
  const { read, askers, flags: [holdsValue, mayBeUnbound, isSettled] } = invokersOf(work, name);
  const reached = [];
  const pending = [site];
  while (pending.length > 0 && work.steps <= MAX_ORDER_STEPS) {
    const { owner } = pending.pop();
    reached.push(owner.scope);
    if (read.has(owner.scope)) continue;
    read.add(owner.scope);
    const invocations = work.invocations.get(owner.name) || [];
    work.steps += invocations.length + 1;
    for (const invocation of invocations) {
      const value = valueAtInvocation(work, name, invocation);
      if (value.hasValue) holdsValue.add(owner.scope);
      if (value.isUnbound) mayBeUnbound.add(owner.scope);
      if (value.isCertain) isSettled.add(owner.scope);
      if (value.isCertain) continue;
      const caller = invocation.site.owner.scope;
      if (askers.has(caller)) askers.get(caller).push(owner.scope);
      else askers.set(caller, [owner.scope]);
      pending.push(invocation.site);
    }
  }
  return reached;
}

// Hand what each body found to the bodies that asked it, until nothing changes.
function spreadToAskers({ askers, flags }, changed) {
  while (changed.length > 0) {
    const body = changed.pop();
    for (const asker of askers.get(body) || []) {
      let gained = false;
      for (const flag of flags) {
        if (!flag.has(body) || flag.has(asker)) continue;
        flag.add(asker);
        gained = true;
      }
      if (gained) changed.push(asker);
    }
  }
}

// What the walk through the callers of a body found for one variable.
function valueThroughCallers(work, name, site) {
  const invokers = invokersOf(work, name);
  const { scope } = site.owner;
  if (!invokers.read.has(scope)) spreadToAskers(invokers, readInvokers(work, name, site));
  const [hasValue, isUnbound, isSettled] = invokers.flags.map(flag => flag.has(scope));
  return { hasValue, isUnbound, isSettled };
}

// Whether a body that invokes something binds the variable. When none does,
// every caller passes the question on and only the places outside count.
function isBoundByCallers(work, name) {
  if (!work.boundByCallers.has(name)) {
    const inBodies = bindingScopes(work, name).filter(scope => scope !== ROOT_SITE.scope);
    work.boundByCallers.set(name, inBodies.some(scope => work.callers.some(owner => scope.startsWith(owner.scope))));
  }
  return work.boundByCallers.get(name);
}

// The invocations outside every body that reach a body through any number of
// callers. They are the same for every variable that no caller binds.
function outsideInvocations(work, { owner }) {
  if (work.outside.has(owner.scope)) return work.outside.get(owner.scope);
  const outside = [];
  const seen = new Set([owner.scope]);
  const pending = [owner];
  while (pending.length > 0 && work.steps <= MAX_ORDER_STEPS) {
    const invocations = work.invocations.get(pending.pop().name) || [];
    work.steps += invocations.length + 1;
    for (const invocation of invocations) {
      const caller = invocation.site.owner;
      if (!caller) outside.push(invocation);
      else if (!seen.has(caller.scope)) {
        seen.add(caller.scope);
        pending.push(caller);
      }
    }
  }
  work.outside.set(owner.scope, outside);
  return outside;
}

// What the places outside every body hold when they reach the body.
function valueOutside(work, name, site) {
  const outside = outsideInvocations(work, site);
  work.steps += outside.length;
  const values = outside.map(invocation => valueInScope(work, name, invocation.site, invocation.position));
  return {
    hasValue: values.some(value => value.hasValue),
    isUnbound: values.some(value => value.isUnbound),
    isSettled: values.length > 0,
  };
}

// A body reads the scopes it is invoked from, through any number of callers,
// as each of them is when it invokes. This collects the blocks they hold, and
// says whether one of them holds a value or may hold nothing. A body that
// nothing invokes, or only bodies that nothing invokes, is read as if it ran
// after everything around it.
function invokerValue(work, name, site) {
  const key = `${name}\n${site.owner.scope}`;
  if (work.invokerValues.has(key)) return work.invokerValues.get(key);
  const found = isBoundByCallers(work, name)
    ? valueThroughCallers(work, name, site)
    : valueOutside(work, name, site);
  const around = found.isSettled ? PASSED_ON : valueAround(work, name, site);
  const value = { hasValue: found.hasValue || around.hasValue, isUnbound: found.isUnbound || around.isUnbound };
  work.invokerValues.set(key, value);
  return value;
}

// Every value the call can find. The bindings of its own body come before
// those of the scopes that invoke the body.
function valueAt(work, { name, site, position }) {
  if (!site.owner) return valueInScope(work, name, site, position);
  const own = valueInBody(work, name, site, position);
  if (own.isCertain) return own;
  const invoker = invokerValue(work, name, site);
  return {
    hasValue: own.hasValue || invoker.hasValue,
    isUnbound: own.isUnbound && invoker.isUnbound,
  };
}

/**
 * Return the blocks the calls may run, whether a call that was taken for a
 * known block may run something else, and whether the work ran out.
 */
function evaluateCalls(timeline) {
  const work = {
    timeline,
    steps: 0,
    events: new Map(),
    views: new Map(),
    scopes: new Map(),
    invokers: new Map(),
    invokerValues: new Map(),
    boundByCallers: new Map(),
    outside: new Map(),
    invocations: groupInvocations(timeline.invocations),
    callers: callingBodies(timeline.invocations),
    definitions: new Set(),
  };
  const { definitions } = work;
  let unbound = false;
  if (timeline.calls.length === 0) return { definitions, unbound, exceeded: false };

  for (const call of timeline.calls) {
    const value = valueAt(work, call);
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
