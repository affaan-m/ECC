'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  readTomlQuotedValue,
  tomlKeyStarts,
  tomlKeyEnd,
} = require('../../scripts/lib/toml-keys');

test('TOML quoted reader returns null for unfinished strings', () => {
  assert.strictEqual(readTomlQuotedValue('"unfinished\nnext', 0), null);
  assert.strictEqual(readTomlQuotedValue('"""unfinished\nnext', 0), null);
});

test('TOML key helpers skip comments and decode escaped key names', () => {
  const source = '# comment\n[packages]\n"fl\\u0061sk" = "*"\n';
  const starts = [...tomlKeyStarts(source)].map(entry => entry.index);
  assert.strictEqual(starts.length, 2);
  assert.notStrictEqual(tomlKeyEnd(source, starts[1], 'flask'), -1);
});
