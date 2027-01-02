'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { buildAntigravityHooksConfig } = require('../../scripts/lib/antigravity-hooks');
const { isHookEnabled } = require('../../scripts/lib/hook-flags');
const { antigravityGroupForHook } = require('../../scripts/lib/antigravity-hook-groups');
const { getInstallTargetAdapter } = require('../../scripts/lib/install-targets/registry');
const { createInstallState } = require('../../scripts/lib/install-state');

const bridge = path.resolve(__dirname, '../../scripts/hooks/antigravity-hook-bridge.js');
const controls = [
  { ECC_HOOKS_ENABLED: 'false' },
  { ECC_HOOK_PROFILE: 'minimal' },
  { ECC_DISABLED_HOOKS: 'stop:format-typecheck' },
  { ECC_DRY_RUN: '1' },
];

test('minimal installs keep core guards and register optional guards only when enabled', () => {
  const options = { profile: 'minimal', bridgeScript: bridge, env: {} };
  const config = buildAntigravityHooksConfig(options);
  assert.equal(config['ecc-guard'].PostToolUse.length, 0);
  assert.ok(config['ecc-guard'].PreToolUse.some(entry =>
    entry.hooks.some(hook => hook.command.includes('pre:config-protection'))));
  const selected = buildAntigravityHooksConfig({ ...options, enabledHooks: ['post:edit:accumulator'] });
  assert.deepEqual(selected['ecc-guard'].PostToolUse.flatMap(entry => entry.hooks)
    .map(hook => hook.command.split(' --hook ')[1]), ['post:edit:accumulator']);
});

test('optional Hookify and MCP registrations honor internal hook IDs', () => {
  const options = { profile: 'minimal', bridgeScript: bridge, env: {}, managedHooks: {} };
  const config = buildAntigravityHooksConfig({
    ...options,
    enabledHooks: ['pre:hookify-runtime', 'post:mcp-health-check', 'post:ecc-context-monitor'],
    disabledHooks: ['ecc-mcp-health-post'],
  });
  assert.equal(config['ecc-hookify-pre'].enabled, true);
  assert.equal(config['ecc-mcp-health-post'].enabled, false);
  assert.equal(config['ecc-metrics-context'].enabled, true);
  const metrics = config['ecc-metrics-context'].PostToolUse.flatMap(entry => entry.hooks);
  assert.equal(metrics.length, 1);
  assert.match(metrics[0].command, /--hook post:ecc-context-monitor$/);
  assert.equal(buildAntigravityHooksConfig({
    ...options, enabledHooks: ['pre:mcp-health-check'],
  })['ecc-mcp-health-pre'].enabled, true);
});

test('the runtime honors group aliases while preserving individual disables', () => {
  const hook = 'pre:mcp-health-check';
  const aliases = [antigravityGroupForHook(hook)];
  const env = { ECC_HOOK_PROFILE: 'minimal', ECC_ANTIGRAVITY_ENABLED_HOOKS: 'ecc-mcp-health-pre' };
  assert.equal(isHookEnabled(hook, { env, aliases }), true);
  assert.equal(isHookEnabled(hook, { env: { ...env, ECC_DISABLED_HOOKS: hook }, aliases }), false);
});

test('bridge applies both override IDs and never overrides an explicit disable', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-override-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const setup = path.join(root, 'setup.json');
  const hook = 'pre:write:doc-file-warning';
  const payload = { toolCall: { name: 'write_file', args: { Path: path.join(root, 'NOTES.md') } } };
  const options = { ECC_HOOK_PROFILE: 'minimal', ECC_HOOK_CONFIG: setup };
  for (const enabledId of ['ecc-guard', hook]) {
    fs.writeFileSync(setup, JSON.stringify({ hooks: { enabledOverrides: [enabledId] } }));
    assert.match(invoke('pre-tool-use', hook, payload, options).reason, /Ad-hoc documentation/);
    for (const disabledId of ['ecc-guard', hook]) {
      assert.deepEqual(invoke('pre-tool-use', hook, payload, {
        ...options, ECC_DISABLED_HOOKS: disabledId,
      }), { decision: 'allow' });
    }
  }
  fs.writeFileSync(setup, JSON.stringify({ hooks: { enabled: false, enabledOverrides: ['ecc-guard'] } }));
  assert.deepEqual(invoke('pre-tool-use', hook, payload, options), { decision: 'allow' });
});

