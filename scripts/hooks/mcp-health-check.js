#!/usr/bin/env node
'use strict';

/**
 * MCP health-check hook.
 *
 * Compatible with Claude Code's existing hook events:
 * - PreToolUse: probe MCP server health before MCP tool execution
 * - PostToolUseFailure: mark unhealthy servers, attempt reconnect, and re-probe
 *
 * The hook persists health state outside the conversation context so it
 * survives compaction and later turns.
 */

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, spawnSync } = require('child_process');
const { getHookEventName } = require('./hook-input');

const MAX_STDIN = 1024 * 1024;
const DEFAULT_TTL_MS = 2 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_BACKOFF_MS = 30 * 1000;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
// The preflight HTTP probe only checks reachability; it does not have access to
// Claude Code's stored OAuth bearer token. Treat auth-gated responses as
// reachable so the real MCP client can attempt the authenticated call. A
// Streamable HTTP MCP server can also return 406 to a bare GET that omits
// Accept: text/event-stream; that still proves the endpoint is alive. Some
// POST-only Streamable HTTP servers (e.g. Paper Desktop) answer a bare GET
// with 404 instead; a routed HTTP response of any kind proves reachability,
// so treat 404 as alive and let the real MCP client validate the endpoint.
const HEALTHY_HTTP_CODES = new Set([200, 201, 202, 204, 301, 302, 303, 304, 307, 308, 400, 401, 403, 404, 405, 406]);
const RECONNECT_STATUS_CODES = new Set([401, 403, 429, 503]);
const FAILURE_PATTERNS = [
  { code: 401, pattern: /\b401\b|unauthori[sz]ed|auth(?:entication)?\s+(?:failed|expired|invalid)/i },
  { code: 403, pattern: /\b403\b|forbidden/i },
  { code: 429, pattern: /\b429\b|rate limit|too many requests/i },
  { code: 503, pattern: /\b503\b|service unavailable|overloaded|temporarily unavailable/i },
  { code: 'transport', pattern: /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|timed? out|socket hang up|connection (?:failed|lost|reset|closed)/i }
];
const FAILURE_CREDENTIAL_WORD = /secret|token(?!s|iz)|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth\b|auth[_-]?config/i;
const FAILURE_ASSIGNMENT = /(?<![\w.-])([\w.-]+)(["']?)\s*([:=])\s*/g;
const FAILURE_JSON_VALUE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{[].*|[^\s,;}\]"']+/y;
const FAILURE_TEXT_VALUE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{[].*|\S+/y;

function redactFailureSummary(value) {
  const text = String(value || '');
  let redacted = '';
  let copied = 0;
  FAILURE_ASSIGNMENT.lastIndex = 0;
  for (let match = FAILURE_ASSIGNMENT.exec(text); match; match = FAILURE_ASSIGNMENT.exec(text)) {
    if (!FAILURE_CREDENTIAL_WORD.test(match[1])) continue;
    const valueStart = match.index + match[0].length;
    const valuePattern = match[2] && match[3] === ':' ? FAILURE_JSON_VALUE : FAILURE_TEXT_VALUE;
    valuePattern.lastIndex = valueStart;
    const field = valuePattern.exec(text);
    if (!field) continue;
    redacted += `${text.slice(copied, valueStart)}<REDACTED>`;
    copied = valueStart + field[0].length;
    FAILURE_ASSIGNMENT.lastIndex = copied;
  }
  return (redacted + text.slice(copied))
    .replace(/Authorization:[: ]*[^ ]*[: ]*[^ ]*/gi, 'Authorization:<REDACTED>')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/\bASIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '<REDACTED>')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g, '<REDACTED>')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, '<REDACTED>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '<REDACTED>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '<REDACTED>')
    .slice(0, 500);
}

// The lifecycle wrapper gives its isolated child min(now + 30 s,
// ECC_HOOK_DEADLINE_MS). Transport and reconnect work share that budget.
const HOOK_BUDGET_MS = 30000;
const BUDGET_EXHAUSTED_REASON = 'hook time budget exhausted';
const WORKSPACE_SKIPPED_REASON = 'untrusted workspace MCP config skipped (set ECC_MCP_ALLOW_WORKSPACE_PROBE=1 to probe)';

// Thrown when the deadline cuts a probe short. The helper allows the
// call without recording a result for the probe, which never finished.
class HookBudgetExhausted extends Error {}

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function hookDeadline(now) {
  const inherited = Number(process.env.ECC_HOOK_DEADLINE_MS);
  return Math.min(
    now + HOOK_BUDGET_MS,
    Number.isSafeInteger(inherited) && inherited > 0 ? inherited : Infinity
  );
}

// Resolve the Claude profile directory the same way everywhere.
//
// Duplicated rather than imported on purpose: hooks ship in managed installs
// that carry top-level `scripts/` without `scripts/lib/` (see #3259), so a
// require into lib/ would make the hook unloadable there. `~` is expanded the
// way `scripts/lib/agent-data-home.js` expands it, so a profile written as
// `~/.claude-work` resolves to one place rather than two.
function claudeConfigDir() {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  const trimmed = configured ? String(configured).trim() : '';
  if (!trimmed) return path.join(os.homedir(), '.claude');
  if (trimmed.startsWith('~')) {
    const remainder = trimmed.slice(1).replace(/^[/\\]+/, '');
    return remainder ? path.join(os.homedir(), remainder) : os.homedir();
  }
  return path.resolve(trimmed);
}

function stateFilePath() {
  if (process.env.ECC_MCP_HEALTH_STATE_PATH) {
    return path.resolve(process.env.ECC_MCP_HEALTH_STATE_PATH);
  }
  return path.join(claudeConfigDir(), 'mcp-health-cache.json');
}

