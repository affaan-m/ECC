'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { readInstallState } = require('../install-state');
const { assertWithinTrustedRoot, sameFileIdentity } = require('../path-safety');
const { getInstallTargetAdapter } = require('../install-targets/registry');

/**
 * Upgrade reconciliation for excluded source paths (issue #3116).
 *
 * Adapters can declare `excludedSourcePaths` (today: `.agents` for the Claude
 * and Codex home targets). The exclusion stops new copy operations from being
 * planned, but a home install created before the exclusion still has the
 * copied files on disk and the copy operations recorded in install-state, so
 * doctor keeps reporting drift and repair keeps restoring files the target
 * never reads.
 *
 * prepareExcludedPathsReconciliation runs before the new state is written: it
 * reads the previous install-state and drops the recorded managed operations
 * whose source path is now excluded. completeExcludedPathsReconciliation runs
 * after a successful apply: it removes the files those operations recorded,
 * but only when the recorded content digest still matches, and prunes the
 * emptied directories. Files the state does not own, modified files,
 * symlinks, and anything outside the target root are preserved with a
 * warning.
 */

function comparablePath(filePath) {
  const resolvedPath = path.resolve(filePath);
  return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
}

function getReconcilingAdapter(plan) {
  if (!plan || typeof plan.target !== 'string') {
    return null;
  }
  let adapter;
  try {
    adapter = getInstallTargetAdapter(plan.target);
  } catch {
    return null;
  }
  return adapter && typeof adapter.excludesSourcePath === 'function' ? adapter : null;
}

function isRecordedExcludedManagedOperation(adapter, operation) {
  return Boolean(
    operation
    && operation.ownership === 'managed'
    && typeof operation.destinationPath === 'string'
    && typeof operation.sourceRelativePath === 'string'
    && adapter.excludesSourcePath(operation.sourceRelativePath)
  );
}

function filterStateOperations(state, shouldDrop) {
  if (!state || !Array.isArray(state.operations)) {
    return state;
  }
  return {
    ...state,
    operations: state.operations.filter(operation => !shouldDrop(operation)),
  };
}

function prepareExcludedPathsReconciliation(plan, migration) {
  const adapter = getReconcilingAdapter(plan);
  if (!adapter || !fs.existsSync(plan.installStatePath)) {
    return { ...migration, excludedPathCandidates: [] };
  }

  const previousState = readInstallState(plan.installStatePath);
  const candidates = ((previousState && previousState.operations) || [])
    .filter(operation => isRecordedExcludedManagedOperation(adapter, operation));

  if (candidates.length === 0) {
    return { ...migration, excludedPathCandidates: [] };
  }

  const droppedDestinations = new Set(
    candidates.map(operation => comparablePath(operation.destinationPath))
  );
  const shouldDrop = operation => Boolean(
    operation
    && typeof operation.destinationPath === 'string'
    && droppedDestinations.has(comparablePath(operation.destinationPath))
    && typeof operation.sourceRelativePath === 'string'
    && adapter.excludesSourcePath(operation.sourceRelativePath)
  );

  return {
    ...migration,
    bridgeState: filterStateOperations(migration.bridgeState, shouldDrop),
    finalState: filterStateOperations(migration.finalState, shouldDrop),
    excludedPathCandidates: candidates,
  };
}

function pathExistsWith(fileSystem, filePath) {
  try {
    fileSystem.lstatSync(filePath);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}

function pathExists(filePath) {
  return pathExistsWith(fs, filePath);
}

function hashFileNoFollow(filePath, fileSystem = fs) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const descriptor = fileSystem.openSync(filePath, flags, 0o600);
  try {
    const before = fileSystem.fstatSync(descriptor, { bigint: true });
    if (!before.isFile()) {
      throw new Error(`Refusing to read a non-file at ${filePath}`);
    }
    const content = fileSystem.readFileSync(descriptor);
    const after = fileSystem.fstatSync(descriptor, { bigint: true });
    const finalPathStat = fileSystem.lstatSync(filePath, { bigint: true });
    const unchanged = sameFileIdentity(before, after)
      && before.size === after.size
      && before.mtimeNs === after.mtimeNs
      && before.ctimeNs === after.ctimeNs
      && sameFileIdentity(after, finalPathStat)
      && after.size === finalPathStat.size
      && after.mtimeNs === finalPathStat.mtimeNs
      && after.ctimeNs === finalPathStat.ctimeNs;
    if (finalPathStat.isSymbolicLink() || !finalPathStat.isFile() || !unchanged) {
      throw new Error(`Refusing to read a file that changed during validation: ${filePath}`);
    }
    return {
      digest: crypto.createHash('sha256').update(content).digest('hex'),
      stat: after,
    };
  } finally {
    fileSystem.closeSync(descriptor);
  }
}

