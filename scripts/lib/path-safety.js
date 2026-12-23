'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Path containment helpers for install-state-driven file operations.
 *
 * Install-state files are project-local and therefore attacker-controllable
 * (a cloned/forked repo can ship a crafted `.cursor/ecc-install-state.json`).
 * `repair`/`uninstall`/`auto-update` replay recorded operations, so every
 * write/delete destination MUST be confined to the adapter-derived trusted
 * root - never trusted from the state file itself (GHSA-hfpv-w6mp-5g95).
 */

function pathEntryExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}

/**
 * Canonicalize a path that may not exist yet: realpath its nearest existing
 * ancestor, then re-append the missing tail. This defeats symlink escapes
 * where an intermediate directory is a symlink pointing out of the root.
 */
function realpathNearestExisting(target) {
  let current = path.resolve(target);
  const tail = [];
  while (!pathEntryExists(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    tail.unshift(path.basename(current));
    current = parent;
  }
  const real = fs.realpathSync(current);
  return tail.length > 0 ? path.join(real, ...tail) : real;
}

/**
 * True when `target` resolves to `root` itself or a path beneath it, with
 * symlinks resolved on both sides.
 */
function resolveContainment(target, root) {
  const realRoot = realpathNearestExisting(root);
  const realTarget = realpathNearestExisting(target);
  const relativePath = path.relative(realRoot, realTarget);
  const contained = relativePath === ''
    || (
      relativePath !== '..'
      && !relativePath.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relativePath)
    );
  return {
    contained,
    realRoot,
    realTarget
  };
}

function isWithinRoot(target, root) {
  if (!root) {
    return false;
  }

  try {
    return resolveContainment(target, root).contained;
  } catch {
    return false;
  }
}

/**
 * Fail-closed guard: throw unless `target` is contained within `root`.
 * Returns the canonicalized target path on success.
 */
function assertWithinTrustedRoot(target, root, action = 'write') {
  if (!target || typeof target !== 'string') {
    throw new Error(`Refusing to ${action}: missing destination path.`);
  }
  if (!root) {
    throw new Error(`Refusing to ${action} '${target}': no trusted install root resolved.`);
  }

  let containment;
  try {
    containment = resolveContainment(target, root);
  } catch {
    containment = null;
  }
  if (!containment || !containment.contained) {
    throw new Error(`Refusing to ${action} outside the install root: '${target}' is not within '${root}'.`);
  }
  return containment.realTarget;
}

function isValidStatId(value) {
  return typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * Compare two fs.Stats / fs.BigIntStats objects for file identity.
 * On Windows, libuv 1.49.0-1.50.x (Node 22.12-22.16 and 24.0-24.1) can leave
 * `dev` unset (0 / 0n) on path-based stat()/lstat() calls while fstat() on an
 * open descriptor reports the volume serial. Keep device checks strict on POSIX,
 * whenever either side is missing (`null`/`undefined`), and whenever both stats
 * report a non-zero device on Windows.
 */
function sameFileIdentity(left, right) {
  if (
    !left
    || !right
    || !isValidStatId(left.ino)
    || !isValidStatId(right.ino)
    || !isValidStatId(left.dev)
    || !isValidStatId(right.dev)
    || left.ino !== right.ino
  ) {
    return false;
  }
  if (left.dev === right.dev) {
    return true;
  }
  return process.platform === 'win32'
    && (left.dev === 0 || left.dev === 0n || right.dev === 0 || right.dev === 0n);
}

module.exports = {
  realpathNearestExisting,
  isWithinRoot,
  assertWithinTrustedRoot,
  sameFileIdentity
};
