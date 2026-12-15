'use strict';

/**
 * Terminal and Markdown views of the bus.
 *
 * Every human-facing `ecc msg` command ends by drawing the conversation it
 * touched, so whoever ran it (a person, or a person reading an agent's tool
 * output) sees the thread, not a receipt. Decisions (handoff, completed,
 * conflict) carry a heavy rule and stand out from chatter; each thread has a
 * one-line digest built from message kinds, with no model call.
 *
 * Colour follows NO_COLOR / FORCE_COLOR and whether stdout is a terminal.
 * ECC_ASCII=1 swaps box drawing for plain ASCII.
 */

const model = require('./model');

const KIND_COLOR = { query: 36, response: 34, handoff: 35, completed: 32, conflict: 31 };
const UNICODE = {
  tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│', decision: '┃', dot: '●', arrow: '→', both: '⇄',
  ref: '↳', ell: '…', sent: '→ sent', read: '✓ read', acked: '✓✓ acked', held: '‖ held', dropped: '✗ dropped',
  superseded: '↺ revised', fresh: '◂ new',
};
const ASCII = {
  tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|', decision: '#', dot: '*', arrow: '->', both: '<->',
  ref: '>', ell: '...', sent: '-> sent', read: 'v read', acked: 'vv acked', held: '|| held', dropped: 'x dropped',
  superseded: '~ revised', fresh: '<- new',
};

function makeTheme({ color, ascii, width } = {}) {
  const env = process.env;
  const useColor = color !== undefined ? color
    : (env.FORCE_COLOR && env.FORCE_COLOR !== '0') || (!env.NO_COLOR && Boolean(process.stdout.isTTY));
  const glyphs = (ascii !== undefined ? ascii : env.ECC_ASCII === '1') ? ASCII : UNICODE;
  const cols = width || (process.stdout.isTTY && process.stdout.columns) || 88;
  const paint = (codes, text) => (useColor ? `\x1b[${codes}m${text}\x1b[0m` : text);
  return {
    g: glyphs,
    width: Math.max(48, Math.min(cols, 100)),
    bold: t => paint('1', t),
    dim: t => paint('2', t),
    kind: (kind, t) => paint(`1;${KIND_COLOR[kind] || 37}`, t),
    kindSoft: (kind, t) => paint(String(KIND_COLOR[kind] || 37), t),
    warn: t => paint('33', t),
    good: t => paint('32', t),
    bad: t => paint('31', t),
  };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const visible = s => s.replace(ANSI, '').length;
const padEnd = (s, w) => s + ' '.repeat(Math.max(0, w - visible(s)));

function truncate(s, w, ell) {
  if (s.length <= w) return s;
  return s.slice(0, Math.max(0, w - ell.length)) + ell;
}

function wrap(text, width) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    let line = raw.replace(/\t/g, '  ');
    if (!line) { out.push(''); continue; }
    while (line.length > width) {
      let cut = line.lastIndexOf(' ', width);
      if (cut <= width * 0.4) cut = width;
      out.push(line.slice(0, cut).trimEnd());
      line = line.slice(cut).trimStart();
    }
    out.push(line);
  }
  return out;
}

function clock(iso) {
  const d = new Date(iso);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}

function statusOf(msg) {
  if (msg.status !== 'sent') return msg.status;
  const receipts = msg.recipients.map(r => msg.receipts[r]);
  if (receipts.length && receipts.every(r => r === 'acked')) return 'acked';
  if (receipts.some(Boolean)) return 'read';
  return 'sent';
}

function statusLabel(t, msg) {
  const s = statusOf(msg);
  const label = t.g[s] || s;
  if (s === 'held') return t.warn(`${label}: ${msg.hold && msg.hold.reason}`);
  if (s === 'dropped') return t.bad(label);
  if (s === 'acked') return t.good(label);
  return t.dim(label);
}

