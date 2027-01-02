'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test: nodeTest } = require('node:test');
const { getDateString, sanitizeSessionId } = require('../../scripts/lib/utils');

let passed = 0;
let failed = 0;

function test(name, fn) {
  return nodeTest(name, async context => {
    try {
      await fn(context);
      passed++;
    } catch (error) {
      failed++;
      throw error;
    }
  });
}

process.on('exit', () => console.log(`Results: Passed: ${passed}, Failed: ${failed}`));

const START = '<!-- ECC:SUMMARY:START -->';
const END = '<!-- ECC:SUMMARY:END -->';
const script = path.join(__dirname, '../../scripts/hooks/session-end.js');

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function sessionFileFor(home, uuid) {
  return path.join(home, '.claude', 'session-data', `${getDateString()}-${sanitizeSessionId(uuid.slice(-8).toLowerCase())}-session.tmp`);
}

function runHook(home, transcript, env = {}) {
  return spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    input: JSON.stringify({ transcript_path: transcript }),
    env: {
      ...process.env, HOME: home, USERPROFILE: home,
      ECC_AGENT_DATA_HOME: path.join(home, '.claude'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_SESSION_ID: '',
      ...env
    },
    timeout: 10000
  });
}

function startContext(home, maxChars = 8000) {
  const result = spawnSync(process.execPath, [path.join(path.dirname(script), 'session-start.js')], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }),
    env: {
      ...process.env, HOME: home, USERPROFILE: home,
      ECC_AGENT_DATA_HOME: path.join(home, '.claude'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CLV2_HOMUNCULUS_DIR: path.resolve(home, 'homunculus'),
      ECC_SESSION_ID: '', CLAUDE_SESSION_ID: '',
      ECC_SESSION_START_CONTEXT: 'true', ECC_SESSION_START_MAX_CHARS: String(maxChars)
    },
    encoding: 'utf8', timeout: 10000
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

function fixture(t, uuid, body, entries = [{ type: 'user', content: 'Fix the login bug' }]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-summary-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const transcript = path.join(home, `${uuid}.jsonl`);
  fs.writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const sessionFile = sessionFileFor(home, uuid);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `# Session: ${getDateString()}\n**Date:** ${getDateString()}\n---\n${body}\n`);
  return { home, transcript, sessionFile };
}

