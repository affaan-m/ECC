/**
 * Tests for quote marks in Hookify rule frontmatter.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runtime = require('../../scripts/hooks/hookify-runtime');

function test(name, fn) {
  try {
    fn();
    console.log('  PASS ' + name);
    return true;
  } catch (error) {
    console.log('  FAIL ' + name);
    console.log('    Error: ' + error.message);
    return false;
  }
}

console.log('\nHookify frontmatter tests');
console.log('-'.repeat(50));

let passed = 0;
let failed = 0;

if (test('keeps quote marks inside unquoted values', () => {
  const parsed = runtime.parseRuleFrontmatter([
    'name: say "hi"',
    'pattern: innerHTML\\s*=\\s*"',
    "tool_matcher: don't  # not part of the value",
    "event: 'it''s # kept'  # dropped",
  ].join('\n'));
  assert.deepStrictEqual({ ...parsed }, {
    name: 'say "hi"',
    pattern: 'innerHTML\\s*=\\s*"',
    tool_matcher: "don't",
    event: "it's # kept",
  });
})) passed++; else failed++;

if (test('blocks with an unquoted pattern that ends in a quote mark', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hookify-frontmatter-'));
  try {
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, '.claude', 'hookify.inner-html.local.md'), [
      '---',
      'name: block-inner-html',
      'enabled: true',
      'event: file',
      'action: block',
      'pattern: innerHTML\\s*=\\s*"',
      '---',
      'Use textContent instead.',
    ].join('\n'));
    const result = runtime.run(JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: path.join(root, 'app.js'), content: 'el.innerHTML = "<b>hi</b>";' },
    }), { cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
    assert.ok(result.stdout, result.stderr);
    assert.strictEqual(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})) passed++; else failed++;

console.log('\nPassed: ' + passed);
console.log('Failed: ' + failed);
process.exitCode = failed > 0 ? 1 : 0;
