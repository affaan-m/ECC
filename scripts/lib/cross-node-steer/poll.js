'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { sessionsToAgents } = require('../control-pane/proximity');

// Run one request at a time. A replaced process must retire instead of
// repeatedly taking the stable node ID back from its successor.
async function runNode(agent, loadSessions, { intervalMs = 3000, signal, onError = console.error } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new Error('invalid heartbeat interval');
  while (!signal?.aborted) {
    let retired = false;
    try {
      if (!agent.node_epoch) {
        const reply = await agent.register();
        if (!reply.ok) throw new Error('registration failed');
      }
      const hb = await agent.heartbeat();
      if (hb.reason === 'unknown node' || hb.needs_registration) {
        const expected = hb.needs_registration ? agent.node_epoch : null;
        const rejoin = await agent.register({ if_epoch: expected, if_generation: hb.generation });
        if (!rejoin.ok) throw new Error('rejoin refused');
      } else if (!hb.ok) {
        retired = hb.reason === 'stale incarnation';
        throw new Error('heartbeat refused: ' + hb.reason);
      }
      if (hb.delivery_failures) onError('local advisory deliveries failed: ' + hb.delivery_failures);
      const publication = await agent.publish(sessionsToAgents(await loadSessions()));
      if (!publication.ok) throw new Error('publication refused: ' + publication.reason);
    } catch (error) {
      if (retired) throw error;
      onError(error.message);
    }
    try {
      await delay(intervalMs, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
}

module.exports = { runNode };
