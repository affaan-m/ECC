#!/usr/bin/env node
'use strict';

// ECC qualification report: release gates, maturity level, global score with
// coverage, and before/after comparison.
//
//   node scripts/ecc-qualify.js                      # summary, exit 1 if NOT_QUALIFIED/BLOCKED
//   node scripts/ecc-qualify.js --json               # full report on stdout
//   node scripts/ecc-qualify.js --write              # docs/quality/ECC-QUALIFICATION-REPORT.{json,md}
//   node scripts/ecc-qualify.js --baseline old.json  # adds the before/after table and regressions
//   node scripts/ecc-qualify.js --test-log run.log   # reliability from `node tests/run-all.js` output
//
// Only measured values are reported. A dimension the repository cannot measure
// offline (real mission execution, resource usage, memory retrieval quality)
// is NOT_EVALUATED with the reason and the way to make it measurable; it never
// counts as passed and it lowers score coverage instead of inflating the score.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Ajv = require('ajv');

const ROOT = path.join(__dirname, '..');
const REPORT_SCHEMA = path.join(ROOT, 'schemas', 'qualification-report.schema.json');
const OUTPUT_DIR = path.join(ROOT, 'docs', 'quality');

// Initial weights. Change them only in a dedicated, reviewed pull request with before/after reports.
const WEIGHTS = Object.freeze({
  catalog_integrity: 0.025, documentation_integrity: 0.025, routing_intelligence: 0.10, context_intelligence: 0.10,
  agent_quality: 0.10, orchestration: 0.10, execution_quality: 0.20, memory_quality: 0.05, resource_efficiency: 0.05,
  security: 0.10, governance: 0.05, reliability: 0.05, maintainability: 0.05,
});

/** Load a capability that ships in its own change. Absent means the dimension
 * is NOT_EVALUATED — never a crash and never a pass. Other load errors surface. */
function optional(relativePath) {
  const resolved = path.join(__dirname, relativePath);
  try { return require(resolved); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' && String(error.message).includes(resolved)) return null;
    throw error;
  }
}

const round = value => (value === null || value === undefined ? null : Math.round(value * 1000) / 1000);
const mean = values => values.reduce((total, value) => total + value, 0) / values.length;
const dimension = (status, score, indicators, evidence, notes = []) => ({ status, score: round(score), indicators, evidence, notes });
const notEvaluated = (reason, howToMeasure) => dimension('NOT_EVALUATED', null, {}, [], [reason, `To make measurable: ${howToMeasure}`]);

function runNode(script, args = [], env = {}) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function gitCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function measureCatalog() {
  const { runCatalogCheck } = require('./ci/catalog');
  const { checks, catalog } = runCatalogCheck({ writeMode: false });
  const failed = checks.filter(check => !check.ok);
  const counts = { agents: catalog.agents.count, skills: catalog.skills.count, commands: catalog.commands.count };
  return { counts, dim: dimension(failed.length ? 'FAIL' : 'PASS', 1 - failed.length / checks.length,
    { ...counts, catalog_checks: checks.length, catalog_check_failures: failed.length },
    ['node scripts/ci/catalog.js --text'], failed.map(check => `${check.source}: ${check.category} ${check.actual} != ${check.expected}`)) };
}

function measureDocumentation() {
  const locale = optional('ci/validate-locale-counts.js');
  if (!locale) return notEvaluated('The locale catalog-count guard is not installed.', 'add scripts/ci/validate-locale-counts.js');
  const report = locale.checkLocaleCounts();
  const score = report.claims ? 1 - report.drift.length / report.claims : 1;
  return dimension(report.ok ? 'PASS' : 'FAIL', score,
    { locale_readmes: report.files.length, count_claims: report.claims, drifted_claims: report.drift.length },
    ['node scripts/ci/validate-locale-counts.js'],
    ['Checks counts only; translated prose freshness beyond counts is not measured.']);
}

