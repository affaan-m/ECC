'use strict';

// Agent capability registry for orchestration and permission review.
//
// Derived entirely from agents/*.md frontmatter, so it adds no competing source
// of truth. Each agent gets a role class (from its name) and a permission tier
// (from its declared tools, mapped to the P0–P5 policy in
// docs/governance/ECC-PERMISSION-POLICY.md). Declared tools are a ceiling the
// host enforces; they are not proof of behaviour — a Bash grant can still
// mutate files, which is why verifiers holding Bash are reported, not trusted.

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '../..');

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'LS']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const EXEC_TOOLS = new Set(['Bash']);
// MCP actions treated as read-only: the verb must start the action name.
const READ_ACTION = /^(get|list|read|search|query|resolve|fetch|find|view|describe)([_-]|$)/i;

// Phrases that tell an orchestrator when to pick the agent.
const USAGE_TRIGGER = /\b(use (when|for|proactively|immediately|after|before|to|on|in|it)|must be used|proactively|when\b|whenever|invoke)/i;

const ROLE_RULES = Object.freeze([
  ['verifier', /(reviewer|auditor|evaluator|verifier|inspector|critic|judge)$/],
  ['planner', /(architect|planner|strategist|designer)$/],
  ['resolver', /(resolver|fixer|debugger|cleaner|simplifier)$/],
  ['builder', /(developer|engineer|builder|implementer|generator|writer|updater|creator)$/],
]);

function roleOf(id) {
  for (const [role, pattern] of ROLE_RULES) if (pattern.test(id)) return role;
  return 'specialist';
}

/** P0 read-only, P2 reversible writes in the workspace, P3 command execution.
 * MCP tools are classed by their verb; unknown tools are treated as P3 so an
 * unclassified grant is never under-reported. */
function permissionTier(tools) {
  let tier = 0;
  const unknown = [];
  for (const tool of tools) {
    if (READ_TOOLS.has(tool)) continue;
    if (WRITE_TOOLS.has(tool)) { tier = Math.max(tier, 2); continue; }
    if (EXEC_TOOLS.has(tool)) { tier = Math.max(tier, 3); continue; }
    if (/^mcp__/.test(tool)) {
      // Classify the action segment only: a server alias containing "read" or
      // "get" must not make its write actions look read-only.
      const action = tool.slice(tool.lastIndexOf('__') + 2);
      if (!READ_ACTION.test(action)) tier = Math.max(tier, 3);
      continue;
    }
    unknown.push(tool);
    tier = Math.max(tier, 3);
  }
  return { level: `P${tier}`, unknown };
}

function parseFrontmatter(content, file) {
  const match = content.replace(/\r\n?/g, '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) throw new Error(`${file}: missing frontmatter`);
  return yaml.load(match[1], { schema: yaml.JSON_SCHEMA }) || {};
}

function toolList(value) {
  if (Array.isArray(value)) return value.map(String).map(tool => tool.trim()).filter(Boolean);
  return String(value || '').split(',').map(tool => tool.trim()).filter(Boolean);
}

/** Build the registry and the findings that matter for orchestration. */
function buildAgentRegistry({ root = ROOT } = {}) {
  const dir = path.join(root, 'agents');
  const agents = [];
  for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.md')).sort()) {
    const metadata = parseFrontmatter(fs.readFileSync(path.join(dir, file), 'utf8'), `agents/${file}`);
    const id = file.slice(0, -3);
    const tools = toolList(metadata.tools);
    const { level, unknown } = permissionTier(tools);
    const description = String(metadata.description || '');
    agents.push({
      id, name: metadata.name || id, role: roleOf(id), model: metadata.model || null, tools,
      permission_level: level, writes: tools.some(tool => WRITE_TOOLS.has(tool)), executes: tools.some(tool => EXEC_TOOLS.has(tool)),
      describes_when_to_use: USAGE_TRIGGER.test(description),
      unknown_tools: unknown, description,
    });
  }
  const findings = [];
  for (const agent of agents) {
    if (agent.name !== agent.id) findings.push({ severity: 'error', code: 'NAME_MISMATCH', agent: agent.id, message: `name "${agent.name}" differs from file name` });
    if (!agent.tools.length) findings.push({ severity: 'error', code: 'NO_TOOLS', agent: agent.id, message: 'no tools declared' });
    if (agent.role === 'verifier' && agent.writes) {
      findings.push({ severity: 'warning', code: 'VERIFIER_CAN_WRITE', agent: agent.id,
        message: 'verifier holds Write/Edit; independence relies on it only writing its own report' });
    }
    if (!agent.describes_when_to_use) findings.push({ severity: 'info', code: 'NO_USAGE_TRIGGER', agent: agent.id, message: 'description does not say when to use the agent' });
  }
  const byLevel = {};
  const byRole = {};
  for (const agent of agents) {
    byLevel[agent.permission_level] = (byLevel[agent.permission_level] || 0) + 1;
    byRole[agent.role] = (byRole[agent.role] || 0) + 1;
  }
  const verifiers = agents.filter(agent => agent.role === 'verifier');
  return {
    schemaVersion: 'ecc.agent-registry.v1',
    agents,
    summary: {
      agents: agents.length, byRole, byPermissionLevel: byLevel,
      verifiers: verifiers.length, readOnlyVerifiers: verifiers.filter(agent => !agent.writes).length,
      withUsageTrigger: agents.filter(agent => agent.describes_when_to_use).length,
    },
    findings,
  };
}

module.exports = { buildAgentRegistry, permissionTier, roleOf };
