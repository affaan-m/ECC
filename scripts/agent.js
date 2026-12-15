#!/usr/bin/env node
'use strict';

/**
 * ecc agent (experimental): agent identity on this repository's bus.
 *
 *   ecc agent register [--name <name>] [--role <role>] [--harness <h>] [--title <t>] [--objective <o>] [--print-env] [--json]
 *   ecc agent set [--title <t>] [--objective <o>] [--json]     name what the agent is for
 *   ecc agent activity "<phrase>" | --clear [--json]           what it is doing right now
 *   ecc agent whoami [--json]
 *   ecc agent list [--all] [--json]
 *   ecc agent end [<id>] [--json]
 *
 * A record holds id, name, role, harness, worktree and session, plus a title
 * (the agent's objective in a few words, shown in lists and status views),
 * the objective itself, and a live activity line. Registrations
 * live in the same log as messages, shared by every worktree of the repository.
 */

const path = require('path');
const bus = require('./lib/agent-bus/bus');
const store = require('./lib/agent-bus/store');
const { parseArgs } = require('./msg');
const { BusError, EXIT, okResult, errorResult, toJson } = require('./lib/agent-bus/result');

const USAGE = [
  'Usage:',
  '  ecc agent register [--name <n>] [--role <r>] [--title "<objective in a few words>"] [--objective "<sentence>"] [--print-env]',
  '  ecc agent set [--title "<t>"] [--objective "<o>"]',
  '  ecc agent activity "<what you are doing now>" | --clear',
  '  ecc agent whoami | list [--all] | end [<id>]',
  '',
].join('\n');

function describe(a) {
  return `${a.name} (${a.id}) role=${a.role} harness=${a.harness}${a.worktree ? ` worktree=${a.worktree}` : ''}`
    + `${a.title ? `\n  title: ${a.title}` : ''}${a.objective ? `\n  objective: ${a.objective}` : ''}${a.activity ? `\n  now: ${a.activity}` : ''}`;
}

/** Each handler returns { result, view }: the envelope for --json, the text otherwise. */
const HANDLERS = {
  register({ opts, busDir, worktree }) {
    const agent = bus.register(busDir, {
      name: opts.name || path.basename(worktree).toLowerCase().replace(/[^a-z0-9._-]/g, '-'),
      role: opts.role || 'agent',
      harness: opts.harness || process.env.ECC_HARNESS || 'unknown',
      worktree,
      session: opts.session || null,
      title: opts.title,
      objective: opts.objective,
    });
    return {
      result: okResult('agent register', agent, { next: [`export ECC_AGENT_ID=${agent.id}`, 'ecc msg'] }),
      view: opts.printEnv
        ? `export ECC_AGENT_ID=${agent.id}`
        : `Registered ${agent.name} (${agent.id}, role ${agent.role}).\nexport ECC_AGENT_ID=${agent.id}`,
    };
  },
  set({ opts, busDir, me }) {
    const agent = bus.setAgentMeta(busDir, me().id, { title: opts.title, objective: opts.objective });
    return {
      result: okResult('agent set', agent),
      view: `${agent.name}: ${agent.title || '(no title)'}${agent.objective ? `\n  objective: ${agent.objective}` : ''}`,
    };
  },
  activity({ opts, busDir, me }) {
    const activity = opts.clear ? null : opts._.slice(1).join(' ') || opts.activity;
    const agent = bus.setAgentMeta(busDir, me().id, { activity });
    return { result: okResult('agent activity', agent), view: `${agent.name}: ${agent.activity || '(activity cleared)'}` };
  },
  whoami({ me }) {
    const agent = me();
    return { result: okResult('agent whoami', agent), view: describe(agent) };
  },
  list({ opts, busDir }) {
    const { m } = bus.load(busDir);
    const agents = [...m.agents.values()].filter(a => opts.all || a.active);
    return {
      result: okResult('agent list', { agents }),
      view: agents.map(a => `${a.active ? '●' : '○'} ${a.name.padEnd(16)} ${a.id.padEnd(9)} ${String(a.role).padEnd(10)} ${String(a.harness).padEnd(8)} ${a.title || ''}`
        + `${a.activity ? `  · ${a.activity}` : ''}`).join('\n'),
    };
  },
  end({ opts, busDir, me }) {
    const target = opts._[1] || me().id;
    bus.endAgent(busDir, target);
    return { result: okResult('agent end', { id: target }), view: `Ended ${target}.` };
  },
};

function main(argv) {
  let opts = { json: argv.includes('--json') };
  const sub = argv.find(a => !a.startsWith('-')) || 'whoami';
  try {
    opts = parseArgs(argv);
    if (opts.help || opts.h) {
      process.stdout.write(USAGE);
      return 0;
    }
    const handler = HANDLERS[sub];
    if (!handler) throw new BusError('usage', `unknown subcommand "${sub}"`, { exit: EXIT.USAGE });
    const cwd = process.cwd();
    const busDir = store.resolveBusDir({ cwd });
    const worktree = store.resolveWorktree(cwd);
    // set and activity describe an agent, so a person at a terminal is never assumed.
    const interactive = !['set', 'activity'].includes(sub) && Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const me = () => bus.resolveIdentity(bus.load(busDir).m, { as: opts.as, worktree, interactive });
    const { result, view } = handler({ opts, busDir, worktree, me });
    process.stdout.write(`${opts.json ? toJson(result) : view}\n`);
    return result.exit;
  } catch (error) {
    const result = errorResult(`agent ${sub}`, error);
    if (opts.json) process.stdout.write(`${toJson(result)}\n`);
    else process.stderr.write(`ecc agent ${sub}: ${error.message}\n${result.next.map(n => `  next: ${n}\n`).join('')}`);
    return result.exit;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
