'use strict';

/**
 * Plan Canvas loopback server.
 *
 * One detached process serves every open review session: the browser chrome,
 * the rendered artifact, an SSE stream for live updates, and the long-poll
 * endpoint agents block on. Sessions are keyed by canonical artifact path
 * (see sessions.js).
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const path = require('path');

const { buildAllowedHostnames, isAllowedHostHeader, isAllowedOrigin } = require('../loopback-guard');
const { escapeHtml, renderMarkdown } = require('./markdown');
const { artifactSdkJs } = require('./sdk');
const {
  canvasCss,
  canvasClientJs,
  renderCanvasHtml,
  renderMarkdownArtifactHtml,
  renderSessionListHtml
} = require('./ui');
const { deliveryFingerprint } = require('../ui-canvas/delivery');
const { agentFromParam } = require('./agent-identity');
const { exportErrorResponse, materializeUiExports, renderUiCanvasHtml, serveUiAsset } = require('../ui-canvas/server-routes');
const { createDraftStore } = require('../ui-canvas/drafts');
const { awaitingCount, queueEntries, renderQueueIndexHtml } = require('../ui-canvas/queue');

const DEFAULT_PORT = 4517;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
// Sized for UI Canvas DOM snapshots (capped separately in ui-canvas/feedback.js).
const MAX_BODY_BYTES = 8 * 1024 * 1024;
// How long the "agent is thinking" indicator survives without the agent
// checking back in, before presence decays to the honest queued/waiting.
const DEFAULT_THINKING_STALE_MS = 90 * 1000;
// An explicit typing signal expires faster: it means "a reply is seconds away".
const DEFAULT_TYPING_EXPIRY_MS = 30 * 1000;
// Presence is push-based, so expiring states need a tick to re-broadcast on.
const DEFAULT_PRESENCE_SWEEP_MS = 5 * 1000;
const TYPING_STATES = new Set(['thinking', 'typing', 'idle']);

const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function resolvePort(env = process.env) {
  const value = Number.parseInt(env.ECC_PLAN_CANVAS_PORT || '', 10);
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : DEFAULT_PORT;
}

function resolveIdleTimeoutMs(env = process.env) {
  const raw = String(env.ECC_PLAN_CANVAS_IDLE_MS || '').trim().toLowerCase();
  if (raw === '0' || raw === 'off') return 0;
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_IDLE_TIMEOUT_MS;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

// Artifact pages render inside a sandboxed iframe (no allow-same-origin) and
// legitimately run CDN scripts (Mermaid) plus inline loaders, so the default
// restrictive CSP cannot apply. A sandbox-only CSP mirrors the iframe
// attribute instead: scripts keep working, but the document gets an opaque
// origin, which neuters direct-navigation abuse of the loopback API (no CORS
// reads, JSON POSTs are preflight-blocked) without changing in-iframe
// behavior. A hostile <meta> CSP in a raw HTML artifact can only narrow this
// further, never loosen it.
const ARTIFACT_CSP = 'sandbox allow-scripts allow-forms allow-popups';

function sendHtml(res, statusCode, html, { csp = true } = {}) {
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
  if (csp === 'artifact') {
    headers['content-security-policy'] = ARTIFACT_CSP;
  } else if (csp) {
    headers['content-security-policy'] =
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self'";
  }
  res.writeHead(statusCode, headers);
  res.end(html);
}

// Sibling assets have an explicit 64 MiB resource limit (413 above it), separate
// from request-body limits. Reads use at most the sampled size plus one sentinel.
const MAX_ARTIFACT_ASSET_BYTES = 64 * 1024 * 1024;

function assetReadError(code = 'EARTIFACT_UNSAFE') {
  return Object.assign(new Error('Artifact sibling read refused'), { code });
}

function sameAssetIdentity(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode;
}

function sameAssetFile(before, after) {
  return after.isFile() && sameAssetIdentity(before, after) && before.size === after.size
    && (before.mtimeNs ?? before.mtimeMs) === (after.mtimeNs ?? after.mtimeMs)
    && (before.ctimeNs ?? before.ctimeMs) === (after.ctimeNs ?? after.ctimeMs);
}

function assetByteLength(stats) {
  if (typeof stats.size !== 'bigint' && !Number.isSafeInteger(stats.size)) throw assetReadError();
  const size = BigInt(stats.size);
  if (size < 0n) throw assetReadError();
  if (size > BigInt(MAX_ARTIFACT_ASSET_BYTES)) throw assetReadError('EARTIFACT_TOO_LARGE');
  return Number(size);
}

function snapshotAssetChain(realTarget) {
  const root = path.parse(realTarget).root;
  const parts = path.relative(root, realTarget).split(path.sep).filter(Boolean);
  const paths = [root];
  for (const part of parts) paths.push(path.join(paths[paths.length - 1], part));
  return paths.map((entryPath, index) => {
    const stats = fs.lstatSync(entryPath, { bigint: true });
    const leaf = index === paths.length - 1;
    if (stats.isSymbolicLink() || !(leaf ? stats.isFile() : stats.isDirectory())) throw assetReadError();
    return { path: entryPath, stats, leaf };
  });
}

function revalidateAssetPath({ baseDir, resolved, realBase, realTarget, chain }) {
  if (fs.realpathSync(baseDir) !== realBase || fs.realpathSync(resolved) !== realTarget) throw assetReadError();
  for (const entry of chain) {
    const current = fs.lstatSync(entry.path, { bigint: true });
    if (current.isSymbolicLink() || !(entry.leaf ? sameAssetFile(entry.stats, current)
      : current.isDirectory() && sameAssetIdentity(entry.stats, current))) throw assetReadError();
  }
}

function readAssetDescriptor(fd, size) {
  const buffer = Buffer.alloc(size + 1);
  let bytes = 0;
  while (bytes < buffer.length) {
    const requested = buffer.length - bytes;
    const count = fs.readSync(fd, buffer, bytes, requested, bytes);
    if (!Number.isInteger(count) || count < 0 || count > requested) throw assetReadError();
    if (count === 0) break;
    bytes += count;
  }
  if (bytes !== size) throw assetReadError();
  return buffer.subarray(0, bytes);
}

// Canonical ancestors are sampled from the filesystem root, not just realBase.
// Revalidation detects observed replacements, but portable pathname operations
// are not atomic openat confinement: repeated swap/restore or same-inode content
// races can evade observations. This helper covers siblings only, not the direct
// session.file read. O_NOFOLLOW protects the leaf only where the flag exists.
function readSiblingAsset(baseDir, resolved) {
  const realBase = fs.realpathSync(baseDir);
  const realTarget = fs.realpathSync(resolved);
  const relative = path.relative(realBase, realTarget);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw assetReadError();
  const chain = snapshotAssetChain(realTarget);
  const expected = chain[chain.length - 1].stats;
  const size = assetByteLength(expected);
  const snapshot = { baseDir, resolved, realBase, realTarget, chain };
  revalidateAssetPath(snapshot);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(realTarget, flags);
  } catch (error) {
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') throw assetReadError();
    throw error;
  }
  let primaryError;
  let data;
  try {
    if (!sameAssetFile(expected, fs.fstatSync(fd, { bigint: true }))) throw assetReadError();
    revalidateAssetPath(snapshot);
    data = readAssetDescriptor(fd, size);
    if (!sameAssetFile(expected, fs.fstatSync(fd, { bigint: true }))) throw assetReadError();
    revalidateAssetPath(snapshot);
  } catch (error) {
    primaryError = error;
  } finally {
    try { fs.closeSync(fd); } catch (error) {
      // A close error may mean the fd is already released; never retry it or
      // replace the primary read/validation failure. Close-only failure refuses.
      if (!primaryError) primaryError = error;
    }
  }
  if (primaryError) throw primaryError;
  return { data, realTarget };
}

function createPlanCanvasServer({
  store,
  host = DEFAULT_HOST,
  version = '0.0.0',
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  heartbeatMs = 15000,
  thinkingStaleMs = DEFAULT_THINKING_STALE_MS,
  typingExpiryMs = DEFAULT_TYPING_EXPIRY_MS,
  presenceSweepMs = DEFAULT_PRESENCE_SWEEP_MS,
  onIdleShutdown = null,
  watch = fs.watch,
  drafts = null,
  log = () => {}
} = {}) {
  if (!store) throw new Error('createPlanCanvasServer requires a session store');
  // UI Canvas drafts sit next to sessions.json in the same state dir.
  const draftStore = drafts || (store.stateDir ? createDraftStore({ stateDir: store.stateDir }) : null);

  const allowedHostnames = buildAllowedHostnames(host);
  const wake = new EventEmitter();
  wake.setMaxListeners(0);
  const sseClients = new Map(); // key -> Set<res>
  const awaitCounts = new Map(); // key -> active long-poll count
  const workingKeys = new Map(); // key -> ms timestamp the agent took feedback
  const typingKeys = new Map(); // key -> ms timestamp the agent signalled composing
  const watchers = new Map(); // key -> fs.FSWatcher
  const lastPresence = new Map(); // key -> last broadcast state, for sweep diffing
  let idleTimer = null;
  let presenceSweep = null;
  let closed = false;

  // --- presence + SSE ---------------------------------------------------

  /**
   * Presence never claims more than the server actually knows:
   *
   *   ended     session is closed
   *   typing    agent signalled it is composing a reply (self-expiring)
   *   thinking  agent took the feedback and is working on it (self-expiring)
   *   listening an `await` long poll is parked on this session right now
   *   queued    feedback is sitting undelivered with nobody listening
   *   waiting   nothing queued, nobody listening
   *
   * `thinking` and `typing` expire on their own so a crashed or distracted
   * agent decays to an honest `queued`/`waiting` instead of spinning forever.
   * The old `working` pill had no expiry and no re-broadcast, so it stuck at
   * "agent working" while nothing at all was listening.
   */
  function presenceFor(key, now = Date.now()) {
    const session = store.get(key);
    if (!session || session.status === 'ended') return 'ended';
    const typingAt = typingKeys.get(key);
    if (typingAt !== undefined && now - typingAt < typingExpiryMs) return 'typing';
    const workingAt = workingKeys.get(key);
    if (workingAt !== undefined && now - workingAt < thinkingStaleMs) return 'thinking';
    if ((awaitCounts.get(key) || 0) > 0) return 'listening';
    return session.pendingFeedback && session.pendingFeedback.length > 0 ? 'queued' : 'waiting';
  }

  function broadcast(key, event, payload) {
    const clients = sseClients.get(key);
    if (!clients) return;
    const frameText = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) client.write(frameText);
  }

  function presencePayload(key) {
    const session = store.get(key);
    return { state: presenceFor(key), agent: (session && session.agent) || null };
  }

  function broadcastPresence(key) {
    const payload = presencePayload(key);
    lastPresence.set(key, payload.state);
    broadcast(key, 'presence', payload);
  }

  // Re-broadcast only where an expiry actually changed the answer, so an
  // untouched canvas sees the thinking bubble clear itself.
  function sweepPresence() {
    for (const key of sseClients.keys()) {
      const state = presenceFor(key);
      if (lastPresence.get(key) !== state) broadcastPresence(key);
    }
  }

  function startPresenceSweep() {
    if (presenceSweep || !presenceSweepMs) return;
    presenceSweep = setInterval(sweepPresence, presenceSweepMs);
    if (presenceSweep.unref) presenceSweep.unref();
  }

  // The agent is off working on this feedback batch; start the thinking clock.
  function markThinking(key) {
    workingKeys.set(key, Date.now());
    typingKeys.delete(key);
  }

  // A reply landed (or the agent picked the session back up): stop pretending.
  function clearAgentActivity(key) {
    workingKeys.delete(key);
    typingKeys.delete(key);
  }

  function connectionCount() {
    let total = 0;
    for (const clients of sseClients.values()) total += clients.size;
    for (const count of awaitCounts.values()) total += count;
    return total;
  }

  function armIdleTimer() {
    if (!idleTimeoutMs || closed) return;
    if (connectionCount() > 0) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (connectionCount() === 0 && !closed) {
        log('[plan-canvas] idle timeout reached, shutting down');
        if (onIdleShutdown) onIdleShutdown();
      }
    }, idleTimeoutMs);
    if (idleTimer.unref) idleTimer.unref();
  }

  function noteConnectionOpened() {
    clearTimeout(idleTimer);
  }

  function noteConnectionClosed() {
    armIdleTimer();
  }

  // --- artifact watching --------------------------------------------------

  function deliveryResponse(session, receipt, pending) {
    const active = new Set(receipt.itemIds);
    return { status: 'queued', accepted: receipt.itemIds.length, pending,
      acceptedEditIds: receipt.editIds, acceptedText: receipt.text || '',
      batches: (session.uiBatches || []).filter(batch => active.has(batch.id)), acknowledgedBatches: session.uiAcknowledged || [],
      presence: presenceFor(session.key), sessionEnded: session.status === 'ended' };
  }

  function acknowledgeUiBatches(session, ids, reload = false, replyText) {
    const result = store.acknowledgeUiBatches(session.key, ids, replyText);
    if (result && result.batches.length) broadcast(session.key, 'ui-ack', { batches: result.batches, reload });
    return result;
  }

  function acknowledgeUiSnapshot(session, content) {
    if (session.mode !== 'ui' || !(session.uiBatches || []).length) return;
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const index = session.uiBatches.findIndex(batch => batch.snapshotHash === hash);
    // Only the exact batch and earlier batches the editor successfully
    // replayed are known to be present; unresolved selectors stay queued.
    if (index >= 0) {
      const batch = session.uiBatches[index];
      acknowledgeUiBatches(session, [batch.id, ...(batch.includedBatches || []).filter(id => session.uiBatches.some(known => known.id === id))]);
    }
  }

  function watchSession(session) {
    if (watchers.has(session.key)) return;
    const dir = path.dirname(session.file);
    const base = path.basename(session.file);
    let debounce = null;
    try {
      const watcher = watch(dir, (eventType, filename) => {
        if (filename && filename !== base) return;
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          const current = store.get(session.key);
          try { if (current) acknowledgeUiSnapshot(current, fs.readFileSync(current.file)); } catch { /* missing or partial saves do not acknowledge */ }
          broadcast(session.key, 'reload', {});
        }, 150);
      });
      watcher.on('error', () => watchers.delete(session.key));
      watchers.set(session.key, watcher);
    } catch {
      // Watching is best-effort; manual reload still works.
    }
  }

  function unwatchSession(key) {
    const watcher = watchers.get(key);
    if (watcher) {
      watcher.close();
      watchers.delete(key);
    }
  }

  // --- session actions ------------------------------------------------------

  function endSession(key, endedBy) {
    const session = store.end(key, endedBy);
    if (!session) return null;
    clearAgentActivity(key);
    wake.emit(`wake:${key}`);
    broadcast(key, 'ended', { endedBy: session.endedBy });
    broadcastPresence(key);
    unwatchSession(key);
    return session;
  }

  // --- UI Canvas drafts and queue ----------------------------------------------

  function uiQueue() {
    return queueEntries(store, { drafts: draftStore, presenceFor });
  }

  // An Apply or Save and Finish hands the edits to the agent: the draft that
  // held them is done. Other tabs learn which edits and batches left with it
  // so they never deliver them twice.
  function clearDraftOnDelivery(session, accepted, deliveryId) {
    if (!draftStore || !session || session.mode !== 'ui') return;
    const delivered = accepted.filter(item => item.kind === 'edits' || item.kind === 'finish');
    if (!delivered.length) return;
    draftStore.clear(session.key);
    const ids = new Set(delivered.map(item => item.id));
    broadcast(session.key, 'draft', {
      draftRevision: 0,
      delivered: true,
      ...(deliveryId ? { deliveryId } : {}),
      acceptedEditIds: delivered.flatMap(item => item.edits.filter(edit => !edit.stale).map(edit => edit.id)),
      batches: (session.uiBatches || []).filter(batch => ids.has(batch.id))
    });
  }

  async function handleDraft(req, res, key) {
    const session = store.get(key);
    if (!session) return sendJson(res, 404, { error: 'unknown session' });
    if (session.mode !== 'ui' || !draftStore) return sendJson(res, 400, { error: 'drafts belong to UI canvas sessions' });
    if (req.method === 'GET') return sendJson(res, 200, { draft: draftStore.get(key), draftRevision: draftStore.revision(key) });
    // A JSON content type keeps cross-site form posts out (they cannot set it
    // without a CORS preflight the server never grants).
    if (!/^application\/json(\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
      return sendJson(res, 415, { error: 'draft updates must be application/json' });
    }
    const body = await readJsonBody(req);
    const current = store.get(key);
    if (!current || current.status === 'ended') return sendJson(res, 409, { error: 'session already ended' });
    let draft;
    try {
      draft = draftStore.put(key, body);
    } catch (error) {
      if (error.status) return sendJson(res, error.status, { error: error.message });
      return sendJson(res, 500, { error: 'could not persist the draft' });
    }
    broadcast(key, 'draft', { draftRevision: draft.revision });
    return sendJson(res, 200, { draft });
  }

  // --- request handlers -------------------------------------------------------

  async function handleApi(req, res, url) {
    const { pathname } = url;

    if (req.method === 'POST' && pathname === '/api/sessions') {
      const body = await readJsonBody(req);
      if (!body.file || typeof body.file !== 'string') {
        return sendJson(res, 400, { error: 'file is required' });
      }
      if (!fs.existsSync(path.resolve(body.file))) {
        return sendJson(res, 404, { error: `artifact not found: ${body.file}` });
      }
      const mode = body.mode === 'ui' ? 'ui' : 'plan';
      if (mode === 'ui' && !/\.html?$/i.test(body.file)) {
        return sendJson(res, 400, { error: 'ui canvas sessions require an .html artifact' });
      }
      const { session, refused } = store.open(body.file, {
        reopen: Boolean(body.reopen),
        mode,
        ui: body.ui && typeof body.ui === 'object' ? body.ui : null
      });
      if (refused) {
        return sendJson(res, 409, {
          status: 'user-ended',
          key: session.key,
          next_step: 'The user ended this review from the browser. Do not reopen it unless they ask; pass reopen:true when they do.'
        });
      }
      watchSession(session);
      broadcastPresence(session.key);
      return sendJson(res, 200, {
        status: 'open',
        key: session.key,
        file: session.file,
        mode: session.mode || 'plan',
        url: `/canvas/${session.key}`
      });
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sessions = store.list().map(summary => (summary.mode === 'ui' && draftStore
        ? { ...summary, draftRevision: draftStore.revision(summary.key) } : summary));
      return sendJson(res, 200, { sessions });
    }

    if (req.method === 'GET' && pathname === '/api/queue') {
      const sessions = uiQueue();
      return sendJson(res, 200, { sessions, awaiting: awaitingCount(sessions) });
    }

    const draftMatch = pathname.match(/^\/api\/session\/([a-f0-9]{12})\/draft$/);
    if (draftMatch && (req.method === 'GET' || req.method === 'PUT')) {
      return handleDraft(req, res, draftMatch[1]);
    }

    if (req.method === 'GET' && pathname === '/api/await') {
      const keyParam = url.searchParams.get('key');
      const file = url.searchParams.get('file');
      if (keyParam && !/^[a-f0-9]{12}$/.test(keyParam)) return sendJson(res, 400, { error: 'invalid session key' });
      if (!keyParam && !file) return sendJson(res, 400, { error: 'key or file query parameter is required' });
      const session = keyParam ? store.get(keyParam) : store.findByFile(file);
      if (!session) return sendJson(res, 200, { status: 'missing' });
      const key = session.key;
      const descriptor = agentFromParam(url.searchParams.get('agent'));
      if (descriptor) store.setAgent(key, descriptor);
      const timeoutRaw = url.searchParams.get('timeoutMs');
      const timeoutMs = timeoutRaw === null ? null : Math.max(0, Number.parseInt(timeoutRaw, 10) || 0);

      let first;
      try { first = store.takeFeedback(key); }
      catch { return sendJson(res, 500, { error: 'could not persist feedback delivery; re-run await' }); }
      if (first.status !== 'waiting') {
        if (first.status === 'feedback') markThinking(key);
        broadcastPresence(key);
        return sendJson(res, 200, first);
      }

      // Long poll: hold the request open until feedback or session end.
      noteConnectionOpened();
      awaitCounts.set(key, (awaitCounts.get(key) || 0) + 1);
      clearAgentActivity(key);
      broadcastPresence(key);

      let settled = false;
      let heartbeat = null;
      let waitTimer = null;
      const finish = payload => {
        if (settled) return;
        settled = true;
        cleanup();
        if (payload) {
          if (payload.status === 'feedback') markThinking(key);
          res.end(JSON.stringify(payload));
        }
        broadcastPresence(key);
        noteConnectionClosed();
      };
      const onWake = () => {
        try { const result = store.takeFeedback(key); if (result.status !== 'waiting') finish(result); }
        catch { finish({ status: 'waiting', note: 'feedback remains queued; re-run await after storage recovers' }); }
      };
      // Settle held polls on shutdown so server.close() can complete; the
      // CLI tells agents to simply re-run await.
      const onServerClose = () =>
        finish({ status: 'waiting', note: 'canvas server is shutting down; re-run await' });
      const cleanup = () => {
        wake.removeListener(`wake:${key}`, onWake);
        wake.removeListener('server-close', onServerClose);
        clearInterval(heartbeat);
        clearTimeout(waitTimer);
        awaitCounts.set(key, Math.max(0, (awaitCounts.get(key) || 1) - 1));
      };

      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      // Leading whitespace keeps the connection visibly alive without
      // corrupting the JSON payload written at the end.
      res.write(' ');
      heartbeat = setInterval(() => {
        if (!settled) res.write(' ');
      }, heartbeatMs);
      if (timeoutMs !== null) {
        waitTimer = setTimeout(() => finish({ status: 'waiting' }), timeoutMs);
      }
      wake.on(`wake:${key}`, onWake);
      wake.once('server-close', onServerClose);
      req.on('close', () => finish(null));
      return undefined;
    }

    if (req.method === 'POST' && pathname === '/api/end') {
      const body = await readJsonBody(req);
      if (!body.file || typeof body.file !== 'string') {
        return sendJson(res, 400, { error: 'file is required' });
      }
      const session = store.findByFile(body.file);
      if (!session) return sendJson(res, 404, { error: 'no session for that file' });
      endSession(session.key, 'agent');
      return sendJson(res, 200, { status: 'ended', endedBy: 'agent' });
    }

    const sessionMatch = pathname.match(/^\/api\/session\/([a-f0-9]{12})\/(feedback|end|reply|typing)$/);
    if (sessionMatch && req.method === 'POST') {
      const [, key, action] = sessionMatch;
      const session = store.get(key);
      if (!session) return sendJson(res, 404, { error: 'unknown session' });

      if (action === 'feedback') {
        const body = await readJsonBody(req);
        const session = store.get(key);
        let items = Array.isArray(body.items) ? body.items : [];
        const deliveryId = body.deliveryId;
        let fingerprint = null;
        if (deliveryId !== undefined) {
          if (session.mode !== 'ui' || typeof deliveryId !== 'string' || !/^[a-f0-9]{32}$/.test(deliveryId)
              || (body.endSession !== undefined && typeof body.endSession !== 'boolean')
              || items.length !== 1 || !['edits', 'finish'].includes(items[0] && items[0].kind)
              || Boolean(body.endSession) !== (items[0].kind === 'finish')) return sendJson(res, 400, { error: 'invalid UI delivery token or payload' });
          fingerprint = deliveryFingerprint(items, body.endSession);
          const receipt = session.uiDeliveries && session.uiDeliveries[deliveryId];
          if (receipt) {
            if (receipt.fingerprint !== fingerprint) return sendJson(res, 409, { error: 'delivery token payload changed' });
            return sendJson(res, 200, deliveryResponse(session, receipt, session.pendingFeedback.length));
          }
        }
        // Checked before any export is written: a stale tab must not replace
        // the design a finished session already handed over.
        if (session.status === 'ended') return sendJson(res, 409, { error: 'session already ended' });
        if (session.mode === 'ui') {
          try {
            items = materializeUiExports(session, items);
          } catch (error) {
            const failure = exportErrorResponse(error);
            return sendJson(res, failure.status, { error: failure.error });
          }
        }
        let result;
        try { result = store.queueFeedback(key, items, { endSession: Boolean(body.endSession), deliveryId, fingerprint }); }
        catch { return sendJson(res, 500, { error: 'could not persist feedback' }); }
        if (!result) return sendJson(res, 409, { error: 'session already ended' });
        // Acceptance is already durable. Notification failures must not turn
        // a committed delivery into a rejection that invites a fresh token.
        try { wake.emit(`wake:${key}`); } catch { /* accepted feedback remains discoverable */ }
        try {
          broadcast(key, 'chat-sync', { chat: store.get(key).chat });
          if (body.endSession) broadcast(key, 'ended', { endedBy: 'user', ...(deliveryId ? { deliveryId, finished: items[0].kind === 'finish' } : {}) });
          broadcastPresence(key);
        } catch { /* accepted feedback remains discoverable */ }
        const current = store.get(key);
        try { clearDraftOnDelivery(current, result.accepted, deliveryId); } catch { /* the delivery stands; a stale draft only re-offers edits the agent already holds */ }
        if (deliveryId) return sendJson(res, 200, deliveryResponse(current, current.uiDeliveries[deliveryId], current.pendingFeedback.length));
        return sendJson(res, 200, {
          status: 'queued',
          accepted: result.accepted.length,
          pending: current.pendingFeedback.length,
          batches: result.accepted.filter(item => item.kind === 'edits').map(item => ({ id: item.id, snapshotHash: item.snapshotHash, includedBatches: item.includedBatches || [], edits: item.edits.filter(edit => !edit.stale) })),
          presence: presenceFor(key)
        });
      }

      if (action === 'end') {
        endSession(key, 'user');
        return sendJson(res, 200, { status: 'ended', endedBy: 'user' });
      }

      if (action === 'reply') {
        const body = await readJsonBody(req);
        const session = store.get(key);
        const ids = body.acknowledge;
        if (ids !== undefined && (session.mode !== 'ui' || !Array.isArray(ids) || !ids.length || ids.length > 50
            || ids.some(id => typeof id !== 'string' || !/^fb-[1-9][0-9]{0,15}$/.test(id)))) {
          return sendJson(res, 400, { error: 'acknowledge requires known UI batch IDs' });
        }
        if (body.text !== undefined && (typeof body.text !== 'string' || !body.text.trim())) {
          return sendJson(res, 400, { error: 'text must be a nonempty string' });
        }
        if (body.text === undefined && ids === undefined) return sendJson(res, 400, { error: 'text is required' });
        let acknowledgment = null;
        try {
          if (ids) acknowledgment = acknowledgeUiBatches(session, ids, true, body.text);
        } catch { return sendJson(res, 500, { error: 'could not persist UI acknowledgment' }); }
        if (ids && acknowledgment === null) return sendJson(res, 400, { error: 'unknown UI batch ID' });
        const entry = ids ? acknowledgment.entry : store.addAgentReply(key, body.text);
        clearAgentActivity(key);
        broadcast(key, 'chat-sync', { chat: store.get(key).chat });
        broadcastPresence(key);
        return sendJson(res, 200, { status: 'sent', ...(entry ? { at: entry.at } : {}) });
      }

      // Agents drive the chat indicator explicitly: `thinking` while they work,
      // `typing` right before a reply lands, `idle` to take the bubble down.
      if (action === 'typing') {
        const body = await readJsonBody(req);
        const state = typeof body.state === 'string' ? body.state : 'typing';
        if (!TYPING_STATES.has(state)) {
          return sendJson(res, 400, { error: `state must be one of: ${[...TYPING_STATES].join(', ')}` });
        }
        if (state === 'idle') clearAgentActivity(key);
        else if (state === 'typing') typingKeys.set(key, Date.now());
        else markThinking(key);
        broadcastPresence(key);
        return sendJson(res, 200, { status: 'ok', presence: presenceFor(key) });
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  function handleEvents(req, res, key) {
    const session = store.get(key);
    if (!session) return sendJson(res, 404, { error: 'unknown session' });
    noteConnectionOpened();
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive'
    });
    res.write(`event: chat-sync\ndata: ${JSON.stringify({ chat: session.chat })}\n\n`);
    res.write(`event: presence\ndata: ${JSON.stringify(presencePayload(key))}\n\n`);
    if (session.mode === 'ui') res.write(`event: ui-ack\ndata: ${JSON.stringify({ batches: session.uiAcknowledged || [] })}\n\n`);
    if (session.mode === 'ui' && draftStore) res.write(`event: draft\ndata: ${JSON.stringify({ draftRevision: draftStore.revision(key) })}\n\n`);
    if (!sseClients.has(key)) sseClients.set(key, new Set());
    sseClients.get(key).add(res);
    lastPresence.set(key, presenceFor(key));
    startPresenceSweep();
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    if (ping.unref) ping.unref();
    req.on('close', () => {
      clearInterval(ping);
      const clients = sseClients.get(key);
      if (clients) {
        clients.delete(res);
        if (clients.size === 0) {
          sseClients.delete(key);
          lastPresence.delete(key);
        }
      }
      noteConnectionClosed();
    });
  }

  function serveArtifact(res, key, assetPath) {
    const session = store.get(key);
    if (!session) return sendHtml(res, 404, '<h1>Unknown session</h1>');

    if (!assetPath) {
      let content;
      try {
        content = fs.readFileSync(session.file, 'utf8');
      } catch {
        return sendHtml(res, 404, `<h1>Artifact missing</h1><p>${escapeHtml(session.file)} no longer exists.</p>`);
      }
      const ext = path.extname(session.file).toLowerCase();
      if (ext === '.md' || ext === '.markdown') {
        const html = renderMarkdownArtifactHtml(renderMarkdown(content), {
          title: path.basename(session.file),
          sdkSrc: '/sdk.js'
        });
        return sendHtml(res, 200, html, { csp: 'artifact' });
      }
      try { acknowledgeUiSnapshot(session, content); } catch { /* readable snapshots remain available while acknowledgment persistence recovers */ }
      const sdkTag = session.mode === 'ui'
        ? `<script src="/ui-editor.js" data-ecc-ui-canvas="editor" data-source-sha256="${crypto.createHash('sha256').update(content).digest('hex')}"></script>`
        : '<script src="/sdk.js"></script>';
      const injected = content.includes('</body>')
        ? content.replace('</body>', `${sdkTag}\n</body>`)
        : `${content}\n${sdkTag}`;
      return sendHtml(res, 200, injected, { csp: 'artifact' });
    }

    // Sibling assets resolve relative to the artifact's directory and must
    // stay confined to it. The prefix check alone is insufficient: a symlink
    // inside the directory can point outside it, so the check is repeated
    // against the real paths and fails closed when they cannot be resolved.
    const baseDir = path.dirname(session.file);
    const resolved = path.resolve(baseDir, assetPath);
    if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
      return sendJson(res, 403, { error: 'asset path escapes artifact directory' });
    }
    let realTarget;
    let data;
    try {
      ({ data, realTarget } = readSiblingAsset(baseDir, resolved));
    } catch (error) {
      if (error.code === 'EARTIFACT_TOO_LARGE') return sendJson(res, 413, { error: 'asset too large' });
      if (error.code === 'EARTIFACT_UNSAFE') return sendJson(res, 403, { error: 'asset changed or unsafe' });
      return sendJson(res, 404, { error: 'asset not found' });
    }
    // MIME comes from the link/request name first so a symlinked asset keeps
    // the type the page asked for; the target extension is the fallback.
    const type = CONTENT_TYPES[path.extname(resolved).toLowerCase()]
      || CONTENT_TYPES[path.extname(realTarget).toLowerCase()]
      || 'application/octet-stream';
    const headers = { 'content-type': type, 'cache-control': 'no-store' };
    if (type.startsWith('text/html') || type === 'image/svg+xml') {
      headers['content-security-policy'] = ARTIFACT_CSP;
    }
    res.writeHead(200, headers);
    return res.end(data);
  }

  const server = http.createServer((req, res) => {
    if (!isAllowedHostHeader(req.headers.host, allowedHostnames)) {
      return sendJson(res, 403, { error: 'forbidden host header' });
    }
    if (!isAllowedOrigin(req.headers.origin, allowedHostnames)) {
      return sendJson(res, 403, { error: 'forbidden origin' });
    }
    const url = new URL(req.url, `http://${req.headers.host}`);
    const { pathname } = url;

    Promise.resolve()
      .then(() => {
        if (req.method === 'GET' && pathname === '/health') {
          return sendJson(res, 200, { ok: true, app: 'ecc-plan-canvas', version });
        }
        if (req.method === 'POST' && pathname === '/shutdown') {
          sendJson(res, 200, { status: 'stopping' });
          setImmediate(() => {
            if (onIdleShutdown) onIdleShutdown();
          });
          return undefined;
        }
        if (req.method === 'GET' && pathname === '/') {
          return sendHtml(res, 200, renderSessionListHtml(store.list()));
        }
        if (req.method === 'GET' && pathname === '/canvas.css') {
          res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(canvasCss());
        }
        if (req.method === 'GET' && pathname === '/client.js') {
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(canvasClientJs());
        }
        if (req.method === 'GET' && pathname === '/sdk.js') {
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(artifactSdkJs());
        }
        if (req.method === 'GET' && serveUiAsset(pathname, res)) return undefined;
        if (req.method === 'GET' && (pathname === '/canvas' || pathname === '/canvas/')) {
          return sendHtml(res, 200, renderQueueIndexHtml(uiQueue()));
        }
        const canvasMatch = pathname.match(/^\/canvas\/([a-f0-9]{12})$/);
        if (req.method === 'GET' && canvasMatch) {
          const session = store.get(canvasMatch[1]);
          if (!session) return sendHtml(res, 404, '<h1>Unknown session</h1>');
          return sendHtml(res, 200, session.mode === 'ui' ? renderUiCanvasHtml(session) : renderCanvasHtml(session));
        }
        const eventsMatch = pathname.match(/^\/events\/([a-f0-9]{12})$/);
        if (req.method === 'GET' && eventsMatch) {
          return handleEvents(req, res, eventsMatch[1]);
        }
        const artifactMatch = pathname.match(/^\/artifact\/([a-f0-9]{12})\/(.*)$/);
        if (req.method === 'GET' && artifactMatch) {
          const assetPath = decodeURIComponent(artifactMatch[2]);
          return serveArtifact(res, artifactMatch[1], assetPath || null);
        }
        if (pathname.startsWith('/api/')) {
          return handleApi(req, res, url);
        }
        return sendJson(res, 404, { error: 'not found' });
      })
      .catch(error => {
        if (!res.headersSent) sendJson(res, 400, { error: error.message });
        else res.end();
      });
  });

  function close() {
    closed = true;
    clearTimeout(idleTimer);
    clearInterval(presenceSweep);
    presenceSweep = null;
    lastPresence.clear();
    for (const key of watchers.keys()) unwatchSession(key);
    for (const clients of sseClients.values()) {
      for (const client of clients) client.end();
    }
    sseClients.clear();
    wake.emit('server-close');
    return new Promise((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
      // Browser keep-alive sockets would otherwise hold close() open.
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    });
  }

  function listen(port = resolvePort()) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        armIdleTimer();
        resolve({ port: server.address().port, host });
      });
    });
  }

  return { server, listen, close, presenceFor, sweepPresence, watchSession, drafts: draftStore };
}

module.exports = {
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_THINKING_STALE_MS,
  DEFAULT_TYPING_EXPIRY_MS,
  createPlanCanvasServer,
  resolveIdleTimeoutMs,
  resolvePort
};
