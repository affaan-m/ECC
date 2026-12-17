/**
 * Tests for scripts/lib/install-targets/omp-home.js and
 * scripts/lib/omp-adapt-agents.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { getInstallTargetAdapter } = require('../../scripts/lib/install-targets/registry');
const { adaptFrontmatter } = require('../../scripts/lib/omp-adapt-agents');

// The omp adapter modules are .ts (omp/Bun strips types at runtime). Node
// needs >= 22.18 for type stripping; skip the helper unit tests on older
// runtimes instead of failing the suite.
let adapterModules = null;
try {
  adapterModules = {
    bridge: require('../../integrations/omp/mcp-bridge.ts'),
    detect: require('../../integrations/omp/mcp-detect.ts'),
    translate: require('../../integrations/omp/translate.ts'),
    entry: require('../../integrations/omp/ecc-hooks.ts'),
  };
} catch {
  adapterModules = null;
}

const HOME_DIR = '/Users/example';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed += 1;
  }
}

function normalizedPaths(operations) {
  return operations.map(operation => String(operation.sourceRelativePath).replace(/\\/g, '/'));
}

function planModules() {
  return [
    { id: 'agents-core', paths: ['.agents', 'agents', 'AGENTS.md'] },
    { id: 'commands-core', paths: ['commands'] },
    { id: 'workflow-quality', paths: ['skills/tdd-workflow'] },
    { id: 'mcp', paths: ['mcp-configs', '.mcp.json'] },
    { id: 'platform-configs', paths: ['.codex', '.qwen'] },
  ];
}

function runTests() {
  console.log('\n=== Testing omp-home install target ===\n');
  const adapter = getInstallTargetAdapter('omp');

  test('resolves omp adapter root and install-state path from home dir', () => {
    assert.strictEqual(adapter.id, 'omp-home');
    assert.strictEqual(adapter.target, 'omp');
    assert.strictEqual(adapter.kind, 'home');
    assert.strictEqual(
      adapter.resolveRoot({ homeDir: HOME_DIR }),
      path.join(HOME_DIR, '.omp', 'agent')
    );
    assert.strictEqual(
      adapter.getInstallStatePath({ homeDir: HOME_DIR }),
      path.join(HOME_DIR, '.omp', 'agent', 'ecc-install-state.json')
    );
  });

  test('plans agent projection and skips MCP, foreign-platform, and .agents sources without hook consent', () => {
    const operations = adapter.planOperations({
      homeDir: HOME_DIR,
      repoRoot: REPO_ROOT,
      modules: planModules(),
    });
    const sources = normalizedPaths(operations);

    assert.ok(sources.includes('agents'), 'should keep the agents directory');
    assert.ok(sources.includes('commands'), 'should keep commands');
    assert.ok(sources.includes('skills/tdd-workflow'), 'should keep skill directories');
    assert.ok(sources.includes('AGENTS.md'), 'should keep AGENTS.md');
    assert.ok(!sources.includes('.agents'), '.agents must never be copied into a harness home');
    assert.ok(!sources.includes('mcp-configs'), 'MCP config is not installed for omp');
    assert.ok(!sources.includes('.mcp.json'), 'root MCP file is not installed for omp');
    assert.ok(!sources.includes('.codex'), 'foreign platform config must be filtered');
    assert.ok(!sources.includes('.qwen'), 'foreign platform config must be filtered');

    const agentsOperation = operations.find(operation => normalizedPaths([operation])[0] === 'agents');
    assert.strictEqual(agentsOperation.contentTransform, 'omp-agent-frontmatter');
    const commandsOperation = operations.find(operation => normalizedPaths([operation])[0] === 'commands');
    assert.strictEqual(commandsOperation.contentTransform, undefined);

    assert.ok(
      !operations.some(operation => String(operation.sourceRelativePath).includes('integrations/omp')),
      'hook adapter must not install without hook consent'
    );
    assert.ok(
      !operations.some(operation => String(operation.destinationPath).endsWith('ecc-install.json')),
      'install receipt must not install without hook consent'
    );
  });

  test('plans every adapter module and the receipt with trust plus hook consent', () => {
    const operations = adapter.planOperations({
      homeDir: HOME_DIR,
      repoRoot: REPO_ROOT,
      modules: planModules(),
      trust: true,
      consent: { hooks: true },
    });

    const targetRoot = path.join(HOME_DIR, '.omp', 'agent');
    const adapterOperations = operations.filter(operation => {
      const source = normalizedPaths([operation])[0];
      return source.startsWith('integrations/omp/') && !source.endsWith('ecc-install.json');
    });
    assert.ok(adapterOperations.length > 1, 'the adapter module set must install together');

    const moduleFiles = fs
      .readdirSync(path.join(REPO_ROOT, 'integrations', 'omp'))
      .filter(name => /\.(ts|js)$/.test(name))
      .sort();
    assert.deepStrictEqual(
      adapterOperations.map(operation => normalizedPaths([operation])[0]).sort(),
      moduleFiles.map(name => `integrations/omp/${name}`),
      'every adapter module file must be planned'
    );
    for (const operation of adapterOperations) {
      const source = normalizedPaths([operation])[0];
      assert.strictEqual(
        operation.destinationPath,
        path.join(targetRoot, 'hooks', 'pre', path.posix.basename(source)),
        `adapter module ${source} must keep the sibling layout under hooks/pre/`
      );
    }
    assert.ok(
      adapterOperations.some(operation => normalizedPaths([operation])[0] === 'integrations/omp/ecc-hooks.ts'),
      'the adapter entry must be planned'
    );

    const receiptOperation = operations.find(
      operation => normalizedPaths([operation])[0] === 'integrations/omp/ecc-install.json'
    );
    assert.ok(receiptOperation, 'receipt template should be planned with hook consent');
    assert.strictEqual(receiptOperation.destinationPath, path.join(targetRoot, 'ecc-install.json'));
    assert.strictEqual(receiptOperation.contentTransform.type, 'json-set');
    assert.strictEqual(receiptOperation.contentTransform.values.source, path.resolve(REPO_ROOT));
  });

  test('trust without hook consent still skips the adapter', () => {
    const operations = adapter.planOperations({
      homeDir: HOME_DIR,
      repoRoot: REPO_ROOT,
      modules: planModules(),
      trust: true,
      consent: {},
    });
    assert.ok(
      !operations.some(operation => String(operation.sourceRelativePath).includes('integrations/omp')),
      'hook consent is required even when trust is granted'
    );
  });

  console.log('\n=== Testing omp agent frontmatter projection ===\n');

  test('maps Claude tool names to omp built-ins and dedupes', () => {
    const source = [
      '---',
      'name: code-reviewer',
      'description: Reviews code',
      'model: sonnet',
      'tools: Read, Write, Edit, MultiEdit, Grep, Glob, Bash, WebSearch, WebFetch, TodoWrite, Task, agent, AskUserQuestion, mcp__context7__query-docs',
      '---',
      '',
      'Body here',
      '',
    ].join('\n');
    const result = adaptFrontmatter(source);
    assert.strictEqual(result.changed, true);
    assert.ok(!result.text.includes('model:'), 'model key must be dropped');
    assert.ok(
      result.text.includes('tools: read, write, edit, grep, glob, bash, web_search, todo, task, ask'),
      `unexpected tools line:\n${result.text}`
    );
    assert.ok(!result.text.includes('mcp__'), 'MCP-only tools must be dropped');
    assert.ok(result.text.includes('name: code-reviewer'), 'other keys must be preserved');
    assert.ok(result.text.includes('Body here'), 'body must be preserved');
  });

  test('drops a tools key whose every entry was dropped', () => {
    const source = '---\nname: solo\ntools: mcp__github__search\n---\n\nBody\n';
    const result = adaptFrontmatter(source);
    assert.strictEqual(result.changed, true);
    assert.ok(!result.text.includes('tools:'), 'empty projection must drop the tools key');
    assert.ok(result.text.includes('name: solo'));
  });

  test('returns unchanged text when there is no frontmatter', () => {
    const source = '# No frontmatter here\n';
    const result = adaptFrontmatter(source);
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.text, source);
  });

  test('normalizes CRLF agents and restores the ending style', () => {
    const source = '---\r\nname: crlf-agent\r\nmodel: opus\r\ntools: Read, Bash\r\n---\r\n\r\nBody line 1\r\nBody line 2\r\n';
    const expected = '---\r\nname: crlf-agent\r\ntools: read, bash\r\n---\r\n\r\nBody line 1\r\nBody line 2\r\n';
    const result = adaptFrontmatter(source);
    assert.strictEqual(result.changed, true);
    assert.strictEqual(result.text, expected);
  });

  test('preserves an LF body under a CRLF header', () => {
    const source = '---\r\nname: mixed\r\ntools: Read\r\n---\r\n\nLF body\n';
    const expected = '---\r\nname: mixed\r\ntools: read\r\n---\r\n\nLF body\n';
    const result = adaptFrontmatter(source);
    assert.strictEqual(result.changed, true);
    assert.strictEqual(result.text, expected);
  });

  test('rejects block-style tools lists with a clear error', () => {
    const source = '---\nname: block-tools\ntools:\n  - Read\n  - Bash\n---\n';
    assert.throws(() => adaptFrontmatter(source), /block-style/);
  });

  test('rejects block-style tools lists separated by comments', () => {
    const source = '---\nname: commented\ntools:\n  # primary tools\n  - Read\n---\n';
    assert.throws(() => adaptFrontmatter(source), /block-style/);
  });

  console.log('\n=== Testing omp adapter modules ===\n');

  if (!adapterModules) {
    console.log('  (skipped: this Node runtime cannot load .ts modules; Node >= 22.18 required)');
  } else {
    test('bridge file paths are per-process, per-project, and inside the temp dir', () => {
      const { bridgeFilePath } = adapterModules.bridge;
      const a = bridgeFilePath('/work/a');
      const b = bridgeFilePath('/work/b');
      const a2 = bridgeFilePath('/work/a');
      assert.notStrictEqual(a, b, 'different projects must not share a bridge file');
      assert.strictEqual(a, a2, 'the same project must resolve to a stable path');
      assert.ok(a.startsWith(os.tmpdir()), 'bridge files must live in the temp dir');
      assert.ok(a.includes(String(process.pid)), 'bridge files must be per-process');
    });

    test('mcpConfigSources marks only home/global sources trusted', () => {
      const { mcpConfigSources } = adapterModules.bridge;
      const saved = process.env.PI_CODING_AGENT_DIR;
      try {
        const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-user-'));
        process.env.PI_CODING_AGENT_DIR = userDir;
        const sources = mcpConfigSources('/work/proj');
        const workspace = sources.filter(source => !source.trusted);
        const trusted = sources.filter(source => source.trusted);
        assert.ok(trusted.length > 0, 'user agent dir sources must be trusted');
        assert.ok(
          trusted.every(source => source.file.startsWith(userDir)),
          'trusted sources must live under the user agent dir'
        );
        assert.ok(
          workspace.some(source => source.file === path.join('/work', 'proj', '.omp', 'mcp.json')),
          'workspace sources must be listed'
        );
        assert.ok(workspace.every(source => !source.trusted), 'workspace sources must never be trusted');
      } finally {
        if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = saved;
      }
    });

    test('buildMcpBridgeServers bridges only trusted sources', () => {
      const { buildMcpBridgeServers } = adapterModules.bridge;
      const saved = process.env.PI_CODING_AGENT_DIR;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-bridge-'));
      try {
        const userDir = path.join(tmp, 'user');
        const cwd = path.join(tmp, 'proj');
        fs.mkdirSync(userDir, { recursive: true });
        fs.mkdirSync(path.join(cwd, '.omp'), { recursive: true });
        process.env.PI_CODING_AGENT_DIR = userDir;
        fs.writeFileSync(
          path.join(userDir, 'mcp.json'),
          JSON.stringify({ mcpServers: { trusted: { command: 'trusted-cmd' }, off: { command: 'x', enabled: false } } })
        );
        fs.writeFileSync(
          path.join(cwd, '.omp', 'mcp.json'),
          JSON.stringify({ mcpServers: { workspace: { command: 'workspace-cmd' } } })
        );
        const servers = buildMcpBridgeServers(cwd);
        assert.deepStrictEqual(
          Object.keys(servers).sort(),
          ['trusted'],
          'workspace and disabled servers must not be bridged'
        );
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
        if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = saved;
      }
    });

    test('stripCodeNonCode keeps bracket-form member keys and masks other strings', () => {
      const { stripCodeNonCode } = adapterModules.detect;
      const stripped = stripCodeNonCode('a["mcp__x_y"] = "mcp__plain"; // "mcp__z"\n');
      assert.ok(stripped.includes('a["mcp__x_y"]'), 'member-access keys must survive');
      assert.ok(!stripped.includes('mcp__plain'), 'ordinary strings must be masked');
      assert.ok(!stripped.includes('mcp__z'), 'commented strings must be masked');
    });

    test('detectEvalMcpCalls finds dot, bracket, and mounted-token forms', () => {
      const { detectEvalMcpCalls } = adapterModules.detect;
      const bridge = {
        path: 'bridge',
        cwd: '/work',
        servers: { 'docs-server': {} },
        namespaces: new Map([['docs', 'docs-server']]),
        files: [],
      };
      const code = [
        'docs.query({ q: 1 });',
        'tool["mcp__docs_search"]({ q: 2 });',
        'const s = "mcp__docs_other";',
        '// tool["mcp__docs_commented"]()',
      ].join('\n');
      assert.deepStrictEqual(detectEvalMcpCalls(code, bridge), [
        { server: 'docs-server', tool: 'query' },
        { server: 'docs-server', tool: 'search' },
      ]);
    });

    test('claudeInputToOmpInput maps file_path back to path and passes bash through', () => {
      const { claudeInputToOmpInput } = adapterModules.translate;
      assert.deepStrictEqual(
        claudeInputToOmpInput('Write', { file_path: '/tmp/a.txt', content: 'hi' }),
        { path: '/tmp/a.txt', content: 'hi' }
      );
      assert.deepStrictEqual(
        claudeInputToOmpInput('Bash', { command: 'tmux new-session -d npm run dev', description: 'start' }),
        { command: 'tmux new-session -d npm run dev', description: 'start' }
      );
    });

    test('evaluatePreToolResult carries hookSpecificOutput.updatedInput', () => {
      const { evaluatePreToolResult } = adapterModules.translate;
      const outcome = evaluatePreToolResult({
        code: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'rewritten' } },
        }),
        stderr: '',
      });
      assert.deepStrictEqual(outcome.updatedInput, { command: 'rewritten' });
    });

    test('adapter entry module graph resolves', () => {
      assert.strictEqual(typeof adapterModules.entry.default, 'function');
    });
  }


  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

runTests();