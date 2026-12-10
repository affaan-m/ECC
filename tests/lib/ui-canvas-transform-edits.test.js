/**
 * Tests for the transform and group edit kinds: the feedback schema
 * (scripts/lib/ui-canvas/feedback.js), the one-line summaries, and the
 * editor's atomic replay and transaction undo (scripts/lib/ui-canvas/editor*.js,
 * exercised by slicing the shipped browser source into a VM).
 *
 * Run with: node tests/lib/ui-canvas-transform-edits.test.js
 */

const assert = require('assert');
const vm = require('vm');

const feedback = require('../../scripts/lib/ui-canvas/feedback');
const { uiEditorJs } = require('../../scripts/lib/ui-canvas/editor');
const { uiClientJs } = require('../../scripts/lib/ui-canvas/ui');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}\n    ${error.stack || error.message}`);
  }
}

const MATRIX = 'matrix(1, 0, 0, 1, 30, 25)';
const transform = (extra = {}) => ({
  id: 'e3-x', kind: 'transform', selector: '#a', action: 'move', transaction: 't3-x',
  targets: [
    { selector: '#a', before: { transform: '', 'transform-origin': '', display: '' }, after: { transform: MATRIX, 'transform-origin': 'center center', display: '' } },
    { selector: '#b', before: { transform: 'rotate(5deg)' }, after: { transform: MATRIX, 'transform-origin': 'center center', display: 'inline-block' } }
  ],
  ...extra
});
const group = (extra = {}) => ({
  id: 'e4-x', kind: 'group', selector: '#a', action: 'group',
  targets: [{ selector: '#a', before: null, after: 'g-abc-4' }, { selector: '#b', before: null, after: 'g-abc-4' }],
  ...extra
});

console.log('ui-canvas transform and group edits');

test('transform and group are allow-listed kinds alongside the legacy ones', () => {
  for (const kind of ['text', 'resize', 'move', 'nudge', 'remove', 'style', 'transform', 'group']) assert.ok(feedback.EDIT_KINDS.has(kind), kind);
});

test('normalizeEdit keeps every target with its before and after values', () => {
  const edit = feedback.normalizeEdit(transform(), 0);
  assert.strictEqual(edit.kind, 'transform');
  assert.strictEqual(edit.action, 'move');
  assert.strictEqual(edit.transaction, 't3-x');
  assert.deepStrictEqual(edit.targets.map(target => target.selector), ['#a', '#b']);
  assert.deepStrictEqual(edit.targets[1].before, { transform: 'rotate(5deg)' }, 'before keeps the page value as it was');
  assert.deepStrictEqual(edit.targets[1].after, { transform: MATRIX, 'transform-origin': 'center center', display: 'inline-block' });
  const grouped = feedback.normalizeEdit(group(), 0);
  assert.deepStrictEqual(grouped.targets, [{ selector: '#a', before: null, after: 'g-abc-4' }, { selector: '#b', before: null, after: 'g-abc-4' }]);
  const ungrouped = feedback.normalizeEdit(group({ action: 'ungroup', targets: [{ selector: '#a', before: 'g-abc-4', after: null }] }), 0);
  assert.deepStrictEqual(ungrouped.targets, [{ selector: '#a', before: 'g-abc-4', after: null }]);
});

test('normalizeEdit rejects unusable transform and group records whole', () => {
  const bad = [
    transform({ action: 'skew' }),
    transform({ targets: [] }),
    transform({ targets: 'nope' }),
    transform({ targets: Array.from({ length: feedback.MAX_TARGETS + 1 }, (_, i) => ({ selector: '#t' + i, after: { transform: MATRIX } })) }),
    transform({ targets: [{ selector: '#a', after: { transform: 'url(javascript:alert(1))' } }] }),
    transform({ targets: [{ selector: '#a', after: { transform: MATRIX, display: 'block;color:red' } }] }),
    transform({ targets: [{ selector: '#a', after: { transform: 5 } }] }),
    transform({ targets: [{ selector: '', after: { transform: MATRIX } }] }),
    transform({ targets: [{ selector: '#a', after: { transform: MATRIX } }, { selector: '#b', after: null }] }),
    group({ action: 'merge' }),
    group({ targets: [{ selector: '#a', after: 'bad id with spaces' }] }),
    group({ targets: [{ selector: '#a', after: { id: 'g' } }] })
  ];
  for (const raw of bad) assert.strictEqual(feedback.normalizeEdit(raw, 0), null, JSON.stringify(raw).slice(0, 120));
  const loose = feedback.normalizeEdit(transform({ transaction: 'has spaces' }), 0);
  assert.ok(loose && !loose.transaction, 'a malformed transaction id is dropped, not trusted');
});

test('legacy resize, move and nudge records still normalize unchanged', () => {
  assert.deepStrictEqual(feedback.normalizeEdit({ id: 'e1', kind: 'nudge', selector: '#a', dx: 1.5, dy: -2, at: 'x' }, 0), { id: 'e1', kind: 'nudge', selector: '#a', tag: '', snippet: '', at: 'x', dx: 1.5, dy: -2 });
  assert.strictEqual(feedback.normalizeEdit({ kind: 'resize', selector: '#a', width: 10 }, 0).width, 10);
  assert.strictEqual(feedback.normalizeEdit({ kind: 'move', selector: '#a', from: { parent: 'body', index: 0 }, to: { parent: 'body', index: 1 } }, 0).to.index, 1);
});

test('summaries name the action and every target without markup', () => {
  assert.strictEqual(feedback.summarizeEdit(feedback.normalizeEdit(transform(), 0)), 'moved 2 components (#a, #b) in place (CSS transform)');
  assert.strictEqual(feedback.summarizeEdit(feedback.normalizeEdit(transform({ action: 'rotate', targets: [transform().targets[0]], tag: 'div' }), 0)), 'rotated #a <div> in place (CSS transform)');
  assert.strictEqual(feedback.summarizeEdit(feedback.normalizeEdit(group(), 0)), 'grouped 2 components (#a, #b) as g-abc-4');
  assert.strictEqual(feedback.summarizeEdit({ ...feedback.normalizeEdit(group({ action: 'ungroup', targets: group().targets.map(t => ({ ...t, before: 'g-abc-4', after: null })) }), 0), stale: true }),
    'ungrouped 2 components (#a, #b) (could not be re-applied after the last reload)');
  const many = feedback.normalizeEdit(transform({ action: 'scale', targets: Array.from({ length: 6 }, (_, i) => ({ selector: '#c' + i, after: { transform: MATRIX } })) }), 0);
  assert.strictEqual(feedback.summarizeEdit(many), 'scaled 6 components (#c0, #c1, #c2, #c3, …) in place (CSS transform)');
  const client = uiClientJs();
  assert.ok(client.includes("case 'transform':") && client.includes("case 'group':"), 'the shell edit log names both kinds');
});

test('an Apply item carries transform and group edits through the queue schema', () => {
  const item = feedback.normalizeUiFeedbackItem({ kind: 'edits', edits: [group(), transform(), { kind: 'transform', selector: '#a', action: 'move', targets: [] }] }, 7);
  assert.deepStrictEqual(item.edits.map(edit => edit.kind), ['group', 'transform']);
  assert.strictEqual(item.editCount, 2);
});

// ---- editor replay ------------------------------------------------------------------
function section(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, 'missing ' + start);
  return source.slice(from, source.indexOf(end, from));
}
function fakeNode(name) {
  const style = { transform: '', 'transform-origin': '', display: '' };
  const attrs = {};
  return {
    name, isConnected: true, attrs,
    style: { getPropertyValue: key => style[key] || '', setProperty: (key, value) => { style[key] = value; }, removeProperty: key => { style[key] = ''; }, raw: style },
    getAttribute: key => (key in attrs ? attrs[key] : null), setAttribute: (key, value) => { attrs[key] = value; }, removeAttribute: key => { delete attrs[key]; }
  };
}
function replayContext(nodes, revision = 'rev') {
  const source = uiEditorJs();
  const context = {
    sourceRevision: revision,
    GROUP_ATTR: 'data-ecc-canvas-group', TRANSFORM_PROPS: ['transform', 'transform-origin', 'display'],
    resolveForEdit: (selector, rev) => (rev === revision || /^#/.test(selector) ? nodes[selector] || null : null)
  };
  vm.createContext(context);
  vm.runInContext(section(source, '  function applyInline(', '  function contentBoxDelta(') + section(source, '  function connected(', '  // One inspector action'), context);
  return context;
}

test('editor replay applies every target or none, and revert restores the captured values', () => {
  const a = fakeNode('a'); const b = fakeNode('b');
  b.style.setProperty('transform', 'rotate(5deg)');
  const ctx = replayContext({ '#a': a, '#b': b });
  const missing = { ...transform(), targets: [...transform().targets, { selector: '#gone', before: {}, after: { transform: MATRIX } }] };
  assert.strictEqual(ctx.applyTargets(missing), false);
  assert.strictEqual(a.style.raw.transform, '', 'a missing target leaves earlier targets untouched');
  const edit = transform();
  assert.strictEqual(ctx.applyTargets(edit), true);
  assert.strictEqual(a.style.raw.transform, MATRIX);
  assert.strictEqual(b.style.raw.display, 'inline-block');
  assert.strictEqual(ctx.revertTargets(edit), true);
  assert.strictEqual(b.style.raw.transform, 'rotate(5deg)', 'revert uses the values live before replay');
  assert.strictEqual(a.style.raw['transform-origin'], '');
  const grouping = group();
  assert.strictEqual(ctx.applyTargets(grouping), true);
  assert.strictEqual(a.attrs['data-ecc-canvas-group'], 'g-abc-4');
  ctx.revertTargets(grouping);
  assert.ok(!('data-ecc-canvas-group' in b.attrs));
});

test('positional targets replay only on their original source revision', () => {
  const card = fakeNode('card');
  const ctx = replayContext({ 'main > div:nth-of-type(1)': card }, 'new');
  const edit = transform({ sourceRevision: 'old', targets: [{ selector: 'main > div:nth-of-type(1)', before: {}, after: { transform: MATRIX } }] });
  assert.strictEqual(ctx.applyTargets(edit), false, 'a shifted positional selector must not move a different element');
  assert.strictEqual(card.style.raw.transform, '');
});

test('edits sharing a transaction undo and redo as one action', () => {
  const source = uiEditorJs();
  const log = [];
  const context = {
    deliveryRequest: null, redoStack: [],
    edits: [{ id: 'e1' }, { id: 'e2', transaction: 't2' }, { id: 'e3', transaction: 't2' }],
    revertEdit: edit => log.push('revert ' + edit.id), applyEdit: edit => { log.push('apply ' + edit.id); return true; },
    select() {}, toast() {}, postEdits() {}, postSelection() {}, scheduleBoxes() {}
  };
  vm.createContext(context);
  vm.runInContext(section(source, '  function undo(', '  function resetAll('), context);
  context.undo();
  assert.deepStrictEqual(log, ['revert e3', 'revert e2']);
  assert.deepStrictEqual(context.edits.map(edit => edit.id), ['e1']);
  context.redo();
  assert.deepStrictEqual(log.slice(2), ['apply e2', 'apply e3']);
  assert.deepStrictEqual(context.edits.map(edit => edit.id), ['e1', 'e2', 'e3']);
  context.undo(); context.undo();
  assert.deepStrictEqual(context.edits.map(edit => edit.id), [], 'an edit without a transaction undoes alone');
});

test('shell and editor agree on the new commands and keep them out of a Finish freeze', () => {
  const editor = uiEditorJs();
  const client = uiClientJs();
  for (const name of ['uc:group', 'uc:ungroup', 'uc:transform', 'uc:set-view-navigation']) {
    assert.ok(editor.includes(`case '${name}':`), `editor handles ${name}`);
    assert.ok(client.includes(`type: '${name}'`), `shell sends ${name}`);
  }
  for (const name of ['uc:view-gesture', 'uc:view-pan']) assert.ok(client.includes(`case '${name}':`), `shell handles ${name}`);
  assert.ok(client.includes("['uc:style', 'uc:size', 'uc:transform', 'uc:group', 'uc:ungroup', 'uc:remove'"), 'Finish freezes the new commands');
  assert.ok(editor.includes("var GROUP_ATTR = 'data-ecc-canvas-group'"));
  assert.ok(!/kairos/i.test(editor + client), 'no foreign product identifiers ship');
});

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
