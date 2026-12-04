'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomic } = require('./atomic-write');
const { withStateStoreLock } = require('./state-store/file-lock');

const CLAIM_TTL_MS = 120000;
const MAX_CLAIMS = 8192;
const MAX_CACHE_BYTES = MAX_CLAIMS * 64;
const LOCK_BUDGET_MS = 1000;
const HASH = /^[a-f0-9]{32}$/;

function readClaims(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > MAX_CACHE_BYTES) throw new Error('Invalid dedupe cache file');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid dedupe cache entries');
  return Object.entries(data);
}

function isOwnedDirectory(directory, disallowedPermissions) {
  const stat = fs.lstatSync(directory);
  return stat.isDirectory() && (process.platform === 'win32'
    || (stat.uid === process.getuid() && (stat.mode & disallowedPermissions) === 0));
}

function userCacheDirectory() {
  const home = fs.realpathSync(os.homedir());
  const state = path.join(home, '.ecc');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  return isOwnedDirectory(state, 0o022) && !path.relative(state, fs.realpathSync(state))
    ? path.join(state, 'antigravity-hook-dedupe-v3')
    : null;
}

function claimTurnDedupeSlot(key, directory, timestamp) {
  if (!key) return true;
  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
  let shouldRun = true;
  try {
    const cache = directory ?? userCacheDirectory();
    if (!cache) return true;
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    if (!isOwnedDirectory(cache, 0o077)) return true;
    const file = path.join(cache, 'claims.json');
    withStateStoreLock(file, () => {
      const now = timestamp ?? Date.now();
      const entries = readClaims(file);
      // Every transaction sweeps all expired keys, including those that no
      // longer receive traffic. Keep future timestamps through clock rollback.
      const live = new Map(entries.filter(([id, claimedAt]) =>
        HASH.test(id) && Number.isSafeInteger(claimedAt) && now - claimedAt < CLAIM_TTL_MS));
      const alreadyClaimed = live.has(digest);
      if (alreadyClaimed) shouldRun = false;
      const canRecord = !alreadyClaimed && live.size < MAX_CLAIMS;
      if (canRecord) live.set(digest, now);
      if (canRecord || live.size !== entries.length) {
        writeFileAtomic(file, JSON.stringify(Object.fromEntries(live)), { renameRetryBudgetMs: 250 });
      }
    }, { timeoutMs: LOCK_BUDGET_MS });
  } catch (error) {
    if (error?.code === 'STATE_STORE_BUSY' || (process.platform === 'win32' && error?.code === 'EPERM')) {
      process.stderr.write('[ECC] Advisory dedupe lock unavailable; continuing without deduplication. '
        + 'If this persists, stop all ECC processes and inspect the lock as described in the Antigravity guide.\n');
    } else {
      process.stderr.write('[ECC] Advisory deduplication cache unavailable; continuing without deduplication. '
        + 'Stop ECC processes and inspect ~/.ecc/antigravity-hook-dedupe-v3/claims.json.\n');
    }
    // Cache failure can duplicate advice, but must never suppress fresh work.
  }
  return shouldRun;
}

module.exports = { claimTurnDedupeSlot };
