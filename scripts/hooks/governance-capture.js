#!/usr/bin/env node
/**
 * Governance Event Capture Hook
 *
 * PreToolUse/PostToolUse hook that detects governance-relevant events
 * and writes them to the governance_events table in the state store.
 *
 * Captured event types:
 *   - secret_detected: Hardcoded secrets in tool input/output
 *   - policy_violation: Actions that violate configured policies
 *   - security_finding: Security-relevant tool invocations
 *   - approval_requested: Operations requiring explicit approval
 *   - hook_input_truncated: Hook input exceeded the safe inspection limit
 *
 * Enable: Set ECC_GOVERNANCE_CAPTURE=1
 * Configure session: Set ECC_SESSION_ID for session correlation
 */

'use strict';

const crypto = require('crypto');
const { isElevatedPowerShellCommand } = require('../lib/powershell-destructive-command');
const { getHookEventName, getToolResultText } = require('./hook-input');

const MAX_STDIN = 1024 * 1024;
let destructiveCommandClassifier = null;

function classifyDestructiveCommand(toolName, command) {
  if (!destructiveCommandClassifier) {
    destructiveCommandClassifier = require('./gateguard-fact-force').classifyDestructiveCommand;
  }
  return destructiveCommandClassifier(toolName, command);
}

// Patterns that indicate potential hardcoded secrets
const ENV_REF_EXEMPTION = String.raw`(?:\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)|process\.env(?:\.[A-Za-z_$][\w$]*|\[\\?["'][A-Za-z_$][\w$]*\\?["']\]))`;
const GENERIC_SECRET_KEY_RE = /(?:secret|password|token|api[_-]?key)\s*[:=]\s*/gi;
const SIMPLE_ENV_VAR_RE = /\$[A-Za-z_]\w*/y;
const JS_ENV_REF_RE = /process\.env(?:\.[A-Za-z_$][\w$]*|\[["'][A-Za-z_$][\w$]*["']\])/iy;
const BRACED_VAR_OPEN_RE = /\$\{[A-Za-z_]\w*/y;
const BRACED_OP_RE = /(:[-=+?]|[-=+?])/y;
const METHOD_CALL_RE = /\.[A-Za-z_$][\w$]*[ \t]*\(/y;
const NEXT_LINE_ASSIGN_RE = /^[A-Za-z_]\w*[ \t]*=/;

function isEmptyAssignmentNewline(text, sepStart, valueStart) {
  const sep = text.slice(sepStart, valueStart);
  if (!sep.includes('\n') && !sep.includes('\r')) return false;
  const lineStart = Math.max(text.lastIndexOf('\n', valueStart - 1), text.lastIndexOf('\r', valueStart - 1)) + 1;
  const indent = text.slice(lineStart, valueStart);
  if (indent.length === 0) return true;
  return NEXT_LINE_ASSIGN_RE.test(text.slice(valueStart));
}

function matchBracedEnvBody(text, start, depth, failed) {
  let i = start;
  let hasLiteral = false;
  while (i < text.length && text[i] !== '}') {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length) { hasLiteral = true; i += 2; continue; }
        const nested = matchEnvRef(text, i, depth + 1, failed);
        if (nested) { if (nested.hasLiteral) hasLiteral = true; i = nested.end; }
        else { hasLiteral = true; i += 1; }
      }
      if (i < text.length && text[i] === '"') i += 1;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if ((end < 0 ? text.length : end) > i + 1) hasLiteral = true;
      i = end < 0 ? text.length : end + 1;
    } else {
      const nested = matchEnvRef(text, i, depth + 1, failed);
      if (nested) { if (nested.hasLiteral) hasLiteral = true; i = nested.end; }
      else { hasLiteral = true; i += 1; }
    }
  }
  return i < text.length && text[i] === '}' ? { end: i + 1, hasLiteral } : null;
}

function matchEnvRef(text, start, depth = 0, failed = null) {
  if (depth > 16 || (failed && failed.has(start))) return null;
  BRACED_VAR_OPEN_RE.lastIndex = start;
  const braced = BRACED_VAR_OPEN_RE.exec(text);
  if (braced) {
    let i = start + braced[0].length;
    if (text[i] === '}') return { end: i + 1, hasLiteral: false };
    BRACED_OP_RE.lastIndex = i;
    const op = BRACED_OP_RE.exec(text);
    const parsed = op ? matchBracedEnvBody(text, i + op[0].length, depth, failed) : null;
    if (!parsed && failed) failed.add(start);
    return parsed;
  }
  SIMPLE_ENV_VAR_RE.lastIndex = start;
  const simple = SIMPLE_ENV_VAR_RE.exec(text);
  if (simple) return { end: start + simple[0].length, hasLiteral: false };
  JS_ENV_REF_RE.lastIndex = start;
  const jsRef = JS_ENV_REF_RE.exec(text);
  return jsRef ? { end: start + jsRef[0].length, hasLiteral: false } : null;
}

function skipHorizontal(text, i) {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i;
}

function skipFallbackOperator(text, i) {
  const next = skipHorizontal(text, i);
  const op = /^(?:\|\||\?\?|\+)/.exec(text.slice(next, next + 2));
  return op ? skipHorizontal(text, next + op[0].length) : -1;
}

function consumeDoubleQuotedValue(text, start, state, failed) {
  let i = start + 1;
  let segLen = 0;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === '\\' && i + 1 < text.length) {
      state.hasLiteral = true; segLen += 2; state.totalLen += 2; i += 2;
      continue;
    }
    const envRef = matchEnvRef(text, i, 0, failed);
    if (envRef) {
      state.sawEnvRef = true;
      if (envRef.hasLiteral) state.hasLiteral = true;
      segLen += envRef.end - i; i = envRef.end;
    } else {
      state.hasLiteral = true; segLen += 1; state.totalLen += 1; i += 1;
    }
  }
  if (state.first) state.firstSegLen = segLen;
  return i < text.length && text[i] === '"' ? i + 1 : i;
}

