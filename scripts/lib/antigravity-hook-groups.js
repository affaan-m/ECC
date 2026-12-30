'use strict';

const eagerMcpPattern = 'mcp_[A-Za-z0-9_-]{1,256}';
const eagerMcpName = new RegExp(`^${eagerMcpPattern}$`);

// Antigravity registers groups, while ECC applies profile controls to handlers.
const members = new Map([
  ['ecc-session-start', ['session:start', 'stop:observer-lease']],
  ['ecc-plan-canvas-sessions', ['session-start:plan-canvas-sessions']],
  ['ecc-config-health', ['config-health:session-start']],
  ['ecc-guard', [
    'pre:bash:dispatcher', 'pre:edit-write:gateguard-fact-force', 'pre:config-protection',
    'pre:write:doc-file-warning', 'post:edit:accumulator', 'post:edit:console-warn',
    'post:edit:design-quality-check', 'stop:format-typecheck', 'stop:check-console-log',
  ]],
  ['ecc-session-end', ['stop:session-end']],
  ['ecc-quality-gate', ['post:quality-gate', 'post:bash:dispatcher']],
  ['ecc-cost-tracker', ['stop:cost-tracker']],
  ['ecc-desktop-notify', ['stop:desktop-notify']],
  ['ecc-evaluate-session', ['stop:evaluate-session']],
  ['ecc-context-gate', ['pre:context-gate']],
  ['ecc-hookify-prompt', ['prompt:hookify-runtime']],
  ['ecc-suggest-compact', ['pre:edit-write:suggest-compact']],
  ['ecc-hookify-pre', ['pre:hookify-runtime']],
  ['ecc-hookify-post', ['post:hookify-runtime']],
  ['ecc-hookify-stop', ['stop:hookify-runtime']],
  ['ecc-plan-canvas-pending', ['stop:plan-canvas-pending']],
  ['ecc-observe-pre', ['pre:observe']],
  ['ecc-observe-post', ['post:observe']],
  ['ecc-governance-pre', ['pre:governance-capture']],
  ['ecc-governance-post', ['post:governance-capture']],
  ['ecc-metrics-context', ['post:ecc-context-monitor', 'post:ecc-metrics-bridge', 'post:session-activity-tracker']],
  ['ecc-mcp-health-pre', ['pre:mcp-health-check']],
  ['ecc-mcp-health-post', ['post:mcp-health-check']],
  ['ecc-skill-tracker', ['post:skill:track']],
]);
const groups = new Map([...members].flatMap(([group, handlers]) =>
  handlers.map(handler => [handler, group])));

const allProfiles = Object.freeze(['minimal', 'standard', 'strict']);
const standardProfiles = Object.freeze(['standard', 'strict']);
const strictProfile = Object.freeze(['strict']);
const optInOnly = Object.freeze([]);
const profileByGroup = new Map([
  ['ecc-session-start', allProfiles],
  ['ecc-config-health', allProfiles],
  ['ecc-session-end', standardProfiles],
  ...[
    'ecc-plan-canvas-sessions', 'ecc-quality-gate', 'ecc-context-gate', 'ecc-hookify-prompt',
    'ecc-suggest-compact', 'ecc-hookify-pre', 'ecc-hookify-post', 'ecc-hookify-stop',
    'ecc-governance-pre', 'ecc-governance-post', 'ecc-metrics-context', 'ecc-mcp-health-pre',
    'ecc-mcp-health-post',
  ].map(group => [group, strictProfile]),
]);
const minimalGuards = new Set(['pre:bash:dispatcher', 'pre:config-protection', 'pre:edit-write:gateguard-fact-force']);

function antigravityHookProfiles(hook) {
  const group = groups.get(hook);
  if (group === 'ecc-guard') return minimalGuards.has(hook) ? allProfiles : standardProfiles;
  return profileByGroup.get(group) || optInOnly;
}

module.exports = {
  antigravityHookProfiles,
  ANTIGRAVITY_CONFIG_HEALTH_TIMEOUT_SECONDS: 10,
  ANTIGRAVITY_MCP_TOOL_MATCHER: `^(call_mcp_tool|${eagerMcpPattern})$`,
  isAntigravityEagerMcpName: name => typeof name === 'string' && eagerMcpName.test(name),
  antigravityGroupForHook: hook => groups.get(hook),
  antigravityHookGroupIds: () => [...members.keys()],
  antigravityHooksInGroup: group => members.get(group) || [],
};
