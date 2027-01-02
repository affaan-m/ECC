'use strict';

const assert = require('assert');
const { buildActivityRow } = require('../../scripts/hooks/session-activity-tracker');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (error) {
    console.log(`FAIL: ${name}\n  ${error.message}`);
    failed++;
  }
}

function sanitizedParams(toolInput) {
  const row = buildActivityRow({ tool_name: 'Bash', session_id: 'session', tool_input: toolInput });
  return JSON.parse(row.input_params_json);
}

test('redacts arrays under credential-named keys at every depth', () => {
  assert.deepStrictEqual(sanitizedParams({
    password: ['canary-one', 'canary-two'],
    nested: { api_key: ['canary-three'] },
    tags: ['x'],
  }), {
    password: ['<REDACTED>', '<REDACTED>'],
    nested: { api_key: ['<REDACTED>'] },
    tags: ['x'],
  });
});

test('distinguishes numeric credentials from ordinary usage counts', () => {
  assert.deepStrictEqual(sanitizedParams({
    MAX_SECRET_TOKENS: 123456,
    max_tokens: 42,
    prompt_tokens: '12',
  }), {
    MAX_SECRET_TOKENS: '<REDACTED>',
    max_tokens: 42,
    prompt_tokens: '12',
  });
});

console.log(`\nPassed: ${passed}\nFailed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