function measureRouting() {
  const { evaluate, evaluateHoldout } = require('./ci/evaluate-context-routing');
  const result = evaluate();
  const { wrongLoadDetails = [], ...holdout } = typeof evaluateHoldout === 'function'
    ? evaluateHoldout() : { top1Rate: null, top3Rate: null, prompts: 0 };
  const { direct, paraphrased } = result.sets;
  const { routingEntries } = require('./lib/context-selection');
  const routable = routingEntries({ repoRoot: ROOT }).entries.length;
  const wrong = result.wrongLoads.length + wrongLoadDetails.length;
  // Normalization: ranking on the gated direct set dominates; held-out
  // paraphrase recall measures generalization. Wrong loads are eliminatory.
  // Without a held-out set the same weights are renormalized over the direct set.
  const ranking = holdout.prompts ? 0.25 * direct.top1Rate + 0.5 * direct.top3Rate + 0.25 * holdout.top3Rate
    : (0.25 * direct.top1Rate + 0.5 * direct.top3Rate) / 0.75;
  const score = wrong ? 0 : ranking;
  const status = result.status === 'pass' && !wrong ? 'PASS' : 'FAIL';
  return { result, holdout, wrong, dim: dimension(status, score, {
    direct_top1: direct.top1Rate, direct_top3: direct.top3Rate, direct_prompts: direct.prompts,
    paraphrased_top1: paraphrased.top1Rate, paraphrased_top3: paraphrased.top3Rate,
    holdout_top1: holdout.top1Rate, holdout_top3: holdout.top3Rate, holdout_prompts: holdout.prompts,
    wrong_loads: wrong, routable_skills: routable, registry_digest: result.registryDigest,
  }, ['node scripts/ci/evaluate-context-routing.js --holdout'],
  ['Score = 0.25·direct top-1 + 0.5·direct top-3 + 0.25·held-out top-3; any wrong load sets it to 0.',
    holdout.prompts ? 'The held-out set is small (24 prompts) and written by one contributor: independence is partial.'
      : 'No held-out set installed: generalization beyond the tuning corpus is not measured.']) };
}

function measureContext(routing) {
  const { direct } = routing.result.sets;
  const admittedCorrect = direct.admitted - direct.wrongLoads;
  const precision = direct.admitted ? admittedCorrect / direct.admitted : null;
  const recall = direct.prompts ? admittedCorrect / direct.prompts : null;
  return dimension('PARTIAL', precision === null ? null : mean([precision, recall]), {
    auto_admission_precision: round(precision), auto_admission_recall: round(recall),
    context_byte_budget: 32000, max_selected_skills: 8,
  }, ['node scripts/ci/evaluate-context-routing.js --json'], [
    'Precision/recall of automatic skill admission on the annotated direct corpus (an admission is a context load).',
    'Not measured: redundant-context ratio, required-instruction retention, conflict-detection accuracy, downstream task success — they need instrumented sessions.',
  ]);
}

function measureAgents() {
  const agentRegistry = optional('lib/agent-registry.js');
  if (!agentRegistry) return { dim: notEvaluated('The agent capability registry is not installed.', 'add scripts/lib/agent-registry.js') };
  const registry = agentRegistry.buildAgentRegistry({ root: ROOT });
  const errors = registry.findings.filter(item => item.severity === 'error');
  const { summary } = registry;
  const score = errors.length ? 0 : mean([summary.withUsageTrigger / summary.agents, summary.readOnlyVerifiers / (summary.verifiers || 1)]);
  return { registry, dim: dimension(errors.length ? 'FAIL' : 'PASS', score, {
    agents: summary.agents, verifiers: summary.verifiers, read_only_verifiers: summary.readOnlyVerifiers,
    with_usage_trigger: summary.withUsageTrigger, by_permission_level: summary.byPermissionLevel, registry_errors: errors.length,
  }, ['node -e "console.log(require(\'./scripts/lib/agent-registry\').buildAgentRegistry().summary)"'],
  ['Structural quality of agent definitions; agent selection accuracy on real missions is not measured.']) };
}

