#!/usr/bin/env node
/**
 * Strategic Compact Suggester
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Runs on PreToolUse or periodically to suggest manual compaction at logical intervals
 *
 * Why manual over auto-compact:
 * - Auto-compact happens at arbitrary points, often mid-task
 * - Strategic compacting preserves context through logical phases
 * - Compact after exploration, before execution
 * - Compact after completing a milestone, before starting next
 *
 * Two signals (#2155):
 * - Tool-call count: first at COMPACT_THRESHOLD (default 50), then every 25.
 * - Context size (primary): the latest assistant `usage` record from the
 *   session transcript, compared against a window-scaled token threshold
 *   (COMPACT_CONTEXT_THRESHOLD; default 160k on a 200k window, 250k on 1M),
 *   re-reminding after every COMPACT_CONTEXT_INTERVAL tokens of growth
 *   (default 60k). Dropping back below the threshold (e.g. after /compact)
 *   re-arms the reminder. Tool count is a weak proxy for window pressure —
 *   a few large reads can fill the window in very few calls, and many tiny
 *   calls can cross 50 while the window is barely used.
 */

const fs = require('fs');
const path = require('path');
const {
  getTempDir,
  readStdinJson,
  log,
  output
} = require('../lib/utils');
const {
  readLatestContextTokens,
  readFileTail,
  resolveContextWindow,
  resolveContextThreshold,
  resolveContextInterval,
  computeContextBucket,
  formatWindowLabel
} = require('../lib/transcript-context');
const { isGateActive, isGateEnabled, gateOwnsTranscript } = require('../lib/context-gate-state');
const { buildPreToolUseAdditionalContext } = require('./pretooluse-visible-output');

const COUNTER_FILE_PREFIX = 'claude-tool-count-';
const CONTEXT_BUCKET_FILE_PREFIX = 'claude-context-bucket-';
const STATE_FILE_PREFIXES = [COUNTER_FILE_PREFIX, CONTEXT_BUCKET_FILE_PREFIX];
const DEFAULT_COMPACT_STATE_TTL_DAYS = 14;

function getCounterRetentionDays() {
  const raw = process.env.COMPACT_STATE_TTL_DAYS;
  if (!raw) return DEFAULT_COMPACT_STATE_TTL_DAYS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_COMPACT_STATE_TTL_DAYS;
}

/**
 * Sweep stale per-session state files from the temp dir.
 *
 * Each session writes `claude-tool-count-<sessionId>` (and, with the context
 * signal, `claude-context-bucket-<sessionId>`) into the OS temp dir; nothing
 * else removes them. Without a sweep these files accumulate one-per-session
 * forever. This helper removes state files whose mtime is older than
 * `retentionDays`, while preserving the active session's files (which are
 * about to be re-written by the caller).
 *
 * The helper never throws; per the always-exit-0 hook contract any
 * filesystem failure is swallowed and logged to stderr.
 *
 * @param {string} tempDir - The temp directory to sweep.
 * @param {number} retentionDays - Files older than this many days are removed.
 * @param {string[]} currentStateFiles - Absolute paths of the active session's
 *   state files; preserved unconditionally.
 */
function cleanupOldCounters(tempDir, retentionDays, currentStateFiles) {
  let entries;
  try {
    entries = fs.readdirSync(tempDir, { withFileTypes: true });
  } catch {
    log('[StrategicCompact] Skipping counter sweep; directory read failed');
    return;
  }

  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const currentBasenames = new Set(currentStateFiles.map(filePath => path.basename(filePath)));

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!STATE_FILE_PREFIXES.some(prefix => entry.name.startsWith(prefix))) continue;
    if (currentBasenames.has(entry.name)) continue;

    const fullPath = path.join(tempDir, entry.name);
    let stats;
    try {
      stats = fs.statSync(fullPath);
    } catch {
      continue;
    }

    // Strict "older than" semantics per the docstring: a file whose mtime
    // sits exactly on the cutoff boundary has age == retentionDays, which
    // is not *older than* retentionDays, so preserve it. Use >= so only
    // strictly older files (mtimeMs < cutoffMs) fall through to deletion.
    if (stats.mtimeMs >= cutoffMs) continue;

    try {
      fs.rmSync(fullPath, { force: true });
    } catch {
      log('[StrategicCompact] Warning: failed to prune a stale counter');
    }
  }
}

