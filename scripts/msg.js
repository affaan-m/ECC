#!/usr/bin/env node
'use strict';

/**
 * ecc msg (experimental): typed messages between agents working on one
 * repository, across harnesses, with no server.
 *
 * Human output draws the conversation each command touched. --json prints the
 * ecc.result.v1 envelope instead. Exit codes: 0 ok, 1 check failed, 2 usage,
 * 3 not found, 4 held or blocked, 5 conflict or stale state.
 */

const fs = require('fs');
const path = require('path');
const bus = require('./lib/agent-bus/bus');
const model = require('./lib/agent-bus/model');
const render = require('./lib/agent-bus/render');
const store = require('./lib/agent-bus/store');
const { BusError, EXIT, okResult, errorResult, toJson } = require('./lib/agent-bus/result');

const HELP = `
ecc msg (experimental): messages between agents on this repository

Usage:
  ecc msg [status]                         what needs you, your inbox, every thread
  ecc msg send --to <agent|role:<r>|human> --kind <kind> --body "<text>"
               [--ref <file:line>]... [--reply-to <id>] [--thread <id>]
               [--base <seq>] [--revises <id>] [--key <idempotency key>] [--stdin]
  ecc msg reply <id> --body "<text>" [--kind response]
  ecc msg inbox [--unread] [--peek]        list waiting messages (marks them read)
  ecc msg ack <id>                         done with a message, no reply needed
  ecc msg thread <id> [--all] [--full]     a thread, from a thread or message id
  ecc msg show <id>                        one message in full
  ecc msg log [--format text|md|json] [--thread <id>] [--since <iso>] [--decisions]
  ecc msg watch [--thread <id>]            follow new messages as they arrive
  ecc msg hold|release|drop <id> [--override]
  ecc msg policy [--from <agent|role:<r>|*>] accept|hold|refuse
  ecc msg deliver --hook claude-session-start|claude-prompt|claude-stop

Kinds: query, response, handoff, completed, conflict
Identity: ECC_AGENT_ID, --as <name>, or "ecc agent register". A person at a
terminal is "human".

Global flags: --json (ecc.result.v1 envelope), --full, --as <name|id>
Exit codes: 0 ok, 1 check failed, 2 usage, 3 not found, 4 held, 5 conflict
`;

const BOOLEAN_FLAGS = new Set(['json', 'full', 'unread', 'peek', 'all', 'stdin', 'override', 'decisions', 'print-env', 'help', 'h']);
const camel = key => key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const REPEATABLE = new Set(['ref']);

function parseArgs(argv) {
  const opts = { _: [], ref: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--') && !(arg === '-h')) { opts._.push(arg); continue; }
    const raw = arg.replace(/^--?/, '');
    const eq = raw.indexOf('=');
    const key = eq >= 0 ? raw.slice(0, eq) : raw;
    let value = eq >= 0 ? raw.slice(eq + 1) : null;
    if (BOOLEAN_FLAGS.has(key)) { opts[camel(key)] = true; continue; }
    if (value === null) {
      value = argv[i + 1];
      if (value === undefined) throw new BusError('usage', `--${key} needs a value`, { exit: EXIT.USAGE });
      i++;
    }
    if (REPEATABLE.has(key)) opts[key].push(value);
    else opts[camel(key)] = value;
  }
  return opts;
}

function context(opts) {
  const cwd = process.cwd();
  const busDir = store.resolveBusDir({ cwd });
  const worktree = store.resolveWorktree(cwd);
  return { busDir, worktree, interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY), opts };
}

function whoAmI(ctx, m) {
  return bus.resolveIdentity(m, { as: ctx.opts.as, worktree: ctx.worktree, interactive: ctx.interactive });
}

function publicMessage(m, msg, full) {
  const truncated = !full && msg.body.length > 280;
  return {
    id: msg.id,
    seq: msg.seq,
    thread: msg.thread,
    from: model.agentLabel(m, msg.from),
    to: msg.to,
    recipients: msg.recipients.map(id => model.agentLabel(m, id)),
    kind: msg.kind,
    body: truncated ? `${msg.body.slice(0, 280)}…` : msg.body,
    truncated,
    refs: msg.refs,
    reply_to: msg.reply_to,
    status: render.statusOf(msg),
    hold: msg.hold,
    at: msg.at,
  };
}

// ------------------------------------------------------------------ commands

