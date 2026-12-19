'use strict';

// Mission contracts: DAG, state machine, budget, evidence-based completion.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  TRANSITIONS, evaluateBudget, planContract, transitionTask, validateContract, verifyCompletion,
} = require('../../scripts/lib/mission-contract');
const { main } = require('../../scripts/mission');

const EXAMPLE = path.join(__dirname, '../../examples/mission-contract/tenant-isolation.mission.json');
const example = () => JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
const codes = result => result.issues.map(item => item.code);

function minimal(overrides = {}) {
  return {
    schema: 'ecc.mission-contract.v1', mission_id: 'm1', version: 1, objective: 'Ship X',
    scope: { in: ['x'] },
    requirements: [{ id: 'REQ-1', text: 'X works', mandatory: true, acceptance_criteria: ['AC-1'] }],
    acceptance_criteria: [{ id: 'AC-1', description: 'test passes', mandatory: true }],
    tasks: [
      { id: 'a', objective: 'design', dependencies: [], requirements: ['REQ-1'], owner: 'architect', state: 'VERIFIED' },
      { id: 'b', objective: 'build', dependencies: ['a'], requirements: ['REQ-1'], acceptance_criteria: ['AC-1'], owner: 'builder', state: 'VERIFIED' },
    ],
    evidence: [{ id: 'e1', criterion: 'AC-1', type: 'automated-test', reference: 'npm test', result: 'PASS', produced_by: 'ci' }],
    review: { status: 'APPROVED', reviewer: 'code-reviewer' },
    ...overrides,
  };
}

test('the shipped example contract validates', () => {
  const result = validateContract(example());
  assert.equal(result.ok, true, JSON.stringify(result.issues));
});

test('schema violations are reported without semantic checks', () => {
  const result = validateContract({ ...minimal(), tasks: [{ id: 'a', objective: 'x', dependencies: [], state: 'DONE' }] });
  assert.equal(result.ok, false);
  assert.ok(codes(result).every(code => code === 'SCHEMA'));
});

test('graph defects: unknown, self and circular dependencies', () => {
  const contract = minimal({ tasks: [
    { id: 'a', objective: 'one', dependencies: ['c'], requirements: ['REQ-1'], state: 'PLANNED' },
    { id: 'b', objective: 'two', dependencies: ['a', 'b', 'ghost'], state: 'PLANNED' },
    { id: 'c', objective: 'three', dependencies: ['b'], state: 'PLANNED' },
  ] });
  const result = validateContract(contract);
  assert.equal(result.ok, false);
  for (const code of ['UNKNOWN_DEPENDENCY', 'SELF_DEPENDENCY', 'DEPENDENCY_CYCLE']) assert.ok(codes(result).includes(code), code);
  assert.match(result.issues.find(item => item.code === 'DEPENDENCY_CYCLE').message, /a -> c -> b -> a/);
});

test('requirements must be verifiable and planned; references must resolve', () => {
  const contract = minimal({
    requirements: [
      { id: 'REQ-1', text: 'X', mandatory: true, acceptance_criteria: [] },
      { id: 'REQ-2', text: 'Y', mandatory: true, acceptance_criteria: ['AC-9'] },
    ],
  });
  const result = validateContract(contract);
  for (const code of ['UNVERIFIABLE_REQUIREMENT', 'UNKNOWN_CRITERION', 'UNPLANNED_REQUIREMENT']) assert.ok(codes(result).includes(code), code);
});

test('self-review is a warning, and an error on critical missions', () => {
  const tasks = minimal().tasks.map(task => ({ ...task, reviewer: task.owner }));
  assert.deepEqual(validateContract(minimal({ tasks })).issues.map(item => [item.code, item.severity])[0], ['REVIEW_NOT_INDEPENDENT', 'warning']);
  const critical = validateContract(minimal({ tasks, complexity_level: 'L4' }));
  assert.equal(critical.ok, false);
  assert.ok(codes(critical).includes('REVIEW_NOT_INDEPENDENT'));
});

test('a task cannot exceed the contract permission ceiling', () => {
  const tasks = minimal().tasks.map(task => ({ ...task, permission_level: 'P4' }));
  const result = validateContract(minimal({ tasks, permissions: { max_level: 'P3' } }));
  assert.ok(codes(result).includes('PERMISSION_EXCEEDED'));
});

