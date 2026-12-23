/**
 * Focused secret-boundary regression tests for scripts/hooks/governance-capture.js.
 */

'use strict';

const assert = require('assert');
const {
  detectSecrets,
  analyzeForGovernanceEvents,
} = require('../../scripts/hooks/governance-capture');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${err.message}`);
    failed += 1;
  }
}

console.log('\n=== Testing governance-capture secret edge cases ===\n');

test('tracks raw lengths, backslash pairs, and escaped quotes accurately', () => {
  assert.ok(detectSecrets('PASSWORD="ab\\cdefg"').some(f => f.name === 'generic_secret'));
  assert.ok(!detectSecrets("PASSWORD='ab\\cdef'").some(f => f.name === 'generic_secret'));
  assert.ok(!analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content: "PASSWORD='ab\\cdef'" } }).some(e => e.eventType === 'secret_detected'));
  assert.ok(!detectSecrets('PASSWORD="ab\\\\"; echo ready').some(f => f.name === 'generic_secret'));
  assert.ok(!analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content: 'PASSWORD="ab\\\\"; echo ready' } }).some(e => e.eventType === 'secret_detected'));
  assert.ok(detectSecrets('const password = "abc\\"defgh";').some(f => f.name === 'generic_secret'));
  assert.ok(analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content: 'const password = "abc\\"defgh";' } }).some(e => e.eventType === 'secret_detected'));
  for (const content of ['API_KEY="short12"', 'API_KEY="short12"; echo visible', 'const password = "short".trim();']) {
    assert.ok(!analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content } }).some(e => e.eventType === 'secret_detected'), content);
  }
  assert.ok(detectSecrets('PASSWORD="abc"defgh').some(f => f.name === 'generic_secret'));
});

test('exempts pure/concatenated env refs while detecting adjoining literal segments', () => {
  for (const content of [
    'PASSWORD="${PREFIX}"',
    'PASSWORD="${PREFIX}""${SUFFIX}"',
    'PASSWORD="${PREFIX}"""',
    'PASSWORD=$PREFIX$SUFFIX',
    'PASSWORD=${PREFIX}${SUFFIX}',
  ]) {
    assert.deepStrictEqual(detectSecrets(content), [], content);
    assert.ok(!analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content } }).some(e => e.eventType === 'secret_detected'), content);
  }
  for (const content of [
    'PASSWORD="$VALUE"hardcoded-fixture',
    'PASSWORD=$PREFIX-hardcoded-fixture',
    'PASSWORD="${PREFIX}"\'hardcoded-fixture\'',
    'PASSWORD="${PREFIX}""hardcoded-fixture"',
  ]) {
    assert.ok(detectSecrets(content).some(f => f.name === 'generic_secret'), content);
    assert.ok(analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content } }).some(e => e.eventType === 'secret_detected'), content);
    assert.ok(analyzeForGovernanceEvents({ tool_name: 'Read', tool_input: { file_path: 'a.sh' }, tool_response: content }).some(e => e.eventType === 'secret_detected'), content);
  }
});

test('detects ANSI-colored tokens, OSC 8 hyperlink URL tokens, and serialized escapes', () => {
  const ghToken = 'ghp_' + 'EXAMPLE'.repeat(6);
  const skToken = 'sk-' + 'EXAMPLE'.repeat(4);
  const coloredGh = '\x1b[32mghp_' + 'EX\x1b[0mAMPLE'.repeat(6) + '\x1b[0m';
  const coloredSk = '\x1b[31msk-' + 'EX\x1b[33mAMPLE'.repeat(4) + '\x1b[0m';
  assert.ok(detectSecrets(coloredGh).some(f => f.name === 'github_token'));
  assert.ok(detectSecrets(coloredSk).some(f => f.name === 'api_key'));
  const ghEv = analyzeForGovernanceEvents({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, tool_response: { stdout: coloredGh, stderr: '' } }).find(e => e.eventType === 'secret_detected');
  const skEv = analyzeForGovernanceEvents({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, tool_response: { stdout: coloredSk, stderr: '' } }).find(e => e.eventType === 'secret_detected');
  assert.ok(ghEv?.payload.secretTypes.includes('github_token'));
  assert.ok(skEv?.payload.secretTypes.includes('api_key'));

  const oscLink = `\x1b]8;;https://example.test/?token=${ghToken}\x07open\x1b]8;;\x07`;
  assert.ok(detectSecrets(oscLink).some(f => f.name === 'github_token'));
  const oscEv = analyzeForGovernanceEvents({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, tool_response: { stdout: oscLink, stderr: '' } }).find(e => e.eventType === 'secret_detected');
  assert.ok(oscEv?.payload.secretTypes.includes('github_token'));

  for (const escaped of ['\\v', '\\0', '\\u000b', '\\u0000', '\\u001b']) {
    for (const [token, type] of [[ghToken, 'github_token'], ['github_pat_' + 'EXAMPLE'.repeat(3), 'github_token'], [skToken, 'api_key']]) {
      assert.ok(detectSecrets('some text' + escaped + token).some(f => f.name === type), `${escaped} ${type}`);
    }
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
