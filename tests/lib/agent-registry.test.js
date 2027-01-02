'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildAgentRegistry, permissionTier, roleOf } = require('../../scripts/lib/agent-registry');

test('permission tiers follow the most powerful declared tool', () => {
  assert.equal(permissionTier(['Read', 'Grep', 'Glob']).level, 'P0');
  assert.equal(permissionTier(['Read', 'Edit']).level, 'P2');
  assert.equal(permissionTier(['Read', 'Write', 'Bash']).level, 'P3');
  assert.equal(permissionTier(['Read', 'mcp__context7__query-docs']).level, 'P0');
  assert.equal(permissionTier(['mcp__playwright__browser_click']).level, 'P3');
  assert.deepEqual(permissionTier(['Teleport']), { level: 'P3', unknown: ['Teleport'] });
  // Only the action segment is classified: a read-sounding server alias does not hide writes.
  assert.equal(permissionTier(['mcp__github-reader__create_issue']).level, 'P3');
  assert.equal(permissionTier(['mcp__readonly-db__delete_rows']).level, 'P3');
  assert.equal(permissionTier(['mcp__docs__list_pages', 'mcp__docs__get-page']).level, 'P0');
});

test('roles come from the agent name', () => {
  assert.equal(roleOf('security-reviewer'), 'verifier');
  assert.equal(roleOf('gan-evaluator'), 'verifier');
  assert.equal(roleOf('architect'), 'planner');
  assert.equal(roleOf('build-error-resolver'), 'resolver');
  assert.equal(roleOf('chief-of-staff'), 'specialist');
});

test('fixture: findings for name mismatch, missing tools and writing verifiers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agents-'));
  try {
    fs.mkdirSync(path.join(root, 'agents'));
    const agent = (file, body) => fs.writeFileSync(path.join(root, 'agents', file), `---\n${body}\n---\nbody\n`);
    agent('code-reviewer.md', 'name: code-reviewer\ndescription: Use after edits.\ntools: Read, Grep\nmodel: sonnet');
    agent('qa-evaluator.md', 'name: qa-evaluator\ndescription: Scores the app.\ntools: Read, Write, Bash\nmodel: sonnet');
    agent('helper.md', 'name: other\ndescription: Helps.\ntools: ""\nmodel: haiku');
    const registry = buildAgentRegistry({ root });
    const codes = registry.findings.map(item => `${item.agent}:${item.code}`).sort();
    assert.deepEqual(codes, ['helper:NAME_MISMATCH', 'helper:NO_TOOLS', 'helper:NO_USAGE_TRIGGER', 'qa-evaluator:NO_USAGE_TRIGGER', 'qa-evaluator:VERIFIER_CAN_WRITE']);
    assert.deepEqual(registry.summary.byPermissionLevel, { P0: 2, P3: 1 });
    assert.equal(registry.summary.readOnlyVerifiers, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the shipped agents have no registry errors and reviewers stay read-only', () => {
  const registry = buildAgentRegistry();
  assert.equal(registry.summary.agents, fs.readdirSync(path.join(__dirname, '../../agents')).filter(f => f.endsWith('.md')).length);
  assert.deepEqual(registry.findings.filter(item => item.severity === 'error'), []);
  const writers = registry.agents.filter(agent => agent.role === 'verifier' && agent.writes).map(agent => agent.id);
  // gan-evaluator writes its own scored feedback file (GAN harness contract).
  assert.deepEqual(writers, ['gan-evaluator']);
});
