'use strict';

const { NodeAgent } = require('../lib/cross-node-steer');

const messages = [];
const agent = new NodeAgent({
  url: process.argv[2], node_id: process.argv[3], enabled: true,
  sendMessage(message) { messages.push(message); }
});

process.on('message', async ({ method, args }) => {
  try {
    const result = await agent[method](...args);
    process.send({ result, node_epoch: agent.node_epoch, seq: agent.seq, messages: messages.splice(0) });
  } catch (error) {
    process.send({ error: error.message });
  }
});
