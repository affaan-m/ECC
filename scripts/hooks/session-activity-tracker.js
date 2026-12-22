#!/usr/bin/env node
/**
 * Session Activity Tracker Hook
 *
 * PostToolUse hook that records sanitized per-tool activity to
 * ~/.claude/metrics/tool-usage.jsonl for ECC2 metric sync.
 */

'use strict';

const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const { readFileTail } = require('../lib/file-tail');
const { sanitizeSessionId } = require('../lib/session-bridge');
const {
  appendFile,
  getClaudeDir,
  stripAnsi,
} = require('../lib/utils');

const MAX_STDIN = 1024 * 1024;
const METRICS_FILE_NAME = 'tool-usage.jsonl';
const FILE_PATH_KEYS = new Set([
  'file_path',
  'file_paths',
  'source_path',
  'destination_path',
  'old_file_path',
  'new_file_path',
]);

// A name that carries a credential word anywhere (`AWS_SECRET_ACCESS_KEY`,
// `DOCKER_AUTH_CONFIG`, `ACCESS_TOKENS`, Docker's `"auth":`), but not
// `tokenizer` or `author`.
const CREDENTIAL_WORD = /secret|token(?!iz)|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|auth\b|auth[_-]?config/i;
// A plain number after a limit such as `max_tokens` or `MAX_THINKING_TOKENS`,
// or a bare `tokens:` count (e.g. `Unexpected tokens: 0`), is a count rather
// than a credential.
function isTokenCount(name, value) {
  const bare = value.replace(/[,;]+$/, '');
  if (!/^\d+$/.test(bare)) return false;
  if (/^tokens$/i.test(name)) return true;
  return /max/i.test(name) && !/secret|api[_-]?key|token(?!s)/i.test(name);
}
// A whole name and its separator. A name starts only where a run of name
// characters starts, so each run is scanned once and long output stays linear
// however long the name is.
const ASSIGNMENT = /(?<![\w.-])([\w.-]+)(["']?)\s*([:=]|\s)\s*/g;
// A quoted value may hold escaped quotes, and one that opens with { or [ is JSON
// that can hold spaces, so it is redacted to the end. A bare value after a quoted
// JSON key ends at the next field; any other (`NAME=a,b`, `secret: a,b`) runs to
// the next space.
const JSON_FIELD_VALUE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{[].*|[^\s,;}\]"']+/y;
const TEXT_VALUE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{[].*|\S+/y;

function redactCredentialValues(text) {
  let redacted = '';
  let copied = 0;
  ASSIGNMENT.lastIndex = 0;
  for (let match = ASSIGNMENT.exec(text); match; match = ASSIGNMENT.exec(text)) {
    if (!CREDENTIAL_WORD.test(match[1])) continue;
    if (match[1].toLowerCase() === 'auth' && !match[0].includes('=') && !match[0].includes(':')) continue;
    if (!match[0].includes('=') && !match[0].includes(':')
      && !/password|token(?!s)|authorization/i.test(match[1])
      && !/^--.*tokens$/i.test(match[1])) continue;
    const authScheme = match[1].toLowerCase() === 'authorization'
      ? /^\S+\s+/.exec(text.slice(match.index + match[0].length))
      : /^(?:bearer|basic|token|bot)\s+/i.exec(text.slice(match.index + match[0].length));
    const valueStart = match.index + match[0].length + (authScheme ? authScheme[0].length : 0);
    const valuePattern = match[2] && match[3] === ':' ? JSON_FIELD_VALUE : TEXT_VALUE;
    valuePattern.lastIndex = valueStart;
    const value = valuePattern.exec(text);
    if (!value || isTokenCount(match[1], value[0])) continue;
    const prefix = match[1].toLowerCase() === 'authorization'
      ? `${text.slice(copied, match.index)}Authorization:`
      : match[1].toLowerCase() === '--token'
        ? `${text.slice(copied, match.index)}--token=`
      : /password/i.test(match[1])
        ? `${text.slice(copied, match.index)}${match[1].replace(/password/i, 'password')}${match[0].slice(match[1].length)}`
        : text.slice(copied, valueStart);
    redacted += `${prefix}<REDACTED>`;
    copied = valueStart + value[0].length;
    ASSIGNMENT.lastIndex = copied;
  }
  return redacted + text.slice(copied);
}

// The JSON values above run to the end of the text with `.*`, and `.` stops
// at \r, U+2028 and U+2029 as well as \n, so all four become spaces first.
const LINE_BREAK = /\r\n?|[\n\u2028\u2029]/g;
// The first line of a PEM or PGP private key. A label may hold digits, as in
// post-bash-command-log.js.
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
// The whole key, up to the END line with the same label, or to the end of the
// text when that line is not in it.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g;

// JWT header detection (same linear-time scheme as post-bash-command-log.js).
// A JWT header is base64url JSON, so it starts with `ey` (`{"`, `{ `) or
// `ew` (`{` followed by a newline or tab). The common `eyJ` form is always
// redacted; other headers must decode to an object with an `alg` field.
function isJwtHeader(header) {
  if (header.startsWith('eyJ')) return true;
  try {
    const decoded = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    return Boolean(decoded && typeof decoded === 'object' && typeof decoded.alg === 'string');
  } catch {
    return false;
  }
}

function mayBeJwtHeader(seg, j) {
  const bytes = Buffer.from(seg.slice(j, j + 4), 'base64url');
  return bytes.length >= 2 && (bytes[1] === 0x22 || bytes[1] === 0x20 || bytes[1] === 0x09 || bytes[1] === 0x0a || bytes[1] === 0x0d);
}

const MAX_HEADER_DECODES = 8;

function findJwtHeader(seg) {
  let decodes = 0;
  for (let j = 0; j + 10 <= seg.length; j++) {
    if (!((j === 0 || seg[j - 1] === '-' || seg[j - 1] === '_') && seg[j] === 'e' && (seg[j + 1] === 'y' || seg[j + 1] === 'w'))) continue;
    if (seg.startsWith('eyJ', j)) return j;
    if (!mayBeJwtHeader(seg, j)) continue;
    if (decodes >= MAX_HEADER_DECODES) return j;
    decodes++;
    if (isJwtHeader(seg.slice(j))) return j;
  }
  return -1;
}

function redactJwtsInChain(chain) {
  if (!chain.includes('.')) return chain;
  const segs = chain.split('.');
  const out = [];
  let i = 0;
  while (i < segs.length) {
    const seg = segs[i];
    if (i + 2 < segs.length && segs[i + 1].length > 0) {
      const start = findJwtHeader(seg);
      if (start >= 0) {
        out.push(`${seg.slice(0, start)}<REDACTED>`);
        i += 3;
        continue;
      }
    }
    out.push(seg);
    i++;
  }
  return out.join('.');
}

function redactSecrets(value) {
  // The credential values cover what governance-capture detects, since tool
  // output such as `cat .env` lands in these summaries too. Keys go first:
  // in `private_key: -----BEGIN ...` the name would take only `-----BEGIN`
  // as its value, and the key pattern would then no longer match.
  const masked = String(value || '')
    .replace(LINE_BREAK, ' ')
    .replace(PRIVATE_KEY_BLOCK, '<REDACTED>')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/\bASIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, '<REDACTED>')
    .replace(/[A-Za-z0-9_.-]+/g, redactJwtsInChain);
  return redactCredentialValues(masked)
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, '<REDACTED>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '<REDACTED>');
}

// True when redactSecrets would hide any part of the text. Line breaks are
// compared as spaces, since redactSecrets turns them into spaces first.
function containsSecrets(value) {
  const text = String(value || '').replace(LINE_BREAK, ' ');
  return redactSecrets(text) !== text;
}

function truncateSummary(value, maxLength = 220) {
  const normalized = stripAnsi(redactSecrets(value)).trim().replace(/\s+/g, ' ');
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function sanitizeParamValue(value, depth = 0) {
  if (depth >= 4) {
    return '[Truncated]';
  }

  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return truncateSummary(value, 160);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.slice(0, 8).map(entry => sanitizeParamValue(entry, depth + 1));
  }

  if (typeof value === 'object') {
    const output = {};
    for (const [key, nested] of Object.entries(value).slice(0, 20)) {
      output[key] = sanitizeParamValue(nested, depth + 1);
    }
    return output;
  }

  return truncateSummary(String(value), 160);
}

function sanitizeInputParams(toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) {
    return '{}';
  }

  try {
    return JSON.stringify(sanitizeParamValue(toolInput));
  } catch {
    return '{}';
  }
}

function pushPathCandidate(paths, value) {
  const candidate = String(value || '').trim();
  if (!candidate) {
    return;
  }
  if (/^(https?:\/\/|app:\/\/|plugin:\/\/|mcp:\/\/)/i.test(candidate)) {
    return;
  }
  if (!paths.includes(candidate)) {
    paths.push(candidate);
  }
}

function pushFileEvent(events, value, action, diffPreview, patchPreview) {
  const candidate = String(value || '').trim();
  if (!candidate) {
    return;
  }
  if (/^(https?:\/\/|app:\/\/|plugin:\/\/|mcp:\/\/)/i.test(candidate)) {
    return;
  }
  const normalizedDiffPreview = typeof diffPreview === 'string' && diffPreview.trim()
    ? diffPreview.trim()
    : undefined;
  const normalizedPatchPreview = typeof patchPreview === 'string' && patchPreview.trim()
    ? patchPreview.trim()
    : undefined;
  if (!events.some(event =>
    event.path === candidate
      && event.action === action
      && (event.diff_preview || undefined) === normalizedDiffPreview
      && (event.patch_preview || undefined) === normalizedPatchPreview
  )) {
    const event = { path: candidate, action };
    if (normalizedDiffPreview) {
      event.diff_preview = normalizedDiffPreview;
    }
    if (normalizedPatchPreview) {
      event.patch_preview = normalizedPatchPreview;
    }
    events.push(event);
  }
}

function sanitizeDiffText(value, maxLength = 96) {
  if (typeof value !== 'string' || !value.trim()) {
    return '';
  }
  return truncateSummary(value, maxLength);
}

function sanitizePatchLines(value, maxLines = 4, maxLineLength = 120) {
  if (typeof value !== 'string' || !value.trim()) {
    return [];
  }

  return stripAnsi(redactSecrets(value))
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, maxLines)
    .map(line => line.length <= maxLineLength ? line : `${line.slice(0, maxLineLength - 3)}...`);
}

