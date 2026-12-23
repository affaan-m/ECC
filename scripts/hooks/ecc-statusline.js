#!/usr/bin/env node
/**
 * ECC Statusline — statusLine command
 *
 * Displays: model | task | $cost Nt Nf Nm | dir ██░░ N%
 *
 * Registered in settings.json under "statusLine", not in hooks.json.
 * Reads bridge file from ecc-metrics-bridge.js and stdin from Claude Code runtime.
 */

'use strict';

const fs = require('fs');
const { stripVTControlCharacters } = require('node:util');
const os = require('os');
const path = require('path');
const { sanitizeSessionId, readBridge, writeContextObservation } = require('../lib/session-bridge');

const AUTO_COMPACT_BUFFER_PCT = 16.5;
const MAX_STDIN = 1024 * 1024;

/**
 * Format duration from ISO timestamp to now.
 * @param {string} isoTimestamp
 * @returns {string} e.g. "5s", "12m", "1h23m"
 */
function formatDuration(isoTimestamp) {
  if (!isoTimestamp) return '?';
  const elapsed = Math.floor((Date.now() - new Date(isoTimestamp).getTime()) / 1000);
  if (!Number.isFinite(elapsed) || elapsed < 0) return '?';
  if (elapsed < 60) return `${elapsed}s`;
  const mins = Math.floor(elapsed / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
}

function contextRemaining(context) {
  const valid = value => Number.isFinite(value) && value >= 0 && value <= 100;
  if (valid(context?.remaining_percentage)) return context.remaining_percentage;
  return valid(context?.used_percentage) ? 100 - context.used_percentage : null;
}

/**
 * Build context progress bar with ANSI colors.
 * @param {number} remaining - Raw remaining percentage from Claude Code
 * @returns {string} Colored bar string
 */
function buildContextBar(remaining, glyphs) {
  if (remaining === null || remaining === undefined) return '';

  const usableRemaining = Math.max(0, ((remaining - AUTO_COMPACT_BUFFER_PCT) / (100 - AUTO_COMPACT_BUFFER_PCT)) * 100);
  const used = Math.max(0, Math.min(100, Math.round(100 - usableRemaining)));

  const filled = Math.floor(used / 10);
  const bar = (glyphs?.full || '\u2588').repeat(filled)
    + (glyphs?.empty || '\u2591').repeat(10 - filled);

  if (used < 50) return ` \x1b[32m${bar} ${used}%\x1b[0m`;
  if (used < 65) return ` \x1b[33m${bar} ${used}%\x1b[0m`;
  if (used < 80) return ` \x1b[38;5;208m${bar} ${used}%\x1b[0m`;
  return ` \x1b[1;31m${bar} ${used}%\x1b[0m`;
}

/**
 * Read current in-progress task from todos directory.
 * @param {string} sessionId
 * @returns {string} Task activeForm text or empty string
 */
function readCurrentTask(sessionId) {
  try {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) return '';

    const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const todosDir = path.join(claudeDir, 'todos');
    if (!fs.existsSync(todosDir)) return '';

    let latest;
    for (const file of fs.readdirSync(todosDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.startsWith(`${safeSessionId}-agent-`) || !file.name.endsWith('.json')) continue;
      const filename = path.join(todosDir, file.name);
      try {
        const { mtimeMs } = fs.statSync(filename);
        if (!latest || mtimeMs > latest.mtimeMs) latest = { filename, mtimeMs };
      } catch {
        // An agent may have removed its file since readdir.
      }
    }
    if (!latest) return '';

    const todos = JSON.parse(fs.readFileSync(latest.filename, 'utf8').replace(/^\uFEFF/, ''));
    const inProgress = todos.find(t => t.status === 'in_progress');
    return inProgress?.activeForm || '';
  } catch {
    return '';
  }
}

// Keep terminal formatting under the renderer's control, even for multiline tasks.
function displayText(value) {
  if (typeof value !== 'string') return '';
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}

function getEccVersion(plugins) {
  const ecc = plugins.find(p => p.name === 'ecc');
  if (ecc?.version) return ecc.version;
  try {
    return fs.readFileSync(path.join(__dirname, '..', '..', 'VERSION'), 'utf8').trim();
  } catch {
    return '';
  }
}

function sessionDurationMs(cost, bridge) {
  if (Number.isFinite(cost.total_duration_ms) && cost.total_duration_ms >= 0) {
    return cost.total_duration_ms;
  }
  const elapsed = bridge?.first_timestamp
    ? Date.now() - new Date(bridge.first_timestamp).getTime()
    : 0;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : 0;
}

/**
 * Assemble statusline output lines from Claude Code stdin data.
 * @param {object} data - Parsed statusLine stdin JSON
 * @param {object|null} bridge - Session bridge metrics or null
 * @param {string} task - Current in-progress task
 * @returns {string[]} Non-empty output lines
 */