test('plan: parallel batches, critical path and dependency gating', () => {
  const plan = planContract(example());
  assert.deepEqual(plan.batches, [['T1'], ['T2', 'T5'], ['T3'], ['T4']]);
  assert.deepEqual(plan.criticalPath, ['T1', 'T2', 'T3', 'T4']);
  assert.equal(plan.criticalPathLength, 8);
  assert.deepEqual(plan.ready, ['T5']);
  assert.deepEqual(plan.blocked, [{ id: 'T4', waitingOn: ['T3'], impossible: [] }]);
  assert.throws(() => planContract(minimal({ tasks: [{ id: 'a', objective: 'x', dependencies: ['a'], requirements: ['REQ-1'], state: 'PLANNED' }] })),
    /SELF_DEPENDENCY/);
});

test('state machine: only allowed transitions, terminal states stay terminal', () => {
  assert.deepEqual(TRANSITIONS.VERIFIED, []);
  assert.deepEqual(TRANSITIONS.CANCELLED, []);
  const contract = example();
  assert.throws(() => transitionTask(contract, 'T1', 'RUNNING'), /VERIFIED -> RUNNING is not allowed/);
  assert.throws(() => transitionTask(contract, 'T5', 'DONE'), /Unknown task state/);
  assert.throws(() => transitionTask(contract, 'nope', 'READY'), /Unknown task/);
  assert.throws(() => transitionTask(contract, 'T4', 'READY'), /unverified prerequisites T3/);
  const next = transitionTask(contract, 'T5', 'READY');
  assert.equal(next.tasks.find(task => task.id === 'T5').state, 'READY');
  assert.equal(contract.tasks.find(task => task.id === 'T5').state, 'PLANNED', 'input is not mutated');
});

test('recovery is bounded: no infinite retry loop', () => {
  let contract = minimal({ budget: { max_retries: 2 }, tasks: [
    { id: 'a', objective: 'flaky', dependencies: [], requirements: ['REQ-1'], acceptance_criteria: ['AC-1'], state: 'FAILED', attempts: 0 },
  ] });
  for (let round = 1; round <= 2; round += 1) {
    contract = transitionTask(contract, 'a', 'RETRY_PENDING');
    assert.equal(contract.tasks[0].attempts, round);
    contract = transitionTask(transitionTask(transitionTask(contract, 'a', 'READY'), 'a', 'RUNNING'), 'a', 'FAILED');
  }
  assert.throws(() => transitionTask(contract, 'a', 'RETRY_PENDING'), /exhausted its 2 retries/);
  assert.equal(transitionTask(contract, 'a', 'CANCELLED').tasks[0].state, 'CANCELLED');
});

test('budget: null is unconfigured, not unlimited; defaults apply; overruns are reported', () => {
  const budget = { max_input_tokens: 1000, max_model_calls: null, max_retries: null };
  const result = evaluateBudget(budget, { input_tokens: 1500, model_calls: 999 }, { max_model_calls: 50 });
  assert.equal(result.status, 'EXCEEDED');
  assert.deepEqual(result.exceeded.map(item => [item.key, item.source]), [['max_input_tokens', 'contract'], ['max_model_calls', 'default']]);
  assert.ok(result.unconfigured.includes('max_retries'));
  assert.equal(evaluateBudget({}, {}).status, 'UNCONFIGURED');
  const within = evaluateBudget({ max_tool_calls: 10 }, {});
  assert.equal(within.status, 'WITHIN');
  assert.deepEqual(within.unmeasured, ['max_tool_calls']);
});

test('completion: self-reported evidence never verifies, done tasks do not satisfy requirements', () => {
  const dossier = verifyCompletion(example());
  assert.equal(dossier.status, 'INCOMPLETE');
  const ac2 = dossier.acceptance_criteria.find(criterion => criterion.id === 'AC-002');
  assert.equal(ac2.status, 'UNVERIFIED');
  assert.equal(ac2.note, 'only self-reported evidence');
  assert.deepEqual(dossier.unverified_requirements, ['REQ-001', 'REQ-002']);
  assert.equal(dossier.traceability.find(row => row.requirement === 'REQ-002').status, 'BLOCKED');
  assert.equal(dossier.failures[0].category, 'IMPLEMENTATION_DEFECT');
});

