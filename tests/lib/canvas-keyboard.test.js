'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const { test, summary } = require('./helpers/mini-test-runner');
const { artifactSdkJs } = require('../../scripts/lib/plan-canvas/sdk');
const { canvasClientJs } = require('../../scripts/lib/plan-canvas/ui');
const { uiEditorJs } = require('../../scripts/lib/ui-canvas/editor');
const { uiClientJs } = require('../../scripts/lib/ui-canvas/ui');

// Run the generated listener with just the actions it can trigger.
function keydown(source, target, actions) {
  const start = source.indexOf(target + ".addEventListener('keydown',");
  assert.notEqual(start, -1);
  const end = source.indexOf('\n  }', start);
  assert.notEqual(end, -1);
  let handler;
  vm.runInNewContext(source.slice(start, source.indexOf(';', end) + 1), {
    ...actions,
    [target]: { addEventListener: (_, listener) => { handler = listener; } }
  });
  return (key, options = {}) => handler({ key, preventDefault() {}, ...options });
}

const composing = [{ isComposing: true }, { isComposing: false, keyCode: 229 }];

let passed = 0;
let failed = 0;

for (const [name, source] of [['Plan Canvas', canvasClientJs()], ['UI Canvas', uiClientJs()]]) {
  if (test(name + ' leaves IME confirmation to the chat input', () => {
    let sent = 0;
    const send = () => sent++;
    const press = keydown(source, 'input', { send, sendChat: send });
    for (const ime of composing) press('Enter', { ...ime, preventDefault: assert.fail });
    press('Enter', { shiftKey: true });
    assert.equal(sent, 0);
    press('Enter');
    assert.equal(sent, 1);
  })) passed++; else failed++;

  if (test(name + ' leaves Ctrl+I to the IME during composition', () => {
    let toggles = 0;
    const toggle = () => toggles++;
    const press = keydown(source, 'document', {
      setAnnotate: toggle, annotate: false, setMode: toggle, mode: 'edit'
    });
    for (const ime of composing) press('i', { ...ime, ctrlKey: true, preventDefault: assert.fail });
    assert.equal(toggles, 0);
    press('i', { ctrlKey: true });
    assert.equal(toggles, 1);
  })) passed++; else failed++;
}

if (test('confirming or cancelling an IME candidate keeps the annotation open', () => {
  const actions = [];
  const closeCard = () => actions.push('close');
  const card = keydown(artifactSdkJs(), 'cardText', { closeCard, queueCard: send => actions.push(send) });
  const capture = keydown(artifactSdkJs(), 'document', { card: {}, closeCard });
  for (const ime of composing) {
    card('Enter', ime);
    card('Enter', { ...ime, ctrlKey: true });
    capture('Escape', ime);
    card('Escape', ime);
  }
  assert.deepEqual(actions, []);
  card('Enter');
  card('Enter', { metaKey: true });
  capture('Escape');
  assert.deepEqual(actions, [false, true, 'close']);
})) passed++; else failed++;

if (test('UI Canvas does not commit or cancel an inline edit during composition', () => {
  const actions = [];
  const press = keydown(uiEditorJs(), 'document', {
    editing: {}, commitTextEdit: () => actions.push('commit'), finishTextEdit: () => actions.push('cancel')
  });
  for (const ime of composing) {
    press('Enter', ime);
    press('Escape', ime);
  }
  assert.deepEqual(actions, []);
  press('Enter');
  press('Escape');
  assert.deepEqual(actions, ['commit', 'cancel']);
})) passed++; else failed++;

summary(passed, failed);
