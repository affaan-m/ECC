'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectFromPackageJson, getPackageManager } = require('../../scripts/lib/package-manager');

function testDevEngines() {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-dev-engines-'));
  const previous = process.env.CLAUDE_PACKAGE_MANAGER;
  delete process.env.CLAUDE_PACKAGE_MANAGER;
  try {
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
      assert.equal(detectFromPackageJson(projectDir), null);
      const fallback = getPackageManager({ projectDir });
      assert.equal(fallback.name, 'npm');
      assert.equal(fallback.source, 'lock-file');
    }
  } finally {
    if (previous !== undefined) process.env.CLAUDE_PACKAGE_MANAGER = previous;
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
}

testDevEngines();
console.log('=== Results: 1 passed, 0 failed ===');
