'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('../lib/cross-node-steer');
const { buildDependencyGraphFromSources } = require('../lib/agent-proximity/graph');
const defaults = require('./bench-scenarios.json');

const reports = path.resolve(__dirname, '../../reports/cross-node-steer');

function nodeProcess(url, id) {
  const child = fork(path.join(__dirname, 'bench-worker.js'), [url, id], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const exited = once(child, 'exit');
  return {
    id,
    async call(method, ...args) {
      const controller = new AbortController();
      const signal = controller.signal;
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const response = once(child, 'message', { signal });
        const stopped = once(child, 'exit', { signal }).then(() => { throw Error('node exited'); });
        child.send({ method, args });
        const [reply] = await Promise.race([response, stopped]);
        if (reply.error) throw Error(reply.error);
        return reply;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
    async close() {
      child.kill();
      await exited;
    }
  };
}

async function listen(options, port = 0) {
  const server = createServer(options);
  const ready = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await ready;
  return server;
}

function stop(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function agent(id, file, start, size, holder) {
  return [{
    agentId: id, label: id, startedAt: holder ? '2026-01-01' : '2026-01-02',
    files: [{ path: file, lines: [[start, start + size - 1]], weight: 1 }]
  }];
}

async function exercise(plan, line, holderIndex, options, clock, report) {
  let server = await listen(options);
  const port = server.address().port;
  const url = 'http://127.0.0.1:' + port;
  const workers = [nodeProcess(url, 'mini-a'), nodeProcess(url, 'mini-b')];
  const holder = workers[holderIndex];
  const yielder = workers[1 - holderIndex];
  async function publish(worker, start, file = 'src/shared.js') {
    const agents = agent(worker.id, file, start, plan.rangeLength, worker === holder);
    const reply = await worker.call('publish', agents);
    assert.equal(reply.result.ok, true);
    return reply.seq;
  }
  async function poll(worker, command) {
    const { result, messages } = await worker.call('heartbeat');
    assert.equal(result.up, true);
    assert.equal(messages.length, command ? 1 : 0, worker.id + ' expected ' + command);
    if (!command) return;
    assert.equal(messages[0].toSession, worker.id);
    const advisory = result.advisories.find(entry => entry.session === worker.id && entry.command === command);
    assert.ok(advisory, command);
    assert.equal(messages[0].msgType, {
      TRANSMIT: 'proximity_transmit', YIELD: 'proximity_steer', HOLD: 'proximity_hold'
    }[command]);
    report.deliveries.push([worker.id, command, advisory.advisory_epoch]);
    return advisory;
  }
  async function write(name, worker, nodeEpoch, epochs, expected) {
    const body = { node_id: worker.id, node_epoch: nodeEpoch, session: worker.id, epochs };
    const { result } = worker.currentEpoch === nodeEpoch
      ? await worker.call('write', worker.id, epochs)
      : await worker.call('request', 'write', body);
    assert.equal(result.admitted, expected, name + ' ' + JSON.stringify(result));
    report.writes.push({ name, expected, admitted: result.admitted, reason: result.reason ?? null });
  }
  try {
    const registrations = new Map();
    for (const worker of workers) {
      const { node_epoch } = await worker.call('register');
      registrations.set(worker.id, node_epoch);
      worker.currentEpoch = node_epoch;
    }
    const old = registrations.get(yielder.id);
    const initial = registrations.get(holder.id);
    await publish(holder, line);
    await publish(yielder, line + plan.disjointOffset);
    for (const worker of workers) await poll(worker);
    report.disjoint = true;
    const oldSeq = await publish(yielder, line + plan.approachOffset);
    const ta = await poll(holder, 'TRANSMIT');
    await poll(yielder, 'TRANSMIT');
    await publish(yielder, line);
    const ra = await poll(holder, 'HOLD');
    const yieldRA = await poll(yielder, 'YIELD');
    assert.equal(ra.advisory_epoch, yieldRA.advisory_epoch);
    assert.equal(ra.pair, ta.pair);
    assert.ok(ra.advisory_epoch > ta.advisory_epoch);
    const current = { [ra.pair]: ra.advisory_epoch };
    report.converged = true;

    for (const stale of [ra, ta]) {
      const replay = await holder.call('apply', stale);
      assert.equal(replay.result, false);
      assert.equal(replay.messages.length, 0);
    }
    for (const seq of [oldSeq + 1, oldSeq]) {
      const replay = await yielder.call('request', 'publish', {
        node_id: yielder.id, node_epoch: old, seq,
        agents: agent(yielder.id, 'other.js', line, plan.rangeLength, false)
      });
      assert.equal(replay.result.ok, false);
    }
    await poll(holder);
    await poll(yielder);
    await write('holder', holder, initial, current, true);
    await write('active-yielder', yielder, old, current, false);
    await write('old-advisory', holder, initial, { [ra.pair]: ta.advisory_epoch }, false);

    // Stagger heartbeats so only the yielder loses its lease.
    clock.ms += Math.ceil(plan.leaseMs * 0.6);
    await poll(holder);
    clock.ms += Math.ceil(plan.leaseMs * 0.6);
    await write('down', yielder, old, current, false);
    const wake = await yielder.call('heartbeat');
    assert.ok(wake.result.up && wake.result.needs_registration);
    await write('heartbeat-without-registration', yielder, old, current, false);
    const { node_epoch: fresh } = await yielder.call('register');
    assert.ok(fresh > old);
    yielder.currentEpoch = fresh;
    await write('before-republication', yielder, fresh, {}, false);
    await publish(yielder, line);
    assert.equal((await yielder.call('apply', yieldRA)).result, false);
    const freshRA = await poll(yielder, 'YIELD');
    const freshEpochs = { [freshRA.pair]: freshRA.advisory_epoch };
    await write('retired-incarnation', yielder, old, freshEpochs, false);
    await write('after-rejoin-holder', holder, initial, freshEpochs, true);
    report.rejoined = true;

    // Leave the collision before creating a dependency-only collision.
    await publish(holder, line, 'client/use.js');
    await yielder.call('heartbeat');
    await holder.call('heartbeat');
    await publish(yielder, line, 'lib/service.js');
    const linked = await poll(holder, 'HOLD');
    await poll(yielder, 'YIELD');
    report.importLinked = true;
    await stop(server);
    server = null;
    server = await listen(options, port);
    await write('restart-old-node', holder, initial, { [linked.pair]: linked.advisory_epoch }, false);
    const next = await holder.call('register');
    assert.ok(next.node_epoch > initial);
    holder.currentEpoch = next.node_epoch;
    await write('restart-unpublished', holder, next.node_epoch, {}, false);
    await publish(holder, line);
    await write('restart-republished', holder, next.node_epoch, {}, true);
    report.restarted = true;
    report.incarnations = [old, fresh, initial, next.node_epoch];
  } finally {
    await Promise.all(workers.map(worker => worker.close()));
    if (server) await stop(server);
  }
}

async function runBenchmark(plan, seed) {
  assert.deepEqual(plan.stages, defaults.stages);
  assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
  for (const key of ['repetitions', 'rangeLength', 'leaseMs', 'disjointOffset', 'approachOffset']) {
    assert.ok(Number.isSafeInteger(plan[key]) && plan[key] > 0, key);
  }
  assert.ok(plan.repetitions <= 1000);
  let random = seed;
  const rounds = [];
  fs.mkdirSync(reports, { recursive: true });
  for (let i = 0; i < plan.repetitions; i++) {
    random = (Math.imul(1664525, random) + 1013904223) >>> 0;
    const round = { line: 1 + random % 10000, holderIndex: random >>> 31, deliveries: [], writes: [] };
    const stateDir = fs.mkdtempSync(path.join(reports, '.bench-'));
    const clock = { ms: 10000 };
    const options = {
      enabled: true, stateDir, timeoutMs: plan.leaseMs, now: () => clock.ms,
      graph: buildDependencyGraphFromSources({
        'client/use.js': "module.exports = require('../lib/service');",
        'lib/service.js': 'module.exports = 1;'
      })
    };
    try {
      await exercise(plan, round.line, round.holderIndex, options, clock, round);
      rounds.push(round);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
  const totals = {};
  for (const key of ['rejoined', 'converged', 'disjoint', 'importLinked', 'restarted']) {
    totals[key] = rounds.filter(round => round[key]).length;
  }
  const rejected = rounds.flatMap(round => round.writes).filter(write => !write.expected);
  totals.rejectedWrites = rejected.filter(write => !write.admitted).length;
  totals.staleWritesAdmitted = rejected.filter(write => write.admitted).length;
  return { seed, stages: plan.stages, totals, rounds };
}

if (require.main === module) {
  const args = require('node:util').parseArgs({ options: {
    scenarios: { type: 'string' }, seed: { type: 'string' }
  } }).values;
  const plan = args.scenarios ? JSON.parse(fs.readFileSync(args.scenarios, 'utf8')) : defaults;
  runBenchmark(plan, Number(args.seed ?? plan.seed)).then(report => {
    fs.writeFileSync(path.join(reports, 'two-node.json'), JSON.stringify(report) + '\n');
    console.log(JSON.stringify(report.totals));
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { runBenchmark };
