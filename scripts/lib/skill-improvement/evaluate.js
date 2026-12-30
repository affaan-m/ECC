'use strict';

const EVALUATION_SCHEMA_VERSION = 'ecc.skill-evaluation.v1';

function roundRate(value) {
  return Math.round(value * 1000) / 1000;
}

function rate(successes, runs) {
  return runs > 0 ? successes / runs : 0;
}

function summarize(records) {
  const runs = records.length;
  const successes = records.filter(record => record.outcome.success).length;
  const failures = runs - successes;
  return {
    runs,
    successes,
    failures,
    successRate: roundRate(rate(successes, runs))
  };
}

function uniqueScoredRuns(skillId, records) {
  const seen = new Set();
  return records.filter(record => {
    if (record?.skill?.id !== skillId || typeof record?.outcome?.success !== 'boolean') {
      return false;
    }

    const id = record.observationId;
    if (typeof id !== 'string' || !id.trim()) {
      return true;
    }
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
}

function inferAmendmentId(records) {
  const candidates = new Set();
  for (const { run } of records) {
    if (run?.variant === 'amended') {
      candidates.add(run.amendmentId ?? null);
    }
  }
  if (candidates.size > 1) {
    throw new Error('Multiple amendments found. Specify amendmentId (--amendment-id) to evaluate one.');
  }
  return candidates.values().next().value ?? null;
}

function buildSkillEvaluationScaffold(skillId, records, options = {}) {
  const { minimumRunsPerVariant = 2 } = options;
  if (!Number.isSafeInteger(minimumRunsPerVariant) || minimumRunsPerVariant < 1) {
    throw new Error('minimumRunsPerVariant (--min-runs) must be a positive safe integer');
  }
  const filtered = uniqueScoredRuns(skillId, records);
  const amendmentId = options.amendmentId || inferAmendmentId(filtered);
  const baseline = filtered.filter(({ run }) =>
    (run?.variant ?? 'baseline') === 'baseline' &&
    (!amendmentId || !run?.amendmentId || run.amendmentId === amendmentId)
  );
  const amended = filtered.filter(record => record.run && record.run.variant === 'amended')
    .filter(record => !amendmentId || record.run.amendmentId === amendmentId);

  const baselineSummary = summarize(baseline);
  const amendedSummary = summarize(amended);
  const improvement = rate(amendedSummary.successes, amendedSummary.runs)
    - rate(baselineSummary.successes, baselineSummary.runs);
  const delta = {
    successRate: roundRate(improvement),
    failures: amendedSummary.failures - baselineSummary.failures
  };

  let recommendation = 'insufficient-data';
  if (baselineSummary.runs >= minimumRunsPerVariant && amendedSummary.runs >= minimumRunsPerVariant) {
    recommendation = improvement > 0 ? 'promote-amendment' : 'keep-baseline';
  }

  return {
    schemaVersion: EVALUATION_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    skillId,
    amendmentId,
    gate: {
      minimumRunsPerVariant
    },
    baseline: baselineSummary,
    amended: amendedSummary,
    delta,
    recommendation
  };
}

module.exports = {
  EVALUATION_SCHEMA_VERSION,
  buildSkillEvaluationScaffold
};