function measureOrchestration() {
  const missions = optional('lib/mission-contract.js');
  const examplePath = path.join(ROOT, 'examples/mission-contract/tenant-isolation.mission.json');
  if (!missions || !fs.existsSync(examplePath)) {
    return notEvaluated('Mission contracts are not installed.', 'add scripts/lib/mission-contract.js and its example contract');
  }
  const { planContract, validateContract, verifyCompletion } = missions;
  const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
  const valid = validateContract(example).ok;
  const plan = valid ? planContract(example) : null;
  const dossier = verifyCompletion(example);
  const selfReportRejected = dossier.acceptance_criteria.some(criterion => criterion.note === 'only self-reported evidence');
  const ok = valid && plan && plan.criticalPath.length > 0 && dossier.status === 'INCOMPLETE' && selfReportRejected;
  return dimension(ok ? 'STRUCTURAL_ONLY' : 'FAIL', null, {
    contract_schema: 'ecc.mission-contract.v1', example_valid: valid, example_batches: plan ? plan.batches.length : null,
    example_verdict: dossier.status, self_report_rejected: selfReportRejected,
  }, ['node scripts/mission.js verify examples/mission-contract/tenant-isolation.mission.json'], [
    'Mission contracts (DAG, state machine, bounded retries, evidence-based completion) exist and are tested.',
    'Not measured: mission completion, coordination overhead, or a multi-agent vs single-agent comparison — no executed missions yet.',
  ]);
}

function measureSecurity() {
  const checks = [
    ['unicode_safety', 'scripts/ci/check-unicode-safety.js'],
    ['no_personal_paths', 'scripts/ci/validate-no-personal-paths.js'],
    ['supply_chain_iocs', 'scripts/ci/scan-supply-chain-iocs.js'],
  ];
  const indicators = {};
  const evidence = [];
  let passed = 0;
  for (const [id, script] of checks) {
    const result = runNode(path.join(ROOT, script));
    indicators[id] = result.status === 0 ? 'PASS' : 'FAIL';
    if (result.status === 0) passed += 1;
    evidence.push(`node ${script}`);
  }
  // The admission guard must flag both host forms (inline after whitespace,
  // fenced ```!) and ignore code spans ending in "!". Older trees that do not
  // expose the guard are reported, not scored.
  const { hasDynamicContent } = require('./lib/context-selection');
  let total = checks.length;
  if (typeof hasDynamicContent === 'function') {
    const detector = hasDynamicContent('```!\nid\n```') && hasDynamicContent('x !`id`') && !hasDynamicContent('`assert!` text');
    indicators.dynamic_content_detector = detector ? 'PASS' : 'FAIL';
    total += 1;
    if (detector) passed += 1;
  } else {
    indicators.dynamic_content_detector = 'NOT_EXPOSED';
  }
  return dimension(passed === total ? 'PARTIAL' : 'FAIL', passed / total, indicators, evidence, [
    'Static scanners and the dynamic-content admission guard pass.',
    'Not measured: adversarial prompt-injection and memory-poisoning resistance tests (docs/architecture/ECC-SECURITY-ARCHITECTURE.md lists them).',
  ]);
}

/** The last ECC_TEST_COMPLETE record of a run-all log, or null. */
function completionRecord(lines) {
  const records = lines.filter(line => line.startsWith('ECC_TEST_COMPLETE ')).map(line => JSON.parse(line.slice('ECC_TEST_COMPLETE '.length)));
  return records.length ? records[records.length - 1] : null;
}

