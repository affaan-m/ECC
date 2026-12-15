'use strict';

/**
 * ecc msg operations. Each function takes the bus directory and plain options,
 * writes through store.appendRecords (so every check runs under the lock), and
 * returns plain data. The CLI in scripts/msg.js turns that into output.
 */

const crypto = require('crypto');
const store = require('./store');
const model = require('./model');
const { BusError, EXIT } = require('./result');
const { checkOutbound, checkMeta, limitsFromEnv, wrapForAgent, DELIVERY_NOTE, META_LIMITS } = require('./safety');

const { HUMAN_ID, KINDS } = model;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/i;

function load(busDir) {
  const { records, warnings } = store.readLog(busDir);
  return { m: model.project(records), warnings };
}

function newAgentId() {
  return `a-${crypto.randomBytes(3).toString('hex')}`;
}

// ---------------------------------------------------------------- identity

function register(busDir, { name, role = 'agent', harness = 'unknown', worktree, session = null, title, objective }) {
  if (!name || !NAME_PATTERN.test(name) || name === HUMAN_ID || name.startsWith('role:')) {
    throw new BusError('bad_name', 'name must be 1-40 letters, digits, dot, dash or underscore, and not "human"', { exit: EXIT.USAGE });
  }
  const meta = cleanMeta({ title, objective });
  const agent = { id: newAgentId(), name, role, harness, worktree, session, ...meta };
  store.appendRecords(busDir, () => [{ type: 'agent', agent }]);
  return agent;
}

function cleanMeta(fields) {
  const out = {};
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value === null || !String(value).trim()) { out[field] = null; continue; }
    out[field] = checkMeta(field, String(value).replace(/\s+/g, ' ').trim());
  }
  return out;
}

/**
 * Set what an agent is for and what it is doing now. title is a few words a
 * person scans in a list, objective is the full sentence, activity is a live
 * status line. Pass null to clear a field. source records who chose the title
 * (agent, or prompt when it was derived from the agent's first prompt).
 */
function setAgentMeta(busDir, id, fields, { source = 'agent' } = {}) {
  const meta = cleanMeta(fields);
  if (!Object.keys(meta).length) {
    throw new BusError('usage', 'nothing to set: pass --title, --objective or an activity', { exit: EXIT.USAGE });
  }
  let agent;
  store.appendRecords(busDir, records => {
    const m = model.project(records);
    agent = m.agents.get(id);
    if (!agent || agent.id === HUMAN_ID) throw new BusError('unknown_agent', `no registered agent ${id}`, { exit: EXIT.NOT_FOUND });
    return [{ type: 'agent_meta', id, ...meta, ...(meta.title ? { source } : {}) }];
  });
  return { ...agent, ...meta };
}

