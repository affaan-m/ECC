'use strict';

/**
 * Server-side delivery of transform and group edits through the shared canvas
 * server: accepted batches keep every target for replay, and a record the
 * server could not replay exactly is refused before any export or queue write.
 *
 * Run with: node tests/scripts/ui-canvas-transform-replay.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createSessionStore } = require('../../scripts/lib/plan-canvas/sessions');
const { createPlanCanvasServer } = require('../../scripts/lib/plan-canvas/server');

let passed = 0;
let failed = 0;
async function test(name, run) {
  try { await run(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}: ${error.stack}`); }
}
const MATRIX = 'matrix(1, 0, 0, 1, 30, 25)';
const transform = (targets, extra = {}) => ({ id: 'e1', kind: 'transform', selector: '#a', action: 'move', targets, ...extra });
const moveBoth = () => transform([
  { selector: '#a', before: { transform: '' }, after: { transform: MATRIX, 'transform-origin': 'center center', display: '' } },
  { selector: '#b', before: { transform: '' }, after: { transform: MATRIX, 'transform-origin': 'center center', display: '' } }
]);
const groupBoth = () => ({ id: 'e2', kind: 'group', selector: '#a', action: 'group', targets: [{ selector: '#a', before: null, after: 'g-1' }, { selector: '#b', after: 'g-1' }] });

async function fixture(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-ui-transform-replay-'));
  const file = path.join(directory, 'card.html');
  fs.writeFileSync(file, '<html><body><div id="a">A</div><div id="b">B</div></body></html>');
  const store = createSessionStore({ stateDir: path.join(directory, 'state') });
  const { session } = store.open(file, { mode: 'ui' });
  const server = createPlanCanvasServer({ store });
  const { port } = await server.listen(0);
  function request(items) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST',
        path: `/api/session/${session.key}/feedback`, headers: { 'content-type': 'application/json' } }, response => {
        let text = ''; response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
      });
      req.on('error', reject); req.end(JSON.stringify({ items }));
    });
  }
  const item = edits => ({ kind: 'edits', html: '<html><body><div id="a" data-ecc-canvas-group="g-1">A</div></body></html>', edits });
  try { await run({ directory, getSession: () => store.get(session.key), request, item }); }
  finally { await server.close(); fs.rmSync(directory, { recursive: true, force: true }); }
}

async function main() {
  await test('transform and group batches keep every target for replay and export', () => fixture(async ({ getSession, request, item }) => {
    const response = await request([item([groupBoth(), moveBoth()])]);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const batch = getSession().uiBatches[0];
    assert.deepEqual(batch.edits.map(edit => edit.kind), ['group', 'transform']);
    assert.deepEqual(batch.edits[1].targets.map(target => target.selector), ['#a', '#b']);
    assert.equal(batch.edits[1].targets[1].after.transform, MATRIX);
    const queued = getSession().pendingFeedback[0];
    const log = JSON.parse(fs.readFileSync(queued.editsPath, 'utf8'));
    assert.deepEqual(log.edits[0].targets.map(target => target.after), ['g-1', 'g-1']);
    assert.match(getSession().chat.at(-1).text, /Applied 2 edits/);
  }));

  const lossy = [
    ['an unknown transform value', transform([{ selector: '#a', before: {}, after: { transform: 'translate(var(--x))' } }])],
    ['a missing target', transform([{ selector: '#a', after: { transform: MATRIX } }, { selector: '', after: { transform: MATRIX } }])],
    ['a clamped target selector', transform([{ selector: '#' + 'a'.repeat(500), after: { transform: MATRIX } }])],
    ['a clamped before value', transform([{ selector: '#a', before: { transform: 'x'.repeat(501) }, after: { transform: MATRIX } }])],
    ['an unusable group id', { ...groupBoth(), targets: [{ selector: '#a', after: 'g 1' }] }],
    ['an unknown action', { ...groupBoth(), action: 'merge' }]
  ];
  for (const [label, edit] of lossy) {
    await test(`refuses ${label} before exports or queue mutation`, () => fixture(async ({ directory, getSession, request, item }) => {
      const before = fs.readdirSync(directory).sort();
      const state = JSON.stringify(getSession());
      const response = await request([item([moveBoth(), edit])]);
      assert.equal(response.status, 422, JSON.stringify(response.body));
      assert.deepEqual(fs.readdirSync(directory).sort(), before);
      assert.equal(JSON.stringify(getSession()), state);
    }));
  }
  console.log(`Passed: ${passed}\nFailed: ${failed}`); process.exitCode = failed ? 1 : 0;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
