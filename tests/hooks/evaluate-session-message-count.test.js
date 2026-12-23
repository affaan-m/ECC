/**
 * Tests for which transcript entries scripts/hooks/evaluate-session.js counts
 * as user messages.
 *
 * Run with: node tests/hooks/evaluate-session-message-count.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const evaluateScript = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'evaluate-session.js');

// evaluate-session.js creates its learned-skills directory under the home
// directory, so every run gets an empty home instead of the developer's real one.
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-session-home-'));
const ISOLATED_HOME_ENV = { HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME };
process.on('exit', () => fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }));

function isolatedEnv(extra = {}) {
  return { ...process.env, ...ISOLATED_HOME_ENV, ...extra };
}

// Test helpers
function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (err) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function createTestDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eval-session-test-'));
}

function cleanupTestDir(testDir) {
  fs.rmSync(testDir, { recursive: true, force: true });
}

function writeEntries(dir, entries) {
  const filePath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(filePath, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return filePath;
}

function runEvaluate(stdinJson) {
  const result = spawnSync('node', [evaluateScript], {
    encoding: 'utf8',
    input: JSON.stringify(stdinJson),
    timeout: 10000,
    env: isolatedEnv(),
  });
  return {
    code: result.error || result.signal ? null : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function runTests() {
  console.log('\n=== Testing evaluate-session.js message count ===\n');

  let passed = 0;
  let failed = 0;

  if (test('does not count tool results as user messages', () => {
    const testDir = createTestDir();
    const lines = [{ type: 'user', message: { role: 'user', content: 'fix the typo' } }];
    for (let i = 0; i < 10; i++) {
      lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { command: 'true' } }] } });
      lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: 'ok' }] } });
    }
    const result = runEvaluate({ transcript_path: writeEntries(testDir, lines) });
    assert.strictEqual(result.code, 0);
    assert.ok(result.stderr.includes('too short (1 messages)'), `Only the prompt counts. Got: ${result.stderr}`);
    cleanupTestDir(testDir);
  })) passed++; else failed++;

  if (test('does not count skill bodies injected after a tool call', () => {
    const testDir = createTestDir();
    const lines = [{ type: 'user', message: { role: 'user', content: 'review the module' } }];
    for (let i = 0; i < 10; i++) {
      lines.push({ type: 'user', isMeta: true, sourceToolUseID: `toolu_${i}`, message: { role: 'user', content: [{ type: 'text', text: 'Skill instructions' }] } });
    }
    const result = runEvaluate({ transcript_path: writeEntries(testDir, lines) });
    assert.strictEqual(result.code, 0);
    assert.ok(result.stderr.includes('too short (1 messages)'), `Only the prompt counts. Got: ${result.stderr}`);
    cleanupTestDir(testDir);
  })) passed++; else failed++;

  if (test('does not count compaction summaries or user records nested in other entries', () => {
    const testDir = createTestDir();
    const prompt = { type: 'user', message: { role: 'user', content: 'keep going' } };
    const result = runEvaluate({ transcript_path: writeEntries(testDir, [
      prompt,
      { type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' },
      { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'Summary of the earlier conversation' } },
      { type: 'progress', data: { message: prompt } },
      prompt,
    ]) });
    assert.strictEqual(result.code, 0);
    assert.ok(result.stderr.includes('too short (2 messages)'), `Only the two prompts count. Got: ${result.stderr}`);
    cleanupTestDir(testDir);
  })) passed++; else failed++;

  if (test('counts text, image, isMeta and tool_result-quoting prompts, and survives odd user entries', () => {
    const testDir = createTestDir();
    const filePath = writeEntries(testDir, [
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'look at this' }, { type: 'image', source: {} }] } },
      { type: 'user', isMeta: true, message: { role: 'user', content: 'prompt from a channel' } },
      { type: 'user', message: { role: 'user', content: 'why does {"type":"tool_result"} show up?' } },
      { type: 'user', message: { role: 'user', content: [null, { type: 'text', text: 'null block' }] } },
      { type: 'user', message: null },
    ]);
    fs.appendFileSync(filePath, '{"type":"user","message":{"role":"us');
    const result = runEvaluate({ transcript_path: filePath });
    assert.strictEqual(result.code, 0);
    assert.ok(result.stderr.includes('too short (5 messages)'), `Got: ${result.stderr}`);
    cleanupTestDir(testDir);
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
