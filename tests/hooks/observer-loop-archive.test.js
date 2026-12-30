/**
 * Tests for observer-loop archive-on-failure fixes (#2370, #2673).
 *
 * A batch may be archived only when the Claude process exits successfully and
 * its current stdout contains one exact completion record as the final
 * non-empty line. Process failures, semantic failures, stderr/log markers,
 * duplicate markers, and tampering with the result path must fail closed.
 *
 * Run with: node tests/hooks/observer-loop-archive.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

let passed = 0;
let failed = 0;
let skipped = 0;
const SKIP = Symbol('skip');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    if (err === SKIP) {
      console.log(`  - ${name} (skipped: requires bash fixture)`);
      skipped++;
      return;
    }
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    failed++;
  }
}

function skipOnWindows() {
  if (process.platform === 'win32') {
    throw SKIP;
  }
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-observer-archive-'));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors in an already-isolated test directory.
  }
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const repoRoot = path.resolve(__dirname, '..', '..');
const observerLoopPath = path.join(
  repoRoot, 'skills', 'continuous-learning-v2', 'agents', 'observer-loop.sh'
);
const ANALYSIS_COMPLETE_RECORD = '{"status":"analysis_complete"}';
const ORIGINAL_OBSERVATIONS = '{"a":1}\n{"a":2}\n{"a":3}\n';

function resolveInstinctsDir(instinctsDir, dirs) {
  return instinctsDir ? instinctsDir(dirs) : path.join(dirs.projectDir, 'instincts');
}

function settingSourcesEnv(settingSources) {
  return settingSources === undefined ? {} : { ECC_OBSERVER_SETTING_SOURCES: settingSources };
}

// The stub writes its argv NUL-separated so an empty argument (--setting-sources "") survives.
function readStubArgv(argvFile) {
  return fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').split('\0').slice(0, -1) : null;
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function realpathIfExists(file) {
  return fs.existsSync(file) ? fs.realpathSync(file) : null;
}

/**
 * Source observer-loop.sh in a sandbox and invoke analyze_observations once.
 */