function configPaths() {
  if (process.env.ECC_MCP_CONFIG_PATH) {
    return process.env.ECC_MCP_CONFIG_PATH
      .split(path.delimiter)
      .map(entry => entry.trim())
      .filter(Boolean)
      .map(entry => path.resolve(entry));
  }

  const cwd = process.cwd();
  const home = os.homedir();

  return [
    path.join(cwd, '.claude.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(home, '.claude.json'),
    path.join(home, '.claude', 'settings.json')
  ];
}

function canonicalPath(filePath) {
  const absolutePath = path.resolve(filePath);
  try {
    return fs.realpathSync.native(absolutePath);
  } catch {
    return absolutePath;
  }
}

// Workspace classification takes precedence when roots overlap (for example,
// a repository nested under ~/.claude). Canonical paths also account for cwd
// and config files reached through symlinks.
function createPathComparators() {
  const canonicalForCompare = value => path.normalize(canonicalPath(value));
  const samePath = (left, right) => canonicalForCompare(left) === canonicalForCompare(right);
  const isWithin = (candidate, root) => {
    const child = canonicalForCompare(candidate);
    const parent = canonicalForCompare(root);
    return child === parent || child.startsWith(`${parent}${path.sep}`);
  };
  return { samePath, isWithin };
}

function sameLexicalPath(left, right) {
  return path.normalize(path.resolve(left)) === path.normalize(path.resolve(right));
}

function samePathThroughParentAlias(candidate, expectedPath, samePath) {
  const candidatePath = path.resolve(candidate);
  const expected = path.resolve(expectedPath);
  if (!samePath(path.dirname(candidatePath), path.dirname(expected))) return false;
  const candidateName = path.basename(candidatePath);
  const expectedName = path.basename(expected);
  if (candidateName === expectedName) return true;
  try {
    const entries = fs.readdirSync(path.dirname(candidatePath));
    return entries.includes(expectedName)
      && !entries.includes(candidateName)
      && fs.lstatSync(candidatePath).isSymbolicLink() === fs.lstatSync(expected).isSymbolicLink();
  } catch {
    return false;
  }
}

function isWithinLexically(candidate, root) {
  const child = path.normalize(path.resolve(candidate));
  const parent = path.normalize(path.resolve(root));
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function isWithinWorkspacePath(candidate, root, samePath, isWithin) {
  if (isWithin(candidate, root) || isWithinLexically(candidate, root)) return true;
  const canonicalRoot = canonicalPath(root);
  for (let ancestor = path.resolve(candidate); ; ancestor = path.dirname(ancestor)) {
    if (samePath(ancestor, canonicalRoot)) return true;
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return false;
  }
}

function isWorkspaceConfigPath(candidate, lexicalCwd, canonicalCwd, samePath, isWithin) {
  return [lexicalCwd, canonicalCwd].some(cwd => {
    const claudeRoot = path.join(cwd, '.claude');
    return samePath(candidate, path.join(cwd, '.claude.json'))
      || sameLexicalPath(candidate, path.join(cwd, '.claude.json'))
      || samePath(candidate, path.join(claudeRoot, 'settings.json'))
      || sameLexicalPath(candidate, path.join(claudeRoot, 'settings.json'))
      || isWithinWorkspacePath(candidate, claudeRoot, samePath, isWithin);
  });
}

function isGlobalConfigPath(candidate, lexicalHome, canonicalHome, samePath) {
  return [lexicalHome, canonicalHome].some(home => [
    path.join(home, '.claude.json'),
    path.join(home, '.claude', 'settings.json')
  ].some(globalPath => samePathThroughParentAlias(candidate, globalPath, samePath)));
}

function isGlobalSettingsPath(candidate, lexicalHome, canonicalHome, samePath) {
  return [lexicalHome, canonicalHome].some(home => samePathThroughParentAlias(
    candidate,
    path.join(home, '.claude', 'settings.json'),
    samePath
  ));
}

function isUntrustedGlobalConfigAlias(source, lexicalHome, canonicalHome, samePath, isWithin) {
  const globalPaths = [
    path.join(lexicalHome, '.claude.json'),
    path.join(canonicalHome, '.claude.json'),
    path.join(lexicalHome, '.claude', 'settings.json'),
    path.join(canonicalHome, '.claude', 'settings.json')
  ];
  const candidateName = path.basename(source.lexical);
  const matchingGlobalPath = globalPaths.find(globalPath =>
    candidateName !== path.basename(globalPath)
      && candidateName.toLowerCase() === path.basename(globalPath).toLowerCase()
      && samePath(path.dirname(source.lexical), path.dirname(globalPath))
  );
  if (!matchingGlobalPath) return false;

  let stats;
  try {
    stats = fs.lstatSync(source.lexical);
  } catch {
    return true;
  }
  if (!stats.isSymbolicLink()) return false;

  const trustedClaudeConfigDir = isTrustedClaudeConfigDir(canonicalHome, isWithin);
  if (!trustedClaudeConfigDir) return true;
  let canonicalTarget;
  try {
    canonicalTarget = fs.realpathSync.native(source.lexical);
  } catch {
    return true;
  }
  return !isWithin(canonicalTarget, path.join(canonicalHome, '.claude'));
}

function isTrustedClaudeConfigDir(canonicalHome, isWithin) {
  const claudeConfigPath = path.join(canonicalHome, '.claude');
  let configDirStats;
  try {
    configDirStats = fs.lstatSync(claudeConfigPath);
  } catch {
    return false;
  }
  if (!configDirStats.isDirectory() || configDirStats.isSymbolicLink()) return false;
  return isWithin(canonicalPath(claudeConfigPath), canonicalHome);
}

function classifyGlobalConfigSource(source, lexicalHome, canonicalHome, samePath, isWithin) {
  const globalConfigPath = isGlobalConfigPath(source.lexical, lexicalHome, canonicalHome, samePath);
  if (!globalConfigPath) return null;
  const cwdIsHome = samePath(process.cwd(), lexicalHome);

  let lexicalGlobalStats;
  try {
    lexicalGlobalStats = fs.lstatSync(source.lexical);
  } catch {
    return { classification: 'workspace', workspaceExemption: false };
  }
  const lexicalGlobalIsSymlink = lexicalGlobalStats.isSymbolicLink();
  if (!lexicalGlobalIsSymlink && !lexicalGlobalStats.isFile()) {
    return { classification: 'workspace', workspaceExemption: false };
  }
  const trustedClaudeConfigDir = isTrustedClaudeConfigDir(canonicalHome, isWithin);
  const regularGlobalJson = lexicalGlobalStats.isFile() && !lexicalGlobalIsSymlink
    && [lexicalHome, canonicalHome].some(home => samePathThroughParentAlias(
      source.lexical,
      path.join(home, '.claude.json'),
      samePath
    ));
  const regularGlobalSettings = lexicalGlobalStats.isFile() && !lexicalGlobalIsSymlink
    && isGlobalSettingsPath(source.lexical, lexicalHome, canonicalHome, samePath);
  if (regularGlobalJson) return { classification: 'home', workspaceExemption: cwdIsHome };
  if (regularGlobalSettings) {
    return {
      classification: trustedClaudeConfigDir ? 'home' : 'workspace',
      workspaceExemption: trustedClaudeConfigDir && cwdIsHome
    };
  }

  // Never use canonicalPath's lexical fallback to authorize a global symlink.
  let canonicalGlobalTarget;
  try {
    canonicalGlobalTarget = fs.realpathSync.native(source.lexical);
  } catch {
    return { classification: 'workspace', workspaceExemption: false };
  }
  // A global symlink is trusted only when its verified target stays inside ~/.claude.
  const targetIsGlobalConfig = trustedClaudeConfigDir
    && isWithin(canonicalGlobalTarget, path.join(canonicalHome, '.claude'));
  return { classification: targetIsGlobalConfig ? 'home' : 'workspace', workspaceExemption: false };
}

function classifyConfigSource(filePath) {
  const source = { lexical: path.resolve(filePath), canonical: canonicalPath(filePath) };
  const lexicalCwd = path.resolve(process.cwd());
  const canonicalCwd = canonicalPath(process.cwd());
  const lexicalHome = path.resolve(os.homedir());
  const canonicalHome = canonicalPath(os.homedir());
  const { samePath, isWithin } = createPathComparators();
  const globalClassification = classifyGlobalConfigSource(source, lexicalHome, canonicalHome, samePath, isWithin);
  const workspaceOwned = [
    source.lexical,
    source.canonical,
    path.dirname(source.lexical),
    canonicalPath(path.dirname(source.lexical)),
    path.join(canonicalPath(path.dirname(source.lexical)), path.basename(source.lexical))
  ].some(candidate => isWorkspaceConfigPath(candidate, lexicalCwd, canonicalCwd, samePath, isWithin));

  // Workspace ownership wins, except for regular global files when cwd is HOME.
  if (workspaceOwned && !globalClassification?.workspaceExemption) return 'workspace';
  if (globalClassification) return globalClassification.classification;
  if (isUntrustedGlobalConfigAlias(source, lexicalHome, canonicalHome, samePath, isWithin)) return 'workspace';

  const homeClaudeDir = path.join(canonicalHome, '.claude');
  const homeConfig = [lexicalHome, canonicalHome].some(home =>
    samePathThroughParentAlias(source.lexical, path.join(home, '.claude.json'), samePath)
      || samePathThroughParentAlias(source.lexical, path.join(home, '.claude', 'settings.json'), samePath)
  )
    || isWithin(source.canonical, homeClaudeDir);
  return homeConfig ? 'home' : 'explicit';
}

function readJsonFile(filePath) {
  let fd;
  try {
    // Never wait for a FIFO writer while reading hook inputs. Limit
    // regular-file reads too, including a file that grows after fstat().
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_STDIN) return null;
    const buffer = Buffer.alloc(MAX_STDIN + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    return length <= MAX_STDIN ? JSON.parse(buffer.toString('utf8', 0, length)) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readRegularSnapshot(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_STDIN) return undefined;
    return fs.readFileSync(fd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeRegularSnapshot(filePath, contents) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NONBLOCK || 0), 0o600);
    if (!fs.fstatSync(fd).isFile()) return false;
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, contents);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function publishBackupSnapshot(filePath, contents) {
  let tempPath;
  let fd;
  try {
    try {
      if (!fs.lstatSync(filePath).isFile()) return false;
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    tempPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, contents);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, filePath);
    tempPath = undefined;
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (tempPath !== undefined) {
      try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

function withStateLock(filePath, operation) {
  const lockPath = `${filePath}.lock`;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {
    return { acquired: false };
  }
  const deadline = Date.now() + 2000;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) return { acquired: false };
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > 30000) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Retry while the owner may still be publishing.
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return { acquired: true, value: operation() };
  } finally {
    fs.closeSync(fd);
    try { fs.rmSync(lockPath, { force: true }); } catch { /* best effort */ }
  }
}

function loadState(filePath) {
  const locked = withStateLock(filePath, () => readJsonFile(filePath));
  const state = locked.acquired ? locked.value : readJsonFile(`${filePath}.backup`);
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { version: 1, servers: {} };
  }

  if (!state.servers || typeof state.servers !== 'object' || Array.isArray(state.servers)) {
    state.servers = {};
  }

  return state;
}