function buildReplacementPreview(oldValue, newValue) {
  const before = sanitizeDiffText(oldValue);
  const after = sanitizeDiffText(newValue);
  if (!before && !after) {
    return undefined;
  }
  if (!before) {
    return `-> ${after}`;
  }
  if (!after) {
    return `${before} ->`;
  }
  return `${before} -> ${after}`;
}

function buildCreationPreview(content) {
  const normalized = sanitizeDiffText(content);
  if (!normalized) {
    return undefined;
  }
  return `+ ${normalized}`;
}

function buildPatchPreviewFromReplacement(oldValue, newValue) {
  const beforeLines = sanitizePatchLines(oldValue);
  const afterLines = sanitizePatchLines(newValue);
  if (beforeLines.length === 0 && afterLines.length === 0) {
    return undefined;
  }

  const lines = ['@@'];
  for (const line of beforeLines) {
    lines.push(`- ${line}`);
  }
  for (const line of afterLines) {
    lines.push(`+ ${line}`);
  }
  return lines.join('\n');
}

function buildPatchPreviewFromContent(content, prefix) {
  const lines = sanitizePatchLines(content);
  if (lines.length === 0) {
    return undefined;
  }
  return lines.map(line => `${prefix} ${line}`).join('\n');
}

function buildDiffPreviewFromPatchPreview(patchPreview) {
  if (typeof patchPreview !== 'string' || !patchPreview.trim()) {
    return undefined;
  }

  const lines = patchPreview
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const removed = lines.find(line => line.startsWith('- ') || line.startsWith('-'));
  const added = lines.find(line => line.startsWith('+ ') || line.startsWith('+'));

  if (!removed && !added) {
    return undefined;
  }

  const before = removed ? removed.replace(/^- ?/, '') : '';
  const after = added ? added.replace(/^\+ ?/, '') : '';
  if (before && after) {
    return `${before} -> ${after}`;
  }
  if (before) {
    return `${before} ->`;
  }
  return `-> ${after}`;
}

