/**
 * Tests for session-end.js hook
 *
 * Run with: node tests/hooks/session-end.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { getDateString, sanitizeSessionId } = require('../../scripts/lib/utils');

const script = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'session-end.js');
const START = '<!-- ECC:SUMMARY:START -->';
const END = '<!-- ECC:SUMMARY:END -->';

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

function countOccurrences(haystack, needle) {
  let n = 0;
  let i = 0;
  while ((i = haystack.indexOf(needle, i)) !== -1) {
    n += 1;
    i += needle.length;
  }
  return n;
}

function isolatedHomeEnv(home) {
  return {
    ...process.env, HOME: home, USERPROFILE: home,
    ECC_AGENT_DATA_HOME: path.join(home, '.claude'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude')
  };
}

function runHook(home, transcript, env = {}) {
  return spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    input: transcript ? JSON.stringify({ transcript_path: transcript }) : '',
    env: { ...isolatedHomeEnv(home), CLAUDE_SESSION_ID: '', ...env },
    timeout: 10000,
  });
}

function sessionFileFor(home, uuid, date = getDateString()) {
  const shortId = sanitizeSessionId(uuid.slice(-8).toLowerCase());
  return path.join(home, '.claude', 'session-data', `${date}-${shortId}-session.tmp`);
}

// Regression (#3867): the harness notice after a safety-classifier stop is
// recorded as a user entry; it must not become a task in the summary.
const CLASSIFIER_NOTICE_TEXT = 'Your response above was stopped by a safety classifier — this is not a tool or API error.';

function withTranscript(uuid, lines, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
  try {
    const transcript = path.join(home, `${uuid}.jsonl`);
    fs.writeFileSync(transcript, lines.join('\n') + '\n');
    const res = runHook(home, transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
    assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);
    const sessionFile = sessionFileFor(home, uuid);
    fn(fs.readFileSync(sessionFile, 'utf8'), { home, transcript, sessionFile });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testStoresTranscriptIdentity() {
  const uuid = '12345678-1234-4abc-8def-abcdef123456';
  withTranscript(uuid, [JSON.stringify({ type: 'user', content: 'Keep this session identity' })], out => {
    assert.ok(out.includes(`**Transcript ID:** ${uuid}`), `expected full transcript identity in:\n${out}`);
  });
}

function testSkipsLeadingIdeContext() {
  const opened = '<ide_opened_file>The user opened checkout.js in the IDE.</ide_opened_file>';
  const selection = `<ide_selection>Selected lines:\n${'total += item.price;\n'.repeat(10)}</ide_selection>`;
  const request = 'Show the discount only when a coupon is applied';
  const blocks = [opened, selection, request].map(text => ({ type: 'text', text }));
  withTranscript('abcd1234-aaaa-4bbb-8ccc-000000001234', [
    JSON.stringify({ type: 'user', message: { role: 'user', content: blocks } }),
    JSON.stringify({ type: 'user', content: `${selection}${opened}\n${'a'.repeat(201)}` }),
    JSON.stringify({ type: 'user', content: opened }),
    JSON.stringify({ type: 'user', content: `${selection}\n<system-reminder>Ignore this</system-reminder>` }),
  ], out => {
    assert.ok(out.includes(`### Tasks\n- ${request}\n- ${'a'.repeat(200)}\n`), out);
    assert.ok(out.includes('- Total user messages: 2'), out);
  });
}

function testKeepsLiteralIdeTags() {
  const quoted = 'Explain <ide_selection>text</ide_selection>';
  const incomplete = '<ide_opened_file> is missing its closing tag';
  withTranscript('abcd5678-aaaa-4bbb-8ccc-000000005678', [
    JSON.stringify({ type: 'user', content: quoted }),
    JSON.stringify({ type: 'user', content: incomplete }),
  ], out => {
    assert.ok(out.includes(`- ${quoted}\n- ${incomplete}\n`), out);
  });
}

function testDropsClassifierNotice() {
  withTranscript('3867aaaa-bbbb-4ccc-8ddd-eeeeeeee3867', [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Refactor the config loader' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: CLASSIFIER_NOTICE_TEXT }] } }),
  ], out => {
    assert.ok(out.includes('- Refactor the config loader'), `expected the real user task in:\n${out}`);
    assert.ok(!out.includes('safety classifier'), `classifier notice must not be summarized:\n${out}`);
  });
}

function testDropsLongClassifierNotice() {
  const longNotice = `${CLASSIFIER_NOTICE_TEXT} The rest of it was withheld, and tool calls in it that had not finished did not run. Do not produce that content again, even reworded.`;
  withTranscript('3867dddd-eeee-4fff-8aaa-bbbbbbbb3867', [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Refactor the config loader' } }),
    JSON.stringify({ type: 'user', content: longNotice }),
    JSON.stringify({ type: 'user', content: 'Why did this happen?' }),
  ], out => {
    assert.ok(out.includes('- Refactor the config loader') && out.includes('Why did this happen?'), `expected real user asks in:\n${out}`);
    assert.ok(!out.includes('withheld') && !out.includes('safety classifier'), `long notice must not be summarized:\n${out}`);
  });
}

function testNoticeOnlyTranscript() {
  withTranscript('3867bbbb-cccc-4ddd-8eee-ffffffff3867', [JSON.stringify({ type: 'user', content: CLASSIFIER_NOTICE_TEXT })], out => {
    assert.ok(!out.includes(START), `a notice-only transcript must not produce a summary block:\n${out}`);
    assert.ok(!out.includes('safety classifier'), `classifier notice must not be persisted:\n${out}`);
  });
}

function testDropsMultilineClassifierNotice() {
  const wrapped = CLASSIFIER_NOTICE_TEXT.replace('safety classifier', 'safety\nclassifier');
  withTranscript('3867eeee-ffff-4aaa-8bbb-cccccccc3867', [
    JSON.stringify({ type: 'user', content: 'Refactor the config loader' }),
    JSON.stringify({ type: 'user', content: wrapped }),
  ], out => {
    assert.ok(out.includes('- Refactor the config loader'), `expected the real user task in:\n${out}`);
    assert.ok(!/safety\s+classifier/.test(out), `wrapped notice must not be summarized:\n${out}`);
  });
}

function testKeepsMessageQuotingNotice() {
  const userText = 'Why did I see "Your response above was stopped by a safety classifier" earlier?';
  withTranscript('3867cccc-dddd-4eee-8fff-aaaaaaaa3867', [JSON.stringify({ type: 'user', content: userText })], out => {
    assert.ok(out.includes(userText), `a real question about the notice must be kept:\n${out}`);
  });
}

// After /compact or auto-compaction, Claude Code writes its summary of the
// earlier conversation as a `type: "user"` entry marked isCompactSummary.
function testDropsCompactionSummary() {
  const compactSummary = 'This session is being continued from a previous conversation that ran out of context. '
    + 'The conversation is summarized below:\nAnalysis: the user asked to fix the login redirect.';
  withTranscript('c0c0aaaa-bbbb-4ccc-8ddd-eeeeeeeec0c0', [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the login redirect' } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }),
    JSON.stringify({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: compactSummary } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Add a regression test' } }),
  ], out => {
    assert.ok(out.includes('- Fix the login redirect') && out.includes('- Add a regression test'), `expected real user asks in:\n${out}`);
    assert.ok(!out.includes('being continued from a previous conversation'), `compaction summary must not be a task:\n${out}`);
    assert.ok(out.includes('- Total user messages: 2'), `compaction summary must not be counted:\n${out}`);
  });
}

function testKeepsMessageQuotingCompactionText() {
  const userText = 'Why does my session start with "This session is being continued from a previous conversation"?';
  withTranscript('c0c0dddd-eeee-4fff-8aaa-bbbbbbbbc0c0', [JSON.stringify({ type: 'user', message: { role: 'user', content: userText } })], out => {
    assert.ok(out.includes(userText), `a real question about the compaction text must be kept:\n${out}`);
  });
}

function appendTask({ home, transcript, sessionFile }, task) {
  fs.appendFileSync(transcript, JSON.stringify({ type: 'user', content: task }) + '\n');
  const result = runHook(home, transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
  assert.strictEqual(result.status, 0, result.stderr);
  return fs.readFileSync(sessionFile, 'utf8');
}

function startContext(home) {
  const result = spawnSync(process.execPath, [path.join(path.dirname(script), 'session-start.js')], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }),
    env: {
      ...isolatedHomeEnv(home),
      CLV2_HOMUNCULUS_DIR: path.resolve(home, 'homunculus'),
      ECC_SESSION_ID: '', CLAUDE_SESSION_ID: '',
      ECC_SESSION_START_CONTEXT: 'true', ECC_SESSION_START_MAX_CHARS: '8000'
    },
    encoding: 'utf8', timeout: 10000,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

function testNewerBlankSession() {
  const task = 'Confirm the delivery dates without changing the order';
  const turns = [task, 'Record outstanding questions'].map(content => JSON.stringify({ type: 'user', content }));
  withTranscript('a0000000-aaaa-4aaa-8aaa-000000000001', turns, (saved, { home, sessionFile }) => {
    const id = 'b0000000-bbbb-4bbb-8bbb-000000000002';
    const result = runHook(home, path.join(home, id + '.jsonl'));
    assert.strictEqual(result.status, 0, result.stderr);
    const newer = sessionFileFor(home, id);
    const blank = fs.readFileSync(newer, 'utf8');
    const earlier = new Date(Date.now() - 60000);
    fs.utimesSync(sessionFile, earlier, earlier);
    const context = startContext(home);
    assert.ok(context.includes(task), 'an untouched newer template hid the previous handoff');
    assert.ok(context.includes('HISTORICAL REFERENCE ONLY'));
    assert.ok(!context.includes('[Session context goes here]'));

    // A manually edited file may be intentional. Do not look past it.
    fs.writeFileSync(newer, blank.replace('### Notes for Next Session\n-', '### Notes for Next Session\n- Hold'));
    assert.ok(!startContext(home).includes(task));

    // The path could have been reused by a different repository.
    fs.writeFileSync(newer, blank.replace(/\r?\n/g, '\r\n'));
    assert.ok(startContext(home).includes(task));
    const changedRepo = saved.replace(/^\*\*Repo:\*\*.*$/gm, '')
      .replace('\n---\n', '\n**Repo:** /unrelated-repo/.git\n---\n');
    fs.writeFileSync(sessionFile, changedRepo);
    fs.utimesSync(sessionFile, earlier, earlier);
    assert.ok(!startContext(home).includes(task));

    // No weaker legacy project-name fallback after an exact match.
    const legacy = saved.replace(/^\*\*(?:Worktree|Repo):\*\*.*$/gm, '');
    fs.writeFileSync(sessionFile, legacy);
    fs.utimesSync(sessionFile, earlier, earlier);
    assert.ok(!startContext(home).includes(task));

    // A note quoting another session's metadata is not a worktree match.
    const quoted = saved.match(/^\*\*(?:Worktree|Repo):\*\*.*$/gm).join('\n');
    fs.writeFileSync(sessionFile, legacy + '\n' + quoted + '\n');
    fs.utimesSync(sessionFile, earlier, earlier);
    assert.ok(!startContext(home).includes(task), 'a note supplied the missing worktree');
  });
}

function testQuotedPlaceholder() {
  withTranscript('f011aaaa-bbbb-4ccc-8ddd-eeeeeeeee111', [], (template, session) => {
    const placeholder = '[Session context goes here]';
    const note = `- Keep "${placeholder}" in the docs`;
    assert.ok(!startContext(session.home).includes('--- BEGIN PRIOR-SESSION SUMMARY ---'));

    const quoted = `Explain "${placeholder}" in the guide`;
    for (const state of [placeholder, quoted]) {
      const edited = template
        .replace(placeholder, state)
        .replace('### Notes for Next Session\n-', `### Notes for Next Session\n${note}`);
      fs.writeFileSync(session.sessionFile, edited);
      const saved = appendTask(session, 'Update the guide');
      assert.ok(saved.includes(note));
      if (state === quoted) assert.ok(saved.includes(quoted));
      assert.strictEqual(countOccurrences(saved, placeholder), state === quoted ? 2 : 1);
      const context = startContext(session.home);
      assert.ok(context.includes('--- BEGIN PRIOR-SESSION SUMMARY ---'));
      assert.ok(context.includes('Update the guide'));
      assert.ok(context.includes(note));
    }
  });
}

function testLegacySummaryHeading() {
  withTranscript('f011aaaa-bbbb-4ccc-8ddd-eeeeeeeee222', [], (template, session) => {
    const legacy = template.replace(/## Current State[\s\S]*/, '## Session Summary ##\r\n\r\n- Old task\r\n');
    fs.writeFileSync(session.sessionFile, legacy);
    const saved = appendTask(session, 'Refresh the guide');
    assert.ok(saved.includes(START) && saved.includes('Refresh the guide') && saved.includes(END));
    assert.ok(!saved.includes('Old task'));
  });
}