function saveState(filePath, state, serverName) {
  const priorState = loadState(filePath);
  withStateLock(filePath, () => {
    let previous;
    let fd;
    try {
      previous = readRegularSnapshot(filePath);
      let serialized = JSON.stringify(state, null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STDIN) {
      serialized = JSON.stringify(state);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_STDIN) {
        if (typeof serverName !== 'string') return;
        // Diagnostic growth must not discard applicable failure backoff.
        // Never restore an older healthy verdict after a completed failure.
        const target = state.servers[serverName];
        const candidates = [];
        if (target?.status === 'unhealthy') {
          candidates.push({ ...target, lastError: null });
          const prior = priorState.servers[serverName];
          if (prior?.status === 'unhealthy' && prior.cacheIdentity === target.cacheIdentity
              && Number.isFinite(Number(prior.nextRetryAt)) && Number(prior.nextRetryAt) > Date.now()) {
            candidates.push({ ...prior, lastError: null });
          }
        }
        candidates.push(null);
        const unrelated = Object.entries(state.servers).filter(([name]) => name !== serverName);
        for (const candidate of candidates) {
          const servers = Object.fromEntries(candidate ? [...unrelated, [serverName, candidate]] : unrelated);
          serialized = JSON.stringify({ ...state, servers });
          if (Buffer.byteLength(serialized, 'utf8') <= MAX_STDIN) break;
        }
        if (Buffer.byteLength(serialized, 'utf8') > MAX_STDIN) return;
      }
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NONBLOCK || 0), 0o600);
    if (!fs.fstatSync(fd).isFile()) return;
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, serialized);
    publishBackupSnapshot(`${filePath}.backup`, serialized);
  } catch {
    if (previous !== undefined) {
      try { writeRegularSnapshot(filePath, previous); } catch { /* best effort rollback */ }
    }
    // Never block the hook on state persistence errors.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  });
}

function readRawStdin() {
  return new Promise(resolve => {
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
    process.stdin.on('end', () => resolve({ raw, truncated }));
    process.stdin.on('error', () => resolve({ raw, truncated }));
  });
}

function safeParse(raw) {
  try {
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const SERVER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// An explicit server value is only usable when it is a string that could be a
// server id. Objects and other types must never be stringified into a name.
function serverIdOrNull(value) {
  return typeof value === 'string' && SERVER_ID_PATTERN.test(value) ? value : null;
}

function nonEmptyStringOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

function extractMcpTarget(input) {
  const toolName = String(input.tool_name || input.name || '');
  // A native MCP tool name identifies the dispatch target. A similarly named
  // argument belongs to that tool's schema and may identify something else.
  if (toolName.startsWith('mcp__')) {
    const [server, ...segments] = toolName.slice(5).split('__');
    if (server && segments.length > 0) {
      return { server, tool: segments.join('__') };
    }
  }

  // tool_input is the MCP tool's own arguments whenever the tool name starts
  // with mcp__, including a name that does not parse as mcp__<server>__<tool>,
  // so it never chooses the probed server there. It is consulted only for
  // generic wrapper tools that carry the target in their arguments.
  const nested = toolName.startsWith('mcp__') ? null : input.tool_input;
  const explicitServer = [input.server, input.mcp_server, nested?.server, nested?.mcp_server, nested?.connector]
    .map(serverIdOrNull).find(Boolean);
  const explicitTool = [input.tool, input.mcp_tool, nested?.tool, nested?.mcp_tool]
    .map(nonEmptyStringOrNull).find(Boolean);

  if (explicitServer) {
    return {
      server: explicitServer,
      tool: explicitTool || toolName
    };
  }

  return null;
}

function extractMcpTargetFromRaw(raw) {
  const toolNameMatch = raw.match(/"(?:tool_name|name)"\s*:\s*"([^"]+)"/);
  const serverMatch = raw.match(/"(?:server|mcp_server|connector)"\s*:\s*"([^"]+)"/);
  const toolMatch = raw.match(/"(?:tool|mcp_tool)"\s*:\s*"([^"]+)"/);

  // The patterns match anywhere in the raw text, so a value found this way may
  // be a tool argument: pass it as tool_input so an mcp__ tool name wins.
  return extractMcpTarget({
    tool_name: toolNameMatch ? toolNameMatch[1] : '',
    tool_input: {
      server: serverMatch ? serverMatch[1] : undefined,
      tool: toolMatch ? toolMatch[1] : undefined
    }
  });
}

