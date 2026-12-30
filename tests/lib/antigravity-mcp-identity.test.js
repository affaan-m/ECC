'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { resolveAntigravityEagerTarget } = require('../../scripts/lib/antigravity-mcp-identity');

const server = tool => ({
  command: process.execPath, tools: { [tool]: { eager: true } },
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-eager-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace);
  const globalPath = path.join(home, '.gemini', 'config', 'mcp_config.json');
  const localPath = path.join(workspace, '.agents', 'mcp_config.json');
  const write = (file, mcpServers) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers }));
  };
  return {
    root,
    home,
    workspace,
    globalPath,
    writeTrusted: servers => write(globalPath, servers),
    writeWorkspace: servers => write(localPath, servers),
    writePlugin: servers => write(path.join(home, '.gemini', 'config', 'plugins', 'test', 'mcp_config.json'), servers),
    resolve: name => resolveAntigravityEagerTarget(name, { home, workspacePaths: [workspace] }),
  };
}

test('requires an exact trusted eager tool, including underscores in server and tool', t => {
  const f = fixture(t);
  f.writeTrusted({ docs_team: server('search_index') });
  const target = f.resolve('mcp_docs_team_search_index');
  assert.equal(target.server, 'docs_team');
  assert.equal(target.tool, 'search_index');
  const canonicalGlobalPath = path.join(fs.realpathSync(f.home), '.gemini', 'config', 'mcp_config.json');
  assert.equal(target.resolvedConfig.source, canonicalGlobalPath);
  assert.equal(f.resolve('mcp_docs_team_unknown'), null);
  assert.equal(f.resolve('call_mcp_tool'), null);
});

test('resolves eager target consistently when temp root uses an aliased path', t => {
  const f = fixture(t);
  f.writeTrusted({ docs_team: server('search_index') });
  const aliasedHome = path.join(f.root, 'home-alias');
  const realHome = fs.realpathSync(f.home);
  const nativeRealpath = fs.realpathSync;
  const mock = t.mock.method(fs, 'realpathSync', (file, ...args) => {
    const resolved = path.resolve(String(file));
    if (resolved === path.resolve(aliasedHome) || resolved.startsWith(`${path.resolve(aliasedHome)}${path.sep}`)) {
      return nativeRealpath(path.join(realHome, path.relative(aliasedHome, resolved)), ...args);
    }
    return nativeRealpath(file, ...args);
  });
  const target = resolveAntigravityEagerTarget('mcp_docs_team_search_index', {
    home: aliasedHome, workspacePaths: [f.workspace],
  });
  mock.mock.restore();
  assert.equal(target.server, 'docs_team');
  assert.equal(target.resolvedConfig.source, path.join(realHome, '.gemini', 'config', 'mcp_config.json'));
});

test('health hook records only verified eager failures and ignores successful posts', t => {
  const f = fixture(t);
  f.writeTrusted({ docs_team: { serverUrl: 'https://example.invalid', tools: { search_index: { eager: true } } } });
  const state = path.join(f.home, 'state.json');
  const script = path.resolve(__dirname, '../../scripts/hooks/mcp-health-check.js');
  const run = (event, toolName, workspacePaths = [f.workspace], cwd = f.workspace) => {
    const result = spawnSync(process.execPath, [script, '--antigravity-eager'], {
      cwd, encoding: 'utf8', timeout: 10000,
      env: {
        ...process.env, HOME: f.home, USERPROFILE: f.home,
        ECC_MCP_HEALTH_STATE_PATH: state, CLAUDE_HOOK_EVENT_NAME: event,
        ECC_HOOK_INPUT_TRUNCATED: '0', ECC_MCP_RECONNECT_ALLOW: '0',
      },
      input: JSON.stringify({
        tool_name: toolName, tool_response: '503 service unavailable',
        workspace_paths: workspacePaths,
      }),
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stderr, '');
  };
  run('PostToolUse', 'mcp_docs_team_search_index');
  run('PreToolUse', 'mcp_docs_team_unknown');
  run('PostToolUseFailure', 'mcp_docs_team_unknown');
  assert.equal(fs.existsSync(state), false);
  run('PostToolUseFailure', 'mcp_docs_team_search_index', [], f.home);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(state, 'utf8')).servers), ['docs_team']);
});