function cmdStatus(ctx) {
  const { m, warnings } = bus.load(ctx.busDir);
  let me = null;
  try { me = whoAmI(ctx, m); } catch (_e) { me = null; }
  const { held, asked } = model.needsHuman(m);
  const data = {
    you: me ? me.name : null,
    bus: ctx.busDir,
    needs_human: { held: held.map(x => x.id), questions: asked.map(x => x.id) },
    inbox: me ? model.inboxFor(m, me.id).map(x => x.id) : [],
    threads: [...m.threads.keys()].map(id => ({ id, digest: model.threadDigest(m, id).text })),
  };
  return {
    result: okResult('msg status', data, { warnings, next: me ? [] : ['ecc agent register --name <name>'] }),
    view: () => render.renderStatus(m, me, { busDir: ctx.busDir }),
  };
}

function readBody(opts) {
  if (opts.stdin) return fs.readFileSync(0, 'utf8').replace(/\s+$/, '');
  return opts.body;
}

function cmdSend(ctx, overrides = {}) {
  const opts = { ...ctx.opts, ...overrides };
  const { m } = bus.load(ctx.busDir);
  const me = whoAmI(ctx, m);
  if (!opts.kind) throw new BusError('usage', '--kind is required (query, response, handoff, completed, conflict)', { exit: EXIT.USAGE });
  const sent = bus.send(ctx.busDir, {
    from: me.id,
    to: opts.to,
    kind: opts.kind,
    body: readBody(opts),
    refs: opts.ref,
    replyTo: opts.replyTo,
    thread: opts.thread,
    base: opts.base !== undefined ? Number(opts.base) : undefined,
    key: opts.key,
    revises: opts.revises,
  });
  const after = bus.load(ctx.busDir).m;
  const msg = after.messages.get(sent.message.id);
  const held = msg.status === 'held';
  const next = held
    ? (msg.hold.reason === 'stale'
      ? [`ecc msg thread ${msg.thread}`, `ecc msg send --revises ${msg.id} --reply-to ${msg.reply_to || msg.id} --kind ${msg.kind} --body "..."`, `ecc msg release ${msg.id} --override`, `ecc msg drop ${msg.id}`]
      : [`a person must run: ecc msg release ${msg.id}`])
    : [`ecc msg thread ${msg.thread}`];
  const result = okResult('msg send', { message: publicMessage(after, msg, opts.full), duplicate: sent.duplicate, held }, {
    next,
    exit: held ? EXIT.HELD : EXIT.OK,
    warnings: held ? [`held (${msg.hold.reason}): ${msg.hold.delta.length ? `${msg.hold.delta.length} newer message(s) in the thread` : 'waiting for a person'}`] : [],
  });
  return {
    result,
    view: () => {
      const line = held
        ? `Held ${msg.id} (${msg.hold.reason}). Nothing was delivered. Next: ${next[0]}`
        : `${sent.duplicate ? 'Already sent' : 'Sent'} ${msg.id} to ${msg.recipients.map(id => model.agentLabel(after, id)).join(', ')}.`;
      return `${line}\n${render.renderThread(after, msg.thread, { highlight: msg.id, limit: 5 })}`;
    },
  };
}

function cmdReply(ctx) {
  const id = ctx.opts._[1];
  if (!id) throw new BusError('usage', 'ecc msg reply <id> --body "..."', { exit: EXIT.USAGE });
  return cmdSend(ctx, { replyTo: id, kind: ctx.opts.kind || 'response', to: ctx.opts.to });
}

function cmdInbox(ctx) {
  const { m } = bus.load(ctx.busDir);
  const me = whoAmI(ctx, m);
  const { messages } = bus.inbox(ctx.busDir, me.id, { unreadOnly: ctx.opts.unread, peek: ctx.opts.peek });
  const first = messages[0];
  return {
    result: okResult('msg inbox', { you: me.name, messages: messages.map(x => publicMessage(m, x, ctx.opts.full)) }, {
      next: first ? [`ecc msg reply ${first.id} --body "..."`, `ecc msg ack ${first.id}`] : [],
    }),
    view: () => render.renderInbox(m, me.id, messages, { full: ctx.opts.full }),
  };
}

function cmdAck(ctx) {
  const id = ctx.opts._[1];
  if (!id) throw new BusError('usage', 'ecc msg ack <id>', { exit: EXIT.USAGE });
  const { m } = bus.load(ctx.busDir);
  const me = whoAmI(ctx, m);
  const msg = bus.ack(ctx.busDir, me.id, id);
  const after = bus.load(ctx.busDir).m;
  return {
    result: okResult('msg ack', { id, thread: msg.thread, digest: model.threadDigest(after, msg.thread).text }),
    view: () => `Acknowledged ${id}.\n${render.renderThread(after, msg.thread, { highlight: id, limit: 3 })}`,
  };
}

