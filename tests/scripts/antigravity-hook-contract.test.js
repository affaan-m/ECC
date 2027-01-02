'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { buildAntigravityHooksConfig } = require('../../scripts/lib/antigravity-hooks');
const { antigravityHookGroupIds, antigravityHooksInGroup } = require('../../scripts/lib/antigravity-hook-groups');

const bridgeScript = path.resolve(__dirname, '../../scripts/hooks/antigravity-hook-bridge.js');

test('generated registration events and handler IDs match the bridge policy', () => {
  const options = { bridgeScript, includeConfigHealth: true, profile: 'minimal', env: {}, managedHooks: {} };
  const enabledHooks = antigravityHookGroupIds();
  const registrations = buildAntigravityHooksConfig({ ...options, enabledHooks });
  assert.deepEqual(new Set(Object.keys(registrations)), new Set(enabledHooks));
  const modes = {
    PreToolUse: 'pre-tool-use', PostToolUse: 'post-tool-use', PreInvocation: 'pre-invocation',
    SessionStart: 'session-start', Stop: 'stop',
  };
  for (const [id, { enabled, ...events }] of Object.entries(registrations)) {
    assert.equal(enabled, true, id);
    const actual = new Set();
    for (const [event, entries] of Object.entries(events)) {
      assert.ok(Object.hasOwn(modes, event), event);
      for (const handler of entries.flatMap(entry => entry.hooks || [entry])) {
        const match = / --mode ([a-z-]+) --hook ([\w:-]+)$/.exec(handler.command);
        assert.ok(match, handler.command);
        assert.equal(match[1], modes[event], handler.command);
        actual.add(match[2]);
      }
    }
    assert.deepEqual(actual, new Set(antigravityHooksInGroup(id)), id);
  }
});

