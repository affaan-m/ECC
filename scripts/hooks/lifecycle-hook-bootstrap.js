#!/usr/bin/env node
'use strict';

const path = require('path');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { normalizePluginRootForPlatform } = require('../lib/resolve-ecc-root');
const { readStdinRaw, resolveMaxStdin } = require('./hook-input');
const { installHookWatchdog } = require('./hook-watchdog');
const { createHookContextScanner } = require('./hook-input-limits');

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 300000;
const CHILD_RESERVE_MS = 500;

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

function runSupervised(args, { raw, env, remaining, timeout }) {
  const child = spawnSync(process.execPath, args, {
    input: raw,
    encoding: 'utf8',
    env,
    timeout: remaining,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
  if (!child.error && !child.signal && child.status !== null) {
    return { stdout: child.stdout !== raw ? child.stdout : '', stderr: child.stderr, exitCode: child.status };
  }
  const reason = child.error?.code === 'ETIMEDOUT'
    ? `timed out after ${timeout} ms`
    : child.error?.message || (child.signal ? `signal ${child.signal}` : 'missing exit status');
  return {
    stdout: '',
    stderr: `${child.stderr || ''}[Hook] lifecycle runner failed for ${args[1]}: ${reason}\n`,
    exitCode: 1
  };
}

async function main() {
  const [, , hookId, relScriptPath, profilesCsv, timeoutValue] = process.argv;
  const timeout = resolveTimeout(timeoutValue);
  const startedAt = Date.now();
  const inherited = Number(process.env.ECC_HOOK_DEADLINE_MS);
  const deadline = Number.isSafeInteger(inherited) && inherited > startedAt
    ? Math.min(startedAt + timeout, inherited)
    : startedAt + timeout;
  let timedOut = false;
  const reportTimeout = () => {
    timedOut = true;
    exitAfterFlush('', `[Hook] lifecycle runner failed for ${hookId}: timed out after ${timeout} ms\n`, 1);
  };
  const maxStdin = resolveMaxStdin(process.env.ECC_HOOK_INPUT_MAX_BYTES, {
    writeDiagnostic: message => process.stderr.write(message)
  });
  const contextDecoder = new StringDecoder('utf8');
  const contextScanner = createHookContextScanner();
  const inputTimeout = setTimeout(reportTimeout, Math.max(0, deadline - Date.now()));
  inputTimeout.unref();
  let input;
  try {
    input = await readStdinRaw(process.stdin, {
      maxStdin,
      truncated: /^(1|true|yes)$/i.test(
        String(process.env.ECC_HOOK_INPUT_TRUNCATED_UPSTREAM || '')
      ),
      onChunk: buffer => contextScanner.push(contextDecoder.write(buffer))
    });
  } finally {
    clearTimeout(inputTimeout);
  }
  if (timedOut) return;
  const { raw, truncated } = input;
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

  const env = {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: resolvedRoot,
    ECC_PLUGIN_ROOT: resolvedRoot,
    ECC_HOOK_INPUT_MAX_BYTES: String(maxStdin),
    ECC_HOOK_INPUT_TRUNCATED_UPSTREAM: truncated ? '1' : '0',
    ECC_HOOK_CONTEXT_JSON: JSON.stringify(hookContext),
    ECC_HOOK_DEADLINE_MS: String(deadline)
  };
  const profiles = profilesCsv || 'minimal,standard,strict';
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    reportTimeout();
    return;
  }

  // Canvas empties its queue before it returns, so killing it mid-run would lose that feedback.
  if (hookId !== 'stop:plan-canvas-pending' || relScriptPath !== 'scripts/hooks/plan-canvas-pending.js') {
    env.ECC_HOOK_DEADLINE_MS = String(deadline - Math.min(CHILD_RESERVE_MS, Math.floor(remaining / 2)));
    const result = runSupervised([runner, hookId, relScriptPath, profiles], { raw, env, remaining, timeout });
    exitAfterFlush(result.stdout, result.stderr, result.exitCode);
    return;
  }

  Object.assign(process.env, env);
  let stdout = '';
  let exitCode = 0;
  let stderr = '';
  try {
    const { runHook } = require(runner);
    const result = await runHook(hookId, relScriptPath, profiles, {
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

  if (Date.now() >= deadline) {
    stderr += `[Hook] lifecycle hook ${hookId} finished after its ${timeout} ms deadline\n`;
  }

  exitAfterFlush(stdout, stderr, exitCode);
}

function cli() {
  // main() owns the deadline; a second timer here could discard drained Canvas feedback.
  installHookWatchdog({
    label: 'lifecycle hook bootstrap',
    env: { ...process.env, ECC_HOOK_DEADLINE_MS: '' }
  });
  main().catch(error => {
    writeStderr(`[Hook] lifecycle bootstrap failed: ${error.message}`);
    process.exitCode = 0;
  });
}

if (require.main === module) cli();

module.exports = { cli, exitAfterFlush, main, resolveTimeout };
