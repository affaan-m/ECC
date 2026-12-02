#!/usr/bin/env node
'use strict';

const path = require('path');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const { normalizePluginRootForPlatform } = require('../lib/resolve-ecc-root');
const { readStdinRaw, resolveMaxStdin } = require('./hook-input');
const { installHookWatchdog } = require('./hook-watchdog');
const { createHookContextScanner } = require('./hook-input-limits');

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 300000;

function writeStderr(text) {
  if (typeof text !== 'string' || text.length === 0) return;
  process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

function resolveTimeout(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(parsed, MAX_TIMEOUT_MS);
}

function exitAfterFlush(stdout, stderr, exitCode) {
  process.exitCode = exitCode;
  let pendingWrites = 2;
  const finish = () => {
    pendingWrites -= 1;
    if (pendingWrites === 0) process.exit(exitCode);
  };

  // Empty writes still queue callbacks behind any earlier diagnostics on the
  // same stream, so both streams are drained before the explicit exit.
  process.stdout.write(stdout || '', finish);
  process.stderr.write(stderr || '', finish);
}

async function main() {
  const [, , hookId, relScriptPath, profilesCsv, timeoutValue] = process.argv;
  const maxStdin = resolveMaxStdin(process.env.ECC_HOOK_INPUT_MAX_BYTES, {
    writeDiagnostic: message => process.stderr.write(message)
  });
  const contextDecoder = new StringDecoder('utf8');
  const contextScanner = createHookContextScanner();
  const { raw, truncated } = await readStdinRaw(process.stdin, {
    maxStdin,
    truncated: /^(1|true|yes)$/i.test(
      String(process.env.ECC_HOOK_INPUT_TRUNCATED_UPSTREAM || '')
    ),
    onChunk: buffer => contextScanner.push(contextDecoder.write(buffer))
  });
  contextScanner.push(contextDecoder.end());
  const hookContext = contextScanner.context;

  if (!hookId || !relScriptPath) {
    writeStderr('[Hook] lifecycle bootstrap missing hook ID or script path; skipping hook');
    process.exitCode = 0;
    return;
  }

  const pluginRoot = normalizePluginRootForPlatform(
    process.env.CLAUDE_PLUGIN_ROOT || process.env.ECC_PLUGIN_ROOT
  );
  if (!pluginRoot) {
    writeStderr('[Hook] lifecycle bootstrap could not resolve ECC plugin root; skipping hook');
    process.exitCode = 0;
    return;
  }
  const resolvedRoot = path.resolve(pluginRoot);
  const runner = path.resolve(resolvedRoot, 'scripts', 'hooks', 'run-with-flags.js');
  if (!runner.startsWith(resolvedRoot + path.sep) || !fs.existsSync(runner)) {
    writeStderr('[Hook] lifecycle bootstrap could not resolve ECC plugin root; skipping hook');
    process.exitCode = 0;
    return;
  }

  if (truncated) {
    writeStderr(`[Hook] lifecycle stdin exceeded ${maxStdin} bytes; forwarded a bounded prefix`);
  }

  const timeout = resolveTimeout(timeoutValue);

  // Run run-with-flags.js in this process instead of spawning a second node for it, as
  // plugin-hook-bootstrap.js does (#3853). It sees the environment the child used to get:
  // run-with-flags reads ECC_HOOK_INPUT_MAX_BYTES and ECC_HOOK_INPUT_TRUNCATED_UPSTREAM when it
  // is loaded, and llm-summary and legacy hook spawns read ECC_HOOK_DEADLINE_MS at call time.
  const startedAt = Date.now();
  const deadline = startedAt + timeout;
  Object.assign(process.env, {
    CLAUDE_PLUGIN_ROOT: resolvedRoot,
    ECC_PLUGIN_ROOT: resolvedRoot,
    ECC_HOOK_INPUT_MAX_BYTES: String(maxStdin),
    ECC_HOOK_INPUT_TRUNCATED_UPSTREAM: truncated ? '1' : '0',
    ECC_HOOK_CONTEXT_JSON: JSON.stringify(hookContext),
    ECC_HOOK_DEADLINE_MS: String(deadline)
  });

  // The child's spawnSync timeout used to stop an overrunning hook. A watchdog at the lifecycle
  // deadline now reports an overrun with the same message and exit code. Being a timer, it fires
  // only while the event loop runs: a run() hook that blocks synchronously finishes first.
  // Legacy hooks stay hard-bounded, because run-with-flags gives their spawnSync a timeout from
  // ECC_HOOK_DEADLINE_MS, and the shipped run() hooks bound their own child-process calls.
  // Parent loss is left to the cli() watchdog (getPpid 1 turns off this one's parent poll).
  // The watchdog ignores a deadline that has already passed, as it must for a stale inherited
  // one. Its clock is held just short of this deadline, so the timer gets what is left of the
  // budget, and a budget already spent fires it at once instead of after the 330 s default.
  const disarmDeadline = installHookWatchdog({
    label: `lifecycle hook ${hookId}`,
    env: { ECC_HOOK_DEADLINE_MS: String(deadline) },
    now: () => Math.min(Date.now(), deadline - 1),
    getPpid: () => 1,
    writeStderr: () => {},
    exit: () => exitAfterFlush('', `[Hook] lifecycle runner failed for ${hookId}: timed out after ${timeout} ms\n`, 1)
  });

  let stdout = '';
  let exitCode = 0;
  let stderr = '';
  try {
    const { runHook } = require(runner);
    const result = await runHook(hookId, relScriptPath, profilesCsv || 'minimal,standard,strict', {
      raw,
      truncated,
      hookContext
    });
    stdout = typeof result.stdout === 'string' && result.stdout !== raw ? result.stdout : '';
    exitCode = Number.isInteger(result.exitCode) ? result.exitCode : 0;
  } catch (error) {
    stderr = `[Hook] lifecycle runner failed for ${hookId}: ${error && error.message ? error.message : error}\n`;
    exitCode = 1;
  }

  // The hook has finished: an overdue deadline timer must not add a "timed out" line.
  disarmDeadline();

  // A hook that blocked the event loop past the deadline gets here before the timer could fire.
  // Its result is still delivered, because the hook may have consumed what it reports:
  // plan-canvas-pending empties the feedback queue it turns into its Stop response. Only the
  // overrun is noted.
  if (Date.now() >= deadline) {
    stderr += `[Hook] lifecycle hook ${hookId} finished after its ${timeout} ms deadline\n`;
  }

  exitAfterFlush(stdout, stderr, exitCode);
}

function cli() {
  installHookWatchdog({ label: 'lifecycle hook bootstrap' });
  main().catch(error => {
    writeStderr(`[Hook] lifecycle bootstrap failed: ${error.message}`);
    process.exitCode = 0;
  });
}

if (require.main === module) cli();

module.exports = { cli, exitAfterFlush, main, resolveTimeout };
