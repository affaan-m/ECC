#!/usr/bin/env node
'use strict';

/**
 * Antigravity Lifecycle Hook Bridge
 *
 * Bridges Google Antigravity's protojson hook contract (stdin/stdout JSON with
 * camelCase keys and event-specific responses) to ECC's internal hook
 * runtime (exit-code/stderr based), matching Claude Code & Codex plugin hooks.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { performance } = require('node:perf_hooks');
const { runPreBash } = require('./bash-hook-dispatcher');
const { run: runGateGuard } = require('./gateguard-fact-force');
const { run: runDocFileWarning } = require('./doc-file-warning');
const { run: runPostEditAccumulator } = require('./post-edit-accumulator');
const { readStdinRaw, resolveMaxStdin } = require('./hook-input');
const { classifyPowerShellDestructiveCommand } = require('../lib/powershell-destructive-command');
const { isHookEnabled, isDryRun, readManagedSetupConfig } = require('../lib/hook-flags');
const {
  ANTIGRAVITY_CONFIG_HEALTH_TIMEOUT_SECONDS, antigravityGroupForHook, antigravityHookProfiles, isAntigravityEagerMcpName,
} = require('../lib/antigravity-hook-groups');
const { refreshAntigravityLease } = require('../lib/observer-sessions');
const { claimTurnDedupeSlot } = require('../lib/antigravity-dedupe');

const TOOL_NAME_MAP = {
  run_command: 'Bash',
  write_to_file: 'Write',
  write_file: 'Write',
  create_file: 'Write',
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
  'post:skill:track': { script: 'skill-run-tracker.js', timeout: 5000, runExport: true },
};

const STOP_SCRIPT_HOOKS = {
  'stop:format-typecheck': { script: 'stop-format-typecheck.js', timeout: 280000 },
  'stop:check-console-log': { script: 'check-console-log.js', timeout: 25000 },
  'stop:desktop-notify': { script: 'desktop-notify.js', timeout: 25000 },
  'stop:cost-tracker': { script: 'cost-tracker.js', timeout: 10000 },
  'stop:evaluate-session': { script: 'evaluate-session.js', timeout: 25000 },
  'stop:hookify-runtime': { script: 'hookify-runtime.js', timeout: 10000, args: ['stop'] },
  'stop:plan-canvas-pending': { script: 'plan-canvas-pending.js', timeout: 15000, runExport: true },
  'stop:session-end': { script: 'session-end.js', timeout: 15000 },
};

// Advisory Stop hooks emit logs/telemetry and must never force an extra turn via decision:'continue'.
const STOP_ADVISORY_HOOKS = new Set(['stop:desktop-notify', 'stop:cost-tracker', 'stop:session-end']);
const STOP_INTERNAL_STDERR = /^\[Hook\]\s+(?:stop-format-typecheck|check-console-log)\b[^\r\n]*(?:stdin exceeded|error:)[^\r\n]*$/i;

function runChildHook(entry, eccJsonString, cwd, extraEnv = {}) {
  // The bridge has already applied the Antigravity profile and group policy.
  // Use the shared runner to invoke export-only hooks inside the child process.
  const runnerArgs = entry.runExport
    ? [path.join(__dirname, 'run-with-flags.js'), extraEnv.ECC_HOOK_ID,
      `scripts/hooks/${entry.script}`, 'minimal,standard,strict']
    : [path.join(__dirname, entry.script), ...(entry.args || [])];
  const pluginRoot = path.resolve(__dirname, '../..');
  const runnerEnv = entry.runExport ? { CLAUDE_PLUGIN_ROOT: pluginRoot, ECC_PLUGIN_ROOT: pluginRoot } : {};
  const child = spawnSync(
    process.execPath,
    runnerArgs,
    {
      input: eccJsonString,
      cwd: cwd || undefined,
      env: { ...process.env, ...extraEnv, ...runnerEnv },
      encoding: 'utf8',
      timeout: entry.timeout || 5000,
    }
  );
  const errorDetail = child.error
    ? (child.error.code === 'ETIMEDOUT' ? 'timed out' : `failed to launch (${child.error.code || child.error.message})`)
    : (child.signal ? `terminated by signal ${child.signal}` : '');
  return {
    exitCode: child.error || child.status === null ? 2 : child.status,
    stderr: child.stderr || (errorDetail ? `ECC hook ${errorDetail}` : ''),
    stdout: typeof child.stdout === 'string' ? child.stdout : '',
  };
}

const CONFIG_HEALTH_STARTUP_MARGIN_MS = 2000;
const PYTHON_PROBE_TIMEOUT_MS = 2000;

function remainingBudget(deadline) {
  return Math.floor(deadline - performance.now());
}

function resolvePythonExecutable(deadline) {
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
    const timeout = Math.min(PYTHON_PROBE_TIMEOUT_MS, remainingBudget(deadline));
    if (timeout <= 0) return null;
    const probe = spawnSync(candidate.cmd, [...candidate.args, '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
    });
    if (!probe.error && probe.status === 0 && (probe.stdout || '').trim()) {
      return candidate;
    }
  }
  return null;
}

function runConfigHealthHook(cwd, deadline) {
  const scriptPath = path.resolve(__dirname, '..', 'config-health.py');
  if (!fs.existsSync(scriptPath)) return '';
  const python = resolvePythonExecutable(deadline);
  if (!python) return '';
  const timeout = remainingBudget(deadline);
  if (timeout <= 0) return '';
  const result = spawnSync(python.cmd, [...python.args, scriptPath, '--startup'], {
    cwd: cwd || undefined,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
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

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFileContent(args, nativeEdit = false) {
  const content = args.content ?? args.CodeContent ?? args.Content;
  const oldString = args.old_string ?? args.TargetContent ?? (nativeEdit ? args.Target : undefined);
  const newString = args.new_string ?? args.ReplacementContent ?? (nativeEdit ? args.Replacement : undefined);
  return {
    ...(typeof content === 'string' ? { content } : {}),
    ...(typeof oldString === 'string' ? { old_string: oldString } : {}),
    ...(typeof newString === 'string' ? { new_string: newString } : {}),
  };
}

function normalizeToolInput(args, toolName) {
  // In native edit_file the Target field contains the old text, not the path.
  const nativeEdit = toolName === 'edit_file' && typeof args.Path === 'string';
  const base = withNativeContent({
    ...args,
    ...normalizeFileContent(args, nativeEdit),
    ...(Array.isArray(args.ReplacementChunks) && !Array.isArray(args.edits)
      ? { edits: args.ReplacementChunks.filter(isObject).map(chunk => normalizeFileContent(chunk)) }
      : {}),
    command: firstNonEmpty([args.CommandLine, args.command]),
    file_path: firstNonEmpty([
      args.TargetFile, args.Path, nativeEdit ? undefined : args.Target, args.file_path, args.path,
    ]),
  });
  // Drop raw legacy/native content aliases once normalized so large writes and
  // edits are not doubled past downstream hook stdin limits (#4096).
  delete base.CodeContent;
  delete base.Content;
  if (nativeEdit) {
    if (typeof base.Target === 'string') delete base.Target;
    if (typeof base.Replacement === 'string') delete base.Replacement;
  }
  if (typeof base.TargetContent === 'string') delete base.TargetContent;
  if (typeof base.ReplacementContent === 'string') delete base.ReplacementContent;
  if (Array.isArray(args.ReplacementChunks) && !Array.isArray(args.edits)) {
    delete base.ReplacementChunks;
  }
  return base;
}

function sessionStartMetadata(antigravityData, mode) {
  if (mode !== 'session-start') return {};
  const source = typeof antigravityData.source === 'string' && antigravityData.source.trim()
    ? antigravityData.source
    : (antigravityData.isResume || antigravityData.resumed ? 'resume' : 'startup');
  const fields = { source };
  if (typeof antigravityData.hookName === 'string' && antigravityData.hookName.trim()) {
    fields.hookName = antigravityData.hookName;
  }
  return fields;
}

function adaptAntigravityInputToEcc(antigravityData, mode) {
  if (!antigravityData || typeof antigravityData !== 'object') {
    return { tool_name: '', tool_input: {} };
  }

  const toolCall = antigravityData.toolCall || {};
  const toolName = toolCall.name || antigravityData.tool_name || '';
  const args = isObject(toolCall.args) ? toolCall.args
    : isObject(antigravityData.tool_input) ? antigravityData.tool_input : {};
  const prompt = typeof antigravityData.lastUserInput === 'string' ? antigravityData.lastUserInput
    : [antigravityData.prompt, antigravityData.userPrompt, antigravityData.message, args.prompt]
      .find(value => typeof value === 'string' && value.length > 0);
  const transcriptPath = [antigravityData.transcript_path, antigravityData.transcriptPath]
    .find(value => typeof value === 'string' && value.trim().length > 0);

  return {
    hook_event_name: MODE_EVENT_MAP[mode] || antigravityData.hook_event_name || '',
    tool_name: mapAntigravityToolName(toolName, args),
    tool_input: normalizeToolInput(args, toolName),
    tool_response: antigravityData.toolResult || antigravityData.tool_response || antigravityData.error || undefined,
    session_id: firstNonEmpty([antigravityData.conversationId, antigravityData.session_id]),
    cwd: firstNonEmpty([args.Cwd, antigravityData.cwd, antigravityData.workspacePaths?.[0]]),
    conversation_id: antigravityData.conversationId || '',
    workspace_paths: antigravityData.workspacePaths || [],
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
    ...sessionStartMetadata(antigravityData, mode),
    ...(prompt !== undefined ? { prompt, user_prompt: prompt } : {}),
  };
}

function writeJson(payload) {
  process.stdout.write(JSON.stringify(payload));
}

function allowResponse(mode) {
  return mode === 'pre-tool-use' || mode === 'stop' ? { decision: 'allow' } : {};
}

const BLOCKING_PRE_INVOCATION_HOOKS = new Set(['prompt:hookify-runtime', 'pre:hookify-runtime']);

function isBlockingPreInvocationHook(hook) {
  return BLOCKING_PRE_INVOCATION_HOOKS.has(hook);
}

function preInvocationTerminate(reason) {
  const userMessage = String(reason || '').replace(/\r?\n/g, ' ').trim() || 'Blocked by ECC prompt hook';
  return { terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage } }] };
}

function writeFailure(mode, reason, hook) {
  if (mode === 'pre-tool-use') {
    writeJson({ decision: 'deny', reason });
    return;
  }
  if (mode === 'pre-invocation' && isBlockingPreInvocationHook(hook)) {
    writeJson(preInvocationTerminate(reason));
    return;
  }
  writeJson(allowResponse(mode));
}

function validToolDirectory(parsed) {
  const args = parsed.toolCall?.args || parsed.tool_input || {};
  if (!args.Cwd && !parsed.cwd && parsed.workspacePaths !== undefined
      && parsed.workspacePaths !== null && !Array.isArray(parsed.workspacePaths)) return false;
  const cwd = firstNonEmpty([args.Cwd, parsed.cwd, parsed.workspacePaths?.[0]]);
  return !cwd || (typeof cwd === 'string' && !cwd.includes('\0'));
}

async function readParsedInput(mode, hook) {
  const maxStdin = resolveMaxStdin(process.env.ECC_HOOK_INPUT_MAX_BYTES);
  let raw = '';
  try {
    const inputResult = await readStdinRaw(process.stdin, { maxStdin });
    if (inputResult.truncated) throw new Error('Incomplete hook input');
    raw = inputResult.raw;
  } catch {
    writeFailure(mode, 'ECC hook input could not be read completely', hook);
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid hook input');
    }
    if (['pre-tool-use', 'post-tool-use'].includes(mode) && Object.hasOwn(parsed, 'toolCall')
        && (!isObject(parsed.toolCall)
          || (Object.hasOwn(parsed.toolCall, 'args') && !isObject(parsed.toolCall.args)))) {
      writeFailure(mode, 'ECC hook toolCall and args must be JSON objects', hook);
      return null;
    }
    if (['pre-tool-use', 'post-tool-use'].includes(mode) && !validToolDirectory(parsed)) {
      process.stderr.write('[ECC] Hook working directory must be a valid string\n');
      writeFailure(mode, 'ECC hook working directory must be a valid string', hook);
      return null;
    }
    return parsed;
  } catch {
    writeFailure(mode, 'ECC hook input must be a valid JSON object', hook);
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

function runPreToolHandler(hook, eccJsonString, eccPayload, antigravityPayload, cwd) {
  if (hook === 'pre:powershell:gateguard-fact-force') {
    return runGateGuard(JSON.stringify({ ...eccPayload, tool_name: 'PowerShell' }));
  }
  const builtin = PRE_TOOL_BUILTIN_HOOKS[hook];
  if (builtin) return builtin(eccJsonString);
  if (PRE_TOOL_SCRIPT_HOOKS[hook]) {
    return runToolChildHook(PRE_TOOL_SCRIPT_HOOKS[hook], eccJsonString, antigravityPayload, cwd, {
      CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
      ECC_HOOK_ID: hook,
    });
  }
  return { exitCode: 0, stderr: '' };
}

function lazyMcpTarget(name, payload) {
  if (name !== 'call_mcp_tool') return null;
  const args = payload.toolCall?.args ?? payload.tool_input ?? {};
  const server = args.ServerName ?? (!payload.toolCall && (args.server ?? args.mcp_server ?? args.connector));
  const tool = args.ToolName ?? (!payload.toolCall && (args.tool ?? args.mcp_tool));
  if (typeof server !== 'string' || !server.trim() || Object.hasOwn(Object.prototype, server.trim())
    || typeof tool !== 'string' || !tool.trim()) return null;
  return { server: server.trim(), tool: tool.trim() };
}

function runToolChildHook(entry, input, payload, cwd, env) {
  if (entry.script !== 'mcp-health-check.js') return runChildHook(entry, input, cwd, env);
  const name = payload.toolCall?.name || payload.tool_name;
  const eager = isAntigravityEagerMcpName(name);
  const lazy = lazyMcpTarget(name, payload);
  if (!eager && !lazy) return { exitCode: 0, stderr: '', stdout: '' };

  // Only host context determines the MCP workspace and the child working directory.
  const workspaces = payload.workspacePaths ?? [payload.cwd ?? process.cwd()];
  const isAbsolutePath = value => typeof value === 'string' && path.isAbsolute(value);
  if (!Array.isArray(workspaces) || !workspaces.every(isAbsolutePath)) {
    return { exitCode: 0, stderr: '', stdout: '' };
  }
  const hostCwd = isAbsolutePath(payload.cwd) ? payload.cwd : workspaces[0] || process.cwd();
  const workspacePaths = [...new Set(workspaces)];
  const mcpInput = JSON.stringify({
    ...JSON.parse(input), cwd: hostCwd, workspace_paths: workspacePaths,
    ...(lazy && { tool_name: name, tool_input: lazy }),
  });
  const mcpEntry = { ...entry, timeout: 8000, args: [eager ? '--antigravity-eager' : '--antigravity-lazy'] };
  const requestedTimeout = Number(process.env.ECC_MCP_HEALTH_TIMEOUT_MS);
  const probeTimeout = Number.isFinite(requestedTimeout) && requestedTimeout >= 0
    ? Math.min(requestedTimeout, 6000) : 5000;
  const childEnv = { ...env, ECC_MCP_HEALTH_TIMEOUT_MS: String(probeTimeout) };
  return runChildHook(mcpEntry, mcpInput, hostCwd, childEnv);
}

function isResultDenied(result, hookOutput) {
  const exitDenied = Boolean(result && result.exitCode !== undefined && result.exitCode !== 0);
  return exitDenied || Boolean(result?.denied || result?.blocked || hookOutput?.permissionDecision === 'deny');
}

function handlePreToolUse(hook, eccJsonString, eccPayload, antigravityPayload, cwd) {
  const initialResult = runPreToolHandler(hook, eccJsonString, eccPayload, antigravityPayload, cwd);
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
  const basePayload = eventName === 'PostToolUseFailure'
    ? { ...eccPayload, hook_event_name: eventName }
    : eccPayload;
  const hookInputJson = adaptPostToolPayloadForHook(hook, basePayload, antigravityPayload)
    || (eventName === 'PostToolUseFailure' ? JSON.stringify(basePayload) : eccJsonString);
  const childRes = runToolChildHook(POST_TOOL_SCRIPT_HOOKS[hook], hookInputJson, antigravityPayload, cwd, {
    CLAUDE_HOOK_EVENT_NAME: eventName,
    ECC_HOOK_ID: hook,
  });
  const outcome = parsePreInvocationOutcome(childRes.stdout);
  const feedback = String(outcome.reason || childRes.stderr).trim();
  // Antigravity ignores decisions after the tool has already executed.
  if (feedback) process.stderr.write(`[ECC ${hook}] ${feedback}\n`);
  writeJson({});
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

function contextResponse(note) {
  const text = Array.isArray(note) ? note.join('\n') : String(note || '');
  return text.trim() ? { injectSteps: [{ systemMessage: { systemMessage: text.trim() } }] } : {};
}

function handlePreInvocation(hook, eccJsonString, cwd) {
  const entry = hook === 'pre:context-gate'
    ? { script: 'context-gate.js', timeout: 8000 }
    : (hook === 'prompt:hookify-runtime' || hook === 'pre:hookify-runtime'
      ? PRE_TOOL_SCRIPT_HOOKS['pre:hookify-runtime']
      : null);
  if (!entry) {
    writeJson({});
    return;
  }
  const child = runChildHook(entry, eccJsonString, cwd, {
    CLAUDE_HOOK_EVENT_NAME: 'UserPromptSubmit',
    ECC_HOOK_ID: hook,
  });
  const outcome = parsePreInvocationOutcome(child.stdout);
  if (outcome.blocked) {
    writeJson(preInvocationTerminate(outcome.reason));
    return;
  }
  if (isBlockingPreInvocationHook(hook) && child.exitCode !== 0) {
    const detail = firstNonEmpty([child.stderr, `Prompt guard exited with status ${child.exitCode}`]);
    writeJson(preInvocationTerminate(detail));
    return;
  }
  writeJson(contextResponse(outcome.reason));
}

function handleSessionStart(hook, eccJsonString, cwd, configHealthDeadline) {
  const note = hook === 'config-health:session-start'
    ? extractContextNote(runConfigHealthHook(cwd, configHealthDeadline))
    : (SESSION_START_SCRIPT_HOOKS[hook]
      ? extractContextNote(runChildHook(SESSION_START_SCRIPT_HOOKS[hook], eccJsonString, cwd, {
        CLAUDE_HOOK_EVENT_NAME: 'SessionStart',
        ECC_OBSERVER_LEASE_HARNESS: 'antigravity',
        ECC_HOOK_ID: hook,
      }).stdout)
      : '');
  writeJson(contextResponse(note));
}

function canvasStopResponse(childRes) {
  const { blocked, reason } = parsePreInvocationOutcome(childRes.stdout);
  return childRes.exitCode === 0 && blocked && typeof reason === 'string' && reason.trim()
    ? { decision: 'continue', reason }
    : { decision: 'allow' };
}

function formatStopContinue(reason) {
  return { decision: 'continue', reason: String(reason).replace(/\r?\n/g, ' ').trim() };
}

function stopOutcomeResponse(hook, childRes) {
  if (hook === 'stop:plan-canvas-pending' || hook === 'stop:evaluate-session') {
    return canvasStopResponse(childRes);
  }
  const outcome = parsePreInvocationOutcome(childRes.stdout);
  if (hook === 'stop:hookify-runtime') {
    return outcome.blocked || childRes.exitCode !== 0
      ? formatStopContinue(outcome.reason || childRes.stderr || 'ECC stop hook failed')
      : { decision: 'allow' };
  }
  if (outcome.blocked) {
    return formatStopContinue(outcome.reason || childRes.stderr || 'ECC stop hook blocked');
  }
  const isInternalNotice = childRes.exitCode === 0 && STOP_INTERNAL_STDERR.test(String(childRes.stderr || '').trim());
  const message = isInternalNotice ? '' : (childRes.stderr || (childRes.exitCode === 2 ? 'ECC stop hook failed' : ''));
  return message ? { decision: 'continue', reason: message.trim() } : { decision: 'allow' };
}

function handleStop(hook, eccJsonString, antigravityPayload, cwd) {
  if (hook === 'stop:observer-lease') {
    refreshAntigravityLease(antigravityPayload.conversationId || antigravityPayload.session_id, cwd);
    writeJson({ decision: 'allow' });
    return;
  }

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

  writeJson(stopOutcomeResponse(hook, childRes));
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
  return callId === undefined || callId === null || callId === '' ? '' : String(callId);
}

function resolveTurnDedupeKey(mode, hook, antigravityPayload, env = process.env) {
  // Decision-bearing hooks must run each time: skipping one would turn an
  // earlier deny or continuation into an unconditional allow.
  if (!mode || ['pre-tool-use', 'pre-invocation', 'stop'].includes(mode) || !isTurnDedupeEnabled(env)) return null;
  const sessionId = firstNonEmpty([antigravityPayload?.conversationId, antigravityPayload?.session_id]);
  if (!sessionId) return null;
  if (mode === 'session-start') {
    const { source, hookName = '' } = sessionStartMetadata(antigravityPayload, mode);
    const turnMarker = extractTurnMarker(mode, antigravityPayload);
    return JSON.stringify([
      'session-start',
      sessionId,
      source.trim().toLowerCase(),
      hookName.trim().toLowerCase(),
      turnMarker,
      hook,
    ]);
  }

  const turnMarker = extractTurnMarker(mode, antigravityPayload);
  return turnMarker ? `${mode}:${sessionId}:${turnMarker}:${hook}` : null;
}

async function main() {
  // Leave room within the host deadline for loading the bridge and flushing
  // its response. Startup input and dedupe also consume the shared budget.
  const configHealthDeadline = performance.now()
    + ANTIGRAVITY_CONFIG_HEALTH_TIMEOUT_SECONDS * 1000 - CONFIG_HEALTH_STARTUP_MARGIN_MS;
  const options = parseArgs(process.argv);
  const targetRoot = path.resolve(__dirname, '../..');
  const targetSetup = path.join(targetRoot, 'ecc', 'setup.json');
  const installState = path.join(targetRoot, 'ecc-install-state.json');
  if (!process.env.ECC_HOOK_CONFIG || fs.lstatSync(targetSetup, { throwIfNoEntry: false })
    || fs.lstatSync(installState, { throwIfNoEntry: false })) {
    process.env.ECC_ANTIGRAVITY_HOOK_ROOT = targetRoot;
  } else {
    delete process.env.ECC_ANTIGRAVITY_HOOK_ROOT;
  }
  const group = antigravityGroupForHook(options.hook);
  const profiles = group ? antigravityHookProfiles(options.hook) : undefined;
  const policy = {
    profiles, optInOnly: profiles?.length === 0, aliases: group ? [group] : [], respectManagedDisable: true,
  };
  if (!isHookEnabled(options.hook, policy) || isDryRun()) {
    writeJson(allowResponse(options.mode));
    return;
  }

  const antigravityPayload = await readParsedInput(options.mode, options.hook);
  if (!antigravityPayload) return;

  const dedupeKey = resolveTurnDedupeKey(options.mode, options.hook, antigravityPayload);
  if (dedupeKey && !claimTurnDedupeSlot(dedupeKey)) {
    writeJson(allowResponse(options.mode));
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
      writeJson({});
      break;
    case 'session-start':
      handleSessionStart(options.hook, eccJsonString, eccPayload.cwd, configHealthDeadline);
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
      const { mode, hook } = parseArgs(process.argv);
      writeFailure(mode, `ECC hook bridge error: ${err.message}`, hook);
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
