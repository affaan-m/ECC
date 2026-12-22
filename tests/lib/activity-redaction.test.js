/**
 * Direct unit tests for scripts/lib/activity-redaction.js.
 */

'use strict';

const assert = require('assert');
const { containsSecrets, PRIVATE_KEY_BEGIN, redactSecrets } = require('../../scripts/lib/activity-redaction');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}\n    ${err.message}`);
    failed++;
  }
}

console.log('\n=== Testing scripts/lib/activity-redaction.js ===\n');

test('preserves numeric token limits with prefixes or qualifiers', () => {
  assert.strictEqual(redactSecrets('MAX_TOKENS_PER_CALL=4096'), 'MAX_TOKENS_PER_CALL=4096');
  assert.strictEqual(redactSecrets('--max-tokens 4096'), '--max-tokens 4096');
  assert.strictEqual(redactSecrets('{"maxTokens":4096}'), '{"maxTokens":4096}');
  assert.strictEqual(redactSecrets('max.tokens=4096'), 'max.tokens=4096');
  assert.strictEqual(redactSecrets('MAX_PASSWORD=123456'), 'MAX_password=<REDACTED>');
  assert.strictEqual(redactSecrets('MAX_ACCESS_TOKENS=123456'), 'MAX_ACCESS_TOKENS=<REDACTED>');
  assert.strictEqual(redactSecrets('MAX_TOKENS_BOT_TOKEN=123456'), 'MAX_TOKENS_BOT_TOKEN=<REDACTED>');
});

test('redacts credential after Negotiate in authorization assignments', () => {
  assert.strictEqual(
    redactSecrets('authorization=Negotiate opaque-canary-value'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('Authorization: Digest username="u", nonce="n", response="abc123"'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('Authorization: Digest response="opaque-canary" , username="u"'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('Authorization: Digest response="opaque-canary"  '),
    'Authorization:<REDACTED>  '
  );
  assert.strictEqual(
    redactSecrets('authorization=opaque-canary-value npm test'),
    'Authorization:<REDACTED> npm test'
  );
  assert.strictEqual(
    redactSecrets('ACCESS_TOKENS=bearer npm test'),
    'ACCESS_TOKENS=<REDACTED> npm test'
  );
});

test('masks from the matched start of a JWT header containing another eyJ', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', fixture: { name: 'public-fixture' } })).toString('base64url');
  const payload = 'eyJ' + 'a'.repeat(12);
  const sig = 's'.repeat(12);
  assert.strictEqual(redactSecrets(`auth ${header}.${payload}.${sig} done`), 'auth <REDACTED> done');
});

test('strips ANSI escape sequences before redacting sk- keys', () => {
  const key = 'sk-' + 'EXAMPLE'.repeat(4);
  const splitKey = 'sk-' + 'EXA\x1b[32mMPLE'.repeat(4);
  assert.strictEqual(redactSecrets(`\x1b[32m${key}\x1b[0m`), '<REDACTED>');
  assert.strictEqual(redactSecrets(splitKey), '<REDACTED>');
  assert.strictEqual(containsSecrets(`\x1b[32m${key}\x1b[0m`), true);
});

test('redacts malformed two-eyJ JWTs in linear time', () => {
  const twoEyj = 'eyJ' + 'a'.repeat(12) + '.eyJ' + 'b'.repeat(12) + '.' + 'c'.repeat(12);
  assert.strictEqual(redactSecrets(`auth ${twoEyj} done`), 'auth <REDACTED> done');
  const adversarial = 'TOKEN=' + 'eyJaaaaaaaaaa-'.repeat(8000);
  const started = Date.now();
  redactSecrets(adversarial);
  assert.ok(Date.now() - started < 1000, 'Expected linear-time redaction on eyJ- runs');
});

test('normalizes line breaks in containsSecrets and matches PRIVATE_KEY_BEGIN', () => {
  assert.strictEqual(containsSecrets('line1\r\nline2'), false);
  assert.strictEqual(containsSecrets('line1\napi_key=secretvalue'), true);
  assert.strictEqual(PRIVATE_KEY_BEGIN.test('-----BEGIN OPENSSH ' + ['PRIV', 'ATE KEY'].join('') + '-----'), true);
  assert.strictEqual(PRIVATE_KEY_BEGIN.test('plain text'), false);
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
