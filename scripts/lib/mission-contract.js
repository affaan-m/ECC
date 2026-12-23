'use strict';

// Verifiable mission contracts.
//
// The JSON schema (schemas/mission-contract.schema.json) checks shape. This
// module checks what a schema cannot: the task graph (unknown or circular
// dependencies, duplicates, parallel batches, critical path), the task state
// machine (allowed transitions, bounded retries, dependency gating), budgets
// (null is "not configured", never "unlimited"), and evidence-based completion
// with a requirement traceability matrix. Everything is deterministic and
// dependency-free apart from ajv, so verdicts are reproducible.

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');

const SCHEMA_PATH = path.join(__dirname, '../../schemas/mission-contract.schema.json');

const TASK_STATES = Object.freeze(['PLANNED', 'READY', 'RUNNING', 'BLOCKED', 'FAILED', 'RETRY_PENDING',
  'COMPLETED', 'VERIFIED', 'REJECTED', 'CANCELLED']);

// Allowed transitions. VERIFIED and CANCELLED are terminal; REJECTED (a review
// refused the result) can only go back through RETRY_PENDING, which is bounded.
const TRANSITIONS = Object.freeze({
  PLANNED: ['READY', 'BLOCKED', 'CANCELLED'],
  READY: ['RUNNING', 'BLOCKED', 'CANCELLED'],
  RUNNING: ['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'],
  BLOCKED: ['READY', 'CANCELLED'],
  FAILED: ['RETRY_PENDING', 'CANCELLED'],
  RETRY_PENDING: ['READY', 'CANCELLED'],
  COMPLETED: ['VERIFIED', 'REJECTED'],
  REJECTED: ['RETRY_PENDING', 'CANCELLED'],
  VERIFIED: [],
  CANCELLED: [],
});

const DEFAULT_MAX_RETRIES = 2;

// Evidence that cannot verify a criterion on its own: a claim by the actor
// that did the work is not proof.
const NON_PROBATIVE_EVIDENCE = new Set(['self-report']);

const FAILURE_TAXONOMY = Object.freeze(['INTENT_MISUNDERSTANDING', 'CONTEXT_MISSING', 'CONTEXT_POLLUTION',
  'WRONG_SKILL_SELECTION', 'WRONG_AGENT_SELECTION', 'INVALID_PLANNING', 'DEPENDENCY_FAILURE', 'TOOL_FAILURE',
  'IMPLEMENTATION_DEFECT', 'VERIFICATION_FAILURE', 'SECURITY_VIOLATION', 'REQUIREMENT_OMISSION',
  'RESOURCE_EXHAUSTION', 'MODEL_LIMITATION', 'ENVIRONMENT_LIMITATION']);

const BUDGET_KEYS = Object.freeze(['max_input_tokens', 'max_output_tokens', 'max_model_calls', 'max_tool_calls',
  'max_execution_time_seconds', 'max_estimated_cost', 'max_retries']);
const USAGE_KEY = Object.freeze({ max_input_tokens: 'input_tokens', max_output_tokens: 'output_tokens',
  max_model_calls: 'model_calls', max_tool_calls: 'tool_calls', max_execution_time_seconds: 'execution_time_seconds',
  max_estimated_cost: 'estimated_cost', max_retries: 'retries' });

