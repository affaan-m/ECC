'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

test('default eager stdio probe finishes before the bridge deadline', { timeout: 20000 }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-eager-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const configDir = path.join(home, '.gemini', 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(configDir, 'mcp_config.json'), JSON.stringify({ mcpServers: {
    test_server: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
      tools: { search: { eager: true } } },
  } }));
  const state = path.join(root, 'state.json');
  const env = { ...process.env, HOME: home, USERPROFILE: home, ECC_HOOKS_ENABLED: 'true',
    ECC_HOOK_PROFILE: 'strict', ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0',
    ECC_ANTIGRAVITY_ENABLED_HOOKS: 'pre:mcp-health-check', ECC_MCP_HEALTH_STATE_PATH: state };
  delete env.ECC_MCP_HEALTH_TIMEOUT_MS;
  const bridge = path.resolve(__dirname, '../../scripts/hooks/antigravity-hook-bridge.js');
  const result = spawnSync(process.execPath, [bridge, '--mode', 'pre-tool-use', '--hook', 'pre:mcp-health-check'], {
    cwd: workspace, env, encoding: 'utf8', timeout: 15000,
    input: JSON.stringify({ cwd: workspace, workspacePaths: [workspace], toolCall: { name: 'mcp_test_server_search', args: {} } }),
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'allow', result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).servers.test_server.status, 'healthy');
});

function lazyFixture(t, claudeScript) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-lazy-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const configDir = path.join(home, '.gemini', 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(workspace);
  const waitingServer = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] };
  fs.writeFileSync(path.join(configDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { shared: waitingServer } }));
  if (claudeScript) {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {
      shared: { command: process.execPath, args: ['-e', claudeScript] },
    } }));
  }
  const state = path.join(root, 'state.json');
  const env = { ...process.env, HOME: home, USERPROFILE: home, ECC_HOOKS_ENABLED: 'true',
    ECC_HOOK_PROFILE: 'strict', ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0',
    ECC_ANTIGRAVITY_ENABLED_HOOKS: 'pre:mcp-health-check', ECC_MCP_HEALTH_STATE_PATH: state };
  delete env.ECC_MCP_HEALTH_TIMEOUT_MS;
  const bridge = path.resolve(__dirname, '../../scripts/hooks/antigravity-hook-bridge.js');
  const result = spawnSync(process.execPath, [bridge, '--mode', 'pre-tool-use', '--hook', 'pre:mcp-health-check'], {
    cwd: workspace, env, encoding: 'utf8', timeout: 15000,
    input: JSON.stringify({ cwd: workspace, workspacePaths: [workspace], toolCall: {
      name: 'call_mcp_tool', args: { ServerName: 'shared', ToolName: 'ping' },
    } }),
  });
  return { result, state };
}

test('lazy MCP probes use the Antigravity registry when Claude shares the alias', { timeout: 20000 }, t => {
  const { result, state } = lazyFixture(t, 'process.exit(1)');
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'allow', result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).servers.shared.status, 'healthy');
});

test('default lazy stdio probe leaves time for child startup and cleanup', { timeout: 20000 }, t => {
  const { result, state } = lazyFixture(t, 'setInterval(() => {}, 1000)');
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'allow', result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).servers.shared.status, 'healthy');
});
