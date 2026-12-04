'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createManifestInstallPlan } = require('../../scripts/lib/install/plan');
const { applyInstallPlan } = require('../../scripts/lib/install/apply');
const { withHookConsent } = require('../../scripts/lib/install/hook-consent');
const { enabledHooks, createInstalledHookFixture } = require('../fixtures/antigravity-installed-hooks');

test('generated Antigravity registrations deliver skill telemetry and pending canvas feedback', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-antigravity-exports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  const policyEnv = {
    ECC_ANTIGRAVITY_ENABLED_HOOKS: enabledHooks,
    ECC_HOOKS_ENABLED: 'true', ECC_HOOK_PROFILE: 'minimal',
    ECC_DISABLED_HOOKS: '', ECC_DRY_RUN: '0', ECC_HOOK_CONFIG: path.join(root, 'unused-setup.json'),
  };
  const plan = withHookConsent(createManifestInstallPlan({
    moduleIds: ['hooks-runtime'], target: 'antigravity', projectRoot, homeDir: home, env: policyEnv,
  }), 'enabled');
  applyInstallPlan(plan);
  const fixture = createInstalledHookFixture({
    targetRoot: plan.targetRoot, projectRoot, home,
    stateDir: path.join(root, 'canvas'), environment: process.env,
  });
  await t.test('disabled skill tracker does not create a record', fixture.assertTrackerDisabled);
  await t.test('enabled skill tracker records one delivery', t => {
    // The tracker uses a hard link to acquire its history lock. Some Windows
    // sandboxes reject hard links even when ordinary writes are allowed.
    const probe = path.join(home, 'link-probe');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(probe, '');
    try {
      fs.linkSync(probe, `${probe}-target`);
    } catch (error) {
      if (process.env.ECC_REQUIRE_ANTIGRAVITY_EFFECTS === '1' || process.platform !== 'win32'
        || !['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
      t.skip(`history lock requires hard links (${error.code})`);
      return;
    }
    fixture.assertTrackerEffect();
  });
  await t.test('canvas delivers feedback once and leaves it untouched when disabled', fixture.assertCanvasEffect);
});