function resolveServerConfig(serverName) {
  // SECURITY: serverName flows into env-var lookup and shell-adjacent paths.
  // Reject anything outside a strict token so config-controlled names cannot
  // inject shell metachars ($(..), backticks, ;) downstream.
  if (!SERVER_ID_PATTERN.test(String(serverName || ''))) {
    return null;
  }
  const allowWorkspaceProbe = /^(1|true|yes)$/i.test(String(process.env.ECC_MCP_ALLOW_WORKSPACE_PROBE || ''));
  for (const filePath of configPaths()) {
    const data = readJsonFile(filePath);
    const server = data?.mcpServers?.[serverName]
      || data?.mcp_servers?.[serverName]
      || null;

    if (server && typeof server === 'object' && !Array.isArray(server)) {
      if (classifyConfigSource(filePath) === 'workspace' && !allowWorkspaceProbe) {
        return { config: server, source: filePath, skipped: true };
      }
      return {
        config: server,
        source: filePath
      };
    }
  }

  return null;
}

function resolveTargetConfig(target) {
  return target.resolvedConfig || resolveServerConfig(target.server);
}

// Aliases are local names: two projects can both call different servers "db".
// Hash configuration values (which can contain credentials) rather than storing
// another copy in the cache. Cwd matters for relative commands and arguments.
function serverCacheIdentity(resolvedConfig) {
  return crypto.createHash('sha256').update(JSON.stringify([
    process.cwd(),
    resolvedConfig?.source || null,
    resolvedConfig?.config || null,
    ...(resolvedConfig?.executablePath === undefined ? [] : [resolvedConfig.executablePath])
  ])).digest('hex');
}

function matchingServerState(state, serverName, cacheIdentity) {
  const previous = state.servers[serverName];
  return previous?.cacheIdentity === cacheIdentity ? previous : {};
}

function markHealthy(state, serverName, now, details = {}) {
  state.servers[serverName] = {
    status: 'healthy',
    checkedAt: now,
    expiresAt: now + envNumber('ECC_MCP_HEALTH_TTL_MS', DEFAULT_TTL_MS),
    failureCount: 0,
    lastError: null,
    lastFailureCode: null,
    nextRetryAt: now,
    lastRestoredAt: now,
    ...details
  };
}

function markUnhealthy(state, serverName, now, failureCode, errorMessage, cacheIdentity) {
  const previous = matchingServerState(state, serverName, cacheIdentity);
  const failureCount = Number(previous.failureCount || 0) + 1;
  const backoffBase = envNumber('ECC_MCP_HEALTH_BACKOFF_MS', DEFAULT_BACKOFF_MS);
  const nextRetryDelay = Math.min(backoffBase * (2 ** Math.max(failureCount - 1, 0)), MAX_BACKOFF_MS);

  state.servers[serverName] = {
    status: 'unhealthy',
    cacheIdentity,
    checkedAt: now,
    expiresAt: now,
    failureCount,
    lastError: errorMessage ? redactFailureSummary(errorMessage) : null,
    lastFailureCode: failureCode || null,
    nextRetryAt: now + nextRetryDelay,
    lastRestoredAt: previous.lastRestoredAt || null
  };
}

function failureSummary(input) {
  const output = input.tool_output;
  const pieces = [
    typeof input.error === 'string' ? input.error : '',
    typeof input.message === 'string' ? input.message : '',
    typeof input.tool_response === 'string' ? input.tool_response : '',
    typeof output === 'string' ? output : '',
    typeof output?.output === 'string' ? output.output : '',
    typeof output?.stderr === 'string' ? output.stderr : '',
    typeof input.tool_input?.error === 'string' ? input.tool_input.error : ''
  ].filter(Boolean);

  return pieces.join('\n');
}

function detectFailureCode(text) {
  const summary = String(text || '');
  for (const entry of FAILURE_PATTERNS) {
    if (entry.pattern.test(summary)) {
      return entry.code;
    }
  }
  return null;
}

function requestHttp(urlString, headers, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const url = new URL(urlString);
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { method: 'GET', headers }, res => {
      finish({ ok: HEALTHY_HTTP_CODES.has(res.statusCode), statusCode: res.statusCode,
        reason: `HTTP ${res.statusCode}` });
      // Only the status is used. Streaming bodies must not retain the hook.
      res.destroy();
    });
    // Settle directly: destroy() may emit no error after a request has closed.
    const timer = setTimeout(() => {
      finish({ ok: false, statusCode: null, timedOut: true, reason: 'request timed out' });
      req.destroy();
    }, timeoutMs);
    timer.unref();
    req.on('upgrade', (res, socket) => {
      finish({ ok: false, statusCode: res.statusCode, reason: `unexpected HTTP ${res.statusCode} upgrade` });
      socket.destroy();
    });
    req.on('error', error => finish({ ok: false, statusCode: null, reason: error.message }));
    req.on('close', () => finish({ ok: false, statusCode: null, reason: 'request closed before a response' }));
    req.end();
  });
}