function consumeSingleQuotedValue(text, start, state) {
  const end = text.indexOf("'", start + 1);
  const innerLen = (end < 0 ? text.length : end) - (start + 1);
  if (innerLen > 0) { state.hasLiteral = true; state.totalLen += innerLen; }
  if (state.first) { state.firstSegIsSingle = true; state.firstSegLen = innerLen; }
  return end < 0 ? text.length : end + 1;
}

function consumeBareOrEnvValue(text, start, state, failed) {
  const envRef = matchEnvRef(text, start, 0, failed);
  if (envRef) {
    state.sawEnvRef = true;
    if (envRef.hasLiteral) state.hasLiteral = true;
    if (state.first) state.firstSegLen = envRef.end - start;
    return envRef.end;
  }
  if (!state.first && !state.sawEnvRef) {
    METHOD_CALL_RE.lastIndex = start;
    if (METHOD_CALL_RE.test(text)) return -1;
  }
  let i = start;
  while (i < text.length && !/[\s"'`,;}\]]/.test(text[i])) {
    if (i > start && (text[i] === '$' || text[i] === 'p' || text[i] === 'P') && matchEnvRef(text, i, 0, failed)) break;
    if (state.sawEnvRef && (text[i] === '+' || (text[i] === '|' && text[i + 1] === '|') || (text[i] === '?' && text[i + 1] === '?'))) break;
    i += 1;
  }
  if (i === start) return -1;
  state.hasLiteral = true;
  state.totalLen += i - start;
  if (state.first) state.firstSegLen = i - start;
  return i;
}

function scanRawSecretValue(text, start, failed) {
  const state = { sawEnvRef: false, hasLiteral: false, totalLen: 0, firstSegIsSingle: false, firstSegLen: 0, first: true };
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (/[\s,;}\]]/.test(ch)) {
      const afterOp = state.sawEnvRef && !state.hasLiteral ? skipFallbackOperator(text, i) : -1;
      if (afterOp < 0) break;
      i = afterOp; state.first = false; continue;
    }
    if (ch === '"') i = consumeDoubleQuotedValue(text, i, state, failed);
    else if (ch === "'") i = consumeSingleQuotedValue(text, i, state);
    else if (state.sawEnvRef && !state.hasLiteral && (ch === '+' || (ch === '|' && text[i + 1] === '|') || (ch === '?' && text[i + 1] === '?'))) {
      i = skipHorizontal(text, i + (ch === '+' ? 1 : 2));
    } else {
      const next = consumeBareOrEnvValue(text, i, state, failed);
      if (next < 0) break;
      i = next;
    }
    state.first = false;
  }
  return state;
}