/** Write only regular reminder state, without waiting on a FIFO open. */
function writeRegularState(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NONBLOCK || 0), 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Non-regular reminder state');
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, value);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Increment and persist the per-session tool-call counter.
 * Uses fd-based read+write to reduce (but not eliminate) the race window
 * between concurrent hook invocations.
 */
function incrementToolCallCount(counterFile) {
  let count = 1;

  try {
    const fd = fs.openSync(counterFile,
      fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NONBLOCK || 0), 0o600);
    try {
      if (!fs.fstatSync(fd).isFile()) return count;
      const buf = Buffer.alloc(64);
      const bytesRead = fs.readSync(fd, buf, 0, 64, 0);
      if (bytesRead > 0) {
        const parsed = parseInt(buf.toString('utf8', 0, bytesRead).trim(), 10);
        // Clamp to reasonable range — corrupted files could contain huge values
        // that pass Number.isFinite() (e.g., parseInt('9'.repeat(30)) => 1e+29)
        count = (Number.isFinite(parsed) && parsed > 0 && parsed <= 1000000)
          ? parsed + 1
          : 1;
      }
      // Truncate and write new value
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, String(count), 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Preserve the regular-file fallback when descriptor operations fail
    writeRegularState(counterFile, String(count));
  }

  return count;
}

/**
 * Read the last context bucket and whether a missing prior usage left an
 * uncertain drop. The marker remains one integer in the existing state file.
 */
function readContextBucketState(bucketFile) {
  const fallback = { bucket: -1, uncertainDrop: false, lastTokens: null };
  let lastTokens = null;
  try {
    const tail = readFileTail(`${bucketFile}.last-tokens`, 64);
    if (tail && !tail.truncated) {
      const parsed = parseInt(tail.text.trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 0) lastTokens = parsed;
    }
  } catch {
    // The observation file is optional and never blocks the reminder.
  }
  try {
    const tail = readFileTail(bucketFile, 64);
    if (!tail || tail.truncated) return { ...fallback, lastTokens };
    const parsed = parseInt(tail.text.trim(), 10);
    if (!Number.isInteger(parsed)) return { ...fallback, lastTokens };
    if (parsed >= 0 && parsed <= 1000000) return { bucket: parsed, uncertainDrop: false, lastTokens };
    const encoded = -parsed - 2;
    const bucket = Math.floor(encoded / 1000000000);
    const lowTokens = encoded % 1000000000;
    return Number.isInteger(bucket) && bucket >= 0 && bucket <= 1000000
      ? { bucket, uncertainDrop: true, lowTokens, lastTokens }
      : { ...fallback, lastTokens };
  } catch {
    return { ...fallback, lastTokens };
  }
}

function uncertainDropState(bucket, lowTokens) {
  return String(-(bucket * 1000000000 + lowTokens + 2));
}

/**
 * Build the context-size suggestion when the transcript shows the session has
 * crossed into a new context bucket. Returns null when the signal is silent
 * (no transcript, below threshold, disabled, gate active, or already fired
 * for the bucket).
 *
 * Never throws — any transcript or state-file failure silently disables the
 * signal so the hook keeps its always-exit-0 contract.
 */
