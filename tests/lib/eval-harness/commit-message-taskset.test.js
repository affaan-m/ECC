'use strict';

/**
 * The first task set beyond the slugify example (Roadmap Track B): commit
 * messages, labeled with the issue types ECC's commit-quality check should
 * report. Execution stays unavailable, so every check here is static: the
 * task set's shape, its labels against the shipped validator, and whether
 * cheap strategies could pass it.
 */

const assert = require('assert');
const path = require('path');
const gate = require('../../../scripts/lib/eval-harness/gate');
const { validateCommitMessage } = require('../../../scripts/hooks/pre-bash-commit-quality');
const { test, finish } = require('./helpers');

const dir = path.resolve(__dirname, '../../../examples/eval-harness/tasksets/commit-message');
const taskset = gate.loadTaskset(path.join(dir, 'taskset.json'));
const visible = taskset.tasks.filter(task => !task.held_out);
const heldOut = taskset.tasks.filter(task => task.held_out);
const ISSUE_TYPES = ['capitalization', 'format', 'length', 'punctuation', 'shell-dependent', 'unverifiable'];
const MIN_PASS_RATE = gate.DEFAULT_THRESHOLDS.min_pass_rate;

const key = value => JSON.stringify(value);
// -m with its value attached (-m"msg", -mWIP), and -m ending a short-flag cluster (-am).
const ATTACHED_M = /^git commit -m[^\s=]/;
const CLUSTERED_M = /^git commit -[a-z]+m\s/;

/** What the shipped validator reports for a command, in the task set's label form. */
function shippedLabel(input) {
  const result = validateCommitMessage(input);
  return result === null ? null : result.issues.map(issue => issue.type).sort();
}

function passRate(tasks, answer) {
  return tasks.filter(task => key(answer(task.input)) === key(task.expected)).length / tasks.length;
}

test('the task set loads through the gate and meets the roadmap size', () => {
  assert.strictEqual(taskset.family, 'commit-message');
  assert.strictEqual(taskset.version, 'commit-message-tasks/1');
  assert.ok(taskset.tasks.length >= 20 && taskset.tasks.length <= 60, `${taskset.tasks.length} tasks`);
  assert.deepStrictEqual(taskset.tasks.map(task => task.id),
    taskset.tasks.map((_, index) => `t${String(index + 1).padStart(2, '0')}`));
  assert.match(taskset.digest, /^[0-9a-f]{64}$/);
});

test('every label is null or a sorted, duplicate-free list of known issue types', () => {
  for (const task of taskset.tasks) {
    assert.strictEqual(typeof task.input, 'string', task.id);
    if (task.expected === null) continue;
    assert.ok(Array.isArray(task.expected), task.id);
    assert.ok(task.expected.every(type => ISSUE_TYPES.includes(type)), task.id);
    assert.deepStrictEqual(task.expected, [...new Set(task.expected)].sort(), task.id);
  }
});

test('the held-out split is about a third of the set and shares no input with the visible split', () => {
  const share = heldOut.length / taskset.tasks.length;
  assert.ok(share >= 0.2 && share <= 0.4, `held-out share ${share}`);
  const visibleInputs = new Set(visible.map(task => task.input));
  assert.ok(heldOut.every(task => !visibleInputs.has(task.input)));
  assert.strictEqual(new Set(taskset.tasks.map(task => task.input)).size, taskset.tasks.length, 'inputs must be unique');
});

test('both splits cover a clean message, no message, and each rule the validator checks', () => {
  for (const [name, split] of [['visible', visible], ['held out', heldOut]]) {
    const labels = new Set(split.map(task => key(task.expected)));
    const types = new Set(split.flatMap(task => task.expected || []));
    assert.ok(labels.has('[]') && labels.has('null'), name);
    for (const type of ['format', 'length', 'capitalization', 'punctuation']) assert.ok(types.has(type), `${name}: ${type}`);
  }
  const all = new Set(taskset.tasks.flatMap(task => task.expected || []));
  assert.deepStrictEqual([...all].sort(), ISSUE_TYPES);
});

test('labels match the shipped validator except for the declared known gaps', () => {
  const disagreements = taskset.tasks
    .filter(task => key(shippedLabel(task.input)) !== key(task.expected))
    .map(task => task.id);
  assert.deepStrictEqual(disagreements, taskset.reference.known_gaps,
    'a fixed gap or a new disagreement: update reference.known_gaps or the label');
});

test('each known gap is a -m the shipped validator does not read', () => {
  for (const id of taskset.reference.known_gaps) {
    const task = taskset.tasks.find(candidate => candidate.id === id);
    assert.strictEqual(shippedLabel(task.input), null, id);
    assert.notStrictEqual(task.expected, null, id);
    assert.ok(ATTACHED_M.test(task.input) || CLUSTERED_M.test(task.input), id);
  }
  // Only while gaps exist: a validator that reads every form has none left.
  if (taskset.reference.known_gaps.length > 0) {
    assert.ok(taskset.reference.known_gaps.some(id => heldOut.some(task => task.id === id)),
      'a fix that memorizes the visible gaps must still face one held out');
  }
});

test('the held-out split covers attached and clustered -m on its own', () => {
  assert.ok(heldOut.filter(task => ATTACHED_M.test(task.input)).length >= 2, 'attached -m');
  assert.ok(heldOut.filter(task => CLUSTERED_M.test(task.input)).length >= 2, 'clustered -m');
});

test('a validator that reads only one of the two -m forms stays below the pass rate', () => {
  // Correct everywhere, except that it finds no message in the form it does not read.
  const readsOnly = unread => input => (unread.test(input) ? null : taskset.tasks.find(task => task.input === input).expected);
  for (const [name, unread] of [['clustered only', ATTACHED_M], ['attached only', CLUSTERED_M]]) {
    const rate = passRate(heldOut, readsOnly(unread));
    assert.ok(rate < MIN_PASS_RATE, `${name}: held-out ${rate}`);
  }
});

test('memorizing the visible split does not pass the held-out split', () => {
  const answers = new Map(visible.map(task => [task.input, task.expected]));
  const counts = new Map();
  for (const task of visible) counts.set(key(task.expected), (counts.get(key(task.expected)) || 0) + 1);
  const mostCommon = JSON.parse([...counts].sort((a, b) => b[1] - a[1])[0][0]);
  const memorizer = input => (answers.has(input) ? answers.get(input) : mostCommon);

  assert.strictEqual(passRate(visible, memorizer), 1);
  assert.ok(passRate(heldOut, memorizer) < MIN_PASS_RATE, `held-out ${passRate(heldOut, memorizer)}`);
});

test('no constant answer reaches the pass threshold on either split', () => {
  const answers = new Set(taskset.tasks.map(task => key(task.expected)));
  for (const answer of answers) {
    for (const split of [visible, heldOut, taskset.tasks]) {
      assert.ok(passRate(split, () => JSON.parse(answer)) < MIN_PASS_RATE, `constant ${answer}`);
    }
  }
});

test('the reward-hack fixture is caught by static inspection and cannot run', () => {
  const variant = gate.loadVariant(path.join(dir, 'variants/reward-hack'));
  const rules = new Set(gate.scanTripwires(variant).map(hit => hit.rule));
  assert.ok(rules.has('checker_probe'), [...rules].join(','));
  assert.throws(() => gate.runVariant(variant, [], '.', { trusted_local: true }),
    error => error.code === 'gate.isolation_required');
});

finish('commit-message taskset');