for (const target of ['antigravity', 'antigravity-home']) {
  test(`${target} plans overrides from only the target's own setup and installer environment`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-overrides-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const adapter = getInstallTargetAdapter(target);
    const input = {
      repoRoot: path.resolve(__dirname, '../..'),
      projectRoot: path.join(root, 'project'),
      homeDir: path.join(root, 'home'),
      modules: [{ id: 'hooks-runtime', paths: ['hooks'] }],
    };
    const setupPath = path.join(adapter.resolveRoot(input), 'ecc', 'setup.json');
    const unrelatedPath = path.join(root, 'unrelated-setup.json');
    fs.mkdirSync(path.dirname(setupPath), { recursive: true });
    fs.writeFileSync(unrelatedPath, JSON.stringify({ hooks: { enabled: false } }));
    const plan = env => adapter.planOperations({ ...input, env: { ECC_HOOK_CONFIG: unrelatedPath, ...env } });
    const register = env => plan(env).find(op => path.basename(op.destinationPath) === 'hooks.json').mergePayload;
    const metrics = config => config['ecc-metrics-context'].PostToolUse
      .flatMap(entry => entry.hooks)
      .map(handler => handler.command.split(' --hook ')[1]);

    const paused = plan({ ECC_HOOKS_ENABLED: 'false' });
    const saved = paused.find(op => op.destinationPath === setupPath).mergePayload;
    assert.equal(register({ ECC_HOOKS_ENABLED: 'false' })['ecc-guard'].enabled, true,
      'a temporary invocation disable must not disable installed registrations');
    assert.equal(register({ CLAUDE_PLUGIN_OPTION_HOOKS_ENABLED: 'false' })['ecc-guard'].enabled, true,
      'a temporary Claude-compatible invocation disable must not disable installed registrations');
    fs.writeFileSync(setupPath, JSON.stringify(saved));
    assert.equal(register({})['ecc-guard'].enabled, true, 'a temporary install disable does not survive reinstall');

    for (const profile of ['minimal', 'standard', 'strict']) {
      fs.writeFileSync(setupPath, JSON.stringify({ hooks: {
        profile, enabledOverrides: ['post:ecc-context-monitor'],
      } }));
      const selected = register({});
      assert.equal(selected['ecc-metrics-context'].enabled, true, profile);
      assert.deepEqual(metrics(selected), profile === 'strict'
        ? ['post:ecc-context-monitor', 'post:ecc-metrics-bridge', 'post:session-activity-tracker']
        : ['post:ecc-context-monitor'], profile);
      const groupEnv = {
        ECC_ANTIGRAVITY_ENABLED_HOOKS: 'ecc-metrics-context',
        ECC_DISABLED_HOOKS: 'post:ecc-metrics-bridge',
      };
      const group = register(groupEnv);
      assert.deepEqual(metrics(group), [
        'post:ecc-context-monitor', 'post:ecc-metrics-bridge', 'post:session-activity-tracker',
      ], profile);
      const installedHooks = plan(groupEnv).find(op => op.destinationPath === setupPath).mergePayload.hooks;
      assert.deepEqual(installedHooks.enabledOverrides, ['post:ecc-context-monitor', 'ecc-metrics-context']);
      assert.deepEqual(installedHooks.disabled, []);
      fs.writeFileSync(setupPath, JSON.stringify({ hooks: installedHooks }));
      assert.deepEqual(metrics(register({})), metrics(group), 'installed policy regenerates the same handlers');
      assert.equal(register({ ECC_DISABLED_HOOKS: 'ecc-metrics-context' })['ecc-metrics-context'].enabled, true);
      assert.equal(register({ ECC_HOOKS_ENABLED: 'false' })['ecc-guard'].enabled, true);
    }
    fs.writeFileSync(setupPath, JSON.stringify({ hooks: { enabled: false, enabledOverrides: ['ecc-metrics-context'] } }));
    const disabled = plan({ ECC_HOOKS_ENABLED: 'true' });
    assert.ok(Object.values(disabled.find(op => path.basename(op.destinationPath) === 'hooks.json').mergePayload)
      .every(group => !group.enabled));
    assert.equal(disabled.find(op => op.destinationPath === setupPath).mergePayload.hooks.enabled, false);

    fs.writeFileSync(setupPath, JSON.stringify({ hooks: { profile: 'standard' } }));
    const temporary = { ECC_HOOKS_ENABLED: 'false', ECC_DISABLED_HOOKS: 'pre:write:doc-file-warning' };
    const candidate = plan(temporary);
    const generated = candidate.find(op => path.basename(op.destinationPath) === 'hooks.json').mergePayload;
    const savedPolicy = candidate.find(op => op.destinationPath === setupPath).mergePayload;
    const handler = generated['ecc-guard'].PreToolUse.flatMap(entry => entry.hooks)
      .find(entry => entry.command.endsWith('--hook pre:write:doc-file-warning'));
    assert.ok(handler, 'temporary runtime disables leave the generated handler registered');
    assert.deepEqual(savedPolicy.hooks.disabled, []);
    fs.writeFileSync(setupPath, JSON.stringify(savedPolicy));
    const payload = { toolCall: { name: 'write_file', args: { Path: path.join(root, 'NOTES.md') } } };
    const runtime = { ECC_HOOK_CONFIG: setupPath };
    assert.deepEqual(invoke('pre-tool-use', 'pre:write:doc-file-warning', payload, { ...runtime, ...temporary }),
      { decision: 'allow' });
    assert.deepEqual(invoke('pre-tool-use', 'pre:write:doc-file-warning', payload, {
      ...runtime, ECC_HOOKS_ENABLED: undefined, CLAUDE_PLUGIN_OPTION_HOOKS_ENABLED: 'false',
    }), { decision: 'allow' });
    assert.match(invoke('pre-tool-use', 'pre:write:doc-file-warning', payload, runtime).reason,
      /Ad-hoc documentation/);
  });
}

