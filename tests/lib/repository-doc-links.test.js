'use strict';

const assert = require('assert');
const path = require('path');
const { test } = require('node:test');
const { rewriteRepositoryDocLinks } = require('../../scripts/lib/repository-doc-links');

const root = path.resolve('/repo');

test('rewrites a repository document link as a stable URL for a standalone carrier', () => {
  const source = path.join(root, 'commands/plan-prd.md');
  const destination = path.join(root, 'pi/core/commands/plan-prd.md');
  assert.strictEqual(
    rewriteRepositoryDocLinks('[guide](../docs/PLAN-PRD-PATTERN.md)', source, destination, root),
    '[guide](https://github.com/affaan-m/ECC/blob/main/docs/PLAN-PRD-PATTERN.md)'
  );
});

test('preserves external, root-relative, anchor, and non-document links', () => {
  const source = path.join(root, 'skills/demo/SKILL.md');
  const destination = path.join(root, 'plugins/devin/skills/demo/SKILL.md');
  const text = '[web](https://example.com) [root](/docs/a.md) [anchor](#a) [local](../scripts/a.js)';
  assert.strictEqual(rewriteRepositoryDocLinks(text, source, destination, root), text);
});

test('rewrites a skill document link as a stable URL for Pi and Devin', () => {
  const source = path.join(root, 'skills/mcp-server-patterns/SKILL.md');
  for (const destination of [
    path.join(root, 'pi/core/skills/mcp-server-patterns/SKILL.md'),
    path.join(root, 'plugins/devin/skills/mcp-server-patterns/SKILL.md'),
  ]) {
    assert.strictEqual(
      rewriteRepositoryDocLinks('[routing](../../docs/capability-surface-selection.md)', source, destination, root),
      '[routing](https://github.com/affaan-m/ECC/blob/main/docs/capability-surface-selection.md)'
    );
  }
});

test('rewrites angle-bracket destinations without treating the title as a path', () => {
  const source = path.join(root, 'commands/guide.md');
  const text = '[guide](<../docs/Install (local).md#setup> "Setup") ![map](<../docs/site map.png>)';
  assert.strictEqual(
    rewriteRepositoryDocLinks(text, source, null, root),
    '[guide](<https://github.com/affaan-m/ECC/blob/main/docs/Install (local).md#setup> "Setup") ' +
      '![map](<https://github.com/affaan-m/ECC/blob/main/docs/site map.png>)'
  );
  const untouched = '[web](<https://example.com>) [asset](<../assets/a b.png>)';
  assert.strictEqual(rewriteRepositoryDocLinks(untouched, source, null, root), untouched);
});