function inferDefaultFileAction(toolName) {
  const normalized = String(toolName || '').trim().toLowerCase();
  if (normalized.includes('read')) {
    return 'read';
  }
  if (normalized.includes('write')) {
    return 'create';
  }
  if (normalized.includes('edit')) {
    return 'modify';
  }
  if (normalized.includes('delete') || normalized.includes('remove')) {
    return 'delete';
  }
  if (normalized.includes('move') || normalized.includes('rename')) {
    return 'move';
  }
  return 'touch';
}

function actionForFileKey(toolName, key) {
  if (key === 'source_path' || key === 'old_file_path') {
    return 'move';
  }
  if (key === 'destination_path' || key === 'new_file_path') {
    return 'move';
  }
  return inferDefaultFileAction(toolName);
}

function collectFilePaths(value, paths) {
  if (!value) {
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      collectFilePaths(entry, paths);
    }
    return;
  }

  if (typeof value === 'string') {
    pushPathCandidate(paths, value);
    return;
  }

  if (typeof value !== 'object') {
    return;
  }

  for (const [key, nested] of Object.entries(value)) {
    if (FILE_PATH_KEYS.has(key)) {
      collectFilePaths(nested, paths);
      continue;
    }

    if (nested && (Array.isArray(nested) || typeof nested === 'object')) {
      collectFilePaths(nested, paths);
    }
  }
}