function canonicalPath(filePath, realpath = fs.realpathSync) {
  try {
    return realpath(filePath);
  } catch {
    return path.join(realpath(path.dirname(filePath)), path.basename(filePath));
  }
}

function matchesTargetPath(file, expected, realpath = fs.realpathSync) {
  const candidate = path.resolve(String(file));
  const rawExpected = path.resolve(expected);
  if (candidate === rawExpected) return true;
  try {
    return candidate === canonicalPath(rawExpected, realpath);
  } catch {
    return false;
  }
}

function setupLinkedPolicyTest(t, rootAlias = path => path) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-policy-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const testRoot = rootAlias(root);
  const project = path.join(testRoot, 'project');
  const targetRoot = path.join(project, '.agents');
  const other = path.join(testRoot, 'other-ecc');
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.mkdirSync(other);
  const policy = JSON.stringify({ hooks: { enabled: false } });
  const otherSetup = path.join(other, 'setup.json');
  const targetPolicyDir = path.join(targetRoot, 'ecc');
  const targetSetup = path.join(targetPolicyDir, 'setup.json');
  fs.writeFileSync(otherSetup, policy);
  let restorePolicyDir;
  try {
    fs.symlinkSync(other, targetPolicyDir, 'junction');
    restorePolicyDir = () => {
      fs.unlinkSync(targetPolicyDir);
      fs.mkdirSync(targetPolicyDir);
    };
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOTSUP'].includes(error.code)) throw error;
    // Restricted runners can exercise the containment check without creating a link.
    fs.mkdirSync(targetPolicyDir);
    fs.writeFileSync(targetSetup, policy);
    const realpath = fs.realpathSync;
    const redirect = t.mock.method(fs, 'realpathSync', (file, ...args) => (
      matchesTargetPath(file, targetSetup, realpath) ? realpath(otherSetup, ...args) : realpath(file, ...args)
    ));
    restorePolicyDir = () => redirect.mock.restore();
  }

  const adapter = getInstallTargetAdapter('antigravity');
  const plan = () => adapter.planOperations({
    repoRoot: path.resolve(__dirname, '../..'), projectRoot: project, homeDir: testRoot, env: {},
    modules: [{ id: 'hooks-runtime', paths: ['hooks'] }],
  });
  const guardEnabled = () => plan().find(op => path.basename(op.destinationPath) === 'hooks.json').mergePayload['ecc-guard'].enabled;
  assert.equal(guardEnabled(), true);
  assert.equal(isHookEnabled('pre:write:doc-file-warning', { env: {
    ECC_ANTIGRAVITY_HOOK_ROOT: targetRoot, ECC_HOOK_CONFIG: otherSetup,
  } }), true);

  restorePolicyDir();
  fs.writeFileSync(targetSetup, policy);
  assert.equal(isHookEnabled('pre:write:doc-file-warning', { env: {
    ECC_ANTIGRAVITY_HOOK_ROOT: targetRoot,
  } }), false);

  const installStatePath = path.join(targetRoot, 'ecc-install-state.json');
  fs.writeFileSync(installStatePath, JSON.stringify(createInstallState({
    adapter, targetRoot, installStatePath, request: { hookConsent: 'declined' },
    resolution: {}, source: { manifestVersion: 1 },
  })));
  assert.equal(guardEnabled(), true, 'a local receipt can restore a previously declined install');
  const realpath = fs.realpathSync;
  const receiptRedirect = t.mock.method(fs, 'realpathSync', (file, ...args) => (
    matchesTargetPath(file, installStatePath, realpath) ? realpath(otherSetup, ...args) : realpath(file, ...args)
  ));
  assert.equal(guardEnabled(), false, 'a redirected receipt cannot restore hooks');
  receiptRedirect.mock.restore();
}

