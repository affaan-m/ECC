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

test('keeps unquoted semicolons blocked on Windows', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    assert.equal(hasInvalidShellSyntax('node --version;'), true);
    assert.equal(hasInvalidShellSyntax('node --version "one;two"'), false);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

test('uses cmd.exe quote rules for benign Windows arguments', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    assert.equal(hasInvalidShellSyntax('node --version "C:\\temp\\"'), false);
    assert.equal(hasInvalidShellSyntax("node --version O'Brien"), false);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});