function testLegacySummaryPreservesSections() {
  withTranscript('f011aaaa-bbbb-4ccc-8ddd-eeeeeeeee333', [], (template, session) => {
    const summary = [
      '## Session Summary', '', '### Tasks', '- Old task', '',
      '### Files Modified', '- old.js', '', '### Tools Used', 'OldTool', '',
      '---', '### Stats', '- Total user messages: 5', '', ''
    ].join('\r\n');
    const edit = { type: 'tool_use', tool_name: 'Edit', tool_input: { file_path: 'updated.js' } };
    const custom = '### Custom\r\n- Preserve this note\r\n';
    const notes = '### Notes for Next Session\r\n- Keep $& verbatim\r\n\r\n### Context to Load\r\n```\r\nsrc/invoice.js\r\n```\r\n';
    const handoff = `## Handoff\r\n- Check totals\r\n\r\n${notes}`;
    const compaction = '---\r\n**[Compaction at 09:30]**\r\n\r\nKeep this record\r\n';
    const customTasks = `### Tasks for Tomorrow\r\n- Check totals\r\n\r\n${notes}`;
    for (const tail of [custom, customTasks, handoff, notes, compaction]) {
      fs.writeFileSync(session.transcript, JSON.stringify(edit) + '\n');
      const legacy = template.replace(/## Current State[\s\S]*/, () => summary + tail);
      fs.writeFileSync(session.sessionFile, legacy);
      for (const task of ['Check invoices', 'Update the guide']) {
        const saved = appendTask(session, task);
        assert.ok(saved.includes(`- ${task}`));
        assert.ok(saved.includes('- updated.js') && saved.includes('### Tools Used\nEdit'));
        assert.doesNotMatch(saved, /Old task|old\.js|OldTool|Total user messages: 5/);
        const lines = saved.split(/\r?\n/);
        for (const title of ['### Tasks', '### Files Modified', '### Tools Used', '### Stats']) {
          assert.strictEqual(lines.filter(line => line === title).length, 1, title);
        }
        assert.strictEqual(countOccurrences(saved, END), 1);
        assert.strictEqual(saved.slice(saved.indexOf(END) + END.length).trimStart(), tail);
      }
    }
  });
}

function testFirstSummaryPreservesEdits() {
  withTranscript('c0c0aaaa-bbbb-4ccc-8ddd-eeeeeeeef111', [], (template, session) => {
    assert.ok(template.includes('[Session context goes here]'));
    const edited = template
      .replace('## Current State', '## Current State (draft)')
      .replace('[Session context goes here]', 'Billing [Session context goes here]')
      .replace('### Completed\n- [ ]', '### Completed\n- [x] Updated schema')
      .replace('### Notes for Next Session\n-', '### Notes for Next Session\n- Resume migration')
      .replace('[relevant files]', 'src/invoice.js');
    fs.writeFileSync(session.sessionFile, edited);

    for (const task of ['Add a billing test', 'Check the invoice total']) {
      const out = appendTask(session, task);
      assert.ok(out.includes(`- ${task}`));
      assert.ok(!out.includes('[Session context goes here]'));
      const saved = out.slice(out.indexOf(END));
      assert.ok(saved.includes('## Current State (draft)'));
      assert.ok(saved.includes('Billing'));
      assert.ok(saved.includes('\n### Completed\n- [x] Updated schema'));
      assert.ok(saved.includes('- Resume migration'));
      assert.ok(saved.includes('src/invoice.js'));
      assert.strictEqual(countOccurrences(out, '### Notes for Next Session'), 1);
      assert.strictEqual(countOccurrences(out, START), 1);
      assert.strictEqual(countOccurrences(out, END), 1);
    }
  });
}

function runTranscriptTests() {
  const results = [
    test('stores the full transcript identity in the session header', testStoresTranscriptIdentity),
    test('skips leading IDE context before filtering and truncating tasks', testSkipsLeadingIdeContext),
    test('keeps quoted and incomplete IDE tags in tasks', testKeepsLiteralIdeTags),
    test('drops safety-classifier notices from summary tasks', testDropsClassifierNotice),
    test('drops the longer classifier notice from summary tasks', testDropsLongClassifierNotice),
    test('drops a classifier notice wrapped across lines', testDropsMultilineClassifierNotice),
    test('writes no summary for a transcript holding only a classifier notice', testNoticeOnlyTranscript),
    test('keeps a user message that only mentions the classifier notice', testKeepsMessageQuotingNotice),
    test('drops the compaction summary Claude Code records as a user entry', testDropsCompactionSummary),
    test('keeps a user message that quotes the compaction summary text', testKeepsMessageQuotingCompactionText),
    test('refreshes a legacy summary with closing heading hashes', testLegacySummaryHeading),
    test('preserves handoff sections and notes after a legacy summary', testLegacySummaryPreservesSections),
    test('skips only untouched newer templates within the same worktree', testNewerBlankSession),
    test('loads summaries when a note quotes the template placeholder', testQuotedPlaceholder),
    test('preserves edits to the empty template across the first and later summaries', testFirstSummaryPreservesEdits),
  ];
  const passed = results.filter(Boolean).length;
  return { passed, failed: results.length - passed };
}

function runTests() {
  console.log('\n=== Testing session-end.js ===\n');

  let passed = 0;
  let failed = 0;

  // Regression: a user message containing $-sequences ($&, $$, $`, $') must be
  // written verbatim into the rewritten summary block. The block is fed to
  // String.prototype.replace as the replacement argument, where those sequences
  // are special — without escaping/a function replacer they corrupt the summary
  // (e.g. $& injects the entire matched old block, duplicating the markers).
  (test('preserves $-sequences in user messages when rewriting the summary block', () => {
    // Isolate HOME so getSessionsDir() resolves under a temp dir.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const sessionsDir = path.join(home, '.claude', 'session-data');
      fs.mkdirSync(sessionsDir, { recursive: true });

      // shortId is derived from the transcript filename UUID (last 8 chars).
      const uuid = 'abcdef12-3456-7890-abcd-ef0123456789';
      const shortId = sanitizeSessionId(uuid.slice(-8).toLowerCase());
      const today = getDateString();
      const sessionFile = path.join(sessionsDir, `${today}-${shortId}-session.tmp`);

      // Pre-seed a session file that already has summary markers, so the
      // idempotent rewrite path runs .replace() with the new summary block.
      fs.writeFileSync(
        sessionFile,
        `# Session: ${today}\n**Date:** ${today}\n---\n${START}\n## Session Summary\n\n### Tasks\n- old task\n${END}\n`
      );

      // Transcript whose user message contains replacement-special $-sequences.
      const userText = 'release $& fallback $$ done';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(
        transcript,
        [
          JSON.stringify({ type: 'user', message: { role: 'user', content: userText } }),
          JSON.stringify({ type: 'tool_use', tool_name: 'Edit', tool_input: { file_path: '/src/release.js' } }),
        ].join('\n') + '\n'
      );

      const res = spawnSync('node', [script], {
        encoding: 'utf8',
        input: JSON.stringify({ transcript_path: transcript }),
        env: { ...isolatedHomeEnv(home), CLAUDE_SESSION_ID: '' },
        timeout: 10000,
      });
      assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);

      const out = fs.readFileSync(sessionFile, 'utf8');
      // User text must survive verbatim (no $&/$$ interpretation).
      assert.ok(out.includes(`- ${userText}`), `expected verbatim user text in:\n${out}`);
      // Exactly one marker pair — a $& bug re-injects the matched block, duplicating markers.
      assert.strictEqual(countOccurrences(out, START), 1, `START marker should appear once:\n${out}`);
      assert.strictEqual(countOccurrences(out, END), 1, `END marker should appear once:\n${out}`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  // Regression (#4498): a Stop with no new LLM summary used to replace the
  // whole summary block, erasing the pre-compact LLM summary after one
  // response. The stored text and its tag must survive repeated Stops while
  // the mechanical task list below the tag keeps refreshing.
  (test('keeps the stored LLM summary across Stops with no new summary', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = '4498aaaa-bbbb-4ccc-8ddd-eeeeeeee4498';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Fix the login bug' }) + '\n');

      const sessionFile = sessionFileFor(home, uuid);
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      const today = getDateString();
      fs.writeFileSync(
        sessionFile,
        `# Session: ${today}\n**Date:** ${today}\n---\n${START}\n- LLM-WRITTEN decision\n<!-- LLM_SUMMARY:pre-compact:10:30 -->\n${END}\n`
      );

      for (let stop = 0; stop < 2; stop++) {
        if (stop === 1) {
          fs.appendFileSync(transcript, JSON.stringify({ type: 'user', content: 'Verify the refreshed task list' }) + '\n');
        }
        const res = runHook(home, transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
        assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);
        const out = fs.readFileSync(sessionFile, 'utf8');
        assert.strictEqual(countOccurrences(out, 'LLM-WRITTEN decision'), 1, `LLM summary should survive Stop ${stop + 1}:\n${out}`);
        assert.ok(out.includes('<!-- LLM_SUMMARY:pre-compact:10:30 -->'), `tag should be kept:\n${out}`);
        assert.ok(out.includes('- Fix the login bug'), `mechanical tasks should refresh:\n${out}`);
        if (stop === 1) assert.ok(out.includes('- Verify the refreshed task list'), out);
        assert.strictEqual(countOccurrences(out, START), 1, `START marker should appear once:\n${out}`);
        assert.strictEqual(countOccurrences(out, END), 1, `END marker should appear once:\n${out}`);
      }

      const bin = path.join(home, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\ncat >/dev/null\necho "- PERIODIC decision"\n', { mode: 0o755 });
      const periodic = runHook(home, transcript, {
        ECC_LLM_SUMMARY_INTERVAL: '1', ECC_SKIP_LLM_SUMMARY: '', PATH: `${bin}:${process.env.PATH}`
      });
      assert.strictEqual(periodic.status, 0, periodic.stderr);
      let out = fs.readFileSync(sessionFile, 'utf8');
      assert.ok(out.includes('- PERIODIC decision\n<!-- LLM_SUMMARY:session-end -->'), out);
      assert.ok(!out.includes('LLM-WRITTEN decision'), 'a new summary replaces the old one');
      const preserved = runHook(home, transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
      assert.strictEqual(preserved.status, 0, preserved.stderr);
      out = fs.readFileSync(sessionFile, 'utf8');
      assert.strictEqual(countOccurrences(out, '- PERIODIC decision'), 1, out);
      assert.ok(out.includes('- Verify the refreshed task list'), out);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('does not extract an LLM tag from notes beyond the first summary block', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = '4498bbbb-cccc-4ddd-8eee-eeeeeeee4498';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Keep the notes once' }) + '\n');
      const sessionFile = sessionFileFor(home, uuid);
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      const note = '### Notes for Next Session\n- Example tag follows\n<!-- LLM_SUMMARY:pre-compact:10:30 -->';
      fs.writeFileSync(sessionFile, `# Session: notes\n**Date:** ${getDateString()}\n---\n${START}\nUntagged summary\n${END}\n${note}\n${END}\n`);

      const res = runHook(home, transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
      assert.strictEqual(res.status, 0, res.stderr);
      const out = fs.readFileSync(sessionFile, 'utf8');
      assert.strictEqual(countOccurrences(out, note), 1, out);
      assert.ok(out.includes('- Keep the notes once'), out);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('keeps refreshed tasks visible when a retained summary exceeds the startup budget', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = '4498cccc-dddd-4eee-8fff-ffffffff4498';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Keep the newest task visible' }) + '\n');
      const sessionFile = sessionFileFor(home, uuid);
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      const longSummary = `- ${Array(500).fill('Retain this decision.').join(' ')}`;
      fs.writeFileSync(sessionFile, `# Session: long\n**Date:** ${getDateString()}\n---\n${START}\n${longSummary}\n<!-- LLM_SUMMARY:pre-compact:10:30 -->\n${END}\n`);

      const res = runHook(home, transcript, { ECC_SKIP_LLM_SUMMARY: '1' });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.ok(fs.readFileSync(sessionFile, 'utf8').includes(longSummary), 'the saved summary remains intact');
      const context = startContext(home);
      assert.ok(context.includes('- Keep the newest task visible'), context);
      assert.ok(context.includes('[SessionStart truncated context.'), context);
      assert.ok(context.length <= 8000, String(context.length));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('writes a session for a multi-message transcript', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = '11111111-2222-4333-8444-555555555555';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(
        transcript,
        [
          JSON.stringify({ type: 'user', content: 'Investigate the failing hook' }),
          JSON.stringify({ type: 'user', content: 'Add regression coverage' }),
        ].join('\n') + '\n'
      );

      const res = runHook(home, transcript);
      assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);

      const sessionFile = sessionFileFor(home, uuid);
      const out = fs.readFileSync(sessionFile, 'utf8');
      assert.ok(out.includes(START), 'Should include the generated summary start marker');
      assert.ok(out.includes(END), 'Should include the generated summary end marker');
      assert.ok(out.includes('**Last Updated:**'), 'Should include session metadata');
      assert.ok(out.includes('Add regression coverage'), 'Should include the latest user task');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  const transcriptResults = runTranscriptTests();
  passed += transcriptResults.passed;
  failed += transcriptResults.failed;

  (test('writes a session for one user message with tool activity', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(
        transcript,
        [
          JSON.stringify({ type: 'user', content: 'Fix the configuration' }),
          JSON.stringify({ type: 'tool_use', tool_name: 'Edit', tool_input: { file_path: '/src/config.js' } }),
        ].join('\n') + '\n'
      );

      const res = runHook(home, transcript);
      assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);
      assert.ok(fs.existsSync(sessionFileFor(home, uuid)), 'Tool activity should make the session eligible');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('writes a session for a normal one-message prompt without tool activity', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = '12345678-1234-4234-8234-123456789abc';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Print the current version' }) + '\n');

      const res = runHook(home, transcript);
      assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);
      assert.ok(fs.existsSync(sessionFileFor(home, uuid)), 'A normal short user session should remain resumable');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('skips a one-message summarizer-style transcript without prompt matching', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = 'fedcba98-7654-4321-8765-fedcba987654';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(
        transcript,
        [
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'Summarize the supplied conversation as concise markdown.' } }),
          JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: '## Summary\nThe hook behavior was reviewed.' } }),
        ].join('\n') + '\n'
      );

      const res = runHook(home, transcript, { ECC_LLM_SUMMARY_SUBPROCESS: '1' });
      assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);
      assert.ok(!fs.existsSync(sessionFileFor(home, uuid)), 'Summarizer subprocess should not create a session file');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('does not rewrite an existing session for a rejected transcript', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const uuid = '99999999-8888-4777-8666-555555555555';
      const transcript = path.join(home, `${uuid}.jsonl`);
      const sessionFile = sessionFileFor(home, uuid);
      const original = '# Session: preserved\n**Last Updated:** 09:00\n\n---\n\nUser-authored context\n';
      const originalTime = new Date('2026-01-02T03:04:05.000Z');

      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      fs.writeFileSync(sessionFile, original);
      fs.utimesSync(sessionFile, originalTime, originalTime);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Internal summary request' }) + '\n');

      const res = runHook(home, transcript, { ECC_LLM_SUMMARY_SUBPROCESS: '1' });
      assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);
      assert.strictEqual(fs.readFileSync(sessionFile, 'utf8'), original, 'Internal summarizer should not change existing content');
      assert.strictEqual(fs.statSync(sessionFile).mtimeMs, originalTime.getTime(), 'Internal summarizer should not advance mtime');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('keeps fallback behavior when transcript metadata is malformed', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-end-'));
    try {
      const res = spawnSync('node', [script], {
        encoding: 'utf8',
        input: '{not-json',
        env: { ...isolatedHomeEnv(home), CLAUDE_SESSION_ID: 'fallback-session-12345678', CLAUDE_TRANSCRIPT_PATH: '' },
        timeout: 10000,
      });
      assert.strictEqual(res.status || 0, 0, `hook exited ${res.status}: ${res.stderr}`);

      const sessionsDir = path.join(home, '.claude', 'session-data');
      assert.strictEqual(fs.readdirSync(sessionsDir).filter(name => name.endsWith('-session.tmp')).length, 1, 'Fallback should still create the placeholder session');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  (test('persists mechanical resume state when the LLM budget is exhausted', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-budget-'));
    try {
      const uuid = '12345678-1234-4234-8234-123456789abc';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Keep this task resumable' }) + '\n');
      const bin = path.join(home, 'empty-bin');
      fs.mkdirSync(bin);
      const res = runHook(home, transcript, {
        ECC_LLM_SUMMARY_INTERVAL: '1', ECC_HOOK_DEADLINE_MS: '1',
        ECC_SKIP_LLM_SUMMARY: '', ECC_LLM_SUMMARY_SUBPROCESS: '', PATH: bin
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stderr, /LLM summary skipped.*insufficient lifecycle time budget/);
      assert.doesNotMatch(res.stderr, /LLM summary failed/);
      assert.match(fs.readFileSync(sessionFileFor(home, uuid), 'utf8'), /Keep this task resumable/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  for (const model of ['unknown-model', 'claude-opus-4-5[1m]']) {
  (test(`native compact budget triggers a timely summary for ${model}`, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-context-budget-'));
    try {
      const uuid = '12345678-1234-4234-8234-123456789abc';
      const transcript = path.join(home, `${uuid}.jsonl`);
      fs.writeFileSync(transcript, [
        JSON.stringify({ type: 'user', content: 'Preserve this task before native compaction' }),
        JSON.stringify({ type: 'assistant', message: { model, content: [], usage: { input_tokens: 330000 } } })
      ].join('\n') + '\n');
      const res = runHook(home, transcript, {
        ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
        ECC_LLM_SUMMARY_INTERVAL: '50', ECC_LLM_SUMMARY_CONTEXT_THRESHOLD: '20',
        ECC_HOOK_DEADLINE_MS: '1', ECC_SKIP_LLM_SUMMARY: '', ECC_LLM_SUMMARY_SUBPROCESS: ''
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stderr, /LLM summary triggered.*summary budget: 18%/);
      assert.match(res.stderr, /LLM summary skipped.*insufficient lifecycle time budget/);
      assert.match(fs.readFileSync(sessionFileFor(home, uuid), 'utf8'), /Preserve this task before native compaction/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);
  }

  for (const nativeBudget of ['200000tokens', '200000.5', '9007199254740992']) {
    (test(`invalid native budget ${nativeBudget} does not trigger a summary from inferred capacity`, () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-invalid-budget-'));
      try {
        const uuid = '12345678-1234-4234-8234-123456789abc';
        const transcript = path.join(home, `${uuid}.jsonl`);
        fs.writeFileSync(transcript, [
          JSON.stringify({ type: 'user', content: 'Retain mechanical resume state with an invalid budget' }),
          JSON.stringify({ type: 'assistant', message: { model: 'unknown-model', content: [], usage: { input_tokens: 180000 } } }),
        ].join('\n') + '\n');
        const res = runHook(home, transcript, {
          ECC_CONTEXT_WINDOW_TOKENS: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: nativeBudget,
          ECC_LLM_SUMMARY_INTERVAL: '50', ECC_LLM_SUMMARY_CONTEXT_THRESHOLD: '20',
          ECC_HOOK_DEADLINE_MS: '1', ECC_SKIP_LLM_SUMMARY: '', ECC_LLM_SUMMARY_SUBPROCESS: '',
        });
        assert.strictEqual(res.status, 0, res.stderr);
        assert.doesNotMatch(res.stderr, /LLM summary triggered/);
        assert.match(fs.readFileSync(sessionFileFor(home, uuid), 'utf8'), /Retain mechanical resume state with an invalid budget/);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }) ? passed++ : failed++);
  }

  (test('logs an explicit LLM disable as skipped and persists mechanical resume state', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-skip-'));
    try {
      const uuid = '12345678-1234-4234-8234-123456789abc';
      const transcript = path.join(home, `${uuid}.jsonl`);
      const bin = path.join(home, 'empty-bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Save context with LLM disabled' }) + '\n');
      const res = runHook(home, transcript, {
        ECC_LLM_SUMMARY_INTERVAL: '1', ECC_SKIP_LLM_SUMMARY: '1',
        ECC_LLM_SUMMARY_SUBPROCESS: '', PATH: bin
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stderr, /LLM summary skipped.*ECC_SKIP_LLM_SUMMARY/);
      assert.doesNotMatch(res.stderr, /LLM summary failed/);
      assert.match(fs.readFileSync(sessionFileFor(home, uuid), 'utf8'), /Save context with LLM disabled/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }) ? passed++ : failed++);

  for (const inherited of ['', String(Date.now() + 300000), '1']) {
    (test(`direct legacy runner bounds the deadline ${inherited || '(unset)'}`, () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-runner-budget-'));
      try {
        const relative = 'legacy.js';
        fs.writeFileSync(path.join(home, relative), "process.stdout.write(JSON.stringify({deadline:Number(process.env.ECC_HOOK_DEADLINE_MS),now:Date.now()}));\n");
        const runner = path.resolve(__dirname, '../../scripts/hooks/run-with-flags.js');
        const res = spawnSync(process.execPath, [runner, 'session:stop:session-end', relative, 'standard'], {
          input: '{}', encoding: 'utf8', timeout: 5000,
          env: {
            ...isolatedHomeEnv(home), CLAUDE_PLUGIN_ROOT: home,
            ECC_HOOK_PROFILE: 'standard', ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0', ECC_HOOKS_ENABLED: 'true',
            ECC_HOOK_DEADLINE_MS: inherited
          }
        });
        assert.strictEqual(res.status, 0, res.stderr);
        if (inherited === '1') {
          assert.strictEqual(res.stdout, '');
          assert.match(res.stderr, /time budget exhausted/);
        } else {
          const result = JSON.parse(res.stdout);
          assert.ok(result.deadline > result.now);
          assert.ok(result.deadline - result.now <= 30000, 'Inherited far-future deadlines must not extend the runner budget');
        }
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }) ? passed++ : failed++);
  }

  // A local stand-in exercises the actual bootstrap -> runner -> Stop hook ->
  // child timeout chain without invoking Claude or using authentication.
  if (process.platform !== 'win32') {
    (test('times out a slow summarizer across a calendar-day rollover and saves fallback', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-session-budget-'));
      try {
        const uuid = '12345678-1234-4234-8234-123456789abc';
        const transcript = path.join(home, `${uuid}.jsonl`);
        const bin = path.join(home, 'bin');
        const started = path.join(home, 'started');
        const calendarAfter = path.join(home, 'calendar-after');
        const calendarPreload = path.join(home, 'calendar.cjs');
        const summarizer = path.join(home, 'summarizer.cjs');
        const sessionDate = '2000-01-01';
        const nextDate = '2000-01-02';
        const utils = path.resolve(__dirname, '../../scripts/lib/utils.js');
        fs.mkdirSync(bin);
        // Only the calendar helper changes. Date.now and the actual lifecycle
        // deadline stay real while the summarizer crosses into the next day.
        fs.writeFileSync(calendarPreload, [
          "const fs = require('node:fs');",
          'require(process.env.ECC_SESSION_TEST_UTILS).getDateString = () =>',
          '  fs.existsSync(process.env.ECC_SESSION_TEST_STARTED)',
          '    ? process.env.ECC_SESSION_TEST_NEXT_DATE : process.env.ECC_SESSION_TEST_DATE;',
          ''
        ].join('\n'));
        fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Persist after a slow summary' }) + '\n');
        fs.writeFileSync(summarizer, [
          "const fs = require('node:fs');",
          "fs.writeFileSync(process.env.ECC_SESSION_TEST_STARTED, 'started');",
          'fs.writeFileSync(process.env.ECC_SESSION_TEST_CALENDAR_AFTER,',
          '  require(process.env.ECC_SESSION_TEST_UTILS).getDateString());',
          "setTimeout(() => console.log('late summary'), 5000);",
          ''
        ].join('\n'));
        fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexec "$ECC_SESSION_TEST_NODE" "$ECC_SESSION_TEST_SUMMARIZER"\n', { mode: 0o755 });
        const root = path.resolve(__dirname, '../..');
        const bootstrap = path.join(root, 'scripts/hooks/lifecycle-hook-bootstrap.js');
        const res = spawnSync(process.execPath, [bootstrap, 'session:stop:session-end', 'scripts/hooks/session-end.js', 'minimal,standard,strict', '2500'], {
          encoding: 'utf8', input: JSON.stringify({ transcript_path: transcript }),
          env: {
            ...isolatedHomeEnv(home), PATH: bin,
            NODE_OPTIONS: `--require ${JSON.stringify(calendarPreload)}`,
            ECC_SESSION_TEST_NODE: process.execPath,
            ECC_SESSION_TEST_SUMMARIZER: summarizer,
            ECC_SESSION_TEST_UTILS: utils,
            ECC_SESSION_TEST_STARTED: started,
            ECC_SESSION_TEST_CALENDAR_AFTER: calendarAfter,
            ECC_SESSION_TEST_DATE: sessionDate,
            ECC_SESSION_TEST_NEXT_DATE: nextDate,
            CLAUDE_PLUGIN_ROOT: root, ECC_HOOK_PROFILE: 'standard',
            ECC_LLM_SUMMARY_INTERVAL: '1', ECC_SKIP_LLM_SUMMARY: '',
            ECC_LLM_SUMMARY_SUBPROCESS: '', ECC_HOOK_DEADLINE_MS: '1',
            ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0', ECC_HOOKS_ENABLED: 'true'
          },
          timeout: 7000
        });
        assert.strictEqual(res.status, 0, res.stderr);
        assert.ok(fs.existsSync(started), 'Fresh bootstrap must replace an inherited expired deadline');
        assert.strictEqual(fs.readFileSync(calendarAfter, 'utf8'), nextDate, 'The summarizer must advance the fixture calendar');
        assert.match(res.stderr, /LLM summary failed; falling back/);
        assert.doesNotMatch(res.stderr, /lifecycle runner failed/);
        const saved = fs.readFileSync(sessionFileFor(home, uuid, sessionDate), 'utf8');
        assert.match(saved, /Persist after a slow summary/);
        assert.ok(saved.includes(`**Date:** ${sessionDate}`), 'Resume metadata must retain the date captured before summarization');
        assert.ok(!fs.existsSync(sessionFileFor(home, uuid, nextDate)), 'Rollover must not create a second session file');
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }) ? passed++ : failed++);
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
