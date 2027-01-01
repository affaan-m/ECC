'use strict';
/**
 * Tests for scripts/hooks/pre-compact.js — worktree-aware active-session
 * selection. The sessions dir is shared across projects/worktrees, so the
 * hook must annotate the CURRENT worktree's session, not whichever file is
 * newest by mtime. selectActiveSessionPath takes an injectable reader so the
 * selection logic is tested without touching the filesystem.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { selectActiveSessionPath, findOwnSessionPath } = require('../../scripts/hooks/pre-compact');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    ${err.message}`);
    return false;
  }
}

// Reader built from a path -> content map (returns null for unknown/unreadable).
function reader(map) {
  return (p) => (Object.prototype.hasOwnProperty.call(map, p) ? map[p] : null);
}

const A = '/ecc-pre-compact-test/work/projA';
const B = '/ecc-pre-compact-test/work/projB';

if (test('selects the session matching the current worktree, not the newest', () => {
  const sessions = [
    { path: '/sessions/newest-session.tmp' }, // newest, different worktree
    { path: '/sessions/older-session.tmp' },  // older, our worktree
  ];
  const map = {
    '/sessions/newest-session.tmp': `**Project:** projB\n**Worktree:** ${B}\n`,
    '/sessions/older-session.tmp': `**Project:** projA\n**Worktree:** ${A}\n`,
  };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), '/sessions/older-session.tmp');
})) passed++; else failed++;

if (test('returns null when no session matches the current worktree (no foreign write)', () => {
  const sessions = [{ path: '/sessions/b-session.tmp' }];
  const map = { '/sessions/b-session.tmp': `**Project:** projB\n**Worktree:** ${B}\n` };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), null);
})) passed++; else failed++;

if (test('falls back to a legacy session (no Worktree header) with matching project name', () => {
  const sessions = [{ path: '/sessions/legacy-session.tmp' }];
  const map = { '/sessions/legacy-session.tmp': '**Project:** projA\n' };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), '/sessions/legacy-session.tmp');
})) passed++; else failed++;

if (test('does not project-match a session that has an explicit non-matching Worktree', () => {
  const sessions = [{ path: '/sessions/x-session.tmp' }];
  const map = { '/sessions/x-session.tmp': `**Project:** projA\n**Worktree:** ${B}\n` };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), null);
})) passed++; else failed++;

if (test('does not project-match a session whose Worktree header is present but blank', () => {
  // A blank/whitespace Worktree header is NOT a legacy session, so it must not
  // fall back to project-name matching and attach to a foreign session.
  const sessions = [{ path: '/sessions/blank-session.tmp' }];
  const map = { '/sessions/blank-session.tmp': '**Project:** projA\n**Worktree:**   \n' };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), null);
})) passed++; else failed++;

if (test('does not project-match a session whose Worktree header has no value and no space', () => {
  // Same as above but the header is bare `**Worktree:**\n` (no trailing space) —
  // (.+) would have missed this; (.*) registers it as a present-but-empty header.
  const sessions = [{ path: '/sessions/blank-header.tmp' }];
  const map = { '/sessions/blank-header.tmp': '**Project:** projA\n**Worktree:**\n' };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), null);
})) passed++; else failed++;

if (test('worktree match wins over a newer session AND over a legacy project match', () => {
  const sessions = [
    { path: '/sessions/legacy-session.tmp' }, // newest, legacy, same project
    { path: '/sessions/wt-session.tmp' },     // older, exact worktree
  ];
  const map = {
    '/sessions/legacy-session.tmp': '**Project:** projA\n',
    '/sessions/wt-session.tmp': `**Worktree:** ${A}\n`,
  };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), '/sessions/wt-session.tmp');
})) passed++; else failed++;

if (test('skips unreadable session files', () => {
  const sessions = [{ path: '/sessions/bad-session.tmp' }, { path: '/sessions/good-session.tmp' }];
  const map = { '/sessions/good-session.tmp': `**Worktree:** ${A}\n` };
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map)), '/sessions/good-session.tmp');
})) passed++; else failed++;

if (test('returns null for an empty session list', () => {
  assert.strictEqual(selectActiveSessionPath([], A, 'projA', reader({})), null);
})) passed++; else failed++;

if (test('does not use a legacy suffix match from another worktree', () => {
  const transcript = path.join(A, '11111111-1111-4111-8111-1111aaaaaaaa.jsonl');
  const foreign = '/sessions/2026-01-01-aaaaaaaa-session.tmp';
  const sessions = [{ path: foreign }];
  const map = { [foreign]: `**Worktree:** ${B}\n` };
  assert.strictEqual(findOwnSessionPath(sessions, transcript, A, reader(map)), null);
})) passed++; else failed++;

if (test('uses full transcript identity even when the worktree changed', () => {
  const uuid = '11111111-1111-4111-8111-1111aaaaaaaa';
  const transcript = path.join(A, `${uuid}.jsonl`);
  const own = '/sessions/2026-01-01-bbbbbbbb-session.tmp';
  const sessions = [{ path: own }];
  const map = { [own]: `**Worktree:** ${B}\n**Transcript ID:** ${uuid.toUpperCase()}\n` };
  assert.strictEqual(findOwnSessionPath(sessions, transcript, A, reader(map)), own);
})) passed++; else failed++;

if (test('does not suffix-match a session with a different known transcript identity', () => {
  const transcript = path.join(A, '11111111-1111-4111-8111-1111aaaaaaaa.jsonl');
  const other = '/sessions/2026-01-01-aaaaaaaa-session.tmp';
  const sessions = [{ path: other }];
  const map = { [other]: `**Worktree:** ${A}\n**Transcript ID:** 22222222-2222-4222-8222-2222aaaaaaaa\n` };
  assert.strictEqual(findOwnSessionPath(sessions, transcript, A, reader(map)), null);
  assert.strictEqual(selectActiveSessionPath(sessions, A, 'projA', reader(map), transcript), null);
})) passed++; else failed++;

if (test('ignores a transcript identity quoted in a foreign session body', () => {
  const uuid = '11111111-1111-4111-8111-1111aaaaaaaa';
  const transcript = path.join(A, `${uuid}.jsonl`);
  const foreign = '/sessions/2026-01-01-bbbbbbbb-session.tmp';
  const sessions = [{ path: foreign }];
  const map = { [foreign]: `**Worktree:** ${B}\n---\n## Notes\n\`\`\`\n**Transcript ID:** ${uuid}\n\`\`\`\n` };
  assert.strictEqual(findOwnSessionPath(sessions, transcript, A, reader(map)), null);
})) passed++; else failed++;

// Runs the real hook (no LLM call) over session files listed oldest first, all
// for the same worktree, and returns the name of the one it annotated.
function annotatedSession(transcriptName, sessionNames) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-pre-compact-')));
  try {
    const sessionsDir = path.join(home, '.claude', 'session-data');
    fs.mkdirSync(sessionsDir, { recursive: true });
    sessionNames.forEach((name, i) => {
      const file = path.join(sessionsDir, name);
      fs.writeFileSync(file, `**Worktree:** ${home}\n`);
      fs.utimesSync(file, 1700000000 + i, 1700000000 + i);
    });
    const transcript = path.join(home, transcriptName);
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', content: 'Fix the login bug' }) + '\n');
    const res = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/hooks/pre-compact.js')], {
      cwd: home,
      input: JSON.stringify({ transcript_path: transcript }),
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, HOME: home, USERPROFILE: home, ECC_AGENT_DATA_HOME: path.join(home, '.claude'), ECC_SKIP_LLM_SUMMARY: '1' }
    });
    assert.strictEqual(res.status, 0, res.stderr);
    const annotated = sessionNames.filter(name => fs.readFileSync(path.join(sessionsDir, name), 'utf8').includes('Compaction occurred at'));
    assert.strictEqual(annotated.length, 1, `expected one annotated session, got: ${annotated}`);
    return annotated[0];
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const OWN_TRANSCRIPT = '11111111-1111-4111-8111-1111AAAAAAAA.jsonl';

if (test('annotates the compacting session, not a newer one in the same worktree', () => {
  assert.strictEqual(annotatedSession(OWN_TRANSCRIPT, [
    '2026-01-01-aaaaaaaa-session.tmp',
    '2026-01-02-aaaaaaaa-session.tmp',
    '2026-01-02-bbbbbbbb-session.tmp',
  ]), '2026-01-02-aaaaaaaa-session.tmp');
})) passed++; else failed++;

if (test('falls back to the worktree match when the compacting session has no file', () => {
  assert.strictEqual(annotatedSession(OWN_TRANSCRIPT, [
    '2026-01-02-bbbbbbbb-session.tmp',
    '2026-01-02-app-aaaaaaaa-session.tmp',
    '2026-01-02-cccccccc-session.tmp',
  ]), '2026-01-02-cccccccc-session.tmp');
})) passed++; else failed++;

if (test('falls back to the worktree match when the transcript name has no UUID', () => {
  assert.strictEqual(annotatedSession('transcript.jsonl', [
    '2026-01-02-aaaaaaaa-session.tmp',
    '2026-01-02-bbbbbbbb-session.tmp',
  ]), '2026-01-02-bbbbbbbb-session.tmp');
})) passed++; else failed++;

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