function buildContextSuggestion(transcriptPath, bucketFile, env) {
  try {
    const usage = readLatestContextTokens(transcriptPath, { ignoreSidechain: true, includePreviousUsage: true });
    if (!usage) return null;

    const { windowTokens, inferred } = resolveContextWindow(usage.tokens, usage.model, env);

    // Defer to the context-gate at/above its threshold: the gate is ordering a
    // checkpoint-and-restart there, and a /compact suggestion in the same
    // band is a contradictory instruction (compaction is the lossy path the
    // gate exists to preempt).
    if (isGateActive({ tokens: usage.tokens, windowTokens, env })
        || (isGateEnabled(env) && gateOwnsTranscript(transcriptPath, env))) return null;

    const threshold = resolveContextThreshold(env, windowTokens);
    if (threshold <= 0) return null; // COMPACT_CONTEXT_THRESHOLD=0 disables

    const interval = resolveContextInterval(env);
    const bucket = computeContextBucket(usage.tokens, threshold, interval);
    const state = readContextBucketState(bucketFile);
    // Older versions accepted numeric prefixes like "2.5" as a two-token
    // interval. Compare that reminder's token count under the corrected policy.
    const partialSetting = [env.COMPACT_CONTEXT_THRESHOLD, env.COMPACT_CONTEXT_INTERVAL]
      .some(value => value && /^[+]?\d/.test(value.trim()) && !/^\d+$/.test(value.trim()));
    const lastBucket = partialSetting && state.lastTokens !== null && state.bucket >= 0
      ? computeContextBucket(state.lastTokens, threshold, interval)
      : state.bucket;
    const missingPriorDrop = !Number.isFinite(usage.previousTokens)
      && (state.lastTokens === null || usage.tokens < state.lastTokens);
    if (bucket < 0) {
      // Back below the threshold, for example after /compact (which keeps the
      // session id). Forget the fired bucket only when the transcript proves
      // the downward crossing. Tail eviction and window inference can produce
      // the same low reading without a compaction, and must not erase the
      // existing integer bucket state.
      const observedDrop = Number.isFinite(usage.previousTokens)
        && usage.previousTokens >= threshold && usage.previousTokens > usage.tokens;
      if (lastBucket >= 0 && observedDrop) writeRegularState(bucketFile, '-1');
      else if (lastBucket >= 0 && missingPriorDrop) {
        writeRegularState(bucketFile, uncertainDropState(lastBucket, usage.tokens));
      }
      return null;
    }

    if (lastBucket >= 0 && missingPriorDrop && bucket <= lastBucket) {
      writeRegularState(bucketFile, uncertainDropState(lastBucket, usage.tokens));
    }
    // A fresh upward crossing is independent evidence after an uncertain drop.
    // It preserves the integer bucket while allowing regrowth into the same
    // bucket after tail eviction or inferred window changes.
    const crossedThreshold = state.uncertainDrop && usage.tokens > state.lowTokens
      && usage.tokens >= threshold;
    if (bucket <= lastBucket && !crossedThreshold) return null;

    writeRegularState(bucketFile, String(bucket));
    writeRegularState(`${bucketFile}.last-tokens`, String(usage.tokens));

    const approxTokens = `${Math.round(usage.tokens / 1000)}k`;
    // Only quote a percentage when the window size was actually detected.
    // Against an assumed 200k default the denominator is a guess, and a
    // "97% of 200k window" line on a 1M session triggers needless compaction.
    const scale = inferred
      ? ''
      : ` (${Math.round((usage.tokens / windowTokens) * 100)}% of ${formatWindowLabel(windowTokens)} window)`;
    return `[StrategicCompact] Context ~${approxTokens} tokens${scale} - consider /compact at the next logical boundary`;
  } catch {
    log('[StrategicCompact] Context signal skipped: state update failed');
    return null;
  }
}

/**
 * Secondary signal: tool-call count at threshold, then every 25 calls.
 * Also silenced while the context-gate is active — the gate check reads
 * the transcript, so it only runs when a count message would fire.
 */
