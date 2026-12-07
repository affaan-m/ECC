'use strict';

const http = require('node:http');
const { Hub } = require('./hub');
const { id, positive } = require('./validate');
const { createEccMessageSink } = require('../control-pane/message-sink');

function optIn(options) {
  if (!(options.enabled ?? (process.env.ECC_CROSS_NODE_STEER === '1'))) throw new Error('cross-node steering disabled');
}

function createServer(options = {}) {
  optIn(options);
  const hub = new Hub(options);
  const routes = new Set(['/register', '/heartbeat', '/publish', '/write']);
  const server = http.createServer({ requestTimeout: 10000 }, async (request, response) => {
    const send = (status, body) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (request.method !== 'POST' || !routes.has(request.url)) return send(404, { ok: false });
    if (request.headers.origin || request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      return send(415, { ok: false });
    }
    let body;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 262144) return send(413, { ok: false });
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(400, { ok: false });
    }
    try {
      const result = hub.request(request.url.slice(1), body);
      send(result.ok ? 200 : 409, result);
    } catch {
      send(503, { ok: false, admitted: false, reason: 'hub unavailable' });
    }
  });
  server.once('close', () => hub.db.close());
  return server;
}

const kinds = {
  HOLD: 'proximity_hold', YIELD: 'proximity_steer', TRANSMIT: 'proximity_transmit', CLEAR: 'proximity_transmit'
};

class NodeAgent {
  constructor(options = {}) {
    optIn(options);
    this.url = new URL(options.url);
    if (!['http:', 'https:'].includes(this.url.protocol) || !id(options.node_id)) throw new Error('invalid node configuration');
    this.node_id = options.node_id;
    this.sendMessage = options.sendMessage || createEccMessageSink();
    this.seen = new Map();
    this.delivered = new Map();
    this.seq = 0;
  }

  async request(op, body) {
    const response = await fetch(new URL('/' + op, this.url), {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
    });
    return response.json();
  }

  envelope() {
    return { node_id: this.node_id, node_epoch: this.node_epoch };
  }

  async register(condition = {}) {
    const reply = await this.request('register', { ...condition, node_id: this.node_id });
    if (reply.ok && positive(reply.node_epoch) && reply.node_epoch > (this.node_epoch || 0)) {
      this.node_epoch = reply.node_epoch;
      this.seq = 0;
      this.seen.clear();
      this.delivered.clear();
    }
    return reply;
  }

  publish(agents) {
    return this.request('publish', { ...this.envelope(), seq: ++this.seq, agents });
  }

  apply(message) {
    if (!message || message.node_id !== this.node_id || !positive(this.node_epoch) ||
      message.node_epoch !== this.node_epoch || !positive(message.advisory_epoch) ||
      !id(message.session) || typeof message.pair !== 'string' || !Object.hasOwn(kinds, message.command)) return false;
    const key = JSON.stringify([message.session, message.pair]);
    if (message.advisory_epoch < (this.seen.get(key) || 0) ||
      message.advisory_epoch === this.delivered.get(key)) return false;
    this.seen.set(key, message.advisory_epoch);
    this.sendMessage({
      fromSession: message.session, toSession: message.session, msgType: kinds[message.command],
      content: message.command + ' for cross-node session pair ' + message.pair + ' (epoch ' + message.advisory_epoch + ')'
    });
    this.delivered.set(key, message.advisory_epoch);
    return true;
  }

  async heartbeat() {
    const reply = await this.request('heartbeat', this.envelope());
    if (reply.ok) {
      let failed = 0;
      for (const message of reply.advisories) {
        try { this.apply(message); } catch { failed++; }
      }
      return { ...reply, delivery_failures: failed };
    }
    return reply;
  }

  write(session, epochs) {
    return this.request('write', { ...this.envelope(), session, epochs });
  }
}

module.exports = { NodeAgent, createServer };
