'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const enabledHooks = 'ecc-skill-tracker,ecc-plan-canvas-pending';

function createInstalledHookFixture({ targetRoot, projectRoot, home, stateDir, environment }) {
  const hooks = JSON.parse(fs.readFileSync(path.join(targetRoot, 'hooks.json'), 'utf8'));
  const tracker = hooks['ecc-skill-tracker'];
  const canvas = hooks['ecc-plan-canvas-pending'];
  assert.equal(tracker.enabled, true);
  assert.equal(canvas.enabled, true);
  const post = tracker.PostToolUse.find(entry => entry.matcher.split('|').includes('read_file')).hooks[0];
  const stop = canvas.Stop[0];

  const key = 'aaaaaaaaaaaa';
  const feedback = 'Move the verification step earlier.';
  const statePath = path.join(stateDir, 'sessions.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    sessions: {
      [key]: {
        key, file: path.join(projectRoot, 'feature.plan.md'), status: 'feedback',
        pendingFeedback: [{ id: 'fb-1', kind: 'chat', text: feedback }],
      },
    },
  }));
  const pending = () => JSON.parse(fs.readFileSync(statePath, 'utf8')).sessions[key].pendingFeedback;
  const runsPath = path.join(home, '.claude', 'state', 'skill-runs.jsonl');
  const shellEnvironment = Object.fromEntries(Object.entries(environment).filter(([name]) =>
    /^(path|pathext|comspec|systemroot|windir|temp|tmp|tmpdir)$/i.test(name)));
  const env = {
    ...shellEnvironment, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CLAUDE_PROJECT_DIR: projectRoot, ECC_PLAN_CANVAS_STATE_DIR: stateDir,
    ECC_HOOK_CONFIG: path.join(targetRoot, 'ecc', 'setup.json'), ECC_ANTIGRAVITY_HOOK_DEDUPE: '0',
  };
  const invoke = (command, payload, disabled = '') => {
    const result = spawnSync(command, {
      shell: true, cwd: projectRoot, encoding: 'utf8', timeout: 20000,
      env: { ...env, ECC_DISABLED_HOOKS: disabled },
      input: JSON.stringify({ ...payload, cwd: projectRoot }),
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  const skillCall = { toolCall: { name: 'read_file', args: { Path: 'skills/verification/SKILL.md' } } };

  return {
    assertTrackerDisabled() {
      assert.deepEqual(invoke(post.command, skillCall, 'ecc-skill-tracker'), {});
      assert.equal(fs.existsSync(runsPath), false);
    },
    assertTrackerEffect() {
      assert.deepEqual(invoke(post.command, skillCall), {});
      const records = fs.readFileSync(runsPath, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
      assert.equal(records.length, 1);
      assert.equal(records[0].skill_id, 'verification');
      assert.equal(records[0].outcome, 'success');
    },
    assertCanvasEffect() {
      assert.deepEqual(invoke(stop.command, { fullyIdle: true }, 'stop:plan-canvas-pending'), { decision: 'allow' });
      assert.deepEqual(invoke(stop.command, { fullyIdle: true, continuationActive: true }), { decision: 'allow' });
      assert.equal(pending().length, 1);
      const delivery = invoke(stop.command, { fullyIdle: true });
      assert.equal(delivery.decision, 'continue');
      assert.ok(delivery.reason.includes(feedback));
      assert.deepEqual(pending(), []);
      assert.deepEqual(invoke(stop.command, { fullyIdle: true }), { decision: 'allow' });
    },
  };
}

module.exports = { enabledHooks, createInstalledHookFixture };
