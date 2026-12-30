'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const yaml = require('js-yaml');
const { adaptCursorRule } = require('../../scripts/lib/install/cursor-rule');

function metadata(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, 'Cursor rules must carry native activation metadata');
  return yaml.load(match[1]);
}

test('common rules activate globally while retaining their Markdown body', () => {
  const body = '# Coding Style\n\nUse descriptive names.\n';
  const actual = adaptCursorRule(body, 'rules/common/coding-style.md');
  assert.deepEqual(metadata(actual), { description: 'Coding Style', alwaysApply: true });
  assert.ok(actual.endsWith(body));
});

test('file-scoped rules retain every pattern without becoming global', () => {
  const source = '---\npaths:\n  - "**/*.tsx"\n  - "src/**/*.ts"\n---\n# React Patterns\n\nUse named exports.\n';
  const actual = adaptCursorRule(source, 'rules/react/patterns.md');
  assert.deepEqual(metadata(actual), {
    description: 'React Patterns', globs: ['**/*.tsx', 'src/**/*.ts'], alwaysApply: false,
  });
  assert.ok(!Object.hasOwn(metadata(actual), 'paths'));
  assert.ok(actual.endsWith('# React Patterns\n\nUse named exports.\n'));
});

test('a common rule with explicit paths keeps its restricted scope', () => {
  const actual = adaptCursorRule('---\npaths: "**/*.md"\n---\n# Markdown\n', 'rules/common/markdown.md');
  assert.deepEqual(metadata(actual).globs, ['**/*.md']);
  assert.equal(metadata(actual).alwaysApply, false);
});

test('an explicit description takes precedence over the heading and remains valid YAML', () => {
  const actual = adaptCursorRule('---\ndescription: \'  Quotes "and": colons  \'\n---\n# Fallback\n', 'rules/python/patterns.md');
  assert.equal(metadata(actual).description, 'Quotes "and": colons');
  assert.equal(metadata(actual).alwaysApply, false);
});

test('unscoped language rules without a description stay manually selectable', () => {
  const body = 'Follow the project convention.\n';
  assert.deepEqual(metadata(adaptCursorRule(body, 'rules/python/patterns.md')), { alwaysApply: false });
});

test('CRLF source files retain CRLF and support Windows-style source paths', () => {
  const body = '# Testing\r\n\r\nUse focused fixtures.\r\n';
  const actual = adaptCursorRule('---\r\ndescription: Testing\r\n---\r\n' + body, 'rules\\common\\testing.md');
  assert.deepEqual(metadata(actual), { description: 'Testing', alwaysApply: true });
  assert.ok(actual.endsWith(body));
  assert.doesNotMatch(actual, /(?<!\r)\n/);
});

test('invalid metadata cannot silently broaden a rule to global activation', () => {
  for (const frontmatter of ['true', '42', '[]', 'paths: [1]', 'paths: " "', 'paths: null', 'paths: { glob: "**/*.js" }']) {
    assert.throws(() => adaptCursorRule('---\n' + frontmatter + '\n---\n# Scoped\n', 'rules/common/scoped.md'),
      /Cannot adapt Cursor rule rules\/common\/scoped.md: (frontmatter must be an object|paths must contain non-empty strings)/);
  }
});

test('malformed YAML is refused instead of stripping its intended scope', () => {
  assert.throws(() => adaptCursorRule('---\npaths: [\n---\n# Scoped\n', 'rules/common/scoped.md'), yaml.YAMLException);
});
