/**
 * Real-browser regression for the UI Canvas editor and shell.
 *
 * Starts the shared canvas server in-process with its state in a temp dir
 * (ECC_PLAN_CANVAS_STATE_DIR), opens the real shell in an installed headless
 * Chrome over the DevTools protocol, and drives the sandboxed opaque-origin
 * editor frame with real mouse, keyboard and touch input:
 *
 *   click and region selection, live drag and release, Alt-drag reorder,
 *   handle scaling and Alt-handle layout resize, groups, scale and rotation
 *   (also under a transformed parent, for flex and inline items), atomic
 *   undo and redo, cancellation, Apply export, replay after reload, stale
 *   replay, and touch navigation (pinch zoom, two-finger rollback, swipe).
 *
 * Skips cleanly when no Chrome is found, when this Node has no WebSocket,
 * or on CI unless ECC_BROWSER_QA=1. Set CHROME_PATH to pick a browser.
 *
 * Run with: node tests/integration/ui-canvas-browser.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];
  return candidates.find(file => file && fs.existsSync(file)) || null;
}

function skip(reason) {
  console.log(`ui-canvas browser regression\n  SKIP ${reason}\n\nPassed: 0\nFailed: 0`);
  process.exit(0);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Minimal DevTools protocol client with flat sessions (for the editor frame).
function connect(url) {
  const socket = new WebSocket(url);
  let id = 0;
  const waiting = new Map();
  const listeners = [];
  socket.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const done = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (!done) return;
      if (msg.error) done.reject(new Error(`${done.method}: ${JSON.stringify(msg.error)}`));
      else done.resolve(msg.result);
      return;
    }
    for (const listener of listeners) listener(msg);
  });
  return new Promise((resolve, reject) => {
    socket.addEventListener('error', () => reject(new Error('DevTools socket failed')));
    socket.addEventListener('open', () => resolve({
      socket,
      send(method, params = {}, sessionId) {
        const seq = ++id;
        socket.send(JSON.stringify({ id: seq, method, params, ...(sessionId ? { sessionId } : {}) }));
        return new Promise((ok, fail) => waiting.set(seq, { resolve: ok, reject: fail, method }));
      },
      on(listener) { listeners.push(listener); }
    }));
  });
}

async function main() {
  if (process.env.CI && process.env.ECC_BROWSER_QA !== '1') skip('on CI unless ECC_BROWSER_QA=1');
  if (typeof WebSocket !== 'function') skip('this Node has no global WebSocket (Node 22+)');
  const chromePath = findChrome();
  if (!chromePath) skip('no Chrome found (set CHROME_PATH)');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-canvas-browser-'));
  process.env.ECC_PLAN_CANVAS_STATE_DIR = path.join(tmp, 'state');
  const { createSessionStore } = require('../../scripts/lib/plan-canvas/sessions');
  const { createPlanCanvasServer } = require('../../scripts/lib/plan-canvas/server');

  const file = path.join(tmp, 'card.html');
  const fixture = body => `<!DOCTYPE html><html><head><style>
body{margin:0;min-height:700px;font:16px sans-serif}
.card{position:absolute;width:100px;height:80px;background:#bdd9ff}
#a{left:60px;top:70px} #b{left:210px;top:70px} #partial{left:330px;top:70px}
#a span{display:block;padding:10px}
#nested{position:absolute;left:80px;top:310px;transform:scale(1.5) rotate(20deg);transform-origin:0 0}
#nested div{width:100px;height:60px;background:pink}
#flex{display:flex;position:absolute;left:400px;top:300px;gap:10px} #flex div{width:70px;height:60px;background:#cfc}
#inline{position:absolute;left:600px;top:450px}
#scroller{position:absolute;top:480px;left:50px;width:200px;height:150px;overflow:auto}
</style></head><body>${body}</body></html>`;
  const cards = '<div id="a" class="card"><span id="child">Card A</span></div><div id="b" class="card">Card B</div><div id="partial" class="card">Partial</div>';
  const rest = '<div id="nested"><div id="nestedChild">Transformed parent</div></div><div id="flex"><div id="f1">Flex 1</div><div id="f2">Flex 2</div></div><p id="inline">An <span id="word">inline</span> word</p><div id="scroller"><div style="height:900px">Nested scroll</div></div>';
  fs.writeFileSync(file, fixture(cards + rest));

  const store = createSessionStore({ stateDir: process.env.ECC_PLAN_CANVAS_STATE_DIR });
  const { session } = store.open(file, { mode: 'ui', ui: { viewport: 'desktop', title: 'Browser QA' } });
  const server = createPlanCanvasServer({ store });
  const { port } = await server.listen(0);
  const shellUrl = `http://127.0.0.1:${port}/canvas/${session.key}`;

  const profile = path.join(tmp, 'profile');
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--window-size=1400,900', 'about:blank'];
  if (process.platform === 'linux' && process.getuid && process.getuid() === 0) args.unshift('--no-sandbox');
  const chrome = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let passed = 0;
  let failed = 0;
  let cdp = null;
  console.log('ui-canvas browser regression');
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome did not start: ' + stderr.slice(-400))), 20000);
      chrome.stderr.on('data', data => {
        stderr += data;
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      chrome.on('error', reject);
      chrome.on('exit', () => reject(new Error('Chrome exited: ' + stderr.slice(-400))));
    });
    const port9 = new URL(endpoint).port;
    const pages = await (await fetch(`http://127.0.0.1:${port9}/json/list`)).json();
    cdp = await connect(pages.find(page => page.type === 'page').webSocketDebuggerUrl);

    // ---- page and frame plumbing --------------------------------------------------
    const errors = [];
    const frameSessions = new Map(); // sessionId -> targetId
    const contexts = new Map(); // `${sessionId}|${frameId}` -> contextId
    let mainFrameId = null;
    cdp.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text + ' ' + ((msg.params.exceptionDetails.exception || {}).description || ''));
      if (msg.method === 'Target.attachedToTarget' && msg.params.targetInfo.type === 'iframe') {
        frameSessions.set(msg.params.sessionId, msg.params.targetInfo.targetId);
        cdp.send('Runtime.enable', {}, msg.params.sessionId).catch(() => {});
        cdp.send('Runtime.runIfWaitingForDebugger', {}, msg.params.sessionId).catch(() => {});
      }
      if (msg.method === 'Target.detachedFromTarget') frameSessions.delete(msg.params.sessionId);
      if (msg.method === 'Runtime.executionContextCreated' && msg.params.context.auxData && msg.params.context.auxData.isDefault) {
        contexts.set(`${msg.sessionId || ''}|${msg.params.context.auxData.frameId}`, msg.params.context.id);
      }
      if (msg.method === 'Runtime.executionContextsCleared') {
        for (const k of [...contexts.keys()]) if (k.startsWith(`${msg.sessionId || ''}|`)) contexts.delete(k);
      }
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    mainFrameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    // Headless windows are never focused; keyboard input needs a focused page.
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.qa=[];addEventListener("message",e=>{const f=document.getElementById("artifact");if(f&&e.source===f.contentWindow)qa.push(e.data)},true);'
    });

    const evaluate = async (expression, sessionId, contextId) => {
      const out = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...(contextId ? { contextId } : {}) }, sessionId);
      if (out.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${JSON.stringify(out.exceptionDetails).slice(0, 400)}`);
      return out.result.value;
    };
    // The editor runs in the sandboxed frame: an out-of-process target when
    // Chrome isolates it, else a second context of the page.
    function frameContext() {
      for (const sessionId of frameSessions.keys()) {
        for (const [k, id] of contexts) if (k.startsWith(sessionId + '|')) return { sessionId, contextId: id };
      }
      for (const [k, id] of contexts) {
        const [sessionId, frameId] = k.split('|');
        if (!sessionId && frameId !== mainFrameId) return { sessionId: undefined, contextId: id };
      }
      return null;
    }
    const inFrame = async expression => {
      const ctx = frameContext();
      if (!ctx) throw new Error('editor frame context not found');
      return evaluate(expression, ctx.sessionId, ctx.contextId);
    };
    const top = expression => evaluate(expression);
    const until = async (label, check, timeout = 6000) => {
      const end = Date.now() + timeout;
      let last;
      while (Date.now() < end) {
        try { last = await check(); if (last) return last; } catch (error) { last = error.message; }
        await sleep(40);
      }
      throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
    };
    // Barrier: messages from one window arrive in order, so once the frame's
    // marker reaches the shell every earlier editor message has too.
    let barrier = 0;
    const frames = async () => {
      const n = ++barrier;
      if (!frameContext()) { await sleep(60); return; }
      await inFrame(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>{parent.postMessage({type:'qa:barrier',n:${n}},'*');r(true)})))`);
      await until('barrier', () => top(`qa.some(m=>m&&m.type==='qa:barrier'&&m.n===${n})`), 4000);
    };
    const readyCount = () => top('qa.filter(m=>m&&m.type==="uc:ready").length');
    const waitReady = async count => {
      await until('editor ready', async () => (await readyCount()) > count && frameContext() && await inFrame('!!window.__eccUiCanvasEditor'));
      await frames();
    };
    const lastMessage = type => top(`(qa.filter(m=>m&&m.type===${JSON.stringify(type)}).at(-1)||null)`);
    const selection = async () => ((await lastMessage('uc:selection')) || {}).selection || null;
    const edits = async () => ((await lastMessage('uc:edits')) || { edits: [] }).edits;
    const command = msg => top(`document.getElementById('artifact').contentWindow.postMessage(${JSON.stringify(msg)},'*')`).then(frames);
    const frameOrigin = async () => top('(()=>{const r=document.getElementById("artifact").getBoundingClientRect();return {x:r.left,y:r.top,scale:r.width/document.getElementById("artifact").offsetWidth}})()');
    const rect = selector => inFrame(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()`);
    let origin = null;
    const at = (x, y) => ({ x: origin.x + x * origin.scale, y: origin.y + y * origin.scale });
    const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
    const mods = list => (list || []).reduce((sum, name) => sum + MOD[name], 0);
    const mouse = (type, x, y, opts = {}) => {
      const p = at(x, y);
      return cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, modifiers: mods(opts.mods) });
    };
    const down = (x, y, opts) => mouse('mousePressed', x, y, opts);
    const move = (x, y, opts) => mouse('mouseMoved', x, y, opts);
    const up = (x, y, opts) => mouse('mouseReleased', x, y, opts).then(frames);
    const click = async (x, y, opts) => { await down(x, y, opts); await up(x, y, opts); };
    const drag = async (x0, y0, x1, y1, opts) => { await down(x0, y0, opts); await move((x0 + x1) / 2, (y0 + y1) / 2, opts); await move(x1, y1, opts); await up(x1, y1, opts); };
    const key = async (keyName, opts = {}) => {
      const code = { ArrowDown: 'ArrowDown', ArrowRight: 'ArrowRight', Escape: 'Escape', g: 'KeyG' }[keyName] || keyName;
      const vk = { ArrowDown: 40, ArrowRight: 39, Escape: 27, g: 71 }[keyName];
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, modifiers: mods(opts.mods) });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, modifiers: mods(opts.mods) });
      await frames();
    };
    const near = (actual, expected, message, tolerance = 1.1) => assert.ok(Math.abs(actual - expected) < tolerance, `${message}: ${actual} vs ${expected}`);
    const check = async (name, run) => {
      try { await run(); passed++; console.log(`  PASS ${name}`); }
      catch (error) { failed++; console.log(`  FAIL ${name}\n    ${error.stack || error.message}`); }
    };
    const resetEditor = async () => { await command({ type: 'uc:reset' }); await command({ type: 'uc:deselect' }); };

    await cdp.send('Page.navigate', { url: shellUrl });
    await waitReady(0);
    origin = await frameOrigin();
    // The first input into a fresh out-of-process frame waits for hit-test data.
    await move(700, 600);
    await sleep(300);

    // ---- selection and live moves ----------------------------------------------------
    await check('click selects; dragging the selection moves the component live, undo and redo restore it', async () => {
      await click(120, 130);
      assert.equal((await selection()).selector, '#a');
      await down(120, 130); await move(140, 145); await move(150, 155);
      near((await rect('#a')).x, 90, 'actual component moves while held');
      await up(150, 155);
      const log = await edits();
      assert.equal(log.at(-1).kind, 'transform'); assert.equal(log.at(-1).action, 'move');
      assert.deepEqual(log.at(-1).targets.map(target => target.selector), ['#a']);
      await command({ type: 'uc:undo' }); near((await rect('#a')).x, 60, 'undo movement');
      await command({ type: 'uc:redo' }); near((await rect('#a')).x, 90, 'redo movement');
      await resetEditor(); near((await rect('#a')).x, 60, 'reset');
    });

    await check('region selection in either direction keeps outermost fully enclosed roots', async () => {
      await drag(40, 50, 360, 170);
      let picked = await selection();
      assert.equal(picked.count, 2); assert.deepEqual(picked.members.map(member => member.selector), ['#a', '#b']);
      await command({ type: 'uc:deselect' });
      await drag(360, 170, 40, 50);
      picked = await selection();
      assert.equal(picked.count, 2, 'reverse region');
      await click(240, 100, { mods: ['shift'] });
      assert.equal((await selection()).count, 1, 'Shift-click removes a member');
      await click(240, 100, { mods: ['shift'] });
      assert.equal((await selection()).count, 2, 'Shift-click adds it back');
    });

    await check('groups move, scale and rotate together; one undo per action; colour applies to every member', async () => {
      await command({ type: 'uc:group' });
      assert.equal((await selection()).grouped, true);
      const before = await rect('#a');
      await drag(120, 130, 140, 160);
      near((await rect('#a')).x, before.x + 20, 'group a moves'); near((await rect('#b')).x, 230, 'group b moves');
      await command({ type: 'uc:undo' });
      near((await rect('#b')).x, 210, 'one undo restores both');
      await command({ type: 'uc:transform', scale: 1.5 });
      near((await rect('#a')).width, 150, 'group scales component'); near((await rect('#b')).x - (await rect('#a')).x, 225, 'group scales spacing');
      await command({ type: 'uc:undo' });
      await command({ type: 'uc:transform', rotate: 90 });
      near((await rect('#a')).width, 80, 'group rotates');
      await command({ type: 'uc:undo' });
      await command({ type: 'uc:transform', width: 200 });
      near((await selection()).size.width, 200, 'size field scales the visual bounds');
      await command({ type: 'uc:undo' });
      await command({ type: 'uc:style', property: 'color', value: '#123456' });
      assert.equal(await inFrame('getComputedStyle(document.querySelector("#b")).color'), 'rgb(18, 52, 86)');
      await command({ type: 'uc:undo' });
      assert.notEqual(await inFrame('getComputedStyle(document.querySelector("#a")).color'), 'rgb(18, 52, 86)', 'multi-style undo is atomic');
      assert.notEqual(await inFrame('getComputedStyle(document.querySelector("#b")).color'), 'rgb(18, 52, 86)');
      await command({ type: 'uc:redo' });
      assert.equal(await inFrame('getComputedStyle(document.querySelector("#a")).color'), 'rgb(18, 52, 86)', 'multi-style redo is atomic');
      const count = (await edits()).length;
      for (let n = 0; n < 5; n++) await command({ type: 'uc:style', property: 'background-color', value: `rgb(${n}, 20, 30)` });
      assert.equal((await edits()).length, count + 2, 'rapid colour changes coalesce across the selection');
      assert.equal(await inFrame('getComputedStyle(document.querySelector("#b")).backgroundColor'), 'rgb(4, 20, 30)');
    });

    await check('first click selects the group, a second click drills in, ungroup undoes as one', async () => {
      await command({ type: 'uc:deselect' });
      await click(90, 90);
      assert.equal((await selection()).count, 2, 'first child click selects its whole group');
      await click(90, 90);
      assert.equal((await selection()).selector, '#child', 'second click drills into the exact child');
      await click(240, 100);
      assert.equal((await selection()).count, 2);
      await command({ type: 'uc:ungroup' });
      assert.equal((await selection()).grouped, false);
      await command({ type: 'uc:undo' });
      assert.equal((await selection()).grouped, true);
      await key('g', { mods: ['meta', 'shift'] });
      assert.equal(await inFrame('document.querySelectorAll("[data-ecc-canvas-group]").length'), 0, 'Cmd+Shift+G ungroups');
      await key('g', { mods: ['meta'] });
      assert.equal(await inFrame('document.querySelectorAll("[data-ecc-canvas-group]").length'), 2, 'Cmd+G groups');
    });

    await check('keyboard nudges coalesce: one element as a nudge, a multi-selection as a transform', async () => {
      let count = (await edits()).length;
      for (let n = 0; n < 6; n++) await key('ArrowDown');
      let log = await edits();
      assert.equal(log.length, count + 1); assert.equal(log.at(-1).kind, 'transform');
      await command({ type: 'uc:select', selector: '#partial' });
      count = log.length;
      for (let n = 0; n < 6; n++) await key('ArrowRight');
      log = await edits();
      assert.equal(log.length, count + 1); assert.equal(log.at(-1).kind, 'nudge'); assert.equal(log.at(-1).dx, 6);
      near((await rect('#partial')).x, 336, 'an absolutely positioned element nudges from where it sits');
    });

    await check('Alt-drag still reorders and Alt-handle still resizes the layout box', async () => {
      await command({ type: 'uc:select', selector: '#f1' });
      const f1 = await rect('#f1'); const f2 = await rect('#f2');
      await drag(f1.x + 30, f1.y + 30, f2.x + f2.width - 5, f2.y + 30, { mods: ['alt'] });
      assert.equal(await inFrame('[...document.querySelector("#flex").children].map(c=>c.id).join()'), 'f2,f1');
      assert.equal((await edits()).at(-1).kind, 'move');
      await command({ type: 'uc:undo' });
      assert.equal(await inFrame('[...document.querySelector("#flex").children].map(c=>c.id).join()'), 'f1,f2');
      await command({ type: 'uc:select', selector: '#partial' });
      const p = await rect('#partial');
      await drag(p.x + p.width, p.y + p.height, p.x + p.width + 30, p.y + p.height + 20, { mods: ['alt'] });
      const resize = (await edits()).at(-1);
      assert.equal(resize.kind, 'resize'); assert.equal(resize.width, 130);
      assert.equal(await inFrame('document.querySelector("#partial").style.width'), '130px');
      await command({ type: 'uc:undo' });
      const q = await rect('#partial');
      await drag(q.x + q.width, q.y + q.height, q.x + q.width + 30, q.y + q.height + 20);
      const scaled = (await edits()).at(-1);
      assert.equal(scaled.kind, 'transform'); assert.equal(scaled.action, 'scale');
      near((await rect('#partial')).width, 130, 'plain handle scales the visual bounds');
      assert.equal(await inFrame('document.querySelector("#partial").style.width'), '', 'scaling leaves the layout width alone');
      await command({ type: 'uc:undo' });
    });

    await check('moves map through a scaled and rotated parent; flex siblings and inline text stay put', async () => {
      await command({ type: 'uc:select', selector: '#nestedChild' });
      let original = await rect('#nestedChild');
      let x = original.x + original.width / 2; let y = original.y + original.height / 2;
      await drag(x, y, x + 40, y + 25);
      near((await rect('#nestedChild')).x - original.x, 40, 'transformed parent x'); near((await rect('#nestedChild')).y - original.y, 25, 'transformed parent y');
      await command({ type: 'uc:undo' });
      await command({ type: 'uc:select', selector: '#f1' });
      original = await rect('#f1'); const sibling = await rect('#f2');
      await drag(original.x + 30, original.y + 30, original.x + 60, original.y + 50);
      near((await rect('#f2')).x, sibling.x, 'flex sibling unchanged'); near((await rect('#f1')).x, original.x + 30, 'flex item moves');
      await command({ type: 'uc:undo' });
      await command({ type: 'uc:select', selector: '#word' });
      original = await rect('#word');
      await drag(original.x + 15, original.y + 8, original.x + 35, original.y + 18);
      near((await rect('#word')).x, original.x + 20, 'inline moves');
      await command({ type: 'uc:undo' });
      x = original.x + 15; y = original.y + 8;
    });

    await check('Escape and pointercancel restore an unfinished move and record nothing', async () => {
      await command({ type: 'uc:select', selector: '#partial' });
      const count = (await edits()).length;
      const start = await rect('#partial');
      await down(start.x + 40, start.y + 40); await move(start.x + 60, start.y + 60); await move(start.x + 80, start.y + 80);
      near((await rect('#partial')).x, start.x + 40, 'moving');
      await key('Escape');
      near((await rect('#partial')).x, start.x, 'Escape restores');
      await up(start.x + 80, start.y + 80);
      await down(start.x + 40, start.y + 40); await move(start.x + 60, start.y + 60);
      await inFrame('document.dispatchEvent(new PointerEvent("pointercancel",{bubbles:true}))');
      near((await rect('#partial')).x, start.x, 'pointercancel restores');
      await up(start.x + 60, start.y + 60);
      assert.equal((await edits()).length, count);
      assert.deepEqual(errors, [], 'no uncaught page errors');
    });

    // ---- delivery, export and replay -------------------------------------------------------
    let applied = null;
    await check('Apply exports transforms and groups; the reloaded frame replays them', async () => {
      await resetEditor();
      await drag(40, 50, 360, 170);
      await command({ type: 'uc:group' });
      await drag(120, 130, 150, 150);
      await command({ type: 'uc:transform', rotate: 10 });
      const expected = { a: await rect('#a'), b: await rect('#b') };
      const kinds = (await edits()).map(edit => edit.kind);
      assert.deepEqual(kinds.slice(-3), ['group', 'transform', 'transform']);
      const ready = await readyCount();
      await top('document.getElementById("applyBtn").click()');
      await waitReady(ready);
      const item = store.get(session.key).pendingFeedback.at(-1);
      assert.equal(item.kind, 'edits');
      applied = item;
      const html = fs.readFileSync(item.exportPath, 'utf8');
      assert.match(html, /data-ecc-canvas-group="g-/);
      assert.match(html, /transform: matrix\(/);
      assert.ok(!html.includes('data-ecc-ui-canvas'), 'editor nodes stay out of the export');
      assert.ok(!/touch-action/.test(html), 'touch handling stays out of the export');
      const log = JSON.parse(fs.readFileSync(item.editsPath, 'utf8'));
      assert.deepEqual(log.edits.map(edit => edit.kind).slice(-3), ['group', 'transform', 'transform']);
      assert.equal(log.edits.at(-1).targets.length, 2);
      near((await rect('#a')).x, expected.a.x, 'replayed a'); near((await rect('#b')).y, expected.b.y, 'replayed b');
      assert.equal(await inFrame('document.querySelectorAll("[data-ecc-canvas-group]").length'), 2);
      assert.ok(!(await edits()).some(edit => edit.stale));
    });

    await check('unsent transforms replay after a reload', async () => {
      await command({ type: 'uc:select', selector: '#partial' });
      await drag(380, 110, 400, 140);
      const expected = await rect('#partial');
      const ready = await readyCount();
      await top('document.getElementById("reloadBtn").click()');
      await waitReady(ready);
      near((await rect('#partial')).x, expected.x, 'replayed unsent move');
      assert.ok(!(await edits()).some(edit => edit.stale));
      await command({ type: 'uc:undo' });
      near((await rect('#partial')).x, 330, 'replayed edits stay undoable');
    });

    await check('a submitted group whose target vanished replays atomically as stale', async () => {
      assert.ok(applied, 'needs the Apply step');
      const ready = await readyCount();
      fs.writeFileSync(file, fixture('<div id="a" class="card"><span id="child">Card A</span></div><div id="partial" class="card">Partial</div>' + rest));
      await top('document.getElementById("reloadBtn").click()');
      await waitReady(ready);
      await until('stale rows', async () => (await edits()).some(edit => edit.stale));
      assert.equal(await inFrame('document.querySelector("#a").hasAttribute("data-ecc-canvas-group")'), false, 'no half-applied group');
      assert.equal(await inFrame('document.querySelector("#a").style.transform'), '', 'no half-applied transform');
      assert.ok((await edits()).filter(edit => edit.submitted).every(edit => edit.stale));
      fs.writeFileSync(file, fixture(cards + rest));
    });

    // ---- touch navigation -------------------------------------------------------------------
    await check('coarse pointers turn on navigation: pinch zooms the shell, swipes scroll, nothing is edited', async () => {
      try { await touchNavigation(); } finally { await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }); }
    });
    async function touchNavigation() {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'any-pointer', value: 'coarse' }, { name: 'pointer', value: 'coarse' }] });
      // A fresh shell picks up the coarse pointer and drops the stale session.
      const fresh = store.open(file, { mode: 'ui', ui: { viewport: 'desktop', title: 'Touch QA' }, reopen: true });
      await top('sessionStorage.clear()');
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/canvas/${fresh.session.key}` });
      await until('fresh shell', async () => (await top('location.pathname')).endsWith(fresh.session.key));
      await waitReady(0);
      origin = await frameOrigin();
      assert.equal(await top('document.getElementById("zoomCtl").hidden'), false, 'zoom controls appear');
      const nav = await lastMessage('uc:ready');
      assert.ok(nav);
      const touch = async (type, points) => {
        await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([id, x, y]) => ({ id, ...at(x, y) })) });
        await frames();
      };
      const before = (await edits()).length;
      await command({ type: 'uc:select', selector: '#partial' });
      const start = await rect('#partial');
      await touch('touchStart', [[1, 380, 120]]);
      await touch('touchMove', [[1, 395, 130]]);
      await touch('touchMove', [[1, 410, 140]]);
      near((await rect('#partial')).x, start.x + 30, 'touch moves the selected component');
      await touch('touchStart', [[1, 410, 140], [2, 510, 140]]);
      near((await rect('#partial')).x, start.x, 'a second finger rolls back the unfinished move');
      const pct = await top('document.getElementById("zoomPct").textContent');
      await touch('touchMove', [[1, 385, 140], [2, 535, 140]]);
      await touch('touchEnd', [[1, 385, 140]]);
      await touch('touchMove', [[1, 430, 180]]);
      await touch('touchEnd', []);
      const zoomed = await top('document.getElementById("zoomPct").textContent');
      assert.notEqual(zoomed, pct, 'pinch changes the shell zoom');
      near(parseInt(zoomed, 10), parseInt(pct, 10) * 1.5, 'pinch ratio', 2);
      assert.equal((await edits()).length, before, 'pinch and the remaining finger never edit');
      origin = await frameOrigin();
      near((await rect('#partial')).x, start.x, 'component stays put');
      await top('document.getElementById("zoomFitBtn").click()');
      origin = await frameOrigin();
      assert.equal(await top('document.getElementById("zoomPct").textContent'), pct, 'Fit restores the fitted view');
      await command({ type: 'uc:deselect' });
      await inFrame('document.body.style.minHeight="1800px"');
      await touch('touchStart', [[1, 800, 500]]);
      await touch('touchMove', [[1, 800, 450]]);
      await touch('touchMove', [[1, 800, 400]]);
      await touch('touchEnd', []);
      near(await inFrame('window.scrollY'), 100, 'unselected swipe scrolls the document');
      await inFrame('window.scrollTo(0,0)');
      await frames();
      await touch('touchStart', [[1, 100, 600]]);
      await touch('touchMove', [[1, 100, 550]]);
      await touch('touchMove', [[1, 100, 500]]);
      await touch('touchEnd', []);
      near(await inFrame('document.querySelector("#scroller").scrollTop'), 100, 'swipe scrolls the nested container first');
      near(await inFrame('window.scrollY'), 0, 'and leaves the document in place');
      assert.equal((await edits()).length, before, 'navigation never edits');
      await inFrame('document.body.style.minHeight=""');
      assert.deepEqual(errors, [], 'no uncaught page errors');
    }

    await check('shell inspector shows Group, Scale and Rotate controls that drive the editor', async () => {
      await cdp.send('Emulation.setEmulatedMedia', { features: [] });
      await command({ type: 'uc:deselect' });
      origin = await frameOrigin();
      await click(380, 110);
      const f1 = await rect('#f1');
      await click(f1.x + 20, f1.y + 20, { mods: ['shift'] });
      await until('inspector', async () => (await top('document.getElementById("selTag").textContent')) === '2 components');
      const ready = await top('[...document.querySelectorAll("#groups button")].some(b=>b.textContent==="Group"&&!b.disabled)');
      assert.ok(ready, 'Group is enabled for two components');
      await top('[...document.querySelectorAll("#groups button")].find(b=>b.textContent==="Group").click()');
      await until('grouped', async () => (await selection()).grouped === true);
      const width = (await selection()).size.width;
      await top('document.querySelector("#groups .field.rel button[aria-label=\\"Increase scale\\"]").click()');
      await until('scaled', async () => Math.abs((await selection()).size.width - width * 1.1) < 1.5);
      assert.equal((await edits()).at(-1).action, 'scale');
      await top('document.querySelector("#groups .field.rel button[aria-label=\\"Increase rotate\\"]").click()');
      await until('rotated', async () => (await edits()).at(-1).action === 'rotate');
      assert.deepEqual(errors, [], 'no uncaught page errors');
    });
  } finally {
    if (cdp) try { cdp.socket.close(); } catch { /* closed */ }
    chrome.kill();
    await server.close();
    await sleep(200);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  console.log(`\nPassed: ${passed}\nFailed: ${failed}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
