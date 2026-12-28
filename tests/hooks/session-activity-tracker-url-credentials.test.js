/**
 * Tests for how session-activity-tracker.js treats passwords embedded in URLs.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(
  __dirname,
  '..',
  '..',
  'scripts',
  'hooks',
  'session-activity-tracker.js'
);
const { buildActivityRow, summarizeOutput } = require(script);

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'session-activity-tracker-test-'));
}

function withTempHome(homeDir) {
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
    ECC_AGENT_DATA_HOME: path.join(homeDir, '.claude'),
  };
}

// session-activity-tracker.js appends to ~/.claude/metrics/tool-usage.jsonl, so
// runs get an empty home instead of the developer's real one unless a test
// passes withTempHome().
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-activity-home-'));
const ISOLATED_HOME_ENV = withTempHome(ISOLATED_HOME);
process.on('exit', () => fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }));

function runScript(input, envOverrides = {}, options = {}) {
  const inputStr = typeof input === 'string' ? input : JSON.stringify(input);
  const result = spawnSync('node', [script], {
    encoding: 'utf8',
    input: inputStr,
    timeout: 10000,
    env: {
      ...process.env, ...ISOLATED_HOME_ENV,
      // withTempHome pins ECC_AGENT_DATA_HOME so CURSOR_VERSION,
      // CLAUDE_CONFIG_DIR or project configs cannot redirect metrics writes.
      CLAUDE_CONFIG_DIR: '',
      ECC_SESSION_ID: '', CLAUDE_SESSION_ID: '',
      ...envOverrides,
    },
    cwd: options.cwd,
  });
  // A null status means the child was killed (signal or timeout): not a pass.
  return { code: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function readMetricRows(homeDir) {
  const metricsFile = path.join(homeDir, '.claude', 'metrics', 'tool-usage.jsonl');
  return fs.readFileSync(metricsFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function runTests() {
  console.log('\n=== Testing session-activity-tracker.js URL passwords ===\n');

  let passed = 0;
  let failed = 0;

  (test('redacts the password in a URL and keeps the rest', () => {
    const recorded = command => {
      const row = buildActivityRow({ session_id: 'url-session', tool_name: 'Bash', tool_input: { command } }, {});
      return [row.input_summary, JSON.parse(row.input_params_json).command, summarizeOutput(command)];
    };
    const password = ['not', 'a', 'real', 'value'].join('-');
    for (const [command, value] of [
      ["psql postgres://app:PASS@db.example.com:5432/prod -c 'select 1'", password],
      ['DATABASE_URL=postgres://app:PASS@db.example.com/prod npm run migrate', password],
      ['git clone https://deploy:PASS@git.example.com/org/repo.git', password],
      ['redis-cli -u redis://:PASS@cache.example.com:6379 ping', password],
      ["mongosh 'mongodb+srv://app:PASS@cluster0.example.net/prod'", password],
      ['psql "postgres://app:PASS@db.example.com/prod"', password],
      ['curl "https://user:PASS@db.example.com?email=alice:other@query.example"', password],
      ['curl "https://user:PASS@db.example.com#note:other@fragment.example"', password],
      ['pg_dump POSTGRES://app:PASS@a.example.com/x | psql postgres://app:PASS@b.example.com/x', password],
      ['psql postgres://app:PASS@db.example.com/prod', 'fake%40pass%2Fword'],
      ['psql postgres://app:PASS@db.example.com/prod', 'fake@pass'],
      ['psql postgres://app:PASS@db.example.com/prod', 'foo"bar"'],
      ['psql postgres://app:PASS@db.example.com/prod', "foo'bar'"],
      ['psql postgres://app:PASS@db.example.com/prod', 'password=beta'],
      ['psql postgres://app:PASS@db.example.com/prod', 'alpha;username=beta'],
      ['psql "postgres://app:PASS@db.example.com/prod"', 'fake\\$pass'],
      ['psql postgres://app@srv:PASS@srv.example.com/db', password],
      ['git clone https://john@corp.example:PASS@git.example.com/o/r.git', password],
      // Longer than the summary: the password goes before the text is cut.
      ['psql postgres://app:PASS@db.example.com/prod', 'x'.repeat(2000)],
      ['psql postgres://app:PASS@db.example.com/prod', 'x'.repeat(20000)],
    ]) {
      const expected = command.replaceAll('PASS', '<REDACTED>');
      assert.deepStrictEqual(recorded(command.replaceAll('PASS', () => value)), [expected, expected, expected]);
    }

    for (const command of [
      'curl http://localhost:3000/a@b',
      'curl https://example.com:8443/path?email=a@b.example',
      'git clone git@github.com:org/repo.git',
      'git clone ssh://git@github.com/org/repo.git',
      'git clone ssh://git@git.example.com:2222/org/repo.git',
      'curl https://user@example.com',
      'curl http://localhost:3000 && scp user@host:/path .',
      'curl -d \'{"url":"http://localhost:3000","email":"a@b.example"}\' http://localhost:4000',
      'npm i pkg@1.2.3',
      'docker pull img:tag@sha256:abc',
      'echo file:///tmp/x :// done',
      'curl https://example.com?email=alice:other@query.example',
      'curl https://example.com#note:other@fragment.example',
    ]) {
      assert.deepStrictEqual(recorded(command), [command, command, command]);
    }
  }) ? passed++ : failed++);

  (test('redacts a named credential with an @ after a URL port', () => {
    for (const [command, expected] of [
      ['sqlcmd jdbc:sqlserver://db.example.com:1433;user=sa;password=fake@pass', 'sqlcmd jdbc:sqlserver://db.example.com:1433;user=sa;password=<REDACTED>'],
      ['curl http://localhost:8080?user=a&password=fake@pass', 'curl http://localhost:8080?user=a&password=<REDACTED>'],
      ['curl http://localhost:8080?token=fake@pass', 'curl http://localhost:8080?token=<REDACTED>'],
      ['curl http://localhost:8080?api_key=fake@pass', 'curl http://localhost:8080?api_key=<REDACTED>'],
      ['TOKEN_URL=https://app:fake@pass@example.com/x npm start', 'TOKEN_URL=<REDACTED> npm start'],
    ]) {
      assert.strictEqual(summarizeOutput(command), expected);
    }
    assert.strictEqual(
      summarizeOutput("curl 'http://localhost:3000' --password='canary-head@canary-tail'"),
      "curl 'http://localhost:3000' --password=<REDACTED>"
    );
    const quoteHeavy = "curl 'http://localhost:3000' " + "'a' ".repeat(26);
    const started = Date.now();
    assert.strictEqual(summarizeOutput(quoteHeavy), quoteHeavy.trim());
    assert.ok(Date.now() - started < 2000, 'Quote-heavy URL-like input must stay bounded');
  }) ? passed++ : failed++);

  (test('does not write URL passwords to the metrics file', () => {
    const tmpHome = makeTempDir();
    const password = ['not', 'a', 'real', 'value'].join('-');
    const longPassword = 'p'.repeat(20000);
    try {
      for (const command of [
        `psql postgres://app:${password}@db.example.com/prod`,
        `curl "http://localhost:8080?user=a&password=fake@${password}"`,
        `psql postgres://app:${longPassword}@long.example.com/prod`,
      ]) {
        const result = runScript({ tool_name: 'Bash', tool_input: { command }, tool_output: { output: command } }, {
          ...withTempHome(tmpHome),
          CLAUDE_HOOK_EVENT_NAME: 'PostToolUse',
          ECC_SESSION_ID: 'url-session',
        });
        assert.strictEqual(result.code, 0, result.stderr);
      }

      const saved = fs.readFileSync(path.join(tmpHome, '.claude', 'metrics', 'tool-usage.jsonl'), 'utf8');
      assert.ok(!saved.includes(password), saved);
      assert.ok(!saved.includes(longPassword.slice(0, 32)), saved);
      const rows = readMetricRows(tmpHome);
      assert.strictEqual(rows.length, 3);
      assert.strictEqual(rows[0].input_summary, 'psql postgres://app:<REDACTED>@db.example.com/prod');
      assert.ok(rows[1].input_summary.includes('password=<REDACTED>'), rows[1].input_summary);
      assert.strictEqual(rows[2].input_summary, 'psql postgres://app:<REDACTED>@long.example.com/prod');
      assert.strictEqual(JSON.parse(rows[2].input_params_json).command, 'psql postgres://app:<REDACTED>@long.example.com/prod');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
