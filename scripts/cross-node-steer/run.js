#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { createServer, NodeAgent } = require('../lib/cross-node-steer');
const { runNode } = require('../lib/cross-node-steer/poll');

async function main([mode, ...args]) {
  if (process.env.ECC_CROSS_NODE_STEER !== '1') throw new Error('cross-node steering disabled');
  if (mode === 'hub') {
    const [stateDir, host = '127.0.0.1', port = '8788', timeout = '15000', graphFile] = args;
    if (!stateDir) throw new Error('hub requires a durable state directory');
    const graph = graphFile ? JSON.parse(fs.readFileSync(graphFile, 'utf8')) : {};
    const server = createServer({ stateDir, graph, timeoutMs: Number(timeout) });
    server.listen(Number(port), host);
    process.once('SIGTERM', () => server.close());
  } else if (mode === 'node') {
    const [url, nodeId, sessionsFile, interval = '3000'] = args;
    if (!sessionsFile) throw new Error('node requires URL, stable node ID and sessions file');
    const node = new NodeAgent({ url, node_id: nodeId });
    const controller = new AbortController();
    process.once('SIGTERM', () => controller.abort());
    await runNode(node, () => JSON.parse(fs.readFileSync(sessionsFile, 'utf8')), {
      intervalMs: Number(interval), signal: controller.signal
    });
  } else throw new Error('expected hub or node');
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
