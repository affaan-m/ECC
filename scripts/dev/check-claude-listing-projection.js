#!/usr/bin/env node
'use strict';

// Opt-in live check that real Claude Code obeys the `skillOverrides` written by
// `ecc profile listing`: a routed skill must list as a bare name after apply,
// still load when invoked, and list with its description again after --remove.
//
// The listing is read from the `skill_listing` attachment in the session
// transcript. That is an undocumented Claude Code internal, so anything
// unexpected there fails the check instead of passing it.
//
// Usage:
//   node scripts/dev/check-claude-listing-projection.js --run [--user-skill]
//     [--claude /path/to/claude] [--json]

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const claudeHomeAdapter = require('../lib/install-targets/claude-home');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SELECTED = 'ecc-guide';
const ROUTED = 'python-patterns';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const CLI_TIMEOUT_MS = 60000;
const CLAUDE_TIMEOUT_MS = 180000;
const MAX_BUFFER = 16 * 1024 * 1024;
const LIMITATIONS = Object.freeze(['one run per phase', 'undocumented transcript format']);
const USAGE = `Check that Claude Code obeys the skill listing written by "ecc profile listing".

Usage:
  node scripts/dev/check-claude-listing-projection.js --run [--user-skill] [--claude <path>] [--json]

Without --run nothing happens. With --run it starts three short Haiku sessions
on your Claude login (they cost money) and touches:
  - temporary project and state folders, removed afterwards
  - your Claude user folder, where the three session transcripts are kept
  - with --user-skill: skills/${ROUTED} in your REAL Claude user skills folder.
    It refuses if that path already exists and removes only its own unchanged copy.
`;

