/**
 * Regression test for ECC #4691 (item 1).
 *
 * The PostToolUse skill tracker wrote ~/.claude/state/skill-runs.jsonl
 * unconditionally, so a profile pointed at a custom CLAUDE_CONFIG_DIR lost its
 * skill-run telemetry. The ledger must follow the Claude config dir, while an
 * explicit homeDir/runsFilePath override and the default (no CLAUDE_CONFIG_DIR)
 * stay unchanged.
 *
 * Run: node tests/lib/skill-runs-configdir.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tracker = require('../../scripts/lib/skill-evolution/tracker');

const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
const previousHome = process.env.HOME;
const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-config-dir-'));
const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-home-'));

let failed = false;

try {
  process.env.HOME = homeDir;
  process.env.CLAUDE_CONFIG_DIR = configDir;

  assert.strictEqual(
    tracker.getRunsFilePath({}),
    path.join(configDir, 'state', 'skill-runs.jsonl'),
    'the ledger must follow CLAUDE_CONFIG_DIR'
  );

  // An explicit home override still wins.
  assert.strictEqual(
    tracker.getRunsFilePath({ homeDir }),
    path.join(homeDir, '.claude', 'state', 'skill-runs.jsonl'),
    'an explicit homeDir must still win'
  );

  // A runsFilePath override still wins.
  const explicitRuns = path.join(homeDir, 'explicit-runs.jsonl');
  assert.strictEqual(
    tracker.getRunsFilePath({ runsFilePath: explicitRuns }),
    path.resolve(explicitRuns),
    'an explicit runsFilePath must still win'
  );

  // Default unchanged when CLAUDE_CONFIG_DIR is unset: <home>/.claude/state.
  delete process.env.CLAUDE_CONFIG_DIR;
  assert.strictEqual(
    tracker.getRunsFilePath({}),
    path.join(homeDir, '.claude', 'state', 'skill-runs.jsonl'),
    'the default path must stay <home>/.claude/state/skill-runs.jsonl'
  );
} catch (error) {
  failed = true;
  console.error(`\u2717 ${error.message}`);
} finally {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(configDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
}

if (failed) {
  console.log('\nResults: Passed: 0, Failed: 1');
  process.exit(1);
}

console.log('\nResults: Passed: 1, Failed: 0');
console.log('\u2713 skill-run ledger follows CLAUDE_CONFIG_DIR; default and overrides unchanged');