'use strict';

/**
 * UI Canvas drafts: the work in progress on one canvas that has not reached
 * the agent yet. A draft holds the unsent in-page edits (replayed on load),
 * the viewport, the message being typed, and the source revision the edits
 * were made against. Every browser tab autosaves to it and restores from it,
 * so closing the tab, restarting the browser, or opening the canvas in a
 * second window loses nothing. An Apply (`edits`) or Save and Finish
 * (`finish`) delivery clears it, because the agent now holds those edits.
 *
 * Drafts live in `<state dir>/drafts/<key>.json`, owner-only, written by
 * temp file plus rename. Last writer wins. `revision` is
 * max(previous + 1, wall-clock ms) and never goes back, even across a clear:
 * a clear keeps a tombstone with the last revision so the next put stays
 * above it after a server restart. Summaries report 0 for "no draft".
 */

const fs = require('fs');
const path = require('path');

const { normalizeEdits } = require('./feedback');

const DRAFT_SURFACES = new Set(['browser', 'desktop', 'phone']);
const DRAFT_VIEWPORT_PRESETS = new Set(['desktop', 'mobile', 'custom']);
const MAX_DRAFT_EDITS = 500;
const MAX_DRAFT_NOTE_CHARS = 4000;
// Same order as other stored inputs: generous for 500 edits, far below the
// 8 MiB request cap so a draft never crowds out the session state.
const MAX_DRAFT_BYTES = 2 * 1024 * 1024;
const KEY_PATTERN = /^[a-f0-9]{12}$/;

function draftError(message, code, status) {
  return Object.assign(new Error(message), { code, status });
}

function clampDim(value) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return null;
  return Math.max(100, Math.min(20000, number));
}

// The shell keeps its viewport as { preset, width, height, rotated }; store
// exactly that so a rotated phone frame restores as it was left.
function normalizeDraftViewport(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || !DRAFT_VIEWPORT_PRESETS.has(raw.preset)) return undefined;
  const width = clampDim(raw.width);
  const height = clampDim(raw.height);
  if (width === null || height === null) return undefined;
  return { preset: raw.preset, width, height, rotated: Boolean(raw.rotated) };
}

/**
 * The stored form of a draft put. Throws a draftError (status 400 or 413)
 * for input the browser should not have sent.
 */
function normalizeDraft(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw draftError('draft must be a JSON object', 'EDRAFT_INVALID', 400);
  if (raw.edits !== undefined && !Array.isArray(raw.edits)) throw draftError('edits must be an array', 'EDRAFT_INVALID', 400);
  if (Array.isArray(raw.edits) && raw.edits.length > MAX_DRAFT_EDITS) throw draftError(`a draft holds at most ${MAX_DRAFT_EDITS} edits`, 'EDRAFT_TOO_LARGE', 413);
  const viewport = normalizeDraftViewport(raw.viewport);
  if (viewport === undefined) throw draftError('viewport must be { preset: desktop|mobile|custom, width, height }', 'EDRAFT_INVALID', 400);
  if (raw.note !== undefined && typeof raw.note !== 'string') throw draftError('note must be a string', 'EDRAFT_INVALID', 400);
  const sourceRevision = raw.sourceRevision === undefined ? null : raw.sourceRevision;
  if (sourceRevision !== null && (typeof sourceRevision !== 'string' || !/^[a-f0-9]{64}$/.test(sourceRevision))) {
    throw draftError('sourceRevision must be 64 lowercase hex characters or null', 'EDRAFT_INVALID', 400);
  }
  const surface = raw.surface === undefined ? 'browser' : raw.surface;
  if (!DRAFT_SURFACES.has(surface)) throw draftError('surface must be browser, desktop, or phone', 'EDRAFT_INVALID', 400);
  return {
    edits: normalizeEdits(raw.edits || []),
    viewport,
    note: Array.from(raw.note || '').slice(0, MAX_DRAFT_NOTE_CHARS).join(''),
    sourceRevision,
    surface
  };
}

/** Above the last revision, and above every earlier one after a clear (wall-clock ms). */
function nextDraftRevision(previous, now = Date.now()) {
  return Math.max((Number(previous) || 0) + 1, Math.trunc(now));
}

