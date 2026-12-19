'use strict';

/**
 * Projection of the bus log into agents, messages and threads.
 *
 * Pure functions over the record list from store.readLog(): nothing here
 * writes. Record types:
 *
 *   agent      { agent: { id, name, role, harness, worktree, session, title?, objective? } }
 *   agent_end  { id }
 *   agent_meta { id, title?, objective?, activity?, source? }
 *              what the agent is for (title: a few words, objective: a sentence or two)
 *              and what it is doing now (activity); a null field clears it
 *   message    { msg: ecc.message.v1 fields }
 *   state      { id, state, by, reason?, delta? }
 *              state = delivered | acked | held | released | dropped | superseded | nudged
 *   seen       { agent, thread, upto }   what an agent has looked at in a thread
 *   policy     { agent, from, action }   inbound policy: accept | hold | refuse
 */

const KINDS = Object.freeze(['query', 'response', 'handoff', 'completed', 'conflict']);
const DECISION_KINDS = Object.freeze(['handoff', 'completed', 'conflict']);
const HUMAN_ID = 'human';
const HUMAN = Object.freeze({ id: HUMAN_ID, name: 'human', role: 'human', harness: 'terminal', active: true });

function emptyModel() {
  return {
    agents: new Map([[HUMAN_ID, { ...HUMAN }]]),
    messages: new Map(),
    threads: new Map(),
    seen: new Map(),
    policies: [],
    lastSeq: 0,
  };
}

function applyAgent(model, record) {
  const agent = { ...record.agent, registered_at: record.at, active: true };
  for (const other of model.agents.values()) {
    if (other.id !== HUMAN_ID && other.active && other.name === agent.name) {
      other.active = false;
      other.superseded_by = agent.id;
    }
  }
  model.agents.set(agent.id, agent);
}

function applyAgentMeta(model, record) {
  const agent = model.agents.get(record.id);
  if (!agent || agent.id === HUMAN_ID) return;
  for (const field of ['title', 'objective', 'activity']) {
    if (record[field] !== undefined) agent[field] = record[field];
  }
  if (record.title !== undefined) agent.title_source = record.title ? record.source || 'agent' : null;
  if (record.activity !== undefined) agent.activity_at = record.activity ? record.at : null;
}

function applyMessage(model, record) {
  const msg = {
    ...record.msg,
    seq: record.seq,
    at: record.at,
    status: 'sent',
    hold: null,
    receipts: {},
    nudged: {},
  };
  model.messages.set(msg.id, msg);
  if (!model.threads.has(msg.thread)) model.threads.set(msg.thread, []);
  model.threads.get(msg.thread).push(msg.id);
}

function applyState(model, record) {
  const msg = model.messages.get(record.id);
  if (!msg) return;
  switch (record.state) {
    case 'delivered':
      if (!msg.receipts[record.by]) msg.receipts[record.by] = 'delivered';
      break;
    case 'acked':
      msg.receipts[record.by] = 'acked';
      break;
    case 'nudged':
      msg.nudged[record.by] = true;
      break;
    case 'held':
      msg.status = 'held';
      msg.hold = { reason: record.reason, delta: record.delta || [], since: record.at };
      break;
    case 'released':
      msg.status = 'sent';
      msg.hold = { ...(msg.hold || {}), released_by: record.by, released_at: record.at };
      break;
    case 'dropped':
    case 'superseded':
      msg.status = record.state;
      msg.closed_by = record.by;
      break;
    default:
      break;
  }
}

function project(records) {
  const model = emptyModel();
  for (const record of records) {
    model.lastSeq = Math.max(model.lastSeq, record.seq || 0);
    switch (record.type) {
      case 'agent': applyAgent(model, record); break;
      case 'agent_meta': applyAgentMeta(model, record); break;
      case 'agent_end': {
        const agent = model.agents.get(record.id);
        if (agent && agent.id !== HUMAN_ID) agent.active = false;
        break;
      }
      case 'message': applyMessage(model, record); break;
      case 'state': applyState(model, record); break;
      case 'seen': {
        const key = `${record.agent}|${record.thread}`;
        model.seen.set(key, Math.max(model.seen.get(key) || 0, record.upto));
        break;
      }
      case 'policy': model.policies.push({ agent: record.agent, from: record.from, action: record.action }); break;
      default: break;
    }
  }
  return model;
}

/** Find an agent by id, or by name among active agents. */
function findAgent(model, ref) {
  if (!ref) return null;
  if (model.agents.has(ref)) return model.agents.get(ref);
  const active = [...model.agents.values()].filter(a => a.active && a.name === ref);
  return active.length ? active[active.length - 1] : null;
}

/** What a person should call the agent: its objective title, else its name. */
function agentTitle(model, id) {
  const agent = model.agents.get(id);
  if (!agent) return id;
  return agent.title || agent.name;
}

function agentLabel(model, id) {
  const agent = model.agents.get(id);
  return agent ? agent.name : id;
}

function isLive(msg) {
  return msg.status === 'sent';
}

function threadMessages(model, threadId) {
  return (model.threads.get(threadId) || []).map(id => model.messages.get(id));
}

