#!/usr/bin/env node
'use strict';

// ECC mission contract CLI.
//
//   node scripts/mission.js validate <contract.json>
//   node scripts/mission.js plan     <contract.json>
//   node scripts/mission.js verify   <contract.json>
//   node scripts/mission.js budget   <contract.json> --usage <usage.json> [--defaults <defaults.json>]
//   node scripts/mission.js transition <contract.json> <task-id> <STATE> [--write]
//
// Add --json for machine-readable output. Exit codes: 0 ok, 1 rule failure
// (invalid contract, mission not VERIFIED, budget exceeded, refused transition),
// 2 usage error.

const fs = require('fs');
const { evaluateBudget, planContract, transitionTask, validateContract, verifyCompletion } = require('./lib/mission-contract');

const USAGE = 'Usage: node scripts/mission.js <validate|plan|verify|budget|transition> <contract.json> [args] [--json]';

function readJson(file, label) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw Object.assign(new Error(`Cannot read ${label} ${file}: ${error.message}`), { usage: true }); }
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw Object.assign(new Error(`${name} requires a path`), { usage: true });
  return args[index + 1];
}

function formatIssues(issues) {
  return issues.map(item => `  ${item.severity.toUpperCase()} ${item.code}: ${item.message}`).join('\n');
}

function commandValidate({ contract, json, out, io }) {
  const result = validateContract(contract);
  if (json) out(result);
  else {
    io.log(result.ok ? `Contract ${contract.mission_id} v${contract.version} is valid${result.issues.length ? ' with warnings:' : '.'}` : 'Contract is invalid:');
    if (result.issues.length) io.log(formatIssues(result.issues));
  }
  return result.ok ? 0 : 1;
}

function commandPlan({ contract, json, out, io }) {
  let plan;
  try { plan = planContract(contract); }
  catch (error) {
    if (json) out({ ok: false, issues: error.issues || [] });
    else io.error(`${error.message}\n${formatIssues(error.issues || [])}`);
    return 1;
  }
  if (json) { out(plan); return 0; }
  io.log(`Parallel batches: ${plan.batches.map((batch, index) => `${index + 1}[${batch.join(', ')}]`).join(' -> ')}`);
  io.log(`Critical path (${plan.criticalPathLength}): ${plan.criticalPath.join(' -> ')}`);
  io.log(`Ready now: ${plan.ready.join(', ') || 'none'}`);
  for (const item of plan.blocked) {
    io.log(`Blocked: ${item.id} waits on ${item.waitingOn.join(', ')}${item.impossible.length ? ` (cancelled: ${item.impossible.join(', ')})` : ''}`);
  }
  return 0;
}

function printDossier(dossier, io) {
  io.log(`Mission ${dossier.mission_id}: ${dossier.status}`);
  for (const criterion of dossier.acceptance_criteria) {
    io.log(`  ${criterion.id} ${criterion.status}${criterion.mandatory ? ' (mandatory)' : ''}${criterion.note ? ` — ${criterion.note}` : ''}`);
  }
  io.log('  Traceability:');
  for (const row of dossier.traceability) io.log(`    ${row.requirement} -> ${row.tasks.join(', ') || 'no task'} -> ${row.criteria.join(', ')} => ${row.status}`);
  if (dossier.unverified_requirements.length) io.log(`  Unverified mandatory requirements: ${dossier.unverified_requirements.join(', ')}`);
  io.log(`  Review: ${dossier.review_status}${dossier.review_independent ? ' (independent)' : ' (not independent)'}`);
  for (const limitation of dossier.known_limitations) io.log(`  Limitation: ${limitation}`);
  if (dossier.issues) io.log(formatIssues(dossier.issues));
}

function commandVerify({ contract, json, out, io }) {
  const dossier = verifyCompletion(contract);
  if (json) out(dossier);
  else printDossier(dossier, io);
  return dossier.status === 'VERIFIED' ? 0 : 1;
}

function commandBudget({ contract, args, json, out, io }) {
  const validity = validateContract(contract);
  if (!validity.ok) {
    if (json) out(validity);
    else io.error(`Contract is invalid:\n${formatIssues(validity.issues)}`);
    return 1;
  }
  const usagePath = optionValue(args, '--usage');
  if (!usagePath) throw Object.assign(new Error('budget requires --usage <usage.json>'), { usage: true });
  const defaultsPath = optionValue(args, '--defaults');
  let result;
  try { result = evaluateBudget(contract.budget || {}, readJson(usagePath, 'usage'), defaultsPath ? readJson(defaultsPath, 'defaults') : {}); }
  catch (error) {
    if (error.usage) throw error;
    io.error(error.message);
    return 1;
  }
  if (json) { out(result); return result.status === 'EXCEEDED' ? 1 : 0; }
  io.log(`Budget: ${result.status}`);
  for (const item of result.exceeded) io.log(`  EXCEEDED ${item.key}: ${item.used} > ${item.limit} (${item.source})`);
  if (result.unconfigured.length) io.log(`  Not configured (no limit and no default): ${result.unconfigured.join(', ')}`);
  if (result.unmeasured.length) io.log(`  Limit set but usage not measured: ${result.unmeasured.join(', ')}`);
  return result.status === 'EXCEEDED' ? 1 : 0;
}

function commandTransition({ contract, file, rest, args, json, out, io }) {
  const [taskId, state] = rest;
  if (!taskId || !state) throw Object.assign(new Error('transition requires <task-id> <STATE>'), { usage: true });
  let next;
  try { next = transitionTask(contract, taskId, state); }
  catch (error) { io.error(error.message); return 1; }
  const task = next.tasks.find(candidate => candidate.id === taskId);
  const write = args.includes('--write');
  if (write) fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  if (json) out(task);
  else io.log(`${taskId}: ${contract.tasks.find(t => t.id === taskId).state} -> ${task.state}${write ? ' (written)' : ' (dry run; add --write to save)'}`);
  return 0;
}

const COMMANDS = Object.freeze({ validate: commandValidate, plan: commandPlan, verify: commandVerify,
  budget: commandBudget, transition: commandTransition });

function run(args, io) {
  const json = args.includes('--json');
  const positional = args.filter((arg, index) => !arg.startsWith('--') && !(index > 0 && ['--usage', '--defaults'].includes(args[index - 1])));
  const [command, file, ...rest] = positional;
  if (!command || !file || !COMMANDS[command]) throw Object.assign(new Error(USAGE), { usage: true });
  const contract = readJson(file, 'contract');
  const out = value => io.log(JSON.stringify(value, null, 2));
  return COMMANDS[command]({ contract, file, rest, args, json, out, io });
}

function main(args = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  try { return run(args, io); }
  catch (error) {
    io.error(error.message);
    return error.usage ? 2 : 1;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { main };
