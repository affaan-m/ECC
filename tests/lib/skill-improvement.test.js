'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  appendSkillObservation,
  createSkillObservation,
  getSkillObservationsPath,
  readSkillObservations
} = require('../../scripts/lib/skill-improvement/observations');
const { buildSkillHealthReport } = require('../../scripts/lib/skill-improvement/health');
const { proposeSkillAmendment } = require('../../scripts/lib/skill-improvement/amendify');
const { buildSkillEvaluationScaffold } = require('../../scripts/lib/skill-improvement/evaluate');

console.log('=== Testing skill-improvement ===\n');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ✗ ${name}: ${error.message}`);
    failed += 1;
  }
}

function makeProjectRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

test('observation layer writes and reads structured skill outcomes', () => {
  const projectRoot = makeProjectRoot('ecc-skill-observe-');

  try {
    const observation = createSkillObservation({
      task: 'Fix flaky Playwright test',
      skill: {
        id: 'e2e-testing',
        path: 'skills/e2e-testing/SKILL.md'
      },
      success: false,
      error: 'playwright timeout',
      feedback: 'Timed out waiting for locator',
      sessionId: 'sess-1234'
    });

    appendSkillObservation(observation, { projectRoot });
    const records = readSkillObservations({ projectRoot });

    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0].schemaVersion, 'ecc.skill-observation.v1');
    assert.strictEqual(records[0].task, 'Fix flaky Playwright test');
    assert.strictEqual(records[0].skill.id, 'e2e-testing');
    assert.strictEqual(records[0].outcome.success, false);
    assert.strictEqual(records[0].outcome.error, 'playwright timeout');
    assert.strictEqual(getSkillObservationsPath({ projectRoot }), path.join(projectRoot, '.claude', 'ecc', 'skills', 'observations.jsonl'));
  } finally {
    cleanup(projectRoot);
  }
});

test('health inspector traces recurring failures for a skill across runs', () => {
  const projectRoot = makeProjectRoot('ecc-skill-health-');

  try {
    [
      createSkillObservation({
        task: 'Ship Next.js auth middleware',
        skill: { id: 'security-review', path: 'skills/security-review/SKILL.md' },
        success: false,
        error: 'missing csrf guidance',
        feedback: 'Did not mention CSRF'
      }),
      createSkillObservation({
        task: 'Harden Next.js auth middleware',
        skill: { id: 'security-review', path: 'skills/security-review/SKILL.md' },
        success: false,
        error: 'missing csrf guidance',
        feedback: 'Repeated omission'
      }),
      createSkillObservation({
        task: 'Review payment webhook security',
        skill: { id: 'security-review', path: 'skills/security-review/SKILL.md' },
        success: true
      })
    ].forEach(record => appendSkillObservation(record, { projectRoot }));

    const report = buildSkillHealthReport(readSkillObservations({ projectRoot }), {
      minFailureCount: 2
    });
    const skill = report.skills.find(entry => entry.skill.id === 'security-review');

    assert.ok(skill, 'security-review should appear in the report');
    assert.strictEqual(skill.totalRuns, 3);
    assert.strictEqual(skill.failures, 2);
    assert.strictEqual(skill.status, 'failing');
    assert.strictEqual(skill.recurringErrors[0].error, 'missing csrf guidance');
    assert.strictEqual(skill.recurringErrors[0].count, 2);
  } finally {
    cleanup(projectRoot);
  }
});

test('amendify proposes SKILL.md patch content from failure evidence', () => {
  const records = [
    createSkillObservation({
      task: 'Add API rate limiting',
      skill: { id: 'api-design', path: 'skills/api-design/SKILL.md' },
      success: false,
      error: 'missing rate limiting guidance',
      feedback: 'No rate-limit section'
    }),
    createSkillObservation({
      task: 'Design public API error envelopes',
      skill: { id: 'api-design', path: 'skills/api-design/SKILL.md' },
      success: false,
      error: 'missing error response examples',
      feedback: 'Need explicit examples'
    })
  ];

  const proposal = proposeSkillAmendment('api-design', records);

  assert.strictEqual(proposal.schemaVersion, 'ecc.skill-amendment-proposal.v1');
  assert.strictEqual(proposal.skill.id, 'api-design');
  assert.strictEqual(proposal.status, 'proposed');
  assert.ok(proposal.patch.preview.includes('## Failure-Driven Amendments'));
  assert.ok(proposal.patch.preview.includes('rate limiting'));
  assert.ok(proposal.patch.preview.includes('error response'));
});

test('evaluation scaffold compares amended and baseline performance', () => {
  const records = [
    createSkillObservation({
      task: 'Fix flaky login test',
      skill: { id: 'e2e-testing', path: 'skills/e2e-testing/SKILL.md' },
      success: false,
      variant: 'baseline'
    }),
    createSkillObservation({
      task: 'Fix flaky checkout test',
      skill: { id: 'e2e-testing', path: 'skills/e2e-testing/SKILL.md' },
      success: true,
      variant: 'baseline'
    }),
    createSkillObservation({
      task: 'Fix flaky login test',
      skill: { id: 'e2e-testing', path: 'skills/e2e-testing/SKILL.md' },
      success: true,
      variant: 'amended',
      amendmentId: 'amend-1'
    }),
    createSkillObservation({
      task: 'Fix flaky checkout test',
      skill: { id: 'e2e-testing', path: 'skills/e2e-testing/SKILL.md' },
      success: true,
      variant: 'amended',
      amendmentId: 'amend-1'
    })
  ];

  const evaluation = buildSkillEvaluationScaffold('e2e-testing', records, {
    amendmentId: 'amend-1',
    minimumRunsPerVariant: 2
  });

  assert.strictEqual(evaluation.schemaVersion, 'ecc.skill-evaluation.v1');
  assert.strictEqual(evaluation.baseline.runs, 2);
  assert.strictEqual(evaluation.amended.runs, 2);
  assert.strictEqual(evaluation.delta.successRate, 0.5);
  assert.strictEqual(evaluation.recommendation, 'promote-amendment');
});

function sample(variant, success, amendmentId = null) {
  return { skill: { id: 'review' }, run: { variant, amendmentId }, outcome: { success } };
}

test('evaluation skips unscored and non-boolean observations instead of inferring outcomes', () => {
  const result = buildSkillEvaluationScaffold('review', [
    sample('baseline', false),
    sample('amended', true),
    sample('amended', 'false'),
    { skill: { id: 'review' } },
    sample('baseline', null)
  ]);

  assert.strictEqual(result.recommendation, 'insufficient-data');
  assert.strictEqual(result.baseline.failures, 1);
  assert.strictEqual(result.amended.successes, 1);
});

test('evaluation isolates explicit controls and preserves legacy runs without a variant', () => {
  const result = buildSkillEvaluationScaffold('review', [
    { skill: { id: 'review' }, outcome: { success: true } },
    sample('baseline', true, 'a'),
    sample('baseline', false, 'b'),
    sample('experimental', false),
    sample('amended', false, 'b'),
    sample('amended', true, 'a'),
    sample('amended', true, 'a')
  ], { amendmentId: 'a' });

  assert.strictEqual(result.baseline.runs, 2);
  assert.strictEqual(result.amended.runs, 2);
  assert.strictEqual(result.recommendation, 'keep-baseline');
});

test('replayed observation IDs cannot satisfy the minimum evidence gate', () => {
  const amended = { ...sample('amended', true), observationId: 'obs-1' };
  const result = buildSkillEvaluationScaffold('review', [
    sample('baseline', false),
    sample('baseline', false),
    { ...amended, skill: { id: 'other' } },
    amended,
    { ...amended }
  ]);

  assert.strictEqual(result.baseline.runs, 2);
  assert.strictEqual(result.amended.runs, 1);
  assert.strictEqual(result.recommendation, 'insufficient-data');
});

test('evaluation requires an amendment selection when candidates would be pooled', () => {
  const records = [
    sample('baseline', false),
    sample('baseline', false, 'b'),
    sample('amended', true, 'a')
  ];
  const single = buildSkillEvaluationScaffold('review', records);
  assert.strictEqual(single.amendmentId, 'a');
  assert.strictEqual(single.baseline.runs, 1);

  records.push(sample('amended', true, 'b'));
  assert.throws(() => buildSkillEvaluationScaffold('review', records), /--amendment-id/);
  const scoped = buildSkillEvaluationScaffold('review', records, { amendmentId: 'b' });
  assert.strictEqual(scoped.recommendation, 'insufficient-data');
  assert.strictEqual(scoped.amended.runs, 1);
});

test('evaluation compares raw proportions and rounds only the reported delta', () => {
  const runs = (variant, total) => Array.from({ length: total }, (_, i) => sample(variant, i === 0));
  const smallGain = buildSkillEvaluationScaffold('review', [
    ...runs('baseline', 51),
    ...runs('amended', 50)
  ]);
  assert.strictEqual(smallGain.baseline.successRate, smallGain.amended.successRate);
  assert.strictEqual(smallGain.recommendation, 'promote-amendment');

  const thirds = buildSkillEvaluationScaffold('review', [
    ...runs('baseline', 6),
    ...runs('amended', 3)
  ]);
  assert.strictEqual(thirds.delta.successRate, 0.167);
});

test('evaluation rejects invalid minimum sample sizes instead of bypassing the gate', () => {
  for (const minimumRunsPerVariant of [0, -1, 1.5, NaN, Infinity, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => buildSkillEvaluationScaffold('review', [], { minimumRunsPerVariant }),
      /minimumRunsPerVariant/);
  }
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