function extractFilePaths(toolInput) {
  const paths = [];
  if (!toolInput || typeof toolInput !== 'object') {
    return paths;
  }
  collectFilePaths(toolInput, paths);
  return paths;
}

function fileEventDiffPreview(toolName, value, action) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  if (typeof value.old_string === 'string' || typeof value.new_string === 'string') {
    return buildReplacementPreview(value.old_string, value.new_string);
  }

  if (action === 'create') {
    return buildCreationPreview(value.content || value.file_text || value.text);
  }

  return undefined;
}

function fileEventPatchPreview(value, action) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  if (typeof value.old_string === 'string' || typeof value.new_string === 'string') {
    return buildPatchPreviewFromReplacement(value.old_string, value.new_string);
  }

  if (action === 'create') {
    return buildPatchPreviewFromContent(value.content || value.file_text || value.text, '+');
  }

  if (action === 'delete') {
    return buildPatchPreviewFromContent(value.content || value.old_string || value.file_text, '-');
  }

  return undefined;
}

function runGit(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 2500,
  });

  if (result.error || result.status !== 0) {
    return null;
  }

  return String(result.stdout || '').trim();
}

function gitRepoRoot(cwd) {
  return runGit(['rev-parse', '--show-toplevel'], cwd);
}

const MAX_RELEVANT_PATCH_LINES = 6;
const MAX_KEY_SCAN_BYTES = 1024 * 1024;

function candidateGitPaths(repoRoot, filePath) {
  const resolvedRepoRoot = path.resolve(repoRoot);
  const candidates = [];
  const pushCandidate = value => {
    const candidate = String(value || '').trim();
    if (!candidate || candidates.includes(candidate)) {
      return;
    }
    candidates.push(candidate);
  };

  const absoluteCandidates = path.isAbsolute(filePath)
    ? [path.resolve(filePath)]
    : [
        path.resolve(resolvedRepoRoot, filePath),
        path.resolve(process.cwd(), filePath),
      ];

  for (const absolute of absoluteCandidates) {
    const relative = path.relative(resolvedRepoRoot, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      continue;
    }

    pushCandidate(relative);
    pushCandidate(relative.split(path.sep).join('/'));
    pushCandidate(absolute);
    pushCandidate(absolute.split(path.sep).join('/'));
  }

  return candidates;
}

// A change inside a long key can leave the key's BEGIN line out of the diff,
// so look for it in the file itself. readFileTail reads regular files only, so
// a symlink to a named pipe can't hold the hook up. A file too large to read
// A file too large to read whole here requires fail-closed redaction with a
// distinct scan-limit reason.
function filePrivateKeyRisk(filePath) {
  const tail = readFileTail(filePath, MAX_KEY_SCAN_BYTES);
  if (!tail) return null;
  if (tail.truncated) return 'scan-limit';
  return PRIVATE_KEY_BEGIN.test(tail.text) ? 'private-key' : null;
}

function patchPreviewFromGitDiff(repoRoot, pathCandidates) {
  for (const candidate of pathCandidates) {
    // Git reads a path as a pattern unless told otherwise, so `[ab].pem` would
    // also bring in a.pem's diff, a file the key check below never reads.
    const patch = runGit(
      ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-color', '--unified=1', '--', candidate],
      repoRoot
    );
    if (!patch) {
      continue;
    }

    // The tool-input preview is redacted as one text. Read the diff the same
    // way, context lines and hunk headers included: a credential name on an
    // unchanged line, a key's BEGIN line or a header Git filled in from a
    // nearby line still counts. If redaction would hide anything, keep the
    // separately redacted tool-input preview rather than these lines.
    if (containsSecrets(patch)) {
      return undefined;
    }

    const relevant = patch
      .split(/\r?\n/)
      .filter(line =>
        line.startsWith('@@')
          || (line.startsWith('+') && !line.startsWith('+++'))
          || (line.startsWith('-') && !line.startsWith('---'))
      )
      .slice(0, MAX_RELEVANT_PATCH_LINES);

    if (relevant.length > 0) {
      return relevant.join('\n');
    }
  }

  return undefined;
}