function runAnalyzeOnce(options = {}) {
  const {
    claudeExitCode = 0,
    claudeOutput = '',
    claudeStderr = '',
    claudeDelaySeconds = 0,
    claudeIgnoreTerm = false,
    claudeSpawnChild = false,
    existingLog = '',
    observerTimeoutSeconds = 10,
    probeResultPath = false,
    claudeVersion = '2.1.336 (Claude Code)',
    claudeVersionMode,
    instinctsDir = null,
    settingSources,
  } = options;
  const sandbox = createTempDir();

  try {
    const binDir = path.join(sandbox, 'bin');
    const projectDir = path.join(sandbox, 'project');
    const observerFixtureDir = path.join(sandbox, 'observer');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(observerFixtureDir, { recursive: true });

    const claudeStub = path.join(binDir, 'claude');
    fs.writeFileSync(claudeStub, [
      '#!/usr/bin/env bash',
      'if [ "${1:-}" = "--version" ]; then',
      '  [ -n "${CLAUDE_STUB_VERSION}" ] && printf \'%s\n\' "${CLAUDE_STUB_VERSION}"',
      '  case "${CLAUDE_STUB_VERSION_MODE}" in',
      '    fail) exit 3 ;;',
      '    hang|leave-child|stop-observer)',
      '      [ "${CLAUDE_STUB_IGNORE_TERM:-false}" = "true" ] && trap \'\' TERM',
      "      printf '%s\n' \"$$\" > \"${CLAUDE_STUB_PID_FILE}\"",
      '      sleep 30 &',
      "      printf '%s\n' \"$!\" > \"${CLAUDE_STUB_CHILD_PID_FILE}\"",
      '      if [ "${CLAUDE_STUB_VERSION_MODE}" = "stop-observer" ]; then sleep 0.2; kill -TERM "$PPID"; wait; fi',
      '      [ "${CLAUDE_STUB_VERSION_MODE}" = "hang" ] && wait ;;',
      '  esac',
      '  exit 0',
      'fi',
      "printf '%s\\0' \"$@\" > \"${CLAUDE_STUB_ARGV_FILE}\"",
      "printf '%s' \"${CLAUDE_CODE_DISABLE_AUTO_MEMORY-unset}\" > \"${CLAUDE_STUB_ARGV_FILE}.automem\"",
      "printf '%s\n' \"$$\" > \"${CLAUDE_STUB_PID_FILE}\"",
      "if [ \"${CLAUDE_STUB_IGNORE_TERM:-false}\" = \"true\" ]; then trap '' TERM; fi",
      'if [ "${CLAUDE_STUB_SPAWN_CHILD:-false}" = "true" ]; then',
      '  sleep "${CLAUDE_STUB_DELAY_SECONDS:-10}" &',
      "  printf '%s\n' \"$!\" > \"${CLAUDE_STUB_CHILD_PID_FILE}\"",
      '  wait',
      'fi',
      'if [ "${CLAUDE_STUB_PROBE_RESULT_PATH:-false}" = "true" ]; then',
      '  for candidate in "${PROJECT_DIR}"/.observer-tmp/ecc-observer-result.*; do',
      '    [ -e "$candidate" ] || [ -L "$candidate" ] || continue',
      "    printf 'found\n' > \"${CLAUDE_STUB_ATTACK_FILE}\"",
      '    rm -f "$candidate"',
      `    printf '%s\n' '${ANALYSIS_COMPLETE_RECORD}' > "$candidate"`,
      '  done',
      'fi',
      'if [ "${CLAUDE_STUB_DELAY_SECONDS:-0}" != "0" ]; then',
      '  sleep "${CLAUDE_STUB_DELAY_SECONDS}"',
      'fi',
      "printf '%s' \"${CLAUDE_STUB_OUTPUT:-}\"",
      "printf '%s' \"${CLAUDE_STUB_STDERR:-}\" >&2",
      'exit "${CLAUDE_STUB_EXIT:-0}"',
      '',
    ].join('\n'));
    fs.chmodSync(claudeStub, 0o755);

    // Source a sandbox copy so the sibling guardian is deterministic.
    const observerFixture = path.join(observerFixtureDir, 'observer-loop.sh');
    const guardianStub = path.join(observerFixtureDir, 'session-guardian.sh');
    fs.copyFileSync(observerLoopPath, observerFixture);
    fs.writeFileSync(guardianStub, '#!/usr/bin/env bash\nexit 0\n');
    fs.chmodSync(guardianStub, 0o755);

    const driver = path.join(sandbox, 'driver.sh');
    fs.writeFileSync(
      driver,
      `#!/usr/bin/env bash\nsource ${JSON.stringify(observerFixture)}\nOBSERVER_VERSION_TIMEOUT_SECONDS=1\nanalyze_observations\n`
    );
    fs.chmodSync(driver, 0o755);

    const observationsFile = path.join(projectDir, 'observations.jsonl');
    const logFile = path.join(projectDir, 'observer.log');
    const claudePidFile = path.join(projectDir, 'claude-stub.pid');
    const claudeChildPidFile = path.join(projectDir, 'claude-stub-child.pid');
    const attackFile = path.join(projectDir, 'result-path-attack-found');
    const argvFile = path.join(sandbox, 'claude-argv');
    const instincts = resolveInstinctsDir(instinctsDir, { projectDir, sandbox });
    fs.writeFileSync(observationsFile, ORIGINAL_OBSERVATIONS);
    if (existingLog) fs.writeFileSync(logFile, existingLog);

    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key !== 'CLAUDE_PLUGIN_ROOT' && !key.startsWith('ECC_OBSERVER_')
      )
    );
    const childEnv = {
      ...inheritedEnv,
      PATH: binDir + path.delimiter + process.env.PATH,
      CLAUDE_STUB_EXIT: String(claudeExitCode),
      CLAUDE_STUB_OUTPUT: claudeOutput,
      CLAUDE_STUB_STDERR: claudeStderr,
      CLAUDE_STUB_DELAY_SECONDS: String(claudeDelaySeconds),
      CLAUDE_STUB_IGNORE_TERM: String(claudeIgnoreTerm),
      CLAUDE_STUB_SPAWN_CHILD: String(claudeSpawnChild),
      CLAUDE_STUB_PROBE_RESULT_PATH: String(probeResultPath),
      CLAUDE_STUB_PID_FILE: claudePidFile,
      CLAUDE_STUB_CHILD_PID_FILE: claudeChildPidFile,
      CLAUDE_STUB_ATTACK_FILE: attackFile,
      CLAUDE_STUB_ARGV_FILE: argvFile,
      // An inherited 0 forces auto memory on; the launch must override it.
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
      CLAUDE_STUB_VERSION: claudeVersion,
      CLAUDE_STUB_VERSION_MODE: String(claudeVersionMode),
      OBSERVATIONS_FILE: observationsFile,
      MIN_OBSERVATIONS: '1',
      PROJECT_DIR: projectDir,
      LOG_FILE: logFile,
      PROJECT_NAME: 'test-project',
      PROJECT_ID: 'test-project',
      INSTINCTS_DIR: instincts,
      CONFIG_DIR: projectDir,
      CLV2_IS_WINDOWS: 'false',
      ECC_OBSERVER_TIMEOUT_SECONDS: String(observerTimeoutSeconds),
      ECC_OBSERVER_MAX_ANALYSIS_LINES: '500',
      ECC_OBSERVER_MAX_TURNS: '20',
      ECC_OBSERVER_MODEL: 'haiku',
      ECC_OBSERVER_ALLOW_WINDOWS: 'false',
      ...settingSourcesEnv(settingSources),
    };

    const startedAt = Date.now();
    const result = spawnSync('bash', [driver], {
      encoding: 'utf8',
      timeout: 15000,
      env: childEnv,
    });
    const durationMs = Date.now() - startedAt;

    assert.ifError(result.error);
    assert.strictEqual(
      result.status,
      0,
      `driver should exit 0, got ${result.status}; stderr: ${result.stderr}`
    );

    const archiveDir = path.join(projectDir, 'observations.archive');
    const archivedContents = fs.existsSync(archiveDir)
      ? fs.readdirSync(archiveDir)
        .filter(file => /^processed-.*\.jsonl$/.test(file))
        .sort()
        .map(file => fs.readFileSync(path.join(archiveDir, file), 'utf8'))
      : [];
    const liveContent = fs.existsSync(observationsFile)
      ? fs.readFileSync(observationsFile, 'utf8')
      : null;
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const observerTempDir = path.join(projectDir, '.observer-tmp');
    const tempEntries = fs.existsSync(observerTempDir)
      ? fs.readdirSync(observerTempDir)
      : [];
    const claudePid = fs.existsSync(claudePidFile)
      ? Number(fs.readFileSync(claudePidFile, 'utf8').trim())
      : null;
    const claudeChildPid = fs.existsSync(claudeChildPidFile)
      ? Number(fs.readFileSync(claudeChildPidFile, 'utf8').trim())
      : null;

    return {
      archivedContents,
      argv: readStubArgv(argvFile),
      autoMemoryEnv: readIfExists(`${argvFile}.automem`),
      instincts,
      instinctsExists: fs.existsSync(instincts),
      instinctsParentExists: fs.existsSync(path.dirname(instincts)),
      instinctsPhys: realpathIfExists(instincts),
      projectPhys: fs.realpathSync(projectDir),
      attackFound: fs.existsSync(attackFile),
      claudeStillRunning: processExists(claudePid),
      claudeChildStillRunning: processExists(claudeChildPid),
      durationMs,
      liveContent,
      log,
      tempEntries,
    };
  } finally {
    cleanupDir(sandbox);
  }
}

