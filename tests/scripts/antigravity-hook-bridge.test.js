'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');
const { spawnSync } = require('child_process');
const { adaptAntigravityInputToEcc } = require('../../scripts/hooks/antigravity-hook-bridge');
const { buildAntigravityHooksConfig } = require('../../scripts/lib/antigravity-hooks');

const bridgePath = path.resolve(__dirname, '../../scripts/hooks/antigravity-hook-bridge.js');
async function invoke({ hook = 'pre:edit-write:gateguard-fact-force', mode = 'pre-tool-use', raw = '{}', truncated = false, result = {}, child, readError = false, hookError = false, platform = process.platform, spawnImpl, now = () => 0, classifyPowerShell = () => [] } = {}) {
  let output = '';
  let stderr = '';
  let spawnOptions;
  let hookCalls = 0;
  const spawnCalls = [];
  const module = { exports: {} };
  const run = () => { hookCalls += 1; if (hookError) throw new Error('hook failed'); return result; };
  const imports = {
    fs,
    os,
    path,
    crypto: require('crypto'),
    'node:perf_hooks': { performance: { now } },
    child_process: { spawnSync: (file, args, options) => { spawnOptions = options; spawnCalls.push({ file, args: Array.from(args), options }); return spawnImpl ? spawnImpl(file, args, options) : child; } },
    './bash-hook-dispatcher': { runPreBash: run },
    './gateguard-fact-force': { run },
    './doc-file-warning': { run },
    './post-edit-accumulator': { run },
    './stop-format-typecheck': { run },
    '../lib/powershell-destructive-command': { classifyPowerShellDestructiveCommand: classifyPowerShell },
    '../lib/hook-flags': { isHookEnabled: () => true, isDryRun: () => false, readManagedSetupConfig: () => ({}) },
    '../lib/antigravity-hook-groups': require('../../scripts/lib/antigravity-hook-groups'),
    '../lib/antigravity-dedupe': require('../../scripts/lib/antigravity-dedupe'),
    '../lib/observer-sessions': require('../../scripts/lib/observer-sessions'),
    './hook-input': {
      resolveMaxStdin: () => 1024,
      readStdinRaw: async () => { if (readError) throw new Error('read failed'); return { raw, truncated }; },
    },
  };
  const requireStub = name => imports[name];
  requireStub.main = module;
  vm.runInNewContext(fs.readFileSync(bridgePath, 'utf8'), {
    require: requireStub, module, __dirname: path.dirname(bridgePath),
    process: {
      argv: ['node', bridgePath, '--mode', mode, '--hook', hook],
      env: {}, platform, execPath: process.execPath, cwd: process.cwd, stdin: {},
      stdout: { write: text => { output += text; } },
      stderr: { write: text => { stderr += text; } },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { response: JSON.parse(output), stderr, spawnOptions, hookCalls, spawnCalls };
}

async function main() {
  const mcpConfig = buildAntigravityHooksConfig({ bridgeScript: bridgePath, profile: 'strict', env: {} });
  for (const [group, event] of [['ecc-mcp-health-pre', 'PreToolUse'], ['ecc-mcp-health-post', 'PostToolUse']]) {
    const matcher = new RegExp(mcpConfig[group][event][0].matcher);
    assert.ok(matcher.test('call_mcp_tool'));
    assert.ok(matcher.test('mcp_docs_team_search_index'));
    assert.ok(!matcher.test('other_mcp_docs_team_search_index'));
    assert.ok(!matcher.test('call_mcp_tool_extra'));
  }
  const cwd = path.resolve('host-cwd');
  const workspace = path.resolve('host-workspace');
  const toolCwd = path.resolve('tool-argument-cwd');
  for (const [mode, hook] of [['pre-tool-use', 'pre:mcp-health-check'], ['post-tool-use', 'post:mcp-health-check']]) {
    const child = { status: 0, stdout: '', stderr: '' };
    const eager = await invoke({
      mode, hook, child, raw: JSON.stringify({
        cwd, workspacePaths: [workspace, cwd],
        toolCall: { name: 'mcp_docs_team_search_index', args: { Cwd: toolCwd } },
      }),
    });
    assert.equal(eager.spawnCalls[0].args.at(-1), '--antigravity-eager');
    assert.ok(eager.spawnOptions.timeout > 5000, 'eager stdio probe must finish before the bridge timeout');
    assert.ok(eager.spawnOptions.timeout < 10000, 'bridge timeout must leave room before the host timeout');
    assert.equal(eager.spawnOptions.cwd, cwd);
    assert.deepStrictEqual(JSON.parse(eager.spawnOptions.input).workspace_paths, [workspace, cwd]);
    const noWorkspace = await invoke({
      mode, hook, child, raw: JSON.stringify({
        cwd, workspacePaths: [],
        toolCall: { name: 'mcp_docs_team_search_index', args: { Cwd: toolCwd } },
      }),
    });
    assert.deepStrictEqual(JSON.parse(noWorkspace.spawnOptions.input).workspace_paths, []);
    const lazy = await invoke({
      mode, hook, child, raw: JSON.stringify({
        workspacePaths: [workspace],
        toolCall: { name: 'call_mcp_tool', args: { Cwd: toolCwd, ServerName: 'docs__team', ToolName: 'search_index' } },
      }),
    });
    assert.equal(lazy.spawnCalls[0].args.length, 2);
    assert.equal(lazy.spawnCalls[0].args.at(-1), '--antigravity-lazy');
    assert.deepStrictEqual(JSON.parse(lazy.spawnOptions.input).tool_input, {
      server: 'docs__team', tool: 'search_index',
    });
    assert.equal(lazy.spawnOptions.cwd, workspace);
    const legacy = await invoke({
      mode, hook, child, raw: JSON.stringify({
        cwd, tool_name: 'call_mcp_tool', tool_input: { server: 'docs_team', tool: 'search_index' },
      }),
    });
    assert.deepStrictEqual(JSON.parse(legacy.spawnOptions.input).tool_input, {
      server: 'docs_team', tool: 'search_index',
    });
    for (const toolCall of [
      { name: 'write_file', args: { server: 'docs_team' } },
      { name: 'call_mcp_tool', args: { server: 'docs_team' } },
      { name: 'call_mcp_tool', args: { ServerName: 'constructor', ToolName: 'search_index' } },
    ]) {
      const ignored = await invoke({ mode, hook, child, raw: JSON.stringify({ toolCall }) });
      assert.equal(ignored.spawnCalls.length, 0);
      assert.deepStrictEqual(ignored.response, mode === 'pre-tool-use' ? { decision: 'allow' } : {});
    }
  }
  const emptyPrompt = adaptAntigravityInputToEcc({ lastUserInput: '', userPrompt: 'older prompt' });
  assert.strictEqual(emptyPrompt.prompt, '');
  assert.strictEqual(emptyPrompt.user_prompt, '');
  const nativeEdit = adaptAntigravityInputToEcc({
    toolCall: { name: 'edit_file', args: { Path: 'note.txt', Target: 'before', Replacement: '' } },
  }).tool_input;
  assert.strictEqual(nativeEdit.file_path, 'note.txt');
  assert.strictEqual(nativeEdit.old_string, 'before');
  assert.strictEqual(nativeEdit.new_string, '');
  assert.strictEqual(adaptAntigravityInputToEcc({
    toolCall: { name: 'write_file', args: { Path: 'note.txt', Content: 'after' } },
  }).tool_input.content, 'after');
  for (const [native, expected] of [
    ['run_command', 'Bash'],
    ['write_to_file', 'Write'],
    ['write_file', 'Write'],
    ['replace_file_content', 'Edit'],
    ['multi_replace_file_content', 'Edit'],
    ['edit_file', 'Edit'],
    ['read_file', 'Read'],
    ['call_mcp_tool', 'mcp__antigravity'],
  ]) {
    const input = adaptAntigravityInputToEcc({ toolCall: { name: native, args: { CommandLine: 'echo ok', TargetFile: '/tmp/code.js', Path: '/tmp/code.js' } } });
    assert.strictEqual(input.tool_name, expected);
    assert.strictEqual(input.tool_input.command, 'echo ok');
    assert.strictEqual(input.tool_input.file_path, '/tmp/code.js');
  }
  // #4096: Antigravity CLI 1.5+ and the Xcode agent use new tool and argument names.
  for (const [native, expected] of [['write_file', 'Write'], ['create_file', 'Write'], ['edit_file', 'Edit']]) {
    const input = adaptAntigravityInputToEcc({ toolCall: { name: native, args: { Path: '/tmp/code.js' } } });
    assert.strictEqual(input.tool_name, expected, native);
    assert.strictEqual(input.tool_input.file_path, '/tmp/code.js', native);
  }
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'write_file', args: { Path: '/tmp/a.js', Content: 'new' } } }).tool_input.content, 'new');
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'write_to_file', args: { TargetFile: '/tmp/a.js', CodeContent: 'old' } } }).tool_input.content, 'old');
  // The native content field is moved, not copied, so the payload is not doubled.
  for (const key of ['Content', 'CodeContent']) {
    const moved = adaptAntigravityInputToEcc({ toolCall: { name: 'write_file', args: { Path: '/tmp/a.js', [key]: 'body' } } }).tool_input;
    assert.ok(!(key in moved), `${key} should not be duplicated`);
    assert.strictEqual(JSON.stringify(moved).split('body').length - 1, 1);
  }
  const nativeArgs = { Path: '/tmp/a.js', Content: 'body' };
  adaptAntigravityInputToEcc({ toolCall: { name: 'write_file', args: nativeArgs } });
  assert.deepStrictEqual(nativeArgs, { Path: '/tmp/a.js', Content: 'body' }, 'caller args must not be mutated');
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'write_file', args: { TargetFile: '/tmp/a.js', Path: '/tmp/b.js' } } }).tool_input.file_path, '/tmp/a.js');
  // Native edit bodies and chunk aliases are moved, not duplicated, preserving empty replacements.
  const movedEdit = adaptAntigravityInputToEcc({
    toolCall: { name: 'edit_file', args: { Path: '/tmp/a.js', Target: 'old-body', Replacement: '' } },
  }).tool_input;
  assert.strictEqual(movedEdit.old_string, 'old-body');
  assert.strictEqual(movedEdit.new_string, '');
  assert.ok(!('Target' in movedEdit), 'Target should not be duplicated');
  assert.ok(!('Replacement' in movedEdit), 'Replacement should not be duplicated');
  const movedChunks = adaptAntigravityInputToEcc({
    toolCall: { name: 'multi_replace_file_content', args: { TargetFile: '/tmp/a.js', ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: '' }] } },
  }).tool_input;
  assert.deepStrictEqual(movedChunks.edits, [{ old_string: 'a', new_string: '' }]);
  assert.ok(!('ReplacementChunks' in movedChunks), 'ReplacementChunks should not be duplicated');
  // SessionStart supplies source (preserving resume) and PreInvocation forwards transcript_path.
  assert.strictEqual(adaptAntigravityInputToEcc({}, 'session-start').source, 'startup');
  assert.strictEqual(adaptAntigravityInputToEcc({ source: 'resume' }, 'session-start').source, 'resume');
  assert.strictEqual(adaptAntigravityInputToEcc({ isResume: true }, 'session-start').source, 'resume');
  assert.strictEqual(adaptAntigravityInputToEcc({ hookName: 'SessionStart:compact' }, 'session-start').hookName, 'SessionStart:compact');
  assert.strictEqual(
    adaptAntigravityInputToEcc({ transcriptPath: '/tmp/transcript.jsonl' }, 'pre-invocation').transcript_path,
    '/tmp/transcript.jsonl'
  );
  assert.strictEqual(
    adaptAntigravityInputToEcc({ transcript_path: '/tmp/other.jsonl' }, 'pre-invocation').transcript_path,
    '/tmp/other.jsonl'
  );
  assert.ok(!('content' in adaptAntigravityInputToEcc({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }).tool_input));
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'toString', args: {} } }).tool_name, 'toString');
  const session = adaptAntigravityInputToEcc({ conversationId: 'session-a', workspacePaths: ['/workspace/app'] });
  assert.strictEqual(session.session_id, 'session-a');
  assert.strictEqual(session.cwd, '/workspace/app');
  const denial = { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'Inspect first\nThen retry' } };
  assert.deepStrictEqual((await invoke({ result: { exitCode: 0, stdout: JSON.stringify(denial) } })).response, { decision: 'deny', reason: 'Inspect first Then retry' });
  assert.strictEqual((await invoke({ hook: 'pre:bash:dispatcher', result: { exitCode: 0, output: JSON.stringify(denial) } })).response.decision, 'deny');
  assert.match((await invoke({ hook: 'pre:write:doc-file-warning', result: { exitCode: 0, additionalContext: ['warning one', 'warning two'] } })).response.reason, /warning one.*warning two/);
  for (const failure of [{ raw: '{' }, { raw: '' }, { raw: 'null' }, { raw: '[]' }, { truncated: true }, { readError: true }, { hookError: true }]) {
    assert.strictEqual((await invoke(failure)).response.decision, 'deny', JSON.stringify(failure));
  }
  for (const child of [{ status: null, error: new Error('timed out') }, { status: 1, stderr: 'failed' }, { status: 2, stderr: 'blocked' }]) {
    const result = await invoke({ hook: 'pre:config-protection', child });
    assert.strictEqual(result.response.decision, 'deny');
    assert.ok(result.spawnOptions.timeout > 0 && result.spawnOptions.timeout <= 10000);
  }
  assert.strictEqual((await invoke({ hook: 'pre:config-protection', child: { status: 0, stderr: '' } })).response.decision, 'allow');
  assert.strictEqual((await invoke({ result: '{}' })).response.decision, 'allow');
  assert.strictEqual((await invoke({ result: { exitCode: 0, stdout: 'warning: non-json line' } })).response.decision, 'allow');
  assert.strictEqual((await invoke({ result: { exitCode: 0, output: ['ignored', 'output array'] } })).response.decision, 'allow');
  assert.strictEqual((await invoke({ hook: 'pre:config-protection', child: { status: 0, stdout: 'non-json warning', stderr: '' } })).response.decision, 'allow');
  assert.strictEqual((await invoke({ mode: 'stop', raw: '{' })).response.decision, 'allow');
  assert.strictEqual((await invoke({ mode: 'post-tool-use', hook: 'post:edit:accumulator' })).hookCalls, 1);
  assert.strictEqual((await invoke({ mode: 'post-tool-use', hook: 'post:edit:accumulator', raw: JSON.stringify({ error: 'write failed' }) })).hookCalls, 0);
  assert.deepStrictEqual((await invoke({ mode: 'stop', hook: 'stop:format-typecheck', raw: JSON.stringify({ fullyIdle: false }) })).response, { decision: 'allow' });
  assert.deepStrictEqual((await invoke({ mode: 'stop', hook: 'stop:format-typecheck', raw: JSON.stringify({ continuation_active: true }), child: { status: 0, stderr: 'Should not run' } })).response, { decision: 'allow' });
  for (const [hook, script] of [['stop:cost-tracker', 'cost-tracker.js'], ['stop:session-end', 'session-end.js']]) {
    const stop = await invoke({ mode: 'stop', hook, child: { status: 0, stderr: 'saved' } });
    assert.deepStrictEqual(stop.response, { decision: 'allow' });
    assert.strictEqual(stop.spawnCalls.length, 1);
    assert.strictEqual(stop.spawnCalls[0].args[0], path.join(path.dirname(bridgePath), script));
  }
  assert.deepStrictEqual((await invoke({ mode: 'session-start', hook: 'session:start', child: { status: 0, stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'Session ready' } }) } })).response, {
    injectSteps: [{ systemMessage: { systemMessage: 'Session ready' } }],
  });
  const hostTimeoutMs = buildAntigravityHooksConfig({
    bridgeScript: bridgePath, includeConfigHealth: true, env: {},
  })['ecc-config-health'].SessionStart[0].timeout * 1000;
  const health = await invoke({
    mode: 'session-start', hook: 'config-health:session-start', platform: 'win32',
    raw: JSON.stringify({ workspacePaths: [os.tmpdir()] }),
    spawnImpl: (file, args) => {
      if (file === 'py') return { status: 1, stderr: 'Python launcher unavailable' };
      if (args.includes('-c')) return { status: 0, stdout: 'python executable' };
      return { status: 0, stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'Configuration healthy' } }) };
    },
  });
  assert.deepStrictEqual(health.response, { injectSteps: [{ systemMessage: { systemMessage: 'Configuration healthy' } }] });
  assert.strictEqual(health.spawnCalls.length, 3);
  assert.strictEqual(health.spawnCalls[0].file, 'py');
  assert.deepStrictEqual(health.spawnCalls[0].args.slice(0, 2), ['-3', '-c']);
  assert.strictEqual(health.spawnCalls[1].file, 'python3');
  assert.strictEqual(health.spawnCalls[2].file, 'python3');
  assert.strictEqual(health.spawnCalls[2].args[0], path.resolve(__dirname, '../../scripts/config-health.py'));
  assert.strictEqual(health.spawnCalls[2].args[1], '--startup');
  assert.strictEqual(health.spawnCalls[2].options.cwd, os.tmpdir());
  assert.strictEqual(health.spawnCalls[2].options.timeout, hostTimeoutMs - 2000);
  let elapsed = 0;
  const slowFallback = await invoke({
    mode: 'session-start', hook: 'config-health:session-start', platform: 'win32',
    now: () => elapsed,
    spawnImpl: (file, args, options) => {
      if (!args.includes('-c')) {
        elapsed += options.timeout;
        return { status: null, error: new Error('health check timed out') };
      }
      if (file !== 'python') {
        elapsed += options.timeout;
        return { status: null, error: new Error('probe timed out') };
      }
      elapsed += 400;
      return { status: 0, stdout: 'python executable' };
    },
  });
  assert.deepStrictEqual(slowFallback.response, {});
  assert.strictEqual(slowFallback.spawnCalls.length, 4);
  assert.deepStrictEqual(slowFallback.spawnCalls.map(call => call.options.timeout), [2000, 2000, 2000, hostTimeoutMs - 6400]);
  assert.strictEqual(elapsed, hostTimeoutMs - 2000);
  assert.ok(slowFallback.spawnCalls.every(call => call.options.killSignal === 'SIGKILL'));
  elapsed = 0;
  const exhausted = await invoke({
    mode: 'session-start', hook: 'config-health:session-start', platform: 'win32',
    now: () => elapsed,
    spawnImpl: () => {
      elapsed = hostTimeoutMs - 2000;
      return { status: 0, stdout: 'Python found after the budget expired' };
    },
  });
  assert.deepStrictEqual(exhausted.response, {});
  assert.strictEqual(exhausted.spawnCalls.length, 1);
  const missingPython = await invoke({
    mode: 'session-start', hook: 'config-health:session-start', platform: 'win32',
    spawnImpl: () => ({ status: null, error: new Error('not found') }),
  });
  assert.deepStrictEqual(missingPython.response, {});
  assert.deepStrictEqual(missingPython.spawnCalls.map(call => call.file), ['py', 'python3', 'python']);
  assert.deepStrictEqual((await invoke({ mode: 'pre-invocation', hook: 'pre:context-gate', child: { status: 0, stderr: '' } })).response, {});
  const promptBlock = await invoke({
    mode: 'pre-invocation', hook: 'prompt:hookify-runtime',
    raw: JSON.stringify({ lastUserInput: 'Check this prompt' }),
    child: { status: 0, stdout: JSON.stringify({ decision: 'block', reason: 'Prompt blocked' }) },
  });
  assert.deepStrictEqual(promptBlock.response, {
    terminationBehavior: 'terminate',
    injectSteps: [{ errorMessage: { userMessage: 'Prompt blocked' } }],
  });
  assert.strictEqual(JSON.parse(promptBlock.spawnOptions.input).prompt, 'Check this prompt');
  for (const [label, opts] of [
    ['malformed json', { raw: '{' }],
    ['empty input', { raw: '' }],
    ['truncated input', { truncated: true }],
    ['read error', { readError: true }],
    ['launch failure', { child: { status: null, error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) } }],
    ['timeout', { child: { status: null, error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) } }],
    ['signal kill', { child: { status: null, signal: 'SIGKILL' } }],
    ['nonzero exit', { child: { status: 1, stderr: 'hookify crashed' } }],
  ]) {
    const failedPrompt = await invoke({ mode: 'pre-invocation', hook: 'prompt:hookify-runtime', ...opts });
    assert.strictEqual(failedPrompt.response.terminationBehavior, 'terminate', label);
    assert.ok(failedPrompt.response.injectSteps?.[0]?.errorMessage?.userMessage, label);
  }
  const promptTimeout = await invoke({
    mode: 'pre-invocation', hook: 'pre:hookify-runtime',
    child: { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) },
  });
  assert.strictEqual(promptTimeout.response.terminationBehavior, 'terminate');
  assert.match(promptTimeout.response.injectSteps[0].errorMessage.userMessage, /timed out/i);
  assert.deepStrictEqual((await invoke({ mode: 'post-invocation', hook: 'post:invocation' })).response, {});
  assert.strictEqual((await invoke({ mode: 'post-tool-use', hook: 'post:skill:track', child: { status: 0, stdout: '' } })).response && typeof (await invoke({ mode: 'post-tool-use', hook: 'post:skill:track', child: { status: 0, stderr: '' } })).response, 'object');
  const postFeedback = await invoke({
    mode: 'post-tool-use',
    hook: 'post:edit:design-quality-check',
    child: { status: 0, stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'Check heading hierarchy' } }), stderr: '' },
  });
  assert.deepStrictEqual(postFeedback.response, {});
  assert.match(postFeedback.stderr, /Check heading hierarchy/);
  const postBlock = await invoke({
    mode: 'post-tool-use',
    hook: 'post:hookify-runtime',
    child: { status: 0, stdout: JSON.stringify({ decision: 'block', reason: 'Rule violation' }), stderr: '' },
  });
  assert.deepStrictEqual(postBlock.response, {});
  assert.match(postBlock.stderr, /Rule violation/);
  const skillReadTrack = await invoke({
    mode: 'post-tool-use',
    hook: 'post:skill:track',
    raw: JSON.stringify({ toolCall: { name: 'view_file', args: { Path: '/repo/skills/tdd-workflow/SKILL.md' } } }),
    child: { status: 0, stdout: '', stderr: '' },
  });
  const trackedPayload = JSON.parse(skillReadTrack.spawnOptions.input);
  assert.strictEqual(trackedPayload.tool_name, 'Skill');
  assert.strictEqual(trackedPayload.tool_input.skill_id, 'tdd-workflow');
  assert.deepStrictEqual(skillReadTrack.spawnCalls[0].args, [
    path.join(path.dirname(bridgePath), 'run-with-flags.js'),
    'post:skill:track', 'scripts/hooks/skill-run-tracker.js', 'minimal,standard,strict',
  ]);
  assert.strictEqual(skillReadTrack.spawnOptions.env.ECC_PLUGIN_ROOT, path.resolve(path.dirname(bridgePath), '../..'));
  const qualityGate = await invoke({ mode: 'post-tool-use', hook: 'post:quality-gate', child: { status: 0, stderr: '' } });
  assert.strictEqual(qualityGate.response && typeof qualityGate.response, 'object');
  assert.strictEqual(qualityGate.spawnCalls.length, 1);
  assert.strictEqual(qualityGate.spawnCalls[0].args[0], path.join(path.dirname(bridgePath), 'quality-gate.js'));
  assert.deepStrictEqual((await invoke({ mode: 'stop', hook: 'stop:format-typecheck', child: { status: 0, stderr: '' } })).response, { decision: 'allow' });
  for (const hook of ['stop:check-console-log', 'stop:format-typecheck']) {
    const stop = await invoke({ mode: 'stop', hook, child: { status: 0, stderr: 'Remove console.log' } });
    assert.deepStrictEqual(stop.response, { decision: 'continue', reason: 'Remove console.log' });
  }
  const { resolveTurnDedupeKey, claimTurnDedupeSlot } = require(bridgePath);
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'grep_search', args: {} } }).tool_name, 'Grep');
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'find_by_name', args: {} } }).tool_name, 'Glob');
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'invoke_subagent', args: {} } }).tool_name, 'Task');
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'read_url_content', args: {} } }).tool_name, 'WebFetch');
  assert.strictEqual(adaptAntigravityInputToEcc({ toolCall: { name: 'search_web', args: {} } }).tool_name, 'WebSearch');
  assert.strictEqual(resolveTurnDedupeKey('pre-tool-use', 'pre:bash:dispatcher', { conversationId: 'c1', stepIdx: 1 }), null);
  const explicitBashOnWindows = await invoke({
    hook: 'pre:bash:dispatcher',
    platform: 'win32',
    raw: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -r build', Shell: 'bash' } } }),
    classifyPowerShell: () => ['powershell.remove-item.recurse'],
    result: { exitCode: 0 },
  });
  assert.strictEqual(explicitBashOnWindows.response.decision, 'allow');
  assert.strictEqual(explicitBashOnWindows.hookCalls, 1);
  const defaultShellOnWindows = await invoke({
    hook: 'pre:bash:dispatcher',
    platform: 'win32',
    raw: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -r build' } } }),
    classifyPowerShell: () => ['powershell.remove-item.recurse'],
    result: { exitCode: 0 },
  });
  assert.strictEqual(defaultShellOnWindows.hookCalls, 2);
  const startKey = resolveTurnDedupeKey('session-start', 'session:start', { conversationId: 'c1' }, {});
  assert.ok(startKey);
  const dedupeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-dedupe-test-'));
  try {
    assert.strictEqual(claimTurnDedupeSlot(startKey, dedupeDir), true);
    assert.strictEqual(claimTurnDedupeSlot(startKey, dedupeDir), false);
  } finally {
    fs.rmSync(dedupeDir, { recursive: true, force: true });
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bridge-'));
  const conversationId = path.basename(root);
  const accumulator = path.join(os.tmpdir(), `ecc-edited-${conversationId}.txt`);
  const target = path.join(root, 'component.js');
  const setupFile = path.join(root, 'setup.json');
  fs.writeFileSync(setupFile, JSON.stringify({ hooks: { disabled: ['pre:write:doc-file-warning'] } }));
  const payload = { conversationId, workspacePaths: [root], toolCall: { name: 'multi_replace_file_content', args: { TargetFile: target } } };
  const cli = (mode, hook, input = payload, extraEnv = {}) => {
    const child = spawnSync(process.execPath, [bridgePath, '--mode', mode, '--hook', hook], {
      input: JSON.stringify(input), encoding: 'utf8',
      env: { ...process.env, ECC_HOOKS_ENABLED: 'true', ECC_DISABLED_HOOKS: '', ECC_HOOK_CONFIG: path.join(root, 'absent.json'), ECC_DRY_RUN: '0', GATEGUARD_STATE_DIR: root, GATEGUARD_DISABLED: '0', GATEGUARD_EXEMPT_PATHS: '', ...extraEnv },
    });
    assert.strictEqual(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  try {
    assert.strictEqual(cli('pre-tool-use', 'pre:edit-write:gateguard-fact-force').decision, 'deny');
    const eslintConfig = path.join(root, 'eslint.config.js');
    fs.writeFileSync(eslintConfig, 'module.exports = [];\n');
    const minimalConfigGuard = cli('pre-tool-use', 'pre:config-protection', {
      conversationId,
      workspacePaths: [root],
      toolCall: { name: 'edit_file', args: { TargetFile: eslintConfig } },
    }, { ECC_HOOK_PROFILE: 'minimal' });
    assert.strictEqual(minimalConfigGuard.decision, 'deny');
    assert.match(minimalConfigGuard.reason, /Modifying eslint\.config\.js is not allowed/);
    assert.strictEqual(cli('pre-tool-use', 'pre:bash:dispatcher', {
      conversationId,
      toolCall: { name: 'run_command', args: { Shell: 'powershell', CommandLine: 'Remove-Item -Recurse -Force ./build' } },
    }).decision, 'deny');
    const suppressedBySetup = cli('pre-tool-use', 'pre:write:doc-file-warning', {
      toolCall: { name: 'write_to_file', args: { TargetFile: path.join(root, 'NOTES.md') } },
    }, { ECC_HOOK_CONFIG: setupFile });
    assert.strictEqual(suppressedBySetup.decision, 'allow');
    assert.strictEqual(suppressedBySetup.reason, undefined);
    const warning = cli('pre-tool-use', 'pre:write:doc-file-warning', { toolCall: { name: 'write_to_file', args: { TargetFile: path.join(root, 'NOTES.md') } } });
    assert.match(warning.reason, /Ad-hoc documentation/);
    assert.strictEqual(cli('pre-tool-use', 'pre:config-protection', payload, { ECC_HOOK_INPUT_MAX_BYTES: '2' }).decision, 'deny');
    // #4096: an existing config reached through write_file/edit_file + Path must be protected.
    const eslintrc = path.join(root, '.eslintrc.json');
    fs.writeFileSync(eslintrc, '{}\n');
    for (const toolCall of [
      { name: 'write_file', args: { Path: eslintrc, Content: '{"rules":{}}' } },
      { name: 'edit_file', args: { Path: eslintrc, Target: '{}', Replacement: '{"rules":{}}' } },
    ]) {
      assert.strictEqual(cli('pre-tool-use', 'pre:config-protection', { workspacePaths: [root], toolCall }).decision, 'deny', toolCall.name);
    }
    // A large ordinary write that fits the bridge's stdin limit must still fit config-protection's.
    const large = { workspacePaths: [root], toolCall: { name: 'write_file', args: { Path: path.join(root, 'big.js'), Content: 'a'.repeat(600000) } } };
    assert.strictEqual(cli('pre-tool-use', 'pre:config-protection', large).decision, 'allow');
    cli('post-tool-use', 'post:edit:accumulator');
    assert.strictEqual(fs.readFileSync(accumulator, 'utf8').trim(), target);
    cli('stop', 'stop:format-typecheck', { conversationId });
    assert.ok(!fs.existsSync(accumulator) || fs.readFileSync(accumulator, 'utf8') === '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(accumulator, { force: true });
  }
  console.log('antigravity-hook-bridge regression checks passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
