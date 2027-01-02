'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');

const summaryPath = require.resolve('../../scripts/lib/llm-summary');
const summarySource = fs.readFileSync(summaryPath, 'utf8');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-summary-recent-'));
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.error(`  ✗ ${name}: ${error.message}`);
    failed++;
  }
}

function user(text) {
  return JSON.stringify({ type: 'user', message: { content: text } });
}

function transcript(lines) {
  const file = path.join(directory, 'transcript.jsonl');
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

function extractWithParseCount(file) {
  let calls = 0;
  // Run the unchanged module with a private JSON facade, leaving shared globals intact.
  const sandbox = {
    module: { exports: {} },
    require: createRequire(summaryPath),
    JSON: Object.freeze({
      parse: (...args) => {
        calls++;
        return JSON.parse(...args);
      }
    })
  };
  vm.runInNewContext(summarySource, sandbox, { filename: summaryPath });
  const result = sandbox.module.exports.extractConversationText(file);
  return { result, calls };
}

try {
  test('does not parse old records after collecting the last 25 turns', () => {
    const lines = Array.from({ length: 10000 }, (_, index) => user(`turn ${index}`));
    const file = transcript(lines);
    const { result, calls } = extractWithParseCount(file);
    assert.strictEqual(result, Array.from({ length: 25 }, (_, index) =>
      `**User:** turn ${9975 + index}`).join('\n\n'));
    assert.ok(calls <= 30, `parsed ${calls} records for a 25-turn summary`);
  });

  test('skips tool results, empty turns, notices and malformed tail records', () => {
    const lines = [
      ...Array.from({ length: 1000 }, (_, index) => user(`turn ${index}`)),
      '', '{broken', JSON.stringify({ type: 'tool', content: 'tool result' }),
      user(''), user('Your response above was stopped by a safety classifier — this is not a tool or API error.')
    ];
    const file = transcript(lines);
    const { result, calls } = extractWithParseCount(file);
    assert.strictEqual(result, Array.from({ length: 25 }, (_, index) =>
      `**User:** turn ${975 + index}`).join('\n\n'));
    assert.ok(calls <= 35, `parsed ${calls} records for a 25-turn summary`);
  });

  test('does not spend turns on copies of API requests', () => {
    const lines = Array.from({ length: 30 }, (_, index) => [
      user(`turn ${index}`),
      JSON.stringify({ type: 'api-request-blob', message: {
        role: 'user', content: [{ type: 'text', text: `turn ${index}` }]
      } })
    ]).flat();
    const { result } = extractWithParseCount(transcript(lines));
    assert.strictEqual(result, Array.from({ length: 25 }, (_, index) =>
      `**User:** turn ${5 + index}`).join('\n\n'));
  });

  test('keeps the typed slash command and excludes its expanded body', () => {
    const wrapper = JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: [
      '<command-message>plan</command-message>',
      '<command-name>/plan</command-name>',
      '<command-args>add rate limiting</command-args>',
    ].join('\n') } });
    const body = JSON.stringify({ type: 'user', isMeta: true, uuid: 'u2', parentUuid: 'u1', promptId: 'p1', message: {
      role: 'user', content: [{ type: 'text', text: '# /plan\n\nRestate requirements and assess risks.' }],
    } });
    const genuineMeta = JSON.stringify({ type: 'user', isMeta: true, uuid: 'u3', parentUuid: 'u1', promptId: 'p2', message: {
      role: 'user', content: [{ type: 'text', text: 'Channel prompt' }],
    } });
    const { result } = extractWithParseCount(transcript([wrapper, body, genuineMeta]));
    assert.strictEqual(result, '**User:** /plan add rate limiting\n\n**User:** Channel prompt');

    const later = Array.from({ length: 24 }, (_, index) => user(`later ${index}`));
    const boundary = extractWithParseCount(transcript([wrapper, body, ...later]));
    assert.strictEqual(boundary.result, ['**User:** /plan add rate limiting', ...Array.from({ length: 24 }, (_, index) =>
      `**User:** later ${index}`)].join('\n\n'));
    assert.ok(boundary.calls <= 30, `parsed ${boundary.calls} records across the command boundary`);
  });

  test('keeps a recent command while resolving pending expanded bodies', () => {
    const command = (id, name) => JSON.stringify({ type: 'user', uuid: `u-${id}`, promptId: id, message: { role: 'user', content: [
      `<command-message>${name}</command-message>`,
      `<command-name>/${name}</command-name>`,
      `<command-args>${id}</command-args>`,
    ].join('\n') } });
    const body = (id, uuid, text) => JSON.stringify({ type: 'user', isMeta: true, uuid, parentUuid: `u-${id}`, promptId: id, message: {
      role: 'user', content: [{ type: 'text', text }],
    } });
    const lines = [
      user('older text'),
      command('a', 'alpha'),
      command('b', 'beta'),
      body('a', 'body-a-1', '# /alpha\n\nfirst expanded body'),
      body('a', 'body-a-2', '# /alpha\n\nsecond expanded body'),
      ...Array.from({ length: 23 }, (_, index) => user(`later ${index}`)),
    ];
    const { result } = extractWithParseCount(transcript(lines));
    assert.strictEqual(result, ['**User:** /alpha a', '**User:** /beta b', ...Array.from({ length: 23 }, (_, index) =>
      `**User:** later ${index}`)].join('\n\n'));
  });

  test('excludes deferred expanded bodies after their typed commands arrive', () => {
    const command = (id, name) => JSON.stringify({ type: 'user', uuid: `u-${id}`, promptId: id, message: { role: 'user', content: [
      `<command-message>${name}</command-message>`,
      `<command-name>/${name}</command-name>`,
      `<command-args>${id}</command-args>`,
    ].join('\n') } });
    const body = (id, uuid, text) => JSON.stringify({ type: 'user', isMeta: true, uuid, parentUuid: `u-${id}`, promptId: id, message: {
      role: 'user', content: [{ type: 'text', text }],
    } });
    const lines = [
      command('a', 'alpha'),
      command('b', 'beta'),
      body('a', 'body-a', '# /alpha\n\nfirst expanded body'),
      body('b', 'body-b-1', '# /beta\n\nfirst expanded body'),
      body('b', 'body-b-2', '# /beta\n\nsecond expanded body'),
      body('b', 'body-b-3', '# /beta\n\nthird expanded body'),
      ...Array.from({ length: 22 }, (_, index) => user(`ordinary ${index}`)),
    ];
    const { result } = extractWithParseCount(transcript(lines));
    assert.strictEqual(result, ['**User:** /alpha a', '**User:** /beta b', ...Array.from({ length: 22 }, (_, index) =>
      `**User:** ordinary ${index}`)].join('\n\n'));
  });

  test('restores deferred turns after entry turns that actually survived overflow', () => {
    const command = JSON.stringify({ type: 'user', uuid: 'u-a', promptId: 'a', message: { role: 'user', content: [
      '<command-message>alpha</command-message>',
      '<command-name>/alpha</command-name>',
      '<command-args>a</command-args>',
    ].join('\n') } });
    const channel = JSON.stringify({ type: 'user', isMeta: true, uuid: 'channel', parentUuid: 'u-a', promptId: 'p2', message: {
      role: 'user', content: [{ type: 'text', text: 'Channel prompt' }],
    } });
    const lines = [command, user('request X'), channel, ...Array.from({ length: 24 }, (_, index) => user(`ordinary ${index}`))];
    const { result } = extractWithParseCount(transcript(lines));
    assert.strictEqual(result, ['**User:** Channel prompt', ...Array.from({ length: 24 }, (_, index) =>
      `**User:** ordinary ${index}`)].join('\n\n'));
  });

  test('bounds history when unmatched metadata falls outside the recent window', () => {
    const wrapper = JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: [
      '<command-message>plan</command-message>',
      '<command-name>/plan</command-name>',
      '<command-args>add rate limiting</command-args>',
    ].join('\n') } });
    const body = JSON.stringify({ type: 'user', isMeta: true, uuid: 'u2', parentUuid: 'u1', promptId: 'p1', message: {
      role: 'user', content: [{ type: 'text', text: '# /plan\n\nRestate requirements and assess risks.' }],
    } });
    const genuineMeta = JSON.stringify({ type: 'user', isMeta: true, uuid: 'u3', parentUuid: 'u1', promptId: 'p2', message: {
      role: 'user', content: [{ type: 'text', text: 'Channel prompt' }],
    } });
    const lines = [
      ...Array.from({ length: 1000 }, (_, index) => user(`old ${index}`)),
      wrapper, body, genuineMeta,
      ...Array.from({ length: 24 }, (_, index) => user(`later ${index}`)),
    ];
    const { result, calls } = extractWithParseCount(transcript(lines));
    assert.strictEqual(result, ['**User:** Channel prompt', ...Array.from({ length: 24 }, (_, index) =>
      `**User:** later ${index}`)].join('\n\n'));
    assert.ok(calls <= 40, `parsed ${calls} records with unmatched metadata`);
  });

  test('preserves chronological role order and the limit across a dual-role record', () => {
    const lines = [
      ...Array.from({ length: 1000 }, (_, index) => user(`old ${index}`)),
      JSON.stringify({ type: 'assistant', message: {
        role: 'user', content: [{ type: 'text', text: 'shared' }]
      } }),
      ...Array.from({ length: 24 }, (_, index) => user(`new ${index}`))
    ];
    const file = transcript(lines);
    const { result, calls } = extractWithParseCount(file);
    assert.strictEqual(result, ['**Claude:** shared', ...Array.from({ length: 24 }, (_, index) =>
      `**User:** new ${index}`)].join('\n\n'));
    assert.ok(calls <= 30, `parsed ${calls} records for a 25-turn summary`);
  });
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