let compiledSchema = null;
function schemaValidator() {
  if (!compiledSchema) {
    const ajv = new Ajv({ allErrors: true });
    compiledSchema = ajv.compile(JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')));
  }
  return compiledSchema;
}

const issue = (severity, code, message, ref) => ({ severity, code, message, ...(ref ? { ref } : {}) });

/** Find one dependency cycle (as an id path) or null, deterministically. */
function findCycle(tasks) {
  const deps = new Map(tasks.map(task => [task.id, task.dependencies.filter(dep => tasks.some(t => t.id === dep))]));
  const state = new Map();
  const stack = [];
  function visit(id) {
    state.set(id, 'open');
    stack.push(id);
    for (const dep of deps.get(id) || []) {
      if (state.get(dep) === 'open') return [...stack.slice(stack.indexOf(dep)), dep];
      if (!state.has(dep)) {
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(id, 'done');
    return null;
  }
  for (const id of [...deps.keys()].sort()) {
    if (!state.has(id)) {
      const cycle = visit(id);
      if (cycle) return cycle;
    }
  }
  return null;
}

function idIssues(contract) {
  const issues = [];
  const taskIds = new Set();
  for (const task of contract.tasks) {
    if (taskIds.has(task.id)) issues.push(issue('error', 'DUPLICATE_TASK_ID', `Task id ${task.id} is used twice`, task.id));
    taskIds.add(task.id);
  }
  if (new Set(contract.acceptance_criteria.map(item => item.id)).size !== contract.acceptance_criteria.length) {
    issues.push(issue('error', 'DUPLICATE_CRITERION_ID', 'Acceptance criterion ids must be unique'));
  }
  if (new Set(contract.requirements.map(item => item.id)).size !== contract.requirements.length) {
    issues.push(issue('error', 'DUPLICATE_REQUIREMENT_ID', 'Requirement ids must be unique'));
  }
  return issues;
}

function referenceIssues(owner, refs, known, kind) {
  return refs.filter(ref => !known.has(ref))
    .map(ref => issue('error', kind === 'requirement' ? 'UNKNOWN_REQUIREMENT' : 'UNKNOWN_CRITERION', `${owner} references unknown ${ref}`, owner));
}

function taskIssues(contract, ids) {
  const issues = [];
  const objectives = new Map();
  const critical = ['L4', 'L5'].includes(contract.complexity_level);
  for (const task of contract.tasks) {
    for (const dep of task.dependencies) {
      if (dep === task.id) issues.push(issue('error', 'SELF_DEPENDENCY', `Task ${task.id} depends on itself`, task.id));
      else if (!ids.tasks.has(dep)) issues.push(issue('error', 'UNKNOWN_DEPENDENCY', `Task ${task.id} depends on unknown task ${dep}`, task.id));
    }
    issues.push(...referenceIssues(`Task ${task.id}`, task.requirements || [], ids.requirements, 'requirement'));
    issues.push(...referenceIssues(`Task ${task.id}`, task.acceptance_criteria || [], ids.criteria, 'criterion'));
    const key = task.objective.trim().toLowerCase().replace(/\s+/g, ' ');
    if (objectives.has(key)) issues.push(issue('warning', 'DUPLICATE_WORK', `Tasks ${objectives.get(key)} and ${task.id} share the same objective`, task.id));
    else objectives.set(key, task.id);
    if (task.owner && task.owner === task.reviewer) {
      issues.push(issue(critical ? 'error' : 'warning', 'REVIEW_NOT_INDEPENDENT', `Task ${task.id} is reviewed by its own implementer (${task.owner})`, task.id));
    }
  }
  const cycle = findCycle(contract.tasks);
  if (cycle) issues.push(issue('error', 'DEPENDENCY_CYCLE', `Dependency cycle: ${cycle.join(' -> ')}`));
  return issues;
}

function requirementIssues(contract, ids) {
  const issues = [];
  for (const requirement of contract.requirements) {
    issues.push(...referenceIssues(requirement.id, requirement.acceptance_criteria, ids.criteria, 'criterion'));
    if (requirement.mandatory && !requirement.acceptance_criteria.length) {
      issues.push(issue('error', 'UNVERIFIABLE_REQUIREMENT', `${requirement.id} is mandatory but has no acceptance criterion`, requirement.id));
    }
    if (!contract.tasks.some(task => (task.requirements || []).includes(requirement.id))) {
      issues.push(issue(requirement.mandatory ? 'error' : 'warning', 'UNPLANNED_REQUIREMENT', `${requirement.id} is not covered by any task`, requirement.id));
    }
  }
  for (const criterion of contract.acceptance_criteria) {
    if (!contract.requirements.some(requirement => requirement.acceptance_criteria.includes(criterion.id))) {
      issues.push(issue('warning', 'ORPHAN_CRITERION', `${criterion.id} is not linked to any requirement`, criterion.id));
    }
  }
  return issues;
}

function recordIssues(contract, ids) {
  const issues = [];
  for (const evidence of contract.evidence || []) issues.push(...referenceIssues(`Evidence ${evidence.id}`, [evidence.criterion], ids.criteria, 'criterion'));
  for (const failure of contract.failures || []) {
    if (!ids.tasks.has(failure.task)) issues.push(issue('error', 'UNKNOWN_TASK', `Failure record references unknown task ${failure.task}`, failure.task));
  }
  const maxLevel = contract.permissions && contract.permissions.max_level;
  for (const task of maxLevel ? contract.tasks : []) {
    if (task.permission_level && task.permission_level > maxLevel) {
      issues.push(issue('error', 'PERMISSION_EXCEEDED', `Task ${task.id} needs ${task.permission_level} above the contract maximum ${maxLevel}`, task.id));
    }
  }
  return issues;
}

/** Structural (schema) plus semantic validation. Errors block execution;
 * warnings are reported. */
function validateContract(contract) {
  const validate = schemaValidator();
  if (!validate(contract)) {
    return { ok: false, issues: validate.errors.map(error => issue('error', 'SCHEMA', `${error.instancePath || '/'} ${error.message}`)) };
  }
  const ids = { tasks: new Set(contract.tasks.map(task => task.id)),
    requirements: new Set(contract.requirements.map(item => item.id)),
    criteria: new Set(contract.acceptance_criteria.map(item => item.id)) };
  const issues = [...idIssues(contract), ...taskIssues(contract, ids), ...requirementIssues(contract, ids), ...recordIssues(contract, ids)];
  return { ok: !issues.some(item => item.severity === 'error'), issues };
}

/** Throw with the issue list when a contract is invalid. */
function assertValid(contract) {
  const { ok, issues } = validateContract(contract);
  if (ok) return;
  const error = new Error(`Mission contract is invalid: ${issues.filter(item => item.severity === 'error').map(item => item.code).join(', ')}`);
  error.issues = issues;
  throw error;
}

/** Budget limits, defaults and usage must be plain objects of known keys with
 * non-negative numbers (limits may also be null). Anything else is refused
 * rather than silently compared. */
function checkNumbers(value, keys, label, allowNull) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label}: expected an object`);
  for (const [key, entry] of Object.entries(value)) {
    if (!keys.includes(key)) throw new Error(`Invalid ${label}: unknown key ${key}`);
    const ok = (allowNull && entry === null) || (typeof entry === 'number' && Number.isFinite(entry) && entry >= 0);
    if (!ok) throw new Error(`Invalid ${label}: ${key} must be a non-negative number${allowNull ? ' or null' : ''}`);
  }
}

/** Topological plan: parallel batches, critical path, and what can run now.
 * Throws on a contract that does not validate. */
function planContract(contract) {
  assertValid(contract);
  const { issues } = validateContract(contract);
  const byId = new Map(contract.tasks.map(task => [task.id, task]));
  const remaining = new Map(contract.tasks.map(task => [task.id, new Set(task.dependencies)]));
  const batches = [];
  while (remaining.size) {
    const batch = [...remaining].filter(([, deps]) => deps.size === 0).map(([id]) => id).sort();
    batches.push(batch);
    for (const id of batch) remaining.delete(id);
    for (const deps of remaining.values()) for (const id of batch) deps.delete(id);
  }
  // Critical path: longest estimate-weighted chain.
  const finish = new Map();
  const previous = new Map();
  for (const id of batches.flat()) {
    const task = byId.get(id);
    let best = 0;
    let via = null;
    for (const dep of [...task.dependencies].sort()) {
      if (finish.get(dep) > best) { best = finish.get(dep); via = dep; }
    }
    finish.set(id, best + (task.estimate || 1));
    previous.set(id, via);
  }
  let end = null;
  for (const [id, value] of finish) if (end === null || value > finish.get(end) || (value === finish.get(end) && id < end)) end = id;
  const criticalPath = [];
  for (let cursor = end; cursor; cursor = previous.get(cursor)) criticalPath.unshift(cursor);

  const satisfied = id => byId.get(id).state === 'VERIFIED';
  const dead = id => ['CANCELLED'].includes(byId.get(id).state);
  const ready = [];
  const blocked = [];
  for (const task of contract.tasks) {
    if (!['PLANNED', 'READY', 'BLOCKED', 'RETRY_PENDING'].includes(task.state)) continue;
    const unmet = task.dependencies.filter(dep => !satisfied(dep));
    if (!unmet.length) ready.push(task.id);
    else blocked.push({ id: task.id, waitingOn: unmet, impossible: unmet.filter(dead) });
  }
  return { batches, criticalPath, criticalPathLength: end ? finish.get(end) : 0,
    ready: ready.sort(), blocked: blocked.sort((a, b) => (a.id < b.id ? -1 : 1)), warnings: issues };
}

/** Apply one state transition to a task inside a contract. Returns a new
 * contract; never mutates. Enforces allowed transitions, dependency gating for
 * READY/RUNNING, and a retry ceiling so recovery can never loop forever. */
function transitionTask(contract, taskId, to, { maxRetries } = {}) {
  assertValid(contract);
  if (!TASK_STATES.includes(to)) throw new Error(`Unknown task state: ${to}`);
  const task = contract.tasks.find(candidate => candidate.id === taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  if (!TRANSITIONS[task.state].includes(to)) {
    throw new Error(`Transition ${task.state} -> ${to} is not allowed for ${taskId}`);
  }
  if (to === 'READY' || to === 'RUNNING') {
    const unmet = task.dependencies.filter(dep => contract.tasks.find(t => t.id === dep).state !== 'VERIFIED');
    if (unmet.length) throw new Error(`${taskId} cannot become ${to}: unverified prerequisites ${unmet.join(', ')}`);
  }
  let attempts = task.attempts || 0;
  if (to === 'RETRY_PENDING') {
    const ceiling = maxRetries ?? contract.budget?.max_retries ?? DEFAULT_MAX_RETRIES;
    if (attempts >= ceiling) throw new Error(`${taskId} exhausted its ${ceiling} retr${ceiling === 1 ? 'y' : 'ies'}; escalate or cancel`);
    attempts += 1;
  }
  return { ...contract, tasks: contract.tasks.map(candidate => candidate.id === taskId ? { ...candidate, state: to, attempts } : candidate) };
}

/** Compare usage with the budget. A null or absent limit falls back to the
 * policy default; with no default it is reported as unconfigured — not as
 * permission to consume without bound. */
function evaluateBudget(budget = {}, usage = {}, defaults = {}) {
  checkNumbers(budget, BUDGET_KEYS, 'budget', true);
  checkNumbers(defaults, BUDGET_KEYS, 'defaults', true);
  checkNumbers(usage, Object.values(USAGE_KEY), 'usage', false);
  const exceeded = [];
  const unconfigured = [];
  const measured = [];
  const unmeasured = [];
  for (const key of BUDGET_KEYS) {
    const limit = budget[key] ?? defaults[key] ?? null;
    const used = usage[USAGE_KEY[key]];
    if (limit === null) { unconfigured.push(key); continue; }
    if (typeof used !== 'number') { unmeasured.push(key); continue; }
    measured.push(key);
    if (used > limit) exceeded.push({ key, limit, used, source: budget[key] === null || budget[key] === undefined ? 'default' : 'contract' });
  }
  return { status: exceeded.length ? 'EXCEEDED' : unconfigured.length === BUDGET_KEYS.length ? 'UNCONFIGURED' : 'WITHIN',
    exceeded, unconfigured, unmeasured, measured };
}

/** Evidence dossier and verdict. A criterion is PASS only with probative PASS
 * evidence and no FAIL evidence; a requirement is satisfied only when all its
 * criteria pass — never because its task is marked done. */
function verifyCompletion(contract) {
  const { ok, issues } = validateContract(contract);
  if (!ok) {
    return { mission_id: contract && contract.mission_id, status: 'INVALID', issues, acceptance_criteria: [],
      traceability: [], unverified_requirements: [], review_status: null, known_limitations: [] };
  }
  const evidence = contract.evidence || [];
  const criteria = contract.acceptance_criteria.map(criterion => {
    const items = evidence.filter(item => item.criterion === criterion.id);
    const fail = items.filter(item => item.result === 'FAIL');
    const probative = items.filter(item => item.result === 'PASS' && !NON_PROBATIVE_EVIDENCE.has(item.type));
    const status = fail.length ? 'FAIL' : probative.length ? 'PASS' : 'UNVERIFIED';
    const note = !fail.length && !probative.length && items.some(item => NON_PROBATIVE_EVIDENCE.has(item.type))
      ? 'only self-reported evidence' : undefined;
    return { id: criterion.id, mandatory: criterion.mandatory, eliminatory: Boolean(criterion.eliminatory), status,
      evidence: items.map(item => ({ id: item.id, type: item.type, reference: item.reference, result: item.result })),
      ...(note ? { note } : {}) };
  });
  const byCriterion = new Map(criteria.map(criterion => [criterion.id, criterion]));
  const traceability = contract.requirements.map(requirement => {
    const tasks = contract.tasks.filter(task => (task.requirements || []).includes(requirement.id));
    const statuses = requirement.acceptance_criteria.map(id => byCriterion.get(id).status);
    const notRun = tasks.some(task => !['COMPLETED', 'VERIFIED'].includes(task.state));
    let status = 'PASS';
    if (statuses.includes('FAIL')) status = 'FAIL';
    else if (statuses.includes('UNVERIFIED') || !statuses.length) status = notRun ? 'BLOCKED' : 'UNVERIFIED';
    return { requirement: requirement.id, mandatory: requirement.mandatory, tasks: tasks.map(task => `${task.id}:${task.state}`),
      criteria: requirement.acceptance_criteria, status };
  });
  const review = contract.review || { status: 'PENDING' };
  const implementers = new Set(contract.tasks.map(task => task.owner).filter(Boolean));
  const independent = Boolean(review.reviewer) && !implementers.has(review.reviewer);
  const eliminatoryFailed = criteria.some(criterion => criterion.eliminatory && criterion.status === 'FAIL');
  // A mandatory requirement counts even when it only links optional criteria.
  const mandatoryRows = traceability.filter(row => row.mandatory);
  const mandatoryFailed = criteria.some(criterion => criterion.mandatory && criterion.status === 'FAIL')
    || mandatoryRows.some(row => row.status === 'FAIL');
  const mandatoryOpen = criteria.some(criterion => criterion.mandatory && criterion.status !== 'PASS')
    || mandatoryRows.some(row => row.status !== 'PASS');
  const tasksOpen = contract.tasks.some(task => !['VERIFIED', 'CANCELLED'].includes(task.state));
  const limitations = [];
  if (review.status === 'APPROVED' && !independent) limitations.push('Review approval is not independent of the implementers.');
  let status;
  if (eliminatoryFailed) status = 'BLOCKED';
  else if (mandatoryFailed || review.status === 'REJECTED') status = 'FAILED';
  else if (mandatoryOpen || tasksOpen) status = 'INCOMPLETE';
  else if (review.status !== 'APPROVED' || !independent) status = 'COMPLETED_UNVERIFIED';
  else status = 'VERIFIED';
  return { mission_id: contract.mission_id, contract_version: contract.version, status, acceptance_criteria: criteria,
    traceability, unverified_requirements: traceability.filter(row => row.mandatory && row.status !== 'PASS').map(row => row.requirement),
    review_status: review.status, review_independent: independent,
    failures: (contract.failures || []).map(failure => ({ ...failure, confirmed: failure.confirmed === true })),
    known_limitations: [...(contract.known_limitations || []), ...limitations],
    warnings: issues.filter(item => item.severity === 'warning') };
}

module.exports = { BUDGET_KEYS, DEFAULT_MAX_RETRIES, FAILURE_TAXONOMY, SCHEMA_PATH, TASK_STATES, TRANSITIONS,
  evaluateBudget, findCycle, planContract, transitionTask, validateContract, verifyCompletion };