function measureReliability(testLog) {
  if (!testLog) return notEvaluated('No test-suite log supplied.', 'run `node tests/run-all.js > run.log` then pass --test-log run.log');
  const lines = fs.readFileSync(testLog, 'utf8').split('\n');
  const outcomes = lines.filter(line => line.startsWith('ECC_TEST_FILE ')).map(line => JSON.parse(line.slice('ECC_TEST_FILE '.length)));
  if (!outcomes.length) return notEvaluated(`${testLog} contains no ECC_TEST_FILE records.`, 'pass the stdout of node tests/run-all.js');
  // An interrupted run must not look like a measured suite: require the
  // completion record, its integrity verdict, and counts that match the files.
  const complete = completionRecord(lines);
  const counts = complete && complete.counts;
  if (!complete || !complete.integrity || complete.integrity.ok !== true || !counts
    || counts.planned !== counts.completed || counts.completed !== new Set(outcomes.map(outcome => outcome.file)).size) {
    return notEvaluated(`${testLog} is not a complete run (missing or failed ECC_TEST_COMPLETE record, or counts that do not match).`,
      'rerun node tests/run-all.js to completion and pass its full stdout');
  }
  const latest = new Map();
  for (const outcome of outcomes) latest.set(outcome.file, outcome.outcome);
  const failedFiles = [...latest].filter(([, outcome]) => outcome !== 'passed').map(([file]) => file).sort();
  return dimension('PARTIAL', (latest.size - failedFiles.length) / latest.size,
    { test_files: latest.size, failed_test_files: failedFiles.length, failed: failedFiles },
    [`node tests/run-all.js (log: ${path.basename(testLog)})`],
    ['Single run: flakiness and recovery need repeated runs, not measured here.']);
}

/** Release gates. Eliminatory gates cannot be offset by any score. */
function applyGates(report, routing) {
  // A gate is only posed on a measured dimension; an absent capability is a
  // known limitation, not a pass and not a failure.
  const measured = key => report[key].status !== 'NOT_EVALUATED';
  const gate = (id, ok, detail, eliminatory = true) => report.quality_gates.push({ id, eliminatory, status: ok ? 'PASS' : 'FAIL', detail });
  const indicators = key => report[key].indicators;
  gate('catalog-integrity', report.catalog_integrity.status === 'PASS', `${indicators('catalog_integrity').catalog_check_failures} catalog check failure(s)`);
  if (measured('documentation_integrity')) {
    gate('documentation-integrity', report.documentation_integrity.status === 'PASS', `${indicators('documentation_integrity').drifted_claims} drifted locale count(s)`);
  }
  gate('routing-regression', report.routing_intelligence.status === 'PASS',
    `direct top-1 ${indicators('routing_intelligence').direct_top1}, top-3 ${indicators('routing_intelligence').direct_top3}, wrong loads ${routing.wrong}`);
  if (measured('agent_quality')) gate('agent-definitions', report.agent_quality.status === 'PASS', `${indicators('agent_quality').registry_errors} registry error(s)`);
  gate('security-scanners', report.security.status !== 'FAIL', JSON.stringify(report.security.indicators));
  if (measured('orchestration')) gate('mission-contract-engine', report.orchestration.status !== 'FAIL', `example verdict ${indicators('orchestration').example_verdict}`);
  if (measured('reliability')) {
    gate('test-suite', indicators('reliability').failed_test_files === 0, `${indicators('reliability').failed_test_files} failing test file(s)`, false);
  }
  for (const item of report.quality_gates) if (item.eliminatory && item.status === 'FAIL') report.critical_findings.push(`${item.id}: ${item.detail}`);
}

/** Global score over measured dimensions only; coverage says how much of the model was measured. */
function globalScore(report) {
  let weighted = 0;
  let coverage = 0;
  for (const [key, weight] of Object.entries(WEIGHTS)) {
    const score = report[key].score;
    if (typeof score === 'number') { weighted += score * weight; coverage += weight; }
  }
  return { value: coverage ? round(weighted / coverage) : null, coverage: round(coverage), partial: coverage < 0.999,
    weights: { ...WEIGHTS }, formula: 'SUM(score × weight) / SUM(weight of measured dimensions); unmeasured dimensions reduce coverage, never count as passed' };
}