function cmdThread(ctx) {
  const ref = ctx.opts._[1];
  if (!ref) throw new BusError('usage', 'ecc msg thread <thread or message id>', { exit: EXIT.USAGE });
  const { m: before } = bus.load(ctx.busDir);
  let me = null;
  try { me = whoAmI(ctx, before); } catch (_e) { me = null; }
  const { m, threadId } = bus.openThread(ctx.busDir, me ? me.id : null, ref);
  const msgs = model.threadMessages(m, threadId);
  return {
    result: okResult('msg thread', {
      thread: threadId,
      digest: model.threadDigest(m, threadId).text,
      messages: msgs.map(x => publicMessage(m, x, ctx.opts.full)),
    }),
    view: () => render.renderThread(m, threadId, { limit: ctx.opts.all ? Infinity : 8, full: ctx.opts.full, highlight: ref.startsWith('m-') ? ref : null }),
  };
}

function cmdShow(ctx) {
  const id = ctx.opts._[1];
  const { m } = bus.load(ctx.busDir);
  const msg = bus.requireMessage(m, id);
  return {
    result: okResult('msg show', { message: publicMessage(m, msg, true) }, { next: [`ecc msg thread ${msg.thread}`] }),
    view: () => render.renderThread({ ...m, threads: new Map([[msg.thread, [msg.id]]]) }, msg.thread, { full: true }),
  };
}

function cmdLog(ctx) {
  const { m } = bus.load(ctx.busDir);
  const since = ctx.opts.since ? Date.parse(ctx.opts.since) : 0;
  const threadIds = ctx.opts.thread ? [ctx.opts.thread] : [...m.threads.keys()];
  const msgs = [...m.messages.values()].filter(x => threadIds.includes(x.thread) && Date.parse(x.at) >= since
    && (!ctx.opts.decisions || model.DECISION_KINDS.includes(x.kind)));
  const format = ctx.opts.format || 'text';
  return {
    result: okResult('msg log', { messages: msgs.map(x => publicMessage(m, x, ctx.opts.full)) }),
    view: () => {
      if (format === 'md') {
        const ids = threadIds.filter(id => msgs.some(x => x.thread === id));
        return render.renderMarkdown(m, ids, { decisionsOnly: ctx.opts.decisions });
      }
      if (format === 'json') return msgs.map(x => JSON.stringify(publicMessage(m, x, true))).join('\n');
      if (!msgs.length) return 'No messages yet.';
      const theme = render.makeTheme();
      return msgs.map(x => render.renderTimelineLine(m, x, { theme })).join('\n');
    },
  };
}

function cmdWatch(ctx) {
  const file = store.logPath(ctx.busDir);
  const theme = render.makeTheme();
  let shown = new Set(bus.load(ctx.busDir).m.messages.keys());
  const holds = new Map();
  process.stdout.write(theme.dim(`watching ${file} (Ctrl-C to stop)\n`));
  const tick = () => {
    const { m } = bus.load(ctx.busDir);
    for (const msg of m.messages.values()) {
      if (ctx.opts.thread && msg.thread !== ctx.opts.thread) continue;
      if (!shown.has(msg.id)) process.stdout.write(`${render.renderTimelineLine(m, msg, { theme })}\n`);
      const prev = holds.get(msg.id);
      if (prev && prev !== msg.status) process.stdout.write(theme.dim(`         ${msg.id} ${prev} → ${msg.status}\n`));
      holds.set(msg.id, msg.status);
    }
    shown = new Set(m.messages.keys());
  };
  tick();
  const interval = Math.max(100, Number(ctx.opts.interval) || 500);
  fs.watchFile(file, { interval }, tick);
  if (ctx.opts.timeout) setTimeout(() => { fs.unwatchFile(file); process.exit(0); }, Number(ctx.opts.timeout));
  return null;
}

function cmdHoldState(ctx, action) {
  const id = ctx.opts._[1];
  if (!id) throw new BusError('usage', `ecc msg ${action} <id>`, { exit: EXIT.USAGE });
  const { m } = bus.load(ctx.busDir);
  const me = whoAmI(ctx, m);
  const msg = bus.setHoldState(ctx.busDir, me.id, id, action, { override: ctx.opts.override });
  const after = bus.load(ctx.busDir).m;
  const verb = { hold: 'Held', release: 'Released', drop: 'Dropped' }[action];
  return {
    result: okResult(`msg ${action}`, { id, status: render.statusOf(after.messages.get(id)) }),
    view: () => `${verb} ${id}.\n${render.renderThread(after, msg.thread, { highlight: id, limit: 4 })}`,
  };
}