test('completion verdicts: VERIFIED, COMPLETED_UNVERIFIED, FAILED, BLOCKED, INVALID', () => {
  assert.equal(verifyCompletion(minimal()).status, 'VERIFIED');
  assert.equal(verifyCompletion(minimal({ review: { status: 'PENDING', reviewer: 'code-reviewer' } })).status, 'COMPLETED_UNVERIFIED');
  const selfApproved = verifyCompletion(minimal({ review: { status: 'APPROVED', reviewer: 'builder' } }));
  assert.equal(selfApproved.status, 'COMPLETED_UNVERIFIED');
  assert.match(selfApproved.known_limitations.join(' '), /not independent/);
  const failing = [{ id: 'e2', criterion: 'AC-1', type: 'automated-test', reference: 'npm test', result: 'FAIL', produced_by: 'ci' }];
  assert.equal(verifyCompletion(minimal({ evidence: [...minimal().evidence, ...failing] })).status, 'FAILED');
  const eliminatory = minimal({ acceptance_criteria: [{ id: 'AC-1', description: 'no leak', mandatory: true, eliminatory: true }], evidence: failing });
  assert.equal(verifyCompletion(eliminatory).status, 'BLOCKED');
  assert.equal(verifyCompletion({ schema: 'nope' }).status, 'INVALID');
});

test('CLI: exit codes and dry-run transitions', () => {
  const lines = [];
  const io = { log: line => lines.push(line), error: line => lines.push(line) };
  assert.equal(main(['validate', EXAMPLE], io), 0);
  assert.equal(main(['plan', EXAMPLE, '--json'], io), 0);
  assert.deepEqual(JSON.parse(lines.at(-1)).criticalPath, ['T1', 'T2', 'T3', 'T4']);
  assert.equal(main(['verify', EXAMPLE], io), 1, 'an incomplete mission is not a success');
  assert.equal(main(['transition', EXAMPLE, 'T4', 'READY'], io), 1);
  assert.equal(main(['frobnicate', EXAMPLE], io), 2);
  assert.equal(main(['budget', EXAMPLE], io), 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-mission-'));
  try {
    const usage = path.join(dir, 'usage.json');
    fs.writeFileSync(usage, JSON.stringify({ input_tokens: 500000 }));
    assert.equal(main(['budget', EXAMPLE, '--usage', usage], io), 1);
    const copy = path.join(dir, 'm.json');
    fs.copyFileSync(EXAMPLE, copy);
    assert.equal(main(['transition', copy, 'T5', 'READY', '--write'], io), 0);
    assert.equal(JSON.parse(fs.readFileSync(copy, 'utf8')).tasks.find(task => task.id === 'T5').state, 'READY');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a mandatory requirement linked only to optional criteria still blocks VERIFIED', () => {
  const contract = minimal({
    requirements: [{ id: 'REQ-1', text: 'X works', mandatory: true, acceptance_criteria: ['AC-1'] }],
    acceptance_criteria: [{ id: 'AC-1', description: 'optional check', mandatory: false }],
    evidence: [],
  });
  const dossier = verifyCompletion(contract);
  assert.equal(dossier.status, 'INCOMPLETE');
  assert.deepEqual(dossier.unverified_requirements, ['REQ-1']);
  const failing = [{ id: 'e1', criterion: 'AC-1', type: 'automated-test', reference: 'npm test', result: 'FAIL', produced_by: 'ci' }];
  assert.equal(verifyCompletion({ ...contract, evidence: failing }).status, 'FAILED');
});

test('transitions refuse an invalid contract', () => {
  const contract = minimal({ permissions: { max_level: 'P2' },
    tasks: minimal().tasks.map(task => ({ ...task, state: 'PLANNED', permission_level: 'P3' })) });
  assert.throws(() => transitionTask(contract, 'a', 'READY'), /invalid: PERMISSION_EXCEEDED/);
});

test('budget inputs are validated at the boundary', () => {
  assert.throws(() => evaluateBudget({}, {}, { max_input_tokens: 'lots' }), /defaults: max_input_tokens must be a non-negative number or null/);
  assert.throws(() => evaluateBudget({}, { input_tokens: -1 }), /usage: input_tokens/);
  assert.throws(() => evaluateBudget({}, { tokens: 5 }), /usage: unknown key tokens/);
  assert.throws(() => evaluateBudget({ max_retries: Infinity }, {}), /budget: max_retries/);
  assert.throws(() => evaluateBudget({}, [], {}), /usage: expected an object/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-mission-'));
  try {
    const usage = path.join(dir, 'usage.json');
    const defaults = path.join(dir, 'defaults.json');
    fs.writeFileSync(usage, JSON.stringify({ input_tokens: 10 }));
    fs.writeFileSync(defaults, JSON.stringify({ max_input_tokens: 'lots' }));
    const errors = [];
    assert.equal(main(['budget', EXAMPLE, '--usage', usage, '--defaults', defaults], { log: () => {}, error: line => errors.push(line) }), 1);
    assert.match(errors.join('\n'), /defaults: max_input_tokens/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
