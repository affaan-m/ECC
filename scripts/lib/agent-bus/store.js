'use strict';

/**
 * ecc msg storage: one append-only JSON Lines log per repository.
 *
 * The log is the only source of truth. Every write (an agent registering, a
 * message, a delivery receipt, a hold or release) is one record with a dense,
 * gap-free sequence number assigned under an exclusive lock. Inboxes, threads,
 * receipts and the transcript are projections rebuilt from the log on read, so
 * there is nothing to repair if a projection goes wrong, and `cat log.jsonl`
 * always shows the full history.
 *
 * Location: `<git common dir>/ecc/bus/`. Every worktree of a repository shares
 * the same git common directory, so agents in separate worktrees see one bus,
 * and nothing under `.git/` is ever committed. `ECC_BUS_DIR` overrides it.
 * Outside a git repository the bus falls back to `~/.ecc/bus/<cwd hash>/`.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const RECORD_VERSION = 1;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 10000;

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.status !== 0) return null;
  const out = String(result.stdout || '').trim();
  return out || null;
}

function resolveWorktree(cwd = process.cwd()) {
  return git(['rev-parse', '--show-toplevel'], cwd) || path.resolve(cwd);
}

function resolveBusDir({ cwd = process.cwd(), env = process.env } = {}) {
  if (env.ECC_BUS_DIR && env.ECC_BUS_DIR.trim()) return path.resolve(env.ECC_BUS_DIR.trim());
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (common) return path.join(common, 'ecc', 'bus');
  const hash = crypto.createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
  return path.join(env.HOME || os.homedir(), '.ecc', 'bus', hash);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run fn while holding the bus lock. The lock is a file created with O_EXCL;
 * a lock older than LOCK_STALE_MS belongs to a crashed writer and is taken over.
 */
function withLock(busDir, fn) {
  fs.mkdirSync(busDir, { recursive: true });
  const lockPath = path.join(busDir, 'lock');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (_statError) {
        continue; // lock vanished between open and stat: retry at once
      }
      if (Date.now() > deadline) {
        const err = new Error(`bus is locked by another writer (${lockPath})`);
        err.code = 'bus_locked';
        throw err;
      }
      sleepSync(5 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(lockPath); } catch (_e) { /* already gone */ }
  }
}

function logPath(busDir) {
  return path.join(busDir, 'log.jsonl');
}

/**
 * Read every record. A torn final line (a writer killed mid-append) is skipped
 * and reported, never fatal: the log stays readable whatever happened.
 */
function readLog(busDir) {
  const file = logPath(busDir);
  if (!fs.existsSync(file)) return { records: [], warnings: [] };
  const text = fs.readFileSync(file, 'utf8');
  const records = [];
  const warnings = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try {
      records.push(JSON.parse(line));
    } catch (_e) {
      warnings.push(`skipped unreadable log line ${index + 1}`);
    }
  });
  return { records, warnings };
}

/**
 * Append records atomically with respect to other writers. `build(records)`
 * receives the current log and returns the new records (without seq); it runs
 * under the lock, so checks it makes (staleness, limits) cannot race.
 */
function appendRecords(busDir, build) {
  return withLock(busDir, () => {
    const { records } = readLog(busDir);
    const result = build(records);
    const pending = Array.isArray(result) ? result : (result.records || []);
    let seq = records.length ? records[records.length - 1].seq : 0;
    const at = new Date().toISOString();
    const written = pending.map(record => ({ v: RECORD_VERSION, seq: ++seq, at, ...record }));
    if (written.length) {
      const fd = fs.openSync(logPath(busDir), 'a');
      try {
        fs.writeSync(fd, written.map(r => JSON.stringify(r)).join('\n') + '\n');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    return { written, all: records.concat(written), extra: Array.isArray(result) ? null : result.extra };
  });
}

module.exports = {
  RECORD_VERSION,
  resolveBusDir,
  resolveWorktree,
  withLock,
  readLog,
  appendRecords,
  logPath,
};
