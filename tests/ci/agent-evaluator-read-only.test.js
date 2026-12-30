'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evaluator-git-'));
const marker = path.join(root, 'executed');
function git(args, options = {}) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', ...options });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

try {
  git(['init', '-q']);
  fs.writeFileSync(path.join(root, 'file.txt'), 'first\n');
  fs.writeFileSync(path.join(root, '.gitattributes'), '*.txt filter=fixture diff=fixture\n');
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test: evaluator fixture']);
  const commit = git(['rev-parse', 'HEAD']);
  const executable = path.join(root, 'configured-program.cjs');
  fs.writeFileSync(executable, `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(marker)}, process.argv[2] + '\\n');
if (process.argv[2] === 'clean') process.stdout.write(fs.readFileSync(0));
else if (process.argv[2] === 'monitor') process.stdout.write('clock\\0');
`);
  const command = `"${process.execPath.replace(/\\/g, '/')}" "${executable.replace(/\\/g, '/')}"`;
  git(['config', 'core.fsmonitor', `${command} monitor`]);
  git(['config', 'filter.fixture.clean', `${command} clean`]);
  git(['config', 'diff.fixture.command', `${command} external`]);
  git(['config', 'diff.fixture.textconv', `${command} textconv`]);
  git(['config', 'gpg.program', `${command} signature`]);
  git(['config', 'log.showSignature', 'true']);
  fs.writeFileSync(path.join(root, 'file.txt'), 'second\n');

  // Confirm the fixture actually exposes both executable paths despite diff flags.
  git(['--no-pager', 'diff', '--no-ext-diff', '--no-textconv']);
  const invoked = fs.readFileSync(marker, 'utf8');
  assert.match(invoked, /monitor/);
  assert.match(invoked, /clean/);
  fs.unlinkSync(marker);

  let checked = 0;
  for (const locale of ['', 'docs/ja-JP/']) {
    const doc = fs.readFileSync(path.join(__dirname, '../..', locale, 'agents/agent-evaluator.md'), 'utf8');
    const commands = [...doc.matchAll(/`(GIT_OPTIONAL_LOCKS=0 git [^`]+)`/g)].map(match => match[1]);
    assert.equal(commands.length, 3);
    for (const commandText of commands) {
      const tokens = commandText.split(' ');
      assert.equal(tokens.shift(), 'GIT_OPTIONAL_LOCKS=0');
      assert.equal(tokens.shift(), 'git');
      const args = tokens.map(token => ['<commit>', '<base-commit>', '<target-commit>'].includes(token) ? commit : token);
      const beforeIndex = fs.readFileSync(path.join(root, '.git/index'));
      git(args, { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
      assert.ok(!fs.existsSync(marker), `${locale}${commandText} invoked configured code`);
      assert.deepEqual(fs.readFileSync(path.join(root, '.git/index')), beforeIndex);
      checked++;
    }
  }
  console.log(`PASS ${checked} documented Git commands avoid configured programs and index writes`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