function trackedInGit(repoRoot, pathCandidates) {
  return pathCandidates.some(candidate =>
    runGit(['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', candidate], repoRoot) !== null
  );
}

function enrichFileEventFromWorkingTree(toolName, event) {
  if (!event || typeof event !== 'object' || !event.path) {
    return event;
  }

  const repoRoot = gitRepoRoot(process.cwd());
  if (!repoRoot) {
    return event;
  }

  const pathCandidates = candidateGitPaths(repoRoot, event.path);
  if (pathCandidates.length === 0) {
    return event;
  }

  const tool = String(toolName || '').trim().toLowerCase();
  const tracked = trackedInGit(repoRoot, pathCandidates);
  const redactionReason = pathCandidates.map(candidate => filePrivateKeyRisk(path.resolve(repoRoot, candidate))).find(Boolean);
  if (redactionReason) {
    return {
      path: event.path,
      action: tool.includes('write') && tracked ? 'modify' : event.action,
      diff_preview: '<REDACTED>',
      patch_preview: '<REDACTED>',
      content_redacted: true,
      redaction_reason: redactionReason,
    };
  }
  const patchPreview = patchPreviewFromGitDiff(repoRoot, pathCandidates) || event.patch_preview;
  const diffPreview = buildDiffPreviewFromPatchPreview(patchPreview) || event.diff_preview;

  if (tool.includes('write')) {
    return {
      ...event,
      action: tracked ? 'modify' : event.action,
      diff_preview: diffPreview,
      patch_preview: patchPreview,
    };
  }

  if (tracked && patchPreview) {
    return {
      ...event,
      diff_preview: diffPreview,
      patch_preview: patchPreview,
    };
  }

  return event;
}

function collectFileEvents(toolName, value, events, key = null, parentValue = null) {
  if (!value) {
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      collectFileEvents(toolName, entry, events, key, parentValue);
    }
    return;
  }

  if (typeof value === 'string') {
    if (key && FILE_PATH_KEYS.has(key)) {
      const action = actionForFileKey(toolName, key);
      pushFileEvent(
        events,
        value,
        action,
        fileEventDiffPreview(toolName, parentValue, action),
        fileEventPatchPreview(parentValue, action)
      );
    }
    return;
  }

  if (typeof value !== 'object') {
    return;
  }

  for (const [nestedKey, nested] of Object.entries(value)) {
    if (FILE_PATH_KEYS.has(nestedKey)) {
      collectFileEvents(toolName, nested, events, nestedKey, value);
      continue;
    }

    if (nested && (Array.isArray(nested) || typeof nested === 'object')) {
      collectFileEvents(toolName, nested, events, null, nested);
    }
  }
}

function extractFileEvents(toolName, toolInput) {
  const events = [];
  if (!toolInput || typeof toolInput !== 'object') {
    return events;
  }
  collectFileEvents(toolName, toolInput, events);
  return events;
}

function summarizeInput(toolName, toolInput, filePaths) {
  if (toolName === 'Bash') {
    return truncateSummary(toolInput?.command || 'bash');
  }

  if (filePaths.length > 0) {
    return truncateSummary(`${toolName} ${filePaths.join(', ')}`);
  }

  if (toolInput && typeof toolInput === 'object') {
    const shallow = {};
    for (const [key, value] of Object.entries(toolInput)) {
      if (value === null || value === undefined) {
        continue;
      }
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        shallow[key] = value;
      }
    }
    const serialized = Object.keys(shallow).length > 0 ? JSON.stringify(shallow) : toolName;
    return truncateSummary(serialized);
  }

  return truncateSummary(toolName);
}

// Activity history keeps tool output text only from the adapter's `tool_output`, a
// string, number, boolean or `{ output }`, and redacts it. A structured result is never
// serialized, since an encoding nested in it escapes the redaction patterns.
function summarizeOutput(toolOutput) {
  if (['string', 'number', 'boolean'].includes(typeof toolOutput)) {
    return truncateSummary(String(toolOutput));
  }

  if (toolOutput && typeof toolOutput === 'object' && typeof toolOutput.output === 'string') {
    return truncateSummary(toolOutput.output);
  }

  return '';
}