function restoreQuarantinedFileNoClobber(quarantinePath, safePath, fileSystem) {
  try {
    const quarantinedStat = fileSystem.lstatSync(quarantinePath, { bigint: true });
    if (quarantinedStat.isSymbolicLink()) {
      // linkSync follows symlinks on macOS/BSD; recreate the link with
      // symlinkSync so link semantics are preserved and EEXIST refuses clobber.
      const linkTarget = fileSystem.readlinkSync(quarantinePath);
      fileSystem.symlinkSync(linkTarget, safePath);
    } else if (quarantinedStat.isFile()) {
      fileSystem.linkSync(quarantinePath, safePath);
    } else {
      const error = new Error(
        `Refusing to restore non-regular entry at ${safePath}; quarantined copy retained at ${quarantinePath}`
      );
      error.code = 'ESTALE';
      throw error;
    }
  } catch (error) {
    error.retainedPath = quarantinePath;
    throw error;
  }
  try {
    fileSystem.rmSync(quarantinePath);
  } catch (error) {
    error.retainedPath = quarantinePath;
    throw error;
  }
}

function removeVerifiedExcludedFile(destinationPath, verified, targetRoot, fileSystem = fs) {
  const safeParent = assertWithinTrustedRoot(
    path.dirname(destinationPath),
    targetRoot,
    'remove verified excluded install file'
  );
  // Keep the final path component unresolved so a replacement symlink is
  // quarantined or rejected instead of moving its referent.
  const safePath = path.join(safeParent, path.basename(destinationPath));
  const quarantineDir = fileSystem.mkdtempSync(path.join(
    safeParent,
    '.ecc-excluded-remove-'
  ));
  const quarantinePath = path.join(quarantineDir, path.basename(safePath));
  let deleted = false;
  try {
    fileSystem.renameSync(safePath, quarantinePath);
    const quarantinedStat = fileSystem.lstatSync(quarantinePath, { bigint: true });
    // renameSync updates ctime on POSIX and NTFS; re-hash bytes below to catch in-place edits.
    const identityMatches = !quarantinedStat.isSymbolicLink()
      && quarantinedStat.isFile()
      && sameFileIdentity(quarantinedStat, verified.stat)
      && quarantinedStat.size === verified.stat.size
      && quarantinedStat.mtimeNs === verified.stat.mtimeNs;
    if (!identityMatches) {
      const identityError = new Error(
        `Previously managed file changed during quarantine: ${safePath}`
      );
      identityError.code = 'ESTALE';
      throw identityError;
    }
    if (verified.digest && hashFileNoFollow(quarantinePath, fileSystem).digest !== verified.digest) {
      const changedError = new Error(
        `Previously managed file changed during quarantine: ${safePath}`
      );
      changedError.code = 'ESTALE';
      throw changedError;
    }
    fileSystem.rmSync(quarantinePath);
    deleted = true;
    try {
      fileSystem.rmdirSync(quarantineDir);
    } catch (cleanupError) {
      return {
        removed: true,
        cleanupWarning: `Removed ${safePath}, but could not remove quarantine directory ${quarantineDir}: ${cleanupError.message}`,
      };
    }
    return { removed: true, cleanupWarning: null };
  } catch (error) {
    if (deleted) {
      return {
        removed: true,
        cleanupWarning: `Removed ${safePath}, but could not remove quarantine directory ${quarantineDir}: ${error.message}`,
      };
    }
    let restoreError = null;
    try {
      let quarantineExists = false;
      try {
        quarantineExists = pathExistsWith(fileSystem, quarantinePath);
      } catch (probeError) {
        probeError.retainedPath = quarantinePath;
        throw probeError;
      }
      if (quarantineExists) {
        restoreQuarantinedFileNoClobber(quarantinePath, safePath, fileSystem);
      }
      if (
        pathExistsWith(fileSystem, quarantineDir)
        && fileSystem.readdirSync(quarantineDir).length === 0
      ) {
        fileSystem.rmdirSync(quarantineDir);
      }
    } catch (recoveryError) {
      restoreError = recoveryError;
    }
    if (restoreError) {
      restoreError.cause = error;
      throw restoreError;
    }
    throw error;
  }
}

