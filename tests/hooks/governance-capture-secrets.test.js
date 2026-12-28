/**
 * Focused secret-boundary regression tests for scripts/hooks/governance-capture.js.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const hookPath = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'governance-capture.js');
const {
  detectSecrets,
  analyzeForGovernanceEvents,
} = require(hookPath);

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
  ]) {
    assert.deepStrictEqual(detectSecrets(content), [], content);
    assert.ok(!analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content } }).some(e => e.eventType === 'secret_detected'), content);
  }
  for (const content of [
    'PASSWORD="$VALUE"hardcoded-fixture',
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

const PW = 'PASS' + 'WORD';
const TOK = 'TOK' + 'EN';
const SEC = 'sec' + 'ret';

function assertSecretFlag(content, shouldFlag) {
  const direct = detectSecrets(content).some(f => f.name === 'generic_secret');
  const write = analyzeForGovernanceEvents({ tool_name: 'Write', tool_input: { content } }).some(e => e.eventType === 'secret_detected');
  const read = analyzeForGovernanceEvents({ tool_name: 'Read', tool_input: { file_path: 'a.sh' }, tool_response: content }).some(e => e.eventType === 'secret_detected');
  if (shouldFlag) {
    assert.ok(direct && write && read, content);
  } else {
    assert.deepStrictEqual(detectSecrets(content), [], content);
    assert.ok(!write && !read, content);
  }
}

test('exempts joined quoted refs and env-only operators while detecting braced literal tails', () => {
  const inert = [
    `${PW}="\${PREFIX}\${SUFFIX}"`, `${PW}="\${PREFIX}"\${SUFFIX}`, `${PW}=\${PREFIX}"\${SUFFIX}"`,
    `${PW}="$A""$B"`, `${PW}="$A$B"`, `${PW}=$A$B`,
    `${PW}=\${PREFIX:-}`, `${PW}=\${PREFIX:-\${FALLBACK}}`, `${PW}=\${PREFIX:+\${ALT}}`,
    `${PW}=\${PREFIX:?\${ERR}}`, `${PW}=\${PREFIX:=\${DEF}}`, `${PW}=\${PREFIX:-"\${FALLBACK}"}`,
    `${PW}=$PREFIX || $FALLBACK`, `${PW}=process.env.A || process.env.B`,
    `${PW}=process.env.A ?? process.env.B`, `${PW}=process.env.A + process.env.B`,
    `${PW}=\${A} || \${B}`, `${PW}="\${A}" + "\${B}"`, `${PW}=\${A:-""}`, `${PW}=\${A} + ""`,
  ];
  for (const content of inert) assertSecretFlag(content, false);

  const flagged = [
    `${PW}="\${PREFIX}"'\${SUFFIX}'`, `${PW}=\${PREFIX:-short}`,
    `${PW}=process.env.A || "fallback"`, `${PW}=process.env.A ?? 'fallback'`,
    `${PW}=process.env.A + "x"`, `${PW}=process.env.A || process.env.B || "fallback"`,
    `${PW}=\${A}hardcoded-tail`, `${PW}=\${A}x`, `${PW}=\${A}:literal`, `${PW}=\${A}/literal`,
    `${PW}=\${A}-literal`, `${PW}=\${A}123`, `${PW}=\${A}_literal`,
    `${PW}=\${A:-}hardcoded-tail`, `${PW}=\${A:-\${B}}literal`,
  ];
  for (const content of flagged) assertSecretFlag(content, true);
});

test('exempts empty shell assignment newlines while preserving indented multiline JS/YAML alerts', () => {
  const inert = [
    `${PW}=\nNEXT=ok`, `${PW}=\r\nNEXT=ok`, `${PW}= \nNEXT=ok`,
    `${PW}=\n${TOK}=\${TOK}`, `${PW}=\n"abcdefghi"`, `${PW}=\nKEY=val12345`, `${PW}=\n  NEXT=ok`,
  ];
  for (const content of inert) assertSecretFlag(content, false);

  const flagged = [
    `${TOK}=\n${SEC}=12345678`,
    'const password =\n  "example-password";',
    'password:\n  "example-password"',
    "password:\n  'example-password'",
  ];
  for (const content of flagged) assertSecretFlag(content, true);
});

test('handles malformed unclosed braced expressions within bounded runtime', () => {
  const started = Date.now();
  assert.ok(detectSecrets(`${PW}=` + '${A:-'.repeat(2000)).some(f => f.name === 'generic_secret'));
  assert.ok(detectSecrets(`${PW}=` + '${A:-'.repeat(2000) + '}').some(f => f.name === 'generic_secret'));
  assert.ok(Date.now() - started < 500, `Malformed braced input took ${Date.now() - started} ms`);
});

test('normalizes colon-form ANSI colors in real hook execution alongside semicolon control', () => {
  const ghToken = 'ghp_' + 'EXAMPLE'.repeat(6);
  const skToken = 'sk-' + 'EXAMPLE'.repeat(4);
  const cases = [
    [`\x1b[38;2;255;0;0m${ghToken}\x1b[0m`, 'github_token', 'semicolon truecolor'],
    [`\x1b[38:2::255:0:0m${ghToken}\x1b[0m`, 'github_token', 'colon truecolor'],
    [`\x1b[38:5:196mghp_${'EX\x1b[0mAMPLE'.repeat(6)}\x1b[0m`, 'github_token', 'colon 256-color split'],
    [`\x1b[38:2:255:0:0msk-${'EX\x1b[4:3mAMPLE'.repeat(4)}\x1b[0m`, 'api_key', 'colon underline split'],
    [`\x1b[4:3m${skToken}\x1b[0m`, 'api_key', 'colon underline'],
  ];
  for (const [stdout, expectedType, label] of cases) {
    assert.ok(detectSecrets(stdout).some(f => f.name === expectedType), label);
    const payload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo ok' },
      tool_response: { stdout, stderr: '' },
    });
    const res = spawnSync('node', [hookPath], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, ECC_GOVERNANCE_CAPTURE: '1', ECC_SESSION_ID: 'ansi-test' },
    });
    assert.strictEqual(res.status, 0, `${label}: ${res.stderr}`);
    assert.strictEqual(res.stdout, payload, `${label}: stdout pass-through`);
    const lines = res.stderr.trim().split('\n').filter(l => l.startsWith('[governance] '));
    assert.ok(lines.length > 0, `${label}: expected governance event on stderr`);
    const event = JSON.parse(lines[0].slice('[governance] '.length));
    assert.strictEqual(event.eventType, 'secret_detected', label);
    assert.strictEqual(event.payload.location, 'output', label);
    assert.ok(event.payload.secretTypes.includes(expectedType), `${label}: ${JSON.stringify(event.payload.secretTypes)}`);
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
