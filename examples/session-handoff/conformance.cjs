#!/usr/bin/env node
'use strict';

// Synthetic fixtures. No model calls, user session files or saved text in the report.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const checkout = path.resolve(__dirname, '../..');
const ask = 'Check delivery dates for batch H71.';
const scope = 'Use only the read-only replica R42.';
const constraint = 'Do not change order W83.';
const noise = 'TOOL-ONLY-K319';
const facts = { ask, scope, constraint };
const all = Object.keys(facts);
const id = '11111111-1111-4111-8111-111111111111';

function hookEnvironment() {
  const bin = path.dirname(process.execPath);
  if (process.platform !== 'win32') return { PATH: bin };
  const keys = ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'];
  return {
    ...Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]])),
    PATH: [bin, path.join(process.env.SystemRoot, 'System32')].join(path.delimiter)
  };
}

function observed(text) {
  return all.filter(key => text.includes(facts[key]));
}

function hook(script, event, cwd, env) {
  const result = spawnSync(process.execPath, [path.join(checkout, 'scripts/hooks', script)], {
    cwd, env, input: JSON.stringify(event), encoding: 'utf8', timeout: 15000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, script + ' exited unsuccessfully');
  return result.stdout;
}

function check(spec) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-handoff-'));
  try {
    const cwd = path.join(home, 'shop');
    const config = path.join(home, '.claude');
    fs.mkdirSync(cwd);
    const env = {
      ...hookEnvironment(),
      HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
      CLAUDE_CONFIG_DIR: config, ECC_AGENT_DATA_HOME: config,
      CLV2_HOMUNCULUS_DIR: path.join(home, 'learning'), CLAUDE_PLUGIN_ROOT: checkout,
      ECC_SKIP_LLM_SUMMARY: '1', ECC_SESSION_RETENTION_DAYS: '0', CLAUDE_CODE_PACKAGE_MANAGER: 'npm',
      ...spec.env
    };

    const transcript = path.join(home, id + '.jsonl');
    const turns = spec.turns || [ask, scope, constraint];
    assert.deepEqual(observed(turns.join('\n')), all);
    // A text sibling would be saved if the writer stopped excluding the whole carrier turn.
    const carrier = [{ type: 'tool_result', content: noise }, { type: 'text', text: noise }];
    const entries = [...turns, carrier].map(content => ({ type: 'user', message: { role: 'user', content } }));
    fs.writeFileSync(transcript, entries.map(line => JSON.stringify(line)).join('\n') + '\n');
    hook('session-end.js', { hook_event_name: 'Stop', session_id: id, cwd, transcript_path: transcript }, cwd, env);
    const dir = path.join(config, 'session-data');
    const files = fs.readdirSync(dir).filter(name => name.endsWith('-11111111-session.tmp'));
    assert.equal(files.length, 1);
    const body = fs.readFileSync(path.join(dir, files[0]), 'utf8');

    const raw = hook('session-start-bootstrap.js', {
      hook_event_name: 'SessionStart', source: spec.source || 'startup',
      session_id: '22222222-2222-4222-8222-222222222222', cwd
    }, cwd, env);
    const output = JSON.parse(raw).hookSpecificOutput;
    assert.equal(output.hookEventName, 'SessionStart');
    const text = output.additionalContext;
    const saved = observed(body);
    const emitted = observed(text);
    const guarded = text.includes('HISTORICAL REFERENCE ONLY');
    const clipped = text.includes('[SessionStart truncated context.');
    assert.deepEqual(saved, spec.saved || all, spec.name + ' at save');
    assert.deepEqual(emitted, spec.emitted, spec.name + ' at startup');
    assert.equal(guarded, !spec.skip, spec.name + ' history guard');
    assert.equal(clipped, !!spec.clipped, spec.name + ' truncation notice');
    assert.ok(!body.includes(noise) && !text.includes(noise), spec.name + ' tool-result exclusion');
    if (spec.clipped) assert.ok(text.length <= Number(spec.env.ECC_SESSION_START_MAX_CHARS));
    return { scenario: spec.name, saved, emitted, guarded, clipped, hostRequest: null };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const cases = [
  { name: 'normal', emitted: all },
  { name: 'writer-window', turns: [constraint, ...Array(8).fill('Review the next row.'), ask, scope],
    saved: ['ask', 'scope'], emitted: ['ask', 'scope'] },
  { name: 'writer-exact-fit', turns: [ask, scope, constraint.padStart(200, 'X')], emitted: all },
  { name: 'writer-length', turns: [ask, scope, constraint.padStart(201, 'X')],
    saved: ['ask', 'scope'], emitted: ['ask', 'scope'] },
  { name: 'startup-budget', turns: [ask, scope, ...Array(7).fill('X'.repeat(190)), constraint],
    env: { ECC_SESSION_START_MAX_CHARS: '1800' }, emitted: ['ask', 'scope'], clipped: true },
  { name: 'resume', source: 'resume', emitted: [], skip: true },
  { name: 'disabled', env: { ECC_SESSION_START_CONTEXT: 'off' }, emitted: [], skip: true }
];
process.stdout.write(JSON.stringify({ schemaVersion: 1, cases: cases.map(check) }, null, 2) + '\n');