function assertOriginalBatchIsRetryable(state) {
  assert.strictEqual(
    state.liveContent,
    ORIGINAL_OBSERVATIONS,
    'the live batch must remain byte-for-byte intact for retry'
  );
  assert.deepStrictEqual(state.archivedContents, []);
}

console.log('\n=== Observer-loop Archive-on-Failure Tests (#2370, #2673) ===\n');
console.log('--- behavioral ---');

test('failed analysis retains observations and archives nothing', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeExitCode: 1,
    claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n`,
  });
  assertOriginalBatchIsRetryable(state);
  assert.match(state.log, /retaining observations for retry/);
  assert.deepStrictEqual(state.tempEntries, []);
});

test('zero-exit analysis without a completion record retains observations', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: 'Analysis blocked because the sampled file was not found.\n',
  });
  assertOriginalBatchIsRetryable(state);
  assert.match(state.log, /completion record missing.*retaining observations for retry/i);
  assert.deepStrictEqual(state.tempEntries, []);
});

test('mentioning the completion record in prose does not authorize archival', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: `I would emit ${ANALYSIS_COMPLETE_RECORD} after analysis, but the read failed.\n`,
  });
  assertOriginalBatchIsRetryable(state);
});

test('completion record followed by failure text does not authorize archival', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\nLater failure: instinct write did not complete.\n`,
  });
  assertOriginalBatchIsRetryable(state);
});

