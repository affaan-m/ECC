'use strict';

/**
 * UI Canvas prototype queue: every open (not ended) UI canvas session the
 * server knows, with its agent's presence. The shell shows it as a
 * collapsible left rail; `GET /canvas` serves it as an index page; the CLI's
 * `ecc-ui-canvas list` prints the same entries. The count of canvases whose
 * agent is parked awaiting the human (presence `listening`) badges the rail
 * and the document title.
 */

const path = require('path');

const { escapeHtml } = require('../plan-canvas/markdown');

const QUEUE_REFRESH_MS = 3000;

/**
 * Queue entries for UI sessions. `presenceFor(key)` comes from the running
 * server; without one (CLI reading state directly) nobody can be listening,
 * so presence falls back to queued/waiting.
 */
function queueEntries(store, { drafts = null, presenceFor = null, includeEnded = false } = {}) {
  return store.list()
    .filter(summary => summary.mode === 'ui' && (includeEnded || summary.status !== 'ended'))
    .map(summary => {
      const session = store.get(summary.key) || {};
      const presence = presenceFor
        ? presenceFor(summary.key)
        : summary.status === 'ended' ? 'ended' : summary.pending > 0 ? 'queued' : 'waiting';
      return {
        key: summary.key,
        file: summary.file,
        name: path.basename(summary.file || ''),
        title: (session.ui && session.ui.title) || path.basename(summary.file || ''),
        status: summary.status,
        presence,
        pendingCount: summary.pending,
        draftRevision: drafts ? drafts.revision(summary.key) : 0,
        agent: summary.agent ? summary.agent.name || null : null,
        updatedAt: summary.updatedAt,
        url: `/canvas/${summary.key}`
      };
    })
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

function awaitingCount(entries) {
  return entries.filter(entry => entry.presence === 'listening').length;
}

const PRESENCE_LABELS = {
  listening: 'agent waiting for you',
  thinking: 'agent working',
  typing: 'agent typing',
  queued: 'feedback queued',
  waiting: 'agent not connected',
  ended: 'ended'
};

function renderRows(entries, currentKey) {
  if (!entries.length) return '<div class="qempty">No open UI canvases.</div>';
  return entries.map(entry => `<a class="qrow${entry.key === currentKey ? ' current' : ''}" href="${escapeHtml(entry.url)}" title="${escapeHtml(entry.file)}"${entry.key === currentKey ? ' aria-current="page"' : ''}>`
    + `<span class="qdot" data-state="${escapeHtml(entry.presence)}" title="${escapeHtml(PRESENCE_LABELS[entry.presence] || entry.presence)}"></span>`
    + `<span class="qtext"><span class="qtitle">${escapeHtml(entry.title)}</span><span class="qfile">${escapeHtml(entry.name)}</span></span></a>`).join('');
}

// The rail in the shell. Rows are filled by /ui-queue.js on load.
function renderQueueRail(currentKey, entries = null) {
  return `<nav id="queueRail" class="qrail" data-current="${escapeHtml(currentKey || '')}" aria-label="Prototype queue">
    <div class="qhead"><button id="queueToggle" class="qtoggle" type="button" aria-expanded="true" title="Collapse the prototype queue" aria-label="Toggle the prototype queue"><svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 6h12M4 10h12M4 14h12"/></svg></button><span class="qlabel">Prototypes</span><span id="queueCount" class="qcount" hidden title="Canvases whose agent is waiting for you"></span></div>
    <div id="queueList" class="qlist" role="list">${entries ? renderRows(entries, currentKey) : ''}</div>
  </nav>`;
}

// GET /canvas: the queue on its own page, for when no session key is given.
function renderQueueIndexHtml(entries) {
  const count = awaitingCount(entries);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${count ? `(${count}) ` : ''}UI Canvas queue</title>
<link rel="stylesheet" href="/ui-canvas.css">
<link rel="stylesheet" href="/ui-queue.css">
</head>
<body class="qindex">
<main>
  <h1>UI Canvas queue</h1>
  <p class="qsub">Open UI canvases. A pulsing dot means the agent is waiting for you.</p>
  ${renderQueueRail('', entries)}
</main>
<script src="/ui-queue.js"></script>
</body>
</html>`;
}

function queueCss() {
  return `
  .layout > .qrail{width:228px;flex:none;border-right:1px solid var(--border);background:var(--bg2)}
  .qrail{display:flex;flex-direction:column;min-height:0;overflow:hidden}
  .qrail.collapsed{width:40px}
  .qrail.collapsed .qlabel,.qrail.collapsed .qtext{display:none}
  .qrail.collapsed .qrow{justify-content:center;padding:9px 0}
  .qhead{display:flex;align-items:center;gap:8px;padding:10px 10px 8px;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--text3)}
  .qrail.collapsed .qhead{flex-direction:column;padding:10px 0 8px}
  .qtoggle{width:22px;height:22px;flex:none;border:1px solid var(--border);border-radius:6px;background:var(--bg3);color:var(--text2);font-size:12px;line-height:1}
  .qlabel{flex:1}
  .qcount{font-family:var(--mono);font-size:10px;letter-spacing:0;color:var(--on-accent);background:var(--accent);border-radius:99px;padding:1px 7px}
  .qlist{flex:1;overflow-y:auto;padding:0 6px 10px;display:flex;flex-direction:column;gap:2px}
  .qrow{display:flex;align-items:center;gap:9px;padding:7px 8px;border-radius:7px;color:var(--text);text-decoration:none;border:1px solid transparent}
  .qrow:hover{background:var(--bg3)}
  .qrow.current{background:var(--accent-glow);border-color:var(--accent-dim)}
  .qtext{display:flex;flex-direction:column;min-width:0}
  .qtitle{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .qfile{font-family:var(--mono);font-size:10.5px;color:var(--text3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .qdot{width:8px;height:8px;flex:none;border-radius:99px;background:var(--text3)}
  .qdot[data-state="listening"]{background:var(--green);box-shadow:0 0 0 3px var(--green-glow);animation:pulse 2s infinite}
  .qdot[data-state="thinking"],.qdot[data-state="typing"]{background:var(--teal);box-shadow:0 0 0 3px var(--teal-glow)}
  .qdot[data-state="queued"]{background:var(--orange);box-shadow:0 0 0 3px var(--orange-glow)}
  .qempty{font-size:11.5px;color:var(--text3);padding:6px 8px}
  .qrail.offline .qlist{opacity:.55}
  body.qindex{overflow:auto}
  body.qindex main{max-width:560px;margin:48px auto;padding:0 16px}
  body.qindex h1{font-size:18px;margin-bottom:4px}
  body.qindex .qsub{font-size:12.5px;color:var(--text2);margin-bottom:16px}
  body.qindex .qrail{border:1px solid var(--border);border-radius:10px;background:var(--bg2)}
  body.qindex .qtoggle{display:none}
  @media (prefers-reduced-motion:reduce){.qdot{animation:none!important}}
`;
}

// Runs in the shell and on the index page: polls /api/queue, renders the
// rows as links (clicking one navigates to that canvas), and keeps the
// waiting count on the rail and in the document title.
function queueClientJs() {
  return String.raw`'use strict';
(() => {
  const rail = document.getElementById('queueRail');
  if (!rail) return;
  const list = document.getElementById('queueList');
  const countEl = document.getElementById('queueCount');
  const toggle = document.getElementById('queueToggle');
  const current = rail.getAttribute('data-current') || '';
  const baseTitle = document.title.replace(/^\(\d+\) /, '');
  const COLLAPSE_KEY = 'ecc-ui-canvas:queue-collapsed';
  const LABELS = ${JSON.stringify(PRESENCE_LABELS)};
  function setCollapsed(collapsed) {
    rail.classList.toggle('collapsed', collapsed);
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.title = collapsed ? 'Expand the prototype queue' : 'Collapse the prototype queue';
    }
  }
  let collapsed = null;
  try { const saved = localStorage.getItem(COLLAPSE_KEY); if (saved !== null) collapsed = saved === '1'; } catch (_e) { /* blocked */ }
  if (collapsed === null) collapsed = Boolean(window.matchMedia && window.matchMedia('(max-width: 900px)').matches);
  if (current) setCollapsed(collapsed);
  if (toggle) toggle.addEventListener('click', () => {
    collapsed = !rail.classList.contains('collapsed');
    setCollapsed(collapsed);
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0'); } catch (_e) { /* blocked */ }
  });
  function row(entry) {
    const a = document.createElement('a');
    a.className = 'qrow' + (entry.key === current ? ' current' : '');
    a.href = '/canvas/' + entry.key;
    a.title = entry.file + ' · ' + (LABELS[entry.presence] || entry.presence);
    if (entry.key === current) a.setAttribute('aria-current', 'page');
    const dot = document.createElement('span');
    dot.className = 'qdot';
    dot.setAttribute('data-state', entry.presence);
    const text = document.createElement('span');
    text.className = 'qtext';
    const title = document.createElement('span');
    title.className = 'qtitle';
    title.textContent = entry.title;
    const file = document.createElement('span');
    file.className = 'qfile';
    file.textContent = entry.name;
    text.append(title, file);
    a.append(dot, text);
    return a;
  }
  function render(body) {
    const entries = Array.isArray(body.sessions) ? body.sessions.filter(entry => entry && /^[a-f0-9]{12}$/.test(entry.key)) : [];
    list.innerHTML = '';
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'qempty';
      empty.textContent = 'No open UI canvases.';
      list.appendChild(empty);
    } else {
      entries.forEach(entry => list.appendChild(row(entry)));
    }
    const count = Number(body.awaiting) || 0;
    countEl.hidden = count === 0;
    countEl.textContent = String(count);
    document.title = (count ? '(' + count + ') ' : '') + baseTitle;
    rail.classList.remove('offline');
  }
  async function refresh() {
    try {
      const res = await fetch('/api/queue');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      render(await res.json());
    } catch (_e) {
      rail.classList.add('offline');
    } finally {
      setTimeout(refresh, ${QUEUE_REFRESH_MS});
    }
  }
  refresh();
})();`;
}

module.exports = {
  PRESENCE_LABELS,
  awaitingCount,
  queueClientJs,
  queueCss,
  queueEntries,
  renderQueueIndexHtml,
  renderQueueRail
};