function buildUsageLines(data, bridge, task) {
  const render = require('../lib/statusline-render');
  const remaining = contextRemaining(data.context_window);
  const cost = data.cost || {};
  const dirname = displayText(path.basename(data.workspace?.current_dir || process.cwd()));
  const model = displayText(data.model?.display_name) || 'Claude';
  const taskLabel = displayText(task);

  if (process.env.ECC_STATUSLINE_COMPACT === '1') {
    const segments = [`\x1b[2m${model}\x1b[0m`];
    if (taskLabel) segments.push(`\x1b[1;97m${taskLabel}\x1b[0m`);
    const usage = render.buildUsageLine(data.rate_limits, null, { compact: true });
    if (usage) segments.push(usage);
    segments.push(`\x1b[2m${dirname}\x1b[0m`);
    return [segments.join(render.SEP) + buildContextBar(remaining, render.G)];
  }

  const usageLine = render.buildUsageLine(
    data.rate_limits,
    render.computeCacheStats(data.context_window?.current_usage)
  );

  const durationMs = sessionDurationMs(cost, bridge);
  const sessionLine = render.buildSessionLine({
    model,
    effort: displayText(data.effort?.level),
    fastMode: data.fast_mode === true,
    ctxBar: buildContextBar(remaining, render.G),
    ctxWindowSize: data.context_window?.context_window_size,
    costUsd: cost.total_cost_usd ?? bridge?.total_cost_usd ?? 0,
    linesAdded: cost.total_lines_added || 0,
    linesRemoved: cost.total_lines_removed || 0,
    durationMs,
    task: taskLabel,
  });

  const plugins = render.readInstalledPlugins(undefined, data.workspace?.current_dir || process.cwd());
  const eccLine = render.buildEccLine({
    eccVersion: displayText(getEccVersion(plugins)),
    hooks: render.getHooksSummary(),
    plugins: plugins.map(p => ({ name: displayText(p.name), version: displayText(p.version) })),
    dirname,
  });

  return [usageLine, sessionLine, eccLine].filter(Boolean);
}

function writeStatusline(output) {
  const plain = process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb';
  process.stdout.write(plain ? stripVTControlCharacters(output) : output);
}

function bridgeMetrics(bridge) {
  if (!bridge) return '';
  const parts = [];
  if (Number.isFinite(bridge.total_cost_usd) && bridge.total_cost_usd > 0) {
    parts.push(`$${bridge.total_cost_usd.toFixed(2)}`);
  }
  if (Number.isSafeInteger(bridge.tool_count) && bridge.tool_count > 0) {
    parts.push(`${bridge.tool_count}t`);
  }
  if (Number.isSafeInteger(bridge.files_modified_count) && bridge.files_modified_count > 0) {
    parts.push(`${bridge.files_modified_count}f`);
  }
  const dur = formatDuration(bridge.first_timestamp);
  if (dur !== '?') {
    parts.push(dur);
  }
  return parts.length ? `\x1b[38;5;117m${parts.join(' ')}\x1b[0m` : '';
}

function runStatusline() {
  let input = '';
  const stdinTimeout = setTimeout(() => process.exit(0), 3000);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (input.length < MAX_STDIN) {
      input += chunk.substring(0, MAX_STDIN - input.length);
    }
  });
  process.stdin.on('end', () => {
    clearTimeout(stdinTimeout);
    try {
      const data = JSON.parse(input);
      const model = displayText(data.model?.display_name) || 'Claude';
      const dir = data.workspace?.current_dir || process.cwd();
      const session = data.session_id || '';
      const remaining = contextRemaining(data.context_window);

      const sessionId = sanitizeSessionId(session);
      const bridge = sessionId ? readBridge(sessionId) : null;

      // Publish context separately so this read-only metrics snapshot stays read-only.
      if (sessionId && bridge) {
        try {
          writeContextObservation(sessionId, remaining);
        } catch {
          /* best effort */
        }
      }

      // Current task
      const task = sessionId ? readCurrentTask(sessionId) : '';

      if (process.env.ECC_STATUSLINE_USAGE === '1') {
        writeStatusline(buildUsageLines(data, bridge, task).join('\n'));
        return;
      }

      const metricsStr = bridgeMetrics(bridge);

      // Context bar
      const ctx = buildContextBar(remaining);

      // Build output
      const dirname = displayText(path.basename(dir));
      const segments = [`\x1b[2m${model}\x1b[0m`];

      if (task) {
        segments.push(`\x1b[1;97m${displayText(task)}\x1b[0m`);
      }
      if (metricsStr) {
        segments.push(metricsStr);
      }
      segments.push(`\x1b[2m${dirname}\x1b[0m`);

      writeStatusline(segments.join(' \x1b[2m\u2502\x1b[0m ') + ctx);
    } catch {
      // Silent fail
    }
  });
}

module.exports = { formatDuration, buildContextBar, readCurrentTask, buildUsageLines, MAX_STDIN };

if (require.main === module) runStatusline();
