'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { scanAirspace } = require('../agent-proximity');
const { id, positive, record, validAgents } = require('./validate');

const refused = reason => ({ ok: false, admitted: false, reason });
const identity = (node, session) => JSON.stringify([node, session]);

class Hub {
  constructor({ stateDir, now = () => performance.now(), timeoutMs = 15000, graph = {} }) {
    if (!positive(timeoutMs)) throw new Error('invalid timeoutMs');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(path.join(stateDir, 'epochs.sqlite'));
    this.db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS clock (key INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, owner INTEGER NOT NULL); INSERT OR IGNORE INTO clock VALUES (1,0,0)');
    this.db.exec('CREATE TABLE IF NOT EXISTS incarnations (node TEXT PRIMARY KEY, epoch INTEGER NOT NULL)');
    this.prior = this.db.prepare('SELECT epoch FROM incarnations WHERE node=?');
    this.record = this.db.prepare('INSERT OR REPLACE INTO incarnations VALUES (?,?)');
    this.generation = this.db.prepare('UPDATE clock SET epoch=epoch+1, owner=epoch+1 RETURNING owner').get().owner;
    this.tick = this.db.prepare('UPDATE clock SET epoch=epoch+1 RETURNING epoch');
    this.owner = this.db.prepare('SELECT owner FROM clock WHERE key=1');
    this.nodes = new Map();
    this.pairs = new Map();
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.graph = graph;
  }

  epoch() {
    const epoch = this.tick.get().epoch;
    if (!positive(epoch)) throw new Error('epoch exhausted');
    return epoch;
  }

  request(op, body) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.owner.get().owner === this.generation && !this.failed
        ? this.transition(op, body) : refused('retired hub');
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.failed = true; // Memory and disk may have advanced differently. Require restart.
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  transition(op, body) {
    if (!record(body) || !id(body.node_id)) return refused('invalid node');
    const now = this.now();
    let expired = false;
    for (const n of this.nodes.values()) {
      if (n.up && now - n.last >= this.timeoutMs) {
        Object.assign(n, { up: false, eligible: false, agents: [] });
        expired = true;
      }
    }
    if (expired) this.scan();
    if (op === 'register') {
      const previous = this.prior.get(body.node_id);
      if (body.if_generation !== undefined && (body.if_generation !== this.generation ||
        body.if_epoch !== (previous?.epoch ?? null))) return refused('registration superseded');
      const epoch = this.epoch();
      this.record.run(body.node_id, epoch);
      this.nodes.set(body.node_id, { epoch, last: now, up: true, eligible: true, seq: 0, agents: [] });
      this.scan();
      return { ok: true, node_epoch: epoch, generation: this.generation };
    }
    const node = this.nodes.get(body.node_id);
    if (!node && positive(body.node_epoch) && this.prior.get(body.node_id)?.epoch === body.node_epoch) {
      return { ...refused('unknown node'), generation: this.generation };
    }
    if (!node) return refused('stale incarnation');
    if (node.epoch !== body.node_epoch) return refused('stale incarnation');
    if (op === 'heartbeat') {
      Object.assign(node, { up: true, last: now });
      return { ok: true, up: true, needs_registration: !node.eligible, generation: this.generation, advisories: this.snapshot(body.node_id) };
    }
    if (!node.up || !node.eligible) return refused('registration required');
    if (op === 'publish') {
      if (!positive(body.seq) || body.seq <= node.seq || !validAgents(body.agents)) return refused('invalid publication');
      Object.assign(node, { seq: body.seq, agents: body.agents });
      this.scan();
      return { ok: true };
    }
    if (op === 'write') return this.admit(body, node);
    return refused('unknown operation');
  }

  scan() {
    const agents = [];
    for (const [name, n] of this.nodes) {
      for (const a of n.agents) agents.push({ ...a, agentId: identity(name, a.agentId) });
    }
    const present = new Set(agents.map(a => a.agentId));
    const active = new Set();
    for (const a of scanAirspace(agents, this.graph).advisories) {
      const members = [a.a, a.b].sort();
      if (JSON.parse(a.a)[0] === JSON.parse(a.b)[0]) continue;
      const pair = JSON.stringify(members);
      active.add(pair);
      const old = this.pairs.get(pair);
      if (old?.level === a.level && old.steer === a.steer) continue;
      this.pairs.set(pair, { members, level: a.level, steer: a.steer, epoch: this.epoch() });
    }
    for (const [pair, old] of this.pairs) {
      if (old.members.every(member => !present.has(member))) this.pairs.delete(pair);
      else if (!active.has(pair) && old.level !== 'clear') {
        this.pairs.set(pair, { ...old, level: 'clear', steer: null, epoch: this.epoch() });
      }
    }
  }

  snapshot(name) {
    const node = this.nodes.get(name);
    const messages = [];
    for (const [pair, state] of this.pairs) {
      for (const member of state.members) {
        const [owner, session] = JSON.parse(member);
        if (owner !== name || !node.agents.some(a => a.agentId === session)) continue;
        const command = state.level === 'resolution' ? (member === state.steer ? 'YIELD' : 'HOLD')
          : state.level === 'clear' ? 'CLEAR' : 'TRANSMIT';
        messages.push({ node_id: name, node_epoch: node.epoch, session, pair, advisory_epoch: state.epoch, command });
      }
    }
    return messages;
  }

  admit(body, node) {
    if (!record(body.epochs) || !node.agents.some(a => a.agentId === body.session)) return refused('unpublished session');
    const current = this.snapshot(body.node_id).filter(a => a.session === body.session);
    if (current.length !== Object.keys(body.epochs).length ||
      current.some(a => body.epochs[a.pair] !== a.advisory_epoch)) return refused('stale advisory vector');
    if (current.some(a => a.command === 'YIELD')) return refused('active yielder');
    return { ok: true, admitted: true };
  }
}

module.exports = { Hub };
