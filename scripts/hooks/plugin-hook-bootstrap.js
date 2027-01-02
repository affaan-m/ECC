#!/usr/bin/env node
'use strict';

const path = require('path');
const { StringDecoder } = require('string_decoder');
const { spawnSync } = require('child_process');
const { ensureAgentDataHomeEnv } = require('../lib/agent-data-home');
const { normalizePluginRootForPlatform } = require('../lib/resolve-ecc-root');
const { resolveWindowsBashCandidates } = require('../lib/windows-bash');
const { readStdinRaw: readBoundedStdin, resolveMaxStdin } = require('./hook-input');

const { createHookContextScanner } = require('./hook-input-limits');
const { installHookWatchdog } = require('./hook-watchdog');

const SHELL_PROBE_TIMEOUT_MS = 2000;

function writeStderr(stderr) {
  if ((typeof stderr === 'string' || Buffer.isBuffer(stderr)) && stderr.length > 0) {
    process.stderr.write(stderr);
  }
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.alloc(0);
}

function withComparisonInput(result, comparisonInput) {
  return { ...result, comparisonInput };
}

function isRawPassthrough(raw, stdout) {
  const rawBytes = toBuffer(raw);
  const stdoutBytes = toBuffer(stdout);
  if (rawBytes.length === 0 || stdoutBytes.length === 0) return false;
  return (
    stdoutBytes.length <= rawBytes.length &&
    rawBytes.subarray(0, stdoutBytes.length).equals(stdoutBytes)
  );
}

function passthrough(result) {
  const stdout =
    typeof result?.stdout === 'string' || Buffer.isBuffer(result?.stdout)
      ? result.stdout
      : Buffer.alloc(0);
  if (stdout.length > 0) {
    // Most ECC hook scripts follow a `run(rawInput) -> rawInput` passthrough
    // pattern: they do their work, then return the original input so the hook
    // chain's tool result is preserved. The harness then writes the verbatim
    // raw input (tool_input + tool_response, often 1-275 KB) into the session
    // transcript as a hook_success attachment -- ~89% of every ECC session's
    // transcript is this bloat. Detect the passthrough and emit empty stdout
    // instead; the harness falls back to the tool_use's original result, the
    // same path #2240 established for bash-hook-dispatcher.
    //
    // IMPORTANT: a strict `stdout === raw` check misses child processes whose
    // synchronous `process.stdout.write()` is truncated before exit. Pipe
    // capacity varies by platform and Node version (observed at 8, 16, and
    // 64 KiB), so classify any non-empty byte-exact prefix of the raw hook
    // event as passthrough instead of assuming one buffer size.
    const raw = result?.comparisonInput;
    const looksLikePassthrough = isRawPassthrough(raw, stdout);
    if (looksLikePassthrough) {
      writeStderr(
        '[Hook] bootstrap: hook returned raw input as stdout; emitting empty to avoid transcript bloat\n'
      );
      return;
    }
    process.stdout.write(stdout);
    return;
  }

  if (!Number.isInteger(result?.status) || result.status === 0) {
    writeStderr('[Hook] bootstrap: hook produced no output; emitting empty stdout\n');
  }
}

function resolveTarget(rootDir, relPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(rootDir, relPath);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return resolvedTarget;
}

let _cachedShell = undefined;
let _cachedBash = undefined;

function isPowerShellBin(bin) {
  const base = path.basename(bin).toLowerCase();
  return base === 'pwsh.exe' || base === 'pwsh' || base === 'powershell.exe' || base === 'powershell';
}

function findShellBinary() {
  if (_cachedShell !== undefined) return _cachedShell;

  const candidates = [];

  // Explicit override always wins — check before any platform probing.
  // Warning: setting BASH to a bash binary on Windows bypasses the PowerShell
  // preference and may reintroduce bash.exe zombie accumulation.
  if (process.env.BASH && process.env.BASH.trim()) {
    candidates.push(process.env.BASH.trim());
  }

  if (process.platform === 'win32') {
    // Prefer PowerShell on Windows — it is native and does not leave zombie
    // bash.exe / conhost.exe processes the way MSYS2/Git Bash does.
    // Note: PowerShell is only suitable for .ps1 scripts; callers that need
    // to run .sh scripts (e.g. observe-runner.js) must not use this function.
    // Bash is named by absolute path so a WSL launcher earlier on PATH is skipped.
    candidates.push('pwsh.exe', 'powershell.exe', ...resolveWindowsBashCandidates(['bash.exe', 'bash']));
  } else {
    candidates.push('bash', 'sh');
  }

  const psProbeArgs = ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'];
  const shProbeArgs = ['-c', ':'];

  for (const candidate of candidates) {
    const probe = spawnSync(candidate, isPowerShellBin(candidate) ? psProbeArgs : shProbeArgs, {
      stdio: 'ignore',
      windowsHide: true,
      timeout: SHELL_PROBE_TIMEOUT_MS,
    });
    // A candidate is only usable if it both spawns AND exits cleanly. The
    // Windows System32 bash.exe WSL launcher spawns without error but exits
    // non-zero when no distro is installed, so !probe.error alone is not enough.
    if (!probe.error && probe.status === 0) {
      _cachedShell = candidate;
      return _cachedShell;
    }
  }

  _cachedShell = null;
  return null;
}

