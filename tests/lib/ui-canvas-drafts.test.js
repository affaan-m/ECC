'use strict';

/**
 * Tests for UI Canvas drafts (scripts/lib/ui-canvas/drafts.js): the server
 * draft store and the shell's autosave/restore logic, run in a VM with a
 * fake DOM, fetch, and timers.
 *
 * Run with: node tests/lib/ui-canvas-drafts.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createDraftStore, nextDraftRevision, normalizeDraft, MAX_DRAFT_EDITS } = require('../../scripts/lib/ui-canvas/drafts');
const { uiClientJs } = require('../../scripts/lib/ui-canvas/ui');

let passed = 0;
let failed = 0;
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
async function test(name, run) {
  try { await run(); passed++; console.log(`  PASS ${name}`); }
  catch (error) { failed++; console.log(`  FAIL ${name}\n    ${error.stack}`); }
}

const KEY = 'abcdefabcdef';
const edit = (id, extra = {}) => ({ id, kind: 'nudge', selector: '#a', dx: 1, dy: 0, ...extra });

// --- shell harness ------------------------------------------------------------
function element() {
  const handlers = {};
  return {
    handlers, value: '', textContent: '', innerHTML: '', style: {}, disabled: false,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, run) { handlers[type] = run; },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return '/artifact/test/'; },
    append() {}, appendChild() {}, querySelector: () => element(),
    getBoundingClientRect: () => ({ width: 1200, height: 900 })
  };
}

function shell({ boot = {}, stored = {} } = {}) {
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); };
  node('uc-session').textContent = JSON.stringify({ key: KEY, status: 'open', chat: [], presets: { desktop: { width: 1200, height: 900 }, mobile: { width: 390, height: 844 }, custom: { width: 800, height: 600 } }, ...boot });
  const packets = [];
  const frame = { postMessage: packet => packets.push(packet) };
  node('artifact').contentWindow = frame;
  let saved = stored;
  let message;
  let events = {};
  const windowHandlers = {};
  const timers = [];
  const calls = []; // { url, options, resolve, reject }
  const context = {
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001', subtle: { digest: async () => new ArrayBuffer(32) } },
    TextEncoder,
    document: { addEventListener() {}, getElementById: node, querySelectorAll: () => [], createElement: element, documentElement: element(), activeElement: null, visibilityState: 'visible' },
    window: { addEventListener(type, run) { if (type === 'message') message = run; windowHandlers[type] = run; } },
    sessionStorage: { getItem: () => JSON.stringify(saved), setItem: (_key, value) => { saved = JSON.parse(value); } },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (run, ms) => { timers.push({ run, ms }); return timers.length; },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].run = null; },
    EventSource: class { constructor() { events = {}; } addEventListener(type, run) { events[type] = run; } close() {} },
    fetch: (url, options) => new Promise((resolve, reject) => calls.push({ url, options, resolve, reject }))
  };
  vm.runInNewContext(uiClientJs(), context);
  message({ source: frame, data: { type: 'uc:ready' } });
  const ok = body => ({ ok: true, status: 200, json: async () => body });
  return {
    node, packets, calls, timers, windowHandlers,
    saved: () => saved,
    message: data => message({ source: frame, data }),
    event: (name, data = {}) => events[name]({ data: JSON.stringify(data) }),
    draftCalls: method => calls.filter(call => call.url === `/api/session/${KEY}/draft` && ((call.options && call.options.method) || 'GET') === method),
    answer: (call, body) => call.resolve(ok(body)),
    fail: call => call.resolve({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }),
    runTimers: () => { const pending = timers.filter(timer => timer.run); pending.forEach(timer => { const run = timer.run; timer.run = null; run(); }); }
  };
}

async function main() {
  console.log('ui-canvas drafts');

  // --- store -------------------------------------------------------------------
  await test('put/get round-trips a normalized draft into an owner-only file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-drafts-'));
    try {
      const drafts = createDraftStore({ stateDir: dir });
      assert.equal(drafts.get(KEY), null);
      assert.equal(drafts.revision(KEY), 0);
      const draft = drafts.put(KEY, { edits: [edit('e1'), { kind: 'nonsense', selector: 'x' }], viewport: { preset: 'mobile', width: 390, height: 844 }, note: 'hello' });
      assert.deepEqual(draft.edits.map(e => e.id), ['e1']);
      assert.deepEqual(draft.viewport, { preset: 'mobile', width: 390, height: 844, rotated: false });
      assert.equal(draft.note, 'hello');
      assert.equal(draft.surface, 'browser');
      assert.equal(drafts.revision(KEY), draft.revision);
      const file = path.join(dir, 'drafts', `${KEY}.json`);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      // A second store (a server restart) reads the same draft back.
      assert.equal(createDraftStore({ stateDir: dir }).get(KEY).note, 'hello');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('revision never decreases, even across a clear, a restart, and a clock going back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-drafts-'));
    try {
      let clock = 5000;
      const drafts = createDraftStore({ stateDir: dir, now: () => clock });
      const first = drafts.put(KEY, {}).revision;
      assert.equal(first, 5000);
      clock = 10; // the wall clock jumped back
      const second = drafts.put(KEY, {}).revision;
      assert.equal(second, 5001);
      assert.equal(drafts.clear(KEY), true);
      assert.equal(drafts.get(KEY), null);
      assert.equal(drafts.revision(KEY), 0, 'summaries report 0 for no draft');
      assert.equal(drafts.clear(KEY), false, 'clearing nothing is a no-op');
      const restarted = createDraftStore({ stateDir: dir, now: () => clock });
      assert.equal(restarted.put(KEY, {}).revision, 5002, 'the tombstone keeps the floor across a restart');
      assert.equal(nextDraftRevision(7, 3), 8);
      assert.equal(nextDraftRevision(7, 90), 90);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('normalizeDraft refuses malformed or oversized input', () => {
    assert.throws(() => normalizeDraft(null), /JSON object/);
    assert.throws(() => normalizeDraft({ edits: 'x' }), /array/);
    assert.throws(() => normalizeDraft({ viewport: { preset: 'tv', width: 1, height: 1 } }), /viewport/);
    assert.throws(() => normalizeDraft({ sourceRevision: 'abc' }), /sourceRevision/);
    assert.throws(() => normalizeDraft({ surface: 'fridge' }), /surface/);
    assert.throws(() => normalizeDraft({ note: 5 }), /note/);
    const tooMany = Array.from({ length: MAX_DRAFT_EDITS + 1 }, (_, i) => edit(`e${i}`));
    assert.throws(() => normalizeDraft({ edits: tooMany }), error => error.status === 413);
    assert.equal(normalizeDraft({ note: 'x'.repeat(5000) }).note.length, 4000);
  });

  await test('the store refuses keys that are not session keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-drafts-'));
    try {
      assert.throws(() => createDraftStore({ stateDir: dir }).put('../../etc', {}), /invalid session key/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // --- shell -------------------------------------------------------------------
  await test('nothing is saved before the draft is read, and a failed read disables autosave', async () => {
    const h = shell();
    h.message({ type: 'uc:edits', edits: [edit('e1')] });
    h.runTimers();
    assert.equal(h.draftCalls('PUT').length, 0, 'no PUT before the read settles');
    h.fail(h.draftCalls('GET')[0]);
    await tick();
    h.message({ type: 'uc:edits', edits: [edit('e1'), edit('e2')] });
    h.runTimers();
    await tick();
    assert.equal(h.draftCalls('PUT').length, 0, 'a failed read turns autosave off');
  });

  await test('autosave is debounced and sends unsent edits, viewport and message', async () => {
    const h = shell();
    h.answer(h.draftCalls('GET')[0], { draft: null, draftRevision: 0 });
    await tick();
    h.message({ type: 'uc:edits', edits: [edit('e1'), edit('e0', { submitted: true })] });
    h.node('chatInput').value = 'note';
    h.node('chatInput').handlers.input();
    assert.ok(h.timers.some(timer => timer.run && timer.ms === 400), 'save scheduled about 400 ms out');
    h.runTimers();
    const puts = h.draftCalls('PUT');
    assert.equal(puts.length, 1, 'several changes coalesce into one save');
    const body = JSON.parse(puts[0].options.body);
    assert.deepEqual(body.edits.map(e => e.id), ['e1'], 'only unsent edits are saved');
    assert.equal(body.note, 'note');
    assert.equal(body.viewport.preset, 'desktop');
    assert.equal(puts[0].options.headers['content-type'], 'application/json');
    h.answer(puts[0], { draft: { revision: 42 } });
    await tick();
    assert.equal(h.saved().draftSeen, 42);
    // An identical state is not saved again.
    h.message({ type: 'uc:edits', edits: [edit('e1'), edit('e0', { submitted: true })] });
    h.runTimers();
    await tick();
    assert.equal(h.draftCalls('PUT').length, 1);
  });

  await test('a pending save is flushed when the page hides', async () => {
    const h = shell();
    h.answer(h.draftCalls('GET')[0], { draft: null, draftRevision: 0 });
    await tick();
    h.message({ type: 'uc:edits', edits: [edit('e1')] });
    h.windowHandlers.pagehide();
    const puts = h.draftCalls('PUT');
    assert.equal(puts.length, 1);
    assert.equal(puts[0].options.keepalive, true);
  });

  await test('a fresh tab restores the draft: edits replay via uc:restore, viewport and message come back', async () => {
    const h = shell();
    h.answer(h.draftCalls('GET')[0], { draft: { revision: 7, edits: [edit('d1'), edit('gone')], viewport: { preset: 'mobile', width: 390, height: 844 }, note: 'half typed' } });
    await tick();
    assert.equal(h.node('chatInput').value, 'half typed');
    assert.equal(h.saved().viewport.preset, 'mobile');
    assert.deepEqual(h.saved().edits.map(e => e.id), ['d1', 'gone']);
    assert.ok(h.node('artifact').src.includes('?t='), 'the ready editor reloads to replay the adopted edits');
    h.message({ type: 'uc:ready' });
    const restore = h.packets.filter(packet => packet.type === 'uc:restore').at(-1);
    assert.deepEqual(Array.from(restore.edits, e => e.id), ['d1', 'gone']);
    // The editor flags what no longer applies; that comes back as stale, the
    // existing machinery, and is saved once.
    h.message({ type: 'uc:edits', edits: [edit('d1'), edit('gone', { stale: true })] });
    h.runTimers();
    assert.equal(JSON.parse(h.draftCalls('PUT')[0].options.body).edits[1].stale, true);
  });

  await test('restore skips edits the server already holds in submitted or acknowledged batches', async () => {
    const h = shell({ boot: { uiBatches: [{ id: 'fb-1', edits: [edit('sent')] }], uiAcknowledged: [{ id: 'fb-0', editIds: ['done'] }] } });
    h.answer(h.draftCalls('GET')[0], { draft: { revision: 3, edits: [edit('sent'), edit('done'), edit('new')], viewport: null, note: '' } });
    await tick();
    assert.deepEqual(h.saved().edits.map(e => e.id), ['new']);
  });

  await test('the same tab keeps its own state when the draft revision is the one it last saw', async () => {
    const h = shell({ stored: { edits: [edit('local')], draftSeen: 9 } });
    h.answer(h.draftCalls('GET')[0], { draft: { revision: 9, edits: [edit('other')], viewport: null, note: 'x' } });
    await tick();
    assert.deepEqual(h.saved().edits.map(e => e.id), ['local']);
  });

  await test('a tab with unsaved changes keeps them over a newer draft and saves', async () => {
    const h = shell({ stored: { edits: [edit('mine')], draftSeen: 1, draftDirty: true } });
    h.answer(h.draftCalls('GET')[0], { draft: { revision: 5, edits: [edit('theirs')], viewport: null, note: '' } });
    await tick();
    assert.deepEqual(h.saved().edits.map(e => e.id), ['mine']);
    h.runTimers();
    assert.deepEqual(JSON.parse(h.draftCalls('PUT')[0].options.body).edits.map(e => e.id), ['mine']);
  });

  await test('a newer draft from another tab is adopted through the draft event', async () => {
    const h = shell();
    h.answer(h.draftCalls('GET')[0], { draft: null, draftRevision: 0 });
    await tick();
    h.event('draft', { draftRevision: 11 });
    const get = h.draftCalls('GET')[1];
    assert.ok(get, 'the shell reads the newer draft');
    h.answer(get, { draft: { revision: 11, edits: [edit('t2')], viewport: null, note: 'from tab 2' } });
    await tick();
    assert.deepEqual(h.saved().edits.map(e => e.id), ['t2']);
    assert.equal(h.node('chatInput').value, 'from tab 2');
    // Its own save echoing back is not re-read.
    h.event('draft', { draftRevision: 11 });
    assert.equal(h.draftCalls('GET').length, 2);
  });

  await test('another tab\'s delivery drops those edits here and tracks the batch exactly once', async () => {
    const h = shell();
    h.answer(h.draftCalls('GET')[0], { draft: { revision: 2, edits: [edit('a'), edit('b')], viewport: null, note: '' } });
    await tick();
    const payload = { draftRevision: 0, delivered: true, deliveryId: 'f'.repeat(32), acceptedEditIds: ['a'], batches: [{ id: 'fb-3', edits: [edit('a')] }] };
    h.event('draft', payload);
    h.event('draft', payload);
    assert.deepEqual(h.saved().edits.map(e => e.id), ['b']);
    assert.deepEqual(h.saved().submittedBatches.map(batch => batch.id), ['fb-3']);
    assert.equal(h.saved().draftSeen, 0);
  });

  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
