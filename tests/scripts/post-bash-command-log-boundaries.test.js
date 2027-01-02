'use strict';

const assert = require('assert');
const { sanitizeCommand } = require('../../scripts/hooks/post-bash-command-log');

const CANARY = ['canary', 'fixture'].join('-');
const CONTINUATION = ['canary', 'continuation'].join('-');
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

test('preserves arithmetic shifts and later commands', () => {
  for (const input of [
    `echo $((1 << 2))\napp --password=${CANARY}; git status`,
    `echo $((1 +\n1 << 2))\napp --password=${CANARY}; git status`,
    `((1 << 2))\napp --password=${CANARY}; git status`,
  ]) {
    const sanitized = sanitizeCommand(input);
    assert.ok(!sanitized.includes(CANARY), sanitized);
    assert.ok(sanitized.endsWith('; git status'), sanitized);
  }
});

test('applies heredoc continuation and literal carriage-return rules', () => {
  const continued = sanitizeCommand(`cat <<EOF\nprefix\\\nEOF\nAPI_TOKEN= ${CONTINUATION}\nEOF`);
  assert.ok(!continued.includes(CONTINUATION), continued);
  assert.ok(continued.includes('<REDACTED>'), continued);
  assert.strictEqual(
    sanitizeCommand(`cat <<EOF\npassword=${CANARY}\rtail\nEOF`),
    'cat <<EOF password=<REDACTED> EOF'
  );
});

test('redacts joined URL fragments without crossing data or command boundaries', () => {
  assert.strictEqual(
    sanitizeCommand("psql 'postgres://app:alpha''beta@db.example/prod'"),
    "psql 'postgres://app:<REDACTED>@db.example/prod'"
  );
  assert.strictEqual(
    sanitizeCommand("curl 'http://localhost:3000' --password='alpha@canary-tail'"),
    "curl 'http://localhost:3000' --password=<REDACTED>"
  );
  assert.strictEqual(
    sanitizeCommand('{"url":"redis://app:canary-value@cache","email":"a@b"}'),
    '{"url":"redis://app:<REDACTED>@cache","email":"a@b"}'
  );
  assert.strictEqual(
    sanitizeCommand('echo "db https://user:alpha@host" --password=alpha@tail'),
    'echo "db https://user:<REDACTED>@host" --password=<REDACTED>'
  );
  assert.strictEqual(
    sanitizeCommand('echo "http://localhost:3000"; --password=alpha@tail client'),
    'echo "http://localhost:3000"; --password=<REDACTED> client'
  );
});

test('preserves joined commas and ignores earlier comment and heredoc quotes', () => {
  assert.strictEqual(
    sanitizeCommand("psql 'postgres://app:alpha',beta@db.example/prod"),
    "psql 'postgres://app:<REDACTED>@db.example/prod"
  );
  for (const prefix of ["# don't\n", "cat <<EOF\ndon't\nEOF\n"]) {
    assert.strictEqual(
      sanitizeCommand(`${prefix}echo "db https://user:alpha@host" --password=alpha@tail`),
      `${prefix.replace(/\n/g, ' ')}echo "db https://user:<REDACTED>@host" --password=<REDACTED>`
    );
  }
});

test('preserves usage counts while redacting explicit credentials', () => {
  for (const input of [
    'llm prompt_tokens=10 completion_tokens=20 total_tokens=30',
    'llm --tokens 4096',
    'tokens:10',
    'llm --max-tokens "4096"',
  ]) {
    assert.strictEqual(sanitizeCommand(input), input);
  }
  assert.strictEqual(sanitizeCommand('ACCESS_TOKENS=123456'), 'ACCESS_TOKENS=<REDACTED>');
  assert.strictEqual(sanitizeCommand('MAX_SECRET_TOKENS=123456'), 'MAX_SECRET_TOKENS=<REDACTED>');
});

console.log(`\nPassed: ${passed}\nFailed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