function findBashBinary() {
  if (_cachedBash !== undefined) return _cachedBash;

  const candidates = [];
  if (process.env.BASH && process.env.BASH.trim() && !isPowerShellBin(process.env.BASH.trim())) {
    candidates.push(process.env.BASH.trim());
  }
  // On Windows these resolve to absolute paths that exclude WSL launchers;
  // elsewhere they stay bare names.
  candidates.push(...resolveWindowsBashCandidates(['bash.exe', 'bash']));

  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', ':'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: SHELL_PROBE_TIMEOUT_MS,
    });
    // Require a clean exit, not just a successful spawn: the Windows System32
    // bash.exe WSL stub spawns fine but exits non-zero with no distro installed.
    if (!probe.error && probe.status === 0) {
      _cachedBash = candidate;
      return _cachedBash;
    }
  }

  _cachedBash = null;
  return null;
}

// The supervised child's overall budget: 30 s, or less when an upstream
// bootstrap already set an earlier ECC_HOOK_DEADLINE_MS (as run-with-flags.js
// does). Reserve margin before the outer timeout so the child's own timer can
// stop its grandchildren before spawnSync kills the child.
const NODE_CHILD_TIMEOUT_MS = 30000;
const CHILD_RESERVE_MS = 500;

function resolveChildDeadline(nowMs) {
  const inherited = Number(process.env.ECC_HOOK_DEADLINE_MS);
  const ownDeadline = nowMs + NODE_CHILD_TIMEOUT_MS;
  return Number.isSafeInteger(inherited) && inherited > 0
    ? Math.min(ownDeadline, inherited)
    : ownDeadline;
}

