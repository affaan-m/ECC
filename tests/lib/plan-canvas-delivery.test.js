'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { confirmDelivery } = require('../../scripts/plan-canvas');
const { createSessionStore } = require('../../scripts/lib/plan-canvas/sessions');
const { createPlanCanvasServer } = require('../../scripts/lib/plan-canvas/server');

let passed = 0;
let failed = 0;
async function test(name, run) {
  try {
    await run();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error.stack}`);
  }
}

(async () => {
  const feedback = { status: 'feedback', claimId: 'a'.repeat(32), items: [{ id: 'fb-1', text: 'received' }] };
  await test('confirmed delivery preserves the received payload', async () => {
    const result = await confirmDelivery(1234, 'abcdef012345', feedback, async () => ({
      statusCode: 200, body: { delivered: 1 }
    }));
    assert.strictEqual(result.delivery_confirmation, 'confirmed');
    assert.deepStrictEqual(result.items, feedback.items);
  });
  await test('lost confirmation response returns feedback with an uncertain warning', async () => {
    const result = await confirmDelivery(1234, 'abcdef012345', feedback, async () => {
      throw new Error('synthetic response connection reset');
    });
    assert.strictEqual(result.delivery_confirmation, 'uncertain');
    assert.deepStrictEqual(result.items, feedback.items);
    assert.match(result.delivery_confirmation_error, /connection reset/);
  });
  await test('rejected confirmation returns feedback with an uncertain warning', async () => {
    const result = await confirmDelivery(1234, 'abcdef012345', feedback, async () => ({
      statusCode: 500, body: { error: 'storage unavailable' }
    }));
    assert.strictEqual(result.delivery_confirmation, 'uncertain');
    assert.deepStrictEqual(result.items, feedback.items);
  });
  await test('real CLI returns received feedback when the committed confirmation response is lost', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cli-confirmation-'));
    const stateDir = path.join(directory, 'state');
    const artifact = path.join(directory, 'plan.md');
    fs.writeFileSync(artifact, '# Plan');
    const store = createSessionStore({ stateDir });
    const { key } = store.open(artifact).session;
    store.queueFeedback(key, [{ kind: 'chat', text: 'payload survived confirmation loss' }]);
    const canvas = createPlanCanvasServer({ store, idleTimeoutMs: 0 });
    const { port } = await canvas.listen(0);
    const proxy = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const forward = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, agent: false }, answer => {
          if (req.url.endsWith('/delivered')) {
            answer.resume();
            answer.on('end', () => res.destroy());
            return;
          }
          res.writeHead(answer.statusCode, answer.headers);
          answer.pipe(res);
        });
        forward.on('error', () => res.destroy());
        forward.end(Buffer.concat(chunks));
      });
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    fs.writeFileSync(path.join(stateDir, 'server.json'), JSON.stringify({ port: proxy.address().port }));
    try {
      const child = spawn(process.execPath, [path.join(__dirname, '../../scripts/plan-canvas.js'), 'await', '--session-key', key, '--timeout-ms', '0'], {
        env: { ...process.env, ECC_PLAN_CANVAS_STATE_DIR: stateDir },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const deadline = setTimeout(() => child.kill('SIGKILL'), 10000);
      const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
      clearTimeout(deadline);
      assert.strictEqual(code, 0, stderr);
      const result = JSON.parse(stdout);
      assert.strictEqual(result.status, 'feedback');
      assert.strictEqual(result.delivery_confirmation, 'uncertain');
      assert.strictEqual(result.items[0].text, 'payload survived confirmation loss');
      assert.strictEqual(store.get(key).pendingFeedback.length, 0);
    } finally {
      proxy.closeAllConnections?.();
      await new Promise(resolve => proxy.close(resolve));
      await canvas.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  console.log(`Passed: ${passed}, Failed: ${failed}`);
  process.exitCode = failed ? 1 : 0;
})();