function removeEmptyParents(startPath, targetRoot) {
  let currentPath = path.dirname(startPath);
  while (comparablePath(currentPath) !== comparablePath(targetRoot)) {
    const safePath = assertWithinTrustedRoot(
      currentPath,
      targetRoot,
      'reconcile excluded install paths'
    );
    if (!pathExists(safePath)) {
      currentPath = path.dirname(safePath);
      continue;
    }
    const stat = fs.lstatSync(safePath);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(safePath).length > 0) {
      return;
    }
    fs.rmdirSync(safePath);
    currentPath = path.dirname(safePath);
  }
}

function completeExcludedPathsReconciliation(migration, plan) {
  const candidates = (migration && migration.excludedPathCandidates) || [];
  const removedPaths = [];
  const warnings = [];

  for (const candidate of candidates) {
    if (candidate.kind !== 'copy-file') {
      continue;
    }

    let safePath;
    try {
      safePath = assertWithinTrustedRoot(
        candidate.destinationPath,
        plan.targetRoot,
        'reconcile excluded install paths'
      );
    } catch (error) {
      warnings.push(
        `Preserved previously managed file ${candidate.destinationPath}: ${error.message}`
      );
      continue;
    }

    let stat;
    try {
      if (!pathExists(safePath)) {
        continue;
      }
      stat = fs.lstatSync(safePath);
    } catch (error) {
      warnings.push(`Preserved previously managed file ${safePath}: ${error.message}`);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      warnings.push(
        `Preserved previously managed file ${safePath}: it is not a regular file; remove it manually if unwanted.`
      );
      continue;
    }

    if (typeof candidate.contentSha256 !== 'string') {
      warnings.push(
        `Preserved previously managed file ${safePath}: the recorded operation has no content digest, so the file cannot be verified unchanged; remove it manually if unwanted.`
      );
      continue;
    }

    let verified;
    try {
      verified = hashFileNoFollow(safePath);
    } catch (error) {
      warnings.push(`Preserved previously managed file ${safePath}: ${error.message}`);
      continue;
    }

    if (verified.digest !== candidate.contentSha256.toLowerCase()) {
      warnings.push(
        `Preserved previously managed file ${safePath}: content changed after install; remove it manually if unwanted.`
      );
      continue;
    }

    let removal;
    try {
      removal = removeVerifiedExcludedFile(safePath, verified, plan.targetRoot);
    } catch (error) {
      const retainedNote = error.retainedPath
        ? ` (quarantined copy retained at ${error.retainedPath})`
        : '';
      const causeNote = error.cause && error.cause.message
        ? `; original reason: ${error.cause.message}`
        : '';
      warnings.push(
        `Preserved previously managed file ${safePath}: ${error.message}${causeNote}${retainedNote}`
      );
      continue;
    }
    removedPaths.push(safePath);
    if (removal && removal.cleanupWarning) {
      warnings.push(removal.cleanupWarning);
    }
    try {
      removeEmptyParents(safePath, plan.targetRoot);
    } catch (error) {
      warnings.push(`Removed previously managed file ${safePath}, but could not prune empty parent directories: ${error.message}`);
    }
  }

  return { removedPaths, warnings };
}

module.exports = {
  completeExcludedPathsReconciliation,
  prepareExcludedPathsReconciliation,
  removeVerifiedExcludedFile,
};
