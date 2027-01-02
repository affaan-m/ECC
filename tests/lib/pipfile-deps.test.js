'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { readPipfileDeps } = require('../../scripts/lib/pipfile-deps');

test('Pipfile reader recognizes root dotted and inline package declarations', () => {
  assert.deepStrictEqual(readPipfileDeps([
    'packages.flask.version = "*"',
    'packages = { fastapi = { version = "*" }, requests = "*" }',
  ].join('\n')), ['flask', 'fastapi', 'requests']);
});

test('Pipfile reader excludes development tables and unfinished keys', () => {
  assert.deepStrictEqual(readPipfileDeps([
    '[dev-packages]',
    'flask = "*"',
    '[packages.fastapi]',
    'version = "*"',
    '[packages]',
    '"unfinished = "*"',
  ].join('\n')), ['fastapi']);
});