function recipientsLabel(m, msg) {
  if (msg.to && msg.to.startsWith('role:')) return msg.to;
  return msg.recipients.map(id => model.agentLabel(m, id)).join(', ');
}

// --------------------------------------------------------------- box

function box(t, title, right, lines) {
  const inner = t.width - 4;
  const g = t.g;
  const head = ` ${title} `;
  const tail = right ? ` ${right} ` : '';
  const fill = Math.max(1, t.width - 3 - visible(head) - visible(tail));
  const top = `${g.tl}${g.h}${head}${g.h.repeat(fill)}${tail}${g.tr}`;
  const body = lines.map(l => `${g.v} ${padEnd(l, inner)} ${g.v}`);
  const bottom = `${g.bl}${g.h.repeat(t.width - 2)}${g.br}`;
  return [top, ...body, bottom].join('\n');
}

/** Lines for one message inside a box: a header row, the wrapped body, refs, and hold detail. */
function messageLines(t, m, msg, { full = false, maxLines = 6, highlight = false } = {}) {
  const inner = t.width - 4;
  const decision = model.DECISION_KINDS.includes(msg.kind);
  const gutter = decision ? t.kind(msg.kind, t.g.decision) : ' ';
  const marker = decision ? t.kind(msg.kind, t.g.decision) : t.kindSoft(msg.kind, t.g.dot);
  const from = model.agentLabel(m, msg.from);
  const left = `${marker} ${t.bold(msg.id)}  ${t.dim(clock(msg.at))}  ${from} ${t.g.arrow} ${recipientsLabel(m, msg)}`;
  const right = `${t.kind(msg.kind, msg.kind.toUpperCase())}  ${statusLabel(t, msg)}${highlight ? `  ${t.bold(t.g.fresh)}` : ''}`;
  const gap = Math.max(2, inner - visible(left) - visible(right));
  const lines = [left + ' '.repeat(gap) + right];

  let body = wrap(msg.body, inner - 2);
  if (!full && body.length > maxLines) {
    const more = body.length - maxLines;
    body = body.slice(0, maxLines).concat(t.dim(`${t.g.ell} +${more} more line${more === 1 ? '' : 's'} (ecc msg show ${msg.id})`));
  }
  for (const line of body) lines.push(`${gutter} ${line}`);
  for (const ref of msg.refs || []) lines.push(`${gutter} ${t.dim(`${t.g.ref} ${truncate(ref, inner - 4, t.g.ell)}`)}`);
  if (msg.status === 'held' && msg.hold) {
    lines.push(`${gutter} ${t.warn(`held (${msg.hold.reason})`)}${msg.hold.delta && msg.hold.delta.length ? t.warn(`: ${msg.hold.delta.length} newer message(s) in the thread`) : ''}`);
    for (const d of msg.hold.delta || []) {
      lines.push(`${gutter}   ${t.dim(truncate(`${d.id} ${d.from} ${d.kind}: ${d.preview.replace(/\s+/g, ' ')}`, inner - 4, t.g.ell))}`);
    }
  }
  return lines;
}

function threadTitle(t, m, threadId) {
  const digest = model.threadDigest(m, threadId);
  const people = digest.participants.map(id => model.agentLabel(m, id));
  const who = people.length === 2 ? people.join(` ${t.g.both} `) : people.join(', ');
  return { title: `${t.bold(threadId)} ${t.dim('·')} ${who}`, right: stateText(t, digest), digest };
}

function stateText(t, digest) {
  if (digest.state === 'held' || digest.state === 'conflict') return t.warn(digest.text);
  if (digest.state === 'done') return t.good(digest.text);
  return t.dim(digest.text);
}