function spawnNode(rootDir, relPath, raw, args, options = {}) {
  ensureAgentDataHomeEnv();
  const deadline = resolveChildDeadline(Date.now());
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return { status: null, error: new Error(`time budget exhausted before ${relPath} started`) };
  }
  const childDeadline = deadline - Math.min(CHILD_RESERVE_MS, Math.floor(remaining / 2));
  const hookEnv = {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: rootDir,
    ECC_PLUGIN_ROOT: rootDir,
    ECC_HOOK_INPUT_MAX_BYTES: String(options.maxStdin),
    ECC_HOOK_INPUT_TRUNCATED_UPSTREAM: options.truncated ? '1' : '0',
    ECC_HOOK_CONTEXT_JSON: JSON.stringify(options.hookContext || {}),
    ECC_HOOK_DEADLINE_MS: String(childDeadline),
  };
  const result = spawnSync(process.execPath, [resolveTarget(rootDir, relPath), ...args], {
    input: raw,
    env: hookEnv,
    cwd: process.cwd(),
    timeout: remaining,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  return withComparisonInput(result, Buffer.from(raw, 'utf8'));
}

// Almost every plugin hook targets run-with-flags.js, which only reads stdin
// and dispatches. Call it in-process instead of paying a second Node startup
// (~50-100 ms) on every hook. Same env and inputs the child would have seen.
async function runWithFlagsInProcess(rootDir, target, raw, args, options) {
  ensureAgentDataHomeEnv();
  process.env.CLAUDE_PLUGIN_ROOT = rootDir;
  process.env.ECC_PLUGIN_ROOT = rootDir;
  process.env.ECC_HOOK_INPUT_MAX_BYTES = String(options.maxStdin);
  const [hookId, relScriptPath, profilesCsv] = args;
  const { runHook } = require(target);
  const { stdout, exitCode } = await runHook(hookId, relScriptPath, profilesCsv, {
    raw,
    truncated: options.truncated,
    hookContext: options.hookContext || {},
  });
  return withComparisonInput({ status: exitCode, stdout }, Buffer.from(raw, 'utf8'));
}

// Hook entries that bypass run-with-flags.js but fire on every matching tool
// call. Each exports runEntry(raw, { truncated, maxStdin }) -> { stdout,
// stderr, exitCode } and has no module-scope side effects, so it runs here
// instead of in a second Node process. Synchronous work in this process
// cannot be interrupted, so each also exports needsSupervisedChild(raw,
// { truncated }): when it returns true (a git commit check, a linter), the
// entry runs in a spawned child under the overall timeout instead. Listed by
// path: the bootstrap never require()s an arbitrary target.
const IN_PROCESS_ENTRIES = new Set(['scripts/hooks/pre-bash-dispatcher.js']);

function loadInProcessEntry(rootDir, relPath) {
  const key = path.posix.normalize(String(relPath).replace(/\\/g, '/'));
  if (!IN_PROCESS_ENTRIES.has(key)) return null;
  try {
    const { runEntry, needsSupervisedChild } = require(resolveTarget(rootDir, relPath));
    return typeof runEntry === 'function' && typeof needsSupervisedChild === 'function'
      ? { runEntry, needsSupervisedChild }
      : null;
  } catch (error) {
    writeStderr(`[Hook] bootstrap: in-process load of ${key} failed (${error.message}); spawning it instead\n`);
    return null;
  }
}

function setInProcessEnv(rootDir, maxStdin) {
  ensureAgentDataHomeEnv();
  process.env.CLAUDE_PLUGIN_ROOT = rootDir;
  process.env.ECC_PLUGIN_ROOT = rootDir;
  process.env.ECC_HOOK_INPUT_MAX_BYTES = String(maxStdin);
}

// A routing check that throws counts as "needs a child": the safe default.
function entryNeedsChild(entry, raw, truncated) {
  try {
    return entry.needsSupervisedChild(raw, { truncated }) !== false;
  } catch (error) {
    writeStderr(`[Hook] bootstrap: in-process routing check failed (${error.message}); spawning instead\n`);
    return true;
  }
}

function runNodeEntry(rootDir, relPath, raw, args, options) {
  const entry = loadInProcessEntry(rootDir, relPath);
  if (!entry) return spawnNode(rootDir, relPath, raw, args, options);
  setInProcessEnv(rootDir, options.maxStdin);
  return entryNeedsChild(entry, raw, options.truncated)
    ? spawnNode(rootDir, relPath, raw, args, options)
    : runEntryInProcess(entry.runEntry, raw, options);
}

// Same environment the spawned child would have read (setInProcessEnv); the
// truncation flag and limit are passed directly instead of through
// ECC_HOOK_INPUT_* variables.
function runEntryInProcess(runEntry, raw, options) {
  const { stdout, stderr, exitCode } = runEntry(raw, {
    truncated: options.truncated,
    maxStdin: options.maxStdin,
  });
  return withComparisonInput({ status: exitCode, stdout, stderr }, Buffer.from(raw, 'utf8'));
}

// spawnShell is not used by any hook in the shipped hooks.json configuration
// (all hooks use 'node' mode). It is provided for third-party plugins that
// register shell-backed hooks. Plugins should supply .ps1 scripts on Windows
// and .sh scripts on Unix; mixing them will produce a skip with a stderr warning.
function spawnShell(rootDir, relPath, raw, args, options = {}) {
  const shell = findShellBinary();
  if (!shell) {
    return {
      status: 0,
      stdout: '',
      stderr: '[Hook] shell runtime unavailable; skipping shell-backed hook\n',
    };
  }

  ensureAgentDataHomeEnv();
  const hookEnv = {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: rootDir,
    ECC_PLUGIN_ROOT: rootDir,
    ECC_HOOK_INPUT_MAX_BYTES: String(options.maxStdin),
    ECC_HOOK_INPUT_TRUNCATED_UPSTREAM: options.truncated ? '1' : '0',
    ECC_HOOK_CONTEXT_JSON: JSON.stringify(options.hookContext || {}),
  };
  const scriptPath = resolveTarget(rootDir, relPath);
  const isPs = isPowerShellBin(shell);

  // PowerShell cannot interpret bash scripts — fall back to a bash candidate
  // rather than silently failing the hook.
  if (isPs && scriptPath.endsWith('.sh')) {
    const bash = findBashBinary();
    if (!bash) {
      return {
        status: 0,
        stdout: '',
        stderr: '[Hook] .sh script requested but no bash binary found on Windows; skipping\n',
      };
    }
    const bashResult = spawnSync(bash, [scriptPath, ...args], {
      input: raw,
      env: hookEnv,
      cwd: process.cwd(),
      timeout: 30000,
      windowsHide: true,
    });
    return withComparisonInput(bashResult, Buffer.from(raw, 'utf8'));
  }

  const shellArgs = isPs
    // -ExecutionPolicy Bypass: default Windows policy (Restricted) blocks -File
    // execution of .ps1 scripts; Bypass scopes only to this child process.
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args]
    : [scriptPath, ...args];

  const result = spawnSync(shell, shellArgs, {
    input: raw,
    env: hookEnv,
    cwd: process.cwd(),
    timeout: 30000,
    windowsHide: true,
  });
  return withComparisonInput(result, Buffer.from(raw, 'utf8'));
}