function createDraftStore({ stateDir, now = () => Date.now() } = {}) {
  if (!stateDir) throw new Error('createDraftStore requires a state dir');
  const dir = path.join(stateDir, 'drafts');
  // The server is the only writer, so a cache of what each file holds stays
  // true; a miss reads the file.
  const cache = new Map(); // key -> { revision, draft|null }

  function fileFor(key) {
    if (!KEY_PATTERN.test(key)) throw draftError('invalid session key', 'EDRAFT_INVALID', 400);
    return path.join(dir, `${key}.json`);
  }

  function load(key) {
    if (cache.has(key)) return cache.get(key);
    let entry = { revision: 0, draft: null };
    try {
      const file = fileFor(key);
      const info = fs.lstatSync(file);
      if (info.isFile() && info.size <= MAX_DRAFT_BYTES) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const revision = parsed && Number.isSafeInteger(parsed.revision) && parsed.revision > 0 ? parsed.revision : 0;
        const live = parsed && !parsed.cleared && Array.isArray(parsed.edits) && revision > 0;
        entry = { revision, draft: live ? parsed : null };
      }
    } catch {
      // A draft is a convenience: a missing or unreadable one reads as none
      // and the next put replaces it.
    }
    cache.set(key, entry);
    return entry;
  }

  function writeAtomic(key, record) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = fileFor(key);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** The live draft, or null. */
  function get(key) {
    return load(key).draft;
  }

  /** The live draft's revision, 0 when there is none. */
  function revision(key) {
    const entry = load(key);
    return entry.draft ? entry.revision : 0;
  }

  function put(key, raw) {
    const normalized = normalizeDraft(raw);
    const previous = load(key).revision;
    const draft = { ...normalized, revision: nextDraftRevision(previous, now()), updatedAt: new Date(now()).toISOString() };
    if (Buffer.byteLength(JSON.stringify(draft), 'utf8') > MAX_DRAFT_BYTES) {
      throw draftError('draft too large', 'EDRAFT_TOO_LARGE', 413);
    }
    writeAtomic(key, draft);
    cache.set(key, { revision: draft.revision, draft });
    return draft;
  }

  /** Drops the live draft but keeps its revision as the floor. Returns true when one existed. */
  function clear(key) {
    const entry = load(key);
    if (!entry.draft) return false;
    writeAtomic(key, { cleared: true, revision: entry.revision, updatedAt: new Date(now()).toISOString() });
    cache.set(key, { revision: entry.revision, draft: null });
    return true;
  }

  return { dir, get, revision, put, clear };
}

