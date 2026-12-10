#!/usr/bin/env node
'use strict';

/**
 * ecc agent (experimental): agent identity on this repository's bus.
 *
 *   ecc agent register [--name <name>] [--role <role>] [--harness <h>] [--print-env] [--json]
 *   ecc agent whoami [--json]
 *   ecc agent list [--all] [--json]
 *   ecc agent end [<id>] [--json]
 *
 * A record holds id, name, role, harness, worktree and session. Registrations
 * live in the same log as messages, shared by every worktree of the repository.
 */

const path = require('path');
const bus = require('./lib/agent-bus/bus');
const store = require('./lib/agent-bus/store');
const { parseArgs } = require('./msg');
const { BusError, EXIT, okResult, errorResult, toJson } = require('./lib/agent-bus/result');

function main(argv) {
  let opts = { json: argv.includes('--json') };
  const sub = argv.find(a => !a.startsWith('-')) || 'whoami';
  try {
    opts = parseArgs(argv);
    if (opts.help || opts.h) {
      process.stdout.write('Usage: ecc agent register|whoami|list|end  (see scripts/agent.js)\n');
      return 0;
    }
    const cwd = process.cwd();
    const busDir = store.resolveBusDir({ cwd });
    const worktree = store.resolveWorktree(cwd);
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    let result;
    let view;

    if (sub === 'register') {
      const agent = bus.register(busDir, {
        name: opts.name || path.basename(worktree).toLowerCase().replace(/[^a-z0-9._-]/g, '-'),
        role: opts.role || 'agent',
        harness: opts.harness || process.env.ECC_HARNESS || 'unknown',
        worktree,
        session: opts.session || null,
      });
      result = okResult('agent register', agent, { next: [`export ECC_AGENT_ID=${agent.id}`, 'ecc msg'] });
      view = opts.printEnv
        ? `export ECC_AGENT_ID=${agent.id}`
        : `Registered ${agent.name} (${agent.id}, role ${agent.role}).\nexport ECC_AGENT_ID=${agent.id}`;
    } else if (sub === 'whoami') {
      const { m } = bus.load(busDir);
      const me = bus.resolveIdentity(m, { as: opts.as, worktree, interactive });
      result = okResult('agent whoami', me);
      view = `${me.name} (${me.id}) role=${me.role} harness=${me.harness}${me.worktree ? ` worktree=${me.worktree}` : ''}`;
    } else if (sub === 'list') {
      const { m } = bus.load(busDir);
      const agents = [...m.agents.values()].filter(a => opts.all || a.active);
      result = okResult('agent list', { agents });
      view = agents.map(a => `${a.active ? '●' : '○'} ${a.name.padEnd(16)} ${a.id.padEnd(9)} ${String(a.role).padEnd(10)} ${String(a.harness).padEnd(8)} ${a.worktree || ''}`).join('\n');
    } else if (sub === 'end') {
      const { m } = bus.load(busDir);
      const target = opts._[1] || bus.resolveIdentity(m, { as: opts.as, worktree, interactive }).id;
      bus.endAgent(busDir, target);
      result = okResult('agent end', { id: target });
      view = `Ended ${target}.`;
    } else {
      throw new BusError('usage', `unknown subcommand "${sub}"`, { exit: EXIT.USAGE });
    }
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
