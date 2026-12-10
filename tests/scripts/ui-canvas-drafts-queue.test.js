'use strict';

/**
 * Integration tests for UI Canvas drafts and the prototype queue on the
 * shared canvas server, plus the `ecc-ui-canvas list` and `browser` CLI
 * commands.
 *
 * Run with: node tests/scripts/ui-canvas-drafts-queue.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { createSessionStore } = require('../../scripts/lib/plan-canvas/sessions');
const { createPlanCanvasServer } = require('../../scripts/lib/plan-canvas/server');

const ROOT = path.join(__dirname, '..', '..');
const results = [];
async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS ${name}`);
    results.push(true);
  } catch (error) {
    console.log(`  FAIL ${name}\n    ${error.stack || error.message}`);
    results.push(false);
  }
}

function request(port, method, requestPath, body = null, { headers = {}, raw = false, rawBody = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = rawBody !== null ? rawBody : body === null ? null : JSON.stringify(body);
    const baseHeaders = payload !== null && rawBody === null ? { 'content-type': 'application/json' } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: requestPath,
      headers: { ...baseHeaders, ...(payload !== null ? { 'content-length': Buffer.byteLength(payload) } : {}), ...headers } }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed = data;
        if (!raw) { try { parsed = JSON.parse(data.trim() || '{}'); } catch { parsed = data; } }
        resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// Collect SSE frames of one event type until `count` arrive.
function sseFrames(port, key, event, count) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/events/${key}` }, res => {
      let buffer = '';
      res.on('data', chunk => {
        buffer += chunk;
        const pattern = new RegExp(`event: ${event}\\ndata: (.*)\\n\\n`, 'g');
        const found = [...buffer.matchAll(pattern)].map(match => JSON.parse(match[1]));
        if (found.length >= count) { req.destroy(); resolve(found); }
      });
    });
    req.on('error', error => (error.code === 'ECONNRESET' ? null : reject(error)));
    setTimeout(() => { req.destroy(); reject(new Error(`no ${count} ${event} frames`)); }, 3000).unref();
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const edit = (id, extra = {}) => ({ id, kind: 'nudge', selector: '#card', dx: 2, dy: 0, ...extra });

async function main() {
  console.log('ui-canvas drafts + queue');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-canvas-dq-'));
  const stateDir = path.join(tmp, 'state');
  const files = ['a.html', 'b.html', 'c.html'].map(name => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, `<!DOCTYPE html><html><body><article id="card">${name}</article></body></html>`);
    return file;
  });
  const plan = path.join(tmp, 'plan.md');
  fs.writeFileSync(plan, '# plan');
  const store = createSessionStore({ stateDir });
  const canvas = createPlanCanvasServer({ store, version: '9.9.9-test' });
  const { port } = await canvas.listen(0);
  const keys = [];
  let planKey = null;

  try {
    for (const [index, file] of files.entries()) {
      const res = await request(port, 'POST', '/api/sessions', { file, mode: 'ui', ui: { title: `Mock ${index}` } });
      keys.push(res.body.key);
    }
    planKey = (await request(port, 'POST', '/api/sessions', { file: plan })).body.key;
    const [a, b, c] = keys;

    await test('draft GET starts empty; PUT stores it; GET returns it', async () => {
      const empty = await request(port, 'GET', `/api/session/${a}/draft`);
      assert.strictEqual(empty.statusCode, 200);
      assert.deepStrictEqual(empty.body, { draft: null, draftRevision: 0 });
      const put = await request(port, 'PUT', `/api/session/${a}/draft`, { edits: [edit('e1')], viewport: { preset: 'mobile', width: 390, height: 844 }, note: 'wip' });
      assert.strictEqual(put.statusCode, 200);
      assert.ok(put.body.draft.revision > 0);
      const got = await request(port, 'GET', `/api/session/${a}/draft`);
      assert.strictEqual(got.body.draft.note, 'wip');
      assert.strictEqual(got.body.draftRevision, put.body.draft.revision);
      assert.ok(fs.existsSync(path.join(stateDir, 'drafts', `${a}.json`)), 'stored next to the session state');
    });

    await test('drafts keep transform and group edits', async () => {
      const matrix = 'matrix(1, 0, 0, 1, 30, 25)';
      const transformEdit = {
        id: 'e7-t', kind: 'transform', selector: '#card', action: 'move', transaction: 't7',
        targets: [{ selector: '#card', before: { transform: '', 'transform-origin': '', display: '' }, after: { transform: matrix, 'transform-origin': 'center center', display: '' } }]
      };
      const groupEdit = { id: 'e8-g', kind: 'group', selector: '#card', action: 'group', targets: [{ selector: '#card', before: null, after: 'g-draft-1' }] };
      const put = await request(port, 'PUT', `/api/session/${a}/draft`, { edits: [edit('e6'), transformEdit, groupEdit], note: 'wip' });
      assert.strictEqual(put.statusCode, 200);
      const got = await request(port, 'GET', `/api/session/${a}/draft`);
      assert.deepStrictEqual(got.body.draft.edits.map(e => e.kind), ['nudge', 'transform', 'group']);
      assert.strictEqual(got.body.draft.edits[1].targets[0].after.transform, matrix);
      assert.strictEqual(got.body.draft.edits[2].targets[0].after, 'g-draft-1');
    });

    await test('revisions are monotonic across puts', async () => {
      const revisions = [];
      for (let i = 0; i < 3; i++) revisions.push((await request(port, 'PUT', `/api/session/${b}/draft`, { note: String(i) })).body.draft.revision);
      assert.ok(revisions[0] < revisions[1] && revisions[1] < revisions[2], revisions.join(' < '));
    });

    await test('draft routes refuse foreign Host and Origin, non-JSON bodies, and plan sessions', async () => {
      const host = await request(port, 'GET', `/api/session/${a}/draft`, null, { headers: { host: `evil.example:${port}` } });
      assert.strictEqual(host.statusCode, 403);
      const origin = await request(port, 'PUT', `/api/session/${a}/draft`, { note: 'x' }, { headers: { origin: 'http://evil.example' } });
      assert.strictEqual(origin.statusCode, 403);
      const opaque = await request(port, 'PUT', `/api/session/${a}/draft`, { note: 'x' }, { headers: { origin: 'null' } });
      assert.strictEqual(opaque.statusCode, 403, 'the sandboxed mockup frame (opaque origin) cannot write drafts');
      const form = await request(port, 'PUT', `/api/session/${a}/draft`, null, { rawBody: 'note=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      assert.strictEqual(form.statusCode, 415);
      const bad = await request(port, 'PUT', `/api/session/${a}/draft`, { viewport: { preset: 'tv' } });
      assert.strictEqual(bad.statusCode, 400);
      const planDraft = await request(port, 'GET', `/api/session/${planKey}/draft`);
      assert.strictEqual(planDraft.statusCode, 400);
      assert.strictEqual((await request(port, 'GET', '/api/session/000000000000/draft')).statusCode, 404);
      assert.strictEqual((await request(port, 'GET', `/api/session/${a}/draft`)).body.draft.note, 'wip', 'refused writes changed nothing');
    });

    await test('session summaries and the shell event stream expose draftRevision', async () => {
      const listed = await request(port, 'GET', '/api/sessions');
      const summary = listed.body.sessions.find(session => session.key === a);
      const current = (await request(port, 'GET', `/api/session/${a}/draft`)).body.draftRevision;
      assert.strictEqual(summary.draftRevision, current);
      assert.ok(!('draftRevision' in listed.body.sessions.find(session => session.key === planKey)), 'plan summaries are unchanged');
      const frames = sseFrames(port, a, 'draft', 2);
      await sleep(50);
      const put = await request(port, 'PUT', `/api/session/${a}/draft`, { edits: [edit('e1'), edit('e2')], note: 'wip 2' });
      const [initial, changed] = await frames;
      assert.strictEqual(initial.draftRevision, current);
      assert.strictEqual(changed.draftRevision, put.body.draft.revision);
    });

    await test('an Apply (edits) clears the draft and tells other tabs which edits left', async () => {
      const before = (await request(port, 'GET', `/api/session/${a}/draft`)).body.draftRevision;
      const frames = sseFrames(port, a, 'draft', 2);
      await sleep(50);
      const fb = await request(port, 'POST', `/api/session/${a}/feedback`, {
        items: [{ kind: 'edits', edits: [edit('e1')], html: '<html><body><article id="card" style="left:2px">a</article></body></html>' }],
        endSession: false,
        deliveryId: 'a'.repeat(32)
      });
      assert.strictEqual(fb.statusCode, 200);
      const [, cleared] = await frames;
      assert.deepStrictEqual({ draftRevision: cleared.draftRevision, delivered: cleared.delivered, deliveryId: cleared.deliveryId, acceptedEditIds: cleared.acceptedEditIds },
        { draftRevision: 0, delivered: true, deliveryId: 'a'.repeat(32), acceptedEditIds: ['e1'] });
      assert.deepStrictEqual(cleared.batches.map(batch => batch.id), fb.body.batches.map(batch => batch.id));
      assert.deepStrictEqual((await request(port, 'GET', `/api/session/${a}/draft`)).body, { draft: null, draftRevision: 0 });
      const next = await request(port, 'PUT', `/api/session/${a}/draft`, { note: 'after apply' });
      assert.ok(next.body.draft.revision > before, 'the revision keeps climbing after a clear');
    });

    await test('a chat message keeps the draft', async () => {
      await request(port, 'POST', `/api/session/${a}/feedback`, { items: [{ kind: 'chat', text: 'hello' }] });
      assert.strictEqual((await request(port, 'GET', `/api/session/${a}/draft`)).body.draft.note, 'after apply');
    });

    await test('the queue lists open UI sessions with presence and the awaiting count', async () => {
      const parked = request(port, 'GET', `/api/await?key=${b}&timeoutMs=1500`);
      await sleep(80);
      const queue = await request(port, 'GET', '/api/queue');
      assert.strictEqual(queue.statusCode, 200);
      assert.deepStrictEqual(queue.body.sessions.map(entry => entry.key).sort(), [a, b, c].sort(), 'plan sessions stay out');
      const entryB = queue.body.sessions.find(entry => entry.key === b);
      assert.strictEqual(entryB.presence, 'listening');
      assert.strictEqual(entryB.title, 'Mock 1');
      assert.strictEqual(entryB.name, 'b.html');
      assert.strictEqual(entryB.url, `/canvas/${b}`);
      assert.ok(entryB.draftRevision > 0);
      assert.strictEqual(queue.body.awaiting, 1);
      const index = await request(port, 'GET', '/canvas', null, { raw: true });
      assert.strictEqual(index.statusCode, 200);
      assert.ok(index.body.includes('<title>(1) UI Canvas queue</title>'));
      assert.ok(index.body.includes(`href="/canvas/${b}"`));
      assert.ok(index.body.includes('/ui-queue.js'));
      assert.match(index.headers['content-security-policy'], /default-src 'self'/);
      await parked;
    });

    await test('a finish clears the draft and an ended session leaves the queue', async () => {
      await request(port, 'PUT', `/api/session/${c}/draft`, { edits: [edit('f1')] });
      const fb = await request(port, 'POST', `/api/session/${c}/feedback`, {
        items: [{ kind: 'finish', edits: [edit('f1')], html: '<html><body>c done</body></html>' }],
        endSession: true,
        deliveryId: 'c'.repeat(32)
      });
      assert.strictEqual(fb.statusCode, 200);
      assert.strictEqual((await request(port, 'GET', `/api/session/${c}/draft`)).body.draft, null);
      const queue = await request(port, 'GET', '/api/queue');
      assert.ok(!queue.body.sessions.some(entry => entry.key === c));
      const put = await request(port, 'PUT', `/api/session/${c}/draft`, { note: 'late' });
      assert.strictEqual(put.statusCode, 409, 'an ended session takes no drafts');
    });

    await test('the shell carries the queue rail and serves its assets', async () => {
      const shell = await request(port, 'GET', `/canvas/${a}`, null, { raw: true });
      assert.ok(shell.body.includes(`id="queueRail" class="qrail" data-current="${a}"`));
      assert.ok(shell.body.includes('<script src="/ui-queue.js"></script>'));
      for (const [asset, type, marker] of [['/ui-queue.js', 'text/javascript', '/api/queue'], ['/ui-queue.css', 'text/css', '.qrail']]) {
        const res = await request(port, 'GET', asset, null, { raw: true });
        assert.strictEqual(res.statusCode, 200);
        assert.ok(res.headers['content-type'].startsWith(type));
        assert.ok(res.body.includes(marker));
      }
      const client = await request(port, 'GET', '/ui-client.js', null, { raw: true });
      assert.ok(client.body.includes("addEventListener('draft'"));
    });
  } finally {
    await canvas.close().catch(() => {});
  }

  // --- CLI ----------------------------------------------------------------------
  const cliPort = await freePort();
  const env = { ...process.env, ECC_PLAN_CANVAS_STATE_DIR: path.join(tmp, 'cli-state'), ECC_PLAN_CANVAS_PORT: String(cliPort), ECC_PLAN_CANVAS_IDLE_MS: '20000' };
  const cli = (...args) => {
    const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'ui-canvas.js'), ...args], { env, encoding: 'utf8', timeout: 20000 });
    return { code: run.status, json: JSON.parse(run.stdout || '{}'), stdout: run.stdout };
  };
  try {
    await test('cli list works with no server (reads state) and is empty at first', async () => {
      const listed = cli('list');
      assert.strictEqual(listed.code, 0);
      assert.deepStrictEqual(listed.json, { status: 'ok', server: 'not running', awaiting: 0, sessions: [] });
    });

    await test('cli browser --no-open prints the URL, reusing or starting the server', async () => {
      const missing = cli('browser', files[0], '--no-open');
      assert.strictEqual(missing.code, 1);
      assert.match(missing.json.error, /no UI canvas session/);
      assert.strictEqual(cli('open', files[0], '--no-open', '--title', 'CLI mock').code, 0);
      assert.strictEqual(cli('open', files[1], '--no-open').code, 0);
      const opened = cli('browser', files[0], '--no-open');
      assert.strictEqual(opened.code, 0);
      assert.strictEqual(opened.json.status, 'open');
      assert.match(opened.json.url, new RegExp(`^http://127\\.0\\.0\\.1:${cliPort}/canvas/[a-f0-9]{12}$`));
      assert.strictEqual(opened.json.browser, 'not opened');
      assert.strictEqual(opened.json.browserReason, 'no-open-flag');
      const index = cli('browser', '--no-open');
      assert.strictEqual(index.json.url, `http://127.0.0.1:${cliPort}/canvas`);
      assert.strictEqual(cli('browser', path.join(tmp, 'plan.md'), '--no-open').code, 1, 'only .html mockups');
    });

    await test('cli list reports key, file, title, presence, pendingCount, draftRevision; --pending filters', async () => {
      const listed = cli('list');
      assert.strictEqual(listed.json.server, `http://127.0.0.1:${cliPort}`);
      assert.strictEqual(listed.json.sessions.length, 2);
      const first = listed.json.sessions.find(entry => entry.title === 'CLI mock');
      assert.deepStrictEqual(Object.keys(first).sort(), ['draftRevision', 'file', 'key', 'pendingCount', 'presence', 'title', 'url']);
      assert.strictEqual(first.presence, 'waiting');
      assert.strictEqual(first.pendingCount, 0);
      await request(cliPort, 'POST', `/api/session/${first.key}/feedback`, { items: [{ kind: 'chat', text: 'queued' }] });
      const pending = cli('list', '--pending');
      assert.deepStrictEqual(pending.json.sessions.map(entry => entry.key), [first.key]);
      assert.strictEqual(pending.json.sessions[0].presence, 'queued');
      assert.match(pending.json.next_step, /ecc-ui-canvas await/);
    });

    await test('plan canvas does not gain the UI-only commands', async () => {
      const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'plan-canvas.js'), 'list'], { env, encoding: 'utf8', timeout: 10000 });
      assert.strictEqual(run.status, 1);
      assert.match(run.stderr, /Unknown command: list/);
    });
  } finally {
    spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'ui-canvas.js'), 'stop'], { env, encoding: 'utf8', timeout: 10000 });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  console.log('Passed: 0');
  console.log('Failed: 1');
  process.exit(1);
});