/** Messages waiting for this agent. unreadOnly: never delivered; otherwise not yet acked. */
function inboxFor(model, agentId, { unreadOnly = false } = {}) {
  return [...model.messages.values()].filter(msg => {
    if (!isLive(msg) || !msg.recipients.includes(agentId)) return false;
    const receipt = msg.receipts[agentId];
    return unreadOnly ? !receipt : receipt !== 'acked';
  });
}

/**
 * The newest thread position an agent is known to have perceived: its own
 * messages, messages it received, and threads it opened with `ecc msg thread`.
 * Used as the default --base, so stale detection needs no effort from the agent.
 */
function lastSeenSeq(model, agentId, threadId) {
  let seen = model.seen.get(`${agentId}|${threadId}`) || 0;
  for (const msg of threadMessages(model, threadId)) {
    if (msg.from === agentId || msg.receipts[agentId]) seen = Math.max(seen, msg.seq);
  }
  return seen;
}

/**
 * Live messages in the thread after `base` written by someone other than the agent.
 * A held message has reached no one, so it cannot make anyone's view stale, and
 * it must not be shown to its recipients before a person releases it.
 */
function newerThan(model, threadId, base, agentId) {
  return threadMessages(model, threadId).filter(m => m.seq > base && m.from !== agentId && isLive(m));
}

/** Count the trailing run of agent-only messages between one pair in a thread. */
function trailingPairRun(model, threadId, a, b) {
  const pair = new Set([a, b]);
  let run = 0;
  const msgs = threadMessages(model, threadId).filter(m => m.status !== 'dropped' && m.status !== 'superseded');
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.from === HUMAN_ID || m.recipients.includes(HUMAN_ID)) break;
    if (!pair.has(m.from) || !m.recipients.some(r => pair.has(r))) break;
    run++;
  }
  return run;
}

function policyFor(model, recipientId, senderId) {
  const sender = model.agents.get(senderId);
  const candidates = [senderId, sender && sender.name, sender && `role:${sender.role}`, '*'].filter(Boolean);
  for (let i = model.policies.length - 1; i >= 0; i--) {
    const p = model.policies[i];
    if (p.agent === recipientId && candidates.includes(p.from)) return p.action;
  }
  return 'accept';
}

/** Questions and conflicts addressed to the agent that it has not answered or acked. */
function openQuestionsFor(model, agentId) {
  return inboxFor(model, agentId).filter(msg => {
    if (msg.kind !== 'query' && msg.kind !== 'conflict') return false;
    return !threadMessages(model, msg.thread).some(m => m.seq > msg.seq && m.from === agentId);
  });
}

/** Held messages and messages addressed to the human: what the person should look at. */
function needsHuman(model) {
  const held = [...model.messages.values()].filter(m => m.status === 'held');
  const asked = inboxFor(model, HUMAN_ID);
  return { held, asked };
}

/**
 * A one-line, model-free summary of where a thread stands, derived from kinds.
 */
function threadDigest(model, threadId) {
  const msgs = threadMessages(model, threadId).filter(m => m.status !== 'dropped' && m.status !== 'superseded');
  if (!msgs.length) return { state: 'empty', text: 'empty', participants: [] };
  const participants = [...new Set(msgs.flatMap(m => [m.from, ...m.recipients]))];
  const counts = {};
  for (const m of msgs) counts[m.kind] = (counts[m.kind] || 0) + 1;
  // Any later word from a recipient (an answer, a handoff, a completion) settles a question.
  const answered = q => msgs.some(m => m.seq > q.seq && q.recipients.includes(m.from));
  // A held message has not reached anyone yet, so nobody is waiting on it.
  const openQueries = msgs.filter(m => m.kind === 'query' && m.status === 'sent' && !answered(m));
  const openConflicts = msgs.filter(m => m.kind === 'conflict' && m.status === 'sent' && !answered(m));
  const held = msgs.filter(m => m.status === 'held');
  const lastDecision = [...msgs].reverse().find(m => DECISION_KINDS.includes(m.kind));

  let state = 'active';
  const parts = [];
  if (held.length) { state = 'held'; parts.push(`${held.length} held`); }
  if (openConflicts.length) { state = state === 'held' ? state : 'conflict'; parts.push(`${openConflicts.length} conflict open`); }
  if (openQueries.length) {
    if (state === 'active') state = 'waiting';
    parts.push(`waiting on ${[...new Set(openQueries.flatMap(q => q.recipients))].map(id => agentLabel(model, id)).join(', ')}`);
  }
  if (lastDecision && lastDecision.kind === 'completed' && state === 'active') {
    state = 'done';
    parts.push(`completed by ${agentLabel(model, lastDecision.from)}`);
  } else if (lastDecision && lastDecision.kind === 'handoff') {
    parts.push(`handed to ${lastDecision.recipients.map(id => agentLabel(model, id)).join(', ')}`);
  }
  parts.push(`${msgs.length} msg${msgs.length === 1 ? '' : 's'}`);
  return { state, text: parts.join(' · '), participants, counts, last: msgs[msgs.length - 1] };
}

module.exports = {
  KINDS,
  DECISION_KINDS,
  HUMAN_ID,
  project,
  findAgent,
  agentLabel,
  agentTitle,
  threadMessages,
  inboxFor,
  lastSeenSeq,
  newerThan,
  trailingPairRun,
  policyFor,
  openQuestionsFor,
  needsHuman,
  threadDigest,
};