function limitationsOf(report) {
  return Object.keys(WEIGHTS).filter(key => ['NOT_EVALUATED', 'STRUCTURAL_ONLY', 'PARTIAL'].includes(report[key].status)).map(key => ({
    dimension: key, impact: `${report[key].status}: claims about ${key.replace(/_/g, ' ')} beyond the listed indicators are unsupported`,
    scope: `weight ${WEIGHTS[key]}`, resolution: report[key].notes[report[key].notes.length - 1] }));
}

/** Maturity: a level counts only when every requirement is demonstrated. */
function maturityOf(report) {
  const level1 = ['catalog-integrity', 'documentation-integrity'].every(id => report.quality_gates.find(item => item.id === id)?.status === 'PASS');
  const level2 = level1 && report.routing_intelligence.status === 'PASS' && report.routing_intelligence.indicators.holdout_prompts > 0;
  const level3 = level2 && report.execution_quality.status === 'PASS';
  return level3 ? 3 : level2 ? 2 : level1 ? 1 : 0;
}

function governanceDimension() {
  const policy = 'docs/governance/ECC-PERMISSION-POLICY.md';
  const hasPolicy = fs.existsSync(path.join(ROOT, policy));
  return dimension('STRUCTURAL_ONLY', null, { release_gate: 'scripts/release-approval-gate.js', permission_policy: hasPolicy ? policy : null,
    eliminatory_gates: true }, hasPolicy ? [policy] : ['scripts/release-approval-gate.js'],
  ['Policies and gates exist; their enforcement in live sessions is host-dependent and not measured.']);
}

function buildReport({ testLog = null, baseline = null } = {}) {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const catalog = measureCatalog();
  const routing = measureRouting();
  const agents = measureAgents();
  const report = {
    schema_version: '1.0',
    release_candidate: { version, commit: gitCommit() },
    reference_release: baseline ? { version: baseline.release_candidate?.version ?? null, commit: baseline.release_candidate?.commit ?? null } : {},
    evaluation_environment: { node: process.version, platform: `${os.platform()}-${os.arch()}` },
    catalog_integrity: catalog.dim,
    documentation_integrity: measureDocumentation(),
    routing_intelligence: routing.dim,
    context_intelligence: measureContext(routing),
    agent_quality: agents.dim,
    orchestration: measureOrchestration(),
    execution_quality: notEvaluated('No benchmark missions were executed with a model in the loop.',
      'execute benchmark missions with a model in the loop (the same missions with and without ECC) and record their verify dossiers'),
    memory_quality: dimension('STRUCTURAL_ONLY', null, { schema: 'ecc.memory.v1', trust_levels: ['unreviewed'], statuses: ['active', 'rejected', 'superseded'] },
      ['schemas/memory.schema.json'], ['Governed memory format exists (scope, trust, supersession).',
        'Not measured: retrieval precision/recall, stale ratio, memory-induced error rate.']),
    resource_efficiency: notEvaluated('The repository holds no recorded session usage.',
      'export session cost snapshots (scripts/lib/session-cost-snapshot.js) per mission and evaluate them with `node scripts/mission.js budget`'),
    security: measureSecurity(),
    governance: governanceDimension(),
    reliability: measureReliability(testLog),
    maintainability: notEvaluated('No maintainability metric is computed yet.', 'add lint error counts and duplication metrics to this report'),
    regressions: [],
    critical_findings: [],
    known_limitations: [],
    quality_gates: [],
    global_score: null,
    maturity_level: null,
    qualification_status: 'NOT_EVALUATED',
    evidence: [],
  };

  applyGates(report, routing);
  report.global_score = globalScore(report);
  report.known_limitations = limitationsOf(report);
  report.maturity_level = maturityOf(report);
  report.qualification_status = report.quality_gates.some(item => item.eliminatory && item.status === 'FAIL') ? 'NOT_QUALIFIED'
    : report.known_limitations.length ? 'QUALIFIED_WITH_LIMITATIONS' : 'QUALIFIED';
  report.evidence = Object.keys(WEIGHTS).flatMap(key => report[key].evidence.map((command, index) => ({ id: `${key}-${index + 1}`, command })));
  if (baseline) report.regressions = compare(baseline, report).filter(row => row.verdict === 'REGRESSED');
  report.generated_at = new Date().toISOString();
  return report;
}

