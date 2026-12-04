'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { antigravityHookProfiles, isAntigravityEagerMcpName, antigravityHooksInGroup } = require('../../scripts/lib/antigravity-hook-groups');

test('eager names enforce type, suffix and registered length limits', () => {
  assert.equal(isAntigravityEagerMcpName(`mcp_${'x'.repeat(256)}`), true);
  assert.equal(isAntigravityEagerMcpName(`mcp_${'x'.repeat(257)}`), false);
  for (const value of ['mcp_', null, {}, 123]) assert.equal(isAntigravityEagerMcpName(value), false);
});

test('guard profiles distinguish minimal guards and unknown hooks', () => {
  const minimal = new Set(['pre:bash:dispatcher', 'pre:config-protection', 'pre:edit-write:gateguard-fact-force']);
  for (const hook of antigravityHooksInGroup('ecc-guard')) {
    assert.deepEqual(antigravityHookProfiles(hook), minimal.has(hook)
      ? ['minimal', 'standard', 'strict'] : ['standard', 'strict']);
  }
  assert.deepEqual(antigravityHookProfiles('not-a-hook'), []);
});
