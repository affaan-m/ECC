#!/usr/bin/env node
'use strict';

/**
 * UI Canvas CLI: preview and hand-edit UI component mockups in the browser.
 *
 *   node scripts/ui-canvas.js open components/card.html --viewport mobile
 *   node scripts/ui-canvas.js await components/card.html
 *   node scripts/ui-canvas.js await <file> --reply "Background is now brand gray."
 *   node scripts/ui-canvas.js end <file>
 *   node scripts/ui-canvas.js list [--pending]
 *   node scripts/ui-canvas.js browser <file> [--no-open]
 *
 * The agent writes a self-contained HTML mockup, `open` shows it in the UI
 * Canvas where the human selects, drags, resizes, edits text, deletes, and
 * switches viewports, and `await` blocks until they chat, apply edits, or
 * click Save and Finish. Finish delivers the edit log plus the path of the
 * exported final markup; the agent turns that into the production component.
 *
 * Shares the Plan Canvas loopback server, state dir, and Stop/SessionStart
 * hooks; only the session mode and the agent-facing guidance differ.
 */

const fs = require('fs');
const path = require('path');

const { DEFAULT_HOST, PLAN_PROFILE, ensureServer, healthCheck, main, request, valueAfter } = require('./plan-canvas');
const { canonicalizeArtifactPath, createSessionStore, sessionKeyFor } = require('./lib/plan-canvas/sessions');
const { createDraftStore } = require('./lib/ui-canvas/drafts');
const { awaitingCount, queueEntries } = require('./lib/ui-canvas/queue');
const { openBrowser } = require('./lib/platform-launch');

function usage() {
  return [
    'UI Canvas - preview, hand-edit, and approve UI component mockups in the browser',
    '',
    'Usage:',
    '  node scripts/ui-canvas.js                      Show server status and sessions',
    '  node scripts/ui-canvas.js open <file.html>     Open (or resume) a preview session',
    '  node scripts/ui-canvas.js await <file.html>    Block until the human chats, applies edits, or finishes',
    '  node scripts/ui-canvas.js pending              Show feedback queued for no listener',
    '  node scripts/ui-canvas.js typing <file.html>   Show a thinking/typing indicator in chat',
    '  node scripts/ui-canvas.js end <file.html>      End a session as the agent',
    '  node scripts/ui-canvas.js list                 List open UI canvases (presence, queued feedback, drafts)',
    '  node scripts/ui-canvas.js browser [file.html]  Print (and open) the canvas URL; no file opens the queue',
    '  node scripts/ui-canvas.js stop                 Shut down the shared canvas server',
    '  node scripts/ui-canvas.js server               Run the server in the foreground',
    '',
    'Options:',
    '  open:  --viewport <mobile|desktop|custom|WxH>  Initial viewport (default desktop)',
    '         --title <text>  Tab title shown in the browser',
    '         --no-open       Do not launch a browser window',
    '         --reopen        Reopen a session the user ended from the browser',
    '  await: --session-key <key>  Resume by an opaque session key instead of a file path',
    '         --reply <msg>  Show an agent reply in the canvas chat before waiting',
    '         --ack <fb-id[,fb-id]>  Confirm specific Apply batches are incorporated into the file',
    '         --timeout-ms <n>  Return {status:"waiting"} after n ms (tests/debug only)',
    '  typing: --state <thinking|typing|idle>  Defaults to typing',
    '  list:  --pending  Only canvases with feedback queued for the agent',
    '  browser: --no-open  Print the URL without launching a browser window',
    '  server: --port <n> --host <h>',
    '',
    'Finish payloads name <file>.edited.html (final markup) and <file>.edits.json (edit log) next to the artifact;',
    'each Apply batch writes its own <file>.apply-<batch>.edited.html and .edits.json pair.',
    'Environment: ECC_PLAN_CANVAS_PORT, ECC_PLAN_CANVAS_STATE_DIR, ECC_PLAN_CANVAS_IDLE_MS, ECC_CANVAS_AGENT'
  ].join('\n');
}

function validateHtml(file) {
  if (!/\.html?$/i.test(file)) {
    throw new Error('ui-canvas opens self-contained .html mockups; write the component to an .html file first');
  }
}

function absoluteUrl(port, relative) {
  return `http://${DEFAULT_HOST}:${port}${relative}`;
}

// Every open UI canvas with its presence, queued feedback, and draft
// revision. With no server running nobody can be listening, so it reads the
// state dir directly and reports queued/waiting.
async function cmdList(args, { stateDir, port }) {
  const pendingOnly = args.includes('--pending');
  const running = Boolean(await healthCheck(port));
  let entries;
  if (running) {
    const res = await request(port, 'GET', '/api/queue');
    if (res.statusCode !== 200) throw new Error(res.body.error || `list failed (HTTP ${res.statusCode})`);
    entries = Array.isArray(res.body.sessions) ? res.body.sessions : [];
  } else {
    entries = queueEntries(createSessionStore({ stateDir }), { drafts: createDraftStore({ stateDir }) });
  }
  const sessions = entries
    .filter(entry => !pendingOnly || entry.pendingCount > 0)
    .map(entry => ({
      key: entry.key,
      file: entry.file,
      title: entry.title,
      presence: entry.presence,
      pendingCount: entry.pendingCount,
      draftRevision: entry.draftRevision,
      ...(running ? { url: absoluteUrl(port, entry.url) } : {})
    }));
  const result = {
    status: 'ok',
    server: running ? absoluteUrl(port, '') : 'not running',
    awaiting: awaitingCount(sessions),
    sessions
  };
  if (pendingOnly) {
    result.next_step = sessions.length
      ? 'Feedback is waiting. Run `ecc-ui-canvas await <file>` for each session above to receive it.'
      : 'No UI canvas feedback is waiting.';
  }
  return result;
}

