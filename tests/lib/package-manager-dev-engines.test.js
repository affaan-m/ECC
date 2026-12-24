'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { detectFromPackageJson, getPackageManager } = require('../../scripts/lib/package-manager');

test('devEngines selects the project manager before stale lockfiles', t => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-dev-engines-'));
  const previous = process.env.CLAUDE_PACKAGE_MANAGER;
  delete process.env.CLAUDE_PACKAGE_MANAGER;
  t.after(() => {
    if (previous !== undefined) process.env.CLAUDE_PACKAGE_MANAGER = previous;
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
  const write = manifest => fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(projectDir, 'package-lock.json'), '{}');
  const devEngines = { packageManager: { name: 'pnpm', version: '10.0.0' } };
  write({ devEngines });
  assert.equal(getPackageManager({ projectDir }).name, 'pnpm');
  assert.equal(getPackageManager({ projectDir }).source, 'package.json');
  write({ devEngines, packageManager: 'yarn@4.0.0' });
  assert.equal(detectFromPackageJson(projectDir), 'yarn');
  write({ devEngines, packageManager: 'unknown@1' });
  assert.equal(detectFromPackageJson(projectDir), null);
  for (const manager of [null, 'pnpm', [{ name: 'bun' }], { name: 'constructor' }, { name: 'unknown' }]) {
    write({ devEngines: { packageManager: manager } });
    assert.equal(getPackageManager({ projectDir }).name, 'npm');
  }
});
