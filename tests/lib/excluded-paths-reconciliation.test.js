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
let skipped = 0;
const SKIP = Symbol('skip');

function test(name, fn) {
  try {
    if (fn() === SKIP) {
      console.log(`  - ${name} (skipped)`);
      skipped += 1;
      return;
    }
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

function statFile(filePath) {
  const descriptor = fs.openSync(filePath, 'r');
  try {
    return fs.fstatSync(descriptor, { bigint: true });
  } finally {
    fs.closeSync(descriptor);
  }
}

function readDescriptor(descriptor) {
  const stat = fs.fstatSync(descriptor, { bigint: true });
  const buffer = Buffer.alloc(Number(stat.size));
  const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
  assert.strictEqual(bytesRead, buffer.length);
  return buffer.toString('utf8');
}

function createTempHome(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

console.log('\n=== Testing excluded-paths-reconciliation.js ===\n');

test('removes an unchanged excluded file and prunes empty parent directories', () => {
  const homeDir = createTempHome('ecc-excluded-clean-');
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
    assert.deepStrictEqual(result.removedPaths, [destinationPath]);
    assert.deepStrictEqual(result.warnings, []);
    assert.strictEqual(fs.existsSync(destinationPath), false);
    assert.strictEqual(fs.existsSync(path.join(targetRoot, '.agents')), false);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('restores an excluded file edited in place before quarantine verification', () => {
  const homeDir = createTempHome('ecc-excluded-edit-');
  const targetRoot = path.join(homeDir, '.claude');
  const destinationPath = path.join(targetRoot, '.agents', 'legacy.md');
  const originalContent = 'managed-old\n';
  const editedContent = 'user-edited\n';
  let quarantineDir = null;
  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, originalContent);
    const originalStat = statFile(destinationPath);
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
            if (quarantineDir && path.dirname(filePath) === quarantineDir) {
              const descriptor = fs.openSync(filePath, 'r+');
              try {
                const stat = fs.fstatSync(descriptor, options);
                fs.writeFileSync(descriptor, editedContent);
                return stat;
              } finally {
                fs.closeSync(descriptor);
              }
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
  const homeDir = createTempHome('ecc-excluded-no-clobber-');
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
    assert.strictEqual(readDescriptor(userDescriptor), 'user-new\n');
    assert.strictEqual(readDescriptor(originalDescriptor), 'managed-old\n');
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
  const homeDir = createTempHome('ecc-excluded-warn-');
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

test('creates quarantine dir beside destination and rejects a replacement symlink without deleting its target', () => {
  const homeDir = createTempHome('ecc-excluded-symlink-');
  const targetRoot = path.join(homeDir, '.claude');
  const destinationDir = path.join(targetRoot, '.agents', 'rules');
  const destinationPath = path.join(destinationDir, 'legacy.md');
  const movedTarget = path.join(targetRoot, 'relocated.md');
  const content = 'keep-me\n';
  let observedQuarantineParent = null;
  try {
    fs.mkdirSync(destinationDir, { recursive: true });
    fs.writeFileSync(movedTarget, content);
    const originalStat = statFile(movedTarget);
    try {
      fs.symlinkSync(movedTarget, destinationPath);
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') {
        console.log('    (symlink unsupported on this platform; skipping)');
        return SKIP;
      }
      throw error;
    }

    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'mkdtempSync') {
          return prefix => {
            observedQuarantineParent = path.dirname(prefix);
            return fs.mkdtempSync(prefix);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    assert.throws(
      () => removeVerifiedExcludedFile(
        destinationPath,
        { digest: sha256(content), stat: originalStat },
        targetRoot,
        fileSystem
      ),
      error => error.code === 'ESTALE'
    );
    assert.strictEqual(observedQuarantineParent, destinationDir);
    assert.strictEqual(fs.readFileSync(movedTarget, 'utf8'), content);
    assert.ok(fs.lstatSync(destinationPath).isSymbolicLink());
    assert.strictEqual(fs.readlinkSync(destinationPath), movedTarget);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('retains a quarantined symlink without overwriting a replacement created during recovery', () => {
  const homeDir = createTempHome('ecc-excluded-symlink-no-clobber-');
  const targetRoot = path.join(homeDir, '.claude');
  const destinationDir = path.join(targetRoot, '.agents', 'rules');
  const destinationPath = path.join(destinationDir, 'legacy.md');
  const movedTarget = path.join(targetRoot, 'relocated.md');
  const content = 'keep-me\n';
  let quarantinePath = null;
  let injected = false;
  try {
    fs.mkdirSync(destinationDir, { recursive: true });
    fs.writeFileSync(movedTarget, content);
    const originalStat = statFile(movedTarget);
    try {
      fs.symlinkSync(movedTarget, destinationPath);
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') {
        console.log('    (symlink unsupported on this platform; skipping)');
        return SKIP;
      }
      throw error;
    }

    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'renameSync') {
          return (sourcePath, targetPath) => {
            fs.renameSync(sourcePath, targetPath);
            quarantinePath = targetPath;
          };
        }
        if (property === 'lstatSync') {
          return (filePath, options) => {
            if (!injected && quarantinePath && filePath === quarantinePath) {
              injected = true;
              fs.writeFileSync(destinationPath, 'user-new\n');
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
        { digest: sha256(content), stat: originalStat },
        targetRoot,
        fileSystem
      ),
      error => {
        assert.strictEqual(error.code, 'EEXIST');
        assert.strictEqual(error.retainedPath, quarantinePath);
        return true;
      }
    );
    assert.strictEqual(fs.readFileSync(destinationPath, 'utf8'), 'user-new\n');
    assert.strictEqual(fs.readFileSync(movedTarget, 'utf8'), content);
    assert.ok(fs.lstatSync(quarantinePath).isSymbolicLink());
    assert.strictEqual(fs.readlinkSync(quarantinePath), movedTarget);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('retains earlier warnings when later candidate inspection fails', () => {
  const homeDir = createTempHome('ecc-excluded-inspection-warning-');
  const targetRoot = path.join(homeDir, '.claude');
  const firstPath = path.join(targetRoot, '.agents', 'first.md');
  const secondPath = path.join(targetRoot, '.agents', 'second.md');
  const originalLstat = fs.lstatSync;
  let secondPathCalls = 0;
  try {
    fs.mkdirSync(path.dirname(firstPath), { recursive: true });
    fs.writeFileSync(firstPath, 'user-modified\n');
    fs.writeFileSync(secondPath, 'managed\n');
    fs.lstatSync = (filePath, options) => {
      if (filePath === secondPath) {
        secondPathCalls += 1;
        if (secondPathCalls === 2) {
          throw Object.assign(new Error('inspection denied'), { code: 'EACCES' });
        }
      }
      return originalLstat.call(fs, filePath, options);
    };
    const result = completeExcludedPathsReconciliation(
      {
        excludedPathCandidates: [
          { kind: 'copy-file', destinationPath: firstPath, contentSha256: sha256('original\n') },
          { kind: 'copy-file', destinationPath: secondPath, contentSha256: sha256('managed\n') },
        ],
      },
      { targetRoot }
    );
    assert.strictEqual(result.warnings.length, 2);
    assert.match(result.warnings[0], /content changed after install/i);
    assert.match(result.warnings[1], /inspection denied/i);
  } finally {
    fs.lstatSync = originalLstat;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('retains earlier warnings when later parent pruning fails', () => {
  const homeDir = createTempHome('ecc-excluded-pruning-warning-');
  const targetRoot = path.join(homeDir, '.claude');
  const firstPath = path.join(targetRoot, '.agents', 'first.md');
  const secondPath = path.join(targetRoot, '.agents', 'second', 'second.md');
  const originalRmdir = fs.rmdirSync;
  try {
    fs.mkdirSync(path.dirname(firstPath), { recursive: true });
    fs.mkdirSync(path.dirname(secondPath), { recursive: true });
    fs.writeFileSync(firstPath, 'user-modified\n');
    fs.writeFileSync(secondPath, 'managed\n');
    fs.rmdirSync = directoryPath => {
      if (directoryPath === path.dirname(secondPath)) {
        throw Object.assign(new Error('parent busy'), { code: 'EBUSY' });
      }
      return originalRmdir.call(fs, directoryPath);
    };
    const result = completeExcludedPathsReconciliation(
      {
        excludedPathCandidates: [
          { kind: 'copy-file', destinationPath: firstPath, contentSha256: sha256('original\n') },
          { kind: 'copy-file', destinationPath: secondPath, contentSha256: sha256('managed\n') },
        ],
      },
      { targetRoot }
    );
    assert.deepStrictEqual(result.removedPaths, [secondPath]);
    assert.strictEqual(result.warnings.length, 2);
    assert.match(result.warnings[0], /content changed after install/i);
    assert.match(result.warnings[1], /could not prune empty parent directories.*parent busy/i);
  } finally {
    fs.rmdirSync = originalRmdir;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('reports committed removal separately when quarantine directory cleanup fails', () => {
  const homeDir = createTempHome('ecc-excluded-rmdir-');
  const targetRoot = path.join(homeDir, '.claude');
  const destinationPath = path.join(targetRoot, '.agents', 'legacy.md');
  const content = 'managed\n';
  let quarantineDir = null;
  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, content);
    const originalStat = fs.lstatSync(destinationPath, { bigint: true });
    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'mkdtempSync') {
          return prefix => {
            quarantineDir = fs.mkdtempSync(prefix);
            return quarantineDir;
          };
        }
        if (property === 'rmdirSync') {
          return dir => {
            if (dir === quarantineDir) {
              throw Object.assign(new Error('directory busy'), { code: 'EBUSY' });
            }
            return fs.rmdirSync(dir);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const outcome = removeVerifiedExcludedFile(
      destinationPath,
      { digest: sha256(content), stat: originalStat },
      targetRoot,
      fileSystem
    );
    assert.strictEqual(outcome.removed, true);
    assert.match(outcome.cleanupWarning, /could not remove quarantine directory/i);
    assert.strictEqual(fs.existsSync(destinationPath), false);
    assert.strictEqual(fs.readdirSync(quarantineDir).length, 0);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('attaches retainedPath and preserves cause when recovery quarantine probe fails', () => {
  const homeDir = createTempHome('ecc-excluded-probe-');
  const targetRoot = path.join(homeDir, '.claude');
  const destinationPath = path.join(targetRoot, '.agents', 'legacy.md');
  const content = 'managed\n';
  let quarantinePath = null;
  let lstatCalls = 0;
  try {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, content);
    const originalStat = fs.lstatSync(destinationPath, { bigint: true });
    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'renameSync') {
          return (sourcePath, targetPath) => {
            fs.renameSync(sourcePath, targetPath);
            quarantinePath = targetPath;
          };
        }
        if (property === 'lstatSync') {
          return (filePath, options) => {
            if (quarantinePath && filePath === quarantinePath) {
              lstatCalls += 1;
              if (lstatCalls === 1) {
                const stat = fs.lstatSync(filePath, options);
                return new Proxy(stat, {
                  get(statTarget, statProperty) {
                    if (statProperty === 'ino') return statTarget.ino + 1n;
                    const value = Reflect.get(statTarget, statProperty, statTarget);
                    return typeof value === 'function' ? value.bind(statTarget) : value;
                  },
                });
              }
              throw Object.assign(new Error('probe denied'), { code: 'EACCES' });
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
        { digest: sha256(content), stat: originalStat },
        targetRoot,
        fileSystem
      ),
      error => {
        assert.strictEqual(error.code, 'EACCES');
        assert.strictEqual(error.retainedPath, quarantinePath);
        assert.match(error.cause.message, /changed during quarantine/i);
        return true;
      }
    );
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
process.exit(failed > 0 ? 1 : 0);
