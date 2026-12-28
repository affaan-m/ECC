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

test('preserves numeric token limits and usage counts with prefixes or qualifiers', () => {
  assert.strictEqual(redactSecrets('MAX_TOKENS_PER_CALL=4096'), 'MAX_TOKENS_PER_CALL=4096');
  assert.strictEqual(redactSecrets('--max-tokens 4096'), '--max-tokens 4096');
  assert.strictEqual(redactSecrets('{"maxTokens":4096}'), '{"maxTokens":4096}');
  assert.strictEqual(redactSecrets('max.tokens=4096'), 'max.tokens=4096');
  assert.strictEqual(redactSecrets('prompt_tokens=10 completion_tokens=20 total_tokens=30'), 'prompt_tokens=10 completion_tokens=20 total_tokens=30');
  assert.strictEqual(redactSecrets('--tokens 4096'), '--tokens 4096');
  assert.strictEqual(redactSecrets('prompt_tokens=secretvalue'), 'prompt_tokens=<REDACTED>');
  assert.strictEqual(redactSecrets('--tokens secretvalue'), '--tokens <REDACTED>');
  assert.strictEqual(redactSecrets('ACCESS_TOKENS=123456'), 'ACCESS_TOKENS=<REDACTED>');
  assert.strictEqual(redactSecrets('REFRESH_TOKENS=123456'), 'REFRESH_TOKENS=<REDACTED>');
  assert.strictEqual(redactSecrets('SESSION_TOKENS=123456'), 'SESSION_TOKENS=<REDACTED>');
  assert.strictEqual(redactSecrets('MAX_PASSWORD=123456'), 'MAX_password=<REDACTED>');
  assert.strictEqual(redactSecrets('MAX_ACCESS_TOKENS=123456'), 'MAX_ACCESS_TOKENS=<REDACTED>');
  assert.strictEqual(redactSecrets('MAX_TOKENS_BOT_TOKEN=123456'), 'MAX_TOKENS_BOT_TOKEN=<REDACTED>');
});

test('redacts concatenated quoted and bare segments and unmatched quotes', () => {
  assert.strictEqual(redactSecrets('password=abc\u00a0def-SECRETTAIL'), 'password=<REDACTED>');
  assert.strictEqual(redactSecrets('TOKEN=abc"def ghi"jkl next=1'), 'TOKEN=<REDACTED> next=1');
  assert.strictEqual(redactSecrets("TOKEN=abc'def ghi'jkl next=1"), 'TOKEN=<REDACTED> next=1');
  assert.strictEqual(redactSecrets("PASSWORD=abc'def123 next=1"), 'password=<REDACTED> next=1');
  assert.strictEqual(redactSecrets('TOKEN="opaque-canary next=1'), 'TOKEN=<REDACTED> next=1');
  assert.strictEqual(
    redactSecrets('Authorization: Digest username="u", realm="r", nonce="n", response="abc123" '),
    'Authorization:<REDACTED> '
  );
  assert.strictEqual(
    redactSecrets('Authorization: Digest username="u", nonce="n", response="abc123"\n'),
    'Authorization:<REDACTED> '
  );
});

