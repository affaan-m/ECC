/**
 * Tests for scripts/lib/plan-canvas/sessions.js
 *
 * Run with: node tests/lib/plan-canvas-sessions.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  canonicalizeArtifactPath,
  createSessionStore,
  normalizeFeedbackItem,
  sessionKeyFor
} = require('../../scripts/lib/plan-canvas/sessions');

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

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-canvas-test-'));
  const artifact = path.join(dir, 'demo.plan.md');
  fs.writeFileSync(artifact, '# Plan\n');
  const store = createSessionStore({ stateDir: path.join(dir, 'state') });
  return { dir, artifact, store };
}

function runTests() {
  console.log('\n=== Testing plan-canvas sessions.js ===\n');

  let passed = 0;
  let failed = 0;
  const fixtures = [];

  console.log('Keys and normalization:');

  if (test('sessionKeyFor is a stable 12-char hex key', () => {
    const key = sessionKeyFor('/tmp/x.md');
    assert.match(key, /^[a-f0-9]{12}$/);
    assert.strictEqual(key, sessionKeyFor('/tmp/x.md'));
    assert.notStrictEqual(key, sessionKeyFor('/tmp/y.md'));
  })) passed++; else failed++;

  if (test('canonicalizeArtifactPath resolves relative paths', () => {
    const abs = canonicalizeArtifactPath('some-file.md');
    assert.ok(path.isAbsolute(abs));
  })) passed++; else failed++;

  if (test('normalizeFeedbackItem accepts chat, annotation, verdict', () => {
    assert.strictEqual(normalizeFeedbackItem({ kind: 'chat', text: 'hi' }, 1).kind, 'chat');
    const ann = normalizeFeedbackItem(
      { kind: 'annotation', text: 'fix', anchor: { selector: 'h2', tag: 'h2', snippet: 'Phase 2' } },
      2
    );
    assert.strictEqual(ann.anchor.selector, 'h2');
    const verdict = normalizeFeedbackItem({ kind: 'verdict', verdict: 'approve' }, 3);
    assert.strictEqual(verdict.verdict, 'approve');
  })) passed++; else failed++;

  if (test('normalizeFeedbackItem rejects malformed input', () => {
    assert.strictEqual(normalizeFeedbackItem(null, 1), null);
    assert.strictEqual(normalizeFeedbackItem({ kind: 'nope', text: 'x' }, 1), null);
    assert.strictEqual(normalizeFeedbackItem({ kind: 'chat', text: '' }, 1), null);
    assert.strictEqual(normalizeFeedbackItem({ kind: 'verdict', verdict: 'maybe' }, 1), null);
    assert.strictEqual(normalizeFeedbackItem({ kind: 'annotation', text: 'x' }, 1), null);
    assert.strictEqual(normalizeFeedbackItem({ kind: 'annotation', text: '', anchor: { selector: 'p' } }, 1), null);
  })) passed++; else failed++;

  console.log('\nOpen / reopen semantics:');

  if (test('open creates a session keyed by canonical path', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session, refused } = fx.store.open(fx.artifact);
    assert.strictEqual(refused, false);
    assert.strictEqual(session.status, 'open');
    assert.strictEqual(session.file, canonicalizeArtifactPath(fx.artifact));
    assert.strictEqual(fx.store.findByFile(fx.artifact).key, session.key);
  })) passed++; else failed++;

  if (test('user-ended sessions refuse a plain reopen but allow --reopen', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    fx.store.end(session.key, 'user');
    assert.strictEqual(fx.store.open(fx.artifact).refused, true);
    const forced = fx.store.open(fx.artifact, { reopen: true });
    assert.strictEqual(forced.refused, false);
    assert.strictEqual(forced.session.status, 'open');
  })) passed++; else failed++;

  if (test('agent-ended sessions reopen without a flag', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    fx.store.end(session.key, 'agent');
    assert.strictEqual(fx.store.open(fx.artifact).refused, false);
  })) passed++; else failed++;

  console.log('\nFeedback queue / deliver-and-drain:');

  if (test('queueFeedback filters bad items and mirrors chat', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    const result = fx.store.queueFeedback(session.key, [
      { kind: 'chat', text: 'hello agent' },
      { kind: 'bogus' },
      { kind: 'verdict', verdict: 'approve' }
    ]);
    assert.strictEqual(result.accepted.length, 2);
    assert.strictEqual(result.pending, 2);
    const chat = fx.store.get(session.key).chat;
    assert.strictEqual(chat.length, 2);
    assert.strictEqual(chat[0].role, 'user');
    assert.ok(chat[1].text.includes('Approved the plan'));
  })) passed++; else failed++;

  if (test('takeFeedback drains once, then returns waiting', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    fx.store.queueFeedback(session.key, [{ kind: 'chat', text: 'one' }]);
    const first = fx.store.takeFeedback(session.key);
    assert.strictEqual(first.status, 'feedback');
    assert.strictEqual(first.items.length, 1);
    assert.strictEqual(fx.store.takeFeedback(session.key).status, 'waiting');
  })) passed++; else failed++;

  if (test('takeFeedback requeues an interrupted delivery and completes only once', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'one' }]);
    const first = fx.store.takeFeedback(key);
    assert.strictEqual(first.status, 'feedback');
    assert.strictEqual(fx.store.takeFeedback(key).status, 'waiting');
    assert.strictEqual(fx.store.abortFeedbackDelivery(key), 1);
    assert.deepStrictEqual(fx.store.takeFeedback(key).items.map(item => item.text), ['one']);
    assert.strictEqual(fx.store.completeFeedbackDelivery(key), 1);
    assert.strictEqual(fx.store.takeFeedback(key).status, 'waiting');
    const reloaded = createSessionStore({ stateDir: fx.store.stateDir });
    assert.deepStrictEqual(reloaded.peekFeedback(key), { status: 'waiting' });
  })) passed++; else failed++;

  if (test('peekFeedback keeps the queue until the delivered ids are confirmed', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    assert.deepStrictEqual(fx.store.peekFeedback(key), { status: 'waiting' });
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'one' }, { kind: 'chat', text: 'two' }]);
    const ids = fx.store.peekFeedback(key).items.map(item => item.id);
    assert.strictEqual(fx.store.peekFeedback(key).items.length, 2);

    assert.strictEqual(fx.store.confirmFeedback(key, [ids[0], 'fb-999']), 1);
    assert.deepStrictEqual(fx.store.peekFeedback(key).items.map(item => item.text), ['two']);
    assert.strictEqual(fx.store.get(key).status, 'feedback');
    assert.strictEqual(fx.store.confirmFeedback(key, [ids[0]]), 0);

    assert.strictEqual(fx.store.confirmFeedback(key, [ids[1]]), 1);
    assert.strictEqual(fx.store.get(key).status, 'open');
    const reloaded = createSessionStore({ stateDir: fx.store.stateDir });
    assert.deepStrictEqual(reloaded.peekFeedback(key), { status: 'waiting' });
  })) passed++; else failed++;

  if (test('confirming the last batch of an ended session keeps it ended', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'last words' }], { endSession: true });
    const peeked = fx.store.peekFeedback(key);
    assert.strictEqual(peeked.sessionEnded, true);
    assert.strictEqual(fx.store.confirmFeedback(key, peeked.items.map(item => item.id)), 1);
    assert.deepStrictEqual(fx.store.peekFeedback(key), { status: 'ended', endedBy: 'user' });
    assert.strictEqual(fx.store.peekFeedback('deadbeef0000').status, 'missing');
    assert.strictEqual(fx.store.confirmFeedback('deadbeef0000', ['fb-1']), null);
  })) passed++; else failed++;

  if (test('takeFeedback reports missing for unknown sessions', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    assert.strictEqual(fx.store.takeFeedback('deadbeef0000').status, 'missing');
  })) passed++; else failed++;

  if (test('send-and-end delivers final batch with attribution', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    fx.store.queueFeedback(session.key, [{ kind: 'chat', text: 'last words' }], { endSession: true });
    const result = fx.store.takeFeedback(session.key);
    assert.strictEqual(result.status, 'feedback');
    assert.strictEqual(result.sessionEnded, true);
    assert.strictEqual(result.endedBy, 'user');
    const after = fx.store.takeFeedback(session.key);
    assert.strictEqual(after.status, 'ended');
    assert.strictEqual(after.endedBy, 'user');
  })) passed++; else failed++;

  if (test('queueFeedback on an ended session is refused', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    fx.store.end(session.key, 'agent');
    assert.strictEqual(fx.store.queueFeedback(session.key, [{ kind: 'chat', text: 'late' }]), null);
  })) passed++; else failed++;

  if (test('reopening preserves unconfirmed feedback and clears only its claims', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'resume me' }]);
    fx.store.takeFeedback(key);
    const reopened = fx.store.open(fx.artifact).session;
    assert.deepStrictEqual(reopened.pendingFeedback.map(item => item.text), ['resume me']);
    assert.deepStrictEqual(reopened.inFlightFeedback, []);
    const reloaded = createSessionStore({ stateDir: fx.store.stateDir });
    assert.deepStrictEqual(reloaded.takeFeedback(key).items.map(item => item.text), ['resume me']);
  })) passed++; else failed++;

  if (test('new feedback gets a separate claim without repeating the active batch', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'first' }]);
    const first = fx.store.takeFeedback(key);
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'second' }]);
    const second = fx.store.takeFeedback(key);
    assert.deepStrictEqual(second.items.map(item => item.text), ['second']);
    assert.notStrictEqual(second.claimId, first.claimId);
    assert.strictEqual(fx.store.abortFeedbackDelivery(key, first.claimId), 1);
    assert.strictEqual(fx.store.confirmFeedback(key, second.items.map(item => item.id), second.claimId), 1);
    assert.deepStrictEqual(fx.store.takeFeedback(key).items.map(item => item.text), ['first']);
  })) passed++; else failed++;

  if (test('a stale abort cannot release a newer claim', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'first' }, { kind: 'chat', text: 'second' }]);
    const first = fx.store.takeFeedback(key);
    assert.strictEqual(fx.store.abortFeedbackDelivery(key, first.claimId), 2);
    assert.strictEqual(fx.store.takeFeedback(key, first.claimId).status, 'waiting');
    const second = fx.store.takeFeedback(key);
    assert.strictEqual(fx.store.abortFeedbackDelivery(key, first.claimId), 0);
    assert.strictEqual(fx.store.confirmFeedback(key, second.items.map(item => item.id), second.claimId), 2);
    assert.strictEqual(fx.store.takeFeedback(key).status, 'waiting');
  })) passed++; else failed++;

  if (test('an expired claim can be recovered without accepting its stale confirmation', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'recover me' }]);
    const first = fx.store.takeFeedback(key);
    const state = JSON.parse(fs.readFileSync(fx.store.stateFile, 'utf8'));
    state.sessions[key].deliveryClaims[0].createdAt = '2000-01-01T00:00:00.000Z';
    state.sessions[key].inFlightSince = '2000-01-01T00:00:00.000Z';
    fs.writeFileSync(fx.store.stateFile, JSON.stringify(state));
    const reloaded = createSessionStore({ stateDir: fx.store.stateDir });
    const recovered = reloaded.takeFeedback(key);
    assert.deepStrictEqual(recovered.items.map(item => item.text), ['recover me']);
    assert.notStrictEqual(recovered.claimId, first.claimId);
    assert.strictEqual(reloaded.confirmFeedback(key, first.items.map(item => item.id), first.claimId), 0);
  })) passed++; else failed++;

  console.log('\nPersistence:');

  if (test('queued feedback survives a store reload (server restart)', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    fx.store.queueFeedback(session.key, [{ kind: 'chat', text: 'persist me' }]);
    const reloaded = createSessionStore({ stateDir: fx.store.stateDir });
    const result = reloaded.takeFeedback(session.key);
    assert.strictEqual(result.status, 'feedback');
    assert.strictEqual(result.items[0].text, 'persist me');
  })) passed++; else failed++;

  if (test('failed reopen persistence leaves the retained session snapshot unchanged', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { key } = fx.store.open(fx.artifact).session;
    fx.store.queueFeedback(key, [{ kind: 'chat', text: 'keep claimed' }]);
    fx.store.takeFeedback(key);
    const before = fx.store.get(key);
    const snapshot = JSON.stringify(before);
    const obstacle = path.join(fx.store.stateDir, 'sessions.json.tmp');
    fs.mkdirSync(obstacle);
    assert.throws(() => fx.store.open(fx.artifact));
    assert.strictEqual(fx.store.get(key), before);
    assert.strictEqual(JSON.stringify(before), snapshot);
  })) passed++; else failed++;

  if (test('corrupt state file starts fresh instead of crashing', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    fs.mkdirSync(fx.store.stateDir, { recursive: true });
    fs.writeFileSync(fx.store.stateFile, '{not json');
    const reloaded = createSessionStore({ stateDir: fx.store.stateDir });
    assert.deepStrictEqual(reloaded.list(), []);
  })) passed++; else failed++;

  if (test('addAgentReply appends to the transcript', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    const { session } = fx.store.open(fx.artifact);
    fx.store.addAgentReply(session.key, 'done, take a look');
    const chat = fx.store.get(session.key).chat;
    assert.strictEqual(chat[chat.length - 1].role, 'agent');
  })) passed++; else failed++;

  if (test('list and hasOpenSessions reflect state', () => {
    const fx = makeFixture();
    fixtures.push(fx);
    assert.strictEqual(fx.store.hasOpenSessions(), false);
    const { session } = fx.store.open(fx.artifact);
    assert.strictEqual(fx.store.hasOpenSessions(), true);
    assert.strictEqual(fx.store.list().length, 1);
    fx.store.end(session.key, 'user');
    assert.strictEqual(fx.store.hasOpenSessions(), false);
  })) passed++; else failed++;

  for (const fx of fixtures) {
    try {
      fs.rmSync(fx.dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }

  console.log('\n' + '='.repeat(40));
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  console.log('='.repeat(40));

  process.exit(failed > 0 ? 1 : 0);
}

runTests();
