'use strict';

/**
 * Plan Canvas session store.
 *
 * Sessions are keyed by the canonical artifact file path so agents never
 * juggle opaque ids. State is persisted as JSON in the Plan Canvas state
 * dir so queued human feedback survives a server restart.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { normalizeUiFeedbackItem, uiChatLineFor } = require('../ui-canvas/feedback');
const { sanitizeAgentDescriptor } = require('./agent-identity');

const FEEDBACK_KINDS = new Set(['chat', 'annotation', 'verdict']);
const VERDICTS = new Set(['approve', 'request-changes']);
// A session renders either as a Plan Canvas review (markdown or HTML with the
// annotation layer) or as a UI Canvas editing surface (HTML mockup with the
// in-page editor). Both share one server, one state file, and one queue.
const SESSION_MODES = new Set(['plan', 'ui']);
const DELIVERY_CLAIM_TTL_MS = 30 * 1000;

// The producer and the SessionStart/Stop hooks must land on one directory. The
// hooks resolve CLAUDE_CONFIG_DIR (they cannot require this file: managed
// installs ship scripts/ without scripts/lib/, see #3259), so writing to
// ~/.claude here regardless would hide queued feedback from them whenever a
// session runs under a second profile.
function resolveClaudeConfigDir(env = process.env) {
  const configured = env.CLAUDE_CONFIG_DIR;
  const trimmed = configured ? String(configured).trim() : '';
  if (!trimmed) return path.join(os.homedir(), '.claude');
  if (trimmed.startsWith('~')) {
    const remainder = trimmed.slice(1).replace(/^[/\\]+/, '');
    return remainder ? path.join(os.homedir(), remainder) : os.homedir();
  }
  return path.resolve(trimmed);
}

function resolveStateDir(env = process.env) {
  const override = env.ECC_PLAN_CANVAS_STATE_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(resolveClaudeConfigDir(env), 'plan-canvas');
}

// Canonicalize so `./plan.md`, symlinks, and absolute paths all land on the
// same session.
function canonicalizeArtifactPath(filePath) {
  const absolute = path.resolve(filePath);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function sessionKeyFor(canonicalPath) {
  return crypto.createHash('sha256').update(canonicalPath).digest('hex').slice(0, 12);
}

function nowIso() {
  return new Date().toISOString();
}

function sanitizeText(value, maxLength = 4000) {
  if (typeof value !== 'string') return '';
  return value.slice(0, maxLength);
}

// Normalize one browser-submitted feedback item into the shape delivered to
// the agent. Returns null for unusable input rather than throwing so a
// malformed item can never wedge the queue.
function normalizeFeedbackItem(raw, counter) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = FEEDBACK_KINDS.has(raw.kind) ? raw.kind : null;
  if (!kind) return null;
  const item = {
    id: `fb-${counter}`,
    kind,
    text: sanitizeText(raw.text),
    at: nowIso()
  };
  if (kind === 'verdict') {
    if (!VERDICTS.has(raw.verdict)) return null;
    item.verdict = raw.verdict;
  }
  if (kind === 'annotation') {
    const anchor = raw.anchor && typeof raw.anchor === 'object' ? raw.anchor : null;
    if (!anchor || typeof anchor.selector !== 'string') return null;
    item.anchor = {
      selector: sanitizeText(anchor.selector, 500),
      tag: sanitizeText(anchor.tag, 60),
      snippet: sanitizeText(anchor.snippet, 400)
    };
    if (anchor.textRange && typeof anchor.textRange === 'object') {
      item.anchor.textRange = {
        text: sanitizeText(anchor.textRange.text, 1000)
      };
    }
    if (!item.text) return null;
  }
  if (kind === 'chat' && !item.text) return null;
  return item;
}

function createSessionStore({ stateDir = resolveStateDir() } = {}) {
  const stateFile = path.join(stateDir, 'sessions.json');
  let state = { sessions: {}, feedbackCounter: 0 };

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.sessions) {
        state = {
          sessions: parsed.sessions,
          feedbackCounter: Number(parsed.feedbackCounter) || 0
        };
      }
    } catch {
      // Missing or corrupt state starts fresh; queued feedback loss on a
      // corrupt file beats refusing to start at all.
    }
  }

  function persist(candidate = state) {
    fs.mkdirSync(stateDir, { recursive: true });
    const tmpFile = `${stateFile}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(candidate, null, 2));
    fs.renameSync(tmpFile, stateFile);
  }

  load();

  // Publish replacement state only after its complete snapshot is durable.
  // Retained session references remain snapshots, including on failed writes.
  function commitSession(key, session, feedbackCounter = state.feedbackCounter) {
    const candidate = { ...state, sessions: { ...state.sessions, [key]: session }, feedbackCounter };
    persist(candidate);
    state = candidate;
    return session;
  }

  function get(key) {
    return state.sessions[key] || null;
  }

  function findByFile(filePath) {
    const canonical = canonicalizeArtifactPath(filePath);
    return get(sessionKeyFor(canonical));
  }

  // Open (or resume) a session. A session the *user* ended from the browser
  // is sticky: it refuses a plain reopen so agents do not pop the browser
  // back up uninvited. Pass reopen:true only when the human asked.
  function open(filePath, { reopen = false, mode = 'plan', ui = null } = {}) {
    const canonical = canonicalizeArtifactPath(filePath);
    const key = sessionKeyFor(canonical);
    const existing = state.sessions[key];
    if (existing && existing.status === 'ended' && existing.endedBy === 'user' && !reopen) {
      return { session: existing, refused: true };
    }
    const session = existing ? {
      ...existing,
      pendingFeedback: [...(existing.pendingFeedback || [])],
      inFlightFeedback: [...(existing.inFlightFeedback || [])]
    } : {
      key,
      file: canonical,
      chat: [],
      pendingFeedback: [],
      createdAt: nowIso()
    };
    session.mode = SESSION_MODES.has(mode) ? mode : 'plan';
    if (session.mode === 'ui') {
      session.ui = sanitizeUiOptions(ui, existing && existing.ui);
    } else {
      delete session.ui;
    }
    session.status = 'open';
    delete session.endedBy;
    session.inFlightFeedback = [];
    session.deliveryClaims = [];
    session.abortedClaimIds = [];
    session.inFlightSince = null;
    session.updatedAt = nowIso();
    commitSession(key, session);
    return { session, refused: false };
  }

  // Record which agent process is (or was last) listening on a session so the
  // browser can name it. Kept in state so a reconnecting browser sees it too.
  function setAgent(key, descriptor) {
    const session = get(key);
    if (!session) return null;
    const agent = sanitizeAgentDescriptor(descriptor);
    if (!agent) return session.agent || null;
    agent.seenAt = nowIso();
    commitSession(key, { ...session, agent });
    return agent;
  }

  // Queue feedback from the browser. Chat-shaped items are mirrored into the
  // session transcript immediately so the conversation panel stays coherent
  // across reloads.
  function queueFeedback(key, rawItems, { endSession = false, deliveryId = null, fingerprint = null } = {}) {
    const session = get(key);
    if (!session || session.status === 'ended') return null;
    const normalize = session.mode === 'ui' ? normalizeUiFeedbackItem : normalizeFeedbackItem;
    const describe = session.mode === 'ui' ? uiChatLineFor : chatLineFor;
    let counter = state.feedbackCounter;
    const accepted = [];
    for (const raw of Array.isArray(rawItems) ? rawItems : []) {
      counter += 1;
      const item = normalize(raw, counter);
      if (item) accepted.push(item);
    }
    const item = accepted[0];
    const next = {
      ...session,
      pendingFeedback: [...session.pendingFeedback, ...accepted],
      ...(session.mode === 'ui' ? { uiBatches: [...(session.uiBatches || []), ...accepted.filter(entry => entry.kind === 'edits').map(entry => ({
        id: entry.id, snapshotHash: entry.snapshotHash, includedBatches: entry.includedBatches || [], edits: entry.edits.filter(edit => !edit.stale)
      }))] } : {}),
      chat: [...session.chat, ...accepted.map(entry => ({ role: 'user', kind: entry.kind, text: describe(entry), at: entry.at }))],
      status: endSession ? 'ended' : accepted.length ? 'feedback' : session.status,
      ...(endSession ? { endedBy: 'user' } : {}),
      ...(deliveryId ? { uiDeliveries: { ...(session.uiDeliveries || {}), [deliveryId]: {
        fingerprint, kind: item.kind, itemIds: accepted.map(entry => entry.id),
        editIds: item.edits.filter(edit => !edit.stale).map(edit => edit.id), text: item.text
      } } } : {}),
      updatedAt: nowIso()
    };
    commitSession(key, next, counter);
    return { accepted, pending: next.pendingFeedback.length, session: next };
  }

  // Acknowledgment is distinct from delivery: taking feedback is not proof
  // that the agent has incorporated it into the artifact.
  function acknowledgeUiBatches(key, ids, replyText) {
    const session = get(key);
    if (!session || session.mode !== 'ui') return null;
    const known = [...(session.uiBatches || []), ...(session.uiAcknowledged || [])];
    if (ids.some(id => !known.some(batch => batch.id === id))) return null;
    const accepted = (session.uiBatches || []).filter(batch => ids.includes(batch.id));
    const entry = replyText ? { role: 'agent', kind: 'chat', text: sanitizeText(replyText), at: nowIso() } : null;
    commitSession(key, {
      ...session,
      uiBatches: (session.uiBatches || []).filter(batch => !ids.includes(batch.id)),
      uiAcknowledged: [...(session.uiAcknowledged || []), ...accepted.map(batch => ({ id: batch.id, editIds: batch.edits.map(edit => edit.id) }))],
      chat: entry ? [...session.chat, entry] : session.chat,
      updatedAt: nowIso()
    });
    return { batches: accepted.map(batch => ({ id: batch.id, editIds: batch.edits.map(edit => edit.id) })), entry };
  }

  function deliveryClaimsFor(session) {
    if (Array.isArray(session.deliveryClaims)) return session.deliveryClaims;
    const items = session.inFlightFeedback || [];
    return items.length ? [{
      claimId: session.inFlightClaimId || null,
      itemIds: items.map(item => item?.id),
      createdAt: session.inFlightSince || session.updatedAt
    }] : [];
  }

  function withDeliveryClaims(session, deliveryClaims) {
    const claimed = new Set(deliveryClaims.flatMap(claim => claim.itemIds));
    return {
      ...session,
      deliveryClaims,
      inFlightFeedback: session.pendingFeedback.filter(item => claimed.has(item?.id)),
      inFlightSince: deliveryClaims[0]?.createdAt || null
    };
  }

  function feedbackResult(session, items, claimId) {
    const result = { status: 'feedback', items, claimId };
    if (session.status === 'ended') {
      result.sessionEnded = true;
      result.endedBy = session.endedBy;
    }
    return result;
  }

  function takeFeedback(key, requestedClaimId) {
    let session = get(key);
    if (!session) return { status: 'missing' };
    let claims = deliveryClaimsFor(session);
    const expiry = Date.now() - DELIVERY_CLAIM_TTL_MS;
    const expired = claims.filter(claim => claim.claimId !== requestedClaimId
      && Date.parse(claim.createdAt || session.updatedAt || '') <= expiry);
    if (expired.length > 0) {
      const remaining = claims.filter(claim => !expired.includes(claim));
      const stillClaimed = new Set(remaining.flatMap(claim => claim.itemIds));
      const hasUnclaimed = session.pendingFeedback.some(item => !stillClaimed.has(item?.id));
      const abortedClaimIds = [
        ...(session.abortedClaimIds || []),
        ...expired.map(claim => claim.claimId).filter(Boolean)
      ].slice(-64);
      session = withDeliveryClaims({
        ...session,
        abortedClaimIds,
        status: session.status === 'ended' ? 'ended' : hasUnclaimed ? 'feedback' : 'open',
        updatedAt: nowIso()
      }, remaining);
      commitSession(key, session);
      claims = remaining;
    }
    if (requestedClaimId && (session.abortedClaimIds || []).includes(requestedClaimId)) {
      return { status: 'waiting', note: 'delivery claim was aborted; retry with a new claim ID' };
    }
    if (requestedClaimId) {
      const existing = claims.find(claim => claim.claimId === requestedClaimId);
      if (existing) {
        const ids = new Set(existing.itemIds);
        return feedbackResult(session, session.pendingFeedback.filter(item => ids.has(item?.id)), requestedClaimId);
      }
    }
    const claimed = new Set(claims.flatMap(claim => claim.itemIds));
    const items = session.pendingFeedback.filter(item => !claimed.has(item?.id));
    if (items.length === 0) {
      return session.status === 'ended' ? { status: 'ended', endedBy: session.endedBy } : { status: 'waiting' };
    }
    const claimId = requestedClaimId || crypto.randomBytes(16).toString('hex');
    const createdAt = nowIso();
    const claim = { claimId, itemIds: items.map(item => item?.id), createdAt };
    const next = withDeliveryClaims({
      ...session,
      status: session.status === 'ended' ? 'ended' : 'open',
      updatedAt: createdAt
    }, [...claims, claim]);
    commitSession(key, next);
    return feedbackResult(session, items, claimId);
  }

  function peekFeedback(key) {
    const session = get(key);
    if (!session) return { status: 'missing' };
    if (session.pendingFeedback.length > 0) {
      const result = { status: 'feedback', items: session.pendingFeedback };
      if (session.status === 'ended') {
        result.sessionEnded = true;
        result.endedBy = session.endedBy;
      }
      return result;
    }
    if (session.status === 'ended') {
      return { status: 'ended', endedBy: session.endedBy };
    }
    return { status: 'waiting' };
  }

  function confirmFeedback(key, ids, claimId) {
    const session = get(key);
    if (!session) return null;
    const confirmed = new Set(ids);
    const claims = deliveryClaimsFor(session);
    let completed = [];
    if (claimId !== undefined) {
      const claim = claims.find(entry => entry.claimId === claimId);
      if (!claim || !claim.itemIds.every(id => confirmed.has(id))) return 0;
      completed = [claim];
    } else if (claims.length > 0) {
      if (!claims.every(claim => claim.itemIds.every(id => confirmed.has(id)))) return 0;
      completed = claims;
    }
    const completedIds = new Set(completed.length > 0 ? completed.flatMap(claim => claim.itemIds) : claims.length === 0 ? confirmed : []);
    const pendingFeedback = session.pendingFeedback.filter(item => !completedIds.has(item?.id));
    const delivered = session.pendingFeedback.length - pendingFeedback.length;
    if (delivered > 0) {
      const remainingClaims = claims.filter(claim => !completed.includes(claim));
      const next = withDeliveryClaims({
        ...session,
        pendingFeedback,
        status: session.status === 'ended' || pendingFeedback.length > 0 ? session.status : 'open',
        updatedAt: nowIso()
      }, remainingClaims);
      commitSession(key, next);
    }
    return delivered;
  }

  function completeFeedbackDelivery(key, claimId) {
    const session = get(key);
    if (!session) return null;
    const claims = deliveryClaimsFor(session);
    const completed = claimId === undefined ? claims : claims.filter(claim => claim.claimId === claimId);
    return confirmFeedback(key, completed.flatMap(claim => claim.itemIds), claimId);
  }

  function abortFeedbackDelivery(key, claimId) {
    const session = get(key);
    if (!session) return null;
    const claims = deliveryClaimsFor(session);
    const aborted = claimId === undefined ? claims : claims.filter(claim => claim.claimId === claimId);
    if (aborted.length === 0 && claimId === undefined) return 0;
    const remainingClaims = claims.filter(claim => !aborted.includes(claim));
    const stillClaimed = new Set(remainingClaims.flatMap(claim => claim.itemIds));
    const hasUnclaimed = session.pendingFeedback.some(item => !stillClaimed.has(item?.id));
    const abortedClaimIds = claimId === undefined ? session.abortedClaimIds : [
      ...(session.abortedClaimIds || []).filter(id => id !== claimId), claimId
    ].slice(-64);
    const next = withDeliveryClaims({
      ...session,
      abortedClaimIds,
      status: session.status === 'ended' ? 'ended' : hasUnclaimed ? 'feedback' : 'open',
      updatedAt: nowIso()
    }, remainingClaims);
    commitSession(key, next);
    return aborted.reduce((count, claim) => count + claim.itemIds.length, 0);
  }

  function addAgentReply(key, text) {
    const session = get(key);
    if (!session) return null;
    const entry = { role: 'agent', kind: 'chat', text: sanitizeText(text), at: nowIso() };
    commitSession(key, { ...session, chat: [...session.chat, entry], updatedAt: nowIso() });
    return entry;
  }

  function end(key, endedBy) {
    const session = get(key);
    if (!session) return null;
    return commitSession(key, { ...session, status: 'ended',
      endedBy: endedBy === 'user' ? 'user' : 'agent', updatedAt: nowIso() });
  }

  function list() {
    return Object.values(state.sessions).map(session => ({
      key: session.key,
      file: session.file,
      mode: session.mode || 'plan',
      status: session.status,
      endedBy: session.endedBy,
      pending: session.pendingFeedback.length,
      agent: session.agent || null,
      updatedAt: session.updatedAt
    }));
  }

  function hasOpenSessions() {
    return Object.values(state.sessions).some(session => session.status !== 'ended');
  }

  return {
    stateDir,
    stateFile,
    open,
    get,
    findByFile,
    queueFeedback,
    peekFeedback,
    confirmFeedback,
    completeFeedbackDelivery,
    abortFeedbackDelivery,
    takeFeedback,
    acknowledgeUiBatches,
    addAgentReply,
    setAgent,
    end,
    list,
    hasOpenSessions
  };
}

// UI Canvas options travel with the session so a reconnecting browser opens
// on the viewport the agent asked for. Unknown presets fall back to desktop.
function sanitizeUiOptions(raw, previous) {
  const base = previous && typeof previous === 'object' ? { ...previous } : {};
  const input = raw && typeof raw === 'object' ? raw : {};
  const out = { viewport: base.viewport || 'desktop', title: base.title || '' };
  if (typeof input.viewport === 'string' && /^(mobile|desktop|custom|\d{2,5}x\d{2,5})$/.test(input.viewport.trim())) {
    out.viewport = input.viewport.trim();
  }
  if (typeof input.title === 'string' && input.title.trim()) out.title = sanitizeText(input.title.trim(), 120);
  return out;
}

// One-line rendering of a feedback item for the conversation transcript.
function chatLineFor(item) {
  if (item.kind === 'verdict') {
    const label = item.verdict === 'approve' ? 'Approved the plan' : 'Requested changes';
    return item.text ? `${label}: ${item.text}` : label;
  }
  if (item.kind === 'annotation') {
    const where = item.anchor.snippet || item.anchor.selector;
    return `[${where}] ${item.text}`;
  }
  return item.text;
}

module.exports = {
  SESSION_MODES,
  canonicalizeArtifactPath,
  createSessionStore,
  normalizeFeedbackItem,
  resolveStateDir,
  sanitizeUiOptions,
  sessionKeyFor
};
