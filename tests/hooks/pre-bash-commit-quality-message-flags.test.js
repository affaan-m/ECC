/**
 * Commit-message checks for the -m forms Git accepts: in a short-flag cluster
 * (-am, -sm), attached (-m"msg", -m=msg), and only on the git commit command.
 *
 * Run with: node tests/hooks/pre-bash-commit-quality-message-flags.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const hook = require('../../scripts/hooks/pre-bash-commit-quality');

// An inherited Git location would point the fixture's git commands, and the hook's,
// at another repository.
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete process.env[key];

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

const issueTypes = command => {
  const res = hook.validateCommitMessage(command);
  return res === null ? null : res.issues.map(issue => issue.type).sort();
};

function git(repoDir, ...args) {
  const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
}

/** Run fn in a temporary repository with one committed file, restoring cwd and console.error. */
function inRepoWithCommittedFile(fn) {
  const previousCwd = process.cwd();
  const previousError = console.error;
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-quality-flags-'));
  const lines = [];
  try {
    git(repoDir, 'init', '-q');
    git(repoDir, 'config', 'user.name', 'ECC Test');
    git(repoDir, 'config', 'user.email', 'ecc@example.com');
    // A global commit.gpgsign would make the fixture's own commit need a key.
    git(repoDir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'const clean = true;\n');
    git(repoDir, 'add', 'index.js');
    git(repoDir, 'commit', '-q', '-m', 'chore: init');
    process.chdir(repoDir);
    console.error = (...args) => lines.push(args.join(' '));
    return fn(repoDir, () => lines.join('\n'));
  } finally {
    console.error = previousError;
    process.chdir(previousCwd);
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

console.log('\n=== Testing commit-message flag forms ===\n');

test('reads -m at the end of a cluster of value-less short flags', () => {
  assert.deepStrictEqual(issueTypes('git commit -am "Fix stuff"'), ['format']);
  assert.deepStrictEqual(issueTypes("git commit -am 'Refactor.'"), ['format', 'punctuation']);
  assert.deepStrictEqual(issueTypes('git commit -sm "feat: sign off the change"'), []);
  assert.deepStrictEqual(issueTypes('git commit -anm "fix(api): Retry once"'), ['capitalization']);
});

test('reads the complete attached shell word, as Git receives it', () => {
  assert.deepStrictEqual(issueTypes('git commit -m"feat: no space after flag"'), []);
  assert.strictEqual(hook.validateCommitMessage('git commit -mWIP').message, 'WIP');
  for (const command of ['git commit -m="Fix stuff."', "git commit -m='Fix stuff.'"]) {
    const res = hook.validateCommitMessage(command);
    assert.strictEqual(res.message, '=Fix stuff.', command);
    assert.deepStrictEqual(issueTypes(command), ['format', 'punctuation'], command);
  }
});

test('a value of another option or a pathspec after -- is not the message', () => {
  assert.strictEqual(hook.validateCommitMessage('git commit -F -message.txt'), null);
  assert.strictEqual(hook.validateCommitMessage('git commit -- -main.js'), null);
  assert.strictEqual(hook.validateCommitMessage('git commit -Cm'), null);
  assert.deepStrictEqual(issueTypes('git commit -F -message.txt -m "Fix later"'), ['format']);
});

test('another command on the line is not read as the commit', () => {
  assert.strictEqual(hook.validateCommitMessage('echo -am x && git commit'), null);
  assert.deepStrictEqual(issueTypes('echo -am x && git commit -m "feat: real subject"'), []);
});

test('an unquoted value is one shell word, as Git receives it', () => {
  assert.strictEqual(hook.validateCommitMessage('git commit -m Fix stuff').message, 'Fix');
});

test('reads a here-document message given to -am', () => {
  const command = 'git commit -am "$(cat <<\'EOF\'\nFix things\n\nBody.\nEOF\n)"';
  assert.strictEqual(hook.validateCommitMessage(command).message, 'Fix things\n\nBody.');
  assert.deepStrictEqual(issueTypes(command), ['format']);
});

test('checks a commit run through command, env or another wrapper', () => {
  for (const prefix of ['command', 'env GIT_EDITOR=true', 'nohup']) {
    assert.deepStrictEqual(issueTypes(`${prefix} git commit -m "Fix stuff."`), ['format', 'punctuation'], prefix);
  }
});

test('a literal double quote in a here-document subject keeps the whole message', () => {
  const command = 'git commit -m "$(cat <<\'EOF\'\nfix: handle "quote\nEOF\n)"';
  const res = hook.validateCommitMessage(command);
  assert.strictEqual(res.message, 'fix: handle "quote');
  assert.deepStrictEqual(res.issues, []);
});

test('quoted options, an empty attached value, redirections and pipes reach the real message', () => {
  for (const command of [
    'git commit "-am" "Fix stuff."',
    'git commit "-mFix stuff."',
    'git commit -m"" "Fix stuff."',
    'git commit -m 2>/dev/null "Fix stuff."',
    "printf '' | git commit -m \"Fix stuff.\"",
    'git commit -F msg.txt && git commit --allow-empty -m "Fix stuff."',
  ]) {
    assert.strictEqual(hook.validateCommitMessage(command).message, 'Fix stuff.', command);
    assert.deepStrictEqual(issueTypes(command), ['format', 'punctuation'], command);
  }
});

test('a here-document given to a quoted attached option is read like a separate one', () => {
  for (const command of [
    'git commit "-m$(cat <<\'EOF\'\nfix: handle input\nEOF\n)"',
    'git commit "--message=$(cat <<\'EOF\'\nfix: handle input\nEOF\n)"',
  ]) {
    const res = hook.validateCommitMessage(command);
    assert.strictEqual(res.message, 'fix: handle input', command);
    assert.deepStrictEqual(res.issues, [], command);
  }
});

test('shell structure decides which command is the commit', () => {
  const real = [
    'if git diff --quiet; then :; else git commit -am "Fix stuff."; fi',
    '! git commit -m "Fix stuff."',
    '{ git commit -m "Fix stuff."; }',
    'git commit \\\n  -m "Fix stuff."',
    'git commit > >(tee log -m "fix: y") -m "Fix stuff."',
    'exec -a name git commit -m "Fix stuff."',
    "cat <<'EOF'\ngit commit -m \"feat: body\"\nEOF\ngit commit -m \"Fix stuff.\"",
    'unused() { git commit -m "feat: example"; }; git commit -m "Fix stuff."',
    `env -S 'git commit' -m "Fix stuff."`,
    `env -S 'git commit -m "Fix stuff."'`,
    'cat <<EOF\n$(git commit -m "Fix stuff.")\nEOF',
    'echo `git commit -m "Fix stuff."`',
  ];
  for (const command of real) {
    assert.strictEqual(hook.validateCommitMessage(command).message, 'Fix stuff.', command);
  }
  const none = [
    'printf x # | git commit -m "Bad."',
    'if git diff --quiet; then echo -am "Bad."; fi',
    '{ echo -am "Bad."; }',
    'git commit -F <(echo -m "Bad.")',
    'exec -a git echo commit -m "Bad."',
    `env -S 'echo ok; git commit -m "Bad."'`,
    "cat <<'EOF'\n$(git commit -m \"Bad.\")\nEOF",
  ];
  for (const command of none) assert.strictEqual(hook.validateCommitMessage(command), null, command);
});

test('a numeric message before &> is checked', () => {
  assert.deepStrictEqual(issueTypes('git commit --allow-empty -m 123&>/dev/null'), ['format']);
});

test('a literal double quote in a here-document body keeps the whole message', () => {
  const command = 'git commit -m "$(cat <<\'EOF\'\nfix: handle input\n\nRemove the extra " character.\nEOF\n)"';
  const res = hook.validateCommitMessage(command);
  assert.strictEqual(res.message, 'fix: handle input\n\nRemove the extra " character.');
  assert.deepStrictEqual(res.issues, []);
});

test('the hook checks an -am message when the change is modified but not staged', () => {
  inRepoWithCommittedFile((repoDir, stderr) => {
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'const clean = false;\n');
    const input = JSON.stringify({ tool_input: { command: 'git commit -am "Fix stuff."' } });
    const result = hook.evaluate(input);

    assert.strictEqual(result.output, input);
    assert.strictEqual(result.exitCode, 0, 'message issues warn, they do not block');
    assert.ok(stderr().includes('does not follow conventional commit format'), stderr());
    assert.ok(stderr().includes('should not end with a period'), stderr());
  });
});

test('the hook reports no message issue for an -am in another command', () => {
  inRepoWithCommittedFile((repoDir, stderr) => {
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'const clean = false;\n');
    git(repoDir, 'add', 'index.js');
    const input = JSON.stringify({ tool_input: { command: 'echo -am "Fix stuff." && git commit -F msg.txt' } });

    assert.strictEqual(hook.evaluate(input).exitCode, 0);
    assert.ok(!stderr().includes('Commit Message Issues'), stderr());
  });
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
