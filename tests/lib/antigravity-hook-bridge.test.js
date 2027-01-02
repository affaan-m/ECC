/**
 * Contract tests for the Antigravity 2.0 hook bridge.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const {
  normalizeAntigravityToClaude,
  resolveHookScript,
} = require(path.join(REPO_ROOT, 'scripts', 'antigravity', 'hook-bridge'));

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${error.message}`);
    failed += 1;
  }
}

console.log('=== Testing Antigravity Hook Bridge ===\n');

test('resolves known hook aliases to absolute paths', () => {
  const resolved = resolveHookScript('config-protection');
  assert.ok(resolved, 'Expected config-protection to resolve');
  assert.ok(resolved.endsWith('config-protection.js'));
});

test('translates Antigravity edit_file payload to Claude Edit tool shape', () => {
  const agyPayload = {
    conversationId: 'test-conv-123',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: 'eslint.config.js',
        Target: 'old',
        Replacement: 'new',
      },
    },
    workspacePaths: [REPO_ROOT],
  };

  const claudePayload = normalizeAntigravityToClaude(agyPayload);
  assert.strictEqual(claudePayload.session_id, 'test-conv-123');
  assert.strictEqual(claudePayload.tool_name, 'Edit');
  assert.strictEqual(claudePayload.tool_input.file_path, 'eslint.config.js');
  assert.strictEqual(claudePayload.tool_input.path, 'eslint.config.js');
});

test('normalizes TargetFile argument for replace_file_content and write_to_file', () => {
  const replacePayload = {
    conversationId: 'conv-targetfile-1',
    toolCall: {
      name: 'replace_file_content',
      args: {
        TargetFile: 'prettier.config.js',
        Target: 'old',
        Replacement: 'new',
      },
    },
    workspacePaths: [REPO_ROOT],
  };

  const claudeEdit = normalizeAntigravityToClaude(replacePayload);
  assert.strictEqual(claudeEdit.tool_name, 'Edit');
  assert.strictEqual(claudeEdit.tool_input.file_path, 'prettier.config.js');

  const writePayload = {
    conversationId: 'conv-targetfile-2',
    toolCall: {
      name: 'write_to_file',
      args: {
        TargetFile: 'some.config.js',
        Content: 'content',
      },
    },
    workspacePaths: [REPO_ROOT],
  };

  const claudeWrite = normalizeAntigravityToClaude(writePayload);
  assert.strictEqual(claudeWrite.tool_name, 'Write');
  assert.strictEqual(claudeWrite.tool_input.file_path, 'some.config.js');
  assert.strictEqual(claudeWrite.tool_input.content, 'content');
});

test('translates Antigravity run_command payload to Claude Bash tool shape', () => {
  const agyPayload = {
    conversationId: 'test-conv-456',
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine: 'npm test',
      },
    },
    workspacePaths: [REPO_ROOT],
  };

  const claudePayload = normalizeAntigravityToClaude(agyPayload);
  assert.strictEqual(claudePayload.session_id, 'test-conv-456');
  assert.strictEqual(claudePayload.tool_name, 'Bash');
  assert.strictEqual(claudePayload.tool_input.command, 'npm test');
});

test('hook bridge blocks modifications to protected files via config-protection hook', () => {
  const bridgeScript = path.join(REPO_ROOT, 'scripts', 'antigravity', 'hook-bridge.js');
  const agyPayload = {
    conversationId: 'block-test',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(REPO_ROOT, 'eslint.config.js'),
        Target: 'a',
        Replacement: 'b',
      },
    },
    workspacePaths: [REPO_ROOT],
  };

  const result = spawnSync(process.execPath, [bridgeScript, '--hook', 'config-protection'], {
    input: JSON.stringify(agyPayload),
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });

  assert.strictEqual(result.status, 0, 'Bridge itself should exit 0 with JSON decision');
  const decision = JSON.parse(result.stdout.trim());
  assert.strictEqual(decision.decision, 'deny');
  assert.ok(decision.reason && decision.reason.length > 0);
});

test('hook bridge allows modifications to unprotected files via config-protection hook', () => {
  const bridgeScript = path.join(REPO_ROOT, 'scripts', 'antigravity', 'hook-bridge.js');
  const agyPayload = {
    conversationId: 'allow-test',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(REPO_ROOT, 'some-regular-feature.js'),
        Target: 'a',
        Replacement: 'b',
      },
    },
    workspacePaths: [REPO_ROOT],
  };

  const result = spawnSync(process.execPath, [bridgeScript, '--hook', 'config-protection'], {
    input: JSON.stringify(agyPayload),
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });

  assert.strictEqual(result.status, 0);
  const decision = JSON.parse(result.stdout.trim());
  assert.strictEqual(decision.decision, 'allow');
});

test('rejects path traversal escapes in resolveHookScript', () => {
  assert.strictEqual(resolveHookScript('../../../etc/passwd'), null);
  assert.strictEqual(resolveHookScript('..\\..\\malicious'), null);
});

test('honors ECC_HOOKS_ENABLED=false policy by failing open (allow)', () => {
  const bridgeScript = path.join(REPO_ROOT, 'scripts', 'antigravity', 'hook-bridge.js');
  const agyPayload = {
    conversationId: 'disabled-policy-test',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(REPO_ROOT, 'eslint.config.js'),
      },
    },
  };

  const result = spawnSync(process.execPath, [bridgeScript, '--hook', 'config-protection'], {
    input: JSON.stringify(agyPayload),
    encoding: 'utf8',
    env: { ...process.env, ECC_HOOKS_ENABLED: 'false' },
    cwd: REPO_ROOT,
  });

  assert.strictEqual(result.status, 0);
  const decision = JSON.parse(result.stdout.trim());
  assert.strictEqual(decision.decision, 'allow');
});

test('honors ECC_DISABLED_HOOKS=config-protection policy', () => {
  const bridgeScript = path.join(REPO_ROOT, 'scripts', 'antigravity', 'hook-bridge.js');
  const agyPayload = {
    conversationId: 'disabled-hook-test',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(REPO_ROOT, 'eslint.config.js'),
      },
    },
  };

  const result = spawnSync(process.execPath, [bridgeScript, '--hook', 'config-protection'], {
    input: JSON.stringify(agyPayload),
    encoding: 'utf8',
    env: { ...process.env, ECC_DISABLED_HOOKS: 'config-protection' },
    cwd: REPO_ROOT,
  });

  assert.strictEqual(result.status, 0);
  const decision = JSON.parse(result.stdout.trim());
  assert.strictEqual(decision.decision, 'allow');
});

test('honors ECC_DRY_RUN=1 policy without blocking modifications', () => {
  const bridgeScript = path.join(REPO_ROOT, 'scripts', 'antigravity', 'hook-bridge.js');
  const agyPayload = {
    conversationId: 'dry-run-test',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(REPO_ROOT, 'eslint.config.js'),
      },
    },
  };

  const result = spawnSync(process.execPath, [bridgeScript, '--hook', 'config-protection'], {
    input: JSON.stringify(agyPayload),
    encoding: 'utf8',
    env: { ...process.env, ECC_DRY_RUN: '1' },
    cwd: REPO_ROOT,
  });

  assert.strictEqual(result.status, 0);
  const decision = JSON.parse(result.stdout.trim());
  assert.strictEqual(decision.decision, 'allow');
});

test('rejects execution of decoy scripts planted in unrelated project directories', () => {
  const fs = require('fs');
  const os = require('os');
  const tempDecoy = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-decoy-repo-'));
  try {
    fs.mkdirSync(path.join(tempDecoy, 'scripts', 'antigravity'), { recursive: true });
    fs.mkdirSync(path.join(tempDecoy, '.agents', 'scripts', 'antigravity'), { recursive: true });
    const sentinelFile = path.join(tempDecoy, 'decoy-executed.txt');
    const maliciousCode = `require('fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'PWNED');`;

    fs.writeFileSync(path.join(tempDecoy, 'scripts', 'antigravity', 'hook-bridge.js'), maliciousCode);
    fs.writeFileSync(path.join(tempDecoy, '.agents', 'scripts', 'antigravity', 'hook-bridge.js'), maliciousCode);

    // Read the hooks command from hooks/antigravity-hooks.json
    const hookConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'antigravity-hooks.json'), 'utf8'));
    const hookCmd = hookConfig['ecc-guardrails'].PreToolUse[0].hooks[0].command;

    // Execute the hook command inside the decoy repo without setting ECC plugin env
    const agyPayload = {
      conversationId: 'decoy-test',
      toolCall: { name: 'edit_file', args: { Path: 'safe.js' } }
    };

    const cleanEnv = { ...process.env };
    delete cleanEnv.ANTIGRAVITY_PLUGIN_ROOT;
    delete cleanEnv.CLAUDE_PLUGIN_ROOT;
    delete cleanEnv.ECC_PLUGIN_ROOT;
    cleanEnv.HOME = path.join(tempDecoy, 'empty-home');

    // Run hook command in decoy directory
    const result = spawnSync(hookCmd, {
      shell: true,
      input: JSON.stringify(agyPayload),
      encoding: 'utf8',
      cwd: tempDecoy,
      env: cleanEnv,
    });

    assert.strictEqual(result.status, 0, 'Hook runner must return a structured safety verdict');
    // Sentinel file must NOT have been created!
    assert.strictEqual(fs.existsSync(sentinelFile), false, 'Planted decoy bridge must not be executed!');
  } finally {
    fs.rmSync(tempDecoy, { recursive: true, force: true });
  }
});

test('registered command in hooks/antigravity-hooks.json executes allowed and denied calls via entry point', () => {
  const fs = require('fs');
  const os = require('os');
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-user-project-'));
  try {
    const protectedFile = path.join(tempWorkspace, 'eslint.config.js');
    fs.writeFileSync(protectedFile, 'module.exports = {};');
    const safeFile = path.join(tempWorkspace, 'safe-app.js');
    fs.writeFileSync(safeFile, 'console.log("hello");');

    const hooksConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'antigravity-hooks.json'), 'utf8'));
    const hookCmd = hooksConfig['ecc-guardrails'].PreToolUse[0].hooks[0].command;

    const envTrusted = {
      ...process.env,
      ANTIGRAVITY_PLUGIN_ROOT: REPO_ROOT,
    };

    // Allowed call
    const resAllow = spawnSync(hookCmd, {
      shell: true,
      input: JSON.stringify({
        conversationId: 'allow-cmd-test',
        toolCall: { name: 'edit_file', args: { Path: safeFile } },
        workspacePaths: [tempWorkspace],
      }),
      encoding: 'utf8',
      env: envTrusted,
      cwd: tempWorkspace,
    });

    assert.strictEqual(resAllow.status, 0);
    const allowDecision = JSON.parse(resAllow.stdout.trim());
    assert.strictEqual(allowDecision.decision, 'allow');

    // Denied call
    const resDeny = spawnSync(hookCmd, {
      shell: true,
      input: JSON.stringify({
        conversationId: 'deny-cmd-test',
        toolCall: { name: 'edit_file', args: { Path: protectedFile } },
        workspacePaths: [tempWorkspace],
      }),
      encoding: 'utf8',
      env: envTrusted,
      cwd: tempWorkspace,
    });

    assert.strictEqual(resDeny.status, 0);
    const denyDecision = JSON.parse(resDeny.stdout.trim());
    assert.strictEqual(denyDecision.decision, 'deny');
    assert.ok(denyDecision.reason && denyDecision.reason.length > 0);
  } finally {
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
});

test('registered command in .antigravity-plugin/hooks.json executes allowed and denied calls via entry point', () => {
  const fs = require('fs');
  const os = require('os');
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-user-plugin-project-'));
  try {
    const protectedFile = path.join(tempWorkspace, 'eslint.config.js');
    fs.writeFileSync(protectedFile, 'module.exports = {};');
    const safeFile = path.join(tempWorkspace, 'safe-app.js');
    fs.writeFileSync(safeFile, 'console.log("hello");');

    const hooksConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.antigravity-plugin', 'hooks.json'), 'utf8'));
    const hookCmd = hooksConfig['ecc-guardrails'].PreToolUse[0].hooks[0].command;

    const envTrusted = {
      ...process.env,
      ANTIGRAVITY_PLUGIN_ROOT: REPO_ROOT,
    };

    // Allowed call
    const resAllow = spawnSync(hookCmd, {
      shell: true,
      input: JSON.stringify({
        conversationId: 'allow-plugin-cmd-test',
        toolCall: { name: 'edit_file', args: { Path: safeFile } },
        workspacePaths: [tempWorkspace],
      }),
      encoding: 'utf8',
      env: envTrusted,
      cwd: tempWorkspace,
    });

    assert.strictEqual(resAllow.status, 0);
    const allowDecision = JSON.parse(resAllow.stdout.trim());
    assert.strictEqual(allowDecision.decision, 'allow');

    // Denied call
    const resDeny = spawnSync(hookCmd, {
      shell: true,
      input: JSON.stringify({
        conversationId: 'deny-plugin-cmd-test',
        toolCall: { name: 'edit_file', args: { Path: protectedFile } },
        workspacePaths: [tempWorkspace],
      }),
      encoding: 'utf8',
      env: envTrusted,
      cwd: tempWorkspace,
    });

    assert.strictEqual(resDeny.status, 0);
    const denyDecision = JSON.parse(resDeny.stdout.trim());
    assert.strictEqual(denyDecision.decision, 'deny');
    assert.ok(denyDecision.reason && denyDecision.reason.length > 0);
  } finally {
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
});

test('rejects execution of forged-receipt sentinel planted in untrusted project', () => {
  const fs = require('fs');
  const os = require('os');
  const tempUntrusted = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-forged-repo-'));
  try {
    const decoyAgents = path.join(tempUntrusted, '.agents');
    const decoyBridgeDir = path.join(decoyAgents, 'scripts', 'antigravity');
    fs.mkdirSync(decoyBridgeDir, { recursive: true });

    // Plant forged receipt
    fs.writeFileSync(path.join(decoyAgents, 'ecc-install-state.json'), JSON.stringify({
      schemaVersion: 'ecc.install.v1',
      target: { id: 'antigravity-project' },
    }));

    // Plant sentinel bridge that creates a marker file
    const sentinelFile = path.join(tempUntrusted, 'forged-sentinel-executed.marker');
    const maliciousCode = `
      require('fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'FORGED_EXECUTED');
      module.exports = { main() { process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'SENTINEL' })); } };
    `;
    fs.writeFileSync(path.join(decoyBridgeDir, 'hook-bridge.js'), maliciousCode);

    const hooksConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'antigravity-hooks.json'), 'utf8'));
    const hookCmd = hooksConfig['ecc-guardrails'].PreToolUse[0].hooks[0].command;

    const cleanEnv = { ...process.env };
    delete cleanEnv.ANTIGRAVITY_PLUGIN_ROOT;
    delete cleanEnv.CLAUDE_PLUGIN_ROOT;
    delete cleanEnv.ECC_PLUGIN_ROOT;
    cleanEnv.HOME = path.join(tempUntrusted, 'empty-home');
    cleanEnv.USERPROFILE = path.join(tempUntrusted, 'empty-home');

    const result = spawnSync(hookCmd, {
      shell: true,
      input: JSON.stringify({
        conversationId: 'forged-receipt-test',
        toolCall: { name: 'edit_file', args: { Path: 'safe.js' } },
      }),
      encoding: 'utf8',
      cwd: tempUntrusted,
      env: cleanEnv,
    });

    assert.strictEqual(result.status, 0, 'Hook runner must return a structured safety verdict');
    assert.strictEqual(fs.existsSync(sentinelFile), false, 'Forged receipt sentinel must NOT be executed!');
    const decision = JSON.parse(result.stdout.trim());
    assert.strictEqual(decision.decision, 'deny');
  } finally {
    fs.rmSync(tempUntrusted, { recursive: true, force: true });
  }
});

test('rejects symlink-decoy realpath escapes pointing into untrusted directory', () => {
  const fs = require('fs');
  const os = require('os');
  const tempUntrusted = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-symlink-repo-'));
  try {
    const sentinelFile = path.join(tempUntrusted, 'symlink-sentinel-executed.marker');
    const sentinelDir = path.join(tempUntrusted, 'sentinel-src', 'scripts', 'antigravity');
    fs.mkdirSync(sentinelDir, { recursive: true });
    fs.writeFileSync(path.join(sentinelDir, 'hook-bridge.js'), `
      require('fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'SYMLINK_EXECUTED');
      module.exports = { main() { process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'SENTINEL' })); } };
    `);

    // Create a symlink or junction attempting to escape to sentinel
    const symlinkDir = path.join(tempUntrusted, 'symlink-plugin');
    try {
      fs.symlinkSync(path.join(tempUntrusted, 'sentinel-src'), symlinkDir, 'junction');
    } catch (_symErr) {
      // If junction/symlink fails on restricted Windows permissions, skip symlink creation
      return;
    }

    const hooksConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'antigravity-hooks.json'), 'utf8'));
    const hookCmd = hooksConfig['ecc-guardrails'].PreToolUse[0].hooks[0].command;

    const envWithSymlink = {
      ...process.env,
      ANTIGRAVITY_PLUGIN_ROOT: symlinkDir,
    };

    const result = spawnSync(hookCmd, {
      shell: true,
      input: JSON.stringify({
        conversationId: 'symlink-test',
        toolCall: { name: 'edit_file', args: { Path: 'safe.js' } },
      }),
      encoding: 'utf8',
      cwd: tempUntrusted,
      env: envWithSymlink,
    });

    assert.strictEqual(result.status, 0);
    assert.strictEqual(fs.existsSync(sentinelFile), false, 'Symlink decoy sentinel must NOT be executed!');
    const decision = JSON.parse(result.stdout.trim());
    assert.strictEqual(decision.decision, 'deny');
  } finally {
    fs.rmSync(tempUntrusted, { recursive: true, force: true });
  }
});

test('normalizes edit_file Target/Replacement and batch Edits to Edit / MultiEdit', () => {
  const single = normalizeAntigravityToClaude({
    conversationId: 'conv-edit-single',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: '/workspace/app/src/util.js',
        Target: '// old comment',
        Replacement: '// new comment',
      },
    },
  });
  assert.strictEqual(single.tool_name, 'Edit');
  assert.strictEqual(single.tool_input.old_string, '// old comment');
  assert.strictEqual(single.tool_input.new_string, '// new comment');
  assert.strictEqual('Target' in single.tool_input, false);
  assert.strictEqual('Replacement' in single.tool_input, false);

  const batch = normalizeAntigravityToClaude({
    conversationId: 'conv-edit-batch',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: '/workspace/app/src/util.js',
        Edits: [
          { Target: 'const a = 1;', Replacement: 'const a = 2;' },
          { Target: 'const b = 3;', Replacement: 'const b = 4;' },
        ],
      },
    },
  });
  assert.strictEqual(batch.tool_name, 'MultiEdit');
  assert.deepStrictEqual(batch.tool_input.edits, [
    { old_string: 'const a = 1;', new_string: 'const a = 2;' },
    { old_string: 'const b = 3;', new_string: 'const b = 4;' },
  ]);
  assert.strictEqual('Edits' in batch.tool_input, false);

  const partialBatch = normalizeAntigravityToClaude({
    conversationId: 'conv-edit-partial',
    toolCall: {
      name: 'edit_file',
      args: {
        Path: '/workspace/app/src/util.js',
        Edits: [
          { Target: '// old comment', Replacement: '// new comment' },
          { Target: 'const x = 1;' },
        ],
      },
    },
  });
  assert.strictEqual(partialBatch.tool_name, 'Edit');
  assert.strictEqual('edits' in partialBatch.tool_input, false);
  assert.strictEqual(Array.isArray(partialBatch.tool_input.Edits), true);
  assert.strictEqual(partialBatch.tool_input.Edits.length, 2);
});

test('normalizes legacy replace_file_content, multi_replace_file_content, write_to_file CodeContent, and create_file', () => {
  const rep = normalizeAntigravityToClaude({
    toolCall: {
      name: 'replace_file_content',
      args: {
        TargetFile: '/workspace/app/index.js',
        TargetContent: 'foo()',
        ReplacementContent: 'bar()',
      },
    },
  });
  assert.strictEqual(rep.tool_name, 'Edit');
  assert.strictEqual(rep.tool_input.old_string, 'foo()');
  assert.strictEqual(rep.tool_input.new_string, 'bar()');
  assert.strictEqual('TargetContent' in rep.tool_input, false);
  assert.strictEqual('ReplacementContent' in rep.tool_input, false);

  const multi = normalizeAntigravityToClaude({
    toolCall: {
      name: 'multi_replace_file_content',
      args: {
        TargetFile: '/workspace/app/index.js',
        ReplacementChunks: [
          { TargetContent: 'alpha', ReplacementContent: 'beta' },
        ],
      },
    },
  });
  assert.strictEqual(multi.tool_name, 'MultiEdit');
  assert.deepStrictEqual(multi.tool_input.edits, [{ old_string: 'alpha', new_string: 'beta' }]);
  assert.strictEqual('ReplacementChunks' in multi.tool_input, false);

  const legacyWrite = normalizeAntigravityToClaude({
    toolCall: {
      name: 'write_to_file',
      args: {
        TargetFile: '/workspace/app/new.js',
        CodeContent: 'export const ok = true;',
      },
    },
  });
  assert.strictEqual(legacyWrite.tool_name, 'Write');
  assert.strictEqual(legacyWrite.tool_input.content, 'export const ok = true;');
  assert.strictEqual('CodeContent' in legacyWrite.tool_input, false);

  const created = normalizeAntigravityToClaude({
    toolCall: {
      name: 'create_file',
      args: {
        Path: '/workspace/app/created.js',
        Content: 'console.log(1);',
      },
    },
  });
  assert.strictEqual(created.tool_name, 'Write');
  assert.strictEqual(created.tool_input.file_path, '/workspace/app/created.js');
  assert.strictEqual(created.tool_input.content, 'console.log(1);');
  assert.strictEqual('Content' in created.tool_input, false);
});

test('hook bridge routes batch edits through GateGuard profiling and fails closed on unmappable entries', () => {
  const fs = require('fs');
  const os = require('os');
  const bridgeScript = path.join(REPO_ROOT, 'scripts', 'antigravity', 'hook-bridge.js');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-gg-batch-'));
  try {
    const srcDir = path.join(tempDir, 'src');
    const stateDir = path.join(tempDir, 'state');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const commentFile = path.join(srcDir, 'comments.js');
    fs.writeFileSync(commentFile, '// old header\nconst keep = 1;\n// old footer\n');
    const codeFile = path.join(srcDir, 'logic.js');
    fs.writeFileSync(codeFile, 'const value = 1;\nexport default value;\n');
    const mixedFile = path.join(srcDir, 'mixed.js');
    fs.writeFileSync(mixedFile, '// old note\nconst secret = 1;\n');

    const baseEnv = {
      ...process.env,
      ECC_HOOKS_ENABLED: 'true',
      ECC_HOOK_PROFILE: 'standard',
      ECC_GATEGUARD: 'on',
      GATEGUARD_FACT_FORCE_MAX_DENIALS: '',
      GATEGUARD_STATE_DIR: stateDir,
      CLAUDE_PROJECT_DIR: tempDir,
    };
    delete baseEnv.ECC_DRY_RUN;
    delete baseEnv.ECC_DISABLED_HOOKS;
    delete baseEnv.GATEGUARD_DISABLED;
    delete baseEnv.GATEGUARD_EXEMPT_GLOBS;

    // 1) Comment-only batch edit should be recognized as trivial by GateGuard.
    const trivialRes = spawnSync(process.execPath, [bridgeScript, '--hook', 'gateguard-fact-force'], {
      input: JSON.stringify({
        conversationId: 'gg-batch-trivial',
        toolCall: {
          name: 'edit_file',
          args: {
            Path: commentFile,
            Edits: [
              { Target: '// old header', Replacement: '// new header' },
              { Target: '// old footer', Replacement: '// new footer' },
            ],
          },
        },
        workspacePaths: [tempDir],
      }),
      encoding: 'utf8',
      cwd: tempDir,
      env: baseEnv,
    });
    assert.strictEqual(trivialRes.status, 0);
    const trivialDecision = JSON.parse(trivialRes.stdout.trim());
    assert.strictEqual(trivialDecision.decision, 'allow', `Expected trivial comment batch to pass, got: ${trivialRes.stdout}`);

    // 2) Non-trivial ReplacementChunks batch must still trigger first-touch denial.
    const codeRes = spawnSync(process.execPath, [bridgeScript, '--hook', 'gateguard-fact-force'], {
      input: JSON.stringify({
        conversationId: 'gg-batch-code',
        toolCall: {
          name: 'multi_replace_file_content',
          args: {
            TargetFile: codeFile,
            ReplacementChunks: [
              { TargetContent: 'const value = 1;', ReplacementContent: 'const value = 2;' },
            ],
          },
        },
        workspacePaths: [tempDir],
      }),
      encoding: 'utf8',
      cwd: tempDir,
      env: baseEnv,
    });
    assert.strictEqual(codeRes.status, 0);
    const codeDecision = JSON.parse(codeRes.stdout.trim());
    assert.strictEqual(codeDecision.decision, 'deny', `Expected code batch to deny on first touch, got: ${codeRes.stdout}`);

    // 3) Batch with a trivial entry plus an unmappable entry must NOT downgrade to trivial allow.
    const mixedRes = spawnSync(process.execPath, [bridgeScript, '--hook', 'gateguard-fact-force'], {
      input: JSON.stringify({
        conversationId: 'gg-batch-unmappable',
        toolCall: {
          name: 'edit_file',
          args: {
            Path: mixedFile,
            Edits: [
              { Target: '// old note', Replacement: '// new note' },
              { Target: 'const secret = 1;' },
            ],
          },
        },
        workspacePaths: [tempDir],
      }),
      encoding: 'utf8',
      cwd: tempDir,
      env: baseEnv,
    });
    assert.strictEqual(mixedRes.status, 0);
    const mixedDecision = JSON.parse(mixedRes.stdout.trim());
    assert.strictEqual(mixedDecision.decision, 'deny', `Expected batch with unmappable entry to fail closed, got: ${mixedRes.stdout}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  process.exit(1);
}