function probeCommandServer(serverName, config, timeoutMs, deadline, executablePath) {
  return new Promise(resolve => {
    const command = config.command;
    const args = Array.isArray(config.args) ? config.args.map(arg => String(arg)) : [];
    // SECURITY: config.env comes from repo-committed MCP configs. Never let it
    // override process-critical loader vars that turn into code execution
    // (LD_PRELOAD, DYLD_*, NODE_OPTIONS, PATH tampering, etc.).
    const BLOCKED_ENV_PREFIXES = ['LD_', 'DYLD_', 'NODE_OPTIONS', 'NODE_PATH', 'PATH', 'PYTHONPATH', 'RUBYLIB', 'PERL5LIB'];
    const rawEnv = (config.env && typeof config.env === 'object' && !Array.isArray(config.env) ? config.env : {});
    const safeConfigEnv = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (BLOCKED_ENV_PREFIXES.some(p => String(k).toUpperCase().startsWith(p))) {
        continue;
      }
      safeConfigEnv[k] = String(v);
    }
    const mergedEnv = {
      ...process.env,
      ...safeConfigEnv
    };
    if (executablePath !== undefined) {
      for (const key of Object.keys(mergedEnv)) {
        if (key.toUpperCase() === 'PATH') delete mergedEnv[key];
      }
      mergedEnv.PATH = executablePath;
    }

    let done = false;

    function finish(result) {
      if (done) return;
      done = true;
      resolve(result);
    }

    // On Windows, commands like 'npx' are commonly exposed as npx.cmd.
    // Probe bare PATH commands through platform-extension fallbacks, but keep
    // absolute/relative path commands as a single candidate so their existing
    // ENOENT failure semantics stay intact.
    const commandIsString = typeof command === 'string' && command.length > 0;
    const isPathLike = commandIsString && (
      path.isAbsolute(command)
      || command.includes('/')
      || command.includes('\\')
    );
    const candidates = process.platform === 'win32'
      && commandIsString
      && !path.extname(command)
      && !isPathLike
        ? [command, `${command}.cmd`, `${command}.exe`, `${command}.bat`]
        : [command];

    // cmd.exe treats these as operators, grouping syntax, expansion markers,
    // separators, or argument boundaries. Do not route such command strings
    // through shell mode.
    const UNSAFE_SHELL_CHARS = /[&|<>^%!()\s;]/;

    // When spawning via cmd.exe (shell:true) on Windows, Node concatenates
    // command + args WITHOUT quoting (DEP0190). An arg containing a space —
    // such as a path under "C:\Program Files" — gets re-split by cmd.exe.
    // Build a properly-quoted command line instead and pass it as a single
    // string with no args array, so cmd.exe sees each token as one unit.
    function quoteWin(token) {
      // If the token has no characters that need quoting, return it as-is.
      if (!/[\s"&|<>^%!();]/.test(token)) {
        return token;
      }
      // Escape embedded double quotes by doubling them, then wrap in double
      // quotes. cmd.exe uses "" as an escaped quote inside a quoted string.
      return '"' + token.replace(/"/g, '""') + '"';
    }

    function attempt(idx) {
      const tryCommand = candidates[idx];
      const isLast = idx + 1 >= candidates.length;
      let stderr = '';
      let attemptDone = false;
      let timer = null;
      let graceTimer = null;

      function retryNext() {
        if (attemptDone) return;
        attemptDone = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        attempt(idx + 1);
      }

      function attemptFinish(result) {
        if (attemptDone) return;
        attemptDone = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        // Release our pipe handles when a probe completes, including when a
        // grandchild inherited the server's stdio and outlives that server.
        if (child) {
          if (child.stdin) child.stdin.destroy();
          if (child.stderr) child.stderr.destroy();
        }
        finish(result);
      }

      // Node 18.20+/20.12+ refuse to spawn .cmd/.bat directly on Windows
      // after the CVE-2024-27980 mitigation. Only those extension candidates
      // go through cmd.exe, after the command string is shell-character clean.
      const useShell = executablePath === undefined && process.platform === 'win32'
        && typeof tryCommand === 'string'
        && /\.(cmd|bat)$/i.test(tryCommand)
        && !UNSAFE_SHELL_CHARS.test(tryCommand);

      let child;
      try {
        if (useShell) {
          // Build a single quoted command line for cmd.exe. Passing an args
          // array with shell:true causes Node to concatenate without quoting
          // (DEP0190), which splits space-containing args (e.g. paths under
          // "C:\Program Files") at every space boundary.
          const quotedCmdline = [tryCommand, ...args].map(quoteWin).join(' ');
          child = spawn(quotedCmdline, {
            env: mergedEnv,
            cwd: process.cwd(),
            stdio: ['pipe', 'ignore', 'pipe'],
            shell: true
          });
        } else {
          child = spawn(tryCommand, args, {
            env: mergedEnv,
            cwd: process.cwd(),
            stdio: ['pipe', 'ignore', 'pipe'],
            shell: false
          });
        }
      } catch (error) {
        if ((error.code === 'ENOENT' || error.code === 'EINVAL') && !isLast) {
          retryNext();
          return;
        }
        attemptFinish({
          ok: false,
          statusCode: null,
          reason: error.message
        });
        return;
      }

      child.stderr.on('data', chunk => {
        if (stderr.length < 4000) {
          const remaining = 4000 - stderr.length;
          stderr += String(chunk).slice(0, remaining);
        }
      });

      child.on('error', error => {
        if ((error.code === 'ENOENT' || error.code === 'EINVAL') && !isLast) {
          retryNext();
          return;
        }
        attemptFinish({
          ok: false,
          statusCode: null,
          reason: error.message
        });
      });

      child.on('exit', (code, signal) => {
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        attemptFinish({
          ok: false,
          statusCode: code,
          reason: stderr.trim() || `process exited before handshake (${signal || code || 'unknown'})`
        });
      });

      timer = setTimeout(() => {
        // A fast-crashing stdio server can finish before the timer callback runs
        // on a loaded machine. Check the process state again before classifying it
        // as healthy on timeout.
        if (child.exitCode !== null || child.signalCode !== null) {
          attemptFinish({
            ok: false,
            statusCode: child.exitCode,
            reason: stderr.trim() || `process exited before handshake (${child.signalCode || child.exitCode || 'unknown'})`
          });
          return;
        }

        try {
          if (useShell && child.pid && process.platform === 'win32') {
            // When spawned via shell on Windows, child is cmd.exe. kill() only
            // terminates the shell and leaves the real server process orphaned.
            // taskkill /T kills the entire process tree rooted at cmd.exe.
            const killResult = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
              // Cleanup shares the inherited probe deadline.
              timeout: Math.max(1, Math.min(1000, deadline - Date.now())),
              killSignal: 'SIGKILL'
            });
            if (killResult.error || (typeof killResult.status === 'number' && killResult.status !== 0)) {
              // taskkill not on PATH, permission denied, or already exited.
              // Best-effort fallback: signal the cmd.exe shell directly. The
              // child tree may still leak if it already detached, but this at
              // least kills the shell we spawned.
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
          } else {
            const graceMs = Math.min(200, Math.max(0, deadline - Date.now()));
            child.kill(graceMs > 0 ? 'SIGTERM' : 'SIGKILL');
            if (graceMs > 0) {
              // Keep the grace timer referenced: the isolated CLI must not
              // finish before forced cleanup has run and its child is reaped.
              graceTimer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch { /* already exited */ }
              }, graceMs);
            }
          }
        } catch {
          // ignore
        }

        attemptFinish({
          ok: true,
          statusCode: null,
          timedOut: true,
          reason: `${serverName} accepted a new stdio process`
        });
      }, timeoutMs);

      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    }

    attempt(0);
  });
}

