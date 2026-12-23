/**
 * Tests for scripts/lib/git-commit-message.js
 *
 * Run with: node tests/lib/git-commit-message.test.js
 */

'use strict';

const assert = require('assert');

const { findCommitMessage } = require('../../scripts/lib/git-commit-message');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

/** The raw text from the message start to the end of the command, or null. */
function messageText(command) {
  const found = findCommitMessage(command);
  return found === null ? null : found.text.slice(found.start);
}

console.log('\n=== Testing git-commit-message.js ===\n');

test('-m and --message values, separate or attached', () => {
  assert.strictEqual(messageText('git commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit -m"fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit -mWIP'), 'WIP');
  assert.strictEqual(messageText('git commit -m="fix: a"'), '="fix: a"');
  assert.strictEqual(messageText('git commit --message="fix: a"'), '"fix: a"');
  assert.strictEqual(messageText("git commit --message 'fix: a'"), "'fix: a'");
});

test('-m at the end of a cluster of value-less short flags', () => {
  for (const flags of ['-am', '-sm', '-anm', '-vm', '-qam']) {
    assert.strictEqual(messageText(`git commit ${flags} "fix: a"`), '"fix: a"', flags);
  }
});

test('a value-taking option consumes its value, in its cluster or as the next word', () => {
  for (const command of ['git commit -Cm', 'git commit -cm', 'git commit -Fm', 'git commit -tm', 'git commit -Sm "x"', 'git commit -um "x"']) {
    assert.strictEqual(findCommitMessage(command), null, command);
  }
  assert.strictEqual(findCommitMessage('git commit -F -message.txt'), null);
  assert.strictEqual(findCommitMessage('git commit --file -message.txt'), null);
  assert.strictEqual(messageText('git commit -F -message.txt -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit --author "-m x" -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit -C HEAD -m "fix: a"'), '"fix: a"');
});

test('-- ends the options, so a later -m-like word is a pathspec', () => {
  assert.strictEqual(findCommitMessage('git commit -- -main.js'), null);
  assert.strictEqual(findCommitMessage('git commit -a -- -m'), null);
  assert.strictEqual(messageText('git commit -m "fix: a" -- -main.js'), '"fix: a" -- -main.js');
});

test('only the git commit command itself is read', () => {
  assert.strictEqual(findCommitMessage('echo -am x && git commit'), null);
  assert.strictEqual(findCommitMessage('echo -m "fix: a"; git status'), null);
  assert.strictEqual(messageText('echo -am x && git commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git add . && git commit -am "fix: a" && git push'), '"fix: a" && git push');
  assert.strictEqual(findCommitMessage('git status -m x'), null);
});

test('git options before commit and environment assignments are skipped', () => {
  assert.strictEqual(messageText('git -C repo commit -am "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git -c core.editor=true commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('GIT_EDITOR=true git commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('/usr/bin/git commit -m "fix: a"'), '"fix: a"');
});

test('wrappers that run the next command are skipped', () => {
  for (const prefix of ['command', 'env', 'env GIT_EDITOR=true', 'env -u HOME', 'exec', 'nohup', 'time', 'command env X=1']) {
    assert.strictEqual(messageText(`${prefix} git commit -m "fix: a"`), '"fix: a"', prefix);
  }
  assert.strictEqual(findCommitMessage('env ls -m x'), null);
  assert.strictEqual(findCommitMessage('command -v git'), null);
});

test('the message offset is in the original command, after a quoted copy of the same text', () => {
  const command = 'echo "git commit -m x" && git commit -m "fix: a"';
  const found = findCommitMessage(command);
  assert.strictEqual(found.text, command);
  assert.strictEqual(found.start, command.lastIndexOf('"fix: a"'));
});

test('a literal quote in a here-document body does not move the message start', () => {
  const command = 'git commit -m "$(cat <<\'EOF\'\nfix: handle input\n\nRemove the extra " character.\nEOF\n)"';
  const found = findCommitMessage(command);
  assert.strictEqual(found.text, command);
  assert.strictEqual(found.start, command.indexOf('"$('));
});

test('options are read after quote removal, as Git receives them', () => {
  assert.strictEqual(messageText('git commit "-am" x'), 'x');
  assert.strictEqual(messageText("git commit '--message' x"), 'x');
  assert.deepStrictEqual(findCommitMessage('git commit "-mFix stuff"'), { message: 'Fix stuff' });
  assert.deepStrictEqual(findCommitMessage('git commit "--message=Fix"'), { message: 'Fix' });
});

test('an empty attached value leaves -m bare, so the next word is the message', () => {
  assert.strictEqual(messageText('git commit -m"" "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText("git commit -am'' x"), 'x');
});

test('redirections and their targets are not arguments', () => {
  assert.strictEqual(messageText('git commit -m >log "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit -m 2>/dev/null "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit -m 2>&1 "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit -m "fix: a" > out.log'), '"fix: a" > out.log');
});

test('each command of a pipeline is read on its own', () => {
  assert.strictEqual(messageText("printf '' | git commit -m \"fix: a\""), '"fix: a"');
  assert.strictEqual(findCommitMessage('git commit -F - | tee -m x'), null);
  assert.strictEqual(messageText('echo "a | git commit -m x" && git commit -m "fix: a"'), '"fix: a"');
});

test('a commit without a message does not hide a later one', () => {
  assert.strictEqual(messageText('git commit -F msg.txt && git commit --allow-empty -m "fix: a"'), '"fix: a"');
});

test('no -m, or -m with nothing after it, is no message', () => {
  assert.strictEqual(findCommitMessage('git commit'), null);
  assert.strictEqual(findCommitMessage('git commit -am'), null);
  assert.strictEqual(findCommitMessage('git commit --message'), null);
  assert.strictEqual(findCommitMessage('git commit -F msg.txt'), null);
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
