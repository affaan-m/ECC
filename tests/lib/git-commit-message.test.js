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

/** The raw message word, or null. */
function messageWord(command) {
  const found = findCommitMessage(command);
  return found === null ? null : found.text.slice(found.start, found.end);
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
  // A quote around the option itself: the rest of the word, reopened with that quote.
  assert.deepStrictEqual(findCommitMessage('git commit "-mFix stuff"'), { text: '"Fix stuff"', start: 0, end: 11 });
  assert.deepStrictEqual(findCommitMessage("git commit '--message=Fix'"), { text: "'Fix'", start: 0, end: 5 });
  assert.deepStrictEqual(findCommitMessage('git commit -"m"Fix'), { message: 'Fix' });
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

test('conditions: a commit in any part of if, while or a list is read, other commands are not', () => {
  assert.strictEqual(messageText('if git commit -m "fix: a"; then :; fi'), '"fix: a"; then :; fi');
  assert.strictEqual(messageText('if git diff --quiet; then :; else git commit -am "fix: a"; fi'), '"fix: a"; fi');
  assert.strictEqual(messageText('[ -f x ] && git commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(findCommitMessage('if git diff --quiet; then echo -am x; fi'), null);
  assert.strictEqual(findCommitMessage('git commit -F msg.txt || echo -m x'), null);
  assert.strictEqual(findCommitMessage('while git commit -F m; do echo -m x; done'), null);
});

test('negation and groups: the commit inside is read, other commands are not', () => {
  assert.strictEqual(messageText('! git commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('{ git commit -m "fix: a"; }'), '"fix: a"; }');
  assert.strictEqual(messageText('(git commit -m "fix: a")'), '"fix: a")');
  assert.strictEqual(findCommitMessage('! echo -m x'), null);
  assert.strictEqual(findCommitMessage('{ echo -am x; git commit; }'), null);
  assert.strictEqual(findCommitMessage('(echo -am x) && git commit -F m'), null);
});

test('continued lines join the commit\'s words, and stay separate from other commands', () => {
  assert.strictEqual(messageText('git commit \\\n  -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git \\\ncommit -am "fix: a"'), '"fix: a"');
  assert.strictEqual(findCommitMessage('echo \\\n  -am x && git commit'), null);
  assert.strictEqual(messageText('if git diff --quiet; then :; else \\\n  git commit -am "fix: a"; fi'), '"fix: a"; fi');
  // A backslash at the end of a comment does not continue it: the next line is its own command.
  assert.strictEqual(findCommitMessage('git commit -F msg.txt # note \\\n-m "x"'), null);
});

test('process substitutions: their commands are not the commit\'s arguments', () => {
  assert.strictEqual(messageText('git commit > >(tee log -m y) -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit 2> >(grep -m 1 x) -m "fix: a"'), '"fix: a"');
  assert.strictEqual(findCommitMessage('git commit -F <(echo -m x)'), null);
  assert.strictEqual(findCommitMessage('git commit -m <(echo x)'), null);
});

test('comments: flags in a comment are inert, a commit after one is read', () => {
  assert.strictEqual(findCommitMessage('printf x # | git commit -m "Bad."'), null);
  assert.strictEqual(findCommitMessage('git commit -F msg.txt # -m "x"'), null);
  assert.strictEqual(findCommitMessage('git commit #-m x'), null);
  assert.strictEqual(messageText('# note -m x\ngit commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('git commit -m "fix: #1"'), '"fix: #1"');
});

test('exec -a sets argv0: the program is the word after its value', () => {
  assert.strictEqual(messageText('exec -a name git commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(messageText('exec -cl git commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(findCommitMessage('exec -a git echo commit -m x'), null);
  // -a may end a cluster (-ca, -la) and take the next word, or have its value attached.
  for (const options of ['-ca name', '-la name', '-cla name', '-aname', '-acl']) {
    assert.strictEqual(messageText(`exec ${options} git commit -m "fix: a"`), '"fix: a"', options);
  }
  assert.strictEqual(findCommitMessage('exec -ca git echo commit -m x'), null);
  assert.strictEqual(messageText('env -iu HOME git commit -m "fix: a"'), '"fix: a"');
});

test('env -S splits its payload into arguments, and the words after it follow them', () => {
  for (const command of [`env -S 'git commit -m "fix: a"'`, `env --split-string='git commit -m "fix: a"'`, `env -S'git commit -m "fix: a"'`,
    `env -S 'X=1 git commit -m "fix: a" # note'`, `env -S '-i git commit -m "fix: a"'`]) {
    assert.deepStrictEqual(findCommitMessage(command), { message: 'fix: a' }, command);
  }
  assert.strictEqual(messageText(`env -S 'git commit' -m "fix: a"`), '"fix: a"');
  assert.strictEqual(messageText(`env -S 'git commit -m' "fix: a"`), '"fix: a"');
  // env splits on ASCII blanks only, so a non-breaking space stays in the message.
  assert.deepStrictEqual(findCommitMessage("env -S 'git commit -m fix:\u00a0support'"), { message: 'fix:\u00a0support' });
  assert.deepStrictEqual(findCommitMessage("env -S 'git\vcommit\f-m\rfix'"), { message: 'fix' });
  // env runs no shell: `;` is an argument of echo.
  assert.strictEqual(findCommitMessage(`env -S 'echo ok; git commit -m "fix: a"'`), null);
  assert.strictEqual(findCommitMessage(`env -S 'echo -m x'`), null);
  assert.strictEqual(findCommitMessage(`env -S 'git commit -m "x'`), null);
});

test('a numeric message before &> is the message', () => {
  assert.strictEqual(messageText('git commit --allow-empty -m 123&>/dev/null'), '123&>/dev/null');
  assert.strictEqual(findCommitMessage('git commit --allow-empty -m 123>/dev/null'), null);
});

test('a here-document body that looks like a commit is not the commit', () => {
  const command = "cat <<'EOF'\ngit commit -m Fixes.\nEOF\ngit commit -m Fix";
  const found = findCommitMessage(command);
  assert.strictEqual(found.start, command.lastIndexOf('Fix'));
  assert.strictEqual(findCommitMessage("cat <<'EOF'\ngit commit -m Fixes.\nEOF"), null);
});

test('case items, loops and functions: their commits are read, headers and patterns are not', () => {
  assert.strictEqual(messageText('case $x in -m) git commit -m "fix: a";; esac'), '"fix: a";; esac');
  assert.strictEqual(findCommitMessage('case "-m x" in -am) echo;; esac'), null);
  assert.strictEqual(findCommitMessage('for m in -am x; do echo $m; done'), null);
  assert.strictEqual(messageText('for f in a; do git commit -m "fix: a"; done'), '"fix: a"; done');
});

test('a commit in a function definition does not hide the commit that runs', () => {
  assert.strictEqual(messageText('unused() { git commit -m "fix: example"; }; git commit -m "Bad."'), '"Bad."');
  assert.strictEqual(messageText('f() { git commit -m "fix: a"; }; f'), '"fix: a"; }; f');
});

test('substitutions run in an unquoted here-document, in backquotes and in ${...}', () => {
  assert.strictEqual(messageText('cat <<EOF\n$(git commit -m "fix: a")\nEOF'), '"fix: a")\nEOF');
  assert.strictEqual(messageText('cat <<EOF\nE\\\nOF\ngit commit -m "fix: a"\nEOF'), '"fix: a"\nEOF');
  assert.strictEqual(findCommitMessage("cat <<'EOF'\n$(git commit -m \"x\")\nEOF"), null);
  assert.strictEqual(findCommitMessage("cat <<'EOF'\nE\\\nOF\ngit commit -m x\nEOF"), null);
  assert.strictEqual(messageText(': <<OUT "$(cat <<IN\nbody\nIN\n)"\nignored\nOUT\ngit commit -m "fix: a"'), '"fix: a"');
  assert.strictEqual(findCommitMessage('cat <<`git commit -m Bad.`\nx\n`git commit -m Bad.`'), null);
  assert.strictEqual(messageText('echo `git commit -m "fix: a"`'), '"fix: a"`');
  assert.strictEqual(messageText('echo ${u:-$(git commit -m "fix: a")}'), '"fix: a")}');
  assert.deepStrictEqual(findCommitMessage('echo `git commit -m \\$x`'), { message: '$x' });
  // The message word ends where the shell ends it, before a closing backquote or parenthesis.
  assert.strictEqual(messageWord('echo `git commit -m "fix: a"`x'), '"fix: a"');
  assert.strictEqual(messageWord('echo $(git commit -mfix)'), 'fix');
  assert.strictEqual(messageWord('git commit -m "fix: a" && b'), '"fix: a"');
});

test('no -m, or -m with nothing after it, is no message', () => {
  assert.strictEqual(findCommitMessage('git commit'), null);
  assert.strictEqual(findCommitMessage('git commit -am'), null);
  assert.strictEqual(findCommitMessage('git commit --message'), null);
  assert.strictEqual(findCommitMessage('git commit -F msg.txt'), null);
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