// The canvas (or, with no file, the queue page) in the user's browser.
// Reuses the running server or starts it; the session must already exist.
async function cmdBrowser(args, { stateDir, port }) {
  const file = args[0] && !args[0].startsWith('--') ? args[0] : null;
  const noOpen = args.includes('--no-open');
  let result;
  if (!file) {
    await ensureServer({ stateDir, port });
    result = { status: 'open', url: absoluteUrl(port, '/canvas') };
  } else {
    validateHtml(file);
    if (!fs.existsSync(path.resolve(file))) throw new Error(`artifact not found: ${file}`);
    const key = sessionKeyFor(canonicalizeArtifactPath(file));
    await ensureServer({ stateDir, port });
    const res = await request(port, 'GET', '/api/sessions');
    const session = (Array.isArray(res.body.sessions) ? res.body.sessions : []).find(entry => entry.key === key && entry.mode === 'ui');
    if (!session) throw new Error(`no UI canvas session for ${file}; run \`ecc-ui-canvas open ${file}\` first`);
    result = { status: session.status === 'ended' ? 'ended' : 'open', key, file: session.file, url: absoluteUrl(port, `/canvas/${key}`) };
    if (session.status === 'ended') result.next_step = 'This canvas has ended; the page shows the ended note. Do not reopen it uninvited.';
  }
  const launch = noOpen ? { opened: false, reason: 'no-open-flag' } : openBrowser(result.url);
  return { ...result, browser: launch.opened ? 'launch requested' : 'not opened', browserReason: launch.reason };
}

const UI_PROFILE = {
  ...PLAN_PROFILE,
  mode: 'ui',
  bin: 'ecc-ui-canvas',
  tag: 'ui-canvas',
  usage,
  validateFile: validateHtml,
  commands: { list: cmdList, browser: cmdBrowser },
  openBody(args) {
    const ui = {};
    const viewport = valueAfter(args, '--viewport');
    if (viewport) ui.viewport = viewport;
    const title = valueAfter(args, '--title');
    if (title) ui.title = title;
    return { mode: 'ui', ui };
  },
  nextSteps: {
    open: 'Run `ecc-ui-canvas await <file>` in the background and leave it running; it returns when the human chats, applies edits, or clicks Save and Finish.',
    feedback(result) {
      const items = Array.isArray(result.items) ? result.items : [];
      const finish = items.find(item => item.kind === 'finish');
      const appliedItems = items.filter(item => item.kind === 'edits');
      const applied = appliedItems[appliedItems.length - 1];
      if (finish) {
        return `The human clicked Save and Finish. Read the final markup at ${finish.exportPath} (edit log: ${finish.editsPath}), reproduce that exact look in the real component with full functionality, and report in chat. Do not reopen the canvas.`;
      }
      if (applied) {
        const ackIds = [...new Set([applied.id, ...(applied.includedBatches || [])])]
          .filter(id => typeof id === 'string' && /^fb-[1-9][0-9]{0,15}$/.test(id));
        const ack = ackIds.length ? ` --ack ${ackIds.join(',')}` : '';
        const remaining = appliedItems.some(item => !ackIds.includes(item.id))
          ? ' Resolve any other Apply batches separately; draining them does not acknowledge them.' : '';
        if (ackIds.length > 50) return `Incorporate the latest snapshot at ${applied.exportPath}, then acknowledge its represented IDs in groups of at most 50: ${ackIds.join(',')}. Handle each await result before acknowledging the next group.${remaining}`;
        return `The human applied ${applied.editCount} edit(s) to the preview. Rewrite the mockup file from ${applied.exportPath} (keep it self-contained), then run \`ecc-ui-canvas await <file>${ack} --reply "<what you changed>"\` only after those batches are incorporated, to keep listening.${remaining}`;
      }
      if (result.sessionEnded) {
        return 'The human sent this and ended the preview. Address it and report in chat; do not reopen the canvas uninvited.';
      }
      return 'Make the requested change in the mockup file; the preview live-reloads within a second and re-applies the human\'s pending edits. Then run `ecc-ui-canvas await <file> --reply "<what you changed>"` to answer and keep listening.';
    },
    ended(result) {
      return result.endedBy === 'user'
        ? 'The human ended the preview without saving. Stop polling and report in chat; do not reopen uninvited.'
        : 'Session ended. Stop polling.';
    }
  }
};

if (require.main === module) {
  main(process.argv.slice(2), UI_PROFILE).then(code => {
    process.exitCode = code;
  });
}

module.exports = { UI_PROFILE, main: argv => main(argv, UI_PROFILE), usage };
