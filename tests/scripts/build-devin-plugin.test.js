/**
 * Tests for scripts/build-devin-plugin.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');
const {
  adaptAgent,
  adaptToolName,
  buildBundle,
} = require('../../scripts/build-devin-plugin');

const repoRoot = path.resolve(__dirname, '..', '..');
const scriptPath = path.join(repoRoot, 'scripts', 'build-devin-plugin.js');
const bundleRoot = path.join(repoRoot, 'plugins', 'devin');

// Tool ids Devin CLI reports for plugin subagents (Glob surfaces as find_file_by_name).
const DEVIN_TOOL_IDS = new Set(['read', 'write', 'edit', 'grep', 'glob', 'exec']);

function frontmatterOf(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---/);
  assert.ok(match, 'expected frontmatter');
  return yaml.load(match[1]);
}

function runTest(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

const tests = [
  ['checked-in plugins/devin matches the generator output', () => {
    const result = spawnSync(process.execPath, [scriptPath, '--check'], { cwd: repoRoot, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
  }],

  ['bundle ships no Claude hooks and no rules directory', () => {
    // Devin auto-loads hooks/hooks.json and rules/*.md from the plugin root.
    for (const rel of ['hooks', 'hooks.json', 'rules', 'commands', '.claude-plugin']) {
      assert.strictEqual(fs.existsSync(path.join(bundleRoot, rel)), false, `plugins/devin/${rel} must not exist`);
    }
    const files = [...buildBundle(repoRoot).keys()];
    assert.ok(files.every(rel => !/^(hooks|rules|commands)\//.test(rel)), 'generator must not emit hooks, rules or commands');
  }],

  ['bundle carries manifest, AGENTS.md, .mcp.json, curated skills, and every agent', () => {
    const files = buildBundle(repoRoot);
    for (const rel of ['.devin-plugin/plugin.json', 'AGENTS.md', '.mcp.json']) {
      assert.ok(files.has(rel), `missing ${rel}`);
    }
    const curated = fs.readdirSync(path.join(repoRoot, '.agents', 'skills'), { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => entry.name);
    for (const name of curated) {
      assert.ok(files.has(`skills/${name}/SKILL.md`), `missing skill ${name}`);
    }
    const agents = fs.readdirSync(path.join(repoRoot, 'agents')).filter(file => file.endsWith('.md'));
    for (const name of agents) {
      assert.ok(files.has(`agents/${name}`), `missing agent ${name}`);
    }
  }],

  ['every bundled agent uses Devin tool ids and no Claude model alias', () => {
    for (const [rel, content] of buildBundle(repoRoot)) {
      if (!rel.startsWith('agents/')) continue;
      const frontmatter = frontmatterOf(content.toString('utf8'));
      assert.strictEqual(frontmatter.tools, undefined, `${rel}: tools must be rewritten to allowed-tools`);
      assert.ok(!['haiku', 'sonnet', 'opus', 'inherit'].includes(frontmatter.model), `${rel}: Claude model alias left in place`);
      if (frontmatter['allowed-tools'] === undefined) continue;
      const tools = String(frontmatter['allowed-tools']).split(',').map(tool => tool.trim());
      assert.ok(tools.length > 0, `${rel}: empty allowlist`);
      for (const tool of tools) {
        assert.ok(DEVIN_TOOL_IDS.has(tool) || tool.startsWith('mcp__'), `${rel}: unknown Devin tool id ${tool}`);
      }
    }
  }],

  ['read-only reviewer keeps its exact restriction', () => {
    const source = '---\nname: r\ndescription: d\ntools: ["Read", "Grep", "Glob"]\nmodel: sonnet\n---\nbody\n';
    const out = frontmatterOf(adaptAgent(source, 'r.md'));
    assert.strictEqual(out['allowed-tools'], 'read, grep, glob');
    assert.strictEqual(out.model, undefined);
  }],

  ['Bash maps to exec and Write maps to write', () => {
    // Devin drops an unconverted `Bash` entry, which silently removes the shell.
    assert.strictEqual(adaptToolName('Bash'), 'exec');
    assert.strictEqual(adaptToolName('Write'), 'write');
    assert.strictEqual(adaptToolName('MultiEdit'), 'edit');
    assert.strictEqual(adaptToolName('mcp__context7__query-docs'), 'mcp__context7__query-docs');
  }],

  ['tools without a Devin id are dropped, never widened', () => {
    assert.strictEqual(adaptToolName('WebSearch'), null);
    assert.strictEqual(adaptToolName('WebFetch'), null);
    assert.throws(
      () => adaptAgent('---\nname: w\ndescription: d\ntools: WebSearch, WebFetch\n---\nbody\n', 'w.md'),
      /no Devin tools left/
    );
  }],

  ['unknown Claude tool names fail the build', () => {
    assert.throws(() => adaptToolName('SomeNewTool'), /No Devin mapping/);
  }],

  ['agents without a tools key keep Devin defaults', () => {
    const out = frontmatterOf(adaptAgent('---\nname: a\ndescription: d\n---\nbody\n', 'a.md'));
    assert.strictEqual(out['allowed-tools'], undefined);
  }],

  ['CRLF agent sources are normalized', () => {
    const out = adaptAgent('---\r\nname: c\r\ndescription: d\r\ntools: Read, Bash\r\n---\r\nbody\r\n', 'c.md');
    assert.ok(!out.includes('\r'));
    assert.strictEqual(frontmatterOf(out)['allowed-tools'], 'read, exec');
  }],
];

function main() {
  console.log('\n=== Testing build-devin-plugin.js ===\n');
  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    if (runTest(name, fn)) passed += 1;
    else failed += 1;
  }
  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