const FILLER = /^(?:(?:hey|hi|hello|ok(?:ay)?|so|now|please|pls|then|also|and|alright)[\s,!.]+)+/i;
const ASK = /^(?:(?:can|could|would|will) you|i (?:want|need|would like) (?:you )?to|i(?:'d| would) like (?:you )?to|let'?s|we (?:need|should|must) to?|go ahead and|help me(?: to)?|try to|make sure to)(?:\s+|$)/i;

/**
 * A short title from an agent's first prompt, with no model call: the first
 * sentence, leading pleasantries and request phrasing removed, cut to a few
 * words. The agent can replace it with `ecc agent set --title`.
 */
function titleFromPrompt(prompt, { maxWords = 7, maxChars = META_LIMITS.title } = {}) {
  if (!prompt) return null;
  // A title needs only the opening; cutting first keeps every pass below linear in practice.
  const text = String(prompt).slice(0, 2000)
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ') // drop tagged blocks (pasted content, reminders)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.startsWith('/')) return null;
  // The first sentence that still has two words once greetings and request phrasing are gone.
  let words = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    let clean = sentence.replace(/[.!?]+$/, '').trim();
    for (let i = 0; i < 3; i++) clean = clean.replace(FILLER, '').replace(ASK, '');
    words = clean.split(' ').filter(Boolean);
    if (words.length >= 2) break;
  }
  if (!words.length || words[0].startsWith('<')) return null; // markup is not an objective
  let title = words.slice(0, maxWords).join(' ').replace(/[,;:\-–—]+$/, '');
  if (title.length > maxChars) title = `${title.slice(0, maxChars - 1).replace(/\s+\S*$/, '')}…`;
  else if (words.length > maxWords) title = `${title}…`;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

function endAgent(busDir, id) {
  store.appendRecords(busDir, () => [{ type: 'agent_end', id }]);
}

/**
 * Who is calling. Order: an explicit --as, ECC_AGENT_ID, a registration whose
 * harness session id matches (hooks know their session), the only active
 * agent registered in this worktree, then the person at an interactive terminal.
 */
function resolveIdentity(m, { as, env = process.env, session, worktree, interactive }) {
  const explicit = as || (env.ECC_AGENT_ID && env.ECC_AGENT_ID.trim());
  if (explicit) {
    const agent = model.findAgent(m, explicit);
    if (!agent) {
      throw new BusError('unknown_agent', `no registered agent "${explicit}"`, {
        exit: EXIT.NOT_FOUND,
        next: [`ecc agent register --name ${NAME_PATTERN.test(explicit) ? explicit : '<name>'}`],
      });
    }
    return agent;
  }
  const active = [...m.agents.values()].filter(a => a.active && a.id !== HUMAN_ID);
  if (session) {
    const bySession = active.filter(a => a.session === session);
    if (bySession.length) return bySession[bySession.length - 1];
  }
  const here = active.filter(a => a.worktree && a.worktree === worktree);
  if (here.length === 1) return here[0];
  if (interactive) return m.agents.get(HUMAN_ID);
  throw new BusError('no_identity', here.length > 1
    ? `${here.length} agents are registered in this worktree; say which with ECC_AGENT_ID or --as`
    : 'this process has no agent identity', {
    exit: EXIT.USAGE,
    next: ['ecc agent register --name <name> --role <role>', 'export ECC_AGENT_ID=<id>'],
  });
}

// ---------------------------------------------------------------- send

function resolveRecipients(m, to, senderId) {
  if (to.startsWith('role:')) {
    const role = to.slice(5);
    const ids = [...m.agents.values()].filter(a => a.active && a.role === role && a.id !== senderId).map(a => a.id);
    if (!ids.length) throw new BusError('no_recipient', `no active agent has role "${role}"`, { exit: EXIT.NOT_FOUND, next: ['ecc agent list'] });
    return ids;
  }
  const agent = model.findAgent(m, to);
  if (!agent || !agent.active) {
    throw new BusError('no_recipient', `no active agent named "${to}"`, { exit: EXIT.NOT_FOUND, next: ['ecc agent list'] });
  }
  if (agent.id === senderId) throw new BusError('self_message', 'an agent cannot message itself', { exit: EXIT.USAGE });
  return [agent.id];
}

function resolveThread(m, { replyTo, thread }) {
  if (replyTo) {
    const parent = m.messages.get(replyTo);
    if (!parent) throw new BusError('not_found', `no message ${replyTo}`, { exit: EXIT.NOT_FOUND });
    return { parent, threadId: parent.thread };
  }
  if (thread) {
    if (!m.threads.has(thread)) throw new BusError('not_found', `no thread ${thread}`, { exit: EXIT.NOT_FOUND });
    return { parent: null, threadId: thread };
  }
  return { parent: null, threadId: null };
}

function summarize(msg, m) {
  return {
    id: msg.id,
    seq: msg.seq,
    from: model.agentLabel(m, msg.from),
    kind: msg.kind,
    preview: msg.body.length > 160 ? `${msg.body.slice(0, 160)}…` : msg.body,
  };
}

/**
 * The thread position a sender is known to have seen: what lastSeenSeq records,
 * and at least the message it is replying to (naming it proves it was read).
 */
function defaultBase(m, senderId, threadId, parent) {
  return Math.max(model.lastSeenSeq(m, senderId, threadId), parent ? parent.seq : 0);
}

/** Decide whether a new message must be held: stale perception, a loop, or recipient policy. */
function holdDecision(m, { sender, recipients, threadId, base, parent, limits }) {
  if (sender.id === HUMAN_ID) return null; // the person is the authority; never hold them
  if (threadId) {
    const effectiveBase = base !== undefined ? base : defaultBase(m, sender.id, threadId, parent);
    const newer = model.newerThan(m, threadId, effectiveBase, sender.id);
    if (newer.length) {
      return {
        reason: 'stale',
        detail: `thread ${threadId} moved on since you last looked (seq ${effectiveBase})`,
        delta: newer.map(msg => summarize(msg, m)),
      };
    }
    if (recipients.length === 1 && model.trailingPairRun(m, threadId, sender.id, recipients[0]) + 1 > limits.loopRun) {
      return { reason: 'loop', detail: `more than ${limits.loopRun} agent-only messages in a row between the same pair`, delta: [] };
    }
  }
  const held = recipients.filter(r => model.policyFor(m, r, sender.id) === 'hold');
  if (held.length) return { reason: 'policy', detail: `${held.map(r => model.agentLabel(m, r)).join(', ')} hold messages from ${sender.name}`, delta: [] };
  return null;
}

function checkPolicyAndRate(m, sender, recipients, limits) {
  const refused = recipients.filter(r => model.policyFor(m, r, sender.id) === 'refuse');
  if (refused.length) {
    throw new BusError('refused', `${refused.map(r => model.agentLabel(m, r)).join(', ')} refuses messages from ${sender.name}`, { exit: EXIT.HELD });
  }
  if (sender.id === HUMAN_ID) return;
  const since = Date.now() - limits.rateWindowMs;
  const recent = [...m.messages.values()].filter(x => x.from === sender.id && Date.parse(x.at) >= since).length;
  if (recent >= limits.ratePerWindow) {
    throw new BusError('rate_limited', `${sender.name} sent ${recent} messages in the last ${limits.rateWindowMs / 60000} minutes`, {
      exit: EXIT.HELD,
      retryable: true,
    });
  }
}

/**
 * Send a message. Returns { message, hold, duplicate }. A held message is
 * stored (it is a proposal, not lost work) and the caller exits with HELD.
 */
function send(busDir, opts) {
  const { from, to, kind, body, refs = [], replyTo, thread, base, key, revises, env = process.env } = opts;
  if (!KINDS.includes(kind)) {
    throw new BusError('bad_kind', `kind must be one of ${KINDS.join(', ')}`, { exit: EXIT.USAGE });
  }
  const limits = limitsFromEnv(env);
  checkOutbound({ body, refs }, limits);

  const { extra } = store.appendRecords(busDir, records => {
    const m = model.project(records);
    const sender = m.agents.get(from);
    if (!sender || !sender.active) throw new BusError('unknown_agent', `sender ${from} is not an active agent`, { exit: EXIT.NOT_FOUND });

    if (key) {
      const dup = [...m.messages.values()].find(x => x.key === key && x.from === sender.id);
      if (dup) return { records: [], extra: { message: dup, hold: dup.hold, duplicate: true } };
    }

    const { parent, threadId } = resolveThread(m, { replyTo, thread });
    const target = to || (parent && parent.from);
    if (!target) throw new BusError('no_recipient', 'say who the message is for with --to', { exit: EXIT.USAGE });
    const recipients = resolveRecipients(m, target, sender.id);
    checkPolicyAndRate(m, sender, recipients, limits);

    const out = [];
    if (revises) {
      const old = m.messages.get(revises);
      if (!old || old.from !== sender.id) throw new BusError('not_found', `no message ${revises} from ${sender.name} to revise`, { exit: EXIT.NOT_FOUND });
      out.push({ type: 'state', id: old.id, state: 'superseded', by: sender.id });
    }

    const seq = m.lastSeq + out.length + 1;
    const msg = {
      id: `m-${seq}`,
      thread: threadId || `t-${seq}`,
      from: sender.id,
      to: target,
      recipients,
      kind,
      body,
      refs,
      reply_to: parent ? parent.id : null,
      base: threadId ? (base !== undefined ? base : defaultBase(m, sender.id, threadId, parent)) : null,
      key: key || null,
    };
    // A revision answers the stale delta it was written against, so it is checked
    // after the superseded message is set aside.
    const hold = holdDecision(m, { sender, recipients, threadId, parent, base: revises ? m.lastSeq : base, limits });
    out.push({ type: 'message', msg });
    if (hold) {
      out.push({ type: 'state', id: msg.id, state: 'held', by: 'system', reason: hold.reason, delta: hold.delta });
      // The delta is returned to the sender in this call's output, so the sender has now read it.
      for (const d of hold.delta) {
        const seen = m.messages.get(d.id);
        if (seen && seen.recipients.includes(sender.id) && !seen.receipts[sender.id]) {
          out.push({ type: 'state', id: d.id, state: 'delivered', by: sender.id });
        }
      }
    }
    if (parent && parent.recipients.includes(sender.id) && parent.receipts[sender.id] !== 'acked') {
      out.push({ type: 'state', id: parent.id, state: 'acked', by: sender.id });
    }
    return { records: out, extra: { message: { ...msg, seq }, hold, duplicate: false } };
  });
  return extra;
}

// ---------------------------------------------------------------- receive

function markDelivered(busDir, agentId, ids) {
  if (!ids.length) return;
  store.appendRecords(busDir, () => ids.map(id => ({ type: 'state', id, state: 'delivered', by: agentId })));
}

function inbox(busDir, agentId, { unreadOnly = false, peek = false } = {}) {
  const { m } = load(busDir);
  const msgs = model.inboxFor(m, agentId, { unreadOnly });
  if (!peek) markDelivered(busDir, agentId, msgs.filter(x => !x.receipts[agentId]).map(x => x.id));
  return { m, messages: msgs };
}

function requireMessage(m, id) {
  const msg = m.messages.get(id);
  if (!msg) throw new BusError('not_found', `no message ${id}`, { exit: EXIT.NOT_FOUND, next: ['ecc msg log'] });
  return msg;
}

function ack(busDir, agentId, id) {
  const { m } = load(busDir);
  const msg = requireMessage(m, id);
  if (!msg.recipients.includes(agentId)) {
    throw new BusError('not_recipient', `${id} is not addressed to ${model.agentLabel(m, agentId)}`, { exit: EXIT.CONFLICT });
  }
  store.appendRecords(busDir, () => [{ type: 'state', id, state: 'acked', by: agentId }]);
  return msg;
}

/** Open a thread: records what the agent has now seen, so its replies are not stale. */
function openThread(busDir, agentId, ref) {
  const { m } = load(busDir);
  const threadId = m.threads.has(ref) ? ref : (m.messages.get(ref) || {}).thread;
  if (!threadId) throw new BusError('not_found', `no thread or message ${ref}`, { exit: EXIT.NOT_FOUND, next: ['ecc msg log'] });
  const msgs = model.threadMessages(m, threadId);
  if (agentId) {
    const upto = msgs.reduce((max, x) => Math.max(max, x.seq), 0);
    const unread = msgs.filter(x => x.status === 'sent' && x.recipients.includes(agentId) && !x.receipts[agentId]);
    // Opening a thread again with nothing new writes nothing.
    if (!unread.length && (m.seen.get(`${agentId}|${threadId}`) || 0) >= upto) return { m, threadId };
    store.appendRecords(busDir, () => [
      { type: 'seen', agent: agentId, thread: threadId, upto },
      ...unread.map(x => ({ type: 'state', id: x.id, state: 'delivered', by: agentId })),
    ]);
  }
  return { m: load(busDir).m, threadId };
}

// ---------------------------------------------------------------- holds

function setHoldState(busDir, actorId, id, action, { override = false } = {}) {
  let result;
  store.appendRecords(busDir, records => {
    const m = model.project(records);
    const msg = requireMessage(m, id);
    const isHuman = actorId === HUMAN_ID;
    const isSender = msg.from === actorId;
    if (action === 'hold') {
      if (!isHuman) throw new BusError('forbidden', 'only the human can hold a message', { exit: EXIT.HELD });
      if (msg.status !== 'sent') throw new BusError('bad_state', `${id} is ${msg.status}`, { exit: EXIT.CONFLICT });
      result = msg;
      return [{ type: 'state', id, state: 'held', by: actorId, reason: 'human' }];
    }
    if (msg.status !== 'held') throw new BusError('bad_state', `${id} is ${msg.status}, not held`, { exit: EXIT.CONFLICT });
    if (action === 'release') {
      const senderOverride = isSender && override && msg.hold && msg.hold.reason === 'stale';
      if (!isHuman && !senderOverride) {
        throw new BusError('forbidden', msg.hold && msg.hold.reason === 'stale' && isSender
          ? 'releasing your own stale message needs --override; or revise it with --revises'
          : `only the human can release a message held for ${msg.hold ? msg.hold.reason : 'review'}`, {
          exit: EXIT.HELD,
          next: isSender ? [`ecc msg send --revises ${id} --reply-to ${msg.reply_to || '<id>'} --kind ${msg.kind} --body "..."`] : [],
        });
      }
      result = msg;
      return [{ type: 'state', id, state: 'released', by: actorId }];
    }
    if (!isHuman && !isSender) throw new BusError('forbidden', 'only the human or the sender can drop a message', { exit: EXIT.HELD });
    result = msg;
    return [{ type: 'state', id, state: 'dropped', by: actorId }];
  });
  return result;
}

function setPolicy(busDir, agentId, from, action) {
  if (!['accept', 'hold', 'refuse'].includes(action)) {
    throw new BusError('bad_policy', 'policy is accept, hold or refuse', { exit: EXIT.USAGE });
  }
  store.appendRecords(busDir, () => [{ type: 'policy', agent: agentId, from: from || '*', action }]);
}

// ---------------------------------------------------------------- hook delivery

/**
 * Turn-boundary delivery for harness hooks. Returns { context, summary, block }
 * or null when there is nothing to deliver. Each open question blocks a stop
 * at most once (recorded as `nudged`), so the Stop hook cannot loop.
 */
function deliver(busDir, agentId, { event }) {
  const { m } = load(busDir);
  const unread = model.inboxFor(m, agentId, { unreadOnly: true });
  const open = event === 'stop'
    ? model.openQuestionsFor(m, agentId).filter(x => !x.nudged[agentId] && !unread.includes(x))
    : [];
  const deliverNow = unread.concat(open);
  if (!deliverNow.length) return null;

  store.appendRecords(busDir, () => [
    ...unread.map(x => ({ type: 'state', id: x.id, state: 'delivered', by: agentId })),
    ...(event === 'stop'
      ? deliverNow.filter(x => x.kind === 'query' || x.kind === 'conflict').map(x => ({ type: 'state', id: x.id, state: 'nudged', by: agentId }))
      : []),
  ]);

  const blocks = deliverNow.map(x => wrapForAgent(x, {
    from: model.agentLabel(m, x.from),
    to: model.agentLabel(m, agentId),
  }));
  const senders = [...new Set(deliverNow.map(x => model.agentLabel(m, x.from)))];
  const kinds = [...new Set(deliverNow.map(x => x.kind))];
  return {
    messages: deliverNow,
    context: `${blocks.join('\n\n')}\n\n${DELIVERY_NOTE}`,
    summary: `ecc msg: ${deliverNow.length} message${deliverNow.length === 1 ? '' : 's'} from ${senders.join(', ')} (${kinds.join(', ')})`,
    // A Stop hook can only hand text to the agent by blocking, so anything delivered there blocks.
    block: event === 'stop',
  };
}

module.exports = {
  load,
  register,
  setAgentMeta,
  titleFromPrompt,
  endAgent,
  resolveIdentity,
  send,
  inbox,
  ack,
  openThread,
  requireMessage,
  setHoldState,
  setPolicy,
  deliver,
};