// Of Claude Code's `tool_response`, only the sizes and flags of a Bash result
// ({ stdout, stderr, interrupted, isImage }) are kept. None of them holds output.
function summarizeToolResponse(response) {
  if (!response || typeof response !== 'object') {
    return '';
  }

  const parts = ['stdout', 'stderr']
    .filter(field => typeof response[field] === 'string')
    .map(field => `${field}: ${response[field].length} chars`);
  if (response.interrupted === true) parts.push('interrupted');
  if (response.isImage === true) parts.push('image');
  return parts.join(', ');
}

function buildActivityRow(input, env = process.env) {
  // Claude Code does not set CLAUDE_HOOK_EVENT_NAME for hook subprocesses.
  // Real hook stdin payloads carry hook_event_name as a JSON field.
  const hookEvent = String(
    input?.hook_event_name || env.CLAUDE_HOOK_EVENT_NAME || ''
  ).trim();
  if (hookEvent && hookEvent !== 'PostToolUse') {
    return null;
  }

  const toolName = String(input?.tool_name || '').trim();
  // The payload identifies the actual harness conversation. Preserve it ahead
  // of inherited environment IDs, which may belong to a parent or concurrent
  // session. Correlating that conversation with a native ECC session requires
  // an explicit binding, not an ownership guess from the environment.
  // Sanitize candidates separately so invalid values retain safe fallbacks.
  const sessionId =
    sanitizeSessionId(input?.session_id) ||
    sanitizeSessionId(env.ECC_SESSION_ID) ||
    sanitizeSessionId(env.CLAUDE_SESSION_ID) ||
    '';
  if (!toolName || !sessionId) {
    return null;
  }

  const toolInput = input?.tool_input || {};
  const inputHasPrivateKey = PRIVATE_KEY_BEGIN.test(JSON.stringify(toolInput));
  const fileEvents = extractFileEvents(toolName, toolInput).map(event => {
    const enriched = enrichFileEventFromWorkingTree(toolName, event);
    if (!inputHasPrivateKey) return enriched;
    return {
      ...enriched,
      diff_preview: '<REDACTED>',
      patch_preview: '<REDACTED>',
      content_redacted: true,
      redaction_reason: 'private-key',
    };
  });
  const filePaths = fileEvents.length > 0
    ? [...new Set(fileEvents.map(event => event.path))]
    : extractFilePaths(toolInput);
  const redactSensitiveInput = fileEvents.some(event => event.content_redacted === true);
  const inputRedactionReason = fileEvents.some(event => event.redaction_reason === 'private-key')
    ? 'private key file'
    : 'content scan limit';
  const persistedFileEvents = fileEvents.map(event => Object.fromEntries(
    Object.entries(event).filter(([key]) => key !== 'content_redacted' && key !== 'redaction_reason')
  ));

  return {
    id: `tool-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`,
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    tool_name: toolName,
    input_summary: summarizeInput(toolName, toolInput, filePaths),
    input_params_json: redactSensitiveInput
      ? JSON.stringify({ redacted: inputRedactionReason, file_paths: filePaths })
      : sanitizeInputParams(toolInput),
    output_summary: input?.tool_response === undefined
      ? summarizeOutput(input?.tool_output)
      : summarizeToolResponse(input.tool_response),
    duration_ms: 0,
    file_paths: filePaths,
    file_events: persistedFileEvents,
  };
}

function run(rawInput) {
  try {
    const input = rawInput.trim() ? JSON.parse(rawInput) : {};
    const row = buildActivityRow(input);
    if (row) {
      appendFile(
        path.join(getClaudeDir(), 'metrics', METRICS_FILE_NAME),
        `${JSON.stringify(row)}\n`
      );
    }
  } catch {
    // Keep hook non-blocking.
  }

  return rawInput;
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (raw.length < MAX_STDIN) {
      const remaining = MAX_STDIN - raw.length;
      raw += chunk.substring(0, remaining);
    }
  });
  process.stdin.on('end', () => {
    process.stdout.write(run(raw));
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  buildActivityRow,
  extractFileEvents,
  extractFilePaths,
  summarizeInput,
  summarizeOutput,
  run,
};
