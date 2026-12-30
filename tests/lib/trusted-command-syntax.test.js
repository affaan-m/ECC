const assert = require('node:assert/strict');
const test = require('node:test');
const { hasInvalidShellSyntax } = require('../../scripts/lib/trusted-command-syntax');

test('accepts ordinary unquoted and double-quoted arguments', () => {
  assert.equal(hasInvalidShellSyntax('node --version'), false);
  assert.equal(hasInvalidShellSyntax('node --version "two words"'), false);
});

test('rejects an unfinished double-quoted argument', () => {
  assert.equal(hasInvalidShellSyntax('node --version "two words'), true);
});

test('rejects commands split across multiple lines', () => {
  assert.equal(hasInvalidShellSyntax('node\n--version'), true);
});
