'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const plan = require('../../scripts/cross-node-steer/bench-scenarios.json');
const { runBenchmark } = require('../../scripts/cross-node-steer/bench-two-node');

test('two node processes converge, reject stale writes and recover after restart', async () => {
  const report = await runBenchmark({ ...plan, repetitions: 1 }, plan.seed);
  assert.deepEqual(report.totals, {
    rejoined: 1, converged: 1, disjoint: 1, importLinked: 1, restarted: 1,
    rejectedWrites: report.rounds[0].writes.filter(write => !write.expected).length,
    staleWritesAdmitted: 0
  });
});
