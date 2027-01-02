'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const documents = ['commands/cost-report.md', 'skills/cost-tracking/SKILL.md'];

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}: ${error.message}`);
    failed++;
  }
}

// The scripts read the clock themselves, so they get this one too: "today" can't change midway.
const NOW = Date.UTC(2026, 11, 29, 12);
const FIXED_CLOCK = `globalThis.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : [${NOW}])); }
  static now() { return ${NOW}; }
};
`;

function utcDay(daysAgo) {
  return new Date(NOW - daysAgo * 864e5).toISOString().slice(0, 10);
}

function row(sessionId, daysAgo, time, cost) {
  return { timestamp: `${utcDay(daysAgo)}T${time}:00.000Z`, session_id: sessionId, model: 'model-a', estimated_cost_usd: cost };
}

/** Run the summary script of a document on a log with these rows. */
function runReport(documentPath, rows) {
  const source = fs.readFileSync(path.join(repoRoot, documentPath), 'utf8');
  const script = [...source.matchAll(/^node -e '\n([\s\S]*?)^'$/gm)].map(match => match[1]).find(code => code.includes('yesterday: '));
  assert.ok(script, 'Expected a summary script');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cost-report-'));
  try {
    const metricsDir = path.join(home, '.claude', 'metrics');
    fs.mkdirSync(metricsDir, { recursive: true });
    fs.writeFileSync(path.join(metricsDir, 'costs.jsonl'), rows.map(entry => `${JSON.stringify(entry)}\n`).join(''));
    const result = spawnSync(process.execPath, ['-e', FIXED_CLOCK + script], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home }
    });
    assert.strictEqual(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function amount(output, label) {
  const match = output.match(new RegExp(`${label}:\\s+\\$(-?[\\d.]+)`));
  assert.ok(match, `Expected "${label}" in:\n${output}`);
  return Number(match[1]);
}

function assertSummary(output, today, yesterday, total) {
  assert.deepStrictEqual(
    { today: amount(output, 'today'), yesterday: amount(output, 'yesterday'), total: amount(output, 'total') },
    { today, yesterday, total }
  );
}

console.log('\n=== Testing cost report scripts ===\n');

for (const documentPath of documents) {
  test(`${documentPath} splits a session over the days it ran`, () => {
    const output = runReport(documentPath, [
      row('long', 2, '20:00', 20),
      row('long', 1, '09:00', 30),
      row('long', 1, '20:00', 45),
      row('long', 0, '00:00', 50)
    ]);
    assertSummary(output, 5, 25, 50);
  });

  test(`${documentPath} keeps sessions apart and counts each once`, () => {
    const output = runReport(documentPath, [
      row('long', 1, '09:00', 10),
      row('short', 1, '10:00', 3),
      row('long', 0, '00:00', 12),
      row('short', 1, '11:00', 4)
    ]);
    assertSummary(output, 2, 14, 16);
  });

  test(`${documentPath} keeps the days equal to the total when a session's cost falls`, () => {
    // The tracker can switch from the transcript sum to the lower cost from the statusline.
    const output = runReport(documentPath, [
      row('long', 1, '09:00', 25),
      row('long', 1, '20:00', 40),
      row('long', 0, '00:00', 30)
    ]);
    assertSummary(output, 0, 30, 30);
  });
}

test('commands/cost-report.md lists the split days, the latest first', () => {
  const output = runReport('commands/cost-report.md', [row('long', 2, '20:00', 20), row('long', 1, '20:00', 45), row('long', 0, '00:00', 50)]);
  const listed = output.split('=== Last 7 days ===')[1].trim().split('\n');
  assert.deepStrictEqual(listed, [`${utcDay(0)}  $5.0000`, `${utcDay(1)}  $25.0000`, `${utcDay(2)}  $20.0000`]);
});

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
