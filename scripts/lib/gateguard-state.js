'use strict';

// --- Counters ---
// see docs/gateguard/design-notes.md#state-file-is-untrusted

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function getDenialCount(state) {
  return toCount(state && state.fact_force_denials);
}

function getCreditedCount(state) {
  return toCount(state && state.fact_force_credited);
}

function getCapAllowCount(state) {
  return toCount(state && state.cap_allows);
}

function getTrivialAllowCount(state) {
  return toCount(state && state.trivial_allows);
}

function getRoutineReadonlyPassCount(state) {
  return toCount(state && state.routine_readonly_passes);
}

// --- Sibling dir gates ---

const MAX_DIR_GATES = 50;
const DIR_GATE_KEY_SEPARATOR = '\u0000';
const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeKey(key) {
  return typeof key === 'string' && key !== '' && !UNSAFE_MAP_KEYS.has(key);
}

function nullMap(entries) {
  const map = Object.create(null);
  for (const [key, value] of entries) map[key] = value;
  return map;
}

function withEntry(map, key, value) {
  return nullMap([...Object.entries(map), [key, value]]);
}

function getClassCounts(state, field) {
  const raw = state && state[field];
  if (!isPlainObject(raw)) return nullMap([]);
  const entries = Object.keys(raw)
    .filter(cls => isSafeKey(cls) && typeof raw[cls] === 'number' && toCount(raw[cls]) > 0)
    .map(cls => [cls, toCount(raw[cls])]);
  return nullMap(entries);
}

function mergeClassCounts(a, b) {
  const merged = nullMap(Object.entries(a));
  for (const [cls, n] of Object.entries(b)) {
    merged[cls] = Math.max(Object.hasOwn(merged, cls) ? merged[cls] : 0, n);
  }
  return merged;
}

function incrementClassCount(counts, cls) {
  if (!isSafeKey(cls)) return counts;
  return withEntry(counts, cls, (Object.hasOwn(counts, cls) ? counts[cls] : 0) + 1);
}

function getSiblingAllowCount(state) {
  return toCount(state && state.sibling_allows);
}

function dirGateKey(cls, dir) {
  return `${cls}${DIR_GATE_KEY_SEPARATOR}${dir}`;
}

function isDirGateKey(key) {
  if (!isSafeKey(key)) return false;
  const at = key.indexOf(DIR_GATE_KEY_SEPARATOR);
  return at > 0 && at < key.length - 1 && require('./gateguard-target-class').COLLAPSIBLE_CLASSES.has(key.slice(0, at));
}

const MAX_CALL_ID_CHARS = 128;

function isCallId(value) {
  return typeof value === 'string' && value !== '' && value.length <= MAX_CALL_ID_CHARS;
}

/** True when a denied call (`{ call, turn, seen }`) would be read back from the state file unchanged. */
function isDeniedCall(denied) {
  return isPlainObject(denied) && isCallId(denied.call) &&
    (isCallId(denied.turn) || (denied.turn === null && isCallId(denied.batch))) &&
    (denied.seen === null || isCallId(denied.seen)) &&
    (denied.batch === undefined || isCallId(denied.batch));
}

/** `call` (the denied call's tool_use_id) and `seen` (newest message id then, or null), kept only when well formed. */
function deniedCallFields(entry) {
  if (!isCallId(entry.call)) return {};
  return {
    call: entry.call, seen: isCallId(entry.seen) ? entry.seen : null,
    ...(isCallId(entry.batch) ? { batch: entry.batch } : {}),
    ...(entry.inference_ended === true ? { inference_ended: true } : {}),
    ...(entry.batch_over === true ? { batch_over: true } : {})
  };
}

function isDirGateEntry(entry) {
  return (
    isPlainObject(entry) &&
    typeof entry.at === 'number' &&
    Number.isFinite(entry.at) &&
    typeof entry.first === 'string' &&
    (entry.turn === null || entry.turn === undefined || typeof entry.turn === 'string')
  );
}

function getDirGates(state) {
  const raw = state && state.dir_gates;
  if (!isPlainObject(raw)) return nullMap([]);
  const entries = Object.keys(raw)
    .filter(key => isDirGateKey(key) && isDirGateEntry(raw[key]))
    .map(key => {
      const entry = raw[key];
      return [key, { turn: entry.turn || null, at: entry.at, first: entry.first, ordinal: toCount(entry.ordinal), ...deniedCallFields(entry) }];
    });
  return nullMap(entries);
}

/** A stale writer cannot reactivate inference for the same recorded denial. */
function mergeDeniedEntry(older, newer) {
  if (!older) return newer;
  const winner = newer.at >= older.at ? newer : older;
  const sameDenial = older.call && older.call === newer.call && older.turn === newer.turn && older.at === newer.at;
  if (!sameDenial) return winner;
  const batch = winner.batch || older.batch || newer.batch;
  return {
    ...winner,
    ...(batch ? { batch } : {}),
    ...(older.inference_ended === true || newer.inference_ended === true ? { inference_ended: true } : {}),
    ...(older.batch_over === true || newer.batch_over === true ? { batch_over: true } : {})
  };
}

/** Merge two dir-gate maps; the newer `at` wins per key. */
function mergeDirGates(older, newer) {
  const merged = nullMap(Object.entries(older));
  for (const [key, entry] of Object.entries(newer)) {
    merged[key] = mergeDeniedEntry(merged[key], entry);
  }
  return merged;
}

function capDirGates(gates) {
  const entries = Object.entries(gates);
  if (entries.length <= MAX_DIR_GATES) return gates;
  return nullMap(entries.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_DIR_GATES));
}

// --- Same-batch locks ---
// see docs/gateguard/design-notes.md#same-batch-siblings

const MAX_BATCH_LOCKS = 50;

function isBatchLockEntry(entry) {
  return isPlainObject(entry) && isCallId(entry.call) && (isCallId(entry.turn) || (entry.turn === null && isCallId(entry.batch))) && typeof entry.at === 'number' && Number.isFinite(entry.at);
}

/** File key -> { call, turn, seen, at } for files denied at first touch by a call the host named. */
function getBatchLocks(state) {
  const raw = state && state.batch_locks;
  if (!isPlainObject(raw)) return nullMap([]);
  const entries = Object.keys(raw)
    .filter(key => isSafeKey(key) && isBatchLockEntry(raw[key]))
    .map(key => [key, { ...deniedCallFields(raw[key]), turn: raw[key].turn, at: raw[key].at }]);
  return nullMap(entries);
}

/** Merge two batch-lock maps; the newer `at` wins per key. */
function mergeBatchLocks(older, newer) {
  const merged = nullMap(Object.entries(older));
  for (const [key, entry] of Object.entries(newer)) {
    merged[key] = mergeDeniedEntry(merged[key], entry);
  }
  return merged;
}

function capBatchLocks(locks) {
  const entries = Object.entries(locks);
  if (entries.length <= MAX_BATCH_LOCKS) return locks;
  return nullMap(entries.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_BATCH_LOCKS));
}

module.exports = {
  getDenialCount,
  getCreditedCount,
  getCapAllowCount,
  getTrivialAllowCount,
  getRoutineReadonlyPassCount,
  getSiblingAllowCount,
  getClassCounts,
  mergeClassCounts,
  incrementClassCount,
  withEntry,
  dirGateKey,
  getDirGates,
  mergeDirGates,
  capDirGates,
  isDeniedCall,
  getBatchLocks,
  mergeBatchLocks,
  capBatchLocks
};
