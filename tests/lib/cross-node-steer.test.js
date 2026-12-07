'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer, NodeAgent } = require('../../scripts/lib/cross-node-steer');

test('explicit opt-in required before allocating a hub or node', () => {
  assert.throws(() => createServer({ enabled: false }), /disabled/);
  assert.throws(() => new NodeAgent({ enabled: false }), /disabled/);
});

test('heartbeat after expiry restores reachability but cannot restore admission', async t => {
  let time = 1;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const hub = createServer({ enabled: true, stateDir, timeoutMs: 10, now: () => time });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const client = new NodeAgent({ enabled: true, url: 'http://127.0.0.1:' + hub.address().port, node_id: 'one' });
  await client.register();
  const agents = [{ agentId: 'task', files: [{ path: 'x.js' }] }];
  await client.publish(agents);
  assert.equal((await client.write('task', {})).admitted, true);
  time += 11;
  assert.equal((await client.write('task', {})).admitted, false);
  assert.equal((await client.heartbeat()).needs_registration, true);
  assert.equal((await client.publish(agents)).ok, false);
  const old = client.node_epoch;
  await client.register();
  assert.ok(client.node_epoch > old);
  assert.equal((await client.write('task', {})).admitted, false);
  await client.publish(agents);
  assert.equal((await client.write('task', {})).admitted, true);
});

test('HTTP boundary rejects browser origins, untyped payloads and malformed JSON', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-http-'));
  const hub = createServer({ enabled: true, stateDir });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => hub.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + hub.address().port + '/register';
  for (const [headers, body, status] of [
    [{ origin: 'https://example.invalid', 'content-type': 'application/json' }, '{}', 415],
    [{}, '{}', 415], [{ 'content-type': 'application/json' }, '{', 400]
  ]) {
    assert.equal((await fetch(url, { method: 'POST', headers, body })).status, status);
  }
});

test('a failed sink retries only the newest message and addresses an existing local session', async () => {
  let fail = true;
  const delivered = [];
  const node = new NodeAgent({ enabled: true, node_id: 'a', url: 'http://localhost',
    sendMessage(m) {
      assert.equal(m.fromSession, m.toSession);
      if (m.toSession === 'one' && fail) throw Error('sink unavailable');
      delivered.push(m.toSession);
    }
  });
  node.node_epoch = 4;
  const message = { node_id: 'a', node_epoch: 4, advisory_epoch: 8, session: 'one', command: 'YIELD', pair: 'p' };
  node.request = async () => ({ ok: true, advisories: [message, { ...message, session: 'two', pair: 'q' }] });
  assert.equal((await node.heartbeat()).delivery_failures, 1);
  assert.equal(node.apply({ ...message, advisory_epoch: 7 }), false);
  fail = false;
  assert.equal((await node.heartbeat()).delivery_failures, 0);
  assert.deepEqual(delivered, ['two', 'one']);
});

test('poll loop rejoins a restarted hub and yields the ID to a newer process', async t => {
  const { runNode } = require('../../scripts/lib/cross-node-steer/poll');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-generation-'));
  const options = { enabled: true, stateDir };
  let server = createServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const nodeOptions = { enabled: true, node_id: 'a', url: 'http://127.0.0.1:' + port };
  const node = new NodeAgent(nodeOptions);
  const retired = new NodeAgent(nodeOptions);
  await retired.register();
  const first = await node.register();
  await new Promise(resolve => server.close(resolve));
  server = createServer(options);
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  await assert.rejects(runNode(retired, () => [], { onError: assert.fail }), /stale incarnation/);
  const controller = new AbortController();
  await runNode(node, () => { controller.abort(); return []; }, { signal: controller.signal, onError: assert.fail });
  assert.ok(node.node_epoch > first.node_epoch);
  assert.equal(node.seq, 1);
  const successor = new NodeAgent(nodeOptions);
  const second = await successor.register();
  const late = await node.register({ if_epoch: node.node_epoch, if_generation: second.generation });
  assert.equal(late.ok, false);
  await assert.rejects(runNode(node, () => [], { onError: assert.fail }), /stale incarnation/);
  assert.ok((await successor.heartbeat()).ok);
});

test('write fence considers every pair even when the requester holds for one peer', t => {
  const { Hub } = require('../../scripts/lib/cross-node-steer/hub');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-vector-'));
  const hub = new Hub({ stateDir });
  t.after(() => {
    hub.db.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const send = (op, node, fields) => hub.request(op, { ...node, ...fields });
  const register = node_id => ({ node_id, ...hub.request('register', { node_id }) });
  const one = register('node-a');
  const two = register('node-b');
  const task = (agentId, day) => ({ agentId, startedAt: '2026-01-0' + day, files: [{ path: 'x.js' }] });
  assert.ok(send('publish', one, { seq: 1, agents: [task('shared', 2)] }).ok);
  assert.ok(send('publish', two, { seq: 1, agents: [task('shared', 1), task('another', 3)] }).ok);
  const messages = send('heartbeat', one).advisories;
  assert.deepEqual(messages.map(a => a.command).sort(), ['HOLD', 'YIELD']);
  const epochs = Object.fromEntries(messages.map(a => [a.pair, a.advisory_epoch]));
  const hold = messages.find(a => a.command === 'HOLD');
  assert.equal(send('write', one, { session: 'shared', epochs: { [hold.pair]: hold.advisory_epoch } }).admitted, false);
  assert.equal(send('write', one, { session: 'shared', epochs }).admitted, false);
  const winner = send('heartbeat', two).advisories.find(a => a.session === 'shared');
  assert.equal(send('write', two, { session: 'shared', epochs: { [winner.pair]: winner.advisory_epoch } }).admitted, true);
});
