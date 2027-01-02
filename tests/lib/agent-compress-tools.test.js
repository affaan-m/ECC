/**
 * File-backed tool-list regressions for agent-compress.
 * Run with: node tests/lib/agent-compress-tools.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { loadAgent, compressToCatalog, buildAgentCatalog } = require('../../scripts/lib/agent-compress');

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (err) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function runTests() {
  console.log('\n=== Testing agent-compress tools ===\n');

  let passed = 0;
  let failed = 0;

  if (
    test('catalog keeps a quoted item with a comma inside a single-quoted tools scalar', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-quoted-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'quoted-agent.md'),
          "---\nname: quoted-agent\ndescription: Quoted item\nmodel: haiku\ntools: '\"custom,tool\", Read'\n---\n\nBody."
        );
        const agent = loadAgent(path.join(dir, 'quoted-agent.md'));
        assert.deepStrictEqual(agent.tools, ['custom,tool', 'Read']);
        assert.deepStrictEqual(compressToCatalog(agent).tools, ['custom,tool', 'Read']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('catalog keeps literal doubled apostrophes in plain and double-quoted tool arguments', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-literal-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'plain-agent.md'),
          '---\nname: plain-agent\ndescription: Plain tools\nmodel: haiku\ntools: Read, mcp__x__y(text: don\'\'t), Edit\n---\n\nBody.'
        );
        fs.writeFileSync(
          path.join(dir, 'double-agent.md'),
          '---\nname: double-agent\ndescription: Double tools\nmodel: haiku\ntools: Read, mcp__x__y(text: "don\'\'t"), Edit\n---\n\nBody.'
        );
        const plainAgent = loadAgent(path.join(dir, 'plain-agent.md'));
        assert.deepStrictEqual(plainAgent.tools, ['Read', "mcp__x__y(text: don''t)", 'Edit']);
        assert.deepStrictEqual(compressToCatalog(plainAgent).tools, ['Read', "mcp__x__y(text: don''t)", 'Edit']);

        const doubleAgent = loadAgent(path.join(dir, 'double-agent.md'));
        assert.deepStrictEqual(doubleAgent.tools, ['Read', 'mcp__x__y(text: "don\'\'t")', 'Edit']);
        assert.deepStrictEqual(compressToCatalog(doubleAgent).tools, ['Read', 'mcp__x__y(text: "don\'\'t")', 'Edit']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('catalog keeps later tools separate when an argument carries an apostrophe', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'apostrophe-agent.md'),
          "---\nname: apostrophe-agent\ndescription: 'Handles don''t'\nmodel: haiku\ntools: Read, mcp__x__y(text: 'don''t'), Edit\n---\n\nBody paragraph."
        );
        const catalog = buildAgentCatalog(dir, { mode: 'catalog' });
        assert.strictEqual(catalog.agents.length, 1);
        assert.deepStrictEqual(
          catalog.agents[0].tools,
          ['Read', "mcp__x__y(text: 'don''t')", 'Edit']
        );
        assert.strictEqual(catalog.agents[0].description, "Handles don't");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  if (
    test('catalog keeps tools separate when a quoted delimiter adjoins a word', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-catalog-'));
      try {
        const cases = [
          ["Bash(echo foo'('bar), Read", ["Bash(echo foo'('bar)", 'Read']],
          ["Bash(echo foo')'bar), Read", ["Bash(echo foo')'bar)", 'Read']],
          ["Bash(echo foo'a('bar), Read", ["Bash(echo foo'a('bar)", 'Read']],
          ['Bash(echo foo"("bar), Read', ['Bash(echo foo"("bar)', 'Read']],
          ["Bash(echo don't foo'('bar), Read", ["Bash(echo don't foo'('bar)", 'Read']],
          ["Bash(grep 'a), b(c'), Edit", ["Bash(grep 'a), b(c')", 'Edit']],
          ["x(echo 'tis), y(echo 'hello'), Edit", ["x(echo 'tis)", "y(echo 'hello')", 'Edit']],
          ["x(echo 'tis), y(echo ')'), Edit", ["x(echo 'tis)", "y(echo ')')", 'Edit']],
          ['"Bash(echo a, b)", Read', ['Bash(echo a, b)', 'Read']]
        ];
        for (const [index, [tools, expected]] of cases.entries()) {
          const file = path.join(dir, `quoted-${index}.md`);
          fs.writeFileSync(file, `\uFEFF---\nname: quoted-${index}\ndescription: Quoted tools\nmodel: haiku\ntools: ${tools}\n---\n\nBody.`);
          const agent = loadAgent(file);
          assert.deepStrictEqual(agent.tools, expected, tools);
          assert.deepStrictEqual(compressToCatalog(agent).tools, expected, tools);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })
  )
    passed++;
  else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
