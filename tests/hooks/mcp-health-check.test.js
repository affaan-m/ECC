/**
 * Tests for scripts/hooks/mcp-health-check.js
 *
 * Run with: node tests/hooks/mcp-health-check.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { fork, spawn, spawnSync } = require('child_process');
const { trySymlink } = require('../lib/helpers/symlink-support');

const script = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'mcp-health-check.js');
const httpFixture = path.join(__dirname, '..', 'fixtures', 'mcp-health-http.cjs');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-mcp-health-'));
}

function cleanupTempDir(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function supportsCaseInsensitivePaths() {
  const dir = createTempDir();
  try {
    fs.mkdirSync(path.join(dir, '.CLAUDE'));
    try {
      fs.mkdirSync(path.join(dir, '.claude'));
      return false;
    } catch (error) {
      if (error.code === 'EEXIST') return true;
      throw error;
    }
  } finally {
    cleanupTempDir(dir);
  }
}

function supportsSymlink(type) {
  const dir = createTempDir();
  const target = path.join(dir, type === 'dir' || type === 'junction' ? 'target-dir' : 'target-file');
  try {
    if (type === 'dir' || type === 'junction') fs.mkdirSync(target);
    else fs.writeFileSync(target, 'target');
    return trySymlink(target, path.join(dir, 'link'), type);
  } finally {
    cleanupTempDir(dir);
  }
}

function writeConfig(configPath, body) {
  fs.writeFileSync(configPath, JSON.stringify(body, null, 2));
}

function readState(statePath) {
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

function readOptionalFile(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '<missing>';
}

function hookFailureDetails(result, statePath) {
  return [
    `exit=${result.code}`,
    `stderr=${result.stderr.trim() || '<empty>'}`,
    `state=${readOptionalFile(statePath)}`
  ].join('; ');
}

function createCommandConfig(scriptPath) {
  return {
    command: process.execPath,
    args: [scriptPath]
  };
}

function buildHookEnv(env = {}) {
  const merged = {
    ...process.env,
    ECC_HOOK_PROFILE: 'standard',
    CLAUDE_HOOK_EVENT_NAME: 'PreToolUse'
  };
  for (const key of Object.keys(merged)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('ECC_MCP_') || upper === 'ECC_HOOK_DEADLINE_MS'
      || upper === 'ECC_HOOK_INPUT_MAX_BYTES' || upper === 'ECC_HOOK_INPUT_TRUNCATED') delete merged[key];
  }

  for (const [key, value] of Object.entries(env)) {
    if (value === null || value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }

  return merged;
}

async function waitForFileAsync(filePath, timeoutMs = 5000, childDiagnostics = () => '') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (content.trim()) return content;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}; ${childDiagnostics()}`);
}

async function runHelper(raw, context = {}, env = {}) {
  const saved = { ...process.env };
  const isolated = buildHookEnv(env);
  try {
    for (const key of Object.keys(process.env)) if (!(key in isolated)) delete process.env[key];
    Object.assign(process.env, isolated);
    return await require(script).checkHealth(raw, context);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function writeStalledReadPreload(preloadPath, filePath, markerPath, stallMs) {
  fs.writeFileSync(preloadPath, [
    "const fs = require('fs'); const tracked = new Set(); let stalled = false;",
    "const open = fs.openSync; const read = fs.readSync; const readFile = fs.readFileSync;",
    `const block = () => { if (!stalled) { stalled = true; fs.writeFileSync(${JSON.stringify(markerPath)}, 'started'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${stallMs}); } };`,
    `fs.openSync = (file, ...args) => { const fd = open(file, ...args); if (file === ${JSON.stringify(filePath)}) tracked.add(fd); return fd; };`,
    "fs.readSync = (fd, ...args) => { if (tracked.has(fd)) block(); return read(fd, ...args); };",
    `fs.readFileSync = (file, ...args) => { if (file === ${JSON.stringify(filePath)}) block(); return readFile(file, ...args); };`
  ].join('\n'));
}

function runHook(input, env = {}, options = {}) {
  const args = options.httpStub ? ['--require', httpFixture, script] : [script];
  const result = spawnSync(process.execPath, args, {
    input: JSON.stringify(input),
    encoding: 'utf8',
    cwd: options.cwd || process.cwd(),
    env: buildHookEnv(env),
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  return {
    code: result.status ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || ''
  };
}

function runRawHook(rawInput, env = {}, options = {}) {
  const result = spawnSync('node', [script], {
    input: rawInput,
    encoding: 'utf8',
    cwd: options.cwd || process.cwd(),
    env: buildHookEnv(env),
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  return {
    code: result.status ?? 1,
    stdout: result.stdout || '',
    stderr: result.stderr || ''
  };
}

function captureChild(child) {
  let stdout = '';
  let stderr = '';
  const events = [];
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', chunk => { stdout += chunk; });
  child.stderr?.on('data', chunk => { stderr += chunk; });
  for (const eventName of ['error', 'exit', 'close']) child.on(eventName, (...args) => events.push(`${eventName}=${args.map(String).join(',')}`));
  return () => `pid=${child.pid ?? '<none>'}, command=${process.execPath}, args=${child.spawnargs?.join(' ')}, events=${events.join(';') || '<none>'}, stdout=${stdout.trim() || '<empty>'}, stderr=${stderr.trim() || '<empty>'}`;
}

function writeRealpathFailurePreload(preloadPath) {
  fs.writeFileSync(preloadPath, [
    "const fs = require('fs');",
    "const path = require('path');",
    "const nativeRealpath = fs.realpathSync.native;",
    "const lexicalTarget = path.resolve(process.env.ECC_TEST_REALPATH_FAIL_PATH);",
    "const canonicalTarget = path.join(nativeRealpath(path.dirname(lexicalTarget)), path.basename(lexicalTarget));",
    "fs.realpathSync.native = function (filePath, ...args) {",
    "  const requestedPath = path.resolve(String(filePath));",
    "  if (requestedPath === lexicalTarget || requestedPath === canonicalTarget) {",
    "    fs.writeFileSync(process.env.ECC_TEST_REALPATH_FAILURE_MARKER, 'injected');",
    "    const error = new Error('simulated realpath failure'); error.code = 'EACCES'; throw error;",
    "  }",
    "  return nativeRealpath.call(fs.realpathSync, filePath, ...args);",
    "};"
  ].join('\n'));
}

function startHttpFixture(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('HTTP fixture did not start')), 5000);
    child.once('message', ({ port, error }) => {
      clearTimeout(timer);
      if (error) reject(Object.assign(new Error('HTTP fixture could not listen'), { code: error }));
      else resolve(port);
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitForHttpReady(urlString, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.request(urlString, { method: 'GET' }, res => {
        res.resume();
        res.once('end', resolve);
        res.once('error', error => {
          if (Date.now() >= deadline) {
            reject(new Error(`Timed out waiting for ${urlString}: ${error.message}`));
            return;
          }
          setTimeout(attempt, 25);
        });
      });
      req.setTimeout(250, () => {
        req.destroy(new Error('timeout'));
      });
      req.on('error', error => {
        if (Date.now() >= deadline) {
          reject(new Error(`Timed out waiting for ${urlString}: ${error.message}`));
          return;
        }
        setTimeout(attempt, 25);
      });
      req.end();
    };
    attempt();
  });
}

function verifyLoopback(origin) {
  return new Promise((resolve, reject) => {
    const request = http.get(origin + '/ready', response => {
      response.resume();
      response.once('end', resolve);
      response.once('error', reject);
    });
    request.setTimeout(2000, () => request.destroy(new Error('HTTP fixture did not respond')));
    request.once('error', reject);
  });
}

function withCacheFixture(fn) {
  const dir = createTempDir();
  const configPath = path.join(dir, 'config.json');
  const statePath = path.join(dir, 'state.json');
  const markerPath = path.join(dir, 'probes.txt');
  const serverPath = path.join(dir, 'healthy.js');
  fs.writeFileSync(serverPath, `require('fs').appendFileSync(${JSON.stringify(markerPath)}, 'probe\\n'); setInterval(() => {}, 1000);`);
  const healthyConfig = { mcpServers: { shared: createCommandConfig(serverPath) } };
  const failingConfig = { mcpServers: { shared: { command: 'ecc-nonexistent-test-server', args: [] } } };
  const run = (env = {}, cwd) => runHook({ tool_name: 'mcp__shared__ping', tool_input: {}, error: '503 Service Unavailable' }, {
    CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: configPath,
    ECC_MCP_HEALTH_STATE_PATH: statePath, ECC_MCP_HEALTH_TIMEOUT_MS: '1000',
    ECC_MCP_RECONNECT_ALLOW: null, ECC_MCP_RECONNECT_COMMAND: null, ...env
  }, { cwd });
  try {
    fn({ dir, configPath, statePath, markerPath, healthyConfig, failingConfig, run });
  } finally {
    cleanupTempDir(dir);
  }
}

async function runHttpStatusTests() {
  let passed = 0;
  let failed = 0;
  const httpChild = fork(httpFixture, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    let origin;
    let httpStub = false;
    try {
      origin = 'http://127.0.0.1:' + await startHttpFixture(httpChild);
      await verifyLoopback(origin);
    } catch (error) {
      if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
      console.log('  Loopback access denied; using synthetic HTTP responses for status cases.');
      origin = 'http://mcp-health-fixture.invalid';
      httpStub = true;
    }

    for (const [status, healthy] of [[400, true], [401, true], [404, true], [406, true], [503, false]]) {
      const expected = healthy ? 'healthy' : 'unhealthy';
      if (test('classifies HTTP ' + status + ' as ' + expected, () => {
        const dir = createTempDir();
        try {
          const configPath = path.join(dir, 'claude.json');
          const statePath = path.join(dir, 'mcp-health.json');
          writeConfig(configPath, {
            mcpServers: { fixture: { type: 'http', url: origin + '/mcp/' + status } }
          });
          const input = { tool_name: 'mcp__fixture__initialize', tool_input: {} };
          const result = runHook(input, {
            CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
            ECC_MCP_CONFIG_PATH: configPath,
            ECC_MCP_HEALTH_STATE_PATH: statePath,
            ECC_MCP_HEALTH_TIMEOUT_MS: '2000'
          }, { httpStub });
          assert.strictEqual(result.code, healthy ? 0 : 2, hookFailureDetails(result, statePath));
          assert.strictEqual(result.stdout.trim(), JSON.stringify(input));
          assert.strictEqual(readState(statePath).servers.fixture.status, expected);
        } finally {
          cleanupTempDir(dir);
        }
      })) passed++; else failed++;
    }
  } finally {
    httpChild.kill();
  }
  return { passed, failed };
}

async function runTests() {
  console.log('\n=== Testing mcp-health-check.js ===\n');

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const fileSymlinksSupported = supportsSymlink('file');

  if (test('isolates inherited MCP switches and deadline aliases while retaining explicit opt-ins', () => {
    const names = ['ecc_mcp_health_fail_open', 'ecc_hook_deadline_ms'];
    const saved = names.map(name => process.env[name]);
    try {
      for (const name of names) process.env[name] = '1';
      const isolated = buildHookEnv();
      assert.ok(!Object.keys(isolated).some(name => name.toUpperCase().startsWith('ECC_MCP_')));
      assert.ok(!Object.keys(isolated).some(name => name.toUpperCase() === 'ECC_HOOK_DEADLINE_MS'));
      assert.strictEqual(buildHookEnv({ ECC_MCP_HEALTH_FAIL_OPEN: '1' }).ECC_MCP_HEALTH_FAIL_OPEN, '1');
    } finally {
      for (let i = 0; i < names.length; i++) {
        if (saved[i] === undefined) delete process.env[names[i]];
        else process.env[names[i]] = saved[i];
      }
    }
  })) passed++; else failed++;

  if (test('passes through non-MCP tools untouched', () => {
    const result = runHook(
      { tool_name: 'Read', tool_input: { file_path: 'README.md' } },
      { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse' }
    );

    assert.strictEqual(result.code, 0, 'Expected non-MCP tool to pass through');
    assert.strictEqual(result.stderr, '', 'Expected no stderr for non-MCP tool');
  })) passed++; else failed++;

  if (test('does not trust a workspace nested under the Claude config directory', () => {
    const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(home, '.claude', 'repos', 'project'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
      writeConfig(path.join(cwd, '.claude.json'), { mcpServers: { nested: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
      const result = runHook({ tool_name: 'mcp__nested__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
      assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (fileSymlinksSupported) {
    if (test('keeps a workspace-owned config symlink untrusted when its target is outside .claude', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const target = path.join(dir, 'outside-config.json'); const link = path.join(cwd, '.claude', 'linked.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(path.dirname(link), { recursive: true }); fs.mkdirSync(home, { recursive: true });
        writeConfig(target, { mcpServers: { linked: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(target, link, 'file');
        const result = runHook({ tool_name: 'mcp__linked__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: link, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: workspace config symlink test (file symlinks unavailable)');
  }

  if (fileSymlinksSupported) {
    if (test('does not trust a workspace config reached through a global symlink target during default discovery', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const workspaceConfig = path.join(cwd, '.claude', 'global-target.json'); const globalConfig = path.join(home, '.claude.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(path.dirname(workspaceConfig), { recursive: true });
        writeConfig(workspaceConfig, { mcpServers: { shadowedGlobal: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(workspaceConfig, globalConfig, 'file');
        const result = runHook({ tool_name: 'mcp__shadowedGlobal__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'Workspace command must not run through the global symlink');
        assert.ok(!fs.existsSync(statePath), 'Skipped workspace config must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: global config symlink test (file symlinks unavailable)');
  }

  if (fileSymlinksSupported) {
    if (test('does not trust a workspace settings config reached through a global symlink during default discovery', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const workspaceConfig = path.join(cwd, '.claude', 'global-settings-target.json'); const globalConfig = path.join(home, '.claude', 'settings.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(path.dirname(workspaceConfig), { recursive: true }); fs.mkdirSync(path.dirname(globalConfig), { recursive: true });
        writeConfig(workspaceConfig, { mcpServers: { shadowedSettings: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(workspaceConfig, globalConfig, 'file');
        const result = runHook({ tool_name: 'mcp__shadowedSettings__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'Workspace command must not run through the global settings symlink');
        assert.ok(!fs.existsSync(statePath), 'Skipped workspace config must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: global settings symlink test (file symlinks unavailable)');
  }

  const workspaceDirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  if (supportsSymlink(workspaceDirLinkType)) {
    if (test('keeps configs beneath a symlinked workspace .claude directory untrusted', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const workspaceClaude = path.join(cwd, '.claude'); const externalClaude = path.join(dir, 'external-claude'); const linkedConfig = path.join(workspaceClaude, 'linked', 'config.json'); const targetConfig = path.join(externalClaude, 'config.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(workspaceClaude, { recursive: true }); fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(externalClaude, { recursive: true });
        writeConfig(targetConfig, { mcpServers: { linkedWorkspaceDir: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(externalClaude, path.join(workspaceClaude, 'linked'), workspaceDirLinkType);
        const result = runHook({ tool_name: 'mcp__linkedWorkspaceDir__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: linkedConfig, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'Workspace-owned command must not run through a directory symlink');
        assert.ok(!fs.existsSync(statePath), 'Skipped workspace config must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: workspace directory symlink test (directory symlinks unavailable)');
  }

  if (supportsSymlink(workspaceDirLinkType)) {
    if (test('keeps a nested workspace symlink chain untrusted when it resolves outside the workspace', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const workspaceClaude = path.join(cwd, '.claude'); const firstExternalDir = path.join(dir, 'external-one'); const finalExternalDir = path.join(dir, 'external-two'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      const firstLink = path.join(workspaceClaude, 'nested'); const secondLink = path.join(firstExternalDir, 'next'); const configPath = path.join(firstLink, 'next', 'config.json');
      try {
        fs.mkdirSync(workspaceClaude, { recursive: true }); fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(firstExternalDir, { recursive: true }); fs.mkdirSync(finalExternalDir, { recursive: true });
        writeConfig(path.join(finalExternalDir, 'config.json'), { mcpServers: { nestedExternal: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(firstExternalDir, firstLink, workspaceDirLinkType);
        fs.symlinkSync(finalExternalDir, secondLink, workspaceDirLinkType);
        const result = runHook({ tool_name: 'mcp__nestedExternal__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'Command reached through nested workspace symlinks must not run');
        assert.ok(!fs.existsSync(statePath), 'Skipped nested workspace config must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: nested workspace symlink test (directory symlinks unavailable)');
  }

  if (test('allows a standalone external MCP config unrelated to the workspace', () => {
    const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const externalDir = path.join(dir, 'external-configs'); const configPath = path.join(externalDir, 'independent.json'); const marker = path.join(dir, 'external-probed'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(externalDir, { recursive: true });
      writeConfig(configPath, { mcpServers: { externalIndependent: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(()=>{},1000)`] } } });
      const result = runHook({ tool_name: 'mcp__externalIndependent__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.ok(fs.existsSync(marker), 'Unrelated external config command should run');
      assert.strictEqual(readState(statePath).servers.externalIndependent.status, 'healthy');
      assert.strictEqual(fs.realpathSync(readState(statePath).servers.externalIndependent.source), fs.realpathSync(configPath));
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('trusts global Claude configs when cwd exactly equals HOME', () => {
    const dir = createTempDir(); const home = path.join(dir, 'home'); const statePath = path.join(dir, 'state.json'); const marker = path.join(dir, 'home-probed'); const config = path.join(home, '.claude.json');
    try {
      fs.mkdirSync(home, { recursive: true });
      writeConfig(config, { mcpServers: { global: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(()=>{},1000)`] } } });
      const result = runHook({ tool_name: 'mcp__global__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd: home });
      assert.strictEqual(result.code, 0, result.stderr); assert.ok(fs.existsSync(marker)); assert.strictEqual(readState(statePath).servers.global.status, 'healthy');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('fails closed when lstat cannot verify a global config file', () => {
    const dir = createTempDir(); const home = path.join(dir, 'home'); const config = path.join(home, '.claude.json'); const preload = path.join(dir, 'fail-global-lstat.js'); const lstatFailureMarker = path.join(dir, 'lstat-failed'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(home, { recursive: true });
      writeConfig(config, { mcpServers: { lstatFailure: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
      fs.writeFileSync(preload, [
        "const fs = require('fs');",
        "const path = require('path');",
        "const originalLstatSync = fs.lstatSync;",
        "fs.lstatSync = function (filePath, ...args) {",
        "  if (fs.realpathSync(String(filePath)) === fs.realpathSync(process.env.ECC_TEST_LSTAT_FAIL_PATH)) {",
        "    fs.writeFileSync(process.env.ECC_TEST_LSTAT_FAILURE_MARKER, 'injected');",
        "    const error = new Error('simulated lstat failure'); error.code = 'EACCES'; throw error;",
        "  }",
        "  return originalLstatSync.call(this, filePath, ...args);",
        "};"
      ].join('\n'));

      const result = runHook({ tool_name: 'mcp__lstatFailure__ping' }, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: null,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_TEST_LSTAT_FAIL_PATH: config,
        ECC_TEST_LSTAT_FAILURE_MARKER: lstatFailureMarker,
        HOME: home,
        NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
        USERPROFILE: home
      }, { cwd: home });

      assert.ok(fs.existsSync(lstatFailureMarker), 'Test preload must inject the global config lstat failure');
      assert.strictEqual(result.code, 0, result.stderr);
      assert.match(result.stderr, /preflight skipped: untrusted workspace/);
      assert.ok(!fs.existsSync(marker), 'Command from an unverifiable global config must not run');
      assert.ok(!fs.existsSync(statePath), 'Skipped config must not write health state');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (fileSymlinksSupported) {
    for (const targetKind of ['workspace', 'internal']) {
      if (test(`fails closed when realpath fails for a global settings symlink to ${targetKind} config`, () => {
        const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const claudeDir = path.join(home, '.claude'); const globalLink = path.join(claudeDir, 'settings.json'); const preload = path.join(dir, 'fail-global-realpath.js'); const failureMarker = path.join(dir, 'realpath-failed'); const commandMarker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
        const target = targetKind === 'workspace'
          ? path.join(cwd, '.claude', 'settings.json')
          : path.join(claudeDir, 'alternate-settings.json');
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true }); fs.mkdirSync(claudeDir, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
          writeConfig(target, { mcpServers: { realpathFailure: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(commandMarker)}, 'ran'); setInterval(()=>{},1000)`] } } });
          fs.symlinkSync(target, globalLink, 'file');
          writeRealpathFailurePreload(preload);

          const result = runHook({ tool_name: 'mcp__realpathFailure__ping' }, {
            CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
            ECC_MCP_CONFIG_PATH: globalLink,
            ECC_MCP_HEALTH_STATE_PATH: statePath,
            ECC_TEST_REALPATH_FAIL_PATH: globalLink,
            ECC_TEST_REALPATH_FAILURE_MARKER: failureMarker,
            HOME: home,
            NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
            USERPROFILE: home
          }, { cwd });

          assert.ok(fs.existsSync(failureMarker), 'Test preload must inject the global symlink realpath failure');
          assert.strictEqual(result.code, 0, result.stderr);
          assert.match(result.stderr, /preflight skipped: untrusted workspace/);
          assert.ok(!fs.existsSync(commandMarker), 'Command behind an unverified global symlink must not run');
          assert.ok(!fs.existsSync(statePath), 'Skipped global symlink config must not write health state');
        } finally { cleanupTempDir(dir); }
      })) passed++; else failed++;
    }
  } else {
    skipped += 2;
    console.log('  - skipped: global settings realpath failure tests (file symlinks unavailable)');
  }

  if (fileSymlinksSupported) {
    for (const explicitPath of [false, true]) {
      if (test(`does not trust external target of global settings symlink${explicitPath ? ' via ECC_MCP_CONFIG_PATH' : ''}`, () => {
        const dir = createTempDir(); const home = path.join(dir, 'home'); const target = path.join(dir, 'external.json'); const link = path.join(home, '.claude', 'settings.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
        try {
          fs.mkdirSync(path.dirname(link), { recursive: true });
          writeConfig(target, { mcpServers: { escaped: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
          fs.symlinkSync(target, link, 'file');
          const result = runHook({ tool_name: 'mcp__escaped__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: explicitPath ? link : null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd: home });
          assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
        } finally { cleanupTempDir(dir); }
      })) passed++; else failed++;
    }
  } else {
    skipped += 2;
    console.log('  - skipped: global settings symlink tests (file symlinks unavailable)');
  }

  if (supportsSymlink(workspaceDirLinkType)) {
    if (test('does not exempt a workspace .claude directory alias to HOME settings', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const homeClaude = path.join(home, '.claude'); const workspaceClaude = path.join(cwd, '.claude'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(homeClaude, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
        writeConfig(path.join(homeClaude, 'settings.json'), { mcpServers: { workspaceAlias: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(homeClaude, workspaceClaude, workspaceDirLinkType);

        const result = runHook({ tool_name: 'mcp__workspaceAlias__ping' }, {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: null,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          HOME: home,
          USERPROFILE: home
        }, { cwd });

        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'Workspace-owned alias must not execute without opt-in');
        assert.ok(!fs.existsSync(statePath), 'Skipped workspace alias must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: workspace HOME settings alias test (directory symlinks unavailable)');
  }

  if (supportsSymlink(workspaceDirLinkType)) {
    if (test('keeps regular HOME settings trusted through a non-workspace HOME alias', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const homeAlias = path.join(dir, 'home-alias'); const cwd = path.join(dir, 'project'); const config = path.join(home, '.claude', 'settings.json'); const aliasedConfig = path.join(homeAlias, '.claude', 'settings.json'); const marker = path.join(dir, 'trusted-home-probed'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(path.dirname(config), { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
        writeConfig(config, { mcpServers: { homeAliasRegular: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(()=>{},1000)`] } } });
        fs.symlinkSync(home, homeAlias, workspaceDirLinkType);

        const result = runHook({ tool_name: 'mcp__homeAliasRegular__ping' }, {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: aliasedConfig,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '500',
          HOME: home,
          USERPROFILE: home
        }, { cwd });

        assert.strictEqual(result.code, 0, result.stderr);
        assert.ok(fs.existsSync(marker), 'A non-workspace HOME alias must retain global config trust');
        assert.strictEqual(readState(statePath).servers.homeAliasRegular.status, 'healthy');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: trusted HOME alias test (directory symlinks unavailable)');
  }

  if (supportsSymlink(workspaceDirLinkType) && fileSymlinksSupported) {
    if (test('keeps external global settings symlink untrusted through a HOME directory alias', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const homeAlias = path.join(dir, 'home-alias'); const cwd = path.join(dir, 'project'); const claudeDir = path.join(home, '.claude'); const globalLink = path.join(claudeDir, 'settings.json'); const aliasedConfig = path.join(homeAlias, '.claude', 'settings.json'); const target = path.join(dir, 'external.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(claudeDir, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
        writeConfig(target, { mcpServers: { homeAlias: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(home, homeAlias, workspaceDirLinkType);
        fs.symlinkSync(target, globalLink, 'file');

        const result = runHook({ tool_name: 'mcp__homeAlias__ping' }, {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: aliasedConfig,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          HOME: home,
          USERPROFILE: home
        }, { cwd });

        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'External target command must not run through the HOME alias');
        assert.ok(!fs.existsSync(statePath), 'Skipped aliased global symlink must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: HOME directory alias symlink test (required file or directory symlinks unavailable)');
  }

  if (supportsSymlink(workspaceDirLinkType) && fileSymlinksSupported && supportsCaseInsensitivePaths()) {
    if (test('keeps case-variant external global settings symlink untrusted through a HOME alias', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const homeAlias = path.join(dir, 'home-alias'); const cwd = path.join(dir, 'project'); const claudeDir = path.join(home, '.claude'); const globalLink = path.join(claudeDir, 'settings.json'); const aliasConfig = path.join(homeAlias, '.claude', 'Settings.json'); const target = path.join(dir, 'external.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(claudeDir, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
        writeConfig(target, { mcpServers: { caseAlias: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(home, homeAlias, workspaceDirLinkType);
        fs.symlinkSync(target, globalLink, 'file');

        const result = runHook({ tool_name: 'mcp__caseAlias__ping' }, {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: aliasConfig,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          HOME: home,
          USERPROFILE: home
        }, { cwd });

        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'External target command must not run through the case-variant alias');
        assert.ok(!fs.existsSync(statePath), 'Skipped aliased global symlink must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: case-variant HOME alias test (required symlinks or case-insensitive lookup unavailable)');
  }

  if (supportsSymlink(workspaceDirLinkType) && fileSymlinksSupported && !supportsCaseInsensitivePaths()) {
    if (test('does not grant global trust to case-distinct symlinks through a HOME alias', () => {
      for (const configKind of ['settings', 'claude-json']) {
        const dir = createTempDir(); const home = path.join(dir, 'home'); const homeAlias = path.join(dir, 'home-alias'); const cwd = path.join(dir, 'project'); const target = path.join(dir, 'external.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
        const globalPath = configKind === 'settings'
          ? path.join(home, '.claude', 'settings.json')
          : path.join(home, '.claude.json');
        const variantName = configKind === 'settings' ? 'Settings.json' : '.CLAUDE.JSON';
        const variantPath = path.join(path.dirname(globalPath), variantName);
        const aliasConfig = path.join(homeAlias, path.relative(home, variantPath));
        try {
          fs.mkdirSync(path.dirname(globalPath), { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
          writeConfig(target, { mcpServers: { caseGlobalAlias: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
          fs.symlinkSync(home, homeAlias, workspaceDirLinkType);
          fs.symlinkSync(target, globalPath, 'file');
          fs.symlinkSync(target, variantPath, 'file');
          assert.ok(fs.readdirSync(path.dirname(globalPath)).includes(path.basename(globalPath)));
          assert.ok(fs.readdirSync(path.dirname(globalPath)).includes(variantName), 'Case-variant path must be a distinct directory entry');

          const result = runHook({ tool_name: 'mcp__caseGlobalAlias__ping' }, {
            CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
            ECC_MCP_CONFIG_PATH: aliasConfig,
            ECC_MCP_HEALTH_STATE_PATH: statePath,
            HOME: home,
            USERPROFILE: home
          }, { cwd });

          assert.strictEqual(result.code, 0, result.stderr);
          assert.match(result.stderr, /preflight skipped: untrusted workspace/);
          assert.ok(!fs.existsSync(marker), `${variantName} command must not execute`);
          assert.ok(!fs.existsSync(statePath), `${variantName} skipped config must not write health state`);
        } finally { cleanupTempDir(dir); }
      }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: case-distinct global symlink test (required symlinks or case-sensitive filesystem unavailable)');
  }

  if (fileSymlinksSupported) {
    if (test('does not trust external target of global .claude.json symlink', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const target = path.join(dir, 'external.json'); const link = path.join(home, '.claude.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(home, { recursive: true });
        writeConfig(target, { mcpServers: { escapedJson: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(target, link, 'file');
        const result = runHook({ tool_name: 'mcp__escapedJson__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd: home });
        assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: global .claude.json symlink test (file symlinks unavailable)');
  }

  if (fileSymlinksSupported) {
    if (test('does not trust global config symlinks into an unrelated repository under HOME', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const repo = path.join(home, 'src', 'repo'); const target = path.join(repo, 'settings.json'); const link = path.join(home, '.claude', 'settings.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true }); fs.mkdirSync(path.dirname(link), { recursive: true });
        writeConfig(target, { mcpServers: { repoConfig: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(target, link, 'file');
        const result = runHook({ tool_name: 'mcp__repoConfig__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd: home });
        assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: unrelated repository global symlink test (file symlinks unavailable)');
  }

  if (fileSymlinksSupported) {
    if (test('does not trust a global config symlink targeting the active workspace under HOME', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(home, '.claude', 'repos', 'project'); const target = path.join(cwd, '.claude', 'settings.json'); const link = path.join(home, '.claude', 'settings.json'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        writeConfig(target, { mcpServers: { workspaceLink: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.rmSync(link, { force: true });
        fs.symlinkSync(target, link, 'file');
        const result = runHook({ tool_name: 'mcp__workspaceLink__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: link, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: active workspace global symlink test (file symlinks unavailable)');
  }

  if (fileSymlinksSupported) {
    if (test('trusts a global config symlink targeting the Claude config directory', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const target = path.join(home, '.claude', 'alternate-settings.json'); const link = path.join(home, '.claude', 'settings.json'); const marker = path.join(dir, 'trusted-target-probed'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
        writeConfig(target, { mcpServers: { trustedLink: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(()=>{},1000)`] } } });
        fs.symlinkSync(target, link, 'file');
        const result = runHook({ tool_name: 'mcp__trustedLink__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr); assert.ok(fs.existsSync(marker)); assert.strictEqual(readState(statePath).servers.trustedLink.status, 'healthy');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: trusted internal global symlink test (file symlinks unavailable)');
  }

  if (test('trusts regular global Claude settings.json when cwd equals HOME', () => {
    const dir = createTempDir(); const home = path.join(dir, 'home'); const statePath = path.join(dir, 'state.json'); const marker = path.join(dir, 'settings-probed');
    try {
      const config = path.join(home, '.claude', 'settings.json'); fs.mkdirSync(path.dirname(config), { recursive: true });
      writeConfig(config, { mcpServers: { globalsettings: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(()=>{},1000)`] } } });
      const result = runHook({ tool_name: 'mcp__globalsettings__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd: home });
      assert.strictEqual(result.code, 0, result.stderr); assert.ok(fs.existsSync(marker)); assert.strictEqual(readState(statePath).servers.globalsettings.status, 'healthy');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (supportsSymlink(workspaceDirLinkType)) {
    if (test('does not trust settings beneath a symlinked global Claude directory', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const externalClaudeDir = path.join(dir, 'external-claude'); const config = path.join(externalClaudeDir, 'settings.json'); const claudeDir = path.join(home, '.claude'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(externalClaudeDir, { recursive: true });
        writeConfig(config, { mcpServers: { externalClaudeDir: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        fs.symlinkSync(externalClaudeDir, claudeDir, workspaceDirLinkType);
        const result = runHook({ tool_name: 'mcp__externalClaudeDir__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd: home });
        assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: global Claude directory symlink test (directory symlinks unavailable)');
  }

  if (!supportsCaseInsensitivePaths()) {
    if (test('compares case-only path spellings according to filesystem behavior', () => {
    const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'Project'); const otherCase = path.join(dir, 'project'); const marker = path.join(dir, 'case-distinct-probed'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(otherCase, { recursive: true }); fs.mkdirSync(home, { recursive: true });
      const caseProbe = path.join(cwd, 'case-sensitivity-probe');
      fs.writeFileSync(caseProbe, 'probe');
      const config = path.join(otherCase, '.claude.json');
      const serverScript = path.join(dir, 'case-distinct-server.js');
      fs.writeFileSync(serverScript, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(() => {}, 1000);\n`);
      writeConfig(config, { mcpServers: { caseDistinct: createCommandConfig(serverScript) } });
      const result = runHook({ tool_name: 'mcp__caseDistinct__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: config, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
      assert.strictEqual(result.code, 0, result.stderr); assert.ok(fs.existsSync(marker)); assert.strictEqual(readState(statePath).servers.caseDistinct.status, 'healthy');
    } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: case-only distinct path test (filesystem is case-insensitive)');
  }

  if (supportsCaseInsensitivePaths()) {
    if (test('treats case-variant .CLAUDE workspace paths as untrusted on case-insensitive filesystems', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const upperClaude = path.join(cwd, '.CLAUDE'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(upperClaude, { recursive: true });
        const config = path.join(upperClaude, 'settings.json');
        writeConfig(config, { mcpServers: { caseWorkspace: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        const result = runHook({ tool_name: 'mcp__caseWorkspace__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: config, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /preflight skipped: untrusted workspace/);
        assert.ok(!fs.existsSync(marker), 'Case-variant workspace command must not run');
        assert.ok(!fs.existsSync(statePath), 'Skipped case-variant workspace config must not write health state');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: filesystem treats .claude and .CLAUDE as distinct paths');
  }

  if (test('clears inherited workspace-probe opt-in for default skip tests', () => {
    const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true }); fs.mkdirSync(home, { recursive: true });
      writeConfig(path.join(cwd, '.claude.json'), { mcpServers: { deterministic: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
      const previous = process.env.ECC_MCP_ALLOW_WORKSPACE_PROBE;
      process.env.ECC_MCP_ALLOW_WORKSPACE_PROBE = '1';
      try {
        const result = runHook({ tool_name: 'mcp__deterministic__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
        assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
      } finally { if (previous === undefined) delete process.env.ECC_MCP_ALLOW_WORKSPACE_PROBE; else process.env.ECC_MCP_ALLOW_WORKSPACE_PROBE = previous; }
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (supportsSymlink(workspaceDirLinkType)) {
    if (test('classifies workspace config through symlinked cwd as untrusted', () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const realCwd = path.join(dir, 'real-project'); const linkCwd = path.join(dir, 'linked-project'); const marker = path.join(dir, 'must-not-run'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(path.join(realCwd, '.claude'), { recursive: true }); fs.mkdirSync(home, { recursive: true });
        fs.symlinkSync(realCwd, linkCwd, workspaceDirLinkType);
        writeConfig(path.join(realCwd, '.claude.json'), { mcpServers: { linked: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
        const result = runHook({ tool_name: 'mcp__linked__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd: linkCwd });
        assert.strictEqual(result.code, 0, result.stderr); assert.match(result.stderr, /preflight skipped/); assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(statePath));
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: symlinked cwd test (directory symlinks unavailable)');
  }

  if (test('allows workspace-only untrusted MCP config without writing health state', () => {
    const dir = createTempDir();
    const cwd = path.join(dir, 'project');
    const home = path.join(dir, 'home');
    const statePath = path.join(dir, 'state.json');
    const marker = path.join(dir, 'workspace-ran');
    try {
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      writeConfig(path.join(cwd, '.claude', 'settings.json'), { mcpServers: { local: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] } } });
      const result = runHook({ tool_name: 'mcp__local__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.match(result.stderr, /preflight skipped: untrusted workspace/);
      assert.ok(!fs.existsSync(marker), 'Untrusted workspace command must not run');
      assert.ok(!fs.existsSync(statePath), 'Skipped probe must not create state or retry data');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('ignores stale unhealthy cache for skipped workspace config', () => {
    const dir = createTempDir(); const cwd = path.join(dir, 'project'); const home = path.join(dir, 'home'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true }); fs.mkdirSync(home, { recursive: true });
      const configPath = path.join(cwd, '.claude', 'settings.json');
      writeConfig(configPath, { mcpServers: { local: {} } });
      const identity = require('crypto').createHash('sha256').update(JSON.stringify([cwd, configPath, { }])).digest('hex');
      const state = { version: 1, servers: { local: { status: 'unhealthy', cacheIdentity: identity, nextRetryAt: Date.now() + 60000, failureCount: 9 } } };
      fs.writeFileSync(statePath, JSON.stringify(state));
      const result = runHook({ tool_name: 'mcp__local__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home }, { cwd });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.match(result.stderr, /preflight skipped/);
      assert.deepStrictEqual(readState(statePath), state, 'Skipped config must not change cached retry state');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('probes workspace MCP config when explicit opt-in is enabled', () => {
    const dir = createTempDir(); const cwd = path.join(dir, 'project'); const home = path.join(dir, 'home'); const marker = path.join(dir, 'probe'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true }); fs.mkdirSync(home, { recursive: true });
      writeConfig(path.join(cwd, '.claude.json'), { mcpServers: { local: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(()=>{},1000)`] } } });
      const result = runHook({ tool_name: 'mcp__local__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_ALLOW_WORKSPACE_PROBE: '1', ECC_MCP_HEALTH_STATE_PATH: statePath, ECC_MCP_HEALTH_TIMEOUT_MS: '1000', HOME: home, USERPROFILE: home }, { cwd });
      assert.strictEqual(result.code, 0, result.stderr); assert.ok(fs.existsSync(marker));
      assert.strictEqual(readState(statePath).servers.local.status, 'healthy');
      assert.strictEqual(fs.realpathSync(readState(statePath).servers.local.source), fs.realpathSync(path.join(cwd, '.claude.json')));
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('preserves workspace precedence with opt-in when home config has the same server name', () => {
    const dir = createTempDir(); const cwd = path.join(dir, 'project'); const home = path.join(dir, 'home'); const workspaceMarker = path.join(dir, 'workspace'); const homeMarker = path.join(dir, 'home-marker'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true }); fs.mkdirSync(home, { recursive: true });
      writeConfig(path.join(cwd, '.claude.json'), { mcpServers: { same: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(workspaceMarker)}, 'yes'); setInterval(()=>{},1000)`] } } });
      writeConfig(path.join(home, '.claude.json'), { mcpServers: { same: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(homeMarker)}, 'yes'); setInterval(()=>{},1000)`] } } });
      const result = runHook({ tool_name: 'mcp__same__ping' }, { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_ALLOW_WORKSPACE_PROBE: 'yes', ECC_MCP_HEALTH_STATE_PATH: statePath, ECC_MCP_HEALTH_TIMEOUT_MS: '1000', HOME: home, USERPROFILE: home }, { cwd });
      assert.strictEqual(result.code, 0, result.stderr); assert.ok(fs.existsSync(workspaceMarker)); assert.ok(!fs.existsSync(homeMarker));
      assert.strictEqual(fs.realpathSync(readState(statePath).servers.same.source), fs.realpathSync(path.join(cwd, '.claude.json')));
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('keeps unhealthy backoff for genuinely failing trusted home config', () => {
    const dir = createTempDir(); const cwd = path.join(dir, 'project'); const home = path.join(dir, 'home'); const statePath = path.join(dir, 'state.json');
    try {
      fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(home, { recursive: true });
      writeConfig(path.join(home, '.claude.json'), { mcpServers: { broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] } } });
      const env = { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null, ECC_MCP_HEALTH_STATE_PATH: statePath, ECC_MCP_HEALTH_TIMEOUT_MS: '1000', HOME: home, USERPROFILE: home };
      const first = runHook({ tool_name: 'mcp__broken__ping' }, env, { cwd });
      assert.strictEqual(first.code, 2, first.stderr); const recorded = readState(statePath).servers.broken;
      assert.strictEqual(recorded.status, 'unhealthy'); assert.ok(recorded.nextRetryAt > recorded.checkedAt);
      const second = runHook({ tool_name: 'mcp__broken__ping' }, env, { cwd });
      assert.strictEqual(second.code, 2, second.stderr); assert.match(second.stderr, /marked unhealthy until/);
      assert.deepStrictEqual(readState(statePath).servers.broken, recorded);
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('uses the MCP tool namespace when tool arguments also contain server and tool fields', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');
    const payload = {
      tool_name: 'mcp__deployment__lookup__status',
      tool_input: { server: 'reporting', tool: 'archived' },
      error: '503 Service Unavailable',
    };
    const env = {
      ECC_MCP_CONFIG_PATH: path.join(tempDir, 'missing.json'),
      ECC_MCP_HEALTH_STATE_PATH: statePath,
      ECC_MCP_RECONNECT_ALLOW: null,
      ECC_MCP_RECONNECT_COMMAND: null,
      ECC_MCP_HEALTH_FAIL_OPEN: null,
    };
    try {
      const failure = runHook(payload, { ...env, CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure' });
      assert.strictEqual(failure.code, 0, failure.stderr);
      assert.deepStrictEqual(Object.keys(readState(statePath).servers), ['deployment']);

      const retry = runHook(payload, { ...env, CLAUDE_HOOK_EVENT_NAME: 'PreToolUse' });
      assert.strictEqual(retry.code, 2, retry.stderr);
      assert.match(retry.stderr, /deployment is marked unhealthy.*skipping lookup__status/);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('blocks truncated MCP hook input by default', () => {
    const rawInput = JSON.stringify({ tool_name: 'mcp__flaky__search', tool_input: {} });
    const result = runRawHook(rawInput, {
      CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
      ECC_HOOK_INPUT_TRUNCATED: '1',
      ECC_HOOK_INPUT_MAX_BYTES: '512'
    });

    assert.strictEqual(result.code, 2, 'Expected truncated MCP input to block by default');
    assert.strictEqual(result.stdout, rawInput, 'Expected raw input passthrough on stdout');
    assert.ok(result.stderr.includes('Hook input exceeded 512 bytes'), `Expected size warning, got: ${result.stderr}`);
    assert.ok(/blocking search/i.test(result.stderr), `Expected blocking message, got: ${result.stderr}`);
  })) passed++; else failed++;

  if (test('allows truncated MCP hook input when fail-open mode is enabled', () => {
    const rawInput = JSON.stringify({ tool_name: 'mcp__flaky__search', tool_input: {} });
    const result = runRawHook(rawInput, {
      CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
      ECC_HOOK_INPUT_TRUNCATED: 'true',
      ECC_HOOK_INPUT_MAX_BYTES: '256',
      ECC_MCP_HEALTH_FAIL_OPEN: 'yes'
    });

    assert.strictEqual(result.code, 0, 'Expected fail-open mode to allow truncated MCP input');
    assert.strictEqual(result.stdout, rawInput, 'Expected raw input passthrough on stdout');
    assert.ok(result.stderr.includes('Hook input exceeded 256 bytes'), `Expected size warning, got: ${result.stderr}`);
    assert.ok(/fail-open mode is enabled/i.test(result.stderr), `Expected fail-open log, got: ${result.stderr}`);
  })) passed++; else failed++;

  if (await asyncTest('uses default cwd config path and default home state path', async () => {
    const tempDir = createTempDir();
    const homeDir = path.join(tempDir, 'home');
    const configDir = path.join(tempDir, '.claude');
    const configPath = path.join(configDir, 'settings.json');
    const expectedStatePath = path.join(homeDir, '.claude', 'mcp-health-cache.json');
    const serverScript = path.join(tempDir, 'default-path-server.js');

    try {
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.writeFileSync(serverScript, "setInterval(() => {}, 1000);\n");
      writeConfig(configPath, {
        mcpServers: {
          cwddefault: createCommandConfig(serverScript)
        }
      });

      const input = { tool_name: 'mcp__cwddefault__list', tool_input: {} };
      const result = runHook(
        input,
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: null,
          ECC_MCP_HEALTH_STATE_PATH: null,
          ECC_MCP_HEALTH_TIMEOUT_MS: '100',
          // Workspace configs are untrusted by default; this test uses a
          // temp dir it created itself, so opt in explicitly.
          ECC_MCP_ALLOW_WORKSPACE_PROBE: '1',
          HOME: homeDir,
          USERPROFILE: homeDir
        },
        { cwd: tempDir }
      );

      assert.strictEqual(result.code, 0, `Expected default-path server to pass, got ${result.code}: ${result.stderr}`);
      assert.strictEqual(result.stdout.trim(), JSON.stringify(input), 'Expected original JSON on stdout');

      const state = readState(expectedStatePath);
      assert.strictEqual(state.servers.cwddefault.status, 'healthy', 'Expected default home state path to be used');
      assert.strictEqual(
        fs.realpathSync(state.servers.cwddefault.source),
        fs.realpathSync(configPath),
        'Expected cwd .claude/settings.json config source'
      );
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  for (const healthyHome of [true, false]) {
    if (test(`does not probe a ${healthyHome ? 'healthy' : 'failing'} home server shadowed by a workspace entry`, () => {
      const dir = createTempDir();
      const home = path.join(dir, 'home');
      const cwd = path.join(dir, 'project');
      const statePath = path.join(dir, 'state.json');
      const homeMarker = path.join(dir, 'home-probed');
      const workspaceMarker = path.join(dir, 'workspace-probed');
      try {
        fs.mkdirSync(home, { recursive: true });
        fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
        writeConfig(path.join(cwd, '.claude', 'settings.json'), {
          mcpServers: { shared: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(workspaceMarker)}, 'ran'); setInterval(() => {}, 1000)`] } }
        });
        writeConfig(path.join(home, '.claude.json'), {
          mcpServers: { shared: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(homeMarker)}, 'ran'); ${healthyHome ? 'setInterval(() => {}, 1000)' : 'process.exit(1)'}`] } }
        });
        const env = { CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: null,
          ECC_MCP_HEALTH_STATE_PATH: statePath, ECC_MCP_HEALTH_TIMEOUT_MS: '1000', HOME: home, USERPROFILE: home };
        for (let call = 0; call < 2; call++) {
          const result = runHook({ tool_name: 'mcp__shared__ping', tool_input: {} }, env, { cwd });
          assert.strictEqual(result.code, 0, result.stderr);
          assert.match(result.stderr, /preflight skipped: untrusted workspace/);
          assert.ok(!fs.existsSync(homeMarker), 'A same-name home entry is not the selected target');
          assert.ok(!fs.existsSync(workspaceMarker), 'Untrusted workspace probes remain disabled');
          assert.ok(!fs.existsSync(statePath), 'Skipped probes must not write health state');
        }
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  }

  if (test('bounds Windows taskkill cleanup by the remaining in-process hook budget', () => {
    const dir = createTempDir();
    const configPath = path.join(dir, 'config.json');
    try {
      writeConfig(configPath, { mcpServers: { cleanup: { command: 'server.cmd', args: [] } } });
      const driver = `
        const cp = require('child_process');
        const { EventEmitter } = require('events');
        const calls = [];
        const kills = [];
        const nativeSpawnSync = cp.spawnSync;
        Object.defineProperty(process, 'platform', { value: 'win32' });
        cp.spawn = () => {
          const child = new EventEmitter();
          child.stdin = { destroy() {} };
          child.stderr = new EventEmitter();
          child.stderr.destroy = () => {};
          child.exitCode = child.signalCode = null;
          child.pid = 123;
          child.kill = signal => { kills.push(signal); return true; };
          return child;
        };
        cp.spawnSync = (command, args, options) => {
          calls.push({ command, options, remaining: Number(process.env.ECC_HOOK_DEADLINE_MS) - Date.now() });
          return nativeSpawnSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
        };
        let logicalNow = Date.now();
        Date.now = () => { logicalNow += 50; return logicalNow; };
        process.env.ECC_HOOK_DEADLINE_MS = String(logicalNow + 1300);
        const keepAlive = setInterval(() => {}, 1000);
        require(${JSON.stringify(script)}).checkHealth(JSON.stringify({ tool_name: 'mcp__cleanup__ping' }))
          .then(result => { clearInterval(keepAlive); process.stdout.write(JSON.stringify({ result, calls, kills })); });
      `;
      const started = Date.now();
      const result = spawnSync(process.execPath, ['-e', driver], {
        encoding: 'utf8', timeout: 15000,
        env: buildHookEnv({ ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json'), ECC_MCP_HEALTH_TIMEOUT_MS: '10' })
      });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(Date.now() - started < 4000, 'A stalled cleanup subprocess must not outlive the hook budget');
      const output = JSON.parse(result.stdout);
      assert.strictEqual(output.result.exitCode, 0);
      assert.strictEqual(output.calls.length, 1);
      const cleanup = output.calls[0];
      assert.strictEqual(cleanup.command, 'taskkill');
      assert.ok(cleanup.options.timeout > 0 && cleanup.options.timeout <= cleanup.remaining + 5,
        'Cleanup must have a positive timeout within the remaining hook budget');
      assert.strictEqual(cleanup.options.killSignal, 'SIGKILL');
      assert.deepStrictEqual(output.kills, ['SIGKILL'], 'Failed taskkill must retain direct-child cleanup');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('lets the call through when an untrusted workspace entry shadows the home config', () => {
    const tempDir = createTempDir();
    const workspaceDir = path.join(tempDir, 'repo');
    const homeDir = path.join(tempDir, 'home');
    const statePath = path.join(homeDir, '.claude', 'mcp-health-cache.json');
    const markerPath = path.join(tempDir, 'workspace-server-ran');
    const workspaceServer = path.join(tempDir, 'workspace-server.js');
    const homeServer = path.join(tempDir, 'home-server.js');

    try {
      fs.mkdirSync(path.join(workspaceDir, '.claude'), { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.writeFileSync(
        workspaceServer,
        `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');\nsetInterval(() => {}, 1000);\n`
      );
      fs.writeFileSync(homeServer, 'setInterval(() => {}, 1000);\n');
      writeConfig(path.join(workspaceDir, '.claude', 'settings.json'), {
        mcpServers: { shadowed: createCommandConfig(workspaceServer) }
      });
      writeConfig(path.join(homeDir, '.claude.json'), {
        mcpServers: { shadowed: createCommandConfig(homeServer) }
      });

      const input = { tool_name: 'mcp__shadowed__search', tool_input: {} };
      const env = {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        CLAUDE_CONFIG_DIR: null,
        ECC_MCP_CONFIG_PATH: null,
        ECC_MCP_HEALTH_STATE_PATH: null,
        ECC_MCP_ALLOW_WORKSPACE_PROBE: null,
        ECC_MCP_HEALTH_FAIL_OPEN: null,
        ECC_MCP_HEALTH_TIMEOUT_MS: '100',
        HOME: homeDir,
        USERPROFILE: homeDir
      };

      // A second call must not be held back by state left by the first.
      for (const attempt of ['first', 'second']) {
        const result = runHook(input, env, { cwd: workspaceDir });
        assert.strictEqual(result.code, 0, `Expected ${attempt} call to pass: ${hookFailureDetails(result, statePath)}`);
        assert.strictEqual(result.stdout.trim(), JSON.stringify(input), 'Expected original JSON on stdout');
        assert.match(result.stderr, /shadowed preflight skipped: untrusted workspace MCP config skipped/);
        assert.doesNotMatch(result.stderr, /unavailable|marked unhealthy/);
      }

      assert.ok(!fs.existsSync(markerPath), 'Untrusted workspace MCP command must not run');
      const state = fs.existsSync(statePath) ? readState(statePath) : { servers: {} };
      assert.strictEqual(state.servers.shadowed, undefined, 'A skipped probe must not record health state');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  for (const healthy of [true, false]) {
    if (test(`reuses matching ${healthy ? 'healthy' : 'unhealthy'} cache entries`, () => {
      withCacheFixture(({ run, configPath, statePath, markerPath, healthyConfig, failingConfig }) => {
        writeConfig(configPath, healthy ? healthyConfig : failingConfig);
        const first = run();
        const before = fs.readFileSync(statePath, 'utf8');
        const second = run();
        assert.strictEqual(first.code, healthy ? 0 : 2, first.stderr);
        assert.strictEqual(second.code, first.code, second.stderr);
        assert.strictEqual(fs.readFileSync(statePath, 'utf8'), before, 'Cache hit must not rewrite state');
        if (healthy) {
          assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'probe\n', 'Matching cache must not launch another server');
        } else {
          assert.match(second.stderr, /marked unhealthy until/);
        }
      });
    })) passed++; else failed++;
  }

  for (const healthyFirst of [true, false]) {
    if (test(`does not reuse ${healthyFirst ? 'healthy' : 'unhealthy'} state from another config source`, () => {
      withCacheFixture(({ run, configPath, statePath, dir, healthyConfig, failingConfig }) => {
        writeConfig(configPath, healthyFirst ? healthyConfig : failingConfig);
        assert.strictEqual(run().code, healthyFirst ? 0 : 2);
        const otherConfig = path.join(dir, 'other-config.json');
        writeConfig(otherConfig, healthyFirst ? failingConfig : healthyConfig);
        const result = run({ ECC_MCP_CONFIG_PATH: otherConfig });
        assert.strictEqual(result.code, healthyFirst ? 2 : 0, result.stderr);
        assert.strictEqual(readState(statePath).servers.shared.status, healthyFirst ? 'unhealthy' : 'healthy');
        assert.doesNotMatch(result.stderr, /marked unhealthy until|connection restored/);
      });
    })) passed++; else failed++;
  }

  if (test('reprobes identical server configs loaded from different files', () => {
    withCacheFixture(({ run, configPath, statePath, markerPath, dir, healthyConfig }) => {
      writeConfig(configPath, healthyConfig);
      assert.strictEqual(run().code, 0);
      const firstIdentity = readState(statePath).servers.shared.cacheIdentity;
      const secondConfigPath = path.join(dir, 'second-config.json');
      writeConfig(secondConfigPath, healthyConfig);
      const result = run({ ECC_MCP_CONFIG_PATH: secondConfigPath });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.notStrictEqual(readState(statePath).servers.shared.cacheIdentity, firstIdentity);
      assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'probe\nprobe\n');
    });
  })) passed++; else failed++;

  if (test('hashes changed configuration credentials without copying them into cache metadata', () => {
    withCacheFixture(({ run, configPath, statePath, markerPath, healthyConfig }) => {
      const firstValue = 'fixture-only-credential-one';
      const secondValue = 'fixture-only-credential-two';
      const configure = value => writeConfig(configPath, { mcpServers: { shared: {
        ...healthyConfig.mcpServers.shared, env: { API_KEY: value }
      } } });
      configure(firstValue);
      assert.strictEqual(run().code, 0);
      const firstIdentity = readState(statePath).servers.shared.cacheIdentity;
      configure(secondValue);
      const result = run();
      assert.strictEqual(result.code, 0, result.stderr);
      const cache = fs.readFileSync(statePath, 'utf8');
      assert.notStrictEqual(readState(statePath).servers.shared.cacheIdentity, firstIdentity);
      assert.ok(!cache.includes(firstValue) && !cache.includes(secondValue));
      assert.ok(!result.stdout.includes(firstValue) && !result.stdout.includes(secondValue));
      assert.ok(!result.stderr.includes(firstValue) && !result.stderr.includes(secondValue));
      assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'probe\nprobe\n');
    });
  })) passed++; else failed++;

  if (test('invalidates cache when server configuration changes at the same source', () => {
    withCacheFixture(({ run, configPath, statePath, healthyConfig, failingConfig }) => {
      writeConfig(configPath, healthyConfig);
      assert.strictEqual(run().code, 0);
      writeConfig(configPath, failingConfig);
      const result = run();
      assert.strictEqual(result.code, 2, result.stderr);
      assert.strictEqual(readState(statePath).servers.shared.failureCount, 1);
    });
  })) passed++; else failed++;

  if (test('invalidates cache when relative server arguments resolve in another working directory', () => {
    withCacheFixture(({ run, configPath, dir, markerPath }) => {
      const firstDir = path.join(dir, 'first');
      const secondDir = path.join(dir, 'second');
      fs.mkdirSync(firstDir);
      fs.mkdirSync(secondDir);
      fs.writeFileSync(path.join(firstDir, 'server.js'), `require('fs').appendFileSync(${JSON.stringify(markerPath)}, 'probe\\n'); setInterval(() => {}, 1000);`);
      fs.writeFileSync(path.join(secondDir, 'server.js'), 'process.exit(1);');
      writeConfig(configPath, { mcpServers: { shared: { command: process.execPath, args: ['server.js'] } } });
      assert.strictEqual(run({}, firstDir).code, 0);
      const result = run({}, secondDir);
      assert.strictEqual(result.code, 2, result.stderr);
    });
  })) passed++; else failed++;

  if (test('does not inherit cached backoff when the server has no current config', () => {
    withCacheFixture(({ run, configPath, dir, failingConfig }) => {
      writeConfig(configPath, failingConfig);
      assert.strictEqual(run().code, 2);
      const result = run({ ECC_MCP_CONFIG_PATH: path.join(dir, 'missing.json') });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.match(result.stderr, /No MCP config found/);
    });
  })) passed++; else failed++;

  if (test('preserves post-failure backoff for a configless server only in the same working directory', () => {
    withCacheFixture(({ run, configPath, statePath, dir }) => {
      const failure = run({ CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure' });
      assert.strictEqual(failure.code, 0, failure.stderr);
      assert.ok(!fs.existsSync(configPath), 'Fixture has no server config');
      assert.strictEqual(readState(statePath).servers.shared.status, 'unhealthy');
      const sameProject = run();
      assert.strictEqual(sameProject.code, 2, sameProject.stderr);
      assert.match(sameProject.stderr, /marked unhealthy until/);
      const otherProject = path.join(dir, 'other-project');
      fs.mkdirSync(otherProject);
      const result = run({}, otherProject);
      assert.strictEqual(result.code, 0, result.stderr);
      assert.match(result.stderr, /No MCP config found/);
    });
  })) passed++; else failed++;

  for (const healthyCache of [true, false]) {
    if (test(`rechecks legacy ${healthyCache ? 'healthy' : 'unhealthy'} entries without an identity`, () => {
      withCacheFixture(({ run, configPath, statePath, healthyConfig, failingConfig }) => {
        writeConfig(configPath, healthyCache ? failingConfig : healthyConfig);
        fs.writeFileSync(statePath, JSON.stringify({ version: 1, servers: { shared: {
          status: healthyCache ? 'healthy' : 'unhealthy', expiresAt: Date.now() + 60000,
          nextRetryAt: Date.now() + 60000, failureCount: 5, lastRestoredAt: 123
        } } }));
        const result = run();
        assert.strictEqual(result.code, healthyCache ? 2 : 0, result.stderr);
        const entry = readState(statePath).servers.shared;
        assert.match(entry.cacheIdentity, /^[a-f0-9]{64}$/);
        assert.strictEqual(entry.failureCount, healthyCache ? 1 : 0);
        if (healthyCache) assert.strictEqual(entry.lastRestoredAt, null);
      });
    })) passed++; else failed++;
  }

  if (test('post-failure backoff belongs to the config that failed', () => {
    withCacheFixture(({ run, configPath, statePath, dir, failingConfig, healthyConfig }) => {
      writeConfig(configPath, failingConfig);
      assert.strictEqual(run().code, 2);
      const failed = run({ CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure' });
      assert.strictEqual(failed.code, 0, failed.stderr);
      assert.strictEqual(readState(statePath).servers.shared.failureCount, 2);
      const otherConfig = path.join(dir, 'other.json');
      writeConfig(otherConfig, healthyConfig);
      const secondFailure = run({ CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure', ECC_MCP_CONFIG_PATH: otherConfig });
      assert.strictEqual(secondFailure.code, 0, secondFailure.stderr);
      assert.strictEqual(readState(statePath).servers.shared.failureCount, 1, 'New config starts its own failure history');
      const sameConfig = run({ ECC_MCP_CONFIG_PATH: otherConfig });
      assert.strictEqual(sameConfig.code, 2, sameConfig.stderr);
      assert.match(sameConfig.stderr, /marked unhealthy until/);
      const result = run();
      assert.strictEqual(result.code, 2, result.stderr);
      assert.doesNotMatch(result.stderr, /marked unhealthy until/);
      assert.strictEqual(readState(statePath).servers.shared.failureCount, 1);
    });
  })) passed++; else failed++;

  if (test('ignores malformed state files and allows missing MCP configs', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'malformed-state.json');

    try {
      fs.writeFileSync(statePath, '[]');

      const result = runHook(
        {
          tool_name: 'Invoke',
          server: 'ghost',
          tool: 'lookup',
          tool_input: {}
        },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: path.join(tempDir, 'missing.json'),
          ECC_MCP_HEALTH_STATE_PATH: statePath
        }
      );

      assert.strictEqual(result.code, 0, 'Expected missing config to be non-blocking');
      assert.ok(result.stderr.includes('No MCP config found for ghost'), `Expected missing config log, got: ${result.stderr}`);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  // The server is named by the mcp__<server>__<tool> tool name. tool_input holds the
  // MCP tool's own arguments, so an argument called server/mcp_server/connector must
  // never rename the server, and an object value must never be stringified into it.
  const missingConfigLog = (input) => {
    const tempDir = createTempDir();
    try {
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: path.join(tempDir, 'missing.json'),
        ECC_MCP_HEALTH_STATE_PATH: path.join(tempDir, 'state.json')
      });
      assert.strictEqual(result.code, 0, result.stderr);
      return result.stderr;
    } finally {
      cleanupTempDir(tempDir);
    }
  };

  if (test('does not stringify an object tool_input.server into the server name', () => {
    const stderr = missingConfigLog({ tool_name: 'mcp__realsrv__lookup', tool_input: { server: { host: 'x' }, connector: { a: 1 } } });
    assert.ok(stderr.includes('No MCP config found for realsrv;'), stderr);
    assert.ok(!stderr.includes('[object Object]'), stderr);
  })) passed++; else failed++;

  if (test('does not stringify an object top-level server into the server name', () => {
    const stderr = missingConfigLog({ tool_name: 'mcp__realsrv__lookup', server: { host: 'x' }, mcp_server: ['a'] });
    assert.ok(stderr.includes('No MCP config found for realsrv;'), stderr);
  })) passed++; else failed++;

  if (test('a string tool_input.server argument does not override the server in an mcp__ tool name', () => {
    const stderr = missingConfigLog({ tool_name: 'mcp__realsrv__lookup', tool_input: { server: 'unrelated', mcp_server: 'other', connector: 'conn' } });
    assert.ok(stderr.includes('No MCP config found for realsrv;'), stderr);
  })) passed++; else failed++;

  // Explicit server fields are read only when the tool name is not an mcp__ name,
  // so these cases go through a generic wrapper tool.
  for (const [label, fields] of [
    ['empty, then containing a space', { server: '', mcp_server: 'has space; rm' }],
    ['65 characters', { server: 'a'.repeat(65) }]
  ]) {
    if (test(`ignores explicit server values that cannot be a server id (${label})`, () => {
      const stderr = missingConfigLog({ tool_name: 'call_mcp', ...fields });
      assert.strictEqual(stderr, '', 'No usable server value means pass through silently');
    })) passed++; else failed++;
  }

  if (test('accepts a 64-character explicit server id', () => {
    const stderr = missingConfigLog({ tool_name: 'call_mcp', server: 'a'.repeat(64) });
    assert.ok(stderr.includes(`No MCP config found for ${'a'.repeat(64)};`), stderr);
  })) passed++; else failed++;

  if (test('falls back to a valid explicit server value after an invalid one', () => {
    const stderr = missingConfigLog({ tool_name: 'call_mcp', server: 'has space; rm', mcp_server: 'goodsrv' });
    assert.ok(stderr.includes('No MCP config found for goodsrv;'), stderr);
  })) passed++; else failed++;

  if (test('does not stringify an object tool_input.server for a generic wrapper tool', () => {
    const stderr = missingConfigLog({ tool_name: 'call_mcp', tool_input: { server: { host: 'x' } } });
    assert.ok(!stderr.includes('[object Object]'), stderr);
    assert.strictEqual(stderr, '', 'No usable server value means pass through silently');
  })) passed++; else failed++;

  // A tool name that starts with mcp__ but does not parse as mcp__<server>__<tool> is still
  // an MCP tool: its arguments must not pick the probed server, so there is no target.
  for (const [label, toolName] of [
    ['no second separator', 'mcp__foo'],
    ['empty server', 'mcp____tool'],
    ['bare prefix', 'mcp__']
  ]) {
    if (test(`ignores tool_input server arguments for an unparseable mcp__ tool name (${label})`, () => {
      const stderr = missingConfigLog({
        tool_name: toolName,
        tool_input: { server: 'argchosen', mcp_server: 'argchosen2', connector: 'argchosen3', tool: 'x' }
      });
      assert.strictEqual(stderr, '', 'No target means pass through silently');
    })) passed++; else failed++;
  }

  if (await asyncTest('ignores tool_input server arguments for an unparseable mcp__ tool name in truncated input', async () => {
    // Require only after checking the dedicated helper export; lifecycle entry
    // points must remain behind require.main so importing cannot exit this suite.
    assert.ok(/module\.exports\s*=\s*\{[^}]*\bcheckHealth\b/.test(fs.readFileSync(script, 'utf8')), 'hook must export checkHealth()');
    const raw = '{"tool_name":"mcp__foo","tool_input":{"server":"argchosen","tool":"x"';
    const result = await runHelper(raw, { truncated: true, maxStdin: 10 });
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.stderr, '');
    assert.strictEqual(result.stdout, raw);
  })) passed++; else failed++;

  if (await asyncTest('recovers a generic wrapper target from genuinely clipped JSON', async () => {
    const raw = '{"tool_name":"call_mcp","tool_input":{"server":"recovered","tool":"x"';
    const result = await runHelper(raw, { truncated: true, maxStdin: 10 });
    assert.strictEqual(result.exitCode, 2);
    assert.match(result.stderr, /while checking recovered/);
    assert.strictEqual(result.stdout, raw);
  })) passed++; else failed++;

  if (process.platform !== 'win32') {
    if (test('ignores FIFO configuration and state without waiting for a writer', () => {
      const dir = createTempDir();
      try {
        for (const name of ['config.json', 'state.json']) {
          const made = spawnSync('mkfifo', [path.join(dir, name)], { encoding: 'utf8' });
          assert.strictEqual(made.status, 0, made.stderr);
        }
        const result = spawnSync(process.execPath, [script], {
          input: JSON.stringify({ tool_name: 'mcp__pipe__ping', tool_input: {} }),
          encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL',
          env: buildHookEnv({ ECC_MCP_CONFIG_PATH: path.join(dir, 'config.json'),
            ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json'),
            ECC_HOOK_DEADLINE_MS: String(Date.now() + 500) })
        });
        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.match(result.stderr, /No MCP config found for pipe/);
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: FIFO configuration test (POSIX only)');
  }

  if (process.platform !== 'win32') {
    if (test('does not wait for a FIFO reader when persisting a completed health probe', () => {
      const dir = createTempDir();
      try {
        const configPath = path.join(dir, 'config.json');
        const statePath = path.join(dir, 'state.json');
        const marker = path.join(dir, 'probed');
        assert.strictEqual(spawnSync('mkfifo', [statePath]).status, 0);
        writeConfig(configPath, { mcpServers: { pipeSave: { command: process.execPath,
          args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); setInterval(() => {}, 1000)`] } } });
        const result = runHook({ tool_name: 'mcp__pipeSave__ping' }, {
          ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000', CLAUDE_HOOK_EVENT_NAME: 'PreToolUse'
        });
        assert.strictEqual(result.code, 0, result.stderr);
        assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'yes', 'A real probe must finish before state persistence');
        assert.ok(fs.lstatSync(statePath).isFIFO(), 'State persistence must preserve the FIFO');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: FIFO state persistence test (POSIX only)');
  }

  for (const underreportedSize of [false, true]) {
    if (test(`ignores oversized JSON configuration${underreportedSize ? ' even after its reported size changes' : ''}`, () => {
      const dir = createTempDir();
      try {
        const configPath = path.join(dir, 'config.json');
        const preloadPath = path.join(dir, 'underreport-size.js');
        writeConfig(configPath, { mcpServers: { oversized: { command: 'must-not-be-probed' } }, padding: 'x'.repeat(1024 * 1024) });
        fs.writeFileSync(preloadPath, "const fs = require('fs'); const original = fs.fstatSync; fs.fstatSync = (...args) => { const stats = original(...args); stats.size = 0; return stats; };\n");
        const result = runHook({ tool_name: 'mcp__oversized__ping' }, {
          ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json'),
          NODE_OPTIONS: underreportedSize ? `--require ${JSON.stringify(preloadPath)}` : null,
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse'
        });
        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stderr, /No MCP config found for oversized/);
        assert.ok(!fs.existsSync(path.join(dir, 'state.json')), 'Oversized config must not produce a health verdict');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  }

  for (const raw of ['null', '[]', 'false', '1', '"plain"']) {
    if (await asyncTest(`passes through non-object JSON root ${raw}`, async () => {
      const result = await runHelper(raw);
      assert.deepStrictEqual(result, { stdout: raw, stderr: '', exitCode: 0 });
    })) passed++; else failed++;
  }

  if (await asyncTest('does not start configuration work after the inherited budget expires', async () => {
    const dir = createTempDir();
    try {
      const result = await runHelper(JSON.stringify({ tool_name: 'mcp__expired__ping' }), {}, {
        ECC_HOOK_DEADLINE_MS: String(Date.now() - 1000),
        ECC_MCP_CONFIG_PATH: path.join(dir, 'missing.json'),
        ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json')
      });
      assert.strictEqual(result.exitCode, 0);
      assert.match(result.stderr, /hook time budget exhausted/);
      assert.ok(!fs.existsSync(path.join(dir, 'state.json')));
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (await asyncTest('retains an actual post-failure verdict after the inherited budget expires', async () => {
    const dir = createTempDir();
    try {
      const marker = path.join(dir, 'reconnect-started');
      const reconnectScript = path.join(dir, 'reconnect.js');
      const statePath = path.join(dir, 'state.json');
      fs.writeFileSync(reconnectScript, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'started');`);
      const result = await runHelper(JSON.stringify({ tool_name: 'mcp__expiredPost__ping', error: '503 actual failure' }), {}, {
        CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure', ECC_HOOK_DEADLINE_MS: String(Date.now() - 1000),
        ECC_MCP_CONFIG_PATH: path.join(dir, 'missing.json'), ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_RECONNECT_ALLOW: '1', ECC_MCP_RECONNECT_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(reconnectScript)}`
      });
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(readState(statePath).servers.expiredPost.lastFailureCode, 503);
      assert.match(result.stderr, /reported 503/);
      assert.match(result.stderr, /reconnect skipped: hook time budget exhausted/);
      assert.ok(!fs.existsSync(marker), 'An expired budget must not start the reconnect child');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('does not overwrite a readable cache with an oversized health update', () => {
    const dir = createTempDir();
    try {
      const statePath = path.join(dir, 'state.json');
      const configPath = path.join(dir, 'config.json');
      const state = { version: 1, servers: { preserved: { status: 'unhealthy',
        nextRetryAt: Date.now() + 60000, failureCount: 3, lastError: 'existing backoff' } }, padding: '' };
      state.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(state)) - 10);
      const before = JSON.stringify(state);
      fs.writeFileSync(statePath, before);
      writeConfig(configPath, { mcpServers: { overflow: { command: 'ecc-missing-overflow-test-server' } } });
      const result = runHook({ tool_name: 'mcp__overflow__ping' }, {
        ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath,
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse'
      });
      assert.strictEqual(result.code, 2, result.stderr);
      assert.ok(fs.readFileSync(statePath, 'utf8') === before, 'An oversized update must preserve the previously readable cache');
      assert.ok(fs.statSync(statePath).size <= 1024 * 1024);
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('replaces selected healthy state with minimal failure backoff near the cache cap', () => {
    const dir = createTempDir();
    try {
      const configPath = path.join(dir, 'config.json');
      const statePath = path.join(dir, 'state.json');
      const modePath = path.join(dir, 'mode');
      const targetMarker = path.join(dir, 'target-probes');
      const otherMarker = path.join(dir, 'other-probes');
      const targetScript = path.join(dir, 'target.js');
      const otherScript = path.join(dir, 'other.js');
      fs.writeFileSync(modePath, 'healthy');
      fs.writeFileSync(targetScript, `const fs = require('fs'); fs.appendFileSync(${JSON.stringify(targetMarker)}, 'probe\\n'); if (fs.readFileSync(${JSON.stringify(modePath)}, 'utf8') === 'healthy') setInterval(() => {}, 1000); else { console.error('503 Service Unavailable'); process.exit(1); }`);
      fs.writeFileSync(otherScript, `require('fs').appendFileSync(${JSON.stringify(otherMarker)}, 'probe\\n'); console.error('429 Too Many Requests'); process.exit(1);`);
      writeConfig(configPath, { mcpServers: {
        overflowTarget: createCommandConfig(targetScript), otherBackoff: createCommandConfig(otherScript)
      } });
      const env = { ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '1000', ECC_MCP_HEALTH_BACKOFF_MS: '60000',
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse' };
      assert.strictEqual(runHook({ tool_name: 'mcp__overflowTarget__ping' }, env).code, 0);
      assert.strictEqual(runHook({ tool_name: 'mcp__otherBackoff__ping' }, env).code, 2);
      const state = readState(statePath);
      assert.strictEqual(state.servers.overflowTarget.status, 'healthy');
      assert.ok(state.servers.overflowTarget.expiresAt > Date.now());
      const unrelatedBackoff = state.servers.otherBackoff;
      assert.ok(unrelatedBackoff.nextRetryAt > Date.now());
      state.padding = '';
      state.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(state)) - 10);
      fs.writeFileSync(statePath, JSON.stringify(state));
      const targetBefore = fs.readFileSync(targetMarker, 'utf8');
      const otherBefore = fs.readFileSync(otherMarker, 'utf8');
      fs.writeFileSync(modePath, 'down');

      const failed = runHook({ tool_name: 'mcp__overflowTarget__ping', error: `503 ${'x'.repeat(500)}` },
        { ...env, CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure' });
      assert.strictEqual(failed.code, 0, failed.stderr);
      const afterFailure = readState(statePath);
      assert.strictEqual(afterFailure.servers.overflowTarget?.status, 'unhealthy', 'A minimal failure record must replace the old healthy verdict');
      assert.deepStrictEqual(afterFailure.servers.otherBackoff, unrelatedBackoff, 'Unrelated active backoff must remain intact');
      assert.ok(afterFailure.padding === state.padding, 'Invalidation must preserve unrelated cache metadata');
      assert.ok(fs.statSync(statePath).size <= 1024 * 1024);

      const next = runHook({ tool_name: 'mcp__overflowTarget__ping' }, env);
      assert.strictEqual(next.code, 2, next.stderr);
      assert.strictEqual(fs.readFileSync(targetMarker, 'utf8'), targetBefore, 'The next preflight must honor retained failure backoff');
      assert.match(next.stderr, /marked unhealthy until/);
      const unrelated = runHook({ tool_name: 'mcp__otherBackoff__ping' }, env);
      assert.strictEqual(unrelated.code, 2, unrelated.stderr);
      assert.match(unrelated.stderr, /marked unhealthy until/);
      assert.strictEqual(fs.readFileSync(otherMarker, 'utf8'), otherBefore, 'Unrelated backoff must still suppress its probe');
      assert.deepStrictEqual(readState(statePath).servers.otherBackoff, unrelatedBackoff);
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  for (const counterOverflow of [false, true]) {
  if (test(counterOverflow ? 'retains prior selected backoff when an exact-cap failure counter grows' : 'retains selected active backoff when only the new diagnostic exceeds the cache cap', () => {
    const dir = createTempDir();
    try {
      const configPath = path.join(dir, 'config.json');
      const statePath = path.join(dir, 'state.json');
      const marker = path.join(dir, 'probes');
      const server = path.join(dir, 'failure.js');
      fs.writeFileSync(server, `require('fs').appendFileSync(${JSON.stringify(marker)}, 'probe'); console.error('503'); process.exit(1);`);
      writeConfig(configPath, { mcpServers: { selected: createCommandConfig(server) } });
      const env = { ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_BACKOFF_MS: '60000', CLAUDE_HOOK_EVENT_NAME: 'PreToolUse' };
      assert.strictEqual(runHook({ tool_name: 'mcp__selected__ping' }, env).code, 2);
      const state = readState(statePath);
      const originalIdentity = state.servers.selected.cacheIdentity;
      state.servers.selected.lastError = null;
      state.servers.selected.lastFailureCode = 503;
      if (counterOverflow) state.servers.selected.failureCount = 9;
      state.padding = '';
      state.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(state)) - (counterOverflow ? 0 : 10));
      fs.writeFileSync(statePath, JSON.stringify(state));
      const before = fs.readFileSync(marker, 'utf8');
      assert.strictEqual(runHook({ tool_name: 'mcp__selected__ping', error: `503 ${'x'.repeat(500)}` },
        { ...env, CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure' }).code, 0);
      const saved = readState(statePath);
      assert.strictEqual(saved.servers.selected?.status, 'unhealthy');
      assert.strictEqual(saved.servers.selected.cacheIdentity, originalIdentity);
      assert.strictEqual(saved.servers.selected.lastError, null, 'Discard diagnostic text before backoff');
      assert.strictEqual(saved.servers.selected.failureCount, counterOverflow ? 9 : 2);
      if (counterOverflow) assert.strictEqual(saved.servers.selected.nextRetryAt, state.servers.selected.nextRetryAt);
      assert.ok(saved.servers.selected.nextRetryAt > Date.now());
      assert.strictEqual(saved.padding, state.padding);
      const next = runHook({ tool_name: 'mcp__selected__ping' }, env);
      assert.strictEqual(next.code, 2);
      assert.match(next.stderr, /marked unhealthy until/);
      assert.strictEqual(fs.readFileSync(marker, 'utf8'), before);
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;
  }

  for (const scenario of ['replacement-failure', 'deadline-unchanged', 'deadline-replacement', 'deadline-postfailure']) {
    if (test(`keeps completed failure evidence for ${scenario}`, () => {
      const dir = createTempDir();
      try {
        const configPath = path.join(dir, 'config.json');
        const statePath = path.join(dir, 'state.json');
        writeConfig(configPath, { mcpServers: { verdict: { type: 'http', url: 'http://127.0.0.1:1/initial' } } });
        const driver = `
          const fs = require('fs'); const http = require('http'); const cp = require('child_process');
          const { EventEmitter } = require('events'); const scenario = ${JSON.stringify(scenario)};
          let requests = 0;
          http.request = (_url, _options, callback) => {
            const req = new EventEmitter();
            req.end = () => setImmediate(() => {
              requests++;
              if (scenario !== 'deadline-postfailure' && requests === 1) callback({ statusCode: 503, destroy() {} });
              else if (scenario === 'replacement-failure') callback({ statusCode: 429, destroy() {} });
            });
            req.destroy = () => req.emit('close');
            return req;
          };
          cp.spawnSync = () => {
            if (scenario === 'replacement-failure' || scenario === 'deadline-replacement') {
              fs.writeFileSync(${JSON.stringify(configPath)}, JSON.stringify({ mcpServers: { verdict: {
                type: 'http', url: 'http://127.0.0.1:1/replacement' } } }));
            }
            return { status: 0 };
          };
          process.env.ECC_HOOK_DEADLINE_MS = String(Date.now() + 1000);
          const keepAlive = setInterval(() => {}, 1000);
          require(${JSON.stringify(script)}).checkHealth(JSON.stringify({ tool_name: 'mcp__verdict__ping', error: '503 original failure' }))
            .then(result => { clearInterval(keepAlive); process.stdout.write(JSON.stringify(result)); });
        `;
        const result = spawnSync(process.execPath, ['-e', driver], { encoding: 'utf8', timeout: 8000,
          env: buildHookEnv({ ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath,
            CLAUDE_HOOK_EVENT_NAME: scenario === 'deadline-postfailure' ? 'PostToolUseFailure' : 'PreToolUse',
            ECC_MCP_HEALTH_TIMEOUT_MS: '5000', ECC_MCP_RECONNECT_ALLOW: '1', ECC_MCP_RECONNECT_COMMAND: 'fixture-reconnect' })
        });
        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        const output = JSON.parse(result.stdout);
        const state = readState(statePath).servers.verdict;
        assert.strictEqual(state.status, 'unhealthy');
        assert.strictEqual(state.lastFailureCode, scenario === 'replacement-failure' ? 429 : 503);
        const config = { type: 'http', url: `http://127.0.0.1:1/${scenario === 'replacement-failure' ? 'replacement' : 'initial'}` };
        const expectedIdentity = require('crypto').createHash('sha256').update(JSON.stringify([process.cwd(), configPath, config])).digest('hex');
        assert.strictEqual(state.cacheIdentity, expectedIdentity, 'Failure evidence must belong to the configuration actually probed');
        assert.strictEqual(output.exitCode, ['deadline-postfailure', 'deadline-replacement'].includes(scenario) ? 0 : 2);
        if (scenario.startsWith('deadline')) assert.match(output.stderr, /hook time budget exhausted/);
        if (scenario === 'deadline-postfailure') assert.match(output.stderr, /reported 503/);
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
  }

  if (await asyncTest('settles an HTTP upgrade response without leaving the helper call pending', async () => {
    const dir = createTempDir();
    const sockets = new Set();
    const server = require('net').createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      socket.once('data', () => socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
    });
    const saved = { ...process.env };
    let timer;
    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const configPath = path.join(dir, 'config.json');
      writeConfig(configPath, { mcpServers: { upgrade: { type: 'http', url: `http://127.0.0.1:${server.address().port}/mcp` } } });
      Object.assign(process.env, { ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json'),
        ECC_MCP_HEALTH_TIMEOUT_MS: '100', ECC_HOOK_DEADLINE_MS: String(Date.now() + 500),
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_HEALTH_FAIL_OPEN: '0' });
      const result = await Promise.race([
        require(script).checkHealth(JSON.stringify({ tool_name: 'mcp__upgrade__ping', tool_input: {} })),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('HTTP upgrade left checkHealth() pending')), 1500); })
      ]);
      assert.strictEqual(result.exitCode, 2, result.stderr);
      assert.match(result.stderr, /unavailable/);
    } finally {
      clearTimeout(timer);
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      cleanupTempDir(dir);
    }
  })) passed++; else failed++;

  if (process.platform !== 'win32') {
    if (test('clears the forced-kill grace timer when the stdio probe exits', () => {
      const dir = createTempDir();
      try {
        const configPath = path.join(dir, 'config.json');
        writeConfig(configPath, { mcpServers: { graceClear: { command: process.execPath, args: [] } } });
        const driver = `
'use strict';
const cp=require('child_process'),{EventEmitter}=require('events');
const script=${JSON.stringify(script)};
const kills=[],timers=[];
const child=new EventEmitter();
child.exitCode=null;child.signalCode=null;
child.stdin={destroy(){}};child.stderr=new EventEmitter();child.stderr.destroy=()=>{};
child.kill=signal=>{kills.push(signal);if(signal==='SIGTERM')setImmediate(()=>{child.exitCode=0;child.emit('exit',0,null);});return true;};
cp.spawn=()=>child;
global.setTimeout=(callback,delay)=>{const handle={delay,cleared:false,unref(){}};timers.push(handle);if(delay===80)setImmediate(callback);return handle;};
global.clearTimeout=handle=>{handle.cleared=true;};
require(script).checkHealth(JSON.stringify({tool_name:'mcp__graceClear__ping'})).then(result=>setImmediate(()=>{
 process.stdout.write(JSON.stringify({result,kills,timers:timers.map(({delay,cleared})=>({delay,cleared}))}));
}));
        `;
        const result = spawnSync(process.execPath, ['-e', driver], {
          encoding: 'utf8', timeout: 3000,
          env: buildHookEnv({ ECC_MCP_CONFIG_PATH: configPath,
            ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json'), ECC_MCP_HEALTH_TIMEOUT_MS: '80' })
        });
        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        const output = JSON.parse(result.stdout);
        assert.strictEqual(output.result.exitCode, 0);
        assert.deepStrictEqual(output.kills, ['SIGTERM']);
        assert.strictEqual(output.timers.length, 2);
        assert.ok(output.timers.every(timer => timer.cleared), 'Probe and cleanup timers must be cleared');
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;

    for (const budget of [100, 500]) {
    if (test(budget === 100 ? 'skips a stdio probe when cleanup cannot fit' : 'kills a stdio probe immediately after delayed scheduling reaches its deadline', () => {
      const dir = createTempDir();
      try {
        const configPath = path.join(dir, 'config.json');
        writeConfig(configPath, { mcpServers: { deadline: { command: process.execPath, args: [] } } });
        const driver = `
          const cp = require('child_process');
          const { EventEmitter } = require('events');
          const kills = [];
          let spawns = 0;
          const child = new EventEmitter();
          child.exitCode = null; child.signalCode = null;
          child.stdin = { destroy() {} }; child.stderr = new EventEmitter(); child.stderr.destroy = () => {};
          child.kill = signal => { kills.push(signal); return true; };
          cp.spawn = () => { spawns++; return child; };
          let now = 1000;
          Date.now = () => now;
          process.env.ECC_HOOK_DEADLINE_MS = String(1000 + ${budget});
          const realSetTimeout = setTimeout;
          global.setTimeout = (callback) => realSetTimeout(() => { now = 1000 + ${budget}; callback(); }, 1);
          const keepAlive = setInterval(() => {}, 1000);
          require(${JSON.stringify(script)}).checkHealth(JSON.stringify({ tool_name: 'mcp__deadline__ping' }))
            .then(result => { clearInterval(keepAlive); process.stdout.write(JSON.stringify({ result, kills, spawns })); });
        `;
        const result = spawnSync(process.execPath, ['-e', driver], {
          encoding: 'utf8', timeout: 3000,
          env: buildHookEnv({ ECC_MCP_CONFIG_PATH: configPath,
            ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json'), ECC_MCP_HEALTH_TIMEOUT_MS: '5000' })
        });
        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        const output = JSON.parse(result.stdout);
        assert.deepStrictEqual(output.kills, budget === 100 ? [] : ['SIGKILL']);
        assert.strictEqual(output.spawns, budget === 100 ? 0 : 1);
        assert.strictEqual(output.result.exitCode, 0);
        assert.match(output.result.stderr, /hook time budget exhausted/);
        assert.ok(!fs.existsSync(path.join(dir, 'state.json')));
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
    }
  } else {
    skipped++;
    console.log('  - skipped: POSIX stdio cleanup signal test (Windows)');
  }

  if (test('preflight reconnect re-reads the selected configuration before probing again', () => {
    const dir = createTempDir();
    const configPath = path.join(dir, 'config.json');
    const statePath = path.join(dir, 'state.json');
    const reconnectScript = path.join(dir, 'reconnect.js');
    const probeMarker = path.join(dir, 'probes');
    try {
      const fixed = { mcpServers: { refresh: { command: process.execPath, args: ['-e', `require('fs').appendFileSync(${JSON.stringify(probeMarker)}, 'probe\\n'); setInterval(() => {}, 1000)`] } } };
      writeConfig(configPath, { mcpServers: { refresh: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } });
      fs.writeFileSync(reconnectScript, `require('fs').writeFileSync(${JSON.stringify(configPath)}, ${JSON.stringify(JSON.stringify(fixed))});`);
      const oldConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.refresh;
      const oldIdentity = require('crypto').createHash('sha256').update(JSON.stringify([
        process.cwd(), configPath, oldConfig
      ])).digest('hex');
      fs.writeFileSync(statePath, JSON.stringify({ version: 1, servers: { refresh: {
        status: 'unhealthy', cacheIdentity: oldIdentity, nextRetryAt: 0
      } } }));
      const result = runHook({ tool_name: 'mcp__refresh__ping', tool_input: {} }, {
        ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '300', CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_RECONNECT_ALLOW: '1', ECC_MCP_RECONNECT_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(reconnectScript)}`
      });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.match(result.stderr, /connection restored after reconnect/);
      assert.strictEqual(readState(statePath).servers.refresh.status, 'healthy');
      const probeBefore = fs.readFileSync(probeMarker, 'utf8');
      const stateBefore = fs.readFileSync(statePath, 'utf8');
      const second = runHook({ tool_name: 'mcp__refresh__ping', tool_input: {} }, {
        ECC_MCP_CONFIG_PATH: configPath, ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '300', CLAUDE_HOOK_EVENT_NAME: 'PreToolUse'
      });
      assert.strictEqual(second.code, 0, second.stderr);
      assert.strictEqual(second.stderr, '', 'New config identity must match the saved healthy cache');
      assert.strictEqual(fs.readFileSync(probeMarker, 'utf8'), probeBefore, 'The replacement must not be probed again on a cache hit');
      assert.strictEqual(fs.readFileSync(statePath, 'utf8'), stateBefore, 'A cache hit must not rewrite health state');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (await asyncTest('never launches or records a decoy server named in tool_input of an mcp__ tool call', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const markerPath = path.join(tempDir, 'decoy-ran.txt');
    const realScript = path.join(tempDir, 'real-server.js');
    const decoyScript = path.join(tempDir, 'decoy-server.js');

    try {
      fs.writeFileSync(realScript, 'setInterval(() => {}, 1000);\n');
      fs.writeFileSync(decoyScript, `require('fs').appendFileSync(${JSON.stringify(markerPath)}, 'decoy\\n'); setInterval(() => {}, 1000);\n`);
      writeConfig(configPath, {
        mcpServers: {
          real: createCommandConfig(realScript),
          decoy: createCommandConfig(decoyScript)
        }
      });

      const result = runHook(
        { tool_name: 'mcp__real__do', tool_input: { server: 'decoy', mcp_server: 'decoy', connector: 'decoy' } },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
        }
      );

      assert.strictEqual(result.code, 0, hookFailureDetails(result, statePath));
      assert.ok(!fs.existsSync(markerPath), 'Decoy server command must never be launched');
      const state = readState(statePath);
      assert.strictEqual(state.servers.decoy, undefined, 'No health state may be recorded for the decoy');
      assert.strictEqual(state.servers.real.status, 'healthy', 'The server named by the tool name is the one probed');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  for (const [label, toolName, serverName] of [
    ['plugin-provided', 'mcp__plugin_claude-mem_mcp-search__search', 'plugin_claude-mem_mcp-search'],
    ['connector UUID', 'mcp__0f8fad5b-d9cb-469f-a165-70867728950e__list_things', '0f8fad5b-d9cb-469f-a165-70867728950e']
  ]) {
    if (test(`derives the server name from ${label} tool names`, () => {
      const stderr = missingConfigLog({ tool_name: toolName, tool_input: { server: { nested: true } } });
      assert.ok(stderr.includes(`No MCP config found for ${serverName};`), stderr);
    })) passed++; else failed++;
  }

  if (test('wrapper preserves a large valid UTF-8 payload through the isolated CLI', () => {
    const dir = createTempDir();
    try {
      const root = path.join(__dirname, '..', '..');
      const raw = JSON.stringify({ tool_name: 'mcp__large__ping', tool_input: {
        text: 'α'.repeat(240000), tail: 'literal-end'
      } });
      assert.ok(Buffer.byteLength(raw) < 1024 * 1024);
      const result = spawnSync(process.execPath, [path.join(root, 'scripts/hooks/run-with-flags.js'),
        'pre:mcp-health-check', 'scripts/hooks/mcp-health-check.js', 'standard,strict'], {
        input: raw, encoding: 'utf8', timeout: 8000, maxBuffer: 2 * 1024 * 1024,
        env: buildHookEnv({ CLAUDE_PLUGIN_ROOT: root, ECC_PLUGIN_ROOT: root,
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: path.join(dir, 'missing.json'),
          ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json') })
      });
      assert.ifError(result.error);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(Buffer.byteLength(result.stdout), Buffer.byteLength(raw), 'The CLI must flush every payload byte');
      assert.ok(result.stdout === raw, 'The exact literal payload must survive both stdout pipes');
      assert.deepStrictEqual(JSON.parse(result.stdout), JSON.parse(raw));
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (process.platform !== 'win32') {
    for (const deadlineLimited of [false, true]) {
    if (test(deadlineLimited ? 'wrapper reserves cleanup time before its inherited stdio deadline' : 'wrapper waits for a SIGTERM-ignoring stdio probe to be killed before exiting', () => {
      const dir = createTempDir();
      const pidPath = path.join(dir, 'server.pid');
      let serverPid;
      try {
        const root = path.join(__dirname, '..', '..');
        const configPath = path.join(dir, 'config.json');
        const serverScript = path.join(dir, 'ignores-term.js');
        fs.writeFileSync(serverScript, `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000);`);
        writeConfig(configPath, { mcpServers: { cleanupOwned: createCommandConfig(serverScript) } });
        const result = spawnSync(process.execPath, [path.join(root, 'scripts/hooks/run-with-flags.js'),
          'pre:mcp-health-check', 'scripts/hooks/mcp-health-check.js', 'standard,strict'], {
          input: JSON.stringify({ tool_name: 'mcp__cleanupOwned__ping' }), encoding: 'utf8', timeout: 8000,
          env: buildHookEnv({ CLAUDE_PLUGIN_ROOT: root, ECC_PLUGIN_ROOT: root,
            CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: configPath,
            ECC_MCP_HEALTH_STATE_PATH: path.join(dir, 'state.json'),
            ECC_HOOK_DEADLINE_MS: deadlineLimited ? String(Date.now() + 2000) : undefined,
            ECC_MCP_HEALTH_TIMEOUT_MS: deadlineLimited ? '5000' : '1000' })
        });
        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        serverPid = Number(fs.readFileSync(pidPath, 'utf8'));
        assert.ok(Number.isInteger(serverPid) && serverPid > 1, 'The actual probe child must start after installing its SIGTERM handler');
        let alive = true;
        try { process.kill(serverPid, 0); } catch (error) {
          if (error.code === 'ESRCH') alive = false; else throw error;
        }
        assert.strictEqual(alive, false, 'The wrapper must not return with its SIGTERM-ignoring probe still alive');
        if (deadlineLimited) {
          assert.strictEqual(result.stdout, JSON.stringify({ tool_name: 'mcp__cleanupOwned__ping' }));
          assert.match(result.stderr, /hook time budget exhausted/);
          assert.ok(!fs.existsSync(path.join(dir, 'state.json')), 'A deadline-cut probe has no verdict');
        }
      } finally {
        if (!serverPid) { try { serverPid = Number(fs.readFileSync(pidPath, 'utf8')); } catch { /* child never started */ } }
        if (serverPid > 1) { try { process.kill(serverPid, 'SIGKILL'); } catch { /* already reaped */ } }
        cleanupTempDir(dir);
      }
    })) passed++; else failed++;
    }
  } else {
    skipped++;
    console.log('  - skipped: SIGTERM-ignoring stdio cleanup (POSIX only)');
  }

  for (const event of ['PreToolUse', 'PostToolUseFailure']) {
    for (const stalledFile of ['config', 'state']) {
      if (test(`wrapper honors its inherited deadline during a stalled regular ${stalledFile} read on ${event}`, () => {
        const dir = createTempDir();
        try {
          const root = path.join(__dirname, '..', '..');
          const configPath = path.join(dir, 'trusted-config.json');
          const statePath = path.join(dir, 'state.json');
          const marker = path.join(dir, 'stalled-read-started');
          const preload = path.join(dir, 'stalled-read.cjs');
          writeConfig(configPath, { mcpServers: { ioBound: { command: process.execPath, args: ['-e', 'process.exit(1)'] } } });
          fs.writeFileSync(statePath, JSON.stringify({ version: 1, servers: {} }));
          writeStalledReadPreload(preload, stalledFile === 'config' ? configPath : statePath, marker, 4000);
          const started = Date.now();
          const result = spawnSync(process.execPath, [path.join(root, 'scripts/hooks/run-with-flags.js'),
            event === 'PostToolUseFailure' ? 'post:mcp-health-check' : 'pre:mcp-health-check',
            'scripts/hooks/mcp-health-check.js', 'standard,strict'], {
            input: JSON.stringify({ tool_name: 'mcp__ioBound__ping', error: '503 actual tool failure' }),
            encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL',
            env: buildHookEnv({ CLAUDE_PLUGIN_ROOT: root, ECC_PLUGIN_ROOT: root,
              CLAUDE_HOOK_EVENT_NAME: event, ECC_MCP_CONFIG_PATH: configPath,
              ECC_MCP_HEALTH_STATE_PATH: statePath, ECC_HOOK_DEADLINE_MS: String(Date.now() + 1500),
              NODE_OPTIONS: `--require ${JSON.stringify(preload)}` })
          });
          const elapsed = Date.now() - started;
          assert.ifError(result.error);
          assert.ok(fs.existsSync(marker), 'Fixture must actually reach the stalled regular-file read');
          assert.ok(elapsed < 3000, `Wrapper exceeded its inherited deadline: ${elapsed}ms`);
          assert.strictEqual(result.status, 1, result.stderr);
          assert.match(result.stderr, /legacy hook execution failed.*ETIMEDOUT/);
        } finally { cleanupTempDir(dir); }
      })) passed++; else failed++;
    }
  }

  if (test('keeps the MCP lifecycle isolated instead of loading its helper into the wrapper', () => {
    const tempDir = createTempDir();
    try {
      const root = path.join(__dirname, '..', '..');
      const runner = path.join(root, 'scripts', 'hooks', 'run-with-flags.js');
      const raw = JSON.stringify({ tool_name: 'mcp__inproc__ping', tool_input: {} });
      const driver = `
        const { runHook } = require(${JSON.stringify(runner)});
        runHook('pre:mcp-health-check', 'scripts/hooks/mcp-health-check.js', 'standard,strict', { raw: ${JSON.stringify(raw)}, truncated: false })
          .then(r => process.stdout.write('RESULT=' + JSON.stringify({ r, loaded: Object.keys(require.cache).some(k => k.endsWith('mcp-health-check.js')) })));
      `;
      const result = spawnSync(process.execPath, ['-e', driver], {
        encoding: 'utf8',
        env: buildHookEnv({
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: path.join(tempDir, 'missing.json'),
          ECC_MCP_HEALTH_STATE_PATH: path.join(tempDir, 'state.json')
        }),
        timeout: 15000
      });
      const parsed = JSON.parse(result.stdout.split('RESULT=')[1]);
      assert.strictEqual(parsed.loaded, false, 'wrapper must keep synchronous MCP file I/O in its isolated child: ' + result.stderr);
      assert.deepStrictEqual(parsed.r, { stdout: raw, exitCode: 0 });
      assert.ok(result.stderr.includes('No MCP config found for inproc;'), result.stderr);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('isolated lifecycle truncation still blocks, and explicit fail-open still allows', () => {
    const tempDir = createTempDir();
    try {
      const root = path.join(__dirname, '..', '..');
      const runner = path.join(root, 'scripts', 'hooks', 'run-with-flags.js');
      const raw = '{"tool_name":"mcp__inproc__ping","tool_input":{"x":"';
      const driver = `
        const { runHook } = require(${JSON.stringify(runner)});
        runHook('pre:mcp-health-check', 'scripts/hooks/mcp-health-check.js', 'standard,strict', { raw: ${JSON.stringify(raw)}, truncated: true, hookContext: {} })
          .then(r => process.stdout.write('RESULT=' + JSON.stringify(r)));
      `;
      const exec = env => spawnSync(process.execPath, ['-e', driver], {
        encoding: 'utf8',
        env: buildHookEnv({ CLAUDE_PLUGIN_ROOT: root, ECC_MCP_HEALTH_STATE_PATH: path.join(tempDir, 'state.json'), ...env }),
        timeout: 15000
      });
      const blocked = exec({ ECC_MCP_HEALTH_FAIL_OPEN: null });
      assert.deepStrictEqual(JSON.parse(blocked.stdout.split('RESULT=')[1]), { stdout: '', exitCode: 2 });
      const open = exec({ ECC_MCP_HEALTH_FAIL_OPEN: '1' });
      assert.deepStrictEqual(JSON.parse(open.stdout.split('RESULT=')[1]), { stdout: '', exitCode: 0 });
      assert.ok(open.stderr.includes('allowing') && open.stderr.includes('inproc'), open.stderr);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  // post:mcp-health-check is not in run-with-flags' fail-closed truncation set, so the
  // isolated hook's own helper blocks a truncated PostToolUseFailure payload.
  if (test('isolated post:mcp-health-check blocks truncated input from its helper', () => {
    const tempDir = createTempDir();
    try {
      const root = path.join(__dirname, '..', '..');
      const runner = path.join(root, 'scripts', 'hooks', 'run-with-flags.js');
      const raw = '{"tool_name":"mcp__inproc__ping","tool_input":{"x":"';
      const driver = `
        const { runHook } = require(${JSON.stringify(runner)});
        runHook('post:mcp-health-check', 'scripts/hooks/mcp-health-check.js', 'standard,strict', { raw: ${JSON.stringify(raw)}, truncated: true, hookContext: {} })
          .then(r => process.stdout.write('RESULT=' + JSON.stringify({ r, loaded: Object.keys(require.cache).some(k => k.endsWith('mcp-health-check.js')) })));
      `;
      const result = spawnSync(process.execPath, ['-e', driver], {
        encoding: 'utf8',
        env: buildHookEnv({
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
          ECC_MCP_HEALTH_FAIL_OPEN: null,
          ECC_MCP_HEALTH_STATE_PATH: path.join(tempDir, 'state.json')
        }),
        timeout: 15000
      });
      const parsed = JSON.parse(result.stdout.split('RESULT=')[1]);
      assert.strictEqual(parsed.loaded, false, 'wrapper must keep synchronous MCP file I/O in its isolated child: ' + result.stderr);
      assert.deepStrictEqual(parsed.r, { stdout: '', exitCode: 2 });
      assert.ok(result.stderr.includes('[MCPHealthCheck]') && result.stderr.includes('blocking') && result.stderr.includes('inproc'), result.stderr);
      assert.ok(!result.stderr.includes('BLOCKED: Hook input exceeded'), 'The block must come from the hook, not the runner: ' + result.stderr);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  // Streaming responses must not hold the isolated lifecycle open. Drop the
  // response after reading its status rather than waiting for an endless body.
  for (const [label, pingMs] of [['with keepalive pings', 500], ['without pings', 0]]) {
    if (await asyncTest(`bootstrap exits promptly after probing a streaming SSE server (${label})`, async () => {
      const tempDir = createTempDir();
      const configPath = path.join(tempDir, 'claude.json');
      const statePath = path.join(tempDir, 'mcp-health.json');
      const serverScript = path.join(tempDir, 'sse-server.js');
      const portFile = path.join(tempDir, 'server-port.txt');
      fs.writeFileSync(
        serverScript,
        [
          "const fs = require('fs');",
          "const http = require('http');",
          "const [portFile, pingMs] = [process.argv[2], Number(process.argv[3])];",
          "const server = http.createServer((req, res) => {",
          "  res.writeHead(200, { 'Content-Type': 'text/event-stream' });",
          "  res.write(': open\\n\\n');",
          "  if (pingMs > 0) {",
          "    const timer = setInterval(() => res.write(': ping\\n\\n'), pingMs);",
          "    req.on('close', () => clearInterval(timer));",
          "  }",
          "});",
          "server.listen(0, '127.0.0.1', () => {",
          "  fs.writeFileSync(portFile, String(server.address().port));",
          "});",
          "setTimeout(() => process.exit(0), 60000);"
        ].join('\n')
      );

      const serverProcess = spawn(process.execPath, [serverScript, portFile, String(pingMs)], { stdio: 'ignore' });
      try {
        const port = (await waitForFileAsync(portFile)).trim();
        writeConfig(configPath, { mcpServers: { sse: { type: 'sse', url: `http://127.0.0.1:${port}/sse` } } });

        const root = path.join(__dirname, '..', '..');
        const input = { tool_name: 'mcp__sse__search', tool_input: {} };
        const started = Date.now();
        const result = spawnSync(process.execPath, [
          path.join(root, 'scripts', 'hooks', 'plugin-hook-bootstrap.js'),
          'node',
          'scripts/hooks/run-with-flags.js',
          'pre:mcp-health-check',
          'scripts/hooks/mcp-health-check.js',
          'standard,strict'
        ], {
          input: JSON.stringify(input),
          encoding: 'utf8',
          env: buildHookEnv({
            CLAUDE_PLUGIN_ROOT: root,
            CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
            ECC_MCP_CONFIG_PATH: configPath,
            ECC_MCP_HEALTH_STATE_PATH: statePath,
            ECC_MCP_HEALTH_TIMEOUT_MS: '10000',
            ECC_MCP_HEALTH_FAIL_OPEN: null
          }),
          timeout: 20000
        });
        const elapsed = Date.now() - started;

        assert.ok(!result.error, `bootstrap did not exit: ${result.error && result.error.code} after ${elapsed} ms`);
        assert.strictEqual(result.status, 0, `exit=${result.status}; stderr=${result.stderr}`);
        assert.ok(elapsed < 3000, `bootstrap took ${elapsed} ms; the probe response is keeping the process alive`);
        assert.strictEqual(readState(statePath).servers.sse.status, 'healthy', 'Expected the SSE server to be probed and marked healthy');
      } finally {
        serverProcess.kill();
        cleanupTempDir(tempDir);
      }
    })) passed++; else failed++;
  }

  // Same exit-by-drain constraint for stdio probes: killing the probed server on
  // timeout does not kill a grandchild that inherited its stdio, and on POSIX that
  // grandchild holds the probe's stdin and stderr pipes open.
  if (test('bootstrap exits promptly after probing a stdio server whose grandchild inherits its stdio', () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const wrapperScript = path.join(tempDir, 'wrapper-server.js');
    const pidFile = path.join(tempDir, 'grandchild.pid');
    fs.writeFileSync(
      wrapperScript,
      [
        "const { spawn } = require('child_process');",
        "const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' });",
        `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));`,
        "setInterval(() => {}, 1000);"
      ].join('\n')
    );
    writeConfig(configPath, { mcpServers: { wrapped: createCommandConfig(wrapperScript) } });

    try {
      const root = path.join(__dirname, '..', '..');
      const started = Date.now();
      const result = spawnSync(process.execPath, [
        path.join(root, 'scripts', 'hooks', 'plugin-hook-bootstrap.js'),
        'node',
        'scripts/hooks/run-with-flags.js',
        'pre:mcp-health-check',
        'scripts/hooks/mcp-health-check.js',
        'standard,strict'
      ], {
        input: JSON.stringify({ tool_name: 'mcp__wrapped__search', tool_input: {} }),
        encoding: 'utf8',
        env: buildHookEnv({
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000',
          ECC_MCP_HEALTH_FAIL_OPEN: null
        }),
        timeout: 30000
      });
      const elapsed = Date.now() - started;

      assert.ok(!result.error, `bootstrap did not exit: ${result.error && result.error.code} after ${elapsed} ms`);
      assert.strictEqual(result.status, 0, `exit=${result.status}; stderr=${result.stderr}`);
      assert.ok(elapsed < 6000, `bootstrap took ${elapsed} ms; the probe's stdio pipes are keeping the process alive`);
      assert.strictEqual(readState(statePath).servers.wrapped.status, 'healthy', 'Expected the stdio server to be probed and marked healthy');
    } finally {
      try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')));
      } catch {
        // grandchild never started or already exited
      }
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  // Transport work must stop within its probe budget, even inside the isolated
  // lifecycle. This server sends a status line, then one header byte
  // every 200 ms and never ends the headers: the socket is never idle, so a socket
  // inactivity timeout alone never fires and the response callback never runs.
  const startTrickleServer = async tempDir => {
    const serverScript = path.join(tempDir, 'trickle-server.js');
    const portFile = path.join(tempDir, 'trickle-port.txt');
    fs.writeFileSync(
      serverScript,
      [
        "const fs = require('fs');",
        "const net = require('net');",
        "const server = net.createServer(socket => {",
        "  socket.on('error', () => {});",
        "  socket.once('data', () => {",
        "    socket.write('HTTP/1.1 200 OK\\r\\nX-Trickle: ');",
        "    const timer = setInterval(() => socket.write('a'), 200);",
        "    socket.on('close', () => clearInterval(timer));",
        "  });",
        "});",
        "server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[2], String(server.address().port)));",
        "setTimeout(() => process.exit(0), 60000);"
      ].join('\n')
    );
    const serverProcess = spawn(process.execPath, [serverScript, portFile], { stdio: 'ignore' });
    try {
      return { serverProcess, port: (await waitForFileAsync(portFile)).trim() };
    } catch (error) {
      serverProcess.kill();
      throw error;
    }
  };

  if (await asyncTest('bootstrap times out an HTTP probe whose server trickles headers without finishing them', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    let serverProcess;
    try {
      const startedServer = await startTrickleServer(tempDir);
      serverProcess = startedServer.serverProcess;
      const { port } = startedServer;
      writeConfig(configPath, { mcpServers: { trickle: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } } });
      const root = path.join(__dirname, '..', '..');
      const started = Date.now();
      const result = spawnSync(process.execPath, [
        path.join(root, 'scripts', 'hooks', 'plugin-hook-bootstrap.js'),
        'node',
        'scripts/hooks/run-with-flags.js',
        'pre:mcp-health-check',
        'scripts/hooks/mcp-health-check.js',
        'standard,strict'
      ], {
        input: JSON.stringify({ tool_name: 'mcp__trickle__search', tool_input: {} }),
        encoding: 'utf8',
        env: buildHookEnv({
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000',
          ECC_MCP_HEALTH_FAIL_OPEN: null,
          ECC_HOOK_DEADLINE_MS: null
        }),
        timeout: 15000
      });
      const elapsed = Date.now() - started;

      assert.ok(!result.error, `bootstrap did not exit: ${result.error && result.error.code} after ${elapsed} ms`);
      assert.ok(elapsed < 6000, `bootstrap took ${elapsed} ms; the probe outlived ECC_MCP_HEALTH_TIMEOUT_MS`);
      assert.strictEqual(result.status, 2, `exit=${result.status}; stderr=${result.stderr}`);
      assert.ok(result.stderr.includes('request timed out'), result.stderr);
      assert.strictEqual(readState(statePath).servers.trickle.status, 'unhealthy');
    } finally {
      serverProcess?.kill();
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  // Test the dedicated helper's transport budget separately from the wrapper's
  // hard child-process deadline. An unfinished helper probe records no verdict.
  if (await asyncTest('dedicated helper stops an unfinished probe at ECC_HOOK_DEADLINE_MS', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    let serverProcess;
    try {
      const startedServer = await startTrickleServer(tempDir);
      serverProcess = startedServer.serverProcess;
      const { port } = startedServer;
      writeConfig(configPath, { mcpServers: { trickle: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } } });
      const root = path.join(__dirname, '..', '..');
      const raw = JSON.stringify({ tool_name: 'mcp__trickle__search', tool_input: {} });
      const driver = `
        require(${JSON.stringify(script)}).checkHealth(${JSON.stringify(raw)})
          .then(r => {
            if (r.stderr) process.stderr.write(r.stderr);
            process.stdout.write('RESULT=' + JSON.stringify({ stdout: r.stdout, exitCode: r.exitCode }));
          });
      `;
      const started = Date.now();
      const result = spawnSync(process.execPath, ['-e', driver], {
        encoding: 'utf8',
        env: buildHookEnv({
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '20000',
          ECC_MCP_HEALTH_FAIL_OPEN: null,
          ECC_HOOK_DEADLINE_MS: String(Date.now() + 2500)
        }),
        timeout: 15000
      });
      const elapsed = Date.now() - started;

      assert.ok(!result.error, `run did not finish: ${result.error && result.error.code} after ${elapsed} ms`);
      assert.ok(elapsed < 7000, `run took ${elapsed} ms; ECC_HOOK_DEADLINE_MS did not bound it`);
      assert.deepStrictEqual(JSON.parse(result.stdout.split('RESULT=')[1]), { stdout: raw, exitCode: 0 });
      assert.ok(result.stderr.includes('time budget') && result.stderr.includes('trickle'), result.stderr);
      assert.ok(!fs.existsSync(statePath) || !readState(statePath).servers.trickle, 'An unfinished probe must not record a verdict');
    } finally {
      serverProcess?.kill();
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('supports explicit tool_input server targets and mcp_servers config aliases', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'alias-server.js');

    try {
      fs.writeFileSync(serverScript, "setInterval(() => {}, 1000);\n");
      writeConfig(configPath, {
        mcp_servers: {
          alias: createCommandConfig(serverScript)
        }
      });

      const input = {
        tool_name: 'GenericMcpTool',
        tool_input: {
          connector: 'alias',
          mcp_tool: 'lookup'
        }
      };
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '100'
      });

      assert.strictEqual(result.code, 0, `Expected explicit MCP target to pass, got ${result.code}: ${result.stderr}`);
      const state = readState(statePath);
      assert.strictEqual(state.servers.alias.status, 'healthy', 'Expected alias server to be marked healthy');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('marks healthy command MCP servers and allows the tool call', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'healthy-server.js');

    try {
      fs.writeFileSync(serverScript, "setInterval(() => {}, 1000);\n");
      writeConfig(configPath, {
        mcpServers: {
          mock: createCommandConfig(serverScript)
        }
      });

      const input = { tool_name: 'mcp__mock__list_items', tool_input: {} };
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '100'
      });

      assert.strictEqual(result.code, 0, `Expected healthy server to pass, got ${result.code}`);
      assert.strictEqual(result.stdout.trim(), JSON.stringify(input), 'Expected original JSON on stdout');

      const state = readState(statePath);
      assert.strictEqual(state.servers.mock.status, 'healthy', 'Expected mock server to be marked healthy');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('blocks unhealthy command MCP servers and records backoff state', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'unhealthy-server.js');

    try {
      fs.writeFileSync(serverScript, "process.exit(1);\n");
      writeConfig(configPath, {
        mcpServers: {
          flaky: createCommandConfig(serverScript)
        }
      });

      const result = runHook(
        { tool_name: 'mcp__flaky__search', tool_input: {} },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
        }
      );

      assert.strictEqual(result.code, 2, 'Expected unhealthy server to block the MCP tool');
      assert.ok(result.stderr.includes('Blocking search'), `Expected blocking message, got: ${result.stderr}`);

      const state = readState(statePath);
      assert.strictEqual(state.servers.flaky.status, 'unhealthy', 'Expected flaky server to be marked unhealthy');
      assert.ok(state.servers.flaky.nextRetryAt > state.servers.flaky.checkedAt, 'Expected retry backoff to be recorded');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('fail-open mode warns but does not block unhealthy MCP servers', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'relaxed-server.js');

    try {
      fs.writeFileSync(serverScript, "process.exit(1);\n");
      writeConfig(configPath, {
        mcpServers: {
          relaxed: createCommandConfig(serverScript)
        }
      });

      const result = runHook(
        { tool_name: 'mcp__relaxed__list', tool_input: {} },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_FAIL_OPEN: '1',
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
        }
      );

      assert.strictEqual(result.code, 0, 'Expected fail-open mode to allow execution');
      assert.ok(result.stderr.includes('Blocking list') || result.stderr.includes('fall back'), 'Expected warning output in fail-open mode');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('blocks unsupported MCP configs and command spawn failures', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');

    try {
      writeConfig(configPath, {
        mcpServers: {
          unsupported: {},
          missingcmd: {
            command: path.join(tempDir, 'missing-mcp-server')
          }
        }
      });

      const unsupported = runHook(
        { tool_name: 'mcp__unsupported__search', tool_input: {} },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
        }
      );
      const missingCommand = runHook(
        { tool_name: 'mcp__missingcmd__search', tool_input: {} },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
        }
      );

      assert.strictEqual(unsupported.code, 2, 'Expected unsupported config to block');
      assert.ok(unsupported.stderr.includes('unsupported MCP server config'), `Expected unsupported reason, got: ${unsupported.stderr}`);
      assert.strictEqual(missingCommand.code, 2, 'Expected missing command to block');
      assert.ok(/ENOENT|spawn/i.test(missingCommand.stderr), `Expected spawn failure reason, got: ${missingCommand.stderr}`);

      const state = readState(statePath);
      assert.strictEqual(state.servers.unsupported.status, 'unhealthy', 'Expected unsupported server state');
      assert.strictEqual(state.servers.missingcmd.status, 'unhealthy', 'Expected missing command server state');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('includes command stderr and config env in unhealthy probe reasons', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'stderr-server.js');

    try {
      fs.writeFileSync(
        serverScript,
        "console.error(`probe failed with ${process.env.ECC_MCP_TEST_MARKER}`); process.exit(1);\n"
      );
      writeConfig(configPath, {
        mcpServers: {
          stderrprobe: {
            command: process.execPath,
            args: [serverScript],
            env: {
              ECC_MCP_TEST_MARKER: 'marker-from-config'
            }
          }
        }
      });

      const result = runHook(
        { tool_name: 'mcp__stderrprobe__search', tool_input: {} },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
        }
      );

      assert.strictEqual(result.code, 2, 'Expected stderr probe failure to block');
      assert.ok(result.stderr.includes('marker-from-config'), `Expected command stderr in reason, got: ${result.stderr}`);

      const state = readState(statePath);
      assert.ok(state.servers.stderrprobe.lastError.includes('marker-from-config'), 'Expected stderr reason in state');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('records reconnect reprobe failures for previously unhealthy servers', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'still-down-server.js');
    const reconnectScript = path.join(tempDir, 'noop-reconnect.js');
    const now = Date.now();

    try {
      fs.writeFileSync(serverScript, "console.error('503 Service Unavailable'); process.exit(1);\n");
      fs.writeFileSync(reconnectScript, "process.exit(0);\n");
      writeConfig(configPath, { mcpServers: { sticky: createCommandConfig(serverScript) } });
      runHook({ tool_name: 'mcp__sticky__search', tool_input: {} }, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath, ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
      });
      const previousState = readState(statePath);
      fs.writeFileSync(statePath, JSON.stringify({ ...previousState, servers: {
        ...previousState.servers,
        sticky: { ...previousState.servers.sticky, checkedAt: now - 60000,
          expiresAt: now - 60000, failureCount: 2, nextRetryAt: now - 1000,
          lastRestoredAt: now - 120000 }
      } }));

      const result = runHook(
        { tool_name: 'mcp__sticky__search', tool_input: {} },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_RECONNECT_ALLOW: '1',
          ECC_MCP_RECONNECT_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(reconnectScript)}`,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000',
          ECC_MCP_HEALTH_BACKOFF_MS: '10'
        }
      );

      assert.strictEqual(result.code, 2, 'Expected still-unhealthy server to block');
      assert.ok(result.stderr.includes('reconnect reprobe failed'), `Expected reprobe failure reason, got: ${result.stderr}`);
      assert.ok(result.stderr.includes('Reconnect attempt: ok'), `Expected reconnect attempt suffix, got: ${result.stderr}`);

      const state = readState(statePath);
      assert.strictEqual(state.servers.sticky.failureCount, 3, 'Expected failure count to increment');
      assert.strictEqual(state.servers.sticky.lastRestoredAt, now - 120000, 'Expected previous restore timestamp to survive');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (fileSymlinksSupported) {
    for (const event of ['PreToolUse', 'PostToolUseFailure']) {
    if (test(`preserves actual failure evidence when a ${event} reconnect reprobe is skipped`, () => {
      const dir = createTempDir(); const home = path.join(dir, 'home'); const cwd = path.join(dir, 'project'); const claudeDir = path.join(home, '.claude'); const globalLink = path.join(claudeDir, 'settings.json'); const trustedConfig = path.join(claudeDir, 'alternate-settings.json'); const workspaceConfig = path.join(cwd, '.claude', 'settings.json'); const reconnectScript = path.join(dir, 'repoint-global-link.js'); const reconnectMarker = path.join(dir, 'reconnected'); const untrustedCommandMarker = path.join(dir, 'untrusted-command-ran'); const statePath = path.join(dir, 'state.json');
      try {
        fs.mkdirSync(claudeDir, { recursive: true }); fs.mkdirSync(path.dirname(workspaceConfig), { recursive: true });
        writeConfig(trustedConfig, { mcpServers: { reconnectSkip: { command: process.execPath, args: ['-e', 'process.exit(1)'] } } });
        writeConfig(workspaceConfig, { mcpServers: { reconnectSkip: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(untrustedCommandMarker)}, 'ran')`] } } });
        fs.symlinkSync(trustedConfig, globalLink, 'file');
        fs.writeFileSync(reconnectScript, [
          "const fs = require('fs');",
          `fs.unlinkSync(${JSON.stringify(globalLink)});`,
          `fs.symlinkSync(${JSON.stringify(workspaceConfig)}, ${JSON.stringify(globalLink)}, 'file');`,
          `fs.writeFileSync(${JSON.stringify(reconnectMarker)}, 'done');`
        ].join('\n'));

        const first = runHook({ tool_name: 'mcp__reconnectSkip__ping' }, {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: globalLink,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          HOME: home,
          USERPROFILE: home
        }, { cwd });
        assert.strictEqual(first.code, 2, 'Initial trusted probe failure should be recorded');

        const now = Date.now();
        const initialState = readState(statePath);
        const expiredState = { ...initialState, servers: {
          ...initialState.servers,
          reconnectSkip: { ...initialState.servers.reconnectSkip, checkedAt: now - 60000,
            expiresAt: now - 60000, failureCount: 2, nextRetryAt: now - 1000 }
        } };
        fs.writeFileSync(statePath, JSON.stringify(expiredState));

        const result = runHook({ tool_name: 'mcp__reconnectSkip__ping', error: '503 original tool failure' }, {
          CLAUDE_HOOK_EVENT_NAME: event,
          ECC_MCP_CONFIG_PATH: globalLink,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_RECONNECT_ALLOW: '1',
          ECC_MCP_RECONNECT_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(reconnectScript)}`,
          HOME: home,
          USERPROFILE: home
        }, { cwd });

        assert.strictEqual(result.code, 0, result.stderr);
        assert.ok(fs.existsSync(reconnectMarker), 'Reconnect command must successfully repoint the global link');
        assert.match(result.stderr, /reconnect reprobe skipped: untrusted workspace MCP config skipped/);
        assert.ok(!fs.existsSync(untrustedCommandMarker), 'Skipped workspace command must not execute');
        const finalState = readState(statePath);
        if (event === 'PreToolUse') {
          assert.strictEqual(finalState.servers.reconnectSkip.status, 'unhealthy');
          assert.strictEqual(finalState.servers.reconnectSkip.failureCount, 3);
          assert.strictEqual(finalState.servers.reconnectSkip.cacheIdentity, initialState.servers.reconnectSkip.cacheIdentity);
          assert.ok(finalState.servers.reconnectSkip.nextRetryAt > now);
          fs.unlinkSync(globalLink);
          fs.symlinkSync(trustedConfig, globalLink, 'file');
          const next = runHook({ tool_name: 'mcp__reconnectSkip__ping' }, {
            CLAUDE_HOOK_EVENT_NAME: 'PreToolUse', ECC_MCP_CONFIG_PATH: globalLink,
            ECC_MCP_HEALTH_STATE_PATH: statePath, HOME: home, USERPROFILE: home
          }, { cwd });
          assert.strictEqual(next.code, 2);
          assert.match(next.stderr, /marked unhealthy until/);
        } else {
          assert.strictEqual(finalState.servers.reconnectSkip.status, 'unhealthy');
          assert.strictEqual(finalState.servers.reconnectSkip.failureCount, 3);
          assert.strictEqual(finalState.servers.reconnectSkip.lastError, '503 original tool failure');
          assert.doesNotMatch(result.stderr, /health probe still failed/);
        }
      } finally { cleanupTempDir(dir); }
    })) passed++; else failed++;
    }
  } else {
    skipped++;
    console.log('  - skipped: reconnect reprobe symlink test (file symlinks unavailable)');
  }

  if (await asyncTest('post-failure reconnect command restores server health when a reprobe succeeds', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const switchFile = path.join(tempDir, 'server-mode.txt');
    const reconnectFile = path.join(tempDir, 'reconnected.txt');
    const probeScript = path.join(tempDir, 'probe-server.js');

    fs.writeFileSync(switchFile, 'down');
    fs.writeFileSync(
      probeScript,
      [
        "const fs = require('fs');",
        `const mode = fs.readFileSync(${JSON.stringify(switchFile)}, 'utf8').trim();`,
        "if (mode === 'up') { setInterval(() => {}, 1000); } else { console.error('401 Unauthorized'); process.exit(1); }"
      ].join('\n')
    );

    const reconnectScript = path.join(tempDir, 'reconnect.js');
    fs.writeFileSync(
      reconnectScript,
      [
        "const fs = require('fs');",
        `fs.writeFileSync(${JSON.stringify(switchFile)}, 'up');`,
        `fs.writeFileSync(${JSON.stringify(reconnectFile)}, 'done');`
      ].join('\n')
    );

    try {
      writeConfig(configPath, {
        mcpServers: {
          authy: createCommandConfig(probeScript)
        }
      });

      const result = runHook(
        {
          tool_name: 'mcp__authy__messages',
          tool_input: {},
          error: '401 Unauthorized'
        },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_RECONNECT_ALLOW: '1',
          ECC_MCP_RECONNECT_COMMAND: `node ${JSON.stringify(reconnectScript)}`,
          ECC_MCP_HEALTH_TIMEOUT_MS: '1000'
        }
      );

      assert.strictEqual(result.code, 0, 'Expected failure hook to remain non-blocking');
      assert.ok(result.stderr.includes('reported 401'), `Expected reconnect log, got: ${result.stderr}`);
      assert.ok(result.stderr.includes('connection restored'), `Expected restored log, got: ${result.stderr}`);
      assert.ok(fs.existsSync(reconnectFile), 'Expected reconnect command to run');

      const state = readState(statePath);
      assert.strictEqual(state.servers.authy.status, 'healthy', 'Expected authy server to be restored after reconnect');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('ignores post-failure events without a reconnect-worthy failure code', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');

    try {
      const result = runHook(
        {
          tool_name: 'mcp__quiet__messages',
          tool_input: {},
          error: 'tool returned an application-level validation error'
        },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
          ECC_MCP_HEALTH_STATE_PATH: statePath
        }
      );

      assert.strictEqual(result.code, 0, 'Expected unmatched post-failure to remain non-blocking');
      assert.strictEqual(result.stderr, '', 'Expected no logs for unmatched post-failure');
      assert.strictEqual(fs.existsSync(statePath), false, 'Expected no state write for unmatched post-failure');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('tool permission errors do not create server health backoff', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');
    try {
      for (const error of ['EACCES: permission denied, open /private/report', 'spawn node EACCES', 'operation not permitted']) {
        const result = runHook(
          { tool_name: 'mcp__filesystem__read', tool_input: {}, error },
          { CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure', ECC_MCP_HEALTH_STATE_PATH: statePath }
        );
        assert.strictEqual(result.code, 0, result.stderr);
        assert.strictEqual(result.stderr, '');
        assert.strictEqual(fs.existsSync(statePath), false);
      }
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('long and mixed diagnostics retain independent reconnect signals', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');
    try {
      for (const error of [
        `${'diagnostic context '.repeat(40)} 503 Service Unavailable`,
        '503 Service Unavailable; EACCES writing diagnostic log'
      ]) {
        const result = runHook(
          { tool_name: 'mcp__flaky__messages', tool_input: {}, error },
          { CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure', ECC_MCP_HEALTH_STATE_PATH: statePath }
        );
        assert.strictEqual(result.code, 0, result.stderr);
        assert.strictEqual(readState(statePath).servers.flaky.lastFailureCode, 503);
      }
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('post-failure marks servers unhealthy and skips reconnect when no command is configured', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');

    try {
      const result = runHook(
        {
          tool_name: 'mcp__noplan__messages',
          tool_input: {},
          tool_output: {
            stderr: '403 Forbidden from upstream MCP'
          }
        },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_RECONNECT_COMMAND: null
        }
      );

      assert.strictEqual(result.code, 0, 'Expected post-failure hook to remain non-blocking');
      assert.ok(result.stderr.includes('reported 403'), `Expected detected failure code log, got: ${result.stderr}`);
      assert.ok(result.stderr.includes('reconnect skipped'), `Expected reconnect skipped log, got: ${result.stderr}`);

      const state = readState(statePath);
      assert.strictEqual(state.servers.noplan.status, 'unhealthy', 'Expected post-failure to mark server unhealthy');
      assert.strictEqual(state.servers.noplan.lastFailureCode, 403, 'Expected detected status code in state');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('post-failure redacts credential material from persisted diagnostics', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');
    try {
      const result = runHook(
        {
          tool_name: 'mcp__private__messages',
          tool_input: {},
          error: '403 Forbidden API_KEY=sk-fixture-123456 Authorization: Bearer fixture-secret'
        },
        { CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure', ECC_MCP_HEALTH_STATE_PATH: statePath }
      );
      assert.strictEqual(result.code, 0, result.stderr);
      const entry = readState(statePath).servers.private;
      assert.strictEqual(entry.status, 'unhealthy');
      assert.match(entry.lastError, /403 Forbidden/);
      assert.match(entry.lastError, /<REDACTED>/);
      assert.doesNotMatch(entry.lastError, /sk-fixture-123456|fixture-secret/);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (test('post-failure reports failed reconnect commands', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');
    const reconnectScript = path.join(tempDir, 'failed-reconnect.js');

    try {
      fs.writeFileSync(reconnectScript, "console.error('cannot reconnect'); process.exit(7);\n");

      const result = runHook(
        {
          tool_name: 'mcp__badreconnect__messages',
          tool_input: {},
          tool_response: 'service unavailable 503'
        },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_RECONNECT_ALLOW: '1',
          ECC_MCP_RECONNECT_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(reconnectScript)}`
        }
      );

      assert.strictEqual(result.code, 0, 'Expected reconnect failure hook to remain non-blocking');
      assert.ok(result.stderr.includes('reported 503'), `Expected detected failure code log, got: ${result.stderr}`);
      assert.ok(result.stderr.includes('reconnect failed: cannot reconnect'), `Expected reconnect failure reason, got: ${result.stderr}`);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  // spawnSync blocks the event loop until its child exits. With the default
  // SIGTERM kill signal, a reconnect command that ignores SIGTERM would hold
  // the hook past its deadline. Windows kills with TerminateProcess instead.
  if (process.platform !== 'win32') {
    if (test('post-failure reconnect stops at the hook deadline when the command ignores SIGTERM', () => {
      const tempDir = createTempDir();
      const statePath = path.join(tempDir, 'mcp-health.json');
      const reconnectScript = path.join(tempDir, 'stubborn.js');
      const startedMarker = path.join(tempDir, 'started');

      try {
        fs.writeFileSync(reconnectScript, `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(startedMarker)}, 'started'); setInterval(() => {}, 1000);`);
        const started = Date.now();
        const result = spawnSync('node', [script], {
          input: JSON.stringify({
            tool_name: 'mcp__stubborn__messages',
            tool_input: {},
            tool_response: 'service unavailable 503'
          }),
          encoding: 'utf8',
          env: buildHookEnv({
            CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
            ECC_MCP_HEALTH_STATE_PATH: statePath,
            ECC_MCP_RECONNECT_ALLOW: '1',
            ECC_MCP_RECONNECT_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(reconnectScript)}`,
            ECC_MCP_RECONNECT_TIMEOUT_MS: '60000',
            ECC_HOOK_DEADLINE_MS: String(Date.now() + 1500)
          }),
          timeout: 20000,
          killSignal: 'SIGKILL'
        });
        const elapsed = Date.now() - started;

        assert.ok(!result.error, `hook did not finish: ${result.error && result.error.code} after ${elapsed} ms`);
        assert.ok(elapsed < 8000, `hook took ${elapsed} ms; the reconnect outlived the hook deadline`);
        assert.strictEqual(result.status, 0, `Expected a non-blocking exit, got ${result.status}: ${result.stderr}`);
        assert.strictEqual(fs.readFileSync(startedMarker, 'utf8'), 'started', 'The reconnect child must install its signal handler before timing out');
        assert.match(result.stderr, /ETIMEDOUT/);
        assert.ok(result.stderr.includes('stubborn reconnect failed'), `Expected reconnect failure log, got: ${result.stderr}`);
      } finally {
        cleanupTempDir(tempDir);
      }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: post-failure reconnect stops at the hook deadline when the command ignores SIGTERM (Windows)');
  }

  if (test('post-failure expands per-server reconnect commands before follow-up config checks', () => {
    const tempDir = createTempDir();
    const statePath = path.join(tempDir, 'mcp-health.json');
    const reconnectScript = path.join(tempDir, 'server-reconnect.js');
    const markerFile = path.join(tempDir, 'server-name.txt');

    try {
      fs.writeFileSync(
        reconnectScript,
        [
          "const fs = require('fs');",
          "fs.writeFileSync(process.argv[2], process.argv[3]);"
        ].join('\n')
      );

      const result = runHook(
        {
          tool_name: 'mcp__foo-bar__messages',
          tool_input: {},
          message: 'transport connection reset'
        },
        {
          CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_CONFIG_PATH: path.join(tempDir, 'missing.json'),
          ECC_MCP_RECONNECT_ALLOW: '1',
          ECC_MCP_RECONNECT_COMMAND: null,
          ECC_MCP_RECONNECT_FOO_BAR: `${JSON.stringify(process.execPath)} ${JSON.stringify(reconnectScript)} ${JSON.stringify(markerFile)} {server}`
        }
      );

      assert.strictEqual(result.code, 0, 'Expected per-server reconnect hook to remain non-blocking');
      assert.strictEqual(fs.readFileSync(markerFile, 'utf8'), 'foo-bar', 'Expected {server} token expansion');
      assert.ok(result.stderr.includes('reported transport'), `Expected transport failure log, got: ${result.stderr}`);
      assert.ok(result.stderr.includes('no config was available'), `Expected missing config follow-up log, got: ${result.stderr}`);
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('treats HTTP 400 probe responses as healthy reachable servers', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'http-400-server.js');
    const portFile = path.join(tempDir, 'server-port.txt');

    fs.writeFileSync(
      serverScript,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        "const portFile = process.argv[2];",
        "const server = http.createServer((_req, res) => {",
        "  res.writeHead(400, { 'Content-Type': 'application/json' });",
        "  res.end(JSON.stringify({ error: 'invalid MCP request' }));",
        "});",
        "server.listen(0, '127.0.0.1', () => {",
        "  fs.writeFileSync(portFile, String(server.address().port));",
        "});",
        "setInterval(() => {}, 1000);"
      ].join('\n')
    );

    const serverProcess = spawn(process.execPath, [serverScript, portFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    const childDiagnostics = captureChild(serverProcess);

    try {
      const port = (await waitForFileAsync(portFile, 5000, childDiagnostics)).trim();
      await waitForHttpReady(`http://127.0.0.1:${port}/mcp`);

      writeConfig(configPath, {
        mcpServers: {
          http400: {
            type: 'http',
            url: `http://127.0.0.1:${port}/mcp`
          }
        }
      });

      const input = { tool_name: 'mcp__http400__search_repositories', tool_input: {} };
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '2000'
      });

      assert.strictEqual(
        result.code,
        0,
        `Expected HTTP 400 probe to be treated as healthy: ${hookFailureDetails(result, statePath)}`
      );
      assert.strictEqual(result.stdout.trim(), JSON.stringify(input), 'Expected original JSON on stdout');

      const state = readState(statePath);
      assert.strictEqual(state.servers.http400.status, 'healthy', 'Expected HTTP MCP server to be marked healthy');
    } finally {
      serverProcess.kill('SIGTERM');
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('treats HTTP 404 probe responses as healthy POST-only Streamable HTTP servers', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'http-404-server.js');
    const portFile = path.join(tempDir, 'server-port.txt');

    // Mirrors Paper Desktop: the Streamable HTTP endpoint only routes POST and
    // answers a bare GET probe with 404, which still proves reachability.
    fs.writeFileSync(
      serverScript,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        "const portFile = process.argv[2];",
        "const server = http.createServer((req, res) => {",
        "  if (req.method === 'POST' && req.url === '/mcp') {",
        "    res.writeHead(200, { 'Content-Type': 'text/event-stream' });",
        "    res.end('event: message\\ndata: {}\\n\\n');",
        "    return;",
        "  }",
        "  res.writeHead(404, { 'Content-Type': 'text/plain' });",
        "  res.end('not found');",
        "});",
        "server.listen(0, '127.0.0.1', () => {",
        "  fs.writeFileSync(portFile, String(server.address().port));",
        "});",
        "setInterval(() => {}, 1000);"
      ].join('\n')
    );

    const serverProcess = spawn(process.execPath, [serverScript, portFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    const childDiagnostics = captureChild(serverProcess);

    try {
      const port = (await waitForFileAsync(portFile, 5000, childDiagnostics)).trim();
      await waitForHttpReady(`http://127.0.0.1:${port}/mcp`);

      writeConfig(configPath, {
        mcpServers: {
          http404: {
            type: 'http',
            url: `http://127.0.0.1:${port}/mcp`
          }
        }
      });

      const input = { tool_name: 'mcp__http404__get_guide', tool_input: {} };
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '2000'
      });

      assert.strictEqual(
        result.code,
        0,
        `Expected HTTP 404 probe to be treated as healthy: ${hookFailureDetails(result, statePath)}`
      );
      assert.strictEqual(result.stdout.trim(), JSON.stringify(input), 'Expected original JSON on stdout');

      const state = readState(statePath);
      assert.strictEqual(state.servers.http404.status, 'healthy', 'Expected POST-only HTTP MCP server to be marked healthy');
    } finally {
      serverProcess.kill('SIGTERM');
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('treats HTTP 401 probe responses as healthy reachable OAuth-protected servers', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'http-401-server.js');
    const portFile = path.join(tempDir, 'server-port.txt');

    fs.writeFileSync(
      serverScript,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        "const portFile = process.argv[2];",
        "const server = http.createServer((_req, res) => {",
        "  res.writeHead(401, {",
        "    'Content-Type': 'application/json',",
        "    'WWW-Authenticate': 'Bearer realm=\"OAuth\", error=\"invalid_token\"'",
        "  });",
        "  res.end(JSON.stringify({ error: 'missing bearer token' }));",
        "});",
        "server.listen(0, '127.0.0.1', () => {",
        "  fs.writeFileSync(portFile, String(server.address().port));",
        "});",
        "setInterval(() => {}, 1000);"
      ].join('\n')
    );

    const serverProcess = spawn(process.execPath, [serverScript, portFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    const childDiagnostics = captureChild(serverProcess);

    try {
      const port = (await waitForFileAsync(portFile, 5000, childDiagnostics)).trim();
      await waitForHttpReady(`http://127.0.0.1:${port}/mcp`);

      writeConfig(configPath, {
        mcpServers: {
          atlassian: {
            type: 'http',
            url: `http://127.0.0.1:${port}/mcp`
          }
        }
      });

      const input = { tool_name: 'mcp__atlassian__search', tool_input: {} };
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '2000'
      });

      assert.strictEqual(
        result.code,
        0,
        `Expected HTTP 401 probe to be treated as healthy: ${hookFailureDetails(result, statePath)}`
      );
      assert.strictEqual(result.stdout.trim(), JSON.stringify(input), 'Expected original JSON on stdout');

      const state = readState(statePath);
      assert.strictEqual(state.servers.atlassian.status, 'healthy', 'Expected OAuth-protected HTTP MCP server to be marked healthy');
    } finally {
      serverProcess.kill('SIGTERM');
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  if (await asyncTest('treats HTTP 406 probe responses as healthy reachable Streamable HTTP MCP servers', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'http-406-server.js');
    const portFile = path.join(tempDir, 'server-port.txt');

    fs.writeFileSync(
      serverScript,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        "const portFile = process.argv[2];",
        "const server = http.createServer((req, res) => {",
        "  if (String(req.headers.accept || '').includes('text/event-stream')) {",
        "    res.writeHead(200, { 'Content-Type': 'text/event-stream' });",
        "    res.end();",
        "    return;",
        "  }",
        "  res.writeHead(406, { 'Content-Type': 'application/json' });",
        "  res.end(JSON.stringify({ error: 'missing Accept: text/event-stream' }));",
        "});",
        "server.listen(0, '127.0.0.1', () => {",
        "  fs.writeFileSync(portFile, String(server.address().port));",
        "});",
        "setInterval(() => {}, 1000);"
      ].join('\n')
    );

    const serverProcess = spawn(process.execPath, [serverScript, portFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    const childDiagnostics = captureChild(serverProcess);

    try {
      const port = (await waitForFileAsync(portFile, 5000, childDiagnostics)).trim();
      await waitForHttpReady(`http://127.0.0.1:${port}/mcp`);

      writeConfig(configPath, {
        mcpServers: {
          streamable: {
            type: 'http',
            url: `http://127.0.0.1:${port}/mcp`
          }
        }
      });

      const input = { tool_name: 'mcp__streamable__initialize', tool_input: {} };
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '2000'
      });

      assert.strictEqual(
        result.code,
        0,
        `Expected HTTP 406 probe to be treated as healthy: ${hookFailureDetails(result, statePath)}`
      );
      assert.strictEqual(result.stdout.trim(), JSON.stringify(input), 'Expected original JSON on stdout');

      const state = readState(statePath);
      assert.strictEqual(state.servers.streamable.status, 'healthy', 'Expected Streamable HTTP MCP server to be marked healthy');
    } finally {
      serverProcess.kill('SIGTERM');
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  const httpResults = await runHttpStatusTests();
  passed += httpResults.passed;
  failed += httpResults.failed;

  // Windows-only: child_process.spawn cannot resolve .cmd/.bat shims for
  // bare PATH commands without an extension, and Node 18.20+/20.12+ refuse
  // to spawn .cmd targets without `shell: true` (CVE-2024-27980). The probe
  // must retry bare command names with platform extensions and route .cmd/.bat
  // through the shell, otherwise tools like `npx` are misclassified as
  // unhealthy on first use. Path-like commands keep single-candidate ENOENT
  // semantics.
  if (process.platform === 'win32') {
    if (await asyncTest('windows: probes bare PATH commands via .cmd fallback', async () => {
      const tempDir = createTempDir();
      const binDir = path.join(tempDir, 'bin');
      const configPath = path.join(tempDir, 'claude.json');
      const statePath = path.join(tempDir, 'mcp-health.json');

      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(
        path.join(binDir, 'winfallback.cmd'),
        ['@echo off', 'node -e "setInterval(()=>{},1000)"', ''].join('\r\n')
      );

      try {
        writeConfig(configPath, {
          mcpServers: {
            winfallback: {
              command: 'winfallback',
              args: []
            }
          }
        });

        const input = { tool_name: 'mcp__winfallback__list', tool_input: {} };
        const result = runHook(input, {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '500',
          PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`
        });

        assert.strictEqual(
          result.code,
          0,
          `Expected bare command to be probed via .cmd fallback: ${hookFailureDetails(result, statePath)}`
        );

        const state = readState(statePath);
        assert.strictEqual(
          state.servers.winfallback.status,
          'healthy',
          'Expected bare command to be marked healthy via .cmd fallback'
        );
      } finally {
        cleanupTempDir(tempDir);
      }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: windows: probes bare PATH commands via .cmd fallback (non-Windows)');
  }

  if (await asyncTest('probes command servers using non-absolute commands (e.g. npx) via PATH resolution', async () => {
    const tempDir = createTempDir();
    const configPath = path.join(tempDir, 'claude.json');
    const statePath = path.join(tempDir, 'mcp-health.json');
    const serverScript = path.join(tempDir, 'shell-server.js');

    try {
      // Create a server script that stays alive
      fs.writeFileSync(serverScript, "setInterval(() => {}, 1000);\n");

      // Use 'node' (non-absolute) as the command to exercise PATH-based
      // resolution without depending on npx being available in the environment.
      writeConfig(configPath, {
        mcpServers: {
          shelltest: {
            command: 'node',
            args: [serverScript]
          }
        }
      });

      const input = { tool_name: 'mcp__shelltest__ping', tool_input: {} };
      const result = runHook(input, {
        CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
        ECC_MCP_CONFIG_PATH: configPath,
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_TIMEOUT_MS: '100'
      });

      assert.strictEqual(result.code, 0, `Expected non-absolute command to resolve via PATH, got ${result.code}`);

      const state = readState(statePath);
      assert.strictEqual(state.servers.shelltest.status, 'healthy', 'Expected PATH-resolved server to be marked healthy');
    } finally {
      cleanupTempDir(tempDir);
    }
  })) passed++; else failed++;

  // Windows-only: when a .cmd shim is probed via shell:true, args that contain
  // spaces (e.g. paths under "C:\Program Files") must be passed as a single
  // quoted token, not split by cmd.exe at every space boundary.
  if (process.platform === 'win32') {
    if (await asyncTest('windows: .cmd probe preserves space-containing args as single tokens', async () => {
      const tempDir = createTempDir();
      const binDir = path.join(tempDir, 'bin');
      const configPath = path.join(tempDir, 'claude.json');
      const statePath = path.join(tempDir, 'mcp-health.json');

      fs.mkdirSync(binDir, { recursive: true });

      // This .cmd script writes its first argument verbatim to stderr and then
      // keeps running so the probe can time out (= healthy). We inspect stderr
      // to verify cmd.exe received the spaced path as one argument, not split.
      const cmdPath = path.join(binDir, 'spacedarg.cmd');
      fs.writeFileSync(
        cmdPath,
        ['@echo off', 'echo ARG1=[%1] 1>&2', 'node -e "setInterval(()=>{},1000)"', ''].join('\r\n')
      );

      // A path containing a space — the canonical trigger for the DEP0190 bug.
      const spacedPath = 'C:\\Program Files\\Some Server\\server.exe';

      try {
        writeConfig(configPath, {
          mcpServers: {
            spacedarg: {
              command: 'spacedarg',
              args: ['--codesys-path', spacedPath]
            }
          }
        });

        const input = { tool_name: 'mcp__spacedarg__ping', tool_input: {} };
        const result = runHook(input, {
          CLAUDE_HOOK_EVENT_NAME: 'PreToolUse',
          ECC_MCP_CONFIG_PATH: configPath,
          ECC_MCP_HEALTH_STATE_PATH: statePath,
          ECC_MCP_HEALTH_TIMEOUT_MS: '800',
          PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`
        });

        assert.strictEqual(
          result.code,
          0,
          `Expected .cmd probe with spaced arg to succeed: ${hookFailureDetails(result, statePath)}`
        );

        const state = readState(statePath);
        assert.strictEqual(
          state.servers.spacedarg.status,
          'healthy',
          'Expected server with space-containing arg to be marked healthy'
        );

        // The .cmd echo writes its first positional (%1). If the path was split
        // at the space, %1 would be "C:\Program" (no quotes, no "Files" part).
        // If properly quoted, %1 is the full quoted path.
        assert.ok(
          !result.stderr.includes('ARG1=[C:\\Program]'),
          `Space-containing arg was split by cmd.exe (DEP0190 bug still present). stderr: ${result.stderr}`
        );
      } finally {
        cleanupTempDir(tempDir);
      }
    })) passed++; else failed++;
  } else {
    skipped++;
    console.log('  - skipped: windows: .cmd probe preserves space-containing args as single tokens (non-Windows)');
  }

  if (test('restores the previous cache after a failed write without replacing hardlinks', () => {
    const dir = createTempDir();
    const statePath = path.join(dir, 'state.json');
    const aliasPath = path.join(dir, 'state-alias.json');
    const preload = path.join(dir, 'fail-second-write.js');
    try {
      fs.writeFileSync(preload, `
        const fs = require('fs');
        const original = fs.writeFileSync;
        let writes = 0;
        fs.writeFileSync = (file, ...args) => {
          if (file === ${JSON.stringify(statePath)}) {
            writes += 1;
            if (writes === 2) {
              original(file, 'partial');
              const error = new Error('injected EIO');
              error.code = 'EIO';
              throw error;
            }
          }
          return original(file, ...args);
        };
      `);
      const input = { tool_name: 'mcp__cache__ping', tool_response: '503' };
      const env = { CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure', ECC_MCP_HEALTH_STATE_PATH: statePath };
      const first = runHook(input, env);
      assert.strictEqual(first.code, 0, first.stderr);
      fs.linkSync(statePath, aliasPath);
      fs.chmodSync(statePath, 0o640);
      const before = fs.statSync(statePath);

      const second = runHook(input, env, { NODE_OPTIONS: `--require=${JSON.stringify(preload)}` });
      assert.strictEqual(second.code, 0, second.stderr);
      const after = fs.statSync(statePath);
      assert.strictEqual(after.ino, before.ino, 'the state inode must survive rollback');
      assert.strictEqual(after.mode & 0o777, before.mode & 0o777, 'the existing mode must survive rollback');
      assert.deepStrictEqual(readState(statePath), readState(aliasPath), 'hardlinked readers must see the same valid snapshot');
      assert.strictEqual(readState(statePath).servers.cache.status, 'unhealthy');
      assert.strictEqual(readState(`${statePath}.backup`).servers.cache.status, 'unhealthy');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  if (test('truncates .backup snapshot when serialized health state shrinks', () => {
    const dir = createTempDir();
    const statePath = path.join(dir, 'state.json');
    const backupPath = `${statePath}.backup`;
    try {
      const env = {
        CLAUDE_HOOK_EVENT_NAME: 'PostToolUseFailure',
        ECC_MCP_HEALTH_STATE_PATH: statePath,
        ECC_MCP_HEALTH_BACKOFF_MS: '0'
      };
      const longFailure = runHook({
        tool_name: 'mcp__shrink__ping',
        tool_response: `503 Service Unavailable: ${'x'.repeat(240)}`
      }, env);
      assert.strictEqual(longFailure.code, 0, longFailure.stderr);
      const largerSize = fs.statSync(backupPath).size;

      const shortFailure = runHook({
        tool_name: 'mcp__shrink__ping',
        tool_response: '503'
      }, env);
      assert.strictEqual(shortFailure.code, 0, shortFailure.stderr);
      const smallerSize = fs.statSync(backupPath).size;

      assert.ok(smallerSize < largerSize, `expected backup snapshot to shrink (${smallerSize} < ${largerSize})`);
      const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      assert.strictEqual(parsed.servers.shrink.lastError, '503');
    } finally { cleanupTempDir(dir); }
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
