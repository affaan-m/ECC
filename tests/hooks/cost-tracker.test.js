/**
 * Tests for cost-tracker.js hook
 *
 * Run with: node tests/hooks/cost-tracker.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { getCostSnapshotPath } = require('../../scripts/lib/session-cost-snapshot');

const script = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'cost-tracker.js');

// Harness caches belong to a real private root shared by parent and hook child.
const cacheRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cost-cache-')));
// cost-tracker.js appends to ~/.claude/metrics/costs.jsonl and writes cost
// snapshots there, so runs get an empty home instead of the developer's real
// one unless a test passes withTempHome().
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cost-home-'));
const ISOLATED_HOME_ENV = { HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME };
process.on('exit', () => fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }));
const savedTempEnvironment = Object.fromEntries(['TMPDIR', 'TMP', 'TEMP']
  .map(name => [name, process.env[name]]));
for (const name of Object.keys(savedTempEnvironment)) process.env[name] = cacheRoot;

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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cost-tracker-test-'));
}

function withTempHome(homeDir) {
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
  };
}

function writeTranscript(filePath, entries) {
  fs.writeFileSync(
    filePath,
    entries.map(entry => JSON.stringify(entry)).join('\n') + '\n',
    'utf8'
  );
}

function runScript(input, envOverrides = {}) {
  const inputStr = typeof input === 'string' ? input : JSON.stringify(input);
  const result = spawnSync('node', [script], {
    encoding: 'utf8',
    input: inputStr,
    timeout: 10000,
    env: { ...process.env, ...ISOLATED_HOME_ENV, ...envOverrides, TMPDIR: cacheRoot, TMP: cacheRoot, TEMP: cacheRoot },
  });
  return { code: result.status || 0, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function removeHarnessCostCache(sessionId) {
  const cachePath = path.join(cacheRoot, `harness-cost-${sessionId}.json`);
  try {
    fs.unlinkSync(cachePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function assertSonnet5CacheCost(cacheUsage, expectedCost, description) {
  const tmpHome = makeTempDir();
  const sessionId = `sonnet5-${description}-${process.pid}-${Date.now()}`;
  const transcriptPath = path.join(tmpHome, 'session.jsonl');
  writeTranscript(transcriptPath, [{
    type: 'assistant',
    message: {
      id: `msg_sonnet5_${description}`,
      model: 'claude-sonnet-5',
      usage: {
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        ...cacheUsage,
      },
    },
  }]);

  try {
    removeHarnessCostCache(sessionId);
    const result = runScript(
      { session_id: sessionId, transcript_path: transcriptPath },
      withTempHome(tmpHome)
    );
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
    assert.strictEqual(row.estimated_cost_usd, expectedCost, description);
  } finally {
    removeHarnessCostCache(sessionId);
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function runTests() {
  console.log('\n=== Testing cost-tracker.js ===\n');

  let passed = 0;
  let failed = 0;

  // 1. Passes through input on stdout
  (test('passes through input on stdout', () => {
    const input = {
      model: 'claude-sonnet-4-20250514',
      usage: { input_tokens: 100, output_tokens: 50 },
    };
    const inputStr = JSON.stringify(input);
    const result = runScript(input);
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);
    assert.strictEqual(result.stdout, inputStr, 'Expected stdout to match original input');
  }) ? passed++ : failed++);

  (test('keeps JSONL authoritative when the snapshot path cannot be published', () => {
    const tmpHome = makeTempDir();
    const metricsDir = path.join(tmpHome, '.claude', 'metrics');
    const blockedSnapshotPath = getCostSnapshotPath(
      metricsDir,
      'snapshot-failure'
    );
    fs.mkdirSync(blockedSnapshotPath, { recursive: true });

    try {
      const result = runScript(
        { session_id: 'snapshot-failure' },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, result.stderr);
      const rows = fs.readFileSync(path.join(metricsDir, 'costs.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      assert.strictEqual(rows.at(-1).session_id, 'snapshot-failure');
      assert.match(result.stderr, /cost-snapshot.*publication failed/);

      const second = runScript(
        { session_id: 'snapshot-failure' },
        withTempHome(tmpHome)
      );
      assert.strictEqual(second.code, 0, second.stderr);
      assert.strictEqual(second.stderr, '', 'identical persistent failure should warn only once');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 2. Creates metrics file when given transcript usage data
  (test('creates metrics file when given transcript usage data', () => {
    const tmpHome = makeTempDir();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'user', message: { content: 'ignored' } },
      {
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-20250514',
          usage: {
            input_tokens: 1000,
            output_tokens: 500,
            cache_creation_input_tokens: 200,
            cache_read_input_tokens: 300,
          },
        },
      },
      { notJsonShape: true },
      {
        type: 'assistant',
        message: {
          model: 'claude-opus-4-20250514',
          usage: {
            input_tokens: 25,
            output_tokens: 5,
          },
        },
      },
    ]);

    const input = {
      session_id: 'session-from-hook',
      transcript_path: transcriptPath,
    };
    const result = runScript(input, withTempHome(tmpHome));
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    const metricsDir = path.dirname(metricsFile);
    assert.ok(fs.existsSync(metricsFile), `Expected metrics file to exist at ${metricsFile}`);

    const content = fs.readFileSync(metricsFile, 'utf8').trim();
    const row = JSON.parse(content);
    assert.strictEqual(row.session_id, 'session-from-hook', 'Expected input session ID to be recorded');
    assert.strictEqual(row.transcript_path, transcriptPath, 'Expected transcript_path to be recorded');
    assert.strictEqual(row.model, 'claude-opus-4-20250514', 'Expected last assistant model to be recorded');
    assert.strictEqual(row.input_tokens, 1025, 'Expected input_tokens to be summed from transcript');
    assert.strictEqual(row.output_tokens, 505, 'Expected output_tokens to be summed from transcript');
    assert.strictEqual(row.cache_write_tokens, 200, 'Expected cache write tokens to be summed from transcript');
    assert.strictEqual(row.cache_read_tokens, 300, 'Expected cache read tokens to be summed from transcript');
    assert.ok(row.timestamp, 'Expected timestamp to be present');
    assert.ok(typeof row.estimated_cost_usd === 'number', 'Expected estimated_cost_usd to be a number');
    assert.ok(row.estimated_cost_usd > 0, 'Expected estimated_cost_usd to be positive');

    const snapshotFile = getCostSnapshotPath(metricsDir, 'session-from-hook');
    assert.ok(fs.existsSync(snapshotFile), 'Expected an O(1) per-session cost snapshot');
    const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    assert.strictEqual(snapshot.schema_version, 'ecc.cost-snapshot.v1');
    assert.deepStrictEqual(snapshot.row, row, 'Snapshot must mirror the appended cumulative row');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 2b. Dedupes usage by message.id (one API response = many JSONL lines)
  (test('counts usage once per message.id across multi-line responses', () => {
    const tmpHome = makeTempDir();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    const sharedUsage = {
      input_tokens: 1000,
      output_tokens: 500,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: 300,
    };
    writeTranscript(transcriptPath, [
      // One API response split into 3 content-block lines, all carrying the
      // same message.id and the same usage — must be counted exactly once.
      { type: 'assistant', message: { id: 'msg_01AAA', model: 'claude-sonnet-4-20250514', usage: sharedUsage } },
      { type: 'assistant', message: { id: 'msg_01AAA', model: 'claude-sonnet-4-20250514', usage: sharedUsage } },
      { type: 'assistant', message: { id: 'msg_01AAA', model: 'claude-sonnet-4-20250514', usage: sharedUsage } },
      // A second, distinct response.
      { type: 'assistant', message: { id: 'msg_01BBB', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 25, output_tokens: 5 } } },
    ]);

    const result = runScript(
      { session_id: 'dedupe-session', transcript_path: transcriptPath },
      withTempHome(tmpHome)
    );
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
    assert.strictEqual(row.input_tokens, 1025, 'Expected msg_01AAA usage counted once, not 3x');
    assert.strictEqual(row.output_tokens, 505, 'Expected msg_01AAA usage counted once, not 3x');
    assert.strictEqual(row.cache_write_tokens, 200, 'Expected cache write counted once per message.id');
    assert.strictEqual(row.cache_read_tokens, 300, 'Expected cache read counted once per message.id');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  (test('normalizes malformed negative and non-finite transcript usage', () => {
    const tmpHome = makeTempDir();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [{
      type: 'assistant',
      message: {
        id: 'msg_invalid_usage',
        model: 'claude-sonnet-4-20250514',
        usage: {
          input_tokens: -100,
          output_tokens: 'Infinity',
          cache_creation_input_tokens: -20,
          cache_read_input_tokens: 'not-a-number',
        },
      },
    }, {
      type: 'assistant',
      message: {
        id: 'msg_overflow_1',
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 1e308, output_tokens: 0 },
      },
    }, {
      type: 'assistant',
      message: {
        id: 'msg_overflow_2',
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 1e308, output_tokens: 0 },
      },
    }]);

    const result = runScript(
      { session_id: 'invalid-usage', transcript_path: transcriptPath },
      withTempHome(tmpHome)
    );
    assert.strictEqual(result.code, 0, result.stderr);
    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    const recorded = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
    assert.deepStrictEqual(
      {
        input: recorded.input_tokens,
        output: recorded.output_tokens,
        cacheWrite: recorded.cache_write_tokens,
        cacheRead: recorded.cache_read_tokens,
        cost: recorded.estimated_cost_usd,
      },
      { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 }
    );
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 3. Handles empty input gracefully
  (test('handles empty input gracefully', () => {
    const tmpHome = makeTempDir();
    const result = runScript('', withTempHome(tmpHome));
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);
    // stdout should be empty since input was empty
    assert.strictEqual(result.stdout, '', 'Expected empty stdout for empty input');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 4. Handles invalid JSON gracefully
  (test('handles invalid JSON gracefully', () => {
    const tmpHome = makeTempDir();
    const invalidInput = 'not valid json {{{';
    const result = runScript(invalidInput, withTempHome(tmpHome));
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);
    // Should still pass through the raw input on stdout
    assert.strictEqual(result.stdout, invalidInput, 'Expected stdout to contain original invalid input');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 5. Handles missing usage fields gracefully
  (test('handles missing usage fields gracefully', () => {
    const tmpHome = makeTempDir();
    const input = { model: 'claude-sonnet-4-20250514' };
    const inputStr = JSON.stringify(input);
    const result = runScript(input, withTempHome(tmpHome));
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);
    assert.strictEqual(result.stdout, inputStr, 'Expected stdout to match original input');

    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    assert.ok(fs.existsSync(metricsFile), 'Expected metrics file to exist even with missing usage');

    const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
    assert.strictEqual(row.input_tokens, 0, 'Expected input_tokens to be 0 when missing');
    assert.strictEqual(row.output_tokens, 0, 'Expected output_tokens to be 0 when missing');
    assert.strictEqual(row.estimated_cost_usd, 0, 'Expected estimated_cost_usd to be 0 when no tokens');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 6. Prefers ECC_SESSION_ID for ECC2 session correlation
  (test('prefers ECC_SESSION_ID over CLAUDE_SESSION_ID when both are present', () => {
    const tmpHome = makeTempDir();
    const input = {
      model: 'claude-sonnet-4-20250514',
      usage: { input_tokens: 120, output_tokens: 30 },
    };
    const result = runScript(input, {
      ...withTempHome(tmpHome),
      ECC_SESSION_ID: 'ecc-session-1234',
      CLAUDE_SESSION_ID: 'claude-session-9999',
    });
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
    assert.strictEqual(row.session_id, 'ecc-session-1234', 'Expected ECC_SESSION_ID to win');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 7. Uses sanitized hook input session_id when environment session IDs are absent
  (test('uses input session_id for session correlation when env vars are absent', () => {
    const tmpHome = makeTempDir();
    const input = {
      session_id: 'hook-session-abc',
      model: 'claude-sonnet-4-20250514',
      usage: { input_tokens: 120, output_tokens: 30 },
    };
    const result = runScript(input, {
      ...withTempHome(tmpHome),
      ECC_SESSION_ID: '',
      CLAUDE_SESSION_ID: '',
    });
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
    assert.strictEqual(row.session_id, 'hook-session-abc', 'Expected input session_id to be recorded');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 8. Prefers harness-cost cache value over transcript-sum when fresh
  (test('prefers fresh harness-cost cache over transcript estimate', () => {
    const tmpHome = makeTempDir();
    const sessionId = 'harness-fresh-' + Date.now();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'assistant',
        message: {
          model: 'claude-opus-4-20250514',
          usage: {
            input_tokens: 10000,
            output_tokens: 5000,
            cache_creation_input_tokens: 200000,
            cache_read_input_tokens: 1000000,
          },
        },
      },
    ]);
    const harnessCachePath = path.join(cacheRoot, `harness-cost-${sessionId}.json`);
    const nowEpoch = Math.floor(Date.now() / 1000);
    fs.writeFileSync(
      harnessCachePath,
      JSON.stringify({ ts: nowEpoch, cost_usd: 1.23 }),
      'utf8'
    );

    try {
      const result = runScript(
        { session_id: sessionId, transcript_path: transcriptPath },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

      const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
      const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
      assert.strictEqual(row.estimated_cost_usd, 1.23, 'Expected harness cost to win');
      // Token totals still reflect the transcript scan
      assert.strictEqual(row.input_tokens, 10000, 'Token totals should still come from transcript');
      assert.strictEqual(row.output_tokens, 5000, 'Token totals should still come from transcript');
    } finally {
      try { fs.unlinkSync(harnessCachePath); } catch { /* best-effort */ }
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 1,000 Sonnet 4 input tokens cost $0.003 when the cache has no usable cost.
  const fresh = Math.floor(Date.now() / 1000);
  const estimate = 0.003;
  for (const [entry, expected] of [
    [{ ts: fresh, cost_usd: null }, estimate],
    [{ ts: fresh, cost_usd: false }, estimate],
    [{ ts: fresh, cost_usd: '' }, estimate],
    [{ ts: fresh, cost_usd: '  ' }, estimate],
    [{ ts: fresh, cost_usd: [] }, estimate],
    [{ ts: fresh, cost_usd: [1] }, estimate],
    [{ ts: [fresh], cost_usd: 2 }, estimate],
    [{ ts: fresh, cost_usd: 0 }, 0],
    [{ ts: String(fresh), cost_usd: '1.25' }, 1.25],
  ]) {
    (test(`uses the correct cost for harness cache ${JSON.stringify(entry)}`, () => {
      const home = makeTempDir();
      const sessionId = path.basename(home);
      const transcriptPath = path.join(home, 'session.jsonl');
      const cache = path.join(cacheRoot, `harness-cost-${sessionId}.json`);
      try {
        writeTranscript(transcriptPath, [{
          type: 'assistant',
          message: { model: 'claude-sonnet-4-20250514', usage: { input_tokens: 1000 } },
        }]);
        fs.writeFileSync(cache, JSON.stringify(entry));
        const result = runScript({ session_id: sessionId, transcript_path: transcriptPath }, withTempHome(home));
        assert.strictEqual(result.code, 0, result.stderr);
        const metrics = path.join(home, '.claude', 'metrics', 'costs.jsonl');
        assert.strictEqual(JSON.parse(fs.readFileSync(metrics, 'utf8')).estimated_cost_usd, expected);
      } finally {
        removeHarnessCostCache(sessionId);
        fs.rmSync(home, { recursive: true, force: true });
      }
    }) ? passed++ : failed++);
  }

  // 9. Prices Sonnet 5 at the documented $2/$10 rate.
  (test('prices Sonnet 5 at $12 per 1M input + 1M output tokens', () => {
    const tmpHome = makeTempDir();
    const sessionId = `sonnet5-${process.pid}-${Date.now()}`;
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'assistant',
        message: {
          id: 'msg_sonnet5',
          model: 'claude-sonnet-5',
          usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
        },
      },
    ]);

    fs.writeFileSync(
      path.join(cacheRoot, `harness-cost-${sessionId}.json`),
      JSON.stringify({ ts: Math.floor(Date.now() / 1000), cost_usd: 999 }),
      'utf8'
    );

    try {
      removeHarnessCostCache(sessionId);
      const result = runScript(
        { session_id: sessionId, transcript_path: transcriptPath },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

      const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
      const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
      assert.strictEqual(row.estimated_cost_usd, 12, 'Expected Sonnet 5 1M/1M to cost $12.00');
    } finally {
      removeHarnessCostCache(sessionId);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 9b. Sonnet 5 cache write/read tokens use the correct rates.
  (test('prices Sonnet 5 cache tokens at the documented rates', () => {
    const tmpHome = makeTempDir();
    const sessionId = `sonnet5-cache-${process.pid}-${Date.now()}`;
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'assistant',
        message: {
          id: 'msg_sonnet5_cache',
          model: 'claude-sonnet-5',
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 1_000_000,
            cache_creation_input_tokens: 1_000_000,
            cache_read_input_tokens: 1_000_000,
          },
        },
      },
    ]);

    try {
      removeHarnessCostCache(sessionId);
      const result = runScript(
        { session_id: sessionId, transcript_path: transcriptPath },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

      const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
      const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
      assert.strictEqual(row.estimated_cost_usd, 14.7, 'Expected Sonnet 5 1M input + 1M output + 1M cache write + 1M cache read to cost $14.70');
    } finally {
      removeHarnessCostCache(sessionId);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 9c. Cache write/read rates are independently covered.
  (test('prices Sonnet 5 cache writes at $2.50 per 1M tokens', () => {
    assertSonnet5CacheCost(
      { cache_creation_input_tokens: 1_000_000 },
      14.5,
      'cache-write'
    );
  }) ? passed++ : failed++);

  (test('prices Sonnet 5 cache reads at $0.20 per 1M tokens', () => {
    assertSonnet5CacheCost(
      { cache_read_input_tokens: 1_000_000 },
      12.2,
      'cache-read'
    );
  }) ? passed++ : failed++);

  // 10. Sonnet 4.6 keeps the existing $3/$15 rate and is not mistaken for Sonnet 5.
  (test('prices Sonnet 4.6 at $18 per 1M input + 1M output tokens', () => {
    const tmpHome = makeTempDir();
    const sessionId = `sonnet46-${process.pid}-${Date.now()}`;
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'assistant',
        message: {
          id: 'msg_sonnet46',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
        },
      },
    ]);

    try {
      removeHarnessCostCache(sessionId);
      const result = runScript(
        { session_id: sessionId, transcript_path: transcriptPath },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

      const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
      const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
      assert.strictEqual(row.estimated_cost_usd, 18, 'Expected Sonnet 4.6 1M/1M to remain $18.00');
    } finally {
      removeHarnessCostCache(sessionId);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 10b. Dated Sonnet 5 IDs are matched correctly.
  (test('prices dated Sonnet 5 IDs at $12', () => {
    const tmpHome = makeTempDir();
    const sessionId = `sonnet5-dated-${process.pid}-${Date.now()}`;
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'assistant',
        message: {
          id: 'msg_sonnet5_dated',
          model: 'claude-sonnet-5-20261001',
          usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
        },
      },
    ]);

    try {
      removeHarnessCostCache(sessionId);
      const result = runScript(
        { session_id: sessionId, transcript_path: transcriptPath },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

      const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
      const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
      assert.strictEqual(row.estimated_cost_usd, 12, 'Expected dated Sonnet 5 1M/1M to cost $12.00');
    } finally {
      removeHarnessCostCache(sessionId);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 10c. Near-miss Sonnet 5 IDs fall back to standard Sonnet rates.
  (test('rejects claude-sonnet-50 as a Sonnet 5 near-miss', () => {
    const tmpHome = makeTempDir();
    const sessionId = `sonnet50-near-miss-${process.pid}-${Date.now()}`;
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'assistant',
        message: {
          id: 'msg_sonnet50',
          model: 'claude-sonnet-50',
          usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
        },
      },
    ]);

    try {
      removeHarnessCostCache(sessionId);
      const result = runScript(
        { session_id: sessionId, transcript_path: transcriptPath },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

      const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
      const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
      assert.strictEqual(row.estimated_cost_usd, 18, 'Expected claude-sonnet-50 near-miss to fall back to $18.00 Sonnet rate');
    } finally {
      removeHarnessCostCache(sessionId);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 10d. Opus 4.0's dated ID has no explicit minor segment. It must retain
  // the legacy $15/$75 rate while Opus 4.5 uses the current $5/$25 rate.
  (test('distinguishes the dated Opus 4.0 snapshot from current Opus 4.x', () => {
    const priceModel = model => {
      const tmpHome = makeTempDir();
      const sessionId = `opus-rate-${process.pid}-${Date.now()}-${model}`;
      const transcriptPath = path.join(tmpHome, 'session.jsonl');
      writeTranscript(transcriptPath, [
        {
          type: 'assistant',
          message: {
            id: `msg_${model}`,
            model,
            usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
          },
        },
      ]);

      try {
        removeHarnessCostCache(sessionId);
        const result = runScript(
          { session_id: sessionId, transcript_path: transcriptPath },
          withTempHome(tmpHome)
        );
        assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);
        const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
        return JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim()).estimated_cost_usd;
      } finally {
        removeHarnessCostCache(sessionId);
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    };

    assert.strictEqual(
      priceModel('claude-opus-4-20250514'),
      90,
      'Expected dated Opus 4.0 to retain the legacy $15/$75 rate'
    );
    assert.strictEqual(
      priceModel('claude-opus-4-5-20251101'),
      30,
      'Expected Opus 4.5 to use the current $5/$25 rate'
    );
  }) ? passed++ : failed++);

  (test('prices Claude 5.5 and 5.6 generations, Fable 5.1/5.2 and Haiku long prompts per request', () => {
    const priceMessages = messages => {
      const tmpHome = makeTempDir();
      const sessionId = `generation-rate-${process.pid}-${Date.now()}`;
      const transcriptPath = path.join(tmpHome, 'session.jsonl');
      writeTranscript(transcriptPath, messages.map(message => ({ type: 'assistant', message })));
      try {
        removeHarnessCostCache(sessionId);
        const result = runScript(
          { session_id: sessionId, transcript_path: transcriptPath }, withTempHome(tmpHome)
        );
        assert.strictEqual(result.code, 0, result.stderr);
        return JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl'), 'utf8').trim());
      } finally {
        removeHarnessCostCache(sessionId);
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    };
    const message = (model, input, output, id) => ({
      model, id, usage: { input_tokens: input, output_tokens: output }
    });
    assert.strictEqual(priceMessages([message('claude-opus-5-5', 1000, 1000)]).estimated_cost_usd, 0.024);
    assert.strictEqual(priceMessages([message('claude-haiku-5-5', 1000, 1000)]).estimated_cost_usd, 0.0006);
    assert.strictEqual(priceMessages([message('claude-haiku-5-5', 100000, 1000)]).estimated_cost_usd, 0.0105);
    assert.strictEqual(priceMessages([message('claude-haiku-5-5', 100001, 1000)]).estimated_cost_usd, 0.052501);
    assert.strictEqual(priceMessages([message('claude-opus-5-50', 1000, 1000)]).estimated_cost_usd, 0.03);
    assert.strictEqual(priceMessages([message('claude-haiku-5-50', 1000, 1000)]).estimated_cost_usd, 0.006);
    assert.strictEqual(priceMessages([{
      model: 'claude-opus-5-5',
      usage: { cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000 }
    }]).estimated_cost_usd, 0.0052);
    assert.strictEqual(priceMessages([{
      model: 'claude-sonnet-5-5', usage: { cache_read_input_tokens: 1000 }
    }]).estimated_cost_usd, 0.0001);
    // Opus 5.6 and Sonnet 5.6 keep the 5.5 prices; Fable/Mythos 5.1 and 5.2 have their own.
    const cached = model => ({ model, usage: { cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000 } });
    assert.strictEqual(priceMessages([message('claude-opus-5-6', 1000, 1000)]).estimated_cost_usd, 0.024);
    assert.strictEqual(priceMessages([cached('claude-opus-5-6')]).estimated_cost_usd, 0.0052);
    assert.strictEqual(priceMessages([message('claude-sonnet-5-6', 1000, 1000)]).estimated_cost_usd, 0.012);
    assert.strictEqual(priceMessages([cached('claude-sonnet-5-6')]).estimated_cost_usd, 0.0026);
    assert.strictEqual(priceMessages([message('claude-fable-5-2', 1000, 1000)]).estimated_cost_usd, 0.048);
    assert.strictEqual(priceMessages([cached('claude-fable-5-2')]).estimated_cost_usd, 0.0102);
    assert.strictEqual(priceMessages([cached('claude-mythos-5-2')]).estimated_cost_usd, 0.0102);
    assert.strictEqual(priceMessages([message('claude-fable-5-1', 1000, 1000)]).estimated_cost_usd, 0.06);
    assert.strictEqual(priceMessages([cached('claude-fable-5-1')]).estimated_cost_usd, 0.01275);
    assert.strictEqual(priceMessages([cached('claude-fable-5')]).estimated_cost_usd, 0.0135);
    assert.strictEqual(priceMessages([cached('global.anthropic.claude-fable-5-2')]).estimated_cost_usd, 0.0102);
    assert.strictEqual(priceMessages([message('claude-opus-5-60', 1000, 1000)]).estimated_cost_usd, 0.03);
    assert.strictEqual(priceMessages([cached('claude-fable-5-20')]).estimated_cost_usd, 0.0135);
    // One-hour cache writes bill at 2x input; the rest stay at the 1.25x table rate.
    const split = (hour, fiveMinutes) => ({
      model: 'claude-opus-5-5',
      usage: {
        cache_creation_input_tokens: hour + fiveMinutes,
        cache_creation: { ephemeral_1h_input_tokens: hour, ephemeral_5m_input_tokens: fiveMinutes }
      }
    });
    assert.strictEqual(priceMessages([split(1000, 0)]).estimated_cost_usd, 0.008);
    assert.strictEqual(priceMessages([split(600, 400)]).estimated_cost_usd, 0.0068);
    assert.strictEqual(priceMessages([split(0, 1000)]).estimated_cost_usd, 0.005);
    assert.strictEqual(priceMessages([{
      model: 'claude-opus-5-5',
      usage: { cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 5000 } }
    }]).estimated_cost_usd, 0.008);
    assert.strictEqual(priceMessages([{
      model: 'claude-haiku-5-5',
      usage: { cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000 }
    }]).estimated_cost_usd, 0.000135);
    assert.strictEqual(priceMessages([{
      model: 'claude-haiku-5-5',
      usage: { input_tokens: 50000, output_tokens: 1000, cache_read_input_tokens: 50001 }
    }]).estimated_cost_usd, 0.03, 'cached prompt tokens count toward the long-prompt threshold');
    assert.strictEqual(priceMessages([{
      model: 'claude-haiku-5-5',
      usage: { input_tokens: 50000, cache_creation_input_tokens: 50001 }
    }]).estimated_cost_usd, 0.056251, 'cache writes count toward and use the long-prompt tier');
    for (const laterModel of [undefined, 'unknown']) {
      const original = message('claude-haiku-5-5', 500, 500, 'duplicate');
      const later = message(laterModel, 1000, 1000, 'duplicate');
      const mixed = priceMessages([
        original, later, message('claude-opus-5-5', 1000, 1000, 'other')
      ]);
      assert.strictEqual(mixed.input_tokens, 2000, 'the latest duplicate usage replaces earlier usage');
      assert.strictEqual(mixed.estimated_cost_usd, 0.0246,
        'a duplicate without a known model retains its earlier request model');
    }
    const first = message('claude-haiku-5-5', 60000, 1000, 'first');
    const second = message('claude-haiku-5-5', 60000, 1000, 'second');
    const row = priceMessages([first, first, second]);
    assert.strictEqual(row.input_tokens, 120000, 'deduplicate usage before selecting each request tier');
    assert.strictEqual(row.estimated_cost_usd, 0.013, 'session totals must not select the long-prompt tier');
    assert.strictEqual(priceMessages([
      message('claude-haiku-5-5', 1000, 1000), message('claude-opus-5-5', 1000, 1000)
    ]).estimated_cost_usd, 0.0246, 'each request retains its own model rates');
  }) ? passed++ : failed++);

  // 11. Ignores stale harness-cost cache and falls back to transcript estimate
  (test('ignores stale harness-cost cache (>300s) and uses transcript estimate', () => {
    const tmpHome = makeTempDir();
    const sessionId = 'harness-stale-' + Date.now();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: 1000, output_tokens: 500 },
        },
      },
    ]);
    const harnessCachePath = path.join(cacheRoot, `harness-cost-${sessionId}.json`);
    const staleEpoch = Math.floor(Date.now() / 1000) - 3600;
    fs.writeFileSync(
      harnessCachePath,
      JSON.stringify({ ts: staleEpoch, cost_usd: 999.99 }),
      'utf8'
    );

    try {
      const result = runScript(
        { session_id: sessionId, transcript_path: transcriptPath },
        withTempHome(tmpHome)
      );
      assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

      const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
      const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
      assert.notStrictEqual(row.estimated_cost_usd, 999.99, 'Stale cache must not win');
      assert.ok(row.estimated_cost_usd > 0, 'Expected fallback transcript estimate to be positive');
      // Sonnet rates: 1000/1e6*3 + 500/1e6*15 ≈ $0.011 — well below the 999.99 stale value
      assert.ok(row.estimated_cost_usd < 1, 'Expected small transcript estimate, not the stale 999.99');
    } finally {
      try { fs.unlinkSync(harnessCachePath); } catch { /* best-effort */ }
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // 12. Folds subagent transcripts into the session total (#4499)
  (test('folds direct and workflow subagent transcripts, deduped across files', () => {
    const tmpHome = makeTempDir();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    const mainUsage = { input_tokens: 1000, output_tokens: 500 };
    writeTranscript(transcriptPath, [
      { type: 'assistant', message: { id: 'msg_main', model: 'claude-sonnet-4-20250514', usage: mainUsage } },
    ]);
    const subagentsDir = path.join(tmpHome, 'session', 'subagents');
    fs.mkdirSync(path.join(subagentsDir, 'workflows', 'run-1'), { recursive: true });
    writeTranscript(path.join(subagentsDir, 'agent-child.jsonl'), [
      // Same message.id as the main transcript: dedupe spans files, counted once.
      { type: 'assistant', message: { id: 'msg_main', model: 'claude-sonnet-4-20250514', usage: mainUsage } },
      { type: 'assistant', message: { id: 'msg_child', model: 'claude-opus-4-20250514', usage: { input_tokens: 2000, output_tokens: 1000 } } },
    ]);
    writeTranscript(path.join(subagentsDir, 'workflows', 'run-1', 'agent-wf.jsonl'), [
      { type: 'assistant', message: { id: 'msg_wf', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 100, output_tokens: 50 } } },
    ]);

    const result = runScript(
      { session_id: 'subagent-fold-session', transcript_path: transcriptPath },
      withTempHome(tmpHome)
    );
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}`);

    const metricsFile = path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl');
    const row = JSON.parse(fs.readFileSync(metricsFile, 'utf8').trim());
    assert.strictEqual(row.input_tokens, 3100, 'Expected main + direct subagent + workflow subagent inputs, deduped');
    assert.strictEqual(row.output_tokens, 1550, 'Expected main + direct subagent + workflow subagent outputs, deduped');
    // Sonnet legacy main+wf: (1000*3 + 500*15 + 100*3 + 50*15)/1e6 = 0.01155
    // Opus legacy child on its own model: (2000*15 + 1000*75)/1e6 = 0.105
    assert.strictEqual(row.estimated_cost_usd, 0.11655, 'Expected each transcript priced at its own model rates');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 13. Skips null/non-object transcript lines instead of losing the row
  (test('skips null and non-object lines in main and subagent transcripts', () => {
    const tmpHome = makeTempDir();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      null,
      'just a string',
      42,
      { type: 'assistant', message: { id: 'msg_main', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 1000, output_tokens: 500 } } },
    ]);
    const subagentsDir = path.join(tmpHome, 'session', 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });
    writeTranscript(path.join(subagentsDir, 'agent-child.jsonl'), [
      null,
      { type: 'assistant', message: { id: 'msg_child', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 2000, output_tokens: 1000 } } },
    ]);

    const result = runScript(
      { session_id: 'null-line-session', transcript_path: transcriptPath },
      withTempHome(tmpHome)
    );
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}: ${result.stderr}`);

    const row = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl'), 'utf8').trim()
    );
    assert.strictEqual(row.input_tokens, 3000, 'Expected valid main + child usage retained');
    assert.strictEqual(row.output_tokens, 1500, 'Expected valid main + child usage retained');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  // 14. Warns when subagent transcripts cannot be listed; main total kept
  (test('warns on unreadable subagents directory and still counts the main transcript', () => {
    const tmpHome = makeTempDir();
    const transcriptPath = path.join(tmpHome, 'session.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'assistant', message: { id: 'msg_main', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 1000, output_tokens: 500 } } },
    ]);
    const sessionDir = path.join(tmpHome, 'session');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'subagents'), 'not a directory');

    const result = runScript(
      { session_id: 'bad-subagents-session', transcript_path: transcriptPath },
      withTempHome(tmpHome)
    );
    assert.strictEqual(result.code, 0, `Expected exit code 0, got ${result.code}: ${result.stderr}`);
    assert.match(result.stderr, /cannot list subagent transcripts/, 'Expected a stderr warning');

    const row = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.claude', 'metrics', 'costs.jsonl'), 'utf8').trim()
    );
    assert.strictEqual(row.input_tokens, 1000, 'Expected main-transcript usage retained');
    assert.strictEqual(row.output_tokens, 500, 'Expected main-transcript usage retained');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  }) ? passed++ : failed++);

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exitCode = failed > 0 ? 1 : 0;
}

try {
  runTests();
} finally {
  for (const [name, value] of Object.entries(savedTempEnvironment)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fs.rmSync(cacheRoot, { recursive: true, force: true });
}