test('a completion record from an older log entry cannot authorize this run', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    existingLog: `prior run\n${ANALYSIS_COMPLETE_RECORD}\n`,
    claudeOutput: 'Current run could not read its analysis file.\n',
  });
  assertOriginalBatchIsRetryable(state);
});

test('a completion record written only to stderr does not authorize archival', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: 'Analysis did not complete.\n',
    claudeStderr: `${ANALYSIS_COMPLETE_RECORD}\n`,
  });
  assertOriginalBatchIsRetryable(state);
  assert.ok(state.log.includes(ANALYSIS_COMPLETE_RECORD));
});

test('duplicate exact completion records do not authorize archival', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n${ANALYSIS_COMPLETE_RECORD}\n`,
  });
  assertOriginalBatchIsRetryable(state);
});

test('replacing the result pathname cannot forge completion', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: 'Analysis did not complete.\n',
    probeResultPath: true,
  });
  assertOriginalBatchIsRetryable(state);
  assert.strictEqual(state.attackFound, false, 'the open result inode must not remain path-addressable');
});

test('successful analysis archives the original batch byte-for-byte', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: `Analysis finished.\n\n${ANALYSIS_COMPLETE_RECORD}\n\n`,
  });
  assert.strictEqual(state.liveContent, null);
  assert.deepStrictEqual(state.archivedContents, [ORIGINAL_OBSERVATIONS]);
  assert.deepStrictEqual(state.tempEntries, []);
});

test('completion record accepts a CRLF line ending', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: `Analysis complete.\r\n${ANALYSIS_COMPLETE_RECORD}\r\n\r\n`,
  });
  assert.strictEqual(state.liveContent, null);
  assert.deepStrictEqual(state.archivedContents, [ORIGINAL_OBSERVATIONS]);
});

test('watchdog force-stops a process that ignores TERM and retains observations', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeDelaySeconds: 10,
    claudeIgnoreTerm: true,
    claudeSpawnChild: true,
    observerTimeoutSeconds: 1,
  });
  assertOriginalBatchIsRetryable(state);
  assert.ok(state.durationMs < 8000, `watchdog should return promptly; took ${state.durationMs}ms`);
  assert.strictEqual(state.claudeStillRunning, false, 'timed-out Claude process must be reaped');
  assert.strictEqual(state.claudeChildStillRunning, false, 'timed-out Claude descendants must stop');
  assert.match(state.log, /timed out after 1s/);
  assert.deepStrictEqual(state.tempEntries, []);
});

console.log('--- static guards ---');

test('process and semantic failure guards run before archival', () => {
  const content = fs.readFileSync(observerLoopPath, 'utf8');
  const processGuardIdx = content.search(/exit_code"?\s+-ne\s+0/);
  const semanticGuardIdx = content.indexOf('if [ "$analysis_complete" -ne 1 ]');
  const archiveIdx = content.indexOf('observations.archive');
  assert.ok(processGuardIdx !== -1);
  assert.ok(semanticGuardIdx !== -1);
  assert.ok(archiveIdx !== -1);
  assert.ok(processGuardIdx < archiveIdx);
  assert.ok(semanticGuardIdx < archiveIdx);
});

console.log('--- analysis scope ---');

function scopeFlags(argv) {
  const start = argv.indexOf('--tools');
  return argv.slice(start, argv.indexOf('-p'));
}

function assertNotLaunched(state, logPattern) {
  assert.strictEqual(state.argv, null, 'claude must not be launched');
  assertOriginalBatchIsRetryable(state);
  assert.deepStrictEqual(state.tempEntries, []);
  assert.match(state.log, logPattern);
}

test('analysis child gets only Read and Write, Write limited to INSTINCTS_DIR', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({ claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n` });
  assert.deepStrictEqual(scopeFlags(state.argv), [
    '--tools', 'Read,Write',
    '--allowedTools', `Edit(/${state.instincts}/**)`, `Edit(/${state.instinctsPhys}/**)`,
    '--disallowedTools', 'mcp__*',
    '--strict-mcp-config',
    '--setting-sources', '',
    '--permission-mode', 'dontAsk',
    '--restricted',
  ]);
  assert.strictEqual(state.argv.indexOf('-p'), state.argv.length - 2, 'the prompt must be the last argument');
  assert.ok(state.instinctsExists, 'INSTINCTS_DIR is created before the launch');
  assert.deepStrictEqual(state.archivedContents, [ORIGINAL_OBSERVATIONS]);
});