function buildCountSuggestion(count, threshold, transcriptPath) {
  const countWouldFire = count === threshold || (count > threshold && (count - threshold) % 25 === 0);
  if (!countWouldFire || gateOwnsTranscript(transcriptPath, process.env)) return null;
  if (count === threshold) {
    return `[StrategicCompact] ${threshold} tool calls reached - consider /compact if transitioning phases`;
  }
  return `[StrategicCompact] ${count} tool calls - good checkpoint for /compact if context is stale`;
}

function parseHookInput(inputOrRaw) {
  if (inputOrRaw && typeof inputOrRaw === 'object') return inputOrRaw;
  if (typeof inputOrRaw !== 'string' || !inputOrRaw.trim()) return {};
  try {
    return JSON.parse(inputOrRaw);
  } catch {
    return {};
  }
}

/**
 * Exportable run() for in-process execution via run-with-flags.js, which
 * skips the second Node process a stdin-only hook costs on every Edit/Write.
 * Accepts the raw stdin string or a parsed payload.
 */
function runWithInput(inputOrRaw) {
  // Claude Code passes hook input via stdin JSON; session_id is the
  // canonical field (legacy env var, then 'default', as fallbacks) and
  // transcript_path points at the session transcript JSONL used by the
  // context-size signal.
  const input = parseHookInput(inputOrRaw);

  const rawSessionId = (input && typeof input.session_id === 'string' && input.session_id)
    ? input.session_id
    : (process.env.CLAUDE_SESSION_ID || 'default');
  const sessionId = rawSessionId.replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  const transcriptPath = (input && typeof input.transcript_path === 'string') ? input.transcript_path : '';

  const tempDir = getTempDir();
  const counterFile = path.join(tempDir, `${COUNTER_FILE_PREFIX}${sessionId}`);
  const bucketFile = path.join(tempDir, `${CONTEXT_BUCKET_FILE_PREFIX}${sessionId}`);

  // Sweep stale state files (concern 1 of #2156). Cheap, swallows errors,
  // skips the active session's files. See cleanupOldCounters for details.
  cleanupOldCounters(tempDir, getCounterRetentionDays(), [counterFile, bucketFile]);

  const rawThreshold = parseInt(process.env.COMPACT_THRESHOLD || '50', 10);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold > 0 && rawThreshold <= 10000
    ? rawThreshold
    : 50;

  const count = incrementToolCallCount(counterFile);

  const messages = [];

  // Primary signal (#2155): real context size from the transcript's latest
  // usage record. Fires at a window-scaled token threshold and re-fires only
  // after the context grows by another interval step.
  const contextSuggestion = buildContextSuggestion(transcriptPath, bucketFile, process.env);
  if (contextSuggestion) {
    messages.push(contextSuggestion);
  }

  const countSuggestion = buildCountSuggestion(count, threshold, transcriptPath);
  if (countSuggestion) {
    messages.push(countSuggestion);
  }

  // Non-blocking PreToolUse stderr only reaches the debug log, so the
  // suggestion is returned as hookSpecificOutput.additionalContext, the
  // documented way to add context to the next model turn. Both signals share
  // the one stdout payload a hook may emit.
  if (messages.length === 0) return { exitCode: 0 };
  return { exitCode: 0, stderr: messages.join('\n'), additionalContext: messages };
}

function run(inputOrRaw) {
  try {
    return runWithInput(inputOrRaw);
  } catch {
    return { exitCode: 0, stderr: '[StrategicCompact] Error: Unable to update compaction reminder state' };
  }
}

async function main() {
  let input = {};
  try {
    input = await readStdinJson({ timeoutMs: 1000 });
  } catch {
    input = {};
  }
  const result = run(input);
  if (result.stderr) log(result.stderr);
  const stdout = buildPreToolUseAdditionalContext(result.additionalContext);
  if (stdout) output(stdout);
  process.exit(0);
}

if (require.main === module) {
  main().catch(() => {
    console.error('[StrategicCompact] Error: Unable to update compaction reminder state');
    process.exit(0);
  });
}

module.exports = { run };