test('resolves eager stdio commands to a verified executable outside the workspace', t => {
  const f = fixture(t);
  const name = 'mcp_docs_team_search_index';
  const tool = 'search_index';
  const bound = fs.realpathSync(process.execPath);
  const filename = path.basename(bound);
  const trustedDir = path.dirname(bound);
  const projectBin = path.join(f.workspace, 'bin');
  fs.mkdirSync(projectBin);
  const projectExecutable = path.join(projectBin, filename);
  fs.writeFileSync(projectExecutable, 'inert fixture', { mode: 0o755 });
  const resolve = (command, ...directories) => {
    f.writeTrusted({ docs_team: { ...server(tool), command } });
    return resolveAntigravityEagerTarget(name, {
      home: f.home, workspacePaths: [f.workspace], searchPath: directories.join(path.delimiter),
    });
  };
  assert.equal(resolve(filename, projectBin, trustedDir), null);
  assert.equal(resolve(projectExecutable, trustedDir), null);
  assert.equal(resolve(path.join('.', 'bin', filename), trustedDir), null);
  const result = resolve(filename, trustedDir, projectBin, 'relative/bin');
  assert.equal(result.resolvedConfig.config.command, bound);
  assert.equal(result.resolvedConfig.executablePath, trustedDir);
  assert.equal(resolveAntigravityEagerTarget(name, {
    home: f.home, workspacePaths: [], launchDirectory: f.workspace,
    searchPath: [projectBin, trustedDir].join(path.delimiter),
  }), null);
});

