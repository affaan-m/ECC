/**
 * Tests for scripts/hooks/suggest-compact.js
 *
 * Tests the tool-call counter, threshold logic, interval suggestions,
 * and environment variable handling.
 *
 * Run with: node tests/hooks/suggest-compact.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const compactScript = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'suggest-compact.js');

// Cleanup sweeps every stale counter in its temp root. Keep aged fixtures
// private so a concurrent hook suite cannot prune them before our own hook runs.
const suiteTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-suggest-compact-'));
process.once('exit', () => fs.rmSync(suiteTempDir, { recursive: true, force: true }));

// Test helpers
function test(name, fn) {
  try {
    fn();
    console.log(` \u2713 ${name}`);
    return true;
  } catch (_err) {
    console.log(` \u2717 ${name}`);
    console.log(` Error: ${_err.message}`);
    return false;
  }
}

/**
 * Run suggest-compact.js with optional env overrides.
 * Returns { code, stdout, stderr }.
 */
function runCompact(envOverrides = {}) {
  return runCompactWithInput('{}', envOverrides);
}

/**
 * Run suggest-compact.js with a custom stdin payload (hook input JSON).
 * Returns { code, stdout, stderr }.
 */
function runCompactWithInput(input, envOverrides = {}) {
  const env = {
    ...process.env,
    TMPDIR: suiteTempDir,
    TMP: suiteTempDir,
    TEMP: suiteTempDir,
    ECC_CONTEXT_WINDOW_TOKENS: '',
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '',
    ...envOverrides,
  };
  const result = spawnSync('node', [compactScript], {
    encoding: 'utf8',
    input: typeof input === 'string' ? input : JSON.stringify(input),
    timeout: 10000,
    env,
  });
  return {
    code: result.status || 0,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

/**
 * Get the counter file path for a given session ID.
 */
function getCounterFilePath(sessionId) {
  return path.join(suiteTempDir, `claude-tool-count-${sessionId}`);
}

let counterContextSeq = 0;

function createCounterContext(prefix = 'test-compact') {
  counterContextSeq += 1;
  const sessionId = `${prefix}-${Date.now()}-${counterContextSeq}`;
  const counterFile = getCounterFilePath(sessionId);

  return {
    sessionId,
    counterFile,
    cleanup() {
      try {
        fs.unlinkSync(counterFile);
      } catch (_err) {
        // Ignore missing temp files between runs
      }
    }
  };
}

function runTests() {
  console.log('\n=== Testing suggest-compact.js ===\n');

  let passed = 0;
  let failed = 0;

  // Basic functionality
  console.log('Basic counter functionality:');

  if (test('creates counter file on first run', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    assert.strictEqual(result.code, 0, 'Should exit 0');
    assert.ok(fs.existsSync(counterFile), 'Counter file should be created');
    const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
    assert.strictEqual(count, 1, 'Counter should be 1 after first run');
    cleanup();
  })) passed++;
  else failed++;

  if (test('increments counter on subsequent runs', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    runCompact({ CLAUDE_SESSION_ID: sessionId });
    runCompact({ CLAUDE_SESSION_ID: sessionId });
    runCompact({ CLAUDE_SESSION_ID: sessionId });
    const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
    assert.strictEqual(count, 3, 'Counter should be 3 after three runs');
    cleanup();
  })) passed++;
  else failed++;

  // Threshold suggestion
  console.log('\nThreshold suggestion:');

  if (test('suggests compact at threshold (COMPACT_THRESHOLD=3)', () => {
    const { sessionId, cleanup } = createCounterContext();
    cleanup();
    // Run 3 times with threshold=3
    runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '3' });
    runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '3' });
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '3' });
    assert.ok(
      result.stderr.includes('3 tool calls reached') || result.stderr.includes('consider /compact'),
      `Should suggest compact at threshold. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  if (test('does NOT suggest compact before threshold', () => {
    const { sessionId, cleanup } = createCounterContext();
    cleanup();
    runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '5' });
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '5' });
    assert.ok(
      !result.stderr.includes('StrategicCompact'),
      'Should NOT suggest compact before threshold'
    );
    cleanup();
  })) passed++;
  else failed++;

  // Interval suggestion (every 25 calls after threshold)
  console.log('\nInterval suggestion:');

  if (test('suggests at threshold + 25 interval', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    // Set counter to threshold+24 (so next run = threshold+25)
    // threshold=3, so we need count=28 → 25 calls past threshold
    // Write 27 to the counter file, next run will be 28 = 3 + 25
    fs.writeFileSync(counterFile, '27');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '3' });
    // count=28, threshold=3, 28-3=25, 25 % 25 === 0 → should suggest
    assert.ok(
      result.stderr.includes('28 tool calls') || result.stderr.includes('checkpoint'),
      `Should suggest at threshold+25 interval. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  // Environment variable handling
  console.log('\nEnvironment variable handling:');

  if (test('uses default threshold (50) when COMPACT_THRESHOLD is not set', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    // Write counter to 49, next run will be 50 = default threshold
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    // Remove COMPACT_THRESHOLD from env
    assert.ok(
      result.stderr.includes('50 tool calls reached'),
      `Should use default threshold of 50. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  if (test('ignores invalid COMPACT_THRESHOLD (negative)', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '-5' });
    // Invalid threshold falls back to 50
    assert.ok(
      result.stderr.includes('50 tool calls reached'),
      `Should fallback to 50 for negative threshold. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  if (test('ignores non-numeric COMPACT_THRESHOLD', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: 'abc' });
    // NaN falls back to 50
    assert.ok(
      result.stderr.includes('50 tool calls reached'),
      `Should fallback to 50 for non-numeric threshold. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  // Corrupted counter file
  console.log('\nCorrupted counter file:');

  if (test('resets counter on corrupted file content', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, 'not-a-number');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    assert.strictEqual(result.code, 0);
    // Corrupted file → parsed is NaN → falls back to count=1
    const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
    assert.strictEqual(count, 1, 'Should reset to 1 on corrupted file');
    cleanup();
  })) passed++;
  else failed++;

  if (test('resets counter on extremely large value', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    // Value > 1000000 should be clamped
    fs.writeFileSync(counterFile, '9999999');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    assert.strictEqual(result.code, 0);
    const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
    assert.strictEqual(count, 1, 'Should reset to 1 for value > 1000000');
    cleanup();
  })) passed++;
  else failed++;

  if (test('handles empty counter file', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    assert.strictEqual(result.code, 0);
    // Empty file → bytesRead=0 → count starts at 1
    const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
    assert.strictEqual(count, 1, 'Should start at 1 for empty file');
    cleanup();
  })) passed++;
  else failed++;

  // Session isolation
  console.log('\nSession isolation:');

  if (test('uses separate counter files per session ID', () => {
    const sessionA = `compact-a-${Date.now()}`;
    const sessionB = `compact-b-${Date.now()}`;
    const fileA = getCounterFilePath(sessionA);
    const fileB = getCounterFilePath(sessionB);
    try {
      runCompact({ CLAUDE_SESSION_ID: sessionA });
      runCompact({ CLAUDE_SESSION_ID: sessionA });
      runCompact({ CLAUDE_SESSION_ID: sessionB });
      const countA = parseInt(fs.readFileSync(fileA, 'utf8').trim(), 10);
      const countB = parseInt(fs.readFileSync(fileB, 'utf8').trim(), 10);
      assert.strictEqual(countA, 2, 'Session A should have count 2');
      assert.strictEqual(countB, 1, 'Session B should have count 1');
    } finally {
      try { fs.unlinkSync(fileA); } catch (_err) { /* ignore */ }
      try { fs.unlinkSync(fileB); } catch (_err) { /* ignore */ }
    }
  })) passed++;
  else failed++;

  // Always exits 0
  console.log('\nExit code:');

  if (test('always exits 0 (never blocks Claude)', () => {
    const { sessionId, cleanup } = createCounterContext();
    cleanup();
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    assert.strictEqual(result.code, 0, 'Should always exit 0');
    cleanup();
  })) passed++;
  else failed++;

  // ── Round 29: threshold boundary values ──
  console.log('\nThreshold boundary values:');

  if (test('rejects COMPACT_THRESHOLD=0 (falls back to 50)', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '0' });
    // 0 is invalid (must be > 0), falls back to 50, count becomes 50 → should suggest
    assert.ok(
      result.stderr.includes('50 tool calls reached'),
      `Should fallback to 50 for threshold=0. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  if (test('accepts COMPACT_THRESHOLD=10000 (boundary max)', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '9999');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '10000' });
    // count becomes 10000, threshold=10000 → should suggest
    assert.ok(
      result.stderr.includes('10000 tool calls reached'),
      `Should accept threshold=10000. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  if (test('rejects COMPACT_THRESHOLD=10001 (falls back to 50)', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '10001' });
    // 10001 > 10000, invalid, falls back to 50, count becomes 50 → should suggest
    assert.ok(
      result.stderr.includes('50 tool calls reached'),
      `Should fallback to 50 for threshold=10001. Got stderr: ${result.stderr}`
    );
    cleanup();
  })) passed++;
  else failed++;

  if (test('rejects float COMPACT_THRESHOLD (e.g. 3.5)', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '3.5' });
    // parseInt('3.5') = 3, which is valid (> 0 && <= 10000)
    // count becomes 50, threshold=3, 50-3=47, 47%25≠0 and 50≠3 → no suggestion
    assert.strictEqual(result.code, 0);
    // No suggestion expected (50 !== 3, and (50-3) % 25 !== 0)
    assert.ok(
      !result.stderr.includes('StrategicCompact'),
      'Float threshold should be parseInt-ed to 3, no suggestion at count=50'
    );
    cleanup();
  })) passed++;
  else failed++;

  if (test('counter value at exact boundary 1000000 is valid', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '999999');
    runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '3' });
    // 999999 is valid (> 0, <= 1000000), count becomes 1000000
    const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
    assert.strictEqual(count, 1000000, 'Counter at 1000000 boundary should be valid');
    cleanup();
  })) passed++;
  else failed++;

  if (test('counter value at 1000001 is clamped (reset to 1)', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '1000001');
    runCompact({ CLAUDE_SESSION_ID: sessionId });
    const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
    assert.strictEqual(count, 1, 'Counter > 1000000 should be reset to 1');
    cleanup();
  })) passed++;
  else failed++;

  // ── hookSpecificOutput JSON on stdout ──
  // Claude Code 2.1+ drops non-blocking PreToolUse stderr; the suggestion has
  // to ride on stdout as { hookSpecificOutput: { additionalContext } } to reach
  // the model. These tests pin that contract.
  console.log('\nhookSpecificOutput stdout JSON:');

  if (test('emits hookSpecificOutput.additionalContext on stdout at threshold', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    assert.strictEqual(result.code, 0, 'Should exit 0');
    assert.ok(result.stdout.trim().length > 0, `Expected stdout payload at threshold. Got: "${result.stdout}"`);
    const parsed = JSON.parse(result.stdout);
    assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PreToolUse',
      `hookEventName should be PreToolUse. Got: ${JSON.stringify(parsed)}`);
    assert.ok(parsed.hookSpecificOutput.additionalContext.includes('50 tool calls reached'),
      `additionalContext should include threshold text. Got: ${parsed.hookSpecificOutput.additionalContext}`);
    cleanup();
  })) passed++;
  else failed++;

  if (test('emits hookSpecificOutput.additionalContext on stdout at +25 interval', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    // threshold=3, set counter to 27 → next run = 28 → 28-3=25 → interval hit
    fs.writeFileSync(counterFile, '27');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '3' });
    assert.strictEqual(result.code, 0, 'Should exit 0');
    assert.ok(result.stdout.trim().length > 0, `Expected stdout payload at interval. Got: "${result.stdout}"`);
    const parsed = JSON.parse(result.stdout);
    assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.ok(parsed.hookSpecificOutput.additionalContext.includes('28 tool calls'),
      `additionalContext should include count. Got: ${parsed.hookSpecificOutput.additionalContext}`);
    cleanup();
  })) passed++;
  else failed++;

  if (test('emits no stdout below threshold (silent)', () => {
    const { sessionId, cleanup } = createCounterContext();
    cleanup();
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId, COMPACT_THRESHOLD: '5' });
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.stdout.trim(), '',
      `Expected empty stdout below threshold. Got: "${result.stdout}"`);
    cleanup();
  })) passed++;
  else failed++;

  if (test('still writes [StrategicCompact] to stderr (debug log retained)', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '49');
    const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
    assert.ok(result.stderr.includes('[StrategicCompact]'),
      `stderr should retain [StrategicCompact] for debug log capture. Got: "${result.stderr}"`);
    cleanup();
  })) passed++;
  else failed++;

  // ── Round 64: default session ID fallback ──
  console.log('\nDefault session ID fallback (Round 64):');

  if (test('uses "default" session ID when CLAUDE_SESSION_ID is empty', () => {
    const defaultCounterFile = getCounterFilePath('default');
    try { fs.unlinkSync(defaultCounterFile); } catch (_err) { /* ignore */ }
    try {
      // Pass empty CLAUDE_SESSION_ID — falsy, so script uses 'default'
      const env = { ...process.env, TMPDIR: suiteTempDir, TMP: suiteTempDir,
        TEMP: suiteTempDir, CLAUDE_SESSION_ID: '' };
      const result = spawnSync('node', [compactScript], {
        encoding: 'utf8',
        input: '{}',
        timeout: 10000,
        env,
      });
      assert.strictEqual(result.status || 0, 0, 'Should exit 0');
      assert.ok(fs.existsSync(defaultCounterFile), 'Counter file should use "default" session ID');
      const count = parseInt(fs.readFileSync(defaultCounterFile, 'utf8').trim(), 10);
      assert.strictEqual(count, 1, 'Counter should be 1 for first run with default session');
    } finally {
      try { fs.unlinkSync(defaultCounterFile); } catch (_err) { /* ignore */ }
    }
  })) passed++;
  else failed++;

  // ── Counter file cleanup (#2156) ──
  // claude-tool-count-<sessionId> files were never removed. The hook now
  // sweeps stale counters older than COMPACT_STATE_TTL_DAYS (default 14)
  // before opening the active counter. These tests pin the contract.
  console.log('\nCounter file cleanup (#2156):');

  /**
   * Set a file's mtime/atime to N days ago.
   */
  function setMtimeDaysAgo(filePath, daysAgo) {
    const seconds = Math.floor(Date.now() / 1000) - daysAgo * 24 * 60 * 60;
    fs.utimesSync(filePath, seconds, seconds);
  }

  if (test('removes counter files older than retention window', () => {
    const { sessionId, cleanup } = createCounterContext();
    const stale = getCounterFilePath(`stale-${Date.now()}`);
    fs.writeFileSync(stale, '1');
    setMtimeDaysAgo(stale, 30);
    try {
      const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
      assert.strictEqual(result.code, 0, 'Should exit 0');
      assert.ok(!fs.existsSync(stale),
        `Stale counter file should have been swept. Path: ${stale}`);
    } finally {
      try { fs.unlinkSync(stale); } catch (_err) { /* ignore */ }
      cleanup();
    }
  })) passed++;
  else failed++;

  if (test('preserves counter files within retention window', () => {
    const { sessionId, cleanup } = createCounterContext();
    const fresh = getCounterFilePath(`fresh-${Date.now()}`);
    fs.writeFileSync(fresh, '1');
    setMtimeDaysAgo(fresh, 5);
    try {
      runCompact({ CLAUDE_SESSION_ID: sessionId });
      assert.ok(fs.existsSync(fresh),
        `Fresh counter file should be preserved. Path: ${fresh}`);
    } finally {
      try { fs.unlinkSync(fresh); } catch (_err) { /* ignore */ }
      cleanup();
    }
  })) passed++;
  else failed++;

  if (test('preserves the active session\'s counter file even if old', () => {
    const { sessionId, counterFile, cleanup } = createCounterContext();
    cleanup();
    fs.writeFileSync(counterFile, '7');
    setMtimeDaysAgo(counterFile, 30);
    try {
      const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
      assert.strictEqual(result.code, 0, 'Should exit 0');
      // Active counter survives the sweep AND is incremented by the hook (7 -> 8).
      assert.ok(fs.existsSync(counterFile),
        'Active session counter must survive the sweep');
      const count = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10);
      assert.strictEqual(count, 8,
        `Active counter should be incremented by the hook. Got ${count}`);
    } finally {
      cleanup();
    }
  })) passed++;
  else failed++;

  if (test('honours COMPACT_STATE_TTL_DAYS env var', () => {
    const { sessionId, cleanup } = createCounterContext();
    const target = getCounterFilePath(`ttl-${Date.now()}`);
    fs.writeFileSync(target, '1');
    setMtimeDaysAgo(target, 5); // Within default 14d window, but outside TTL=3
    try {
      const result = runCompact({
        CLAUDE_SESSION_ID: sessionId,
        COMPACT_STATE_TTL_DAYS: '3'
      });
      assert.strictEqual(result.code, 0);
      assert.ok(!fs.existsSync(target),
        `TTL=3 should sweep a 5-day-old file. Path: ${target}`);
    } finally {
      try { fs.unlinkSync(target); } catch (_err) { /* ignore */ }
      cleanup();
    }
  })) passed++;
  else failed++;

  if (test('falls back to default for invalid COMPACT_STATE_TTL_DAYS', () => {
    const { sessionId, cleanup } = createCounterContext();
    const target = getCounterFilePath(`fallback-${Date.now()}`);
    fs.writeFileSync(target, '1');
    setMtimeDaysAgo(target, 5); // Within default 14d window, would survive a fallback
    try {
      // Each invalid form: zero, negative, non-numeric — should fall back to 14d default.
      for (const bad of ['0', '-5', 'abc']) {
        // Reset mtime each iteration so the file remains 5 days old.
        setMtimeDaysAgo(target, 5);
        const result = runCompact({
          CLAUDE_SESSION_ID: sessionId,
          COMPACT_STATE_TTL_DAYS: bad
        });
        assert.strictEqual(result.code, 0);
        assert.ok(fs.existsSync(target),
          `Invalid TTL '${bad}' should fall back to default (14d) and preserve a 5-day-old file`);
      }
    } finally {
      try { fs.unlinkSync(target); } catch (_err) { /* ignore */ }
      cleanup();
    }
  })) passed++;
  else failed++;

  if (test('does not touch unrelated temp files', () => {
    const { sessionId, cleanup } = createCounterContext();
    const unrelated = path.join(suiteTempDir, `unrelated-${Date.now()}.tmp`);
    fs.writeFileSync(unrelated, 'do not touch');
    setMtimeDaysAgo(unrelated, 60);
    try {
      runCompact({ CLAUDE_SESSION_ID: sessionId });
      assert.ok(fs.existsSync(unrelated),
        `Unrelated temp file should not be swept. Path: ${unrelated}`);
    } finally {
      try { fs.unlinkSync(unrelated); } catch (_err) { /* ignore */ }
      cleanup();
    }
  })) passed++;
  else failed++;

  if (test('preserves files whose mtime sits at or after the TTL cutoff', () => {
    // Contract: docstring says files "older than" retentionDays are removed.
    // A file at the exact boundary (age == retentionDays) is NOT older than
    // retentionDays, so it must survive the sweep. Pins the >= comparison
    // in cleanupOldCounters: anything with mtimeMs >= cutoffMs is skipped.
    //
    // We can't pin the boundary by clock — the sweep computes its own
    // Date.now() after this test runs, so `setMtimeDaysAgo(file, 14)` is
    // effectively "14d + handful of ms", placing the file just past the
    // cutoff. To exercise the boundary deterministically, set the file's
    // mtime two seconds *newer* than the projected cutoff: with `>` the
    // file would be deleted (mtimeMs > cutoffMs is false at the cutoff
    // edge); with `>=` it survives.
    const { sessionId, cleanup } = createCounterContext();
    const boundary = getCounterFilePath(`boundary-${Date.now()}`);
    fs.writeFileSync(boundary, '1');
    const retentionDays = 14;
    const boundaryMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000 + 2000;
    const sec = Math.floor(boundaryMs / 1000);
    fs.utimesSync(boundary, sec, sec);
    try {
      const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
      assert.strictEqual(result.code, 0);
      assert.ok(fs.existsSync(boundary),
        `Boundary-aged counter file should be preserved. Path: ${boundary}`);
    } finally {
      try { fs.unlinkSync(boundary); } catch (_err) { /* ignore */ }
      cleanup();
    }
  })) passed++;
  else failed++;

  if (test('exit 0 holds when sweep encounters a populated temp dir', () => {
    // Functional smoke: with a mix of stale, fresh, and unrelated files
    // present, the hook must still exit 0 — the always-exit-0 contract
    // takes precedence over sweep failures.
    const { sessionId, cleanup } = createCounterContext();
    const stale = getCounterFilePath(`mix-stale-${Date.now()}`);
    const fresh = getCounterFilePath(`mix-fresh-${Date.now()}`);
    const unrelated = path.join(suiteTempDir, `mix-unrelated-${Date.now()}.tmp`);
    fs.writeFileSync(stale, '1');
    fs.writeFileSync(fresh, '1');
    fs.writeFileSync(unrelated, '1');
    setMtimeDaysAgo(stale, 30);
    setMtimeDaysAgo(fresh, 1);
    setMtimeDaysAgo(unrelated, 30);
    try {
      const result = runCompact({ CLAUDE_SESSION_ID: sessionId });
      assert.strictEqual(result.code, 0, 'Hook must exit 0 even with files in temp dir');
    } finally {
      for (const p of [stale, fresh, unrelated]) {
        try { fs.unlinkSync(p); } catch (_err) { /* ignore */ }
      }
      cleanup();
    }
  })) passed++;
  else failed++;

  // ── Context-size trigger (#2155) ──
  // Tool count is a weak proxy for window pressure. The hook now also reads
  // the latest `usage` record from the session transcript (transcript_path in
  // the hook stdin payload) and suggests /compact at a window-scaled token
  // threshold, re-firing only after another interval of context growth.
  console.log('\nContext-size trigger (#2155):');

  function getBucketFilePath(sessionId) {
    return path.join(suiteTempDir, `claude-context-bucket-${sessionId}`);
  }

  const transcriptDir = fs.realpathSync(fs.mkdtempSync(path.join(suiteTempDir, 'ecc-compact-transcripts-')));
  process.once('exit', () => fs.rmSync(transcriptDir, { recursive: true, force: true }));
  let transcriptSeq = 0;

  function writeTranscriptFixture(tokens, model = 'claude-sonnet-4-6') {
    transcriptSeq += 1;
    const filePath = path.join(transcriptDir, `transcript-${transcriptSeq}.jsonl`);
    writeTranscriptTokens(filePath, tokens, model);
    return filePath;
  }

  function writeTranscriptTokens(filePath, tokens, model = 'claude-sonnet-4-6') {
    const record = JSON.stringify({
      type: 'assistant',
      message: {
        model,
        usage: {
          input_tokens: tokens,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 50
        }
      }
    });
    fs.writeFileSync(filePath, record + '\n');
  }

  if (test('transcript fixtures preserve an already occupied shared-temp path', () => {
    const occupied = path.join(suiteTempDir, `compact-transcript-${process.pid}-${transcriptSeq + 1}.jsonl`);
    let owned = false;
    let transcript;
    try {
      fs.writeFileSync(occupied, 'UNRELATED FIXTURE SENTINEL\n', { flag: 'wx', mode: 0o600 });
      owned = true;
      transcript = writeTranscriptFixture(170000);
      assert.strictEqual(fs.readFileSync(occupied, 'utf8'), 'UNRELATED FIXTURE SENTINEL\n');
      assert.notStrictEqual(transcript, occupied, 'fixtures need an exclusive private namespace');
    } finally {
      if (owned) fs.unlinkSync(occupied);
      if (transcript && transcript !== occupied) fs.unlinkSync(transcript);
    }
  })) passed++;
  else failed++;

  function createContextContext() {
    const base = createCounterContext('test-context');
    const bucketFile = getBucketFilePath(base.sessionId);
    return {
      ...base,
      bucketFile,
      cleanup() {
        base.cleanup();
        try { fs.unlinkSync(bucketFile); } catch (_err) { /* ignore */ }
      }
    };
  }

  if (test('omits the percentage when the context window is assumed', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' },
      );
      assert.strictEqual(result.code, 0, 'Should exit 0');
      assert.ok(result.stdout.trim().length > 0, `Expected stdout payload. Got: "${result.stdout}"`);
      const parsed = JSON.parse(result.stdout);
      const context = parsed.hookSpecificOutput.additionalContext;
      assert.ok(context.includes('Context ~170k tokens'), `Expected token estimate. Got: ${context}`);
      assert.ok(!context.includes('% of'), `Expected no percentage for an assumed window. Got: ${context}`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('emits a context reminder for usage aligned with the default tail boundary', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      const usageLine = fs.readFileSync(transcript, 'utf8');
      const toolResult = JSON.stringify({ type: 'user', message: { content: '' } });
      const tailBytes = require('../../scripts/lib/transcript-context').DEFAULT_TRANSCRIPT_TAIL_BYTES;
      const padding = tailBytes - Buffer.byteLength(usageLine + toolResult + '\n');
      const paddedResult = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(padding) } });
      fs.writeFileSync(transcript, '{}\n' + usageLine + paddedResult + '\n');
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', COMPACT_CONTEXT_THRESHOLD: '160000' }
      );
      assert.strictEqual(result.code, 0, 'Should exit 0');
      const parsed = JSON.parse(result.stdout);
      assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
      assert.ok(parsed.hookSpecificOutput.additionalContext.includes('Context ~170k tokens'));
      assert.strictEqual(fs.readFileSync(ctx.bucketFile, 'utf8').trim(), '0');
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('stays silent below the context threshold', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(100000);
    try {
      const result = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout.trim(), '', `Expected silent run below threshold. Got: "${result.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('honours COMPACT_CONTEXT_THRESHOLD override', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(1500);
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { COMPACT_CONTEXT_THRESHOLD: '1000' }
      );
      assert.ok(result.stdout.includes('Context ~2k tokens'), `Expected context suggestion with overridden threshold. Got: "${result.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('does not re-fire within the same context bucket', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      const first = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.ok(first.stdout.includes('Context ~170k tokens'), 'First run should fire');
      const second = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.strictEqual(second.stdout.trim(), '', `Second run in the same bucket must be silent. Got: "${second.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('a legacy partial interval cannot suppress the next valid reminder', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    const input = { session_id: ctx.sessionId, transcript_path: transcript };
    const env = { COMPACT_CONTEXT_THRESHOLD: '160000', COMPACT_CONTEXT_INTERVAL: '2.5' };
    try {
      // The old parser treated 2.5 as 2, recording bucket 5000 at 170k.
      fs.writeFileSync(ctx.bucketFile, '5000');
      fs.writeFileSync(`${ctx.bucketFile}.last-tokens`, '170000');
      assert.strictEqual(runCompactWithInput(input, env).stdout.trim(), '');
      writeTranscriptTokens(transcript, 230000);
      assert.ok(runCompactWithInput(input, env).stdout.includes('Context ~230k tokens'));
      assert.strictEqual(runCompactWithInput(input, env).stdout.trim(), '');
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('re-fires after the context grows by another interval', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      // Default interval is 60k: 160k threshold + 60k => next bucket at 220k.
      writeTranscriptTokens(transcript, 230000, 'claude-sonnet-4-6[1m]');
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        // Pin the threshold so window detection (230k > 200k => 1M window,
        // 250k default threshold) does not silence the growth re-fire.
        { COMPACT_CONTEXT_THRESHOLD: '160000' }
      );
      assert.ok(result.stdout.includes('Context ~230k tokens'), `Expected re-fire after interval growth. Got: "${result.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('re-fires after compaction drops the context below the threshold', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      const first = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.ok(first.stdout.includes('Context ~170k tokens'), 'First run should fire');
      // /compact keeps the session id, and the next usage record shows the smaller context.
      writeTranscriptTokens(transcript, 40000);
      const compacted = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.strictEqual(compacted.stdout.trim(), '', `Below the threshold must stay silent. Got: "${compacted.stdout}"`);
      writeTranscriptTokens(transcript, 170000);
      const regrown = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.ok(regrown.stdout.includes('Context ~170k tokens'), `Expected a reminder after the context grows back. Got: "${regrown.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('keeps the fired bucket when the transcript has no usage record', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      const first = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.ok(first.stdout.includes('Context ~170k tokens'), 'First run should fire');
      fs.writeFileSync(transcript, 'this is not json\n');
      runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      writeTranscriptTokens(transcript, 170000);
      const again = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.strictEqual(again.stdout.trim(), '', `A missing usage record must not re-arm the reminder. Got: "${again.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('keeps the fired bucket while COMPACT_CONTEXT_THRESHOLD=0 disables the signal', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      const first = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.ok(first.stdout.includes('Context ~170k tokens'), 'First run should fire');
      writeTranscriptTokens(transcript, 40000);
      runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript }, { COMPACT_CONTEXT_THRESHOLD: '0' });
      writeTranscriptTokens(transcript, 170000);
      const again = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.strictEqual(again.stdout.trim(), '', `A disabled signal must not re-arm the reminder. Got: "${again.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('uses the 250k default threshold for [1m] models', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(230000, 'claude-opus-4-5[1m]');
    try {
      const silent = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '786432' }
      );
      assert.strictEqual(silent.stdout.trim(), '', `230k on a 1M window must stay silent. Got: "${silent.stdout}"`);
      writeTranscriptTokens(transcript, 260000, 'claude-opus-4-5[1m]');
      const fired = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '786432' }
      );
      assert.ok(fired.stdout.includes('26% of 1M window'), `260k on a 1M window should fire. Got: "${fired.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  for (const [label, nativeBudget, explicitThreshold, shouldRemind] of [
    ['a smaller valid native budget caps the default reminder', '200000', '', true],
    ['a malformed native budget does not cap the default reminder', '200000tokens', '', false],
    ['a fractional native budget does not cap the default reminder', '200000.5', '', false],
    ['an unsafe native integer does not cap the default reminder', '9007199254740992', '', false],
    ['a larger native budget cannot enlarge the default reminder', '2000000', '', false],
    ['an explicit later threshold remains intentional policy', '200000', '250000', false],
    ['an explicit earlier threshold remains intentional policy', '200000', '100000', true],
    ['an explicit zero still disables the context reminder', '200000', '0', false],
  ]) {
    if (test(label, () => {
      const ctx = createContextContext();
      const transcript = writeTranscriptFixture(180000, 'claude-opus-4-5[1m]');
      try {
        const result = runCompactWithInput(
          { session_id: ctx.sessionId, transcript_path: transcript },
          { CLAUDE_CODE_AUTO_COMPACT_WINDOW: nativeBudget, COMPACT_CONTEXT_THRESHOLD: explicitThreshold, COMPACT_THRESHOLD: '50' },
        );
        assert.strictEqual(result.code, 0, result.stderr);
        if (shouldRemind) {
          assert.ok(result.stdout.includes('18% of 1M window'), `Keep capacity truthful while warning before compaction: ${result.stdout}`);
        } else {
          assert.strictEqual(result.stdout.trim(), '', `No default or tool-count reminder expected: ${result.stdout}`);
        }
      } finally {
        fs.unlinkSync(transcript);
        ctx.cleanup();
      }
    })) passed++;
    else failed++;
  }

  if (test('treats >200k observed tokens as a 1M window even without the [1m] marker', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(230000, 'claude-opus-4-5');
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '786432' }
      );
      // 230k would exceed the 160k standard threshold, but the observed size
      // implies a 1M window whose 250k default threshold is not reached yet.
      assert.strictEqual(result.stdout.trim(), '', `Expected 1M-window inference to keep run silent. Got: "${result.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('COMPACT_CONTEXT_THRESHOLD=0 disables the context signal', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { COMPACT_CONTEXT_THRESHOLD: '0' }
      );
      assert.strictEqual(result.stdout.trim(), '', `Disabled signal must stay silent. Got: "${result.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('survives a malformed transcript (exit 0, silent)', () => {
    const ctx = createContextContext();
    const transcript = path.join(transcriptDir, `broken-${Date.now()}.jsonl`);
    fs.writeFileSync(transcript, 'this is not json\n{broken');
    try {
      const result = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      assert.strictEqual(result.code, 0, 'Must exit 0 on malformed transcript');
      assert.strictEqual(result.stdout.trim(), '');
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('survives a missing transcript path (exit 0, count signal intact)', () => {
    const ctx = createContextContext();
    try {
      fs.writeFileSync(ctx.counterFile, '49');
      const result = runCompactWithInput({
        session_id: ctx.sessionId,
        transcript_path: path.join(transcriptDir, `missing-${Date.now()}.jsonl`)
      });
      assert.strictEqual(result.code, 0);
      assert.ok(result.stdout.includes('50 tool calls reached'), `Count signal must still work. Got: "${result.stdout}"`);
    } finally {
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('emits a single stdout JSON payload when both signals fire', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    try {
      fs.writeFileSync(ctx.counterFile, '49');
      const result = runCompactWithInput({ session_id: ctx.sessionId, transcript_path: transcript });
      const lines = result.stdout.trim().split('\n');
      assert.strictEqual(lines.length, 1, `Hook must emit exactly one stdout JSON line. Got: "${result.stdout}"`);
      const parsed = JSON.parse(lines[0]);
      const context = parsed.hookSpecificOutput.additionalContext;
      assert.ok(context.includes('Context ~170k tokens'), `Expected context signal. Got: ${context}`);
      assert.ok(context.includes('50 tool calls reached'), `Expected count signal. Got: ${context}`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('sweeps stale context bucket state files', () => {
    const ctx = createContextContext();
    const stale = getBucketFilePath(`stale-bucket-${Date.now()}`);
    fs.writeFileSync(stale, '2');
    setMtimeDaysAgo(stale, 30);
    try {
      const result = runCompact({ CLAUDE_SESSION_ID: ctx.sessionId });
      assert.strictEqual(result.code, 0);
      assert.ok(!fs.existsSync(stale), `Stale bucket state file should have been swept. Path: ${stale}`);
    } finally {
      try { fs.unlinkSync(stale); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  // ── Context-gate deference ──

  console.log('\nContext-gate deference:');

  if (test('context suggestion stays silent while the context-gate is enforcing', () => {
    // 190k of an assumed 200k window = 95% >= the 90% gate threshold; in
    // enforce mode the gate owns this band, so no /compact suggestion may fire.
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(190000);
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', ECC_CONTEXT_GATE_MODE: 'enforce' }
      );
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout.trim(), '', `Expected silence in the gate band. Got: "${result.stdout}"`);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('default (advisory) gate does NOT suppress the context suggestion', () => {
    // With no ECC_CONTEXT_GATE_MODE, enforcement is off — the advisory
    // suggestion must behave exactly as before the gate existed.
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(190000);
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' }
      );
      assert.ok(
        result.stdout.includes('Context ~190k tokens'),
        `Expected the advisory suggestion on a default install. Got: "${result.stdout}"`
      );
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('ECC_CONTEXT_GATE_PCT=0 restores the context suggestion (even in enforce mode)', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(190000);
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', ECC_CONTEXT_GATE_MODE: 'enforce', ECC_CONTEXT_GATE_PCT: '0' }
      );
      assert.ok(
        result.stdout.includes('Context ~190k tokens'),
        `Expected suggestion with the gate disabled. Got: "${result.stdout}"`
      );
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('tool-count suggestion stays silent while the context-gate is enforcing', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(190000);
    ctx.cleanup();
    fs.writeFileSync(ctx.counterFile, '49');
    // Pre-mark the context bucket so only the count signal is in play.
    fs.writeFileSync(ctx.bucketFile, '1000000');
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', ECC_CONTEXT_GATE_MODE: 'enforce' }
      );
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout.trim(), '', `Count message must not fire in the gate band. Got: "${result.stdout}"`);
      assert.ok(
        !result.stderr.includes('50 tool calls reached'),
        `Count message must not be logged in the gate band. Got stderr: ${result.stderr}`
      );
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('tool-count suggestion fires again when the gate is disabled', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(190000);
    ctx.cleanup();
    fs.writeFileSync(ctx.counterFile, '49');
    fs.writeFileSync(ctx.bucketFile, '1000000');
    try {
      const result = runCompactWithInput(
        { session_id: ctx.sessionId, transcript_path: transcript },
        { ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', ECC_CONTEXT_GATE_MODE: 'enforce', ECC_CONTEXT_GATE_PCT: '0' }
      );
      assert.ok(
        result.stdout.includes('50 tool calls reached'),
        `Expected count message with the gate disabled. Got: "${result.stdout}"`
      );
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  // The shipped hooks.json command, not the bare script: run-with-flags only
  // runs a hook in-process when the script exports run().
  const repoRoot = path.join(__dirname, '..', '..');
  const shippedCommand = require('../../hooks/hooks.json').hooks.PreToolUse
    .flatMap(entry => entry.hooks.map(hook => hook.command))
    .find(command => command.includes('pre:edit-write:suggest-compact'));
  const processLog = path.join(suiteTempDir, 'node-processes.log');
  const processTracer = path.join(suiteTempDir, 'trace-node-process.js');
  fs.writeFileSync(processTracer,
    `require('fs').appendFileSync(${JSON.stringify(processLog)}, process.pid + '\\n');\n`);

  function runShippedHook(payload, envOverrides = {}) {
    fs.rmSync(processLog, { force: true });
    const env = {
      ...process.env,
      TMPDIR: suiteTempDir,
      TMP: suiteTempDir,
      TEMP: suiteTempDir,
      CLAUDE_PLUGIN_ROOT: repoRoot,
      ECC_HOOK_PROFILE: 'standard',
      ECC_HOOKS_ENABLED: 'true',
      NODE_OPTIONS: `--require ${JSON.stringify(processTracer)}`,
      ...envOverrides,
    };
    // The developer's own hook gating must not skip the hook under test.
    for (const key of ['ECC_DISABLED_HOOKS', 'ECC_DRY_RUN', 'ECC_HOOK_CONFIG', 'ECC_PLUGIN_ROOT']) delete env[key];
    const result = spawnSync(shippedCommand, {
      shell: true, cwd: repoRoot, env, input: JSON.stringify(payload), encoding: 'utf8', timeout: 30000,
    });
    const processes = fs.existsSync(processLog)
      ? fs.readFileSync(processLog, 'utf8').split('\n').filter(Boolean).length
      : 0;
    return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '', processes };
  }

  if (test('shipped hook runs in the runner process instead of spawning a second node', () => {
    const ctx = createCounterContext('test-shipped');
    try {
      const result = runShippedHook({ session_id: ctx.sessionId, tool_name: 'Edit' });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.strictEqual(result.processes, 1, `Expected 1 node process per tool call, got ${result.processes}`);
      assert.strictEqual(fs.readFileSync(ctx.counterFile, 'utf8').trim(), '1');
      assert.strictEqual(result.stdout, '');
    } finally {
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('shipped hook emits both signals as one PreToolUse additionalContext payload', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(190000);
    ctx.cleanup();
    fs.writeFileSync(ctx.counterFile, '49');
    try {
      const result = runShippedHook(
        { session_id: ctx.sessionId, transcript_path: transcript, tool_name: 'Edit' },
        { ECC_CONTEXT_WINDOW_TOKENS: '200000', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', ECC_CONTEXT_GATE_PCT: '0' }
      );
      assert.strictEqual(result.code, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
      const lines = parsed.hookSpecificOutput.additionalContext.split('\n');
      assert.strictEqual(lines.length, 2, parsed.hookSpecificOutput.additionalContext);
      assert.match(lines[0], /^\[StrategicCompact\] Context ~190k tokens \(95% of 200k window\)/);
      assert.match(lines[1], /^\[StrategicCompact\] 50 tool calls reached/);
      assert.ok(result.stderr.includes('50 tool calls reached'), 'suggestions still go to the debug log');
      assert.strictEqual(fs.readFileSync(ctx.counterFile, 'utf8').trim(), '50');
      assert.ok(fs.existsSync(ctx.bucketFile), 'the fired context bucket is recorded');
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('shipped hook re-arms after a compact boundary without another node process', () => {
    const ctx = createContextContext();
    const transcript = writeTranscriptFixture(170000);
    const payload = { session_id: ctx.sessionId, transcript_path: transcript, tool_name: 'Edit' };
    const env = { ECC_CONTEXT_WINDOW_TOKENS: '200000', COMPACT_CONTEXT_THRESHOLD: '160000', ECC_CONTEXT_GATE_PCT: '0' };
    try {
      const first = runShippedHook(payload, env);
      assert.strictEqual(first.code, 0, first.stderr);
      assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /Context ~170k tokens/);
      fs.appendFileSync(transcript, JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n');
      fs.appendFileSync(transcript, JSON.stringify({
        type: 'assistant', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 40000 } }
      }) + '\n');
      const compacted = runShippedHook(payload, env);
      assert.strictEqual(compacted.code, 0, compacted.stderr);
      assert.strictEqual(compacted.stdout, '');
      fs.appendFileSync(transcript, JSON.stringify({
        type: 'assistant', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 170000 } }
      }) + '\n');
      const regrown = runShippedHook(payload, env);
      assert.strictEqual(regrown.code, 0, regrown.stderr);
      assert.match(JSON.parse(regrown.stdout).hookSpecificOutput.additionalContext, /Context ~170k tokens/);
      for (const result of [first, compacted, regrown]) assert.strictEqual(result.processes, 1);
    } finally {
      try { fs.unlinkSync(transcript); } catch (_err) { /* ignore */ }
      ctx.cleanup();
    }
  })) passed++;
  else failed++;

  if (test('unexpected state errors stay non-blocking and omit exception text in both entrypoints', () => {
    const marker = 'synthetic-sensitive-marker';
    const faultInjector = path.join(suiteTempDir, 'fail-compact-state.js');
    fs.writeFileSync(faultInjector,
      "require(process.env.ECC_TEST_COMPACT_UTILS).getTempDir = () => { throw new Error('synthetic-sensitive-marker'); };\n");
    const faultEnv = { ECC_TEST_COMPACT_UTILS: path.join(repoRoot, 'scripts/lib/utils.js') };
    const direct = spawnSync(process.execPath, ['--require', faultInjector, compactScript], {
      input: '{}', encoding: 'utf8', timeout: 10000,
      env: { ...process.env, ...faultEnv, TMPDIR: suiteTempDir, TMP: suiteTempDir, TEMP: suiteTempDir },
    });
    const shipped = runShippedHook({ session_id: 'failed-state', tool_name: 'Edit' }, {
      ...faultEnv,
      NODE_OPTIONS: `--require ${JSON.stringify(faultInjector)}`,
    });
    for (const result of [direct, shipped]) {
      assert.strictEqual(result.status ?? result.code, 0, result.stderr);
      assert.strictEqual(result.stdout, '');
      assert.match(result.stderr, /\[StrategicCompact\]/);
      assert.ok(!result.stderr.includes(marker), 'exception text must stay out of diagnostics');
      assert.match(result.stderr, /\[StrategicCompact\] Error:/);
    }
  })) passed++;
  else failed++;

  if (test('filesystem failures omit environment-derived state paths', () => {
    const marker = 'synthetic-private-path';
    const blockedTempDir = path.join(suiteTempDir, marker);
    fs.writeFileSync(blockedTempDir, 'a regular file cannot hold hook state');
    const env = { TMPDIR: blockedTempDir, TMP: blockedTempDir, TEMP: blockedTempDir };
    const direct = runCompactWithInput({ session_id: 'failed-directory' }, env);
    const shipped = runShippedHook({ session_id: 'failed-directory', tool_name: 'Edit' }, env);
    for (const result of [direct, shipped]) {
      assert.strictEqual(result.code, 0, result.stderr);
      assert.strictEqual(result.stdout, '');
      assert.match(result.stderr, /directory read failed/);
      assert.ok(!result.stderr.includes(marker), 'state paths must stay out of diagnostics');
    }
  })) passed++;
  else failed++;

  if (process.platform !== 'win32') {
    if (test('direct runner skips a FIFO transcript without blocking its deadline', () => {
      const ctx = createCounterContext('test-fifo');
      const fifo = path.join(suiteTempDir, 'transcript.fifo');
      try {
        const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
        assert.strictEqual(created.status, 0, created.stderr);
        const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/hooks/run-with-flags.js'),
          'pre:edit-write:suggest-compact', 'scripts/hooks/suggest-compact.js', 'standard,strict'], {
          input: JSON.stringify({ session_id: ctx.sessionId, transcript_path: fifo }),
          encoding: 'utf8', timeout: 1500,
          env: { ...process.env, TMPDIR: suiteTempDir, TMP: suiteTempDir, TEMP: suiteTempDir,
            CLAUDE_PLUGIN_ROOT: repoRoot, ECC_PLUGIN_ROOT: repoRoot, ECC_HOOKS_ENABLED: 'true',
            ECC_HOOK_PROFILE: 'standard', ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '', ECC_HOOK_CONFIG: '',
            COMPACT_THRESHOLD: '50', COMPACT_CONTEXT_THRESHOLD: '160000', ECC_CONTEXT_WINDOW_TOKENS: '200000',
            ECC_HOOK_INPUT_MAX_BYTES: '1048576', ECC_HOOK_INPUT_TRUNCATED: '0',
            ECC_HOOK_DEADLINE_MS: String(Date.now() + 300) },
        });
        assert.ifError(result.error);
        assert.doesNotMatch(result.stderr, /watchdog|time budget exhausted|deadline exceeded/i);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stdout, '');
        assert.strictEqual(fs.readFileSync(ctx.counterFile, 'utf8'), '1');
      } finally {
        fs.rmSync(fifo, { force: true });
        ctx.cleanup();
      }
    })) passed++;
    else failed++;
  }

  if (process.platform !== 'win32') {
    for (const kind of ['counter', 'bucket']) {
      if (test(`direct runner skips FIFO ${kind} state without blocking`, () => {
        const ctx = createCounterContext(`test-fifo-${kind}`);
        const transcript = kind === 'bucket' ? writeTranscriptFixture(170000) : '';
        const fifo = kind === 'counter' ? ctx.counterFile
          : path.join(suiteTempDir, `claude-context-bucket-${ctx.sessionId}`);
        try {
          assert.strictEqual(spawnSync('mkfifo', [fifo]).status, 0);
          const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/hooks/run-with-flags.js'),
            'pre:edit-write:suggest-compact', 'scripts/hooks/suggest-compact.js', 'standard,strict'], {
            input: JSON.stringify({ session_id: ctx.sessionId, transcript_path: transcript }),
            encoding: 'utf8', timeout: 1500,
            env: { ...process.env, TMPDIR: suiteTempDir, TMP: suiteTempDir, TEMP: suiteTempDir,
              CLAUDE_PLUGIN_ROOT: repoRoot, ECC_PLUGIN_ROOT: repoRoot, ECC_HOOKS_ENABLED: 'true',
              ECC_HOOK_PROFILE: 'standard', ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '', ECC_HOOK_CONFIG: '',
            COMPACT_THRESHOLD: '50', COMPACT_CONTEXT_THRESHOLD: '160000', ECC_CONTEXT_WINDOW_TOKENS: '200000',
            ECC_HOOK_INPUT_MAX_BYTES: '1048576', ECC_HOOK_INPUT_TRUNCATED: '0',
              ECC_CONTEXT_GATE_PCT: '0', ECC_HOOK_DEADLINE_MS: String(Date.now() + 300) },
          });
          assert.ifError(result.error);
          assert.doesNotMatch(result.stderr, /watchdog|time budget exhausted|deadline exceeded/i);
          assert.strictEqual(result.status, 0, result.stderr);
          assert.strictEqual(result.stdout, '');
          assert.ok(fs.lstatSync(fifo).isFIFO(), 'special state must not be replaced');
        } finally {
          fs.rmSync(fifo, { force: true });
          if (transcript) fs.rmSync(transcript, { force: true });
          ctx.cleanup();
        }
      })) passed++;
      else failed++;
    }
  }

  if (test('an inferred window increase does not re-arm without compaction', () => {
    const ctx = createCounterContext('test-window-growth');
    const transcript = writeTranscriptFixture(170000, 'unmarked-example-model');
    const tokens = [170000, 195000, 201000, 249000, 251000, 311000];
    try {
      const fired = tokens.map(value => {
        fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant',
          message: { model: 'unmarked-example-model', usage: { input_tokens: value } } }) + '\n');
        const result = runShippedHook({ session_id: ctx.sessionId, transcript_path: transcript }, {
          ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '',
          COMPACT_CONTEXT_THRESHOLD: '', COMPACT_CONTEXT_INTERVAL: '60000',
          COMPACT_THRESHOLD: '10000', ECC_CONTEXT_GATE_PCT: '0',
        });
        assert.strictEqual(result.code, 0, result.stderr);
        return result.stdout.includes('Context ~');
      });
      assert.deepStrictEqual(fired, [true, false, false, false, false, true]);
    } finally { fs.rmSync(transcript, { force: true }); ctx.cleanup(); }
  })) passed++;
  else failed++;

  if (test('sidechain usage cannot re-arm the main session reminder', () => {
    const ctx = createCounterContext('test-sidechain');
    const transcript = writeTranscriptFixture(170000);
    try {
      const call = () => runShippedHook({ session_id: ctx.sessionId, transcript_path: transcript }, {
        ECC_CONTEXT_WINDOW_TOKENS: '200000', COMPACT_CONTEXT_THRESHOLD: '160000',
        COMPACT_THRESHOLD: '10000', ECC_CONTEXT_GATE_PCT: '0',
      });
      assert.match(call().stdout, /Context ~170k/);
      fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', isSidechain: true,
        message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 12000 } } }) + '\n');
      assert.strictEqual(call().stdout, '');
      fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant',
        message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 171000 } } }) + '\n');
      assert.strictEqual(call().stdout, '');
    } finally { fs.rmSync(transcript, { force: true }); ctx.cleanup(); }
  })) passed++;
  else failed++;

  if (test('missing temporary directories recover in direct and shipped entrypoints', () => {
    for (const kind of ['direct', 'shipped']) {
      const ctx = createCounterContext(`test-missing-${kind}`);
      const temp = path.join(suiteTempDir, `missing-${kind}`);
      try {
        const env = { TMPDIR: temp, TMP: temp, TEMP: temp, COMPACT_THRESHOLD: '2',
          COMPACT_CONTEXT_THRESHOLD: '0' };
        const call = () => kind === 'direct'
          ? runCompactWithInput({ session_id: ctx.sessionId }, env)
          : runShippedHook({ session_id: ctx.sessionId }, env);
        assert.strictEqual(call().code, 0);
        const result = call();
        assert.strictEqual(result.code, 0, result.stderr);
        assert.match(result.stdout, /2 tool calls reached/);
        assert.strictEqual(fs.readFileSync(path.join(temp, `claude-tool-count-${ctx.sessionId}`), 'utf8'), '2');
      } finally { fs.rmSync(temp, { recursive: true, force: true }); ctx.cleanup(); }
    }
  })) passed++;
  else failed++;

  if (test('the actual enforcing gate keeps priority over filtered reminder usage', () => {
    const ctx = createCounterContext('test-gate-sidechain');
    const transcript = writeTranscriptFixture(170000);
    try {
      fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', isSidechain: true,
        message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 190000 } } }) + '\n');
      const env = { ECC_CONTEXT_GATE_MODE: 'enforce', ECC_CONTEXT_GATE_PCT: '90',
        ECC_CONTEXT_WINDOW_TOKENS: '200000', ECC_HOOK_PROFILE: 'standard', ECC_HOOKS_ENABLED: 'true' };
      const gate = require('../../scripts/hooks/context-gate.js').run(
        JSON.stringify({ transcript_path: transcript }), { env });
      assert.match(gate, /context-gate/);
      const reminder = runShippedHook({ session_id: ctx.sessionId, transcript_path: transcript }, {
        ...env, COMPACT_THRESHOLD: '10000', COMPACT_CONTEXT_THRESHOLD: '160000',
      });
      assert.strictEqual(reminder.code, 0, reminder.stderr);
      assert.strictEqual(reminder.stdout, '', 'the reminder must defer to the actual gate decision');
    } finally { fs.rmSync(transcript, { force: true }); ctx.cleanup(); }
  })) passed++;
  else failed++;

  if (test('observed above-floor compaction re-arms an inferred large window', () => {
    const ctx = createCounterContext('test-inferred-drop');
    const transcript = writeTranscriptFixture(320000, 'unmarked-example-model');
    try {
      const fired = [320000, 220000, 260000].map(value => {
        fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant',
          message: { model: 'unmarked-example-model', usage: { input_tokens: value } } }) + '\n');
        const result = runShippedHook({ session_id: ctx.sessionId, transcript_path: transcript }, {
          ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '',
          COMPACT_CONTEXT_THRESHOLD: '', COMPACT_CONTEXT_INTERVAL: '60000',
          COMPACT_THRESHOLD: '10000', ECC_CONTEXT_GATE_PCT: '0',
        });
        assert.strictEqual(result.code, 0, result.stderr);
        return result.stdout.includes('Context ~');
      });
      assert.deepStrictEqual(fired, [true, false, true]);
    } finally { fs.rmSync(transcript, { force: true }); ctx.cleanup(); }
  })) passed++;
  else failed++;

  if (test('tail eviction does not suppress regrowth after missing prior usage', () => {
    for (const [sessionId, lowTokens] of [['test-evicted-usage', 220000], ['test-evicted-window', 170000]]) {
      const ctx = createCounterContext(sessionId);
      const transcript = writeTranscriptFixture(320000, 'unmarked-example-model');
      try {
        const initial = runShippedHook({ session_id: ctx.sessionId, transcript_path: transcript }, {
          COMPACT_CONTEXT_THRESHOLD: '', COMPACT_THRESHOLD: '10000', ECC_CONTEXT_GATE_PCT: '0',
        });
        assert.ok(initial.stdout.includes('Context ~320k tokens'), 'initial threshold crossing must fire');
        fs.appendFileSync(transcript, 'x'.repeat(300 * 1024) + '\n');
        const fired = [lowTokens, 260000].map(value => {
          fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant',
            message: { model: 'unmarked-example-model', usage: { input_tokens: value } } }) + '\n');
          const result = runShippedHook({ session_id: ctx.sessionId, transcript_path: transcript }, {
            ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '',
            COMPACT_CONTEXT_THRESHOLD: '', COMPACT_CONTEXT_INTERVAL: '60000',
            COMPACT_THRESHOLD: '10000', ECC_CONTEXT_GATE_PCT: '0',
          });
          assert.strictEqual(result.code, 0, result.stderr);
          return result.stdout.includes('Context ~');
        });
        assert.deepStrictEqual(fired, [false, true], `regrowth after ${lowTokens} must remind`);
      } finally { fs.rmSync(transcript, { force: true }); ctx.cleanup(); }
    }
  })) passed++;
  else failed++;

  // Summary
  console.log(`
Results: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