function hasGenericSecretRaw(text) {
  GENERIC_SECRET_KEY_RE.lastIndex = 0;
  const failed = new Set();
  let match;
  while ((match = GENERIC_SECRET_KEY_RE.exec(text))) {
    const valueStart = match.index + match[0].length;
    if (!text[valueStart]) continue;
    if (isEmptyAssignmentNewline(text, match.index, valueStart)) continue;
    const s = scanRawSecretValue(text, valueStart, failed);
    if (s.sawEnvRef) {
      if (s.hasLiteral) return true;
      continue;
    }
    if (s.hasLiteral && (s.totalLen >= 8 || (s.firstSegIsSingle && s.firstSegLen >= 8))) return true;
  }
  return false;
}

const GENERIC_SECRET_SERIALIZED = new RegExp(
  String.raw`(?:secret|password|token|api[_-]?key)\s*[:=]\s*(?:\\"(?!${ENV_REF_EXEMPTION}\\")(?:\\\\\\\\|\\\\\\"|\\\\(?!")|\\(?!")|[^"\\]){8,}|"(?!${ENV_REF_EXEMPTION}")(?:\\"|[^"]){8,}|'[^']{8,}|(?!${ENV_REF_EXEMPTION}(?=$|[\r\n,;}\]]|"(?=$|[,}\]])|\\(?:[nrftbv]|u00(?:0[9a-dA-D]|20))|[ \t]+(?:$|[\r\n;,}\]]|"(?=$|[,}\]])|\\(?:[nrftbv]|u00(?:0[9a-dA-D]|20))|(?![ \t]|\|\||\?\?|\+))))(?:\\\\|\\(?![nrftbv]|u00(?:0[9a-dA-D]|20))|[^\s"'\`,;}\]\\]){8,})`,
  'i'
);