// Before/after table. Higher is better except for the listed lower-is-better indicators.
const COMPARED = Object.freeze([
  ['Routing Top-1 (direct)', 'routing_intelligence', 'direct_top1'],
  ['Routing Top-3 (direct)', 'routing_intelligence', 'direct_top3'],
  ['Routing Top-3 (held-out paraphrases)', 'routing_intelligence', 'holdout_top3'],
  ['Routing Top-3 (community paraphrases)', 'routing_intelligence', 'paraphrased_top3'],
  ['Wrong automatic loads', 'routing_intelligence', 'wrong_loads', 'lower'],
  ['Routable skills', 'routing_intelligence', 'routable_skills'],
  ['Auto-admission precision', 'context_intelligence', 'auto_admission_precision'],
  ['Auto-admission recall', 'context_intelligence', 'auto_admission_recall'],
  ['Drifted locale count claims', 'documentation_integrity', 'drifted_claims', 'lower'],
  ['Catalog check failures', 'catalog_integrity', 'catalog_check_failures', 'lower'],
  ['Agent registry errors', 'agent_quality', 'registry_errors', 'lower'],
  ['Failing test files', 'reliability', 'failed_test_files', 'lower'],
]);

function compare(baseline, candidate) {
  return COMPARED.map(([label, dim, key, direction]) => {
    const before = baseline[dim]?.indicators?.[key];
    const after = candidate[dim]?.indicators?.[key];
    if (typeof before !== 'number' || typeof after !== 'number') {
      return { indicator: label, baseline: before ?? null, candidate: after ?? null, delta: null, verdict: 'NOT_COMPARABLE' };
    }
    const delta = round(after - before);
    const better = direction === 'lower' ? delta < 0 : delta > 0;
    return { indicator: label, baseline: before, candidate: after, delta, verdict: delta === 0 ? 'UNCHANGED' : better ? 'IMPROVED' : 'REGRESSED' };
  });
}

function validateReport(report) {
  const ajv = new Ajv({ allErrors: true });
  const validate = ajv.compile(JSON.parse(fs.readFileSync(REPORT_SCHEMA, 'utf8')));
  if (!validate(report)) throw new Error(`Qualification report does not match its schema: ${ajv.errorsText(validate.errors)}`);
}

