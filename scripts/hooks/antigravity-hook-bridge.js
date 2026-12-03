#!/usr/bin/env node
'use strict';

/**
 * Antigravity Lifecycle Hook Bridge
 *
 * Bridges Google Antigravity's protojson hook contract (stdin/stdout JSON with
 * camelCase keys and { decision, reason } responses) to ECC's internal hook
 * runtime (exit-code/stderr based), matching Claude Code & Codex plugin hooks.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { runPreBash } = require('./bash-hook-dispatcher');
const { run: runGateGuard } = require('./gateguard-fact-force');
const { run: runDocFileWarning } = require('./doc-file-warning');
const { run: runPostEditAccumulator } = require('./post-edit-accumulator');
const { readStdinRaw, resolveMaxStdin } = require('./hook-input');
const { classifyPowerShellDestructiveCommand } = require('../lib/powershell-destructive-command');
const { isHookEnabled, isDryRun, readManagedSetupConfig } = require('../lib/hook-flags');

const TOOL_NAME_MAP = {
  run_command: 'Bash',
  write_to_file: 'Write',
  write_file: 'Write',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  edit_file: 'Edit',
  read_file: 'Read',
  view_file: 'Read',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  invoke_subagent: 'Task',
  read_url_content: 'WebFetch',
  search_web: 'WebSearch',
  call_mcp_tool: 'mcp__antigravity',
};

const MODE_EVENT_MAP = {
  'session-start': 'SessionStart',
  'pre-tool-use': 'PreToolUse',
  'post-tool-use': 'PostToolUse',
  'pre-invocation': 'UserPromptSubmit',
  'post-invocation': 'PostInvocation',
  stop: 'Stop',
};

const ALL_PROFILE_HOOKS = new Set([
  'pre:bash:dispatcher',
  'pre:config-protection',
  'pre:edit-write:gateguard-fact-force',
  'pre:hookify-runtime',
  'session:start',
  'prompt:hookify-runtime',
  'post:hookify-runtime',
  'post:ecc-metrics-bridge',
  'post:bash:dispatcher',
  'stop:hookify-runtime',
  'stop:plan-canvas-pending',
  'stop:session-end',
  'stop:evaluate-session',
  'stop:cost-tracker',
  'session:end:marker',
]);

const SESSION_START_SCRIPT_HOOKS = {
  'session:start': { script: 'session-start.js', timeout: 10000 },
  'session-start:plan-canvas-sessions': { script: 'plan-canvas-sessions.js', timeout: 10000 },
};

const PRE_TOOL_SCRIPT_HOOKS = {
  'pre:config-protection': { script: 'config-protection.js', timeout: 4000 },
  'pre:edit-write:suggest-compact': { script: 'suggest-compact.js', timeout: 5000 },
  'pre:hookify-runtime': { script: 'hookify-runtime.js', timeout: 5000 },
  'pre:observe': { script: 'observe-runner.js', timeout: 5000 },
  'pre:governance-capture': { script: 'governance-capture.js', timeout: 5000 },
  'pre:mcp-health-check': { script: 'mcp-health-check.js', timeout: 5000 },
};

const POST_TOOL_SCRIPT_HOOKS = {
  'post:edit:console-warn': { script: 'post-edit-console-warn.js', timeout: 5000 },
  'post:edit:design-quality-check': { script: 'design-quality-check.js', timeout: 5000 },
  'post:quality-gate': { script: 'quality-gate.js', timeout: 15000 },
  'post:bash:dispatcher': { script: 'post-bash-dispatcher.js', timeout: 10000 },
  'post:ecc-context-monitor': { script: 'ecc-context-monitor.js', timeout: 5000 },
  'post:ecc-metrics-bridge': { script: 'ecc-metrics-bridge.js', timeout: 5000 },
  'post:session-activity-tracker': { script: 'session-activity-tracker.js', timeout: 5000 },
  'post:observe': { script: 'observe-runner.js', timeout: 5000 },
  'post:governance-capture': { script: 'governance-capture.js', timeout: 5000 },
  'post:mcp-health-check': { script: 'mcp-health-check.js', timeout: 5000 },
  'post:hookify-runtime': { script: 'hookify-runtime.js', timeout: 5000 },
  'post:skill:track': { script: 'skill-run-tracker.js', timeout: 5000 },
};

const STOP_SCRIPT_HOOKS = {
  'stop:format-typecheck': { script: 'stop-format-typecheck.js', timeout: 280000 },
  'stop:check-console-log': { script: 'check-console-log.js', timeout: 25000 },
  'stop:desktop-notify': { script: 'desktop-notify.js', timeout: 25000 },
  'stop:cost-tracker': { script: 'cost-tracker.js', timeout: 10000 },
  'stop:evaluate-session': { script: 'evaluate-session.js', timeout: 25000 },
  'stop:hookify-runtime': { script: 'hookify-runtime.js', timeout: 10000, args: ['stop'] },
  'stop:plan-canvas-pending': { script: 'plan-canvas-pending.js', timeout: 15000 },
  'stop:session-end': { script: 'session-end.js', timeout: 15000 },
  'session:end:marker': { script: 'session-end-marker.js', timeout: 10000 },
};

// Advisory Stop hooks emit logs/telemetry and must never force an extra turn via decision:'continue'.
const STOP_ADVISORY_HOOKS = new Set([
  'stop:desktop-notify',
  'stop:cost-tracker',
  'stop:evaluate-session',
  'stop:session-end',
  'session:end:marker',
]);

const DEDUPE_TTL_MS = 120000;

function runChildHook(entry, eccJsonString, cwd, extraEnv = {}) {
  const child = spawnSync(
    process.execPath,
    [path.join(__dirname, entry.script), ...(entry.args || [])],
    {
      input: eccJsonString,
      cwd: cwd || undefined,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      timeout: entry.timeout || 5000,
    }
  );
  return {
    exitCode: child.error || child.status === null ? 2 : child.status,
    stderr: child.stderr || '',
    stdout: typeof child.stdout === 'string' ? child.stdout : '',
  };
}

function resolvePythonExecutable() {
  const candidates = process.platform === 'win32'
    ? [
      { cmd: 'py', args: ['-3'] },
      { cmd: 'python3', args: [] },
      { cmd: 'python', args: [] },
    ]
    : [
      { cmd: 'python3', args: [] },
      { cmd: 'python', args: [] },
    ];

  for (const candidate of candidates) {
    const probe = spawnSync(candidate.cmd, [...candidate.args, '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (!probe.error && probe.status === 0 && (probe.stdout || '').trim()) {
      return candidate;
    }
  }
  return null;
}

function runConfigHealthHook(cwd) {
  const scriptPath = path.resolve(__dirname, '..', 'config-health.py');
  if (!fs.existsSync(scriptPath)) return '';
  const python = resolvePythonExecutable();
  if (!python) return '';
  const result = spawnSync(python.cmd, [...python.args, scriptPath, '--startup'], {
    cwd: cwd || undefined,
    encoding: 'utf8',
    timeout: 8000,
  });
  return !result.error && result.status === 0 ? String(result.stdout || '') : '';
}

function parseArgs(argv) {
  const options = { mode: 'pre-tool-use', hook: null };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--mode') {
      options.mode = argv[i + 1] || options.mode;
      i += 1;
    } else if (argv[i] === '--hook') {
      options.hook = argv[i + 1] || options.hook;
      i += 1;
    }
  }
  return options;
}

// Rename (not copy) CodeContent/Content to `content`: a duplicate would double
// the payload and push large writes past the downstream hooks' stdin limit.
function withNativeContent(toolInput) {
  if (typeof toolInput.content === 'string') return toolInput;
  const key = ['CodeContent', 'Content'].find(name => typeof toolInput[name] === 'string');
  if (!key) return toolInput;
  const { [key]: content, ...rest } = toolInput;
  return { ...rest, content };
}

function mapAntigravityToolName(toolName, args) {
  if (toolName === 'call_mcp_tool' && args.ServerName && args.ToolName) {
    return `mcp__${args.ServerName}__${args.ToolName}`;
  }
  return (Object.hasOwn(TOOL_NAME_MAP, toolName) ? TOOL_NAME_MAP[toolName] : '') || toolName;
}

function firstNonEmpty(values) {
  for (const val of values) {
    if (val) return val;
  }
  return '';
}

function adaptAntigravityInputToEcc(antigravityData, mode) {
  if (!antigravityData || typeof antigravityData !== 'object') {
    return { tool_name: '', tool_input: {} };
  }

  const toolCall = antigravityData.toolCall || {};
  const toolName = toolCall.name || antigravityData.tool_name || '';
  const args = toolCall.args || antigravityData.tool_input || {};

  // Normalize Antigravity tools to ECC tool conventions. Older builds send
  // TargetFile/CodeContent; Antigravity CLI 1.5+ sends Path/Content (#4096).
  const toolInput = withNativeContent({
    ...args,
    command: firstNonEmpty([args.CommandLine, args.command]),
    file_path: firstNonEmpty([args.TargetFile, args.Path, args.Target, args.file_path, args.path]),
  });
  const prompt = firstNonEmpty([antigravityData.prompt, antigravityData.userPrompt, antigravityData.message, args.prompt]);

  return {
    hook_event_name: MODE_EVENT_MAP[mode] || antigravityData.hook_event_name || '',
    tool_name: mapAntigravityToolName(toolName, args),
    tool_input: toolInput,
    tool_response: antigravityData.toolResult || antigravityData.tool_response || antigravityData.error || undefined,
    session_id: firstNonEmpty([antigravityData.conversationId, antigravityData.session_id]),
    cwd: firstNonEmpty([args.Cwd, antigravityData.cwd, antigravityData.workspacePaths?.[0]]),
    conversation_id: antigravityData.conversationId || '',
    workspace_paths: antigravityData.workspacePaths || [],
    ...(prompt ? { prompt, user_prompt: prompt } : {}),
  };
}

function writeJson(payload) {
  process.stdout.write(JSON.stringify(payload));
}

function writeFailure(mode, reason) {
  writeJson({
    decision: mode === 'pre-tool-use' ? 'deny' : 'allow',
    ...(mode === 'pre-tool-use' ? { reason } : {}),
  });
}

async function readParsedInput(mode) {
  const maxStdin = resolveMaxStdin(process.env.ECC_HOOK_INPUT_MAX_BYTES);
  let raw = '';
  try {
    const inputResult = await readStdinRaw(process.stdin, { maxStdin });
    if (inputResult.truncated) throw new Error('Incomplete hook input');
    raw = inputResult.raw;
  } catch {
    writeFailure(mode, 'ECC hook input could not be read completely');
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid hook input');
    }
    return parsed;
  } catch {
    writeFailure(mode, 'ECC hook input must be a valid JSON object');
    return null;
  }
}

function parseHookSpecificOutput(result) {
  const output = typeof result?.stdout === 'string'
    ? result.stdout
    : (typeof result?.output === 'string' ? result.output : null);
  if (!output) return null;
  try {
    const parsed = JSON.parse(output);
    return parsed && typeof parsed === 'object' ? parsed.hookSpecificOutput : null;
  } catch {
    return null;
  }
}

const PRE_TOOL_BUILTIN_HOOKS = {
  'pre:bash:dispatcher': runPreBash,
  'pre:edit-write:gateguard-fact-force': runGateGuard,
  'pre:write:doc-file-warning': runDocFileWarning,
};

function isPowerShellExecution(antigravityPayload) {
  const shell = String(
    antigravityPayload?.toolCall?.args?.Shell ?? antigravityPayload?.toolCall?.args?.shell ?? ''
  ).trim().toLowerCase();
  if (shell) return shell === 'powershell' || shell === 'pwsh';
  return process.platform === 'win32';
}

function maybeRunPowerShellDestructiveGate(hook, eccPayload, antigravityPayload, currentResult, hookOutput) {
  if (hook !== 'pre:bash:dispatcher') return currentResult;
  if (isResultDenied(currentResult, hookOutput) || !isPowerShellExecution(antigravityPayload)) {
    return currentResult;
  }
  const command = eccPayload?.tool_input?.command;
  if (!command || classifyPowerShellDestructiveCommand(command).length === 0) {
    return currentResult;
  }
  if (!isHookEnabled('pre:powershell:gateguard-fact-force', { profiles: 'standard,strict' })) {
    return currentResult;
  }
  return runGateGuard(JSON.stringify({ ...eccPayload, tool_name: 'PowerShell' }));
}

function runPreToolHandler(hook, eccJsonString, eccPayload, cwd) {
  if (hook === 'pre:powershell:gateguard-fact-force') {
    return runGateGuard(JSON.stringify({ ...eccPayload, tool_name: 'PowerShell' }));
  }
  const builtin = PRE_TOOL_BUILTIN_HOOKS[hook];
  if (builtin) return builtin(eccJsonString);
  if (PRE_TOOL_SCRIPT_HOOKS[hook]) {
    return runChildHook(PRE_TOOL_SCRIPT_HOOKS[hook], eccJsonString, cwd, {
      CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
      ECC_HOOK_ID: hook,
    });
  }
  return { exitCode: 0, stderr: '' };
}

function isResultDenied(result, hookOutput) {
  const exitDenied = Boolean(result && result.exitCode !== undefined && result.exitCode !== 0);
  return exitDenied || Boolean(result?.denied || result?.blocked || hookOutput?.permissionDecision === 'deny');
}

function handlePreToolUse(hook, eccJsonString, eccPayload, antigravityPayload, cwd) {
  const initialResult = runPreToolHandler(hook, eccJsonString, eccPayload, cwd);
  const initialOutput = parseHookSpecificOutput(initialResult);
  const result = maybeRunPowerShellDestructiveGate(hook, eccPayload, antigravityPayload, initialResult, initialOutput);
  const hookOutput = result === initialResult ? initialOutput : parseHookSpecificOutput(result);
  const denied = isResultDenied(result, hookOutput);
  const context = result?.additionalContext || hookOutput?.additionalContext;
  const allowContext = Array.isArray(context) ? context.join(' ') : context;
  const reason = denied
    ? firstNonEmpty([hookOutput?.permissionDecisionReason, result?.stderr, result?.reason, 'Blocked by ECC safety hook'])
    : allowContext;
  writeJson({
    decision: denied ? 'deny' : 'allow',
    ...(reason ? { reason: String(reason).replace(/\r?\n/g, ' ').trim() } : {}),
  });
}

function adaptPostToolPayloadForHook(hook, eccPayload, antigravityPayload) {
  if (hook !== 'post:skill:track') return null;
  const rawTool = String(antigravityPayload?.toolCall?.name || antigravityPayload?.tool_name || '');
  const input = eccPayload?.tool_input || {};
  if (rawTool === 'read_file' || rawTool === 'view_file') {
    const match = String(input.file_path || '').match(/(?:^|[\\/])skills[\\/]([A-Za-z0-9._-]+)[\\/]SKILL\.md$/i);
    if (!match) return null;
    return JSON.stringify({
      ...eccPayload,
      tool_name: 'Skill',
      tool_input: { ...input, skill_id: match[1] },
    });
  }
  if (rawTool === 'invoke_subagent' && firstNonEmpty([input.skill_id, input.skillId, input.skill])) {
    return JSON.stringify({ ...eccPayload, tool_name: 'Skill' });
  }
  return null;
}

function handlePostToolUse(hook, eccJsonString, antigravityPayload, eccPayload, cwd) {
  if (hook === 'post:edit:accumulator' && !antigravityPayload.error) {
    runPostEditAccumulator(eccJsonString);
    writeJson({});
    return;
  }
  if (!POST_TOOL_SCRIPT_HOOKS[hook]) {
    writeJson({});
    return;
  }
  const eventName = (hook === 'post:mcp-health-check' || hook === 'post:skill:track') && antigravityPayload.error
    ? 'PostToolUseFailure'
    : 'PostToolUse';
  const hookInputJson = adaptPostToolPayloadForHook(hook, eccPayload, antigravityPayload) || eccJsonString;
  const childRes = runChildHook(POST_TOOL_SCRIPT_HOOKS[hook], hookInputJson, cwd, {
    CLAUDE_HOOK_EVENT_NAME: eventName,
    ECC_HOOK_ID: hook,
  });
  const outcome = parsePreInvocationOutcome(childRes.stdout);
  const feedback = firstNonEmpty([outcome.reason, childRes.stderr]);
  const reasonText = String(feedback || '').replace(/\r?\n/g, ' ').trim();
  if (!outcome.blocked && !reasonText) {
    writeJson({});
    return;
  }
  writeJson({
    ...(outcome.blocked ? { decision: 'block' } : {}),
    ...(reasonText ? { reason: reasonText } : {}),
  });
}

function extractContextNote(stdout) {
  if (!stdout) return '';
  try {
    const parsed = JSON.parse(stdout);
    return parsed?.hookSpecificOutput?.additionalContext || parsed?.systemMessage || '';
  } catch {
    return stdout.trim();
  }
}

function parsePreInvocationOutcome(stdout) {
  if (!stdout) return { blocked: false, reason: '' };
  try {
    const parsed = JSON.parse(stdout);
    const blocked = parsed?.decision === 'block' || parsed?.hookSpecificOutput?.permissionDecision === 'deny';
    const reason = firstNonEmpty([
      parsed?.reason,
      parsed?.hookSpecificOutput?.permissionDecisionReason,
      parsed?.hookSpecificOutput?.additionalContext,
      parsed?.systemMessage,
    ]);
    return { blocked, reason };
  } catch {
    return { blocked: false, reason: stdout.trim() };
  }
}

function handlePreInvocation(hook, eccJsonString, cwd) {
  const entry = hook === 'pre:context-gate'
    ? { script: 'context-gate.js', timeout: 8000 }
    : (hook === 'prompt:hookify-runtime' || hook === 'pre:hookify-runtime'
      ? PRE_TOOL_SCRIPT_HOOKS['pre:hookify-runtime']
      : null);
  if (!entry) {
    writeJson({ decision: 'allow' });
    return;
  }
  const child = runChildHook(entry, eccJsonString, cwd, {
    CLAUDE_HOOK_EVENT_NAME: 'UserPromptSubmit',
    ECC_HOOK_ID: hook,
  });
  const outcome = parsePreInvocationOutcome(child.stdout);
  const reasonText = String(outcome.reason || '').replace(/\r?\n/g, ' ').trim();
  writeJson({
    decision: outcome.blocked ? 'deny' : 'allow',
    ...(reasonText ? { reason: reasonText } : {}),
  });
}

function handlePostInvocation() {
  writeJson({ decision: 'allow' });
}

function handleSessionStart(hook, eccJsonString, cwd) {
  const note = hook === 'config-health:session-start'
    ? extractContextNote(runConfigHealthHook(cwd))
    : (SESSION_START_SCRIPT_HOOKS[hook]
      ? extractContextNote(runChildHook(SESSION_START_SCRIPT_HOOKS[hook], eccJsonString, cwd, {
        CLAUDE_HOOK_EVENT_NAME: 'SessionStart',
        ECC_HOOK_ID: hook,
      }).stdout)
      : '');
  writeJson({
    decision: 'allow',
    ...(note ? { reason: String(note).replace(/\r?\n/g, ' ').trim() } : {}),
  });
}

function handleStop(hook, eccJsonString, antigravityPayload, cwd) {
  if (antigravityPayload.fullyIdle === false || antigravityPayload.continuation_active || antigravityPayload.continuationActive) {
    writeJson({ decision: 'allow' });
    return;
  }

  const stopEntry = STOP_SCRIPT_HOOKS[hook];
  if (!stopEntry) {
    writeJson({ decision: 'allow' });
    return;
  }

  const childRes = runChildHook(stopEntry, eccJsonString, cwd, {
    CLAUDE_HOOK_EVENT_NAME: 'Stop',
    ECC_HOOK_ID: hook,
  });
  if (STOP_ADVISORY_HOOKS.has(hook)) {
    writeJson({ decision: 'allow' });
    return;
  }

  if (hook === 'stop:hookify-runtime') {
    const outcome = parsePreInvocationOutcome(childRes.stdout);
    if (outcome.blocked || childRes.exitCode !== 0) {
      const reason = outcome.reason || childRes.stderr || 'ECC stop hook failed';
      writeJson({ decision: 'continue', reason: String(reason).replace(/\r?\n/g, ' ').trim() });
      return;
    }
    writeJson({ decision: 'allow' });
    return;
  }

  const message = childRes.stderr || (childRes.exitCode === 2 ? 'ECC stop hook failed' : '');
  if (message) {
    writeJson({ decision: 'continue', reason: message.trim() });
    return;
  }
  writeJson({ decision: 'allow' });
}

function isTurnDedupeEnabled(env = process.env) {
  if (env.ECC_ANTIGRAVITY_HOOK_DEDUPE === '0') return false;
  const setup = readManagedSetupConfig(env);
  return setup?.coexistence?.dedupe !== false;
}

function extractTurnMarker(mode, payload) {
  const stepKey = payload?.stepIdx ?? payload?.turnId ?? payload?.invocationId;
  if (mode !== 'post-tool-use') {
    return stepKey === undefined ? '' : String(stepKey);
  }
  const callId = payload?.toolCall?.id ?? payload?.toolCallId;
  // A step can contain several calls to the same tool. Without a call ID,
  // there is no safe way to distinguish a duplicate from a separate action.
  return callId ? String(callId) : '';
}

function resolveTurnDedupeKey(mode, hook, antigravityPayload, env = process.env) {
  // Decision-bearing hooks must run each time: skipping one would turn an
  // earlier deny or continuation into an unconditional allow.
  if (!mode || ['pre-tool-use', 'pre-invocation', 'stop'].includes(mode) || !isTurnDedupeEnabled(env)) return null;
  const sessionId = firstNonEmpty([antigravityPayload?.conversationId, antigravityPayload?.session_id]);
  if (!sessionId) return null;
  if (mode === 'session-start') return `session-start:${sessionId}:${hook}`;

  const turnMarker = extractTurnMarker(mode, antigravityPayload);
  return turnMarker ? `${mode}:${sessionId}:${turnMarker}:${hook}` : null;
}

function claimTurnDedupeSlot(dedupeKey, dedupeDir = path.join(os.tmpdir(), 'ecc-ag-hook-dedupe-v1')) {
  if (!dedupeKey) return true;
  try {
    fs.mkdirSync(dedupeDir, { recursive: true });
    const digest = crypto.createHash('sha256').update(dedupeKey).digest('hex').slice(0, 32);
    const lockFile = path.join(dedupeDir, `${digest}.lock`);
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') return true;
      const stat = fs.statSync(lockFile);
      if (Date.now() - stat.mtimeMs < DEDUPE_TTL_MS) {
        return false;
      }
      fs.writeFileSync(lockFile, String(Date.now()));
      return true;
    }
  } catch {
    return true;
  }
}

async function main() {
  const options = parseArgs(process.argv);
  process.env.ECC_HOOK_CONFIG ||= path.resolve(__dirname, '../../ecc/setup.json');
  const profiles = ALL_PROFILE_HOOKS.has(options.hook) ? 'minimal,standard,strict' : undefined;
  if (!isHookEnabled(options.hook, { profiles }) || isDryRun()) {
    writeJson(options.mode === 'post-tool-use' ? {} : { decision: 'allow' });
    return;
  }

  const antigravityPayload = await readParsedInput(options.mode);
  if (!antigravityPayload) return;

  const dedupeKey = resolveTurnDedupeKey(options.mode, options.hook, antigravityPayload);
  if (dedupeKey && !claimTurnDedupeSlot(dedupeKey)) {
    writeJson(options.mode === 'post-tool-use' ? {} : { decision: 'allow' });
    return;
  }

  const eccPayload = adaptAntigravityInputToEcc(antigravityPayload, options.mode);
  const eccJsonString = JSON.stringify(eccPayload);

  // Both accumulator and batch formatter use the same session-scoped temp file.
  if (eccPayload.session_id) process.env.CLAUDE_SESSION_ID = String(eccPayload.session_id);

  switch (options.mode) {
    case 'pre-tool-use':
      handlePreToolUse(options.hook, eccJsonString, eccPayload, antigravityPayload, eccPayload.cwd);
      break;
    case 'post-tool-use':
      handlePostToolUse(options.hook, eccJsonString, antigravityPayload, eccPayload, eccPayload.cwd);
      break;
    case 'pre-invocation':
      handlePreInvocation(options.hook, eccJsonString, eccPayload.cwd);
      break;
    case 'post-invocation':
      handlePostInvocation();
      break;
    case 'session-start':
      handleSessionStart(options.hook, eccJsonString, eccPayload.cwd);
      break;
    case 'stop':
      handleStop(options.hook, eccJsonString, antigravityPayload, eccPayload.cwd);
      break;
    default:
      writeJson({ decision: 'allow' });
  }
}

if (require.main === module) {
  main().catch(err => {
    try {
      const mode = parseArgs(process.argv).mode;
      writeFailure(mode, `ECC hook bridge error: ${err.message}`);
    } catch {
      writeJson({ decision: 'deny', reason: 'ECC hook bridge fatal error' });
    }
  });
}

module.exports = {
  adaptAntigravityInputToEcc,
  resolveTurnDedupeKey,
  claimTurnDedupeSlot,
};