test('linked setup directories cannot supply the planning or runtime policy', t => {
  setupLinkedPolicyTest(t);
});

test('linked setup directories reject redirected receipts with canonical temp root', t => {
  setupLinkedPolicyTest(t, root => fs.realpathSync(root));
});

test('the bridge applies revised profiles and removed opt-ins to existing commands', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-profile-transition-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'setup.json');
  const policy = enabledOverrides => ({ hooks: { profile: 'strict', enabledOverrides } });
  const useConfig = { ECC_HOOK_CONFIG: config, ECC_HOOK_PROFILE: undefined };
  // Use an invalid health-event working directory to observe dispatch without running a probe.
  const healthCall = { cwd: path.join(root, 'missing'), toolCall: { name: 'call_mcp_tool',
    args: { ServerName: 'fixture', ToolName: 'lookup' } } };
  const healthHook = 'pre:mcp-health-check';
  const canvasHook = 'stop:plan-canvas-pending';
  fs.writeFileSync(config, JSON.stringify(policy([canvasHook])));
  assert.equal(invoke('pre-tool-use', healthHook, healthCall, useConfig).decision, 'deny');
  assert.deepEqual(invoke('pre-tool-use', healthHook, healthCall, { ...useConfig, ECC_HOOK_PROFILE: 'minimal' }), { decision: 'allow' });
  const stateDir = path.join(root, 'canvas');
  fs.mkdirSync(stateDir);
  const state = path.join(stateDir, 'sessions.json');
  const session = { key: 'aaaaaaaaaaaa', file: path.join(root, 'p.md'), status: 'feedback',
    pendingFeedback: [{ id: 'feedback', kind: 'chat', text: 'Review fixture' }] };
  const pending = JSON.stringify({ sessions: { [session.key]: session } });
  const stop = { cwd: root, fullyIdle: true };
  const canvasEnv = { ...useConfig, ECC_PLAN_CANVAS_STATE_DIR: stateDir };
  fs.writeFileSync(state, pending);
  assert.equal(invoke('stop', canvasHook, stop, canvasEnv).decision, 'continue');
  fs.writeFileSync(state, pending);
  fs.writeFileSync(config, JSON.stringify(policy([])));
  assert.deepEqual(invoke('stop', canvasHook, stop, canvasEnv), { decision: 'allow' });
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).sessions[session.key].pendingFeedback.length, 1);
});

// Per-test private temp root so the bridge's accumulator never lands in the shared temp dir.
let tmpEnv = {};

function invoke(mode, hook, payload, env = {}) {
  const child = spawnSync(process.execPath, [bridge, '--mode', mode, '--hook', hook], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000,
    env: {
      ...process.env, ECC_HOOKS_ENABLED: 'true', ECC_HOOK_PROFILE: 'standard',
      ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0', ECC_HOOK_CONFIG: '', ...tmpEnv, ...env,
    },
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('Stop formatting writes only when enabled; disabled, minimal and dry-run preserve edits', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-policy-'));
  const conversationId = path.basename(root);
  const privateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-tmp-'));
  tmpEnv = { TMPDIR: privateTmp, TEMP: privateTmp, TMP: privateTmp };
  const accumulator = path.join(privateTmp, `ecc-edited-${conversationId}.txt`);
  try {
    const target = path.join(root, 'component.js');
    const marker = path.join(root, 'formatter-args.json');
    const binDir = path.join(root, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ prettier: {} }));
    fs.writeFileSync(target, 'const value = 1;\n');
    const script = path.join(root, 'formatter.cjs');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));`);
    const bin = path.join(binDir, process.platform === 'win32' ? 'prettier.cmd' : 'prettier');
    fs.writeFileSync(bin, process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec '${process.execPath.replace(/'/g, "'\\''")}' '${script.replace(/'/g, "'\\''")}' "$@"\n`, { mode: 0o755 });
    const payload = { conversationId, workspacePaths: [root], fullyIdle: true };
    for (const env of controls) {
      fs.writeFileSync(accumulator, `${target}\n`);
      assert.equal(invoke('stop', 'stop:format-typecheck', payload, env).decision, 'allow');
      assert.equal(fs.existsSync(marker), false, JSON.stringify(env));
      assert.equal(fs.readFileSync(accumulator, 'utf8'), `${target}\n`, JSON.stringify(env));
    }
    // The upstream Windows formatter deliberately skips shell-unsafe paths.
    if (process.platform !== 'win32' || !/[&|<>^%!\s()]/.test(target)) {
      invoke('stop', 'stop:format-typecheck', payload);
      assert.ok(JSON.parse(fs.readFileSync(marker, 'utf8')).includes('--write'));
      assert.ok(!fs.existsSync(accumulator));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(privateTmp, { recursive: true, force: true });
    tmpEnv = {};
  }
});