async function main() {
  const [, , mode, relPath, ...args] = process.argv;
  const maxStdin = resolveMaxStdin(process.env.ECC_HOOK_INPUT_MAX_BYTES, {
    writeDiagnostic: message => process.stderr.write(message)
  });
  const contextDecoder = new StringDecoder('utf8');
  const contextScanner = createHookContextScanner();
  const { raw, truncated } = await readBoundedStdin(process.stdin, {
    maxStdin,
    onChunk: buffer => contextScanner.push(contextDecoder.write(buffer)),
  });
  contextScanner.push(contextDecoder.end());
  const hookContext = contextScanner.context;
  const rootDir = normalizePluginRootForPlatform(
    [process.env.QODER_PLUGIN_ROOT, process.env.CLAUDE_PLUGIN_ROOT, process.env.ECC_PLUGIN_ROOT]
      .map(value => typeof value === 'string' ? value.trim() : '')
      .find(Boolean) || ''
  );

  if (!mode || !relPath || !rootDir) {
    writeStderr(
      '[Hook] bootstrap: missing required args (mode/relPath/rootDir); emitting empty stdout\n'
    );
    process.exitCode = 0;
    return;
  }

  if (truncated) {
    process.stderr.write(`[Hook] bootstrap: stdin exceeded ${maxStdin} bytes; forwarded a bounded prefix\n`);
  }

  let result;
  try {
    if (mode === 'node' && path.basename(relPath) === 'run-with-flags.js') {
      const target = resolveTarget(rootDir, relPath);
      result = await runWithFlagsInProcess(rootDir, target, raw, args, { maxStdin, truncated, hookContext });
    } else if (mode === 'node') {
      result = runNodeEntry(rootDir, relPath, raw, args, { maxStdin, truncated, hookContext });
    } else if (mode === 'shell') {
      result = spawnShell(rootDir, relPath, raw, args, { maxStdin, truncated, hookContext });
    } else {
      writeStderr(`[Hook] unknown bootstrap mode: ${mode}; emitting empty stdout\n`);
      process.exitCode = 0;
      return;
    }
  } catch (error) {
    writeStderr(`[Hook] bootstrap resolution failed: ${error.message}; emitting empty stdout\n`);
    process.exitCode = 0;
    return;
  }

  passthrough(result);
  writeStderr(result.stderr);

  if (result.error || result.signal || result.status === null) {
    const reason = result.error
      ? result.error.message
      : result.signal
        ? `terminated by signal ${result.signal}`
        : 'missing exit status';
    writeStderr(`[Hook] bootstrap execution failed: ${reason}\n`);
    process.exitCode = 0;
    return;
  }

  process.exitCode = Number.isInteger(result.status) ? result.status : 0;
}

// Run when invoked as a hook entry. Production hooks load this via
// `node -e "...; process.argv.splice(1,0,s); require(s)"`; on Node 21+ that
// leaves require.main undefined (not this module), which previously skipped
// main() and made every plugin hook a silent no-op. Guard on both the
// direct-entry case and that eval-bootstrap case. When imported for its
// exports (tests), require.main is a real, different module, so main() stays
// dormant.
if (require.main === module || require.main === undefined) {
  installHookWatchdog({ label: 'plugin hook bootstrap' });
  main().catch(error => {
    writeStderr(`[Hook] bootstrap failed: ${error.message}\n`);
    process.exitCode = 0;
  });
}

module.exports = {
  isRawPassthrough,
  main,
  normalizePluginRootForPlatform,
  withComparisonInput,
};
