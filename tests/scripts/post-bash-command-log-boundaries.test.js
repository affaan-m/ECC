'use strict';

const assert = require('assert');
const { sanitizeCommand } = require('../../scripts/hooks/post-bash-command-log');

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
  assert.strictEqual(
    sanitizeCommand('echo $((1 << 2))\napp --password=canary; git status'),
    'echo $((1 << 2)) app --password=<REDACTED>; git status'
  );
});

test('applies unquoted heredoc continuations before delimiter matching', () => {
  const sanitized = sanitizeCommand('cat <<EOF\nprefix\\\nEOF\nAPI_TOKEN= canary-continuation\nEOF');
  assert.ok(!sanitized.includes('canary-continuation'), sanitized);
  assert.ok(sanitized.includes('<REDACTED>'), sanitized);
});

test('redacts joined URL fragments without crossing argument boundaries', () => {
  assert.strictEqual(
    sanitizeCommand("psql 'postgres://app:alpha''beta@db.example/prod'"),
    "psql 'postgres://app:<REDACTED>@db.example/prod'"
  );
  assert.strictEqual(
    sanitizeCommand("curl 'http://localhost:3000' --password='alpha@canary-tail'"),
    "curl 'http://localhost:3000' --password=<REDACTED>"
  );
});

console.log(`\nPassed: ${passed}\nFailed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