function parseArgs(argv) {
  const options = { run: false, userSkill: false, json: false, claude: 'claude', help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--run') options.run = true;
    else if (arg === '--user-skill') options.userSkill = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--claude') {
      const value = argv[index += 1];
      if (!value || value.startsWith('-')) throw new Error('Missing value for --claude');
      // The sessions run in a temporary project, so a relative path must not follow them there.
      // path.resolve() drops `link/..`. Windows does that itself; elsewhere it can name another file.
      // process.cwd() is passed because Node would look up `C:bin` in the `=C:` variable, which can be stale.
      if (path.basename(value) === value) options.claude = value;
      else if (process.platform === 'win32') options.claude = path.resolve(process.cwd(), value);
      else options.claude = path.isAbsolute(value) ? value : `${process.cwd()}/${value}`;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function parseTranscriptLine(line, index) {
  try { return JSON.parse(line); }
  catch { throw new Error(`Transcript line ${index + 1} is not valid JSON`); }
}

// Entries are found by exact known name: descriptions contain colons and
// newlines, and plugin entries are `plugin:skill`, so splitting is unreliable.
function findEntry(blocks, name) {
  const matches = blocks.filter(block => block === `- ${name}` || block.startsWith(`- ${name}\n`)
    || block.startsWith(`- ${name}: `));
  if (matches.length > 1) throw new Error(`${name} is listed more than once`);
  if (!matches.length) return { listed: false, description: null };
  const prefix = `- ${name}: `;
  const description = matches[0].startsWith(prefix) ? matches[0].slice(prefix.length).trim() : '';
  return { listed: true, description: description || null };
}

function parseListing(text, names) {
  const attachment = text.split('\n')
    .map((line, index) => (line.trim() ? parseTranscriptLine(line, index) : null))
    .find(record => record?.type === 'attachment' && record.attachment?.type === 'skill_listing')
    ?.attachment;
  if (!attachment) {
    throw new Error('Transcript has no skill_listing attachment; this Claude Code version may have changed its format');
  }
  if (typeof attachment.content !== 'string' || !Number.isInteger(attachment.skillCount)) {
    throw new Error('Transcript has an unexpected skill_listing shape');
  }
  const blocks = attachment.content.replace(/\r\n/g, '\n').split(/\n(?=- )/);
  return { skillCount: attachment.skillCount,
    entries: Object.fromEntries(names.map(name => [name, findEntry(blocks, name)])) };
}

// The Skill tool's own result, so a skill the model only mentions does not count.
function skillLoaded(text, name) {
  return text.split('\n').some((line, index) => {
    const result = line.trim() ? parseTranscriptLine(line, index)?.toolUseResult : null;
    return result?.success === true && result.commandName === name;
  });
}

// Claude Code truncates descriptions to fit a budget that name-only entries
// free up, so a longer or shorter cut of the same text is not a change.
function sameDescription(left, right) {
  const [a, b] = [left, right].map(value => value.replace(/(\u2026|\.\.\.)$/, ''));
  return a.startsWith(b) || b.startsWith(a);
}

function comparePhase(phase, before, current) {
  const failures = [];
  const fail = message => failures.push(`${phase}: ${message}`);
  for (const name of [SELECTED, ROUTED]) {
    const entry = current.entries[name];
    const wantsDescription = !(phase === 'applied' && name === ROUTED);
    if (!entry.listed) fail(`${name} is not listed`);
    else if (!wantsDescription) {
      if (entry.description !== null) fail(`${name} still has a description`);
    } else if (entry.description === null) fail(`${name} has no description`);
    else if (phase !== 'before' && !sameDescription(before.entries[name].description, entry.description)) {
      fail(`${name} description changed`);
    }
  }
  if (phase !== 'before' && current.skillCount !== before.skillCount) {
    fail(`skill count changed from ${before.skillCount} to ${current.skillCount}`);
  }
  return failures;
}

function lstatIfPresent(target) {
  try { return fs.lstatSync(target); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function removeIfEmpty(directory) {
  try { fs.rmdirSync(directory); return true; }
  catch (error) {
    if (['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) return false;
    throw error;
  }
}

function refuseExisting(destination) {
  if (lstatIfPresent(destination)) {
    throw new Error(`Refusing to run: ${destination} already exists and will not be touched`);
  }
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

// Creates <skillsDir>/python-patterns exclusively. cleanup() returns null, or
// says where something was left because it is no longer what this run wrote.
function prepareUserSkill({ skillsDir, content }) {
  const destination = path.join(skillsDir, ROUTED);
  const file = path.join(destination, 'SKILL.md');
  refuseExisting(destination);
  // Listed before creating them: mkdirSync's return value is a `\\?\` path on
  // Windows, which never compares equal and would let removal climb too far.
  const missing = [];
  for (let current = path.resolve(skillsDir); !lstatIfPresent(current); current = path.dirname(current)) {
    missing.push(current);
  }
  fs.mkdirSync(skillsDir, { recursive: true });
  let directoryIdentity;
  let fileIdentity;

  const removeCreatedParents = () => {
    for (const directory of missing) {
      if (!removeIfEmpty(directory)) return;
    }
  };

  const cleanup = () => {
    const stat = lstatIfPresent(destination);
    if (stat) {
      const left = `${destination} was left in place because it changed during the run`;
      if (!stat.isDirectory() || (directoryIdentity && !sameIdentity(stat, directoryIdentity))) return left;
      const fileStat = lstatIfPresent(file);
      if (fileStat) {
        if (!fileStat.isFile() || (fileIdentity && !sameIdentity(fileStat, fileIdentity))
          || !fs.readFileSync(file).equals(content) || fs.readdirSync(destination).length > 1) return left;
        fs.unlinkSync(file);
      }
      if (!removeIfEmpty(destination)) return left;
    }
    removeCreatedParents();
    return null;
  };

  try {
    fs.mkdirSync(destination);
    directoryIdentity = lstatIfPresent(destination);
  } catch (error) {
    removeCreatedParents();
    throw error;
  }
  try {
    fs.writeFileSync(file, content, { flag: 'wx' });
    fileIdentity = lstatIfPresent(file);
  } catch (error) {
    const left = cleanup();
    if (left) error.message = `${error.message}; ${left}`;
    throw error;
  }
  return { cleanup };
}

function assertSucceeded(label, result) {
  if (result.error?.code === 'ENOENT') {
    throw new Error(`${label}: binary not found (use --claude <path> to point at the executable)`);
  }
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`${label}: timed out`);
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.signal) throw new Error(`${label}: stopped by ${result.signal}`);
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().slice(-600);
    throw new Error(`${label}: exited with ${result.status}: ${detail}`);
  }
}

function createRunner({ spawn, signals }) {
  let interrupted = null;
  const handlers = SIGNALS.map(signal => [signal, () => { interrupted = signal; }]);
  for (const [signal, handler] of handlers) signals.on(signal, handler);
  return {
    async exec(label, command, args, options) {
      const result = spawn(command, args, { encoding: 'utf8', shell: false, windowsHide: true,
        input: '', maxBuffer: MAX_BUFFER, killSignal: 'SIGKILL', ...options });
      // spawnSync blocks the event loop; yield so a signal that arrived
      // meanwhile is delivered before the next paid or mutating step.
      await new Promise(resolve => setTimeout(resolve, 20));
      if (interrupted) throw new Error(`interrupted by ${interrupted}`);
      assertSucceeded(label, result);
      return result.stdout;
    },
    dispose() { for (const [signal, handler] of handlers) signals.removeListener(signal, handler); },
  };
}

function readTranscript(configDir, sessionId) {
  const projects = path.join(configDir, 'projects');
  const found = (lstatIfPresent(projects) ? fs.readdirSync(projects) : [])
    .map(folder => path.join(projects, folder, `${sessionId}.jsonl`))
    .find(candidate => fs.existsSync(candidate));
  if (!found) throw new Error(`No transcript for session ${sessionId} under ${projects}`);
  return fs.readFileSync(found, 'utf8');
}

async function observe(context, phase) {
  const { runner, options, report, project, env, configDir } = context;
  const invoking = phase === 'applied';
  const sessionId = randomUUID();
  report.sessionIds.push(sessionId);
  await runner.exec(`claude (${phase})`, options.claude, [
    '-p', invoking ? `Load the ${ROUTED} skill with the Skill tool, then reply with OK only.` : 'Reply with OK only.',
    '--model', 'haiku', ...(invoking ? ['--allowedTools', 'Skill'] : []),
    '--setting-sources', options.userSkill ? 'user,project,local' : 'project,local',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--output-format', 'stream-json', '--verbose', '--session-id', sessionId,
  ], { cwd: project, env, timeout: CLAUDE_TIMEOUT_MS });
  const text = readTranscript(configDir, sessionId);
  const observation = parseListing(text, [SELECTED, ROUTED]);
  if (invoking) {
    observation.routedLoaded = skillLoaded(text, ROUTED);
    if (!observation.routedLoaded) report.failures.push(`${phase}: ${ROUTED} did not load when invoked`);
  }
  report.phases.push({ phase, sessionId, ...observation });
  return observation;
}

async function ecc(context, args) {
  const { runner, project, cliEnv, repoRoot } = context;
  const label = `ecc profile ${args[0]}`;
  const stdout = await runner.exec(label, process.execPath,
    [path.join(repoRoot, 'scripts', 'ecc.js'), 'profile', ...args, '--json'],
    { cwd: project, env: cliEnv, timeout: CLI_TIMEOUT_MS });
  try { return JSON.parse(stdout); }
  catch { throw new Error(`${label}: output is not JSON`); }
}

async function runListing(context, extra, expectedStatus) {
  const { stateRoot, project, report } = context;
  const { listing } = await ecc(context, ['listing', '--state-root', stateRoot, '--project', project, ...extra]);
  if (listing?.status !== expectedStatus) {
    throw new Error(`ecc profile listing: expected status ${expectedStatus}, got ${listing?.status}`);
  }
  if (expectedStatus === 'applied'
    && (!listing.add?.includes(ROUTED) || listing.add.includes(SELECTED))) {
    report.failures.push(`ecc profile listing: expected ${ROUTED} and not ${SELECTED} in the added names`);
  }
}

async function runPhases(context) {
  const { report } = context;
  await ecc(context, ['set', 'lean', '--state-root', context.stateRoot, '--target', 'claude']);
  const before = await observe(context, 'before');
  const baseline = comparePhase('before', before, before);
  report.failures.push(...baseline);
  // Later phases are meaningless without a baseline and each one costs money.
  if (baseline.length) return;
  await runListing(context, [], 'applied');
  report.failures.push(...comparePhase('applied', before, await observe(context, 'applied')));
  await runListing(context, ['--remove'], 'removed');
  report.failures.push(...comparePhase('removed', before, await observe(context, 'removed')));
}

function copySkill(repoRoot, name, skillsDir) {
  const directory = path.join(skillsDir, name);
  fs.mkdirSync(directory, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'skills', name, 'SKILL.md'), path.join(directory, 'SKILL.md'));
}

async function runCheck(options, dependencies = {}) {
  const { spawn = spawnSync, env = process.env, homeDir = os.homedir(), tmpDir = os.tmpdir(),
    repoRoot = REPO_ROOT, signals = process } = dependencies;
  const report = { status: 'fail', mode: options.userSkill ? 'user-skill' : 'project',
    claudeVersion: null, phases: [], sessionIds: [], failures: [], limitations: [...LIMITATIONS] };
  const runner = createRunner({ spawn, signals });
  let temporary = null;
  let userSkill = null;
  try {
    const configDir = claudeHomeAdapter.resolveRoot({ homeDir, env });
    const childEnv = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
      ? { ...env, CLAUDE_CONFIG_DIR: configDir }
      : env;
    const skillsDir = path.join(configDir, 'skills');
    if (options.userSkill) refuseExisting(path.join(skillsDir, ROUTED));
    report.claudeVersion = (await runner.exec('claude --version', options.claude, ['--version'],
      { env: childEnv, timeout: CLI_TIMEOUT_MS })).trim();

    temporary = fs.mkdtempSync(path.join(fs.realpathSync(tmpDir), 'ecc-listing-check-'));
    const project = path.join(temporary, 'project');
    const emptyConfig = path.join(temporary, 'claude-config');
    fs.mkdirSync(emptyConfig);
    copySkill(repoRoot, SELECTED, path.join(project, '.claude', 'skills'));
    if (options.userSkill) {
      userSkill = prepareUserSkill({ skillsDir,
        content: fs.readFileSync(path.join(repoRoot, 'skills', ROUTED, 'SKILL.md')) });
    } else copySkill(repoRoot, ROUTED, path.join(project, '.claude', 'skills'));

    await runPhases({ runner, options, report, project, env: childEnv, configDir, repoRoot,
      stateRoot: path.join(temporary, 'state'),
      cliEnv: options.userSkill ? childEnv : { ...env, CLAUDE_CONFIG_DIR: emptyConfig } });
  } catch (error) {
    report.failures.push(error.message);
  } finally {
    // Each cleanup runs even if the other fails, and neither hides the failure above.
    for (const clean of [
      () => userSkill?.cleanup(),
      () => temporary && fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 }),
    ]) {
      try {
        const left = clean();
        if (left) report.failures.push(left);
      } catch (error) {
        report.failures.push(`cleanup failed: ${error.message}`);
      }
    }
    runner.dispose();
  }
  report.status = report.failures.length ? 'fail' : 'pass';
  return report;
}

function formatReport(report) {
  const describe = entry => {
    if (!entry.listed) return 'not listed';
    return entry.description === null ? 'name only' : 'described';
  };
  return [
    `Status: ${report.status} (${report.mode} mode)`,
    `Claude: ${report.claudeVersion || 'unknown'}`,
    ...report.phases.map(({ phase, skillCount, entries, routedLoaded }) => `${phase}: ${skillCount} skills; `
      + [SELECTED, ROUTED].map(name => `${name} ${describe(entries[name])}`).join('; ')
      + (routedLoaded === undefined ? '' : `; ${ROUTED} ${routedLoaded ? 'loaded' : 'did not load'} when invoked`)),
    `Session ids (transcripts kept): ${report.sessionIds.join(', ') || 'none'}`,
    ...report.failures.map(failure => `FAIL: ${failure}`),
    `Limitations: ${report.limitations.join('; ')}`,
  ].join('\n');
}

async function main(argv) {
  const options = parseArgs(argv);
  if (!options.run || options.help) {
    process.stdout.write(USAGE);
    return;
  }
  const report = await runCheck(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
  if (report.status !== 'pass') process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, parseListing, comparePhase, prepareUserSkill, runCheck, formatReport };
