'use strict';

const path = require('path');
const { shellQuote } = require('./control-pane/actions');
const {
  ANTIGRAVITY_CONFIG_HEALTH_TIMEOUT_SECONDS, ANTIGRAVITY_MCP_TOOL_MATCHER, antigravityGroupForHook, antigravityHookProfiles,
} = require('./antigravity-hook-groups');
const { validateInstallState } = require('./install-state');
const {
  areHooksEnabled,
  getDisabledHookIds,
  getEnabledHookOverrides,
  getHookProfile,
  normalizeId,
  parseBoolean,
  readManagedHookConfig,
  readScopedHookFile,
} = require('./hook-flags');

const IDE_WRITE_EDIT_MATCHER = 'write_to_file|replace_file_content|multi_replace_file_content';
// Antigravity CLI 1.5+ sends write_file / edit_file and Xcode agent sends create_file (#4096).
const CLI_WRITE_EDIT_MATCHER = 'write_file|create_file|edit_file';
const WRITE_EDIT_MATCHER = `${CLI_WRITE_EDIT_MATCHER}|${IDE_WRITE_EDIT_MATCHER}`;
const WRITE_ONLY_MATCHER = 'write_file|create_file|write_to_file';

function parseOverrides(options = {}, env = process.env, managed = {}) {
  const fromManaged = getEnabledHookOverrides(env, managed);
  const raw = options.enabledHooks;
  if (!raw) return fromManaged;
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  for (const item of list) {
    const id = normalizeId(item);
    if (id) fromManaged.add(id);
  }
  return fromManaged;
}

function parseDisabled(options = {}, env = process.env, managed = {}) {
  const disabled = getDisabledHookIds(env, managed);
  const raw = options.disabledHooks;
  if (!raw) return disabled;
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  for (const item of list) {
    const id = normalizeId(item);
    if (id) disabled.add(id);
  }
  return disabled;
}