test('generated Antigravity commands honor native and legacy hook contracts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const configDir = path.join(workspace, '.claude');
  fs.mkdirSync(configDir, { recursive: true });
  const rule = (name, event, conditions, matcher) => {
    const fields = conditions.flatMap(([field, pattern]) =>
      [`  - field: ${field}`, '    operator: contains', `    pattern: ${pattern}`]);
    fs.writeFileSync(path.join(configDir, `hookify.${name}.local.md`), [
      '---', `name: ${name}`, 'enabled: true', `event: ${event}`, 'action: block',
      ...(matcher ? [`tool_matcher: ${matcher}`] : []), 'conditions:',
      ...fields, '---', `Matched ${name} fixture.`, '',
    ].join('\n'));
  };
  rule('prompt-case', 'prompt', [['prompt', 'verify-prompt']]);
  rule('write-case', 'file', [['content', 'verify-write']]);
  rule('edit-case', 'file', [['old_string', 'verify-old'], ['new_string', 'verify-new']], 'Edit');
  fs.writeFileSync(path.join(configDir, 'hookify.stop-case.local.md'), [
    '---', 'name: stop-case', 'event: stop', 'action: block', "pattern: '^$'", '---',
    'Matched stop-case fixture.', '',
  ].join('\n'));
  const mcpPath = path.join(home, '.gemini', 'config', 'mcp_config.json');
  const mcpState = path.join(root, 'mcp-health.json');
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  fs.writeFileSync(mcpPath, JSON.stringify({
    mcpServers: { docs_team: { serverUrl: 'https://example.invalid', tools: { search_index: { eager: true } } } },
  }));
  const env = {
    ...process.env, CLAUDE_PROJECT_DIR: workspace, CLAUDE_CONFIG_DIR: configDir,
    HOME: home, USERPROFILE: home, ECC_PLAN_CANVAS_STATE_DIR: root, ECC_HOOKS_ENABLED: 'true',
    ECC_HOOK_PROFILE: 'strict', ECC_HOOK_CONFIG: path.join(root, 'setup.json'),
    ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0', ECC_HOOK_INPUT_MAX_BYTES: '1048576',
    ECC_ANTIGRAVITY_HOOK_DEDUPE: '1', TEMP: root, TMP: root, TMPDIR: root,
    ECC_MCP_HEALTH_STATE_PATH: mcpState, ECC_MCP_RECONNECT_ALLOW: '0',
  };
  const config = buildAntigravityHooksConfig({
    bridgeScript, profile: 'strict', env: {}, managedHooks: {},
  });
  const pre = config['ecc-hookify-pre'].PreToolUse[0].hooks[0];
  const post = config['ecc-hookify-post'].PostToolUse[0].hooks[0];
  const prompt = config['ecc-hookify-prompt'].PreInvocation[0];
  const startup = config['ecc-plan-canvas-sessions'].SessionStart[0];
  const stop = config['ecc-hookify-stop'].Stop[0];
  const mcp = config['ecc-mcp-health-post'].PostToolUse[0];
  const run = (handler, payload, overrides = {}) => {
    const child = spawnSync(handler.command, {
      shell: true, encoding: 'utf8', cwd: workspace, timeout: 15000, env: { ...env, ...overrides },
      input: typeof payload === 'string' ? payload : JSON.stringify({ cwd: workspace, ...payload }),
    });
    assert.strictEqual(child.status, 0, child.error?.message || child.stderr);
    return { ...child, response: JSON.parse(child.stdout) };
  };
  const tool = (name, args) => ({ toolCall: { name, args } });
  const file = path.join(workspace, 'sample.txt');

  assert.deepEqual(run(pre, tool('write_file', { Path: file, Content: 'ordinary text' })).response, { decision: 'allow' });

  for (const payload of [
    tool('write_file', { Path: file, Content: 'first line\nverify-write' }),
    tool('write_to_file', { TargetFile: file, CodeContent: 'verify-write' }),
    tool('edit_file', { Path: file, Target: 'verify-old', Replacement: 'verify-new' }),
    tool('replace_file_content', { TargetFile: file, TargetContent: 'verify-old', ReplacementContent: 'verify-new' }),
  ]) assert.equal(run(pre, payload).response.decision, 'deny');

  const chunkedEdit = chunks => tool('multi_replace_file_content', { TargetFile: file, ReplacementChunks: chunks });
  assert.equal(run(pre, chunkedEdit([
    { TargetContent: 'verify-old', ReplacementContent: '' },
    { TargetContent: 'elsewhere', ReplacementContent: 'verify-new' },
  ])).response.decision, 'allow');
  assert.equal(run(pre, chunkedEdit([
    { TargetContent: 'verify-old', ReplacementContent: 'verify-new' },
  ])).response.decision, 'deny');
  assert.equal(run(pre, tool('write_file', ['invalid'])).response.decision, 'deny');

  for (const payload of [{ lastUserInput: 'verify-prompt' }, { userPrompt: 'verify-prompt' }]) {
    const response = run(prompt, payload).response;
    const { userMessage } = response.injectSteps[0].errorMessage;
    assert.deepEqual(response, { terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage } }] });
    assert.match(userMessage, /Matched prompt-case fixture/);
  }
  assert.deepEqual(run(prompt, { lastUserInput: 'ordinary prompt' }).response, {});
  const malformedPrompt = run(prompt, '{').response;
  assert.equal(malformedPrompt.terminationBehavior, 'terminate');
  assert.match(malformedPrompt.injectSteps[0].errorMessage.userMessage, /valid JSON object/i);
  assert.equal(run(prompt, '{', { ECC_DISABLED_HOOKS: 'ecc-hookify-prompt' }).stdout, '{}');
  assert.deepEqual(run(prompt, { lastUserInput: '', userPrompt: 'verify-prompt' }).response, {});
  assert.deepEqual(run(prompt, { lastUserInput: 'verify-prompt' }, { ECC_DISABLED_HOOKS: 'ecc-hookify-prompt' }).response, {});

  assert.deepEqual(run(startup, {}).response, {});
  assert.equal(run(startup, '{').stdout, '{}');
  fs.writeFileSync(path.join(root, 'sessions.json'), JSON.stringify({
    sessions: { sample: { file, status: 'open' } },
  }));
  const startupResponse = run(startup, {}).response;
  const { systemMessage } = startupResponse.injectSteps[0].systemMessage;
  assert.deepEqual(startupResponse, { injectSteps: [{ systemMessage: { systemMessage } }] });
  assert.match(systemMessage, /sample\.txt/);

  const stopPayload = { conversationId: 'contract-session', stepIdx: 2, fullyIdle: true };
  assert.deepEqual(run(stop, { ...stopPayload, continuationActive: true }).response, { decision: 'allow' });
  assert.deepEqual(run(stop, { ...stopPayload, fullyIdle: false }).response, { decision: 'allow' });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = run(stop, stopPayload).response;
    assert.deepEqual(response, { decision: 'continue', reason: response.reason });
    assert.match(response.reason, /Matched stop-case fixture/);
  }

  const delivery = {
    conversationId: 'contract-session',
    toolCall: { id: 'call-one', name: 'write_file', args: { Path: file, Content: 'verify-write' } },
  };
  const actual = run(post, delivery);
  assert.equal(actual.stdout, '{}');
  assert.match(actual.stderr, /Matched write-case fixture/);
  const duplicate = run(post, delivery);
  assert.equal(duplicate.stderr, '');
  for (const runResult of [
    duplicate,
    run(post, '{'),
    run(post, tool('write_file', ['invalid'])),
    run(post, delivery, { ECC_HOOKS_ENABLED: 'false' }),
  ]) assert.equal(runResult.stdout, '{}');

  const eagerCases = [
    { toolName: 'mcp_docs_team_search_index' },
    { toolName: 'mcp_docs_team_unknown', error: '503 service unavailable' },
    { toolName: 'mcp_docs_team_search_index', error: '503 service unavailable', expectedServer: 'docs_team',
      cwd: home, workspacePaths: [] },
  ];
  for (const { toolName, error, expectedServer, cwd = workspace, workspacePaths = [workspace] } of eagerCases) {
    assert.match(toolName, new RegExp(`^(?:${mcp.matcher})$`));
    const payload = { ...tool(toolName, {}), cwd, workspacePaths, error };
    assert.equal(run(mcp.hooks[0], payload).stdout, '{}');
    const servers = fs.existsSync(mcpState) ? JSON.parse(fs.readFileSync(mcpState, 'utf8')).servers : {};
    assert.deepEqual(Object.keys(servers), expectedServer ? [expectedServer] : []);
  }
});