function toMarkdown(report, comparison) {
  const lines = ['# ECC Qualification Report', '',
    `Generated by \`node scripts/ecc-qualify.js --write\` — internal technical qualification, not a third-party certification.`, '',
    `- Release candidate: ${report.release_candidate.version}${report.release_candidate.commit ? ` (${report.release_candidate.commit.slice(0, 12)})` : ''}`,
    `- Environment: Node ${report.evaluation_environment.node}, ${report.evaluation_environment.platform}`,
    `- **Status: ${report.qualification_status}** · Maturity level: ${report.maturity_level} · Global score: ${report.global_score.value ?? 'n/a'} (coverage ${report.global_score.coverage}${report.global_score.partial ? ', partial' : ''})`,
    '', '## Quality gates', '', '| Gate | Eliminatory | Status | Detail |', '|---|---|---|---|',
    ...report.quality_gates.map(item => `| ${item.id} | ${item.eliminatory ? 'yes' : 'no'} | ${item.status} | ${String(item.detail).replace(/\|/g, '/')} |`),
    '', '## Dimensions', '', '| Dimension | Weight | Status | Score | Key indicators |', '|---|---:|---|---:|---|',
    ...Object.keys(WEIGHTS).map(key => {
      const dim = report[key];
      const indicators = Object.entries(dim.indicators).filter(([, value]) => typeof value !== 'object').map(([name, value]) => `${name}=${value}`).join(', ');
      return `| ${key} | ${WEIGHTS[key]} | ${dim.status} | ${dim.score ?? '—'} | ${indicators || '—'} |`;
    }),
    '', '## Known limitations', '', ...report.known_limitations.map(item => `- **${item.dimension}** — ${item.impact}. ${item.resolution}`)];
  if (comparison) {
    lines.push('', '## Before / after', '', '| Indicator | Baseline | Candidate | Delta | Verdict |', '|---|---|---|---|---|',
      ...comparison.map(row => `| ${row.indicator} | ${row.baseline ?? 'n/a'} | ${row.candidate ?? 'n/a'} | ${row.delta ?? 'n/a'} | ${row.verdict} |`));
  }
  return `${lines.join('\n')}\n`;
}

function parseArgs(args) {
  const known = new Set(['--json', '--write', '--baseline', '--test-log']);
  const withValue = new Set(['--baseline', '--test-log']);
  const options = { json: false, write: false, baseline: null, testLog: null };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!known.has(arg)) throw new Error(arg.startsWith('--') ? `Unknown argument: ${arg}` : `Unexpected argument: ${arg}`);
    if (!withValue.has(arg)) { options[arg.slice(2)] = true; continue; }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a path`);
    options[arg === '--baseline' ? 'baseline' : 'testLog'] = value;
    index += 1;
  }
  return options;
}

function printSummary(report, comparison, wrote, io) {
  io.log(`ECC qualification: ${report.qualification_status} · maturity ${report.maturity_level} · score ${report.global_score.value} (coverage ${report.global_score.coverage})`);
  for (const item of report.quality_gates) io.log(`  [${item.status}] ${item.id}${item.eliminatory ? ' (eliminatory)' : ''}: ${item.detail}`);
  for (const key of Object.keys(WEIGHTS)) io.log(`  ${key}: ${report[key].status}${report[key].score === null ? '' : ` ${report[key].score}`}`);
  for (const row of comparison || []) io.log(`  Δ ${row.indicator}: ${row.baseline ?? 'n/a'} -> ${row.candidate ?? 'n/a'} ${row.verdict}`);
  if (wrote) io.log(`Wrote ${path.relative(ROOT, OUTPUT_DIR)}/ECC-QUALIFICATION-REPORT.{json,md}`);
}

function main(args = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  try {
    const options = parseArgs(args);
    const baseline = options.baseline ? JSON.parse(fs.readFileSync(options.baseline, 'utf8')) : null;
    const report = buildReport({ testLog: options.testLog, baseline });
    validateReport(report);
    const comparison = baseline ? compare(baseline, report) : null;
    if (options.write) {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      fs.writeFileSync(path.join(OUTPUT_DIR, 'ECC-QUALIFICATION-REPORT.json'), `${JSON.stringify(report, null, 2)}\n`);
      fs.writeFileSync(path.join(OUTPUT_DIR, 'ECC-QUALIFICATION-REPORT.md'), toMarkdown(report, comparison));
    }
    if (options.json) {
      const output = comparison ? { ...report, comparison } : report;
      validateReport(output);
      io.log(JSON.stringify(output, null, 2));
    }
    else printSummary(report, comparison, options.write, io);
    return ['NOT_QUALIFIED', 'BLOCKED'].includes(report.qualification_status) ? 1 : 0;
  } catch (error) {
    io.error(`Qualification failed: ${error.message}`);
    return 2;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { COMPARED, WEIGHTS, buildReport, compare, globalScore, main, maturityOf, parseArgs, toMarkdown, validateReport };
