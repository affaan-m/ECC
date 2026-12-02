'use strict';

const path = require('path');
const { shellQuote } = require('./control-pane/actions');
const {
  areHooksEnabled,
  getDisabledHookIds,
  getEnabledHookOverrides,
  getHookProfile,
  normalizeId,
  readManagedHookConfig,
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
  const globalEnabled = options.hooksEnabled !== undefined
    ? Boolean(options.hooksEnabled)
    : areHooksEnabled(env, managed);
  const isStrict = profile === 'strict';
  const isMinimal = profile === 'minimal';
  const enabledOverrides = parseOverrides(options, env, managed);
  const disabledHooks = parseDisabled(options, env, managed);

<<<<<<< HEAD
  const preToolUseHandlers = [
    {
      matcher: 'run_command',
      hooks: [
        {
          type: 'command',
          command: `node ${quotedBridgeScript} --mode pre-tool-use --hook pre:bash:dispatcher`,
          timeout: 15,
        },
      ],
    },
    {
      matcher: FILE_TOOLS,
      hooks: [
        {
          type: 'command',
          command: `node ${quotedBridgeScript} --mode pre-tool-use --hook pre:edit-write:gateguard-fact-force`,
          timeout: 10,
        },
        {
          type: 'command',
          command: `node ${quotedBridgeScript} --mode pre-tool-use --hook pre:config-protection`,
          timeout: 5,
        },
      ],
    },
  ];

  // Runtime hook flags select the profile, including explicit environment overrides.
  preToolUseHandlers.push({
      matcher: WRITE_TOOLS,
      hooks: [
        {
          type: 'command',
          command: `node ${quotedBridgeScript} --mode pre-tool-use --hook pre:write:doc-file-warning`,
          timeout: 5,
        },
      ],
=======
  const isDisabled = hookId => !globalEnabled || disabledHooks.has(normalizeId(hookId));
  const optEnabled = (hookId, strictDefault = false) => (
    !isDisabled(hookId) && (enabledOverrides.has(normalizeId(hookId)) || (isStrict && strictDefault))
  );
  const quotedBridgeScript = quoteBridgeScript(bridgeScript);

  const cmd = (mode, hook, timeout) => ({
    type: 'command',
    command: `node ${quotedBridgeScript} --mode ${mode} --hook ${hook}`,
    timeout,
>>>>>>> 80a19da3 (feat(antigravity): register lifecycle hooks)
  });

  const guardEditHooks = [
    cmd('pre-tool-use', 'pre:edit-write:gateguard-fact-force', 10),
    cmd('pre-tool-use', 'pre:config-protection', 5),
  ];

  const guardPreToolUse = [
    { matcher: 'run_command', hooks: [cmd('pre-tool-use', 'pre:bash:dispatcher', 15)] },
    { matcher: IDE_WRITE_EDIT_MATCHER, hooks: guardEditHooks },
    { matcher: CLI_WRITE_EDIT_MATCHER, hooks: guardEditHooks },
    ...(isMinimal ? [] : [{ matcher: WRITE_ONLY_MATCHER, hooks: [cmd('pre-tool-use', 'pre:write:doc-file-warning', 5)] }]),
  ];

  const guardPostToolUse = [
    {
      matcher: WRITE_EDIT_MATCHER,
      hooks: [
        cmd('post-tool-use', 'post:edit:accumulator', 10),
        ...(isMinimal
          ? []
          : [
            cmd('post-tool-use', 'post:edit:console-warn', 5),
            cmd('post-tool-use', 'post:edit:design-quality-check', 5),
          ]),
      ],
    },
  ];

  const guardStop = isMinimal
    ? [cmd('stop', 'stop:check-console-log', 30)]
    : [
      cmd('stop', 'stop:format-typecheck', 300),
      cmd('stop', 'stop:check-console-log', 30),
    ];

  return {
    'ecc-session-start': {
      enabled: !isDisabled('ecc-session-start'),
      SessionStart: [
        cmd('session-start', 'session:start', 10),
      ],
    },
    'ecc-plan-canvas-sessions': {
      enabled: optEnabled('ecc-plan-canvas-sessions', true),
      SessionStart: [
        cmd('session-start', 'session-start:plan-canvas-sessions', 15),
      ],
    },
    ...(options.includeConfigHealth ? {
      'ecc-config-health': {
        enabled: !isDisabled('ecc-config-health'),
        SessionStart: [
          cmd('session-start', 'config-health:session-start', 10),
        ],
      },
    } : {}),
    'ecc-guard': {
      enabled: !isDisabled('ecc-guard'),
      PreToolUse: guardPreToolUse,
      PostToolUse: guardPostToolUse,
      Stop: guardStop,
    },
    'ecc-session-end': {
      enabled: !isDisabled('ecc-session-end') && (!isMinimal || enabledOverrides.has('ecc-session-end')),
      Stop: [
        cmd('stop', 'stop:session-end', 15),
        cmd('stop', 'session:end:marker', 10),
      ],
    },
    'ecc-quality-gate': {
      enabled: optEnabled('ecc-quality-gate', true),
      PostToolUse: [
        { matcher: WRITE_EDIT_MATCHER, hooks: [cmd('post-tool-use', 'post:quality-gate', 15)] },
        { matcher: 'run_command', hooks: [cmd('post-tool-use', 'post:bash:dispatcher', 10)] },
      ],
    },
    'ecc-cost-tracker': {
      enabled: optEnabled('ecc-cost-tracker', false),
      Stop: [cmd('stop', 'stop:cost-tracker', 15)],
    },
    'ecc-desktop-notify': {
      enabled: optEnabled('ecc-desktop-notify', false),
      Stop: [cmd('stop', 'stop:desktop-notify', 15)],
    },
    'ecc-evaluate-session': {
      enabled: optEnabled('ecc-evaluate-session', false),
      Stop: [cmd('stop', 'stop:evaluate-session', 25)],
    },
    'ecc-context-gate': {
      enabled: optEnabled('ecc-context-gate', true),
      PreInvocation: [cmd('pre-invocation', 'pre:context-gate', 10)],
    },
    'ecc-hookify-prompt': {
      enabled: optEnabled('ecc-hookify-prompt', true),
      PreInvocation: [cmd('pre-invocation', 'prompt:hookify-runtime', 10)],
    },
    'ecc-suggest-compact': {
      enabled: optEnabled('ecc-suggest-compact', true),
      PreToolUse: [{ matcher: WRITE_EDIT_MATCHER, hooks: [cmd('pre-tool-use', 'pre:edit-write:suggest-compact', 10)] }],
    },
    'ecc-hookify-pre': {
      enabled: optEnabled('ecc-hookify-pre', true),
      PreToolUse: [{ matcher: '.*', hooks: [cmd('pre-tool-use', 'pre:hookify-runtime', 10)] }],
    },
    'ecc-hookify-post': {
      enabled: optEnabled('ecc-hookify-post', true),
      PostToolUse: [{ matcher: '.*', hooks: [cmd('post-tool-use', 'post:hookify-runtime', 10)] }],
    },
    'ecc-hookify-stop': {
      enabled: optEnabled('ecc-hookify-stop', true),
      Stop: [cmd('stop', 'stop:hookify-runtime', 15)],
    },
    'ecc-plan-canvas-pending': {
      enabled: optEnabled('ecc-plan-canvas-pending', false),
      Stop: [cmd('stop', 'stop:plan-canvas-pending', 20)],
    },
    'ecc-observe-pre': {
      enabled: optEnabled('ecc-observe-pre', false),
      PreToolUse: [{ matcher: '.*', hooks: [cmd('pre-tool-use', 'pre:observe', 10)] }],
    },
    'ecc-observe-post': {
      enabled: optEnabled('ecc-observe-post', false),
      PostToolUse: [{ matcher: '.*', hooks: [cmd('post-tool-use', 'post:observe', 10)] }],
    },
    'ecc-governance-pre': {
      enabled: optEnabled('ecc-governance-pre', true),
      PreToolUse: [{ matcher: `run_command|${WRITE_EDIT_MATCHER}`, hooks: [cmd('pre-tool-use', 'pre:governance-capture', 10)] }],
    },
    'ecc-governance-post': {
      enabled: optEnabled('ecc-governance-post', true),
      PostToolUse: [{ matcher: `run_command|${WRITE_EDIT_MATCHER}`, hooks: [cmd('post-tool-use', 'post:governance-capture', 10)] }],
    },
    'ecc-metrics-context': {
      enabled: optEnabled('ecc-metrics-context', true),
      PostToolUse: [{
<<<<<<< HEAD
        matcher: FILE_TOOLS,
        hooks: [{
          type: 'command',
          command: `node ${quotedBridgeScript} --mode post-tool-use --hook post:edit:accumulator`,
          timeout: 10,
        }],
=======
        matcher: WRITE_EDIT_MATCHER,
        hooks: [
          cmd('post-tool-use', 'post:ecc-context-monitor', 5),
          cmd('post-tool-use', 'post:ecc-metrics-bridge', 5),
          cmd('post-tool-use', 'post:session-activity-tracker', 5),
        ],
>>>>>>> 80a19da3 (feat(antigravity): register lifecycle hooks)
      }],
    },
    'ecc-mcp-health-pre': {
      enabled: optEnabled('ecc-mcp-health-pre', true),
      PreToolUse: [{ matcher: 'call_mcp_tool', hooks: [cmd('pre-tool-use', 'pre:mcp-health-check', 10)] }],
    },
    'ecc-mcp-health-post': {
      enabled: optEnabled('ecc-mcp-health-post', true),
      PostToolUse: [{ matcher: 'call_mcp_tool', hooks: [cmd('post-tool-use', 'post:mcp-health-check', 10)] }],
    },
    'ecc-skill-tracker': {
      enabled: optEnabled('ecc-skill-tracker', false),
      PostToolUse: [{ matcher: 'Skill|read_file|view_file|invoke_subagent', hooks: [cmd('post-tool-use', 'post:skill:track', 5)] }],
    },
  };
}

module.exports = {
  buildAntigravityHooksConfig,
};