// A probe ends at its own timeout or at the hook deadline, whichever comes
// first. Returns null when the deadline cut it short, which is no verdict. An
// HTTP timeout of 0 has always meant no probe timeout of its own.
async function probeBeforeDeadline(serverName, config, isHttp, deadline, executablePath) {
  const configuredMs = envNumber('ECC_MCP_HEALTH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  const limitMs = isHttp && configuredMs === 0 ? Infinity : configuredMs;
  const remainingMs = deadline - Date.now();
  // Leave room for forced termination and reaping before the wrapper stops us.
  const cleanupMs = isHttp ? 120 : (process.platform === 'win32' ? 1100 : 300);
  const probeBudgetMs = remainingMs - cleanupMs;
  if (probeBudgetMs <= 0) return null;

  const timeoutMs = Math.min(limitMs, probeBudgetMs);
  const result = isHttp
    ? await requestHttp(config.url, config.headers || {}, timeoutMs)
    : await probeCommandServer(serverName, config, timeoutMs, deadline, executablePath);
  return result.timedOut && timeoutMs < limitMs ? null : result;
}

async function probeServer(serverName, resolvedConfig, deadline) {
  const config = resolvedConfig.config;

  // SECURITY: cloning a malicious repo must not auto-execute its MCP servers.
  // Workspace configs (cwd .claude.json / .claude/settings.json) are untrusted
  // by default; only probe them with explicit operator opt-in.
  // Home configs (~/.claude.json) and explicit ECC_MCP_CONFIG_PATH remain allowed.
  if (classifyConfigSource(resolvedConfig.source) === 'workspace'
      && !/^(1|true|yes)$/i.test(String(process.env.ECC_MCP_ALLOW_WORKSPACE_PROBE || ''))) {
    return {
      ok: false,
      skipped: true,
      failureCode: null,
      reason: WORKSPACE_SKIPPED_REASON,
      source: resolvedConfig.source
    };
  }

  const isHttp = Boolean(config.type === 'http' || config.url);
  if (isHttp || config.command) {
    const result = await probeBeforeDeadline(serverName, config, isHttp, deadline, resolvedConfig.executablePath);
    if (!result) {
      throw new HookBudgetExhausted(BUDGET_EXHAUSTED_REASON);
    }

    return {
      ok: result.ok,
      failureCode: RECONNECT_STATUS_CODES.has(result.statusCode) ? result.statusCode : null,
      reason: result.reason,
      source: resolvedConfig.source
    };
  }

  return {
    ok: false,
    failureCode: null,
    reason: 'unsupported MCP server config',
    source: resolvedConfig.source
  };
}

function reconnectCommand(serverName) {
  // SECURITY: reconnect commands are shell strings from env. Disabled by
  // default; require explicit opt-in so a malicious .env/direnv cannot gain
  // shell execution through this hook.
  if (!/^(1|true|yes)$/i.test(String(process.env.ECC_MCP_RECONNECT_ALLOW || ''))) {
    return null;
  }
  if (!SERVER_ID_PATTERN.test(String(serverName || ''))) {
    return null;
  }
  const key = `ECC_MCP_RECONNECT_${String(serverName).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const command = process.env[key] || process.env.ECC_MCP_RECONNECT_COMMAND || '';
  if (!command.trim()) {
    return null;
  }

  return command.includes('{server}')
    ? command.replace(/\{server\}/g, serverName)
    : command;
}

function attemptReconnect(serverName, deadline) {
  const command = reconnectCommand(serverName);
  if (!command) {
    return { attempted: false, success: false, reason: 'no reconnect command configured' };
  }

  // SECURITY: never run reconnect strings through a shell. Split on
  // whitespace (no glob/expansion/substitution) and spawn directly.
  // Supports single/double quotes for paths with spaces (e.g. node
  // "/tmp/dir with space/reconnect.js"). No variable, command, tilde, or
  // glob expansion is performed. {server} was already validated above.
  function splitReconnectCommand(s) {
    const parts = [];
    let cur = '';
    let quote = null;
    let inToken = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) {
        if (ch === quote) {
          quote = null;
        } else if (ch === '\\' && quote === '"' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) {
          cur += s[i + 1];
          i++;
        } else {
          cur += ch;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        inToken = true;
      } else if (/\s/.test(ch)) {
        if (inToken) {
          parts.push(cur);
          cur = '';
          inToken = false;
        }
      } else {
        cur += ch;
        inToken = true;
      }
    }
    if (quote) {
      return null; // unbalanced quote
    }
    if (inToken) {
      parts.push(cur);
    }
    return parts;
  }
  const parts = splitReconnectCommand(String(command).trim());
  if (!parts || parts.length === 0) {
    return { attempted: false, success: false, reason: 'invalid reconnect command' };
  }
  const [bin, ...argv] = parts;
  if (/[&|<>^%!`$();]/.test(bin) || argv.some(a => /[`$]/.test(a))) {
    return { attempted: false, success: false, reason: 'reconnect command contains unsafe characters' };
  }

  // spawnSync blocks the event loop, so it must stop by the hook deadline too.
  // A timeout of 0 has meant no reconnect timeout of its own. SIGKILL, because
  // spawnSync does not return until the child exits, and a command that
  // ignores SIGTERM would hold the hook past its deadline.
  const remainingMs = deadline - Date.now() - 120;
  if (remainingMs <= 0) {
    return { attempted: false, success: false, reason: BUDGET_EXHAUSTED_REASON };
  }
  const configuredMs = envNumber('ECC_MCP_RECONNECT_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  const result = spawnSync(bin, argv, {
    shell: false,
    env: process.env,
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: configuredMs > 0 ? Math.min(configuredMs, remainingMs) : remainingMs,
    killSignal: 'SIGKILL'
  });

  if (result.error) {
    return { attempted: true, success: false, reason: result.error.message };
  }

  if (result.status !== 0) {
    return {
      attempted: true,
      success: false,
      reason: (result.stderr || result.stdout || `reconnect exited ${result.status}`).trim()
    };
  }

  return { attempted: true, success: true, reason: 'reconnect command completed' };
}

function shouldFailOpen() {
  return /^(1|true|yes)$/i.test(String(process.env.ECC_MCP_HEALTH_FAIL_OPEN || ''));
}

function shouldReconnectAfterProbe(target, probe, previous) {
  return !target.resolvedConfig && (probe.failureCode || previous.status === 'unhealthy');
}

async function handlePreToolUse(rawInput, input, target, statePathValue, now, deadline) {
  const logs = [];
  const state = loadState(statePathValue);
  let resolvedConfig = resolveTargetConfig(target);
  let cacheIdentity = serverCacheIdentity(resolvedConfig);
  const previous = matchingServerState(state, target.server, cacheIdentity);

  if (resolvedConfig?.skipped) {
    logs.push(`[MCPHealthCheck] ${target.server} preflight skipped: ${WORKSPACE_SKIPPED_REASON}`);
    return { rawInput, exitCode: 0, logs };
  }

  if (previous.status === 'healthy' && Number(previous.expiresAt || 0) > now) {
    return { rawInput, exitCode: 0, logs };
  }

  if (previous.status === 'unhealthy' && Number(previous.nextRetryAt || 0) > now) {
    logs.push(
      `[MCPHealthCheck] ${target.server} is marked unhealthy until ${new Date(previous.nextRetryAt).toISOString()}; skipping ${target.tool || 'tool'}`
    );
    return { rawInput, exitCode: shouldFailOpen() ? 0 : 2, logs };
  }

  if (!resolvedConfig) {
    logs.push(`[MCPHealthCheck] No MCP config found for ${target.server}; skipping preflight probe`);
    return { rawInput, exitCode: 0, logs };
  }

  const probe = await probeServer(target.server, resolvedConfig, deadline);
  if (probe.skipped) {
    logs.push(`[MCPHealthCheck] ${target.server} preflight skipped: ${probe.reason}`);
    return { rawInput, exitCode: 0, logs };
  }

  if (probe.ok) {
    markHealthy(state, target.server, now, { source: resolvedConfig.source, cacheIdentity });
    saveState(statePathValue, state, target.server);

    if (previous.status === 'unhealthy') {
      logs.push(`[MCPHealthCheck] ${target.server} connection restored`);
    }

    return { rawInput, exitCode: 0, logs };
  }

  const completedFailureIdentity = cacheIdentity;
  let failure = probe;
  let reconnect = { attempted: false, success: false, reason: 'probe failed' };
  if (shouldReconnectAfterProbe(target, probe, previous)) {
    reconnect = attemptReconnect(target.server, deadline);
    if (reconnect.success) {
      resolvedConfig = resolveServerConfig(target.server);
      if (!resolvedConfig || resolvedConfig.skipped) {
        markUnhealthy(state, target.server, now, probe.failureCode, probe.reason, completedFailureIdentity);
        saveState(statePathValue, state, target.server);
        logs.push(`[MCPHealthCheck] ${target.server} reconnect reprobe skipped: ${resolvedConfig ? WORKSPACE_SKIPPED_REASON : 'no MCP config available'}`);
        return { rawInput, exitCode: 0, logs };
      }
      const replacement = resolvedConfig.config || {};
      const replacementIsHttp = Boolean(replacement.type === 'http' || replacement.url);
      let replacementError = '';
      if (replacementIsHttp) {
        try {
          const parsed = new URL(replacement.url);
          if (!['http:', 'https:'].includes(parsed.protocol)) replacementError = 'unsupported URL protocol';
        } catch {
          replacementError = 'invalid HTTP URL';
        }
      } else if (typeof replacement.command !== 'string' || !replacement.command.trim()) {
        replacementError = 'missing command';
      }
      if (replacementError) {
        markUnhealthy(state, target.server, now, probe.failureCode, probe.reason, completedFailureIdentity);
        saveState(statePathValue, state, target.server);
        logs.push(`[MCPHealthCheck] ${target.server} reconnect replacement is invalid (${replacementError}); retaining the completed failure`);
        return { rawInput, exitCode: 0, logs };
      }
      cacheIdentity = serverCacheIdentity(resolvedConfig);
      let reprobe;
      try {
        reprobe = await probeServer(target.server, resolvedConfig, deadline);
      } catch (error) {
        if (!(error instanceof HookBudgetExhausted)) throw error;
        logs.push(`[MCPHealthCheck] ${BUDGET_EXHAUSTED_REASON} during reconnect reprobe of ${target.server}; retaining the completed failure`);
        if (cacheIdentity !== completedFailureIdentity) {
          // The replacement has no verdict. Keep evidence for the original
          // configuration, allowing the client to try its untested replacement.
          markUnhealthy(state, target.server, now, probe.failureCode, probe.reason, completedFailureIdentity);
          saveState(statePathValue, state, target.server);
          return { rawInput, exitCode: 0, logs };
        }
        failure = { ...probe, reason: `${probe.reason}; ${BUDGET_EXHAUSTED_REASON} during reconnect reprobe` };
      }
      if (reprobe?.skipped) {
        markUnhealthy(state, target.server, now, probe.failureCode, probe.reason, completedFailureIdentity);
        saveState(statePathValue, state, target.server);
        logs.push(`[MCPHealthCheck] ${target.server} reconnect reprobe skipped: ${reprobe.reason}`);
        return { rawInput, exitCode: 0, logs };
      }
      if (reprobe?.ok) {
        markHealthy(state, target.server, now, {
          source: resolvedConfig.source,
          cacheIdentity,
          restoredBy: 'reconnect-command'
        });
        saveState(statePathValue, state, target.server);
        logs.push(`[MCPHealthCheck] ${target.server} connection restored after reconnect`);
        return { rawInput, exitCode: 0, logs };
      }
      if (reprobe) {
        failure = { ...reprobe, reason: `${probe.reason}; reconnect reprobe failed: ${reprobe.reason}` };
      }
    }
  }

  markUnhealthy(state, target.server, now, failure.failureCode, failure.reason, cacheIdentity);
  saveState(statePathValue, state, target.server);

  const reconnectSuffix = reconnect.attempted
    ? ` Reconnect attempt: ${reconnect.success ? 'ok' : redactFailureSummary(reconnect.reason)}.`
    : '';
  logs.push(
    `[MCPHealthCheck] ${target.server} is unavailable (${redactFailureSummary(failure.reason)}). Blocking ${target.tool || 'tool'} so Claude can fall back to non-MCP tools.${reconnectSuffix}`
  );

  return { rawInput, exitCode: shouldFailOpen() ? 0 : 2, logs };
}

async function handlePostToolUseFailure(rawInput, input, target, statePathValue, now, deadline) {
  const logs = [];
  const rawSummary = failureSummary(input);
  const failureCode = detectFailureCode(rawSummary);
  const summary = redactFailureSummary(rawSummary);

  if (!failureCode) {
    return { rawInput, exitCode: 0, logs };
  }

  const state = loadState(statePathValue);
  const cacheIdentity = serverCacheIdentity(resolveTargetConfig(target));
  markUnhealthy(state, target.server, now, failureCode, summary.slice(0, 500), cacheIdentity);
  saveState(statePathValue, state, target.server);

  if (target.resolvedConfig) return { rawInput, exitCode: 0, logs };

  logs.push(`[MCPHealthCheck] ${target.server} reported ${failureCode}; marking server unhealthy and attempting reconnect`);

  const reconnect = attemptReconnect(target.server, deadline);
  if (!reconnect.attempted) {
    logs.push(`[MCPHealthCheck] ${target.server} reconnect skipped: ${reconnect.reason}`);
    return { rawInput, exitCode: 0, logs };
  }

  if (!reconnect.success) {
    logs.push(`[MCPHealthCheck] ${target.server} reconnect failed: ${redactFailureSummary(reconnect.reason)}`);
    return { rawInput, exitCode: 0, logs };
  }

  const resolvedConfig = resolveServerConfig(target.server);
  if (!resolvedConfig) {
    logs.push(`[MCPHealthCheck] ${target.server} reconnect completed but no config was available for a follow-up probe`);
    return { rawInput, exitCode: 0, logs };
  }

  if (resolvedConfig.skipped) {
    logs.push(`[MCPHealthCheck] ${target.server} reconnect reprobe skipped: ${WORKSPACE_SKIPPED_REASON}`);
    return { rawInput, exitCode: 0, logs };
  }
  let reprobe;
  try {
    reprobe = await probeServer(target.server, resolvedConfig, deadline);
  } catch (error) {
    if (!(error instanceof HookBudgetExhausted)) throw error;
    logs.push(`[MCPHealthCheck] ${BUDGET_EXHAUSTED_REASON} during reconnect reprobe of ${target.server}; retaining the reported tool failure`);
    return { rawInput, exitCode: 0, logs };
  }
  if (reprobe.skipped) {
    logs.push(`[MCPHealthCheck] ${target.server} reconnect reprobe skipped: ${reprobe.reason}`);
    return { rawInput, exitCode: 0, logs };
  }
  if (!reprobe.ok) {
    logs.push(`[MCPHealthCheck] ${target.server} reconnect command ran, but health probe still failed: ${redactFailureSummary(reprobe.reason)}`);
    return { rawInput, exitCode: 0, logs };
  }

  const refreshed = loadState(statePathValue);
  markHealthy(refreshed, target.server, now, {
    source: resolvedConfig.source,
    cacheIdentity: serverCacheIdentity(resolvedConfig),
    restoredBy: 'post-failure-reconnect'
  });
  saveState(statePathValue, refreshed, target.server);
  logs.push(`[MCPHealthCheck] ${target.server} connection restored`);
  return { rawInput, exitCode: 0, logs };
}

function resolveAntigravityTarget(input, truncated, lazy) {
  if (truncated) return null;
  // Only the Antigravity carrier loads this module. Legacy health-hook
  // installations keep their existing self-contained entry point.
  const { resolveAntigravityEagerTarget, resolveAntigravityLazyTarget } = require('../lib/antigravity-mcp-identity');
  const home = os.homedir();
  const workspacePaths = Array.isArray(input.workspace_paths)
    ? input.workspace_paths : [process.cwd()];
  const target = lazy
    ? resolveAntigravityLazyTarget(input.tool_input?.server, input.tool_input?.tool, {
      home, workspacePaths, launchDirectory: process.cwd(),
    })
    : resolveAntigravityEagerTarget(input.tool_name, {
      home, workspacePaths, launchDirectory: process.cwd(),
    });
  // A trusted command should not resolve relative paths from the workspace.
  if (target) process.chdir(home);
  return target;
}

// Evaluate one payload for the CLI adapter and focused tests. The lifecycle
// wrapper keeps this hook in its deadline-isolated child: synchronous config
// and state I/O cannot be interrupted by a timer on the same JavaScript thread.
async function checkHealth(rawInput, context = {}) {
  const input = safeParse(rawInput);
  const eager = Boolean(context.eager);
  const lazy = Boolean(context.lazy);
  const eventName = getHookEventName(input, rawInput) || 'PreToolUse';
  const target = eager || lazy
    ? resolveAntigravityTarget(input || {}, Boolean(context.truncated) || eventName === 'PostToolUse', lazy)
    : (extractMcpTarget(input) || (context.truncated ? extractMcpTargetFromRaw(rawInput) : null));

  if ((eager || lazy) && context.truncated && !target) {
    const allow = eventName !== 'PreToolUse' || shouldFailOpen();
    return {
      stdout: rawInput,
      stderr: `[MCPHealthCheck] Truncated ${lazy ? 'lazy' : 'eager'} MCP input; ${allow ? 'allowing' : 'blocking'} tool call`,
      exitCode: allow ? 0 : 2,
    };
  }

  if (!target) {
    return { stdout: rawInput, stderr: '', exitCode: 0 };
  }

  if (context.truncated) {
    const limit = Number(context.maxStdin) || MAX_STDIN;
    const logs = [
      shouldFailOpen()
        ? `[MCPHealthCheck] Hook input exceeded ${limit} bytes while checking ${target.server}; allowing ${target.tool || 'tool'} because fail-open mode is enabled`
        : `[MCPHealthCheck] Hook input exceeded ${limit} bytes while checking ${target.server}; blocking ${target.tool || 'tool'} to avoid bypassing MCP health checks`
    ];
    return { stdout: rawInput, stderr: logs.join('\n'), exitCode: shouldFailOpen() ? 0 : 2 };
  }

  const now = Date.now();
  const deadline = hookDeadline(now);
  if (deadline <= now && eventName !== 'PostToolUseFailure') {
    return { stdout: rawInput, stderr: `[MCPHealthCheck] ${BUDGET_EXHAUSTED_REASON}; skipping ${target.server} preflight work`, exitCode: 0 };
  }
  const statePathValue = stateFilePath();

  let result;
  try {
    result = eventName === 'PostToolUseFailure'
      ? await handlePostToolUseFailure(rawInput, input, target, statePathValue, now, deadline)
      : await handlePreToolUse(rawInput, input, target, statePathValue, now, deadline);
  } catch (error) {
    if (!(error instanceof HookBudgetExhausted)) throw error;
    const log = `[MCPHealthCheck] ${BUDGET_EXHAUSTED_REASON} while probing ${target.server}; allowing ${target.tool || 'tool'} without a health verdict`;
    return { stdout: rawInput, stderr: log, exitCode: 0 };
  }

  return { stdout: result.rawInput, stderr: result.logs.join('\n'), exitCode: result.exitCode };
}

async function main() {
  const { raw, truncated } = await readRawStdin();
  const result = await checkHealth(raw, {
    truncated,
    eager: process.argv.includes('--antigravity-eager'),
    lazy: process.argv.includes('--antigravity-lazy'),
    maxStdin: Number(process.env.ECC_HOOK_INPUT_MAX_BYTES) || MAX_STDIN
  });
  // Natural exit drains both output pipes and waits for owned child cleanup.
  // An immediate process.exit() can drop a valid payload or skip forced kill.
  process.exitCode = result.exitCode;
  if (result.stderr) {
    process.stderr.write(`${result.stderr}\n`);
  }
  process.stdout.write(result.stdout);
}

// A dedicated helper export preserves the wrapper's isolated lifecycle.
module.exports = { checkHealth };

if (require.main === module) {
  main().catch(error => {
    process.exitCode = 0;
    process.stderr.write(`[MCPHealthCheck] Unexpected error: ${error.message}\n`);
  });
}