/** A thread as a card: the last `limit` messages, the highlighted one marked new. */
function renderThread(m, threadId, { highlight = null, limit = 8, full = false, theme } = {}) {
  const t = theme || makeTheme();
  const msgs = model.threadMessages(m, threadId).filter(x => x.status !== 'superseded' || x.id === highlight);
  const shown = msgs.slice(-limit);
  const lines = [];
  if (msgs.length > shown.length) lines.push(t.dim(`${t.g.ell} ${msgs.length - shown.length} earlier message(s): ecc msg thread ${threadId} --all`));
  shown.forEach((msg, i) => {
    if (i > 0) lines.push('');
    lines.push(...messageLines(t, m, msg, { full, highlight: msg.id === highlight }));
  });
  const { title, right } = threadTitle(t, m, threadId);
  return box(t, title, right, lines);
}

function renderInbox(m, agentId, msgs, { full = false, theme } = {}) {
  const t = theme || makeTheme();
  const name = model.agentLabel(m, agentId);
  if (!msgs.length) return box(t, `${t.bold('inbox')} ${t.dim('·')} ${name}`, t.dim('empty'), [t.dim('No messages waiting.')]);
  const lines = [];
  const byThread = new Map();
  for (const msg of msgs) {
    if (!byThread.has(msg.thread)) byThread.set(msg.thread, []);
    byThread.get(msg.thread).push(msg);
  }
  let first = true;
  for (const [threadId, list] of byThread) {
    if (!first) lines.push('');
    first = false;
    lines.push(t.dim(`${threadId} · ${model.threadDigest(m, threadId).text}`));
    for (const msg of list) lines.push(...messageLines(t, m, msg, { full, highlight: !msg.receipts[agentId] }));
  }
  const unread = msgs.filter(x => !x.receipts[agentId]).length;
  return box(t, `${t.bold('inbox')} ${t.dim('·')} ${name}`, t.dim(`${msgs.length} waiting · ${unread} new`), lines);
}

/** One line per message, for `log` and `watch`. */
function renderTimelineLine(m, msg, { theme } = {}) {
  const t = theme || makeTheme();
  const decision = model.DECISION_KINDS.includes(msg.kind);
  const head = `${t.dim(clock(msg.at))}  ${t.dim(msg.thread.padEnd(6))} ${t.bold(msg.id.padEnd(6))} `
    + `${model.agentLabel(m, msg.from)} ${t.g.arrow} ${recipientsLabel(m, msg)}  `
    + `${decision ? t.kind(msg.kind, msg.kind.toUpperCase()) : t.kindSoft(msg.kind, msg.kind)}`
    + `${msg.status === 'held' ? `  ${t.warn(`[held: ${msg.hold.reason}]`)}` : ''}`
    + `${msg.status === 'superseded' || msg.status === 'dropped' ? `  ${t.dim(`[${msg.status === 'superseded' ? 'revised' : 'dropped'}]`)}` : ''}  `;
  const room = Math.max(12, t.width - visible(head));
  return head + truncate(msg.body.replace(/\s+/g, ' '), room, t.g.ell);
}