function quoteBridgeScript(bridgeScript) {
  if (process.platform === 'win32') {
    if (/[%"!$`\r\n]/.test(bridgeScript)) {
      throw new Error('bridgeScript contains unsafe shell expansion characters');
    }
    return `"${bridgeScript}"`;
  }
  return shellQuote(bridgeScript);
}

/**
 * Antigravity Hooks Generator
 *
 * Generates valid Antigravity hooks.json configuration matching Antigravity's
 * lifecycle schema (SessionStart, PreInvocation, PostInvocation, PreToolUse, PostToolUse, Stop)
 * with both CLI and IDE tool matchers pointing to the ECC hook bridge and honoring
 * ECC hook profiles (minimal | standard | strict) plus ecc/setup.json overrides.
 */
function buildAntigravityHooksConfig(options = {}) {
  const { bridgeScript } = options;
  if (typeof bridgeScript !== 'string' || !path.isAbsolute(bridgeScript) || bridgeScript.includes('\0')) {
    throw new Error('bridgeScript must be an absolute path');
  }
  const env = options.env || process.env;
  const managed = options.managedHooks || readManagedHookConfig(env);
  const profile = options.profile
    ? getHookProfile({ ...env, ECC_HOOK_PROFILE: options.profile }, managed)
    : getHookProfile(env, managed);
  const globalEnabled = options.hooksEnabled !== false
    && parseBoolean(managed.enabled, true) && areHooksEnabled(env, managed);
  const enabledOverrides = parseOverrides(options, env, managed);
  const disabledHooks = parseDisabled(options, env, managed);
  const quotedBridgeScript = quoteBridgeScript(bridgeScript);

  const handlerIds = new WeakMap();
  const cmd = (mode, hook, timeout) => {
    const handler = {
      type: 'command',
      command: `node ${quotedBridgeScript} --mode ${mode} --hook ${hook}`,
      timeout,
    };
    handlerIds.set(handler, hook);
    return handler;
  };

  const guardEditHooks = [
    cmd('pre-tool-use', 'pre:edit-write:gateguard-fact-force', 10),
    cmd('pre-tool-use', 'pre:config-protection', 5),
  ];

  const guardPreToolUse = [
    { matcher: 'run_command', hooks: [cmd('pre-tool-use', 'pre:bash:dispatcher', 15)] },
    { matcher: IDE_WRITE_EDIT_MATCHER, hooks: guardEditHooks },
    { matcher: CLI_WRITE_EDIT_MATCHER, hooks: guardEditHooks },
    { matcher: WRITE_ONLY_MATCHER, hooks: [cmd('pre-tool-use', 'pre:write:doc-file-warning', 5)] },
  ];

  const guardPostToolUse = [
    {
      matcher: WRITE_EDIT_MATCHER,
      hooks: [
        cmd('post-tool-use', 'post:edit:accumulator', 10),
        cmd('post-tool-use', 'post:edit:console-warn', 5),
        cmd('post-tool-use', 'post:edit:design-quality-check', 5),
      ],
    },
  ];

  const guardStop = [
    cmd('stop', 'stop:format-typecheck', 300),
    cmd('stop', 'stop:check-console-log', 30),
  ];

  const groups = {
    'ecc-session-start': {
      SessionStart: [
        cmd('session-start', 'session:start', 10),
      ],
      Stop: [cmd('stop', 'stop:observer-lease', 10)],
    },
    'ecc-plan-canvas-sessions': {
      SessionStart: [
        cmd('session-start', 'session-start:plan-canvas-sessions', 15),
      ],
    },
    ...(options.includeConfigHealth ? {
      'ecc-config-health': {
        SessionStart: [
          cmd('session-start', 'config-health:session-start', ANTIGRAVITY_CONFIG_HEALTH_TIMEOUT_SECONDS),
        ],
      },
    } : {}),
    'ecc-guard': {
      PreToolUse: guardPreToolUse,
      PostToolUse: guardPostToolUse,
      Stop: guardStop,
    },
    'ecc-session-end': {
      Stop: [
        cmd('stop', 'stop:session-end', 15),
      ],
    },
    'ecc-quality-gate': {
      PostToolUse: [
        { matcher: WRITE_EDIT_MATCHER, hooks: [cmd('post-tool-use', 'post:quality-gate', 15)] },
        { matcher: 'run_command', hooks: [cmd('post-tool-use', 'post:bash:dispatcher', 10)] },
      ],
    },
    'ecc-cost-tracker': {
      Stop: [cmd('stop', 'stop:cost-tracker', 15)],
    },
    'ecc-desktop-notify': {
      Stop: [cmd('stop', 'stop:desktop-notify', 15)],
    },
    'ecc-evaluate-session': {
      Stop: [cmd('stop', 'stop:evaluate-session', 25)],
    },
    'ecc-context-gate': {
      PreInvocation: [cmd('pre-invocation', 'pre:context-gate', 10)],
    },
    'ecc-hookify-prompt': {
      PreInvocation: [cmd('pre-invocation', 'prompt:hookify-runtime', 10)],
    },
    'ecc-suggest-compact': {
      PreToolUse: [{ matcher: WRITE_EDIT_MATCHER, hooks: [cmd('pre-tool-use', 'pre:edit-write:suggest-compact', 10)] }],
    },
    'ecc-hookify-pre': {
      PreToolUse: [{ matcher: '.*', hooks: [cmd('pre-tool-use', 'pre:hookify-runtime', 10)] }],
    },
    'ecc-hookify-post': {
      PostToolUse: [{ matcher: '.*', hooks: [cmd('post-tool-use', 'post:hookify-runtime', 10)] }],
    },
    'ecc-hookify-stop': {
      Stop: [cmd('stop', 'stop:hookify-runtime', 15)],
    },
    'ecc-plan-canvas-pending': {
      Stop: [cmd('stop', 'stop:plan-canvas-pending', 20)],
    },
    'ecc-observe-pre': {
      PreToolUse: [{ matcher: '.*', hooks: [cmd('pre-tool-use', 'pre:observe', 10)] }],
    },
    'ecc-observe-post': {
      PostToolUse: [{ matcher: '.*', hooks: [cmd('post-tool-use', 'post:observe', 10)] }],
    },
    'ecc-governance-pre': {
      PreToolUse: [{ matcher: `run_command|${WRITE_EDIT_MATCHER}`, hooks: [cmd('pre-tool-use', 'pre:governance-capture', 10)] }],
    },
    'ecc-governance-post': {
      PostToolUse: [{ matcher: `run_command|${WRITE_EDIT_MATCHER}`, hooks: [cmd('post-tool-use', 'post:governance-capture', 10)] }],
    },
    'ecc-metrics-context': {
      PostToolUse: [{
        matcher: WRITE_EDIT_MATCHER,
        hooks: [
          cmd('post-tool-use', 'post:ecc-context-monitor', 5),
          cmd('post-tool-use', 'post:ecc-metrics-bridge', 5),
          cmd('post-tool-use', 'post:session-activity-tracker', 5),
        ],
      }],
    },
    'ecc-mcp-health-pre': {
      PreToolUse: [{ matcher: ANTIGRAVITY_MCP_TOOL_MATCHER, hooks: [cmd('pre-tool-use', 'pre:mcp-health-check', 10)] }],
    },
    'ecc-mcp-health-post': {
      PostToolUse: [{ matcher: ANTIGRAVITY_MCP_TOOL_MATCHER, hooks: [cmd('post-tool-use', 'post:mcp-health-check', 10)] }],
    },
    'ecc-skill-tracker': {
      PostToolUse: [{ matcher: 'Skill|read_file|view_file|invoke_subagent', hooks: [cmd('post-tool-use', 'post:skill:track', 5)] }],
    },
  };

  return Object.fromEntries(Object.entries(groups).map(([groupId, group]) => {
    const allows = handler => {
      const id = handlerIds.get(handler);
      if (antigravityGroupForHook(id) !== groupId) {
        throw new Error(`Antigravity hook ${id} is missing its ${groupId} policy mapping`);
      }
      return !disabledHooks.has(id) && (antigravityHookProfiles(id).includes(profile) || enabledOverrides.has(groupId) || enabledOverrides.has(id));
    };
    const filtered = Object.fromEntries(Object.entries(group).map(([event, entries]) => [
      event, filterHandlers(entries, allows),
    ]));
    const enabled = globalEnabled && !disabledHooks.has(groupId)
      && Object.values(filtered).some(entries => entries.length > 0);
    return [groupId, enabled ? { enabled, ...filtered } : { enabled, ...group }];
  }));
}

function filterHandlers(entries, allows) {
  return entries.flatMap(entry => {
    if (!entry.hooks) return allows(entry) ? [entry] : [];
    const hooks = entry.hooks.filter(allows);
    return hooks.length ? [{ ...entry, hooks }] : [];
  });
}

function resolveAntigravityHookInstallPolicy(targetRoot, env = process.env) {
  const managed = readManagedHookConfig({ ECC_ANTIGRAVITY_HOOK_ROOT: targetRoot });
  // A new consented install can restore hooks removed by a prior decline.
  // A manually disabled setup on an enabled install stays disabled.
  const receipt = managed.enabled === false && readScopedHookFile(targetRoot, 'ecc-install-state.json');
  const state = receipt ? JSON.parse(receipt) : null;
  if (receipt && !validateInstallState(state).valid) throw new Error('Invalid Antigravity install state');
  const wasDeclined = state?.request.hookConsent === 'declined' && !path.relative(targetRoot, state.target.root);
  const managedHooks = wasDeclined ? { ...managed, enabled: true } : managed;
  // Invocation-only disables must not change the registrations written to disk.
  // The bridge still reads the real environment on each invocation.
  const installEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !['ECC_HOOKS_ENABLED', 'CLAUDE_PLUGIN_OPTION_HOOKS_ENABLED', 'ECC_DISABLED_HOOKS'].includes(key)));
  const hooksEnabled = parseBoolean(managedHooks.enabled, true) && areHooksEnabled(installEnv, managedHooks);
  const profile = getHookProfile(env, managedHooks);
  return {
    env: installEnv,
    managedHooks,
    hooksEnabled,
    profile,
    setupHooks: {
      enabled: parseBoolean(managedHooks.enabled, true),
      profile,
      enabledOverrides: [...getEnabledHookOverrides(env, managedHooks)],
      disabled: [...getDisabledHookIds({}, managedHooks)],
    },
  };
}

module.exports = {
  buildAntigravityHooksConfig,
  resolveAntigravityHookInstallPolicy,
};