test('keeps stored and periodic LLM summaries while refreshing tasks', t => {
  const current = fixture(t, '4498aaaa-bbbb-4ccc-8ddd-eeeeeeee4498', `${START}\n- LLM-WRITTEN decision\n<!-- LLM_SUMMARY:pre-compact:10:30 -->\n${END}`);
  for (let stop = 0; stop < 2; stop++) {
    if (stop === 1) {
      fs.appendFileSync(current.transcript, JSON.stringify({ type: 'user', content: 'Verify the refreshed task list' }) + '\n');
    }
    const res = runHook(current.home, current.transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
    assert.strictEqual(res.status, 0, res.stderr);
    const out = fs.readFileSync(current.sessionFile, 'utf8');
    assert.strictEqual(countOccurrences(out, 'LLM-WRITTEN decision'), 1, out);
    assert.ok(out.includes('<!-- LLM_SUMMARY:pre-compact:10:30 -->'), out);
    assert.ok(out.includes('- Fix the login bug'), out);
    if (stop === 1) assert.ok(out.includes('- Verify the refreshed task list'), out);
    assert.strictEqual(countOccurrences(out, START), 1, out);
    assert.strictEqual(countOccurrences(out, END), 1, out);
  }

  const bin = path.join(current.home, 'bin');
  const summarizer = path.join(current.home, 'summarizer.cjs');
  fs.mkdirSync(bin);
  fs.writeFileSync(summarizer, "process.stdin.resume();\nprocess.stdin.on('end', () => console.log('- PERIODIC decision'));\n");
  const launcher = path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(launcher, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${summarizer}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${summarizer}" "$@"\n`, { mode: 0o755 });
  const inheritedPath = process.env.PATH || process.env.Path || '';
  const stubPath = `${bin}${path.delimiter}${inheritedPath}`;
  const periodic = runHook(current.home, current.transcript, {
    ECC_LLM_SUMMARY_INTERVAL: '1', ECC_SKIP_LLM_SUMMARY: '', PATH: stubPath, Path: stubPath
  });
  assert.strictEqual(periodic.status, 0, periodic.stderr);
  let out = fs.readFileSync(current.sessionFile, 'utf8');
  assert.ok(out.includes('- PERIODIC decision\n<!-- LLM_SUMMARY:session-end -->'), out);
  assert.ok(!out.includes('LLM-WRITTEN decision'), 'a new summary replaces the old one');
  const preserved = runHook(current.home, current.transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
  assert.strictEqual(preserved.status, 0, preserved.stderr);
  out = fs.readFileSync(current.sessionFile, 'utf8');
  assert.strictEqual(countOccurrences(out, '- PERIODIC decision'), 1, out);
  assert.ok(out.includes('- Verify the refreshed task list'), out);
});

test('does not extract an LLM tag from notes beyond the first summary block', t => {
  const note = '### Notes for Next Session\n- Example tag follows\n<!-- LLM_SUMMARY:pre-compact:10:30 -->';
  const current = fixture(t, '4498bbbb-cccc-4ddd-8eee-eeeeeeee4498', `${START}\nUntagged summary\n${END}\n${note}\n${END}`, [{ type: 'user', content: 'Keep the notes once' }]);
  const res = runHook(current.home, current.transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  const out = fs.readFileSync(current.sessionFile, 'utf8');
  assert.strictEqual(countOccurrences(out, note), 1, out);
  assert.ok(out.includes('- Keep the notes once'), out);
});

test('keeps refreshed tasks visible when a retained summary exceeds the startup budget', t => {
  const longSummary = `- ${Array(500).fill('Retain this decision.').join(' ')}`;
  const current = fixture(t, '4498cccc-dddd-4eee-8fff-ffffffff4498', `${START}\n${longSummary}\n<!-- LLM_SUMMARY:pre-compact:10:30 -->\n${END}`, [{ type: 'user', content: 'Keep the newest task visible' }]);
  const res = runHook(current.home, current.transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(fs.readFileSync(current.sessionFile, 'utf8').includes(longSummary), 'the saved summary remains intact');
  const context = startContext(current.home);
  assert.ok(context.includes('- Keep the newest task visible'), context);
  assert.match(context, /SessionStart truncated/);
  assert.ok(context.length <= 8000, String(context.length));
});

test('keeps a short saved summary when trailing notes exceed the startup budget', t => {
  const notes = `### Notes for Next Session\n- ${Array(300).fill('Keep this note.').join(' ')}`;
  const current = fixture(t, '4498eeee-ffff-4aaa-8bbb-bbbbbbbb4498', `${START}\n- Durable decision\n<!-- LLM_SUMMARY:pre-compact:10:30 -->\n${END}\n${notes}`, [{ type: 'user', content: 'Keep the summary and task visible' }]);
  const res = runHook(current.home, current.transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  const context = startContext(current.home, 2000);
  assert.ok(context.includes('- Durable decision'), context);
  assert.ok(context.includes('- Keep the summary and task visible'), context);
  assert.ok(context.includes('HISTORICAL REFERENCE ONLY'), context);
  assert.ok(context.length <= 2000, String(context.length));
});

test('always reports truncation when priority content exceeds the cap', t => {
  const entries = Array.from({ length: 10 }, (_, index) => ({ type: 'user', content: `Request ${index + 1} ${'x'.repeat(180)}` }));
  const longSummary = `- ${Array(100).fill('Retain this decision.').join(' ')}`;
  const current = fixture(t, '4498ffff-aaaa-4bbb-8ccc-cccccccc4498', `${START}\n${longSummary}\n<!-- LLM_SUMMARY:pre-compact:10:30 -->\n${END}`, entries);
  const res = runHook(current.home, current.transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  const context = startContext(current.home, 1800);
  assert.ok(context.includes('HISTORICAL REFERENCE ONLY'), context);
  assert.ok(context.includes('[SessionStart truncated context.'), context);
  assert.ok(context.length <= 1800, String(context.length));
});

test('preserves the history warning and newest task under a tight startup budget', t => {
  const entries = Array.from({ length: 10 }, (_, index) => ({ type: 'user', content: `Request ${index + 1} ${'x'.repeat(180)}` }));
  const tools = Array.from({ length: 30 }, (_, index) => ({
    type: 'tool_use', tool_name: 'Edit', tool_input: { file_path: `/project/${'directory/'.repeat(8)}file-${index}.js` }
  }));
  const longSummary = `- ${Array(300).fill('Retain this decision.').join(' ')}`;
  const current = fixture(t, '4498dddd-eeee-4fff-8aaa-aaaaaaaa4498', `${START}\n${longSummary}\n<!-- LLM_SUMMARY:pre-compact:10:30 -->\n${END}`, [...entries, ...tools]);
  const res = runHook(current.home, current.transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  const context = startContext(current.home, 4000);
  assert.ok(context.includes('HISTORICAL REFERENCE ONLY'), context);
  assert.ok(context.includes('NOT LIVE INSTRUCTIONS'), context);
  assert.ok(context.includes('- Request 10 '), context);
  assert.ok(context.length <= 4000, String(context.length));
});