/** The overview: what needs the person, this agent's inbox, and every active thread. */
function renderStatus(m, me, { busDir, theme } = {}) {
  const t = theme || makeTheme();
  const lines = [];
  const { held, asked } = model.needsHuman(m);
  if (held.length || asked.length) {
    lines.push(t.warn(t.bold('Needs a person')));
    for (const msg of held) lines.push(`  ${t.warn(t.g.held)} ${msg.id} ${model.agentLabel(m, msg.from)} ${t.g.arrow} ${recipientsLabel(m, msg)}: ${msg.hold.reason}  ${t.dim(`ecc msg release ${msg.id}`)}`);
    for (const msg of asked) {
      const head = `  ${t.kind(msg.kind, msg.kind)} ${msg.id} from ${model.agentLabel(m, msg.from)}: `;
      const tail = `  ${t.dim(`ecc msg reply ${msg.id}`)}`;
      const room = Math.max(12, t.width - 4 - visible(head) - visible(tail));
      lines.push(head + truncate(msg.body.replace(/\s+/g, ' '), room, t.g.ell) + tail);
    }
    lines.push('');
  }
  if (me && me.id !== model.HUMAN_ID) {
    const inbox = model.inboxFor(m, me.id);
    const open = model.openQuestionsFor(m, me.id);
    lines.push(`${t.bold('Inbox')}  ${inbox.length} waiting${open.length ? `, ${t.warn(`${open.length} question(s) to answer`)}` : ''}`);
    lines.push('');
  }
  const threads = [...m.threads.keys()].map(id => ({ id, d: model.threadDigest(m, id) }))
    .filter(x => x.d.state !== 'empty')
    .sort((a, b) => b.d.last.seq - a.d.last.seq);
  lines.push(t.bold('Threads'));
  if (!threads.length) lines.push(t.dim('  none yet: ecc msg send --to <agent> --kind query --body "..."'));
  for (const { id, d } of threads.slice(0, 12)) {
    const who = d.participants.map(p => model.agentLabel(m, p)).join(', ');
    lines.push(`  ${t.bold(id.padEnd(6))} ${padEnd(stateText(t, d), 38)} ${truncate(who, 24, t.g.ell).padEnd(24)} ${t.dim(clock(d.last.at))}`);
  }
  const agents = [...m.agents.values()].filter(a => a.active && a.id !== model.HUMAN_ID);
  lines.push('');
  lines.push(`${t.bold('Agents')}${agents.length ? '' : `  ${t.dim('none registered')}`}`);
  for (const a of agents) {
    const what = a.title ? truncate(a.title, 36, t.g.ell) : t.dim('no title yet');
    const who = truncate(`${a.name} · ${a.role}`, 22, t.g.ell);
    const room = t.width - 4 - 4 - 36 - 1 - who.length - 2; // box borders, bullet, title column, gaps
    const now = a.activity && room > 6 ? `  ${t.dim(truncate(a.activity, room, t.g.ell))}` : '';
    lines.push(`  ${t.good(t.g.dot)} ${padEnd(what, 36)} ${t.dim(who)}${now}`);
  }
  if (busDir) lines.push(t.dim(`bus: ${busDir}`));
  const title = `${t.bold('ecc msg')} ${t.dim('·')} ${me ? `you are ${me.name}` : 'no identity'}`;
  return box(t, title, t.dim('experimental'), lines);
}

/** A transcript a person can read or paste into a pull request. */
function renderMarkdown(m, threadIds, { decisionsOnly = false } = {}) {
  const out = ['# Agent conversation transcript', ''];
  for (const threadId of threadIds) {
    const d = model.threadDigest(m, threadId);
    const people = d.participants.map(id => model.agentLabel(m, id)).join(', ');
    out.push(`## ${threadId}: ${people}`, '', `_${d.text}_`, '');
    for (const msg of model.threadMessages(m, threadId)) {
      if (msg.status === 'superseded' || msg.status === 'dropped') continue;
      if (decisionsOnly && !model.DECISION_KINDS.includes(msg.kind)) continue;
      const decision = model.DECISION_KINDS.includes(msg.kind);
      const kind = decision ? `**${msg.kind.toUpperCase()}**` : msg.kind;
      const held = msg.status === 'held' ? ` (held: ${msg.hold.reason})` : '';
      out.push(`**${msg.id}** · ${msg.at.replace('T', ' ').slice(0, 16)} UTC · ${model.agentLabel(m, msg.from)} → ${recipientsLabel(m, msg)} · ${kind}${held}`, '');
      out.push(...msg.body.split('\n').map(l => `> ${l}`));
      if ((msg.refs || []).length) out.push('>', `> refs: ${msg.refs.map(r => `\`${r}\``).join(', ')}`);
      out.push('');
    }
  }
  return out.join('\n');
}

module.exports = {
  makeTheme,
  renderThread,
  renderInbox,
  renderTimelineLine,
  renderStatus,
  renderMarkdown,
  statusOf,
};
