'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveTurnDedupeKey } = require('../../scripts/hooks/antigravity-hook-bridge');

test('decision-bearing hook invocations are never skipped as duplicates', () => {
  const payload = { conversationId: 'session', stepIdx: 1 };
  for (const [mode, hook] of [
    ['pre-tool-use', 'pre:bash:dispatcher'],
    ['pre-invocation', 'prompt:hookify-runtime'],
    ['stop', 'stop:hookify-runtime'],
  ]) {
    assert.equal(resolveTurnDedupeKey(mode, hook, payload, {}), null, `${mode} must evaluate every invocation`);
  }
});

test('nonblocking hook invocations can still be deduplicated', () => {
  const payload = { conversationId: 'session', stepIdx: 1, toolCall: { id: 'call-1', name: 'write_to_file' } };
  assert.ok(resolveTurnDedupeKey('session-start', 'session:start', payload, {}));
  assert.ok(resolveTurnDedupeKey('post-tool-use', 'post:observe', payload, {}));
});

test('post-tool events without a stable call ID are never deduplicated', () => {
  const first = { conversationId: 'session', stepIdx: 1, toolCall: { name: 'write_to_file', args: { TargetFile: 'first.js' } } };
  const second = { conversationId: 'session', stepIdx: 1, toolCall: { name: 'write_to_file', args: { TargetFile: 'second.js' } } };
  assert.equal(resolveTurnDedupeKey('post-tool-use', 'post:edit:accumulator', first, {}), null);
  assert.equal(resolveTurnDedupeKey('post-tool-use', 'post:edit:accumulator', second, {}), null);
});

test('post-tool events with different stable IDs retain distinct dedupe keys', () => {
  const first = { conversationId: 'session', stepIdx: 1, toolCall: { id: 'first', name: 'write_to_file' } };
  const second = { conversationId: 'session', stepIdx: 1, toolCall: { id: 'second', name: 'write_to_file' } };
  const firstKey = resolveTurnDedupeKey('post-tool-use', 'post:edit:accumulator', first, {});
  assert.ok(firstKey);
  assert.equal(firstKey, resolveTurnDedupeKey('post-tool-use', 'post:edit:accumulator', first, {}));
  assert.notEqual(firstKey, resolveTurnDedupeKey('post-tool-use', 'post:edit:accumulator', second, {}));
});

test('dedupe preferences are isolated from the caller environment', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-agy-dedupe-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const setup = path.join(root, 'setup.json');
  fs.writeFileSync(setup, JSON.stringify({ coexistence: { dedupe: false } }));
  const payload = { conversationId: 'session', toolCall: { id: 'call-1' } };
  const key = env => resolveTurnDedupeKey('post-tool-use', 'post:observe', payload, env);
  assert.ok(key({}));
  assert.equal(key({ ECC_ANTIGRAVITY_HOOK_DEDUPE: '0' }), null);
  assert.equal(key({ ECC_HOOK_CONFIG: setup }), null);
});

test('session-start dedupe keys distinguish event source, hookName, and turn markers', () => {
  const key = payload => resolveTurnDedupeKey('session-start', 'session:start', payload, {});
  const startup = key({ conversationId: 'session' });
  assert.equal(startup, key({ conversationId: 'session', source: 'startup' }));
  assert.notEqual(startup, key({ conversationId: 'session', source: 'resume' }));
  assert.notEqual(startup, key({ conversationId: 'session', isResume: true }));
  assert.notEqual(startup, key({ conversationId: 'session', hookName: 'SessionStart:compact' }));
  assert.equal(
    key({ conversationId: 'session', source: 'resume', stepIdx: 1 }),
    key({ conversationId: 'session', source: ' RESUME ', stepIdx: 1 })
  );
  assert.notEqual(
    key({ conversationId: 'session', source: 'resume', stepIdx: 1 }),
    key({ conversationId: 'session', source: 'resume', stepIdx: 2 })
  );
  assert.notEqual(
    key({ conversationId: 'session', source: 'foo:bar' }),
    key({ conversationId: 'session', source: 'foo', hookName: 'bar' })
  );
});

test('post-tool event with numeric call ID 0 is still deduplicated', () => {
  const payload = { conversationId: 'session', stepIdx: 1, toolCall: { id: 0, name: 'write_to_file' } };
  assert.ok(resolveTurnDedupeKey('post-tool-use', 'post:observe', payload, {}));
});
