/**
 * Tests for scripts/lib/install-targets/omp-home.js and
 * scripts/lib/omp-adapt-agents.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const { getInstallTargetAdapter } = require('../../scripts/lib/install-targets/registry');
const { adaptFrontmatter } = require('../../scripts/lib/omp-adapt-agents');

const HOME_DIR = '/Users/example';
const REPO_ROOT = path.resolve('/srv/ecc');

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

  test('plans hook adapter and receipt with trust plus hook consent', () => {
    const operations = adapter.planOperations({
      homeDir: HOME_DIR,
      repoRoot: REPO_ROOT,
      modules: planModules(),
      trust: true,
      consent: { hooks: true },
    });

    const targetRoot = path.join(HOME_DIR, '.omp', 'agent');
    const adapterOperation = operations.find(
      operation => normalizedPaths([operation])[0] === 'integrations/omp/ecc-hooks.ts'
    );
    assert.ok(adapterOperation, 'adapter source should be planned with hook consent');
    assert.strictEqual(
      adapterOperation.destinationPath,
      path.join(targetRoot, 'hooks', 'pre', 'ecc-hooks.ts')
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

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

runTests();