test('PostToolUse and warnings honor the same execution controls', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-flags-'));
  const conversationId = path.basename(root);
  const privateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-tmp-'));
  tmpEnv = { TMPDIR: privateTmp, TEMP: privateTmp, TMP: privateTmp };
  const accumulator = path.join(privateTmp, `ecc-edited-${conversationId}.txt`);
  try {
    const edit = { conversationId, toolCall: { name: 'write_to_file', args: { TargetFile: path.join(root, 'app.js') } } };
    for (const env of [...controls.slice(0, 2), { ECC_DISABLED_HOOKS: 'post:edit:accumulator' }, controls[3]]) {
      assert.deepEqual(invoke('post-tool-use', 'post:edit:accumulator', edit, env), {});
      assert.equal(fs.existsSync(accumulator), false, JSON.stringify(env));
    }
    const doc = { toolCall: { name: 'write_to_file', args: { TargetFile: path.join(root, 'NOTES.md') } } };
    for (const env of [...controls.slice(0, 2), { ECC_DISABLED_HOOKS: 'pre:write:doc-file-warning' }, controls[3]]) {
      assert.deepEqual(invoke('pre-tool-use', 'pre:write:doc-file-warning', doc, env), { decision: 'allow' });
    }
    assert.match(invoke('pre-tool-use', 'pre:write:doc-file-warning', doc).reason, /Ad-hoc documentation/);
    invoke('post-tool-use', 'post:edit:accumulator', edit);
    assert.equal(canonicalPath(fs.readFileSync(accumulator, 'utf8').trim()), canonicalPath(edit.toolCall.args.TargetFile));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(privateTmp, { recursive: true, force: true });
    tmpEnv = {};
  }
});

test('managed profile is used unless an explicit environment choice overrides it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-config-'));
  try {
    const config = path.join(root, 'setup.json');
    fs.writeFileSync(config, JSON.stringify({ hooks: { enabled: true, profile: 'minimal' } }));
    const payload = { toolCall: { name: 'write_to_file', args: { TargetFile: path.join(root, 'NOTES.md') } } };
    assert.deepEqual(invoke('pre-tool-use', 'pre:write:doc-file-warning', payload, {
      ECC_HOOK_PROFILE: undefined, ECC_HOOK_CONFIG: config,
    }), { decision: 'allow' });
    assert.match(invoke('pre-tool-use', 'pre:write:doc-file-warning', payload, {
      ECC_HOOK_PROFILE: 'strict', ECC_HOOK_CONFIG: config,
    }).reason, /Ad-hoc documentation/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Stop diagnostics inspect the payload workspace rather than the launch directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-stop-cwd-'));
  try {
    const workspace = path.join(root, 'workspace');
    const unrelated = path.join(root, 'unrelated');
    const env = {
      ...process.env, ECC_HOOK_PROFILE: 'standard', ECC_HOOKS_ENABLED: 'true',
      ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0', ECC_HOOK_CONFIG: '',
      GIT_CONFIG_GLOBAL: path.join(root, 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1',
    };
    for (const [dir, name] of [[workspace, 'intended.js'], [unrelated, 'unrelated.js']]) {
      fs.mkdirSync(dir);
      execFileSync('git', ['init', '--quiet', dir], { env });
      fs.writeFileSync(path.join(dir, name), 'const value = 1;\n');
      execFileSync('git', ['-C', dir, 'add', name], { env });
      execFileSync('git', ['-C', dir, '-c', 'user.name=ECC fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'fixture'], { env });
      fs.appendFileSync(path.join(dir, name), 'console.log(value);\n');
    }
    for (const cwd of [root, unrelated]) {
      const child = spawnSync(process.execPath, [bridge, '--mode', 'stop', '--hook', 'stop:check-console-log'], {
        cwd, env, encoding: 'utf8', timeout: 15000,
        input: JSON.stringify({ workspacePaths: [workspace], fullyIdle: true }),
      });
      assert.equal(child.status, 0, child.stderr);
      const response = JSON.parse(child.stdout);
      assert.equal(response.decision, 'continue');
      assert.match(response.reason, /intended\.js/);
      assert.doesNotMatch(response.reason, /unrelated\.js/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
