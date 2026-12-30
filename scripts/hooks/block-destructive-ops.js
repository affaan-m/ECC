#!/usr/bin/env node
/**
 * PreToolUse Hook: hard-block destructive shell commands.
 *
 * GateGuard denies a destructive command once and lets the identical retry
 * through after the model lists targets and a rollback plan. In unattended
 * runs the model can satisfy that gate on its own, so this hook turns the
 * same detection (recursive force deletes, `git push --force`, `git reset
 * --hard`, `git clean -f`, destructive SQL, PowerShell recursive deletes, ...)
 * into a hard block with no retry. Opt-in: set ECC_BLOCK_DESTRUCTIVE=1.
 *
 * Compatible with bash-hook-dispatcher.js via module.exports.run().
 */

'use strict';

const { classifyDestructiveCommand } = require('./gateguard-fact-force');
const { parseBoolean } = require('../lib/hook-flags');

function run(rawInput, options = {}) {
  const env = options.env || process.env;
  if (!parseBoolean(env.ECC_BLOCK_DESTRUCTIVE, false)) return rawInput;

  let input;
  try {
    input = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  } catch {
    return rawInput; // unparseable input: leave the decision to other hooks
  }

  const command = String(input?.tool_input?.command || '');
  const findings = classifyDestructiveCommand(input?.tool_name || 'Bash', command);
  if (findings.length === 0) return rawInput;

  return {
    stderr:
      '[Hook] BLOCKED: destructive command (permanent delete, history rewrite or force push). ' +
      'Run it yourself if it is intended, or unset ECC_BLOCK_DESTRUCTIVE.',
    exitCode: 2,
  };
}

module.exports = { run };