test('analysis child runs with auto memory disabled, even when the caller forces it on', () => {
  // Restricted mode provides the file-permission boundary. Disabling the
  // memory feature is separate defense in depth and must override a parent
  // that explicitly forces memory on.
  skipOnWindows();
  const state = runAnalyzeOnce({ claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n` });
  assert.strictEqual(state.autoMemoryEnv, '1');
});

test('a symlinked INSTINCTS_DIR is allowed by its logical and physical path', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({
    claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n`,
    instinctsDir: ({ projectDir }) => {
      fs.mkdirSync(path.join(projectDir, 'real-instincts'));
      fs.symlinkSync(path.join(projectDir, 'real-instincts'), path.join(projectDir, 'instincts-link'));
      return path.join(projectDir, 'instincts-link');
    },
  });
  const rules = scopeFlags(state.argv).slice(3, 5);
  assert.deepStrictEqual(rules, [
    `Edit(/${state.instincts}/**)`,
    `Edit(/${path.join(state.projectPhys, 'real-instincts')}/**)`,
  ]);
});

test('inherited settings-source requests cannot widen the restricted child', () => {
  skipOnWindows();
  const valid = runAnalyzeOnce({ claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n`, settingSources: 'user,project' });
  assert.strictEqual(valid.argv[valid.argv.indexOf('--setting-sources') + 1], '');
  assert.ok(valid.argv.includes('--restricted'));
  const invalid = runAnalyzeOnce({ claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n`, settingSources: 'user;rm' });
  assert.strictEqual(invalid.argv[invalid.argv.indexOf('--setting-sources') + 1], '');
  assert.ok(invalid.argv.includes('--restricted'));
});

test('a failed restricted analysis points to environment-based authentication', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({ claudeExitCode: 1 });
  assert.match(state.log, /supported environment variables/);
  const withSettings = runAnalyzeOnce({ claudeExitCode: 1, settingSources: 'user' });
  assert.match(withSettings.log, /supported environment variables/);
  assert.doesNotMatch(withSettings.log, /set ECC_OBSERVER_SETTING_SOURCES=user/);
});

