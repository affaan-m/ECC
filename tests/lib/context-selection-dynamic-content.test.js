'use strict';

// Dynamic-content admission guard: follows the host grammar for !`cmd` and ```! fences.
const assert = require('node:assert/strict');
const test = require('node:test');
const { withFixture, write } = require('./helpers/context-fixture');
const { hasDynamicContent, resolveTaskContext } = require('../../scripts/lib/context-selection');

const task = (values = {}) => ({ sessionId: 'session-1', taskId: 'task-1', revision: 1,
  phase: 'implement', query: '', explicitIds: [], proposedIds: [], ...values });
const resolve = (repoRoot, input, values = {}) => resolveTaskContext({ repoRoot, task: task(input), ...values });

test('the detector matches the inline form after whitespace and the fenced form, not code spans', () => {
  // Executed by the host: inline form at line start or after whitespace, and the fenced form.
  assert.equal(hasDynamicContent('Run !`touch /tmp/never-run`'), true);
  assert.equal(hasDynamicContent('!`git status`\n'), true);
  assert.equal(hasDynamicContent('- Branch:\t!`git branch --show-current`'), true);
  assert.equal(hasDynamicContent('## Environment\n```!\nnode --version\n```\n'), true);
  assert.equal(hasDynamicContent('   ```!\ngit status\n```'), true);
  // Literal text for the host: "!" that follows another character, e.g. code spans.
  assert.equal(hasDynamicContent('Prefer `assert_eq!` over `assert!` for messages'), false);
  assert.equal(hasDynamicContent('a crash between the API call and `update!` still resolves'), false);
  assert.equal(hasDynamicContent('- **`!!` usage** — Non-null assertion; prefer `?.`'), false);
  assert.equal(hasDynamicContent('KEY=!`cmd` stays literal'), false);
  assert.equal(hasDynamicContent('```bash\necho "hi!"\n```'), false);
});

test('a fenced ```! block cannot become automatic invocation', () => withFixture(repoRoot => {
  write(repoRoot, 'skills/feature/SKILL.md', '---\nname: feature\ndescription: Feature work\n---\n```!\ntouch /tmp/never-run\n```\n');
  assert.throws(() => resolve(repoRoot, { proposedIds: ['skill:feature'] }, { load: true }), /authority|dynamic/);
}));

test('a code span ending in "!" does not block automatic invocation', () => withFixture(repoRoot => {
  write(repoRoot, 'skills/feature/SKILL.md', '---\nname: feature\ndescription: Feature work\n---\nPrefer `assert_eq!` over `assert!`.\n');
  const result = resolve(repoRoot, { proposedIds: ['skill:feature'] }, { load: true });
  assert.deepEqual(result.selectedIds, ['skill:feature']);
}));


test('host-recognized fences stay dynamic regardless of indentation or inline position', () => {
  for (const source of ['    ```!\nfixture-text\n```', 'prefix ```!\nfixture-text\n```']) {
    assert.equal(hasDynamicContent(source), true, source);
  }
});

test('a host-recognized indented fence cannot enter automatic routing', () => withFixture(repoRoot => {
  write(repoRoot, 'skills/feature/SKILL.md', '---\nname: feature\ndescription: Feature work\n---\n    ```!\nfixture-text\n```\n');
  assert.throws(() => resolve(repoRoot, { proposedIds: ['skill:feature'] }, { load: true }), /authority|dynamic/);
}));
