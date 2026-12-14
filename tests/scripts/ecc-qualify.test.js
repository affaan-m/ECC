'use strict';

// Qualification report.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { WEIGHTS, buildReport, compare, globalScore, maturityOf, parseArgs, toMarkdown, validateReport } = require('../../scripts/ecc-qualify');

const dim = (status, score, indicators = {}) => ({ status, score, indicators, evidence: [], notes: ['n'] });

test('weights sum to 1 and execution quality carries the largest weight', () => {
  const total = Object.values(WEIGHTS).reduce((sum, value) => sum + value, 0);
  assert.ok(Math.abs(total - 1) < 1e-9, `weights sum to ${total}`);
  assert.equal(WEIGHTS.execution_quality, 0.2);
});

test('global score ignores unmeasured dimensions and reports coverage', () => {
  const report = Object.fromEntries(Object.keys(WEIGHTS).map(key => [key, dim('NOT_EVALUATED', null)]));
  assert.deepEqual(globalScore(report).value, null);
  report.routing_intelligence = dim('PASS', 0.8);
  report.security = dim('PASS', 1);
  const score = globalScore(report);
  assert.equal(score.value, 0.9);
  assert.equal(score.coverage, 0.2);
  assert.equal(score.partial, true);
});

test('maturity requires every lower level, and level 3 needs executed missions', () => {
  const report = {
    quality_gates: [{ id: 'catalog-integrity', status: 'PASS' }, { id: 'documentation-integrity', status: 'PASS' }],
    routing_intelligence: dim('PASS', 1, { holdout_prompts: 24 }), execution_quality: dim('NOT_EVALUATED', null),
  };
  assert.equal(maturityOf(report), 2);
  report.quality_gates[1].status = 'FAIL';
  assert.equal(maturityOf(report), 0);
  report.quality_gates[1].status = 'PASS';
  report.execution_quality = dim('PASS', 1);
  assert.equal(maturityOf(report), 3);
});

test('comparison flags regressions in both directions', () => {
  const before = { routing_intelligence: { indicators: { direct_top1: 0.8, wrong_loads: 0 } }, documentation_integrity: { indicators: { drifted_claims: 76 } } };
  const after = { routing_intelligence: { indicators: { direct_top1: 0.75, wrong_loads: 1 } }, documentation_integrity: { indicators: { drifted_claims: 0 } } };
  const rows = Object.fromEntries(compare(before, after).map(row => [row.indicator, row.verdict]));
  assert.equal(rows['Routing Top-1 (direct)'], 'REGRESSED');
  assert.equal(rows['Wrong automatic loads'], 'REGRESSED');
  assert.equal(rows['Drifted locale count claims'], 'IMPROVED');
  assert.equal(rows['Failing test files'], 'NOT_COMPARABLE');
});

test('argument parsing rejects unknown or incomplete options', () => {
  assert.deepEqual(parseArgs(['--json', '--baseline', 'b.json']), { json: true, write: false, baseline: 'b.json', testLog: null });
  assert.throws(() => parseArgs(['--frob']), /Unknown argument/);
  assert.throws(() => parseArgs(['--baseline']), /requires a path/);
  assert.throws(() => parseArgs(['stray']), /Unexpected argument/);
});

test('the real report validates, is honest about coverage, and passes its gates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-qualify-'));
  try {
    const log = path.join(dir, 'run.log');
    fs.writeFileSync(log, ['ECC_TEST_FILE {"file":"a.test.js","outcome":"passed"}', 'ECC_TEST_FILE {"file":"b.test.js","outcome":"failed"}'].join('\n'));
    const report = buildReport({ testLog: log });
    validateReport(report);
    assert.equal(report.execution_quality.status, 'NOT_EVALUATED');
    assert.equal(report.global_score.partial, true);
    assert.ok(report.global_score.coverage < 1);
    assert.deepEqual(report.critical_findings, []);
    assert.equal(report.qualification_status, 'QUALIFIED_WITH_LIMITATIONS');
    assert.equal(report.reliability.indicators.failed_test_files, 1);
    const testGate = report.quality_gates.find(item => item.id === 'test-suite');
    assert.deepEqual([testGate.status, testGate.eliminatory], ['FAIL', false]);
    assert.ok(report.known_limitations.every(item => item.resolution));
    assert.match(toMarkdown(report, compare(report, report)), /\| Routing Top-1 \(direct\) \| .* \| UNCHANGED \|/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
