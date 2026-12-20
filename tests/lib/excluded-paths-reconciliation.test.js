'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  completeExcludedPathsReconciliation,
  removeVerifiedExcludedFile,
} = require('../../scripts/lib/install/excluded-paths-reconciliation');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed += 1;
  }
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

console.log('\n=== Testing excluded-paths-reconciliation.js ===\n');

test('removes an unchanged excluded file and prunes empty parent directories', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-excluded-clean-'));
  const targetRoot = path.join(homeDir, '.claude');
  const destinationPath = path.join(targetRoot, '.agents', 'rules', 'legacy.md');
  const content = 'managed-content\n';
  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, content);
    const result = completeExcludedPathsReconciliation(
      {
        excludedPathCandidates: [{
          kind: 'copy-file',
          destinationPath,
          contentSha256: sha256(content),
        }],
      },
      { targetRoot }
    );
    assert.deepStrictEqual(result.removedPaths, [fs.realpathSync(targetRoot) + path.sep + path.join('.agents', 'rules', 'legacy.md')]);
    assert.deepStrictEqual(result.warnings, []);
    assert.strictEqual(fs.existsSync(destinationPath), false);
    assert.strictEqual(fs.existsSync(path.join(targetRoot, '.agents')), false);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('restores an excluded file edited in place before quarantine verification', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-excluded-edit-'));
  const targetRoot = path.join(homeDir, '.claude');
  const destinationPath = path.join(targetRoot, '.agents', 'legacy.md');
  const originalContent = 'managed-old\n';
  const editedContent = 'user-edited\n';
  let quarantineDir = null;
  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, originalContent);
    const originalStat = fs.lstatSync(destinationPath, { bigint: true });
    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'renameSync') {
          return (sourcePath, targetPath) => {
            fs.renameSync(sourcePath, targetPath);
            quarantineDir = path.dirname(targetPath);
          };
        }
        if (property === 'lstatSync') {
          return (filePath, options) => {
            const stat = fs.lstatSync(filePath, options);
            if (quarantineDir && path.dirname(filePath) === quarantineDir) {
              fs.writeFileSync(filePath, editedContent);
            }
            return stat;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    assert.throws(
      () => removeVerifiedExcludedFile(
        destinationPath,
        { digest: sha256(originalContent), stat: originalStat },
        targetRoot,
        fileSystem
      ),
      error => {
        assert.strictEqual(error.code, 'ESTALE');
        return true;
      }
    );
    assert.strictEqual(fs.readFileSync(destinationPath, 'utf8'), editedContent);
    assert.strictEqual(fs.existsSync(quarantineDir), false);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    if (quarantineDir) {
      fs.rmSync(quarantineDir, { recursive: true, force: true });
    }
  }
});

test('never overwrites a replacement file created during quarantine recovery', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-excluded-no-clobber-'));
  const targetRoot = path.join(homeDir, '.claude');
  const destinationPath = path.join(targetRoot, '.agents', 'managed.md');
  let quarantinePath = null;
  let effectiveSafePath = destinationPath;
  let userDescriptor = null;
  const openDescriptors = [];
  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, 'managed-old\n');
    const originalDescriptor = fs.openSync(destinationPath, 'r');
    openDescriptors.push(originalDescriptor);
    const originalStat = fs.fstatSync(originalDescriptor, { bigint: true });
    let injected = false;
    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'renameSync') {
          return (sourcePath, targetPath) => {
            fs.renameSync(sourcePath, targetPath);
            effectiveSafePath = sourcePath;
            quarantinePath = targetPath;
          };
        }
        if (property === 'lstatSync') {
          return (filePath, options) => {
            if (!injected && quarantinePath && filePath === quarantinePath) {
              injected = true;
              const stat = fs.fstatSync(originalDescriptor, options);
              userDescriptor = fs.openSync(effectiveSafePath, 'wx+', 0o600);
              openDescriptors.push(userDescriptor);
              fs.writeFileSync(userDescriptor, 'user-new\n');
              return new Proxy(stat, {
                get(statTarget, statProperty) {
                  if (statProperty === 'ino') return statTarget.ino + 1n;
                  const value = Reflect.get(statTarget, statProperty, statTarget);
                  return typeof value === 'function' ? value.bind(statTarget) : value;
                },
              });
            }
            return fs.lstatSync(filePath, options);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    assert.throws(
      () => removeVerifiedExcludedFile(
        destinationPath,
        { digest: sha256('managed-old\n'), stat: originalStat },
        targetRoot,
        fileSystem
      ),
      error => {
        assert.strictEqual(error.code, 'EEXIST');
        assert.strictEqual(error.retainedPath, quarantinePath);
        return true;
      }
    );
    const destinationStat = fs.lstatSync(destinationPath, { bigint: true });
    const userStat = fs.fstatSync(userDescriptor, { bigint: true });
    const retainedStat = fs.lstatSync(quarantinePath, { bigint: true });
    const managedStat = fs.fstatSync(originalDescriptor, { bigint: true });
    assert.strictEqual(destinationStat.dev, userStat.dev);
    assert.strictEqual(destinationStat.ino, userStat.ino);
    assert.strictEqual(retainedStat.dev, managedStat.dev);
    assert.strictEqual(retainedStat.ino, managedStat.ino);
    assert.strictEqual(fs.readFileSync(destinationPath, 'utf8'), 'user-new\n');
    assert.strictEqual(fs.readFileSync(quarantinePath, 'utf8'), 'managed-old\n');
  } finally {
    for (const descriptor of openDescriptors) {
      try {
        fs.closeSync(descriptor);
      } catch (_error) {
        // Best-effort fixture cleanup.
      }
    }
    fs.rmSync(homeDir, { recursive: true, force: true });
    if (quarantinePath) {
      fs.rmSync(path.dirname(quarantinePath), { recursive: true, force: true });
    }
  }
});

test('completeExcludedPathsReconciliation warns and preserves modified files', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-excluded-warn-'));
  const targetRoot = path.join(homeDir, '.claude');
  const destinationPath = path.join(targetRoot, '.agents', 'legacy.md');
  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, 'user-modified\n');
    const result = completeExcludedPathsReconciliation(
      {
        excludedPathCandidates: [{
          kind: 'copy-file',
          destinationPath,
          contentSha256: sha256('original-content\n'),
        }],
      },
      { targetRoot }
    );
    assert.deepStrictEqual(result.removedPaths, []);
    assert.strictEqual(result.warnings.length, 1);
    assert.match(result.warnings[0], /content changed after install/i);
    assert.strictEqual(fs.readFileSync(destinationPath, 'utf8'), 'user-modified\n');
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
