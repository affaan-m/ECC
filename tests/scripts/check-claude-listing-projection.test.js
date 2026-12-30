'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const SCRIPT = path.resolve(__dirname, '../../scripts/dev/check-claude-listing-projection.js');
const check = require(SCRIPT);

// Every case gets its own fake home and temp folder, so neither the real Claude
// user folder nor a real claude binary is ever involved.
async function sandbox(run) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ecc-listing-check-test-'));
  const homeDir = path.join(root, 'home');
  const tmpDir = path.join(root, 'tmp');
  const skillsDir = path.join(homeDir, '.claude', 'skills');
  fs.mkdirSync(homeDir);
  fs.mkdirSync(tmpDir);
  try { return await run({ root, homeDir, tmpDir, skillsDir }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const transcript = (content, skillCount = 3, loaded = null) => [
  JSON.stringify({ type: 'user', message: { content: 'hi' } }),
  JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', content, skillCount } }),
  ...(loaded ? [JSON.stringify({ type: 'user', toolUseResult: loaded })] : []),
  '',
].join('\n');

const DESCRIBED = '- ecc-guide: Guide: answers.\n- python-patterns: Idioms.';
const NAMED = '- ecc-guide: Guide: answers.\n- python-patterns';

// Stands in for both the ecc CLI and claude.
function fakeSpawn({ homeDir, listings = [DESCRIBED, NAMED, DESCRIBED], onSession,
  loaded = { success: true, commandName: 'python-patterns' } }) {
  const calls = [];
  const queue = [...listings];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (command === process.execPath) {
      const removing = args.includes('--remove');
      const listing = removing
        ? { status: 'removed', add: [], remove: ['python-patterns'] }
        : { status: 'applied', add: ['python-patterns'], remove: [] };
      return { status: 0, stdout: JSON.stringify(args.includes('listing') ? { listing } : {}), stderr: '' };
    }
    if (args[0] === '--version') return { status: 0, stdout: '9.9.9 (Claude Code)\n', stderr: '' };
    if (onSession) {
      const forced = onSession({ command, args, options });
      if (forced) return forced;
    }
    const id = args[args.indexOf('--session-id') + 1];
    const folder = path.join(homeDir, '.claude', 'projects', 'fixture');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${id}.jsonl`), transcript(queue.shift(), 3,
      args.includes('--allowedTools') ? loaded : null));
    return { status: 0, stdout: '', stderr: '' };
  };
  return { spawn, calls };
}

const execute = (box, argv, fake, extra = {}) => check.runCheck(check.parseArgs(argv), {
  spawn: fake.spawn, homeDir: box.homeDir, env: {}, tmpDir: box.tmpDir,
  signals: new EventEmitter(), ...extra,
});

test('argument parsing requires known flags and values', () => {
  assert.deepEqual(check.parseArgs([]), { run: false, userSkill: false, json: false, claude: 'claude', help: false });
  const claude = path.resolve('/x/claude');
  const parsed = check.parseArgs(['--run', '--user-skill', '--json', '--claude', claude]);
  assert.deepEqual(parsed, { run: true, userSkill: true, json: true, claude, help: false });
  assert.throws(() => check.parseArgs(['--claude']), /Missing value for --claude/);
  assert.throws(() => check.parseArgs(['--claude', '--run']), /Missing value for --claude/);
  assert.throws(() => check.parseArgs(['--bogus']), /Unknown argument: --bogus/);
});

test('a relative --claude path is fixed to the starting folder, a bare name stays a PATH lookup', () => {
  const claudeOf = value => check.parseArgs(['--claude', value]).claude;
  for (const value of ['./bin/claude', '../claude']) {
    assert.ok(path.isAbsolute(claudeOf(value)), value);
    assert.equal(path.resolve(claudeOf(value)), path.resolve(value));
  }
  assert.equal(claudeOf('claude-next'), 'claude-next');
});

// To the filesystem, `link/..` is the parent of the folder the link points to.
test('a --claude path through a symlink still names the same file', t => sandbox(({ root }) => {
  if (process.platform === 'win32') return t.skip('Windows drops `..` before it follows links');
  const claudeOf = value => check.parseArgs(['--claude', value]).claude;
  const absolute = [root, 'link', '..', 'claude'].join(path.sep);
  assert.equal(claudeOf(absolute), absolute);
  fs.mkdirSync(path.join(root, 'tools', 'bin'), { recursive: true });
  fs.symlinkSync(path.join(root, 'tools', 'bin'), path.join(root, 'link'));
  fs.writeFileSync(path.join(root, 'tools', 'claude'), 'wanted');
  fs.writeFileSync(path.join(root, 'claude'), 'another');
  const relative = [path.relative(process.cwd(), root), 'link', '..', 'claude'].join(path.sep);
  for (const value of [absolute, relative]) assert.equal(fs.readFileSync(claudeOf(value), 'utf8'), 'wanted', value);
}));

// On Windows a path can also be relative to a drive (`C:bin\claude.exe`) or to the current drive.
test('a --claude path relative to a drive is fixed to the starting folder', t => {
  if (process.platform !== 'win32') return t.skip('only Windows has paths relative to a drive');
  const claudeOf = value => check.parseArgs(['--claude', value]).claude;
  const cwd = process.cwd();
  const drive = cwd.slice(0, 2);
  const expected = {
    [`${drive}bin\\claude.exe`]: path.join(cwd, 'bin', 'claude.exe'),
    [`${drive}claude.exe`]: path.join(cwd, 'claude.exe'),
    '\\bin\\claude.exe': `${drive}\\bin\\claude.exe`,
    '/bin/claude.exe': `${drive}\\bin\\claude.exe`,
    [`${cwd}\\link\\..\\claude.exe`]: path.join(cwd, 'claude.exe'),
  };
  for (const [value, fixed] of Object.entries(expected)) assert.equal(claudeOf(value), fixed);
  // PowerShell opened from cmd.exe leaves `=C:` at the old folder when it moves on.
  process.chdir(cwd);
  t.mock.method(process, 'cwd', () => `${drive}\\moved`);
  assert.equal(claudeOf(`${drive}bin\\claude.exe`), `${drive}\\moved\\bin\\claude.exe`);
});

test('without --run the script prints usage and does nothing', () => sandbox(({ homeDir, tmpDir }) => {
  const child = spawnSync(process.execPath, [SCRIPT, '--claude', path.join(homeDir, 'absent')], {
    encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: homeDir,
      USERPROFILE: homeDir, TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /three short Haiku sessions/);
  assert.deepEqual(fs.readdirSync(homeDir), []);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
}));

test('listing entries are matched by exact name', () => {
  const content = [
    '- python-patterns-extra: Longer name: not the same skill.',
    '- ecc:python-patterns: Plugin copy.',
    '- ecc-guide: First line: with a colon.',
    'Second line of the description.',
    '- python-patterns',
  ].join('\n');
  const parsed = check.parseListing(transcript(content, 4), ['ecc-guide', 'python-patterns', 'absent', 'ecc']);
  assert.equal(parsed.skillCount, 4);
  assert.deepEqual(parsed.entries['python-patterns'], { listed: true, description: null });
  assert.deepEqual(parsed.entries['ecc-guide'],
    { listed: true, description: 'First line: with a colon.\nSecond line of the description.' });
  assert.deepEqual(parsed.entries.absent, { listed: false, description: null });
  assert.deepEqual(parsed.entries.ecc, { listed: false, description: null });
});

test('a transcript the script cannot read is an error, never a pass', () => {
  assert.throws(() => check.parseListing(`${JSON.stringify({ type: 'user' })}\n`, ['a']), /no skill_listing attachment/);
  assert.throws(() => check.parseListing(`${transcript('- a')}{broken`, ['a']), /line 3 is not valid JSON/);
  assert.throws(() => check.parseListing(transcript('- a', 'many'), ['a']), /unexpected skill_listing shape/);
  assert.throws(() => check.parseListing(transcript('- a: one\n- a'), ['a']), /listed more than once/);
});

const observed = (selected, routed, skillCount = 3) => ({ skillCount, entries: {
  'ecc-guide': selected === undefined ? { listed: false, description: null } : { listed: true, description: selected },
  'python-patterns': routed === undefined ? { listed: false, description: null } : { listed: true, description: routed },
} });

test('each phase comparison fails for its own reason', () => {
  const before = observed('Guide.', 'Idioms.');
  const fails = (phase, current, pattern) => {
    const failures = check.comparePhase(phase, before, current);
    assert.equal(failures.length, 1, failures.join('; '));
    assert.match(failures[0], pattern);
  };
  assert.deepEqual(check.comparePhase('before', before, before), []);
  assert.deepEqual(check.comparePhase('applied', before, observed('Guide.', null)), []);
  assert.deepEqual(check.comparePhase('removed', before, before), []);
  fails('before', observed('Guide.', null), /python-patterns has no description/);
  fails('before', observed(undefined, 'Idioms.'), /ecc-guide is not listed/);
  fails('applied', observed('Guide.', 'Idioms.'), /python-patterns still has a description/);
  fails('applied', observed('Guide.', undefined), /python-patterns is not listed/);
  fails('applied', observed(null, null), /ecc-guide has no description/);
  fails('applied', observed('Other.', null), /ecc-guide description changed/);
  fails('applied', observed('Guide.', null, 2), /skill count changed from 3 to 2/);
  fails('removed', observed('Guide.', null), /python-patterns has no description/);
  fails('removed', observed('Guide.', 'Different.'), /python-patterns description changed/);
});

test('the user skill is refused when anything already sits at its path', () => sandbox(({ skillsDir }) => {
  const destination = path.join(skillsDir, 'python-patterns');
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, 'SKILL.md'), 'mine');
  assert.throws(() => check.prepareUserSkill({ skillsDir, content: Buffer.from('ecc') }), /already exists/);
  assert.equal(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'), 'mine');

  fs.rmSync(destination, { recursive: true });
  // A junction needs no elevation on Windows and is ignored elsewhere.
  fs.symlinkSync(path.join(skillsDir, 'nowhere'), destination, 'junction');
  assert.throws(() => check.prepareUserSkill({ skillsDir, content: Buffer.from('ecc') }), /already exists/);
  assert.equal(fs.lstatSync(destination).isSymbolicLink(), true);
}));

test('cleanup removes only the unchanged copy and the folders it had to create', () => sandbox(({ homeDir, skillsDir }) => {
  const created = check.prepareUserSkill({ skillsDir, content: Buffer.from('ecc') });
  assert.equal(created.cleanup(), null);
  assert.deepEqual(fs.readdirSync(homeDir), []);

  fs.mkdirSync(skillsDir, { recursive: true });
  const kept = check.prepareUserSkill({ skillsDir, content: Buffer.from('ecc') });
  assert.equal(kept.cleanup(), null);
  assert.deepEqual(fs.readdirSync(skillsDir), []);

  const edited = check.prepareUserSkill({ skillsDir, content: Buffer.from('ecc') });
  const file = path.join(skillsDir, 'python-patterns', 'SKILL.md');
  fs.writeFileSync(file, 'edited meanwhile');
  assert.match(edited.cleanup(), /left in place/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited meanwhile');
}));

test('cleanup retains a same-byte replacement with a different identity', () => sandbox(({ skillsDir }) => {
  const created = check.prepareUserSkill({ skillsDir, content: Buffer.from('ecc') });
  const folder = path.join(skillsDir, 'python-patterns');
  const replacement = path.join(skillsDir, 'replacement');
  fs.mkdirSync(replacement);
  fs.writeFileSync(path.join(replacement, 'SKILL.md'), 'ecc');
  fs.renameSync(folder, `${folder}.original`);
  fs.renameSync(replacement, folder);
  assert.match(created.cleanup(), /left in place/);
  assert.equal(fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8'), 'ecc');
}));

test('cleanup leaves the whole folder when a file was added to it', () => sandbox(({ skillsDir }) => {
  const created = check.prepareUserSkill({ skillsDir, content: Buffer.from('ecc') });
  const folder = path.join(skillsDir, 'python-patterns');
  fs.writeFileSync(path.join(folder, 'notes.md'), 'mine');
  assert.match(created.cleanup(), /left in place/);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['SKILL.md', 'notes.md']);
}));

test('a full default run passes and leaves the claude environment alone', () => sandbox(async box => {
  const fake = fakeSpawn(box);
  const report = await execute(box, ['--run'], fake);
  assert.deepEqual(report.failures, []);
  assert.equal(report.status, 'pass');
  assert.equal(report.claudeVersion, '9.9.9 (Claude Code)');
  assert.deepEqual(report.phases.map(phase => phase.phase), ['before', 'applied', 'removed']);
  assert.equal(report.sessionIds.length, 3);

  const sessions = fake.calls.filter(call => call.args.includes('--session-id'));
  for (const call of sessions) {
    assert.deepEqual(call.options.env, {});
    assert.equal(call.args[call.args.indexOf('--setting-sources') + 1], 'project,local');
    assert.equal(call.options.shell, false);
  }
  // spawnSync waits for the child to exit, so a timeout has to be one it cannot ignore.
  for (const call of fake.calls) {
    assert.ok(call.options.timeout > 0);
    assert.equal(call.options.killSignal, 'SIGKILL');
  }
  const listings = fake.calls.filter(call => call.args.includes('listing'));
  assert.equal(listings.length, 2);
  for (const call of listings) assert.ok(call.options.env.CLAUDE_CONFIG_DIR.startsWith(box.tmpDir));
  assert.deepEqual(fs.readdirSync(box.tmpDir), []);
}));

test('claude ignoring the override fails the run', () => sandbox(async box => {
  const report = await execute(box, ['--run'], fakeSpawn({ ...box, listings: [DESCRIBED, DESCRIBED, DESCRIBED] }));
  assert.equal(report.status, 'fail');
  assert.match(report.failures.join('\n'), /applied: python-patterns still has a description/);
}));

test('a name-only skill must still load when it is invoked', () => sandbox(async box => {
  const fake = fakeSpawn(box);
  const report = await execute(box, ['--run'], fake);
  assert.equal(report.status, 'pass', report.failures.join('\n'));
  const sessions = fake.calls.filter(call => call.args.includes('--session-id'));
  assert.deepEqual(sessions.map(call => call.args.includes('--allowedTools')), [false, true, false]);
  assert.match(sessions[1].args[1], /python-patterns/);
  for (const loaded of [null, { success: false, commandName: 'python-patterns' }, { success: true, commandName: 'ecc-guide' }]) {
    const failed = await execute(box, ['--run'], fakeSpawn({ ...box, loaded }));
    assert.equal(failed.status, 'fail');
    assert.match(failed.failures.join('\n'), /applied: python-patterns did not load when invoked/);
  }
}));

test('a failing baseline stops before any more paid sessions', () => sandbox(async box => {
  const report = await execute(box, ['--run'], fakeSpawn({ ...box, listings: [NAMED] }));
  assert.equal(report.status, 'fail');
  assert.equal(report.sessionIds.length, 1);
}));

test('user-skill mode installs into the resolved user folder and cleans it up', () => sandbox(async box => {
  const destination = path.join(box.skillsDir, 'python-patterns', 'SKILL.md');
  let presentDuringSession = false;
  const fake = fakeSpawn({ ...box, onSession: () => { presentDuringSession = fs.existsSync(destination); } });
  const report = await execute(box, ['--run', '--user-skill'], fake);
  assert.equal(report.status, 'pass', report.failures.join('\n'));
  assert.equal(presentDuringSession, true);
  assert.equal(fs.existsSync(path.join(box.homeDir, '.claude', 'skills')), false);
  const session = fake.calls.find(call => call.args.includes('--session-id'));
  assert.equal(session.args[session.args.indexOf('--setting-sources') + 1], 'user,project,local');
}));

test('a relative CLAUDE_CONFIG_DIR is resolved for every child process', () => sandbox(async box => {
  const configDir = path.join(box.homeDir, '.claude');
  const relative = path.relative(process.cwd(), configDir);
  const env = { CLAUDE_CONFIG_DIR: relative };
  const fake = fakeSpawn(box);
  const report = await execute(box, ['--run', '--user-skill'], fake, { env });
  assert.equal(report.status, 'pass', report.failures.join('\n'));
  for (const call of fake.calls) assert.equal(call.options.env.CLAUDE_CONFIG_DIR, configDir);
}));

test('user-skill mode refuses before starting anything', () => sandbox(async box => {
  fs.mkdirSync(path.join(box.skillsDir, 'python-patterns'), { recursive: true });
  const fake = fakeSpawn(box);
  const report = await execute(box, ['--run', '--user-skill'], fake);
  assert.equal(report.status, 'fail');
  assert.match(report.failures.join('\n'), /already exists/);
  assert.equal(fake.calls.length, 0);
  assert.equal(fs.existsSync(path.join(box.skillsDir, 'python-patterns')), true);
}));

test('spawn failures are reported clearly and still clean up', () => sandbox(async box => {
  const cases = [
    [{ error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), status: null }, /timed out/],
    [{ status: 2, stdout: '', stderr: 'not logged in' }, /exited with 2: not logged in/],
    [{ error: Object.assign(new Error('x'), { code: 'ENOENT' }), status: null }, /not found/],
  ];
  for (const [result, pattern] of cases) {
    const report = await execute(box, ['--run', '--user-skill'], fakeSpawn({ ...box, onSession: () => result }));
    assert.equal(report.status, 'fail');
    assert.match(report.failures.join('\n'), pattern);
    assert.equal(fs.existsSync(path.join(box.skillsDir, 'python-patterns')), false);
    assert.deepEqual(fs.readdirSync(box.tmpDir), []);
  }
}));

test('an interrupt stops the run and cleans up', () => sandbox(async box => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const signals = new EventEmitter();
    const fake = fakeSpawn({ ...box, onSession: () => { signals.emit(signal); } });
    const report = await execute(box, ['--run', '--user-skill'], fake, { signals });
    assert.equal(report.status, 'fail');
    assert.match(report.failures.join('\n'), new RegExp(`interrupted by ${signal}`));
    assert.equal(report.sessionIds.length, 1);
    assert.equal(fs.existsSync(path.join(box.skillsDir, 'python-patterns')), false);
    assert.equal(signals.listenerCount(signal), 0);
  }
}));

test('an edited user skill survives the run and its location is reported', () => sandbox(async box => {
  const file = path.join(box.skillsDir, 'python-patterns', 'SKILL.md');
  const fake = fakeSpawn({ ...box, onSession: () => {
    fs.writeFileSync(file, 'edited meanwhile');
    return { status: 1, stdout: '', stderr: 'boom' };
  } });
  const report = await execute(box, ['--run', '--user-skill'], fake);
  assert.equal(report.status, 'fail');
  assert.ok(report.failures.join('\n').includes(path.dirname(file)));
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited meanwhile');
}));