const SECRET_PATTERNS = [
  { name: 'aws_key', pattern: /(?:AKIA|ASIA)[A-Z0-9]{16}/i },
  { name: 'generic_secret', test: hasGenericSecretRaw, serializedPattern: GENERIC_SECRET_SERIALIZED },
  { name: 'private_key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/ },
  { name: 'jwt', pattern: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  // JSON.stringify escapes control characters; tokens after those escapes still count.
  { name: 'github_token', pattern: /(?:\b|(?<=\\(?:[nrftbv0]|u00[01][0-9a-fA-F])))(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{12,})/ },
  { name: 'api_key', pattern: /(?:\b|(?<=\\(?:[nrftbv0]|u00[01][0-9a-fA-F])))sk-[A-Za-z0-9_-]{20,}/ },
];

// Tool names that represent security-relevant operations
const SECURITY_RELEVANT_TOOLS = new Set([
  'Bash', // Could execute arbitrary commands
  'PowerShell',
]);

// Commands that require governance approval
const APPROVAL_COMMANDS = [
  /git\s+push\s+.*--force/,
  /git\s+reset\s+--hard/,
  /rm\s+-rf?\s/,
  /DROP\s+(?:TABLE|DATABASE)/i,
  /DELETE\s+FROM\s+\w+\s*(?:;|$)/i,
];

// File patterns that indicate policy-sensitive paths
const SENSITIVE_PATHS = [
  /\.env(?:\.|$)/,
  /credentials/i,
  /secrets?\./i,
  /\.pem$/,
  /\.key$/,
  /id_rsa/,
];

/**
 * Generate a unique event ID.
 */
function generateEventId() {
  return `gov-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const val of Object.values(value)) collectStrings(val, out);
  }
  return out;
}

function stripAnsi(str) {
  if (typeof str !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1b(?:\[[0-9;:?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|\([A-Z]|[A-Z])/g, '');
}

/**
 * Scan text content for hardcoded secrets.
 * Returns array of { name, match } for each detected secret.
 */
function detectSecrets(text, options = {}) {
  if (!text || typeof text !== 'string') return [];

  const normalized = stripAnsi(text);
  const candidates = normalized === text ? [text] : [text, normalized];
  const serialized = Boolean(options && options.serialized);
  const findings = [];
  for (const { name, pattern, serializedPattern, test } of SECRET_PATTERNS) {
    const matched = candidates.some(candidate =>
      serialized && serializedPattern
        ? serializedPattern.test(candidate)
        : test
          ? test(candidate)
          : pattern.test(candidate)
    );
    if (matched) {
      findings.push({ name });
    }
  }
  return findings;
}

/**
 * Check if a command requires governance approval.
 */
function detectApprovalRequired(command) {
  if (!command || typeof command !== 'string') return [];

  const findings = [];
  for (const pattern of APPROVAL_COMMANDS) {
    if (pattern.test(command)) {
      findings.push({ pattern: pattern.source });
    }
  }
  return findings;
}

/**
 * Check if a file path is policy-sensitive.
 */
function detectSensitivePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;

  return SENSITIVE_PATHS.some(pattern => pattern.test(filePath));
}

function fingerprintCommand(command) {
  if (!command || typeof command !== 'string') return null;
  return crypto.createHash('sha256').update(command).digest('hex').slice(0, 12);
}

function summarizeCommand(command) {
  if (!command || typeof command !== 'string') {
    return {
      commandName: null,
      commandFingerprint: null,
    };
  }

  const trimmed = command.trim();
  if (!trimmed) {
    return {
      commandName: null,
      commandFingerprint: null,
    };
  }

  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    return {
      commandName: null,
      commandFingerprint: fingerprintCommand(trimmed),
    };
  }

  const firstToken = trimmed.split(/\s+/)[0] || '';
  // Static method invocations can attach their arguments to the first token,
  // for example `[IO.File]::Delete('private-path')`. Keep the operation name
  // while excluding attached argument content from governance evidence.
  const operation = firstToken.split('(', 1)[0].replace(/^['"]|['"]$/g, '');
  let commandName = null;
  if (/^\[(?:[A-Za-z_][\w]*\.)*[A-Za-z_][\w]*\]::[A-Za-z_][\w-]*$/.test(operation)) {
    commandName = operation;
  } else if (/^[A-Za-z_][A-Za-z0-9_.:\\/-]*$/.test(operation)) {
    commandName = operation.split(/[\\/]/).pop() || null;
  }

  return {
    commandName,
    commandFingerprint: fingerprintCommand(trimmed),
  };
}

function emitGovernanceEvent(event) {
  process.stderr.write(`[governance] ${JSON.stringify(event)}\n`);
}

/**
 * Analyze a hook input payload and return governance events to capture.
 *
 * @param {Object} input - Parsed hook input (tool_name, tool_input, tool_response)
 * @param {Object} [context] - Additional context (sessionId, hookPhase)
 * @returns {Array<Object>} Array of governance event objects
 */
function analyzeForGovernanceEvents(input, context = {}) {
  const events = [];
  const rawToolName = input.tool_name || '';
  const normalizedToolName = String(rawToolName).toLowerCase();
  const toolName = normalizedToolName === 'powershell'
    ? 'PowerShell'
    : normalizedToolName === 'bash' ? 'Bash' : rawToolName;
  const toolInput = input.tool_input || {};
  const toolOutput = getToolResultText(input);
  const sessionId = context.sessionId || null;
  const hookPhase = context.hookPhase || 'unknown';

  // 1. Secret detection in raw tool input string values (avoids JSON.stringify
  // escape and length mismatches across backslashes, quotes, and control chars)
  const inputStrings = typeof toolInput === 'object' && toolInput !== null
    ? collectStrings(toolInput)
    : [String(toolInput)];
  const inputSecrets = [];
  const seenInputTypes = new Set();
  for (const str of inputStrings) {
    for (const finding of detectSecrets(str)) {
      if (!seenInputTypes.has(finding.name)) {
        seenInputTypes.add(finding.name);
        inputSecrets.push(finding);
      }
    }
  }
  const outputSecrets = detectSecrets(toolOutput);
  const allSecrets = [...inputSecrets, ...outputSecrets];

  if (allSecrets.length > 0) {
    events.push({
      id: generateEventId(),
      sessionId,
      eventType: 'secret_detected',
      payload: {
        toolName,
        hookPhase,
        secretTypes: allSecrets.map(s => s.name),
        location: inputSecrets.length > 0 ? 'input' : 'output',
        severity: 'critical',
      },
      resolvedAt: null,
      resolution: null,
    });
  }

  // 2. Approval-required commands. Bash retains its existing approval
  // patterns. PowerShell consumes the exact classifier result used by
  // GateGuard so denial and governance evidence cannot drift apart.
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = toolInput.command || '';
    const matchedPatterns = toolName === 'PowerShell'
      ? classifyDestructiveCommand(toolName, command)
      : detectApprovalRequired(command).map(finding => finding.pattern);
    const commandSummary = summarizeCommand(command);

    if (matchedPatterns.length > 0) {
      events.push({
        id: generateEventId(),
        sessionId,
        eventType: 'approval_requested',
        payload: {
          toolName,
          hookPhase,
          ...commandSummary,
          matchedPatterns,
          severity: 'high',
        },
        resolvedAt: null,
        resolution: null,
      });
    }
  }

  // 3. Policy violation: writing to sensitive paths
  const filePath = toolInput.file_path || toolInput.path || '';
  if (filePath && detectSensitivePath(filePath)) {
    events.push({
      id: generateEventId(),
      sessionId,
      eventType: 'policy_violation',
      payload: {
        toolName,
        hookPhase,
        filePath: filePath.slice(0, 200),
        reason: 'sensitive_file_access',
        severity: 'warning',
      },
      resolvedAt: null,
      resolution: null,
    });
  }

  // 4. Security-relevant tool usage tracking
  if (SECURITY_RELEVANT_TOOLS.has(toolName) && hookPhase === 'post') {
    const command = toolInput.command || '';
    const hasElevated = toolName === 'PowerShell'
      ? isElevatedPowerShellCommand(command)
      : /sudo\s/.test(command) || /chmod\s/.test(command) || /chown\s/.test(command);
    const commandSummary = summarizeCommand(command);

    if (hasElevated) {
      events.push({
        id: generateEventId(),
        sessionId,
        eventType: 'security_finding',
        payload: {
          toolName,
          hookPhase,
          ...commandSummary,
          reason: 'elevated_privilege_command',
          severity: 'medium',
        },
        resolvedAt: null,
        resolution: null,
      });
    }
  }

  return events;
}

/**
 * Core hook logic — exported so run-with-flags.js can call directly.
 *
 * @param {string} rawInput - Raw JSON string from stdin
 * @returns {string} The original input (pass-through)
 */
function run(rawInput, options = {}) {
  // Gate on feature flag
  if (String(process.env.ECC_GOVERNANCE_CAPTURE || '').toLowerCase() !== '1') {
    return rawInput;
  }

  const sessionId = process.env.ECC_SESSION_ID || null;
  let input = null;
  try {
    input = JSON.parse(rawInput);
  } catch {
    input = null;
  }
  const hookPhase = getHookEventName(input, rawInput) || options.hookEventName || 'unknown';

  if (options.truncated) {
    emitGovernanceEvent({
      id: generateEventId(),
      sessionId,
      eventType: 'hook_input_truncated',
      payload: {
        hookPhase: hookPhase.startsWith('Pre') ? 'pre' : 'post',
        sizeLimitBytes: options.maxStdin || MAX_STDIN,
        severity: 'warning',
      },
      resolvedAt: null,
      resolution: null,
    });
  }

  if (!input) return rawInput;
  try {
    const events = analyzeForGovernanceEvents(input, {
      sessionId,
      hookPhase: hookPhase.startsWith('Pre') ? 'pre' : 'post',
    });

    if (events.length > 0) {
      for (const event of events) {
        emitGovernanceEvent(event);
      }
    }
  } catch {
    // Never block the tool pipeline.
  }

  return rawInput;
}

// ── stdin entry point ────────────────────────────────
if (require.main === module) {
  let raw = '';
  let truncated = /^(1|true|yes)$/i.test(String(process.env.ECC_HOOK_INPUT_TRUNCATED || ''));
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (raw.length < MAX_STDIN) {
      const remaining = MAX_STDIN - raw.length;
      raw += chunk.substring(0, remaining);
      if (chunk.length > remaining) {
        truncated = true;
      }
    } else {
      truncated = true;
    }
  });

  process.stdin.on('end', () => {
    const result = run(raw, {
      truncated,
      maxStdin: Number(process.env.ECC_HOOK_INPUT_MAX_BYTES) || MAX_STDIN,
    });
    process.stdout.write(result);
  });
}

module.exports = {
  APPROVAL_COMMANDS,
  SECRET_PATTERNS,
  SECURITY_RELEVANT_TOOLS,
  SENSITIVE_PATHS,
  analyzeForGovernanceEvents,
  detectApprovalRequired,
  detectSecrets,
  detectSensitivePath,
  generateEventId,
  run,
};