// Browser side, spliced into the shell client (scripts/lib/ui-canvas/ui.js)
// inside its closure. It reads `key`, `stored`, `writeStore`, `edits`,
// `submitted`, `acknowledged`, `acknowledgedEdits`, `pendingDelivery`,
// `sending`, `ended`, `frameReady`, `vp`, `input`, `storedViewport`,
// `layoutStage`, `renderEdits`, `persistEdits` and `reloadArtifact` at call
// time only, so it can sit before those are declared.
//
// Rules: nothing is saved before the draft has been read, and a failed read
// turns autosave off for this page. Saves are debounced and flushed when the
// page is hidden or unloaded. A newer draft from another tab is adopted unless
// this tab has unsaved changes of its own (then this tab's next save wins).
// The tab's sessionStorage copy stays the fast path for same-tab reloads.
function draftsClientJs() {
  return String.raw`  // --- server draft (autosave + restore) ----------------------------------------
  const DRAFT_DELAY_MS = 400;
  const DRAFT_RETRY_MS = 3000;
  const draftState = {
    read: false, enabled: false, saving: false, adopting: false, timer: null,
    seen: Number(stored.draftSeen) || 0, saved: 0,
    dirty: Boolean(stored.draftDirty), lastPayload: null, lastViewport: null
  };
  function draftUrl() { return '/api/session/' + key + '/draft'; }
  function draftSourceRevision() {
    for (let i = edits.length - 1; i >= 0; i--) if (typeof edits[i].sourceRevision === 'string') return edits[i].sourceRevision;
    return null;
  }
  function draftPayload() {
    return { edits: edits.filter(edit => !edit.submitted), viewport: vp, note: input.value, sourceRevision: draftSourceRevision(), surface: 'browser' };
  }
  function markDraftDirty(dirty) {
    draftState.dirty = dirty;
    writeStore({ draftDirty: dirty, draftSeen: draftState.seen });
  }
  function scheduleDraftSave(delay) {
    if (!draftState.read || !draftState.enabled || draftState.adopting || ended) return;
    if (!draftState.dirty) markDraftDirty(true);
    clearTimeout(draftState.timer);
    draftState.timer = setTimeout(() => saveDraft(false), delay || DRAFT_DELAY_MS);
  }
  async function saveDraft(keepalive) {
    draftState.timer = null;
    if (!draftState.enabled || ended || !draftState.dirty || draftState.saving) return;
    const text = JSON.stringify(draftPayload());
    if (text === draftState.lastPayload) { markDraftDirty(false); return; }
    draftState.saving = true;
    markDraftDirty(false);
    let retry = false;
    try {
      const res = await fetch(draftUrl(), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: text, keepalive: Boolean(keepalive) && text.length < 60000 });
      if (res.ok) {
        const body = await res.json();
        draftState.seen = draftState.saved = body.draft.revision;
        draftState.lastPayload = text;
        writeStore({ draftSeen: draftState.seen });
      } else if (res.status === 409 || res.status === 404) {
        draftState.enabled = false; // the session ended or is gone: nothing left to save into
      } else {
        retry = true;
      }
    } catch (_e) {
      retry = true;
    } finally {
      draftState.saving = false;
      if (retry) markDraftDirty(true);
      if (draftState.dirty) scheduleDraftSave(retry ? DRAFT_RETRY_MS : DRAFT_DELAY_MS);
    }
  }
  function flushDraft() {
    if (draftState.timer === null) return;
    clearTimeout(draftState.timer);
    saveDraft(true);
  }
  // layoutStage runs on every resize; only a changed viewport is a change.
  function noteDraftViewport() {
    const now = JSON.stringify(vp);
    if (draftState.lastViewport === null) { draftState.lastViewport = now; return; }
    if (now === draftState.lastViewport) return;
    draftState.lastViewport = now;
    scheduleDraftSave();
  }
  async function readDraft() {
    const res = await fetch(draftUrl());
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const body = await res.json();
    return body && body.draft ? body.draft : null;
  }
  function knownEditIds() {
    const ids = new Set(acknowledgedEdits);
    submitted.forEach(batch => batch.edits.forEach(edit => ids.add(edit.id)));
    return ids;
  }
  function adoptDraft(draft) {
    draftState.seen = draft.revision;
    const known = knownEditIds();
    const before = JSON.stringify(edits.filter(edit => !edit.submitted).map(edit => edit.id));
    const restored = (Array.isArray(draft.edits) ? draft.edits : []).filter(edit => edit && !known.has(edit.id));
    edits = restored.concat(edits.filter(edit => edit.submitted));
    draftState.adopting = true;
    try {
      const view = storedViewport(draft.viewport);
      if (view && JSON.stringify(view) !== JSON.stringify(vp)) { vp = view; layoutStage(); }
      draftState.lastViewport = JSON.stringify(vp);
      if (typeof draft.note === 'string' && document.activeElement !== input) input.value = draft.note;
    } finally {
      draftState.adopting = false;
    }
    draftState.lastPayload = JSON.stringify(draftPayload());
    writeStore({ edits, draftSeen: draft.revision, draftDirty: false });
    draftState.dirty = false;
    renderEdits();
    // A ready editor replays the adopted edits on a fresh load; one still
    // loading picks them up from its pending uc:ready.
    if (frameReady && JSON.stringify(restored.map(edit => edit.id)) !== before) reloadArtifact();
  }
  function shouldAdopt(draft) {
    return draft && draft.revision !== draftState.seen && draft.revision !== draftState.saved
      && !draftState.dirty && !draftState.saving && !pendingDelivery && !sending && !ended;
  }
  async function startDrafts() {
    if (ended) return;
    let draft;
    try {
      draft = await readDraft();
    } catch (_e) {
      draftState.read = true;
      draftState.enabled = false; // never overwrite a draft this page could not read
      return;
    }
    draftState.read = true;
    draftState.enabled = true;
    if (shouldAdopt(draft)) adoptDraft(draft);
    else if (draft) draftState.seen = draft.revision;
    if (draftState.dirty) scheduleDraftSave();
  }
  // Another tab delivered edits: they reached the agent, so drop them here too
  // and track their batch exactly once (this tab's own delivery is reconciled
  // by its receipt).
  function reconcileOtherDelivery(data) {
    if (pendingDelivery && data.deliveryId === pendingDelivery.id) return;
    const ids = new Set(Array.isArray(data.acceptedEditIds) ? data.acceptedEditIds : []);
    const fresh = (Array.isArray(data.batches) ? data.batches : [])
      .filter(batch => batch && !acknowledged.has(batch.id) && !submitted.some(known => known.id === batch.id));
    const dropped = edits.some(edit => !edit.submitted && ids.has(edit.id));
    if (!fresh.length && !dropped) return;
    submitted = submitted.concat(fresh);
    edits = edits.filter(edit => edit.submitted || !ids.has(edit.id));
    persistEdits();
    renderEdits();
    if (frameReady) reloadArtifact();
  }
  function onDraftEvent(data) {
    if (!data || typeof data !== 'object') return;
    if (data.delivered) { reconcileOtherDelivery(data); draftState.lastPayload = null; }
    const revision = Number(data.draftRevision) || 0;
    if (revision === draftState.seen) return;
    if (revision === 0) { draftState.seen = 0; draftState.lastPayload = null; writeStore({ draftSeen: 0 }); return; }
    if (!draftState.read || !draftState.enabled || revision === draftState.saved) return;
    if (draftState.dirty || draftState.saving || pendingDelivery || sending) return; // our next save wins
    readDraft().then(draft => { if (shouldAdopt(draft)) adoptDraft(draft); }).catch(() => {});
  }
  input.addEventListener('input', () => scheduleDraftSave());
  window.addEventListener('pagehide', flushDraft);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushDraft(); });
`;
}

module.exports = {
  DRAFT_SURFACES,
  MAX_DRAFT_BYTES,
  MAX_DRAFT_EDITS,
  createDraftStore,
  draftsClientJs,
  nextDraftRevision,
  normalizeDraft
};