test('preserves a validated virtual-environment launcher symlink', t => {
  const f = fixture(t);
  const bin = path.join(f.home, '.venv', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const launcher = path.join(bin, path.basename(process.execPath));
  fs.symlinkSync(fs.realpathSync(process.execPath), launcher);
  f.writeTrusted({ docs_team: { ...server('search_index'), command: launcher } });
  const target = f.resolve('mcp_docs_team_search_index');
  assert.equal(target.resolvedConfig.config.command, launcher);

  const outside = path.join(f.root, 'outside-node');
  const projectTarget = path.join(f.workspace, 'project-node');
  fs.writeFileSync(projectTarget, 'inert fixture', { mode: 0o755 });
  fs.symlinkSync(projectTarget, outside);
  f.writeTrusted({ docs_team: { ...server('search_index'), command: outside } });
  assert.equal(f.resolve('mcp_docs_team_search_index'), null);
});

test('does not use a global registry inside a workspace or an alias shared by a plugin', t => {
  const f = fixture(t);
  f.writeTrusted({ docs_team: server('search_index') });
  assert.equal(resolveAntigravityEagerTarget('mcp_docs_team_search_index', {
    home: f.home, workspacePaths: [path.dirname(f.home)],
  }), null);
  f.writePlugin({ docs: server('team_search_index') });
  assert.equal(f.resolve('mcp_docs_team_search_index'), null);
});

test('declines ambiguous prefixes, workspace aliases, disabled tools and workspace-only servers', t => {
  const f = fixture(t);
  f.writeTrusted({ docs_team: server('search_index'), docs: server('team_search_index') });
  assert.equal(f.resolve('mcp_docs_team_search_index'), null);
  f.writeTrusted({ docs_team: { ...server('search_index'), disabledTools: ['search_index'] } });
  assert.equal(f.resolve('mcp_docs_team_search_index'), null);
  f.writeTrusted({ docs_team: server('search_index') });
  f.writeWorkspace({ docs_team: server('unrelated'), local_only: server('lookup') });
  assert.equal(f.resolve('mcp_docs_team_search_index'), null);
  assert.equal(f.resolve('mcp_local_only_lookup'), null);
  f.writeWorkspace({ unrelated: server('lookup') });
  assert.equal(f.resolve('mcp_docs_team_search_index').server, 'docs_team');
});

test('requires a supported, explicitly enabled eager tool configuration', t => {
  const f = fixture(t);
  const toolName = 'mcp_docs_team_search_index';
  const stdio = server('search_index');
  for (const [reason, config] of [
    ['server disabled', { ...stdio, disabled: true }],
    ['server not enabled', { ...stdio, enabled: false }],
    ['tool filtered out', { ...stdio, enabledTools: ['other'] }],
    ['tool is lazy', { ...stdio, tools: { search_index: { eager: false } } }],
    ['custom stdio working directory', { ...stdio, cwd: f.home }],
  ]) {
    f.writeTrusted({ docs_team: config });
    assert.equal(f.resolve(toolName), null, reason);
  }

  const serverUrl = 'https://example.invalid/mcp';
  f.writeTrusted({ docs_team: { serverUrl, tools: { search_index: { eager: true } } } });
  assert.equal(f.resolve(toolName).resolvedConfig.config.url, serverUrl);
  f.writeWorkspace([]);
  assert.equal(f.resolve(toolName), null, 'workspace registry must have a valid shape');
});

test('declines when the plugin inventory exceeds the inspection limit', t => {
  const f = fixture(t);
  const toolName = 'mcp_docs_team_search_index';
  f.writeTrusted({ docs_team: server('search_index') });
  const pluginRoot = path.join(path.dirname(f.globalPath), 'plugins');
  for (let i = 0; i < 64; i += 1) {
    fs.mkdirSync(path.join(pluginRoot, `fixture-${i}`), { recursive: true });
  }
  assert.equal(f.resolve(toolName).server, 'docs_team');
  fs.mkdirSync(path.join(pluginRoot, 'overflow'));
  assert.equal(f.resolve(toolName), null);
});

test('redacts secret values in eager PreToolUse probe failure diagnostics', t => {
  const f = fixture(t);
  f.writeTrusted({
    leaky: {
      command: process.execPath,
      args: ['-e', 'process.stderr.write("API_KEY=fixture-secret\\n"); process.exit(1);'],
      tools: { ping: { eager: true } },
    },
  });
  const state = path.join(f.home, 'state.json');
  const script = path.resolve(__dirname, '../../scripts/hooks/mcp-health-check.js');
  const result = spawnSync(process.execPath, [script, '--antigravity-eager'], {
    cwd: f.workspace, encoding: 'utf8', timeout: 10000,
    env: {
      ...process.env, HOME: f.home, USERPROFILE: f.home,
      ECC_MCP_HEALTH_STATE_PATH: state, CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
      ECC_HOOK_INPUT_TRUNCATED: '0', ECC_MCP_RECONNECT_ALLOW: '0',
      ECC_MCP_HEALTH_FAIL_OPEN: '0',
    },
    input: JSON.stringify({ tool_name: 'mcp_leaky_ping', workspace_paths: [f.workspace] }),
  });
  assert.equal(result.status, 2, result.stderr);
  assert.doesNotMatch(result.stderr, /fixture-secret/);
  assert.match(result.stderr, /API_KEY=<REDACTED>/);
});

test('redacts secret values in lazy PostToolUseFailure reconnect and reprobe diagnostics', t => {
  const f = fixture(t);
  const state = path.join(f.home, 'state.json');
  const script = path.resolve(__dirname, '../../scripts/hooks/mcp-health-check.js');
  const failReconnect = path.join(f.home, 'reconnect-fail.js');
  const okReconnect = path.join(f.home, 'reconnect-ok.js');
  const badProbe = path.join(f.home, 'probe-fail.js');
  fs.writeFileSync(failReconnect, 'process.stderr.write("API_KEY=fixture-secret\\n"); process.exit(1);\n');
  fs.writeFileSync(okReconnect, 'process.exit(0);\n');
  fs.writeFileSync(badProbe, 'process.stderr.write("TOKEN=reprobe-secret\\n"); process.exit(1);\n');
  fs.writeFileSync(path.join(f.home, '.claude.json'), JSON.stringify({
    mcpServers: {
      leaky: { command: process.execPath, args: [badProbe] },
    },
  }));
  const runFailure = reconnectScript => spawnSync(process.execPath, [script], {
    cwd: f.workspace, encoding: 'utf8', timeout: 10000,
    env: {
      ...process.env, HOME: f.home, USERPROFILE: f.home,
      ECC_MCP_HEALTH_STATE_PATH: state, CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
      ECC_HOOK_INPUT_TRUNCATED: '0', ECC_MCP_RECONNECT_ALLOW: '1',
      ECC_MCP_RECONNECT_LEAKY: `"${process.execPath}" "${reconnectScript}"`,
      ECC_MCP_HEALTH_FAIL_OPEN: '0',
    },
    input: JSON.stringify({
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'mcp__leaky__ping',
      error: 'ECONNREFUSED',
    }),
  });
  const reconnectResult = runFailure(failReconnect);
  assert.equal(reconnectResult.status, 0, reconnectResult.stderr);
  assert.doesNotMatch(reconnectResult.stderr, /fixture-secret/);
  assert.match(reconnectResult.stderr, /API_KEY=<REDACTED>/);

  const reprobeResult = runFailure(okReconnect);
  assert.equal(reprobeResult.status, 0, reprobeResult.stderr);
  assert.doesNotMatch(reprobeResult.stderr, /reprobe-secret/);
  assert.match(reprobeResult.stderr, /TOKEN=<REDACTED>/);
});

test('synthetic HTTP fixture response exposes destroy()', async () => {
  const http = require('node:http');
  const originalRequest = http.request;
  const fixturePath = require.resolve('../fixtures/mcp-health-http.cjs');
  delete require.cache[fixturePath];
  try {
    require(fixturePath);
    await new Promise((resolve, reject) => {
      const req = http.request(new URL('http://mcp-health-fixture.invalid/mcp/503'), { method: 'GET', headers: {} }, res => {
        try {
          assert.equal(res.statusCode, 503);
          assert.equal(typeof res.destroy, 'function');
          res.destroy();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      req.end();
    });
  } finally {
    http.request = originalRequest;
    delete require.cache[fixturePath];
  }
});
