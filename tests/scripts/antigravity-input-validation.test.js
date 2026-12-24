'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const bridge = path.join(root, 'scripts/hooks/antigravity-hook-bridge.js');
const health = path.join(root, 'scripts/hooks/mcp-health-check.js');

const isolatedEnv = {
  ...process.env,
  ECC_HOOKS_ENABLED: 'true',
  ECC_HOOK_PROFILE: 'standard',
  ECC_DISABLED_HOOKS: '',
  ECC_DRY_RUN: '0',
  ECC_HOOK_CONFIG: '',
  ECC_ANTIGRAVITY_HOOK_ROOT: '',
};

test('malformed selected cwd denies pre-tool and emits empty post-tool output', () => {
  for (const mode of ['pre-tool-use', 'post-tool-use']) {
    const result = spawnSync(process.execPath, [bridge, '--mode', mode, '--hook', 'pre:config-protection'], {
      input: JSON.stringify({ toolCall: { name: 'edit_file', args: { Cwd: { invalid: true } } } }),
      encoding: 'utf8', env: isolatedEnv,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /working directory/);
    assert.deepEqual(JSON.parse(result.stdout), mode === 'pre-tool-use'
      ? { decision: 'deny', reason: 'ECC hook working directory must be a valid string' } : {});
  }
});

test('malformed workspace paths are rejected when selected as working directory', () => {
  const result = spawnSync(process.execPath, [bridge, '--mode', 'pre-tool-use', '--hook', 'pre:config-protection'], {
    input: JSON.stringify({ workspacePaths: 'C:\\bad', toolCall: { name: 'edit_file', args: {} } }),
    encoding: 'utf8', env: isolatedEnv,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'deny');
  assert.match(result.stderr, /working directory/);
});

test('truncated eager preflight respects fail-open; post-tool remains advisory', () => {
  for (const [event, failOpen, expected] of [['PreToolUse', '0', 2], ['PreToolUse', '1', 0], ['PostToolUse', '0', 0]]) {
    const result = spawnSync(process.execPath, [health, '--antigravity-eager'], {
      input: '{}', encoding: 'utf8', env: { ...process.env, ECC_HOOK_INPUT_TRUNCATED: '1',
        CLAUDE_HOOK_EVENT_NAME: event, ECC_MCP_HEALTH_FAIL_OPEN: failOpen },
    });
    assert.equal(result.status, expected, result.stderr);
    assert.match(result.stderr, /Truncated eager MCP input/);
  }
});