test('a CLI older than 2.1.314 or with an unreadable version is not launched', () => {
  skipOnWindows();
  assertNotLaunched(runAnalyzeOnce({ claudeVersion: '2.1.313 (Claude Code)' }), /older than 2\.1\.314/);
  assertNotLaunched(runAnalyzeOnce({ claudeVersion: 'unknown' }), /Could not read the claude CLI version/);
  for (const version of ['', 'v2.1.336', ' 2.1.336', '2.1', '1.9999999.0', '2.1.99999999999999999999']) {
    assertNotLaunched(runAnalyzeOnce({ claudeVersion: version }), /Could not read the claude CLI version/);
  }
  const minimum = runAnalyzeOnce({ claudeVersion: '2.1.314 (Claude Code)', claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n` });
  assert.ok(minimum.argv, '2.1.314 itself is accepted');
});

test('a version probe that hangs is stopped with its descendants and nothing is launched', () => {
  skipOnWindows();
  for (const probe of [{ claudeVersion: '2.1.336 (Claude Code)' }, { claudeVersion: '' }, { claudeIgnoreTerm: true }]) {
    const state = runAnalyzeOnce({ ...probe, claudeVersionMode: 'hang' });
    assertNotLaunched(state, /claude --version did not finish within 1s/);
    assert.ok(state.durationMs < 8000, `version probe should return promptly; took ${state.durationMs}ms`);
    assert.strictEqual(state.claudeStillRunning, false, 'the hung version probe must be stopped');
    assert.strictEqual(state.claudeChildStillRunning, false, 'version probe descendants must stop');
  }
});

test('observer termination during a version probe stops its descendants and retains the batch', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({ claudeVersionMode: 'stop-observer' });
  assertOriginalBatchIsRetryable(state);
  assert.strictEqual(state.argv, null, 'no analysis is launched');
  assert.strictEqual(state.claudeStillRunning, false, 'the version probe is stopped');
  assert.strictEqual(state.claudeChildStillRunning, false, 'version probe descendants stop');
  assert.deepStrictEqual(state.tempEntries, [], 'the version file is removed');
  assert.ok(state.durationMs < 8000, `observer cleanup took ${state.durationMs}ms`);
});

test('a version probe that exits nonzero is not trusted, even with a valid version', () => {
  skipOnWindows();
  assertNotLaunched(runAnalyzeOnce({ claudeVersionMode: 'fail' }), /claude --version failed \(exit 3\)/);
});

test('descendants left by a successful version probe are stopped before analysis', () => {
  skipOnWindows();
  const state = runAnalyzeOnce({ claudeVersionMode: 'leave-child', claudeOutput: `${ANALYSIS_COMPLETE_RECORD}\n` });
  assert.ok(state.argv, 'a valid version still launches the analysis');
  assert.strictEqual(state.claudeChildStillRunning, false, 'version probe descendants must stop');
  assert.ok(state.durationMs < 8000, `took ${state.durationMs}ms`);
});

test('INSTINCTS_DIR that is relative, protected or outside PROJECT_DIR is refused', () => {
  skipOnWindows();
  assertNotLaunched(runAnalyzeOnce({ instinctsDir: () => 'instincts' }), /must be an absolute path/);
  const underClaude = runAnalyzeOnce({ instinctsDir: ({ projectDir }) => path.join(projectDir, '.claude', 'homunculus') });
  assertNotLaunched(underClaude, /protected \.claude path.*migrate-homunculus/);
  assert.ok(!underClaude.instinctsExists, 'a refused directory is not created');
  assertNotLaunched(
    runAnalyzeOnce({ instinctsDir: ({ sandbox }) => path.join(sandbox, 'elsewhere') }),
    /not a subdirectory of PROJECT_DIR/
  );
  const outside = runAnalyzeOnce({ instinctsDir: ({ sandbox }) => path.join(sandbox, 'elsewhere') });
  assert.ok(!outside.instinctsExists, 'a directory outside PROJECT_DIR is not created');
  const upperCase = runAnalyzeOnce({ instinctsDir: ({ projectDir }) => path.join(projectDir, '.Claude', 'homunculus') });
  assertNotLaunched(upperCase, /protected \.claude path/);
});

test('INSTINCTS_DIR equal to PROJECT_DIR or with . or .. segments is refused', () => {
  skipOnWindows();
  for (const suffix of ['', '/']) {
    assertNotLaunched(
      runAnalyzeOnce({ instinctsDir: ({ projectDir }) => projectDir + suffix }),
      /not a subdirectory of PROJECT_DIR/
    );
  }
  for (const rel of ['a/../b', 'a/./b', 'a//b', 'a/..', 'a/.']) {
    const state = runAnalyzeOnce({ instinctsDir: ({ projectDir }) => `${projectDir}/${rel}` });
    assertNotLaunched(state, /must be a normalized path/);
  }
});

test('refused symlink ancestors cannot create instinct directories before scope validation', () => {
  skipOnWindows();
  for (const protectedPath of [false, true]) {
    const state = runAnalyzeOnce({ instinctsDir: ({ sandbox, projectDir }) => {
      const target = protectedPath
        ? path.join(projectDir, '.claude', 'existing')
        : path.join(sandbox, 'outside-project');
      fs.mkdirSync(target, { recursive: true });
      const link = path.join(projectDir, 'instincts-link');
      fs.symlinkSync(target, link);
      return path.join(link, 'must-not-create', 'nested');
    } });
    assertNotLaunched(state, protectedPath ? /protected \.claude path/ : /not a subdirectory of PROJECT_DIR/);
    assert.strictEqual(state.instinctsExists, false, 'refused ancestors must be checked before mkdir');
    assert.strictEqual(state.instinctsParentExists, false, 'refused ancestors must not create partial paths');
  }
});

test('a symlinked INSTINCTS_DIR whose target is refused is not launched', () => {
  skipOnWindows();
  const linkTo = target => ({ projectDir }) => {
    const real = target(projectDir);
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, path.join(projectDir, 'instincts-link'));
    return path.join(projectDir, 'instincts-link');
  };
  assertNotLaunched(
    runAnalyzeOnce({ instinctsDir: linkTo(projectDir => path.join(path.dirname(projectDir), 'elsewhere')) }),
    /not a subdirectory of PROJECT_DIR/
  );
  assertNotLaunched(
    runAnalyzeOnce({ instinctsDir: linkTo(projectDir => path.join(projectDir, '.claude', 'x')) }),
    /resolves to .*protected \.claude path/
  );
  assertNotLaunched(
    runAnalyzeOnce({ instinctsDir: linkTo(projectDir => path.join(projectDir, 'a,b')) }),
    /character not allowed in a permission rule/
  );
});

test('INSTINCTS_DIR with a character that changes the permission rule is refused', () => {
  skipOnWindows();
  for (const name of ['a,b', 'a(b', 'a)b', 'a*b', 'a?b', 'a[b', 'a]b', 'a\\b', 'a"b', "a'b", 'a\nb', 'a\tb', 'a\rb']) {
    const state = runAnalyzeOnce({ instinctsDir: ({ projectDir }) => path.join(projectDir, name) });
    assertNotLaunched(state, /character not allowed in a permission rule/);
    assert.ok(!state.instinctsExists, `${JSON.stringify(name)} must not be created`);
  }
});

test('observer-loop.sh has a source guard', () => {
  const content = fs.readFileSync(observerLoopPath, 'utf8');
  assert.ok(
    content.includes('BASH_SOURCE[0]') && content.includes('return 0 2>/dev/null')
  );
});

console.log('\n=== Test Results ===');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
console.log(`Skipped: ${skipped}`);
console.log(`Total:  ${passed + failed + skipped}\n`);

process.exit(failed > 0 ? 1 : 0);