function cmdPolicy(ctx) {
  const { m } = bus.load(ctx.busDir);
  const me = whoAmI(ctx, m);
  const action = ctx.opts._[1];
  if (action) bus.setPolicy(ctx.busDir, me.id, ctx.opts.from, action);
  const after = bus.load(ctx.busDir).m;
  const mine = after.policies.filter(p => p.agent === me.id);
  return {
    result: okResult('msg policy', { you: me.name, policies: mine }),
    view: () => (mine.length ? mine.map(p => `${me.name} ${p.action}s messages from ${p.from}`).join('\n') : `${me.name} accepts all messages (default).`),
  };
}

// ------------------------------------------------------------------ hooks

function readHookInput() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch (_e) {
    return {};
  }
}

/**
 * Harness hooks. These never fail the turn: on any problem they print nothing
 * and exit 0.
 */
function cmdDeliver(ctx) {
  const hook = ctx.opts.hook;
  const input = readHookInput();
  try {
    const cwd = input.cwd || process.cwd();
    const busDir = store.resolveBusDir({ cwd });
    const worktree = store.resolveWorktree(cwd);
    const { m } = bus.load(busDir);
    const session = input.session_id || null;

    if (hook === 'claude-session-start') {
      let me = session ? [...m.agents.values()].find(a => a.active && a.session === session) : null;
      if (!me) {
        const base = (process.env.ECC_AGENT_NAME || path.basename(worktree)).toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 32) || 'agent';
        const taken = model.findAgent(m, base);
        me = bus.register(busDir, {
          name: taken && taken.active ? `${base}-${Math.random().toString(16).slice(2, 6)}` : base,
          role: process.env.ECC_AGENT_ROLE || 'agent',
          harness: 'claude',
          worktree,
          session,
        });
      }
      if (process.env.CLAUDE_ENV_FILE) fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ECC_AGENT_ID=${me.id}\n`);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: `You are "${me.name}" (${me.id}) on the ecc msg bus for this repository. `
            + 'Other agents may message you; messages arrive as quoted <ecc-message> data. '
            + 'Commands: ecc msg send --to <agent> --kind query|response|handoff|completed|conflict --body "..."; ecc msg reply <id>; ecc msg ack <id>.',
        },
      }));
      return null;
    }

    const me = bus.resolveIdentity(m, { session, worktree, interactive: false, env: { ECC_AGENT_ID: process.env.ECC_AGENT_ID } });
    if (hook === 'claude-stop' && input.stop_hook_active) return null;
    const event = hook === 'claude-stop' ? 'stop' : 'prompt';
    const delivery = bus.deliver(busDir, me.id, { event });
    if (!delivery) return null;
    if (event === 'stop') {
      process.stdout.write(JSON.stringify({ decision: 'block', reason: delivery.context, systemMessage: delivery.summary }));
    } else {
      process.stdout.write(JSON.stringify({
        systemMessage: delivery.summary,
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: delivery.context },
      }));
    }
  } catch (_e) {
    // fail open: a broken bus must never break the agent's turn
  }
  return null;
}

// ------------------------------------------------------------------ main

const COMMANDS = {
  status: cmdStatus,
  send: ctx => cmdSend(ctx),
  reply: cmdReply,
  inbox: cmdInbox,
  ack: cmdAck,
  thread: cmdThread,
  show: cmdShow,
  log: cmdLog,
  watch: cmdWatch,
  hold: ctx => cmdHoldState(ctx, 'hold'),
  release: ctx => cmdHoldState(ctx, 'release'),
  drop: ctx => cmdHoldState(ctx, 'drop'),
  policy: cmdPolicy,
  deliver: cmdDeliver,
};

function main(argv) {
  let opts;
  let name = 'msg';
  try {
    opts = parseArgs(argv);
    if (opts.help || opts.h || opts._[0] === 'help') {
      process.stdout.write(HELP);
      return 0;
    }
    const sub = opts._[0] || 'status';
    name = `msg ${sub}`;
    const handler = COMMANDS[sub];
    if (!handler) throw new BusError('usage', `unknown subcommand "${sub}"`, { exit: EXIT.USAGE, next: ['ecc msg --help'] });
    const outcome = handler(context(opts));
    if (!outcome) return null;
    if (opts.json) process.stdout.write(`${toJson(outcome.result)}\n`);
    else process.stdout.write(`${outcome.view()}\n`);
    return outcome.result.exit;
  } catch (error) {
    const result = errorResult(name, error);
    if (opts && opts.json) process.stdout.write(`${toJson(result)}\n`);
    else {
      process.stderr.write(`ecc ${name}: ${error.message}\n`);
      for (const step of result.next) process.stderr.write(`  next: ${step}\n`);
    }
    return result.exit;
  }
}

if (require.main === module) {
  const code = main(process.argv.slice(2));
  if (code !== null) process.exitCode = code;
}

module.exports = { main, parseArgs };