test('redacts credential after Negotiate in authorization assignments', () => {
  assert.strictEqual(
    redactSecrets('authorization=Negotiate opaque-canary-value'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=DPoP opaque-canary-value'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=CustomScheme tok_1234'),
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
    redactSecrets('authorization=opaque-canary-value make'),
    'Authorization:<REDACTED> make'
  );
  assert.strictEqual(
    redactSecrets('authorization=CustomScheme /opaque-canary-value'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=CustomScheme ./opaque-canary-value'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=DPoP abc'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=Custom+Scheme opaque-canary-value'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=Custom+Scheme s1'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=Custom "ab cd"'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets("authorization=DPoP 'ab cd'"),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization=Custom+Scheme "ab opaque-canary"'),
    'Authorization:<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('authorization="Custom ab cd"'),
    'Authorization:<REDACTED>'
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

test('redacts malformed two-eyJ JWTs and exercises findJwtHeader in linear time', () => {
  const twoEyj = 'eyJ' + 'a'.repeat(12) + '.eyJ' + 'b'.repeat(12) + '.' + 'c'.repeat(12);
  assert.strictEqual(redactSecrets(`auth ${twoEyj} done`), 'auth <REDACTED> done');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
  const canaryJwt = `${header}.eyJ${'p'.repeat(12)}.${'s'.repeat(12)}`;
  // Include dotted segments so redactJwtsInChain enters findJwtHeader on the adversarial chain,
  // and append a canary JWT to prove reachability after the adversarial input.
  const adversarial = 'TOKEN=' + 'eyJaaaaaaaaaa-'.repeat(4000) + '.bbb.ccc tail ' + canaryJwt;
  const started = Date.now();
  const result = redactSecrets(adversarial);
  assert.ok(Date.now() - started < 1000, 'Expected linear-time redaction on eyJ- dotted chains');
  assert.ok(result.endsWith(' tail <REDACTED>'), 'Expected trailing canary JWT to be redacted');
});

test('normalizes line breaks in containsSecrets and matches PRIVATE_KEY_BEGIN', () => {
  assert.strictEqual(containsSecrets('line1\r\nline2'), false);
  assert.strictEqual(containsSecrets('line1\napi_key=secretvalue'), true);
  assert.strictEqual(PRIVATE_KEY_BEGIN.test('-----BEGIN OPENSSH ' + ['PRIV', 'ATE KEY'].join('') + '-----'), true);
  assert.strictEqual(PRIVATE_KEY_BEGIN.test('plain text'), false);
});

test('preserves wholly quoted numeric token counts', () => {
  assert.strictEqual(redactSecrets('llm --max-tokens "4096"'), 'llm --max-tokens "4096"');
  assert.strictEqual(redactSecrets("llm --max-tokens '4096'"), "llm --max-tokens '4096'");
  assert.strictEqual(redactSecrets('{"prompt_tokens":"12","max_tokens":"4096"}'), '{"prompt_tokens":"12","max_tokens":"4096"}');
  assert.strictEqual(redactSecrets('MAX_SECRET_TOKENS=123456'), 'MAX_SECRET_TOKENS=<REDACTED>');
});

test('redacts joined URL fragments without crossing argument boundaries', () => {
  assert.strictEqual(
    redactSecrets("psql 'postgres://app:alpha''beta@db.example/prod'"),
    "psql 'postgres://app:<REDACTED>@db.example/prod'"
  );
  assert.strictEqual(
    redactSecrets("curl 'http://localhost:3000' --password='alpha@canary-tail'"),
    "curl 'http://localhost:3000' --password=<REDACTED>"
  );
  const jsonPassword = ['canary', 'value'].join('-');
  assert.strictEqual(
    redactSecrets(`{"url":"redis://app:${jsonPassword}@cache","email":"a@b"}`),
    '{"url":"redis://app:<REDACTED>@cache","email":"a@b"}'
  );
  assert.strictEqual(
    redactSecrets('echo "db https://user:alpha@host" --password=alpha@tail'),
    'echo "db https://user:<REDACTED>@host" --password=<REDACTED>'
  );
  assert.strictEqual(
    redactSecrets('echo "http://localhost:3000"; --password=alpha@tail client'),
    'echo "http://localhost:3000"; --password=<REDACTED> client'
  );
});

test('preserves joined commas and ignores earlier comment and heredoc quotes', () => {
  assert.strictEqual(
    redactSecrets("psql 'postgres://app:alpha',beta@db.example/prod"),
    "psql 'postgres://app:<REDACTED>@db.example/prod"
  );
  for (const prefix of ["# don't\n", "cat <<EOF\ndon't\nEOF\n"]) {
    assert.strictEqual(
      redactSecrets(`${prefix}echo "db https://user:alpha@host" --password=alpha@tail`),
      `${prefix.replace(/\n/g, ' ')}echo "db https://user:<REDACTED>@host" --password=<REDACTED>`
    );
  }
});

test('stops unquoted assignments at shell separators', () => {
  assert.strictEqual(
    redactSecrets('app --password=alpha; git status'),
    'app --password=<REDACTED>; git status'
  );
  assert.strictEqual(
    redactSecrets('app --password=alpha|git status'),
    'app --password=<REDACTED>|git status'
  );
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
