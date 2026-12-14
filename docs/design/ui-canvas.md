# UI Canvas: hand-editable component preview in the browser

Status: implemented (`feat/ui-canvas`), local testing before PR
Lineage: shares its server and protocol with [Plan Canvas](plan-canvas.md), itself inspired by
[lavish-axi](https://github.com/kunchenguid/lavish-axi) by @kunchenguid. Editing conventions
borrow from [VisBug](https://github.com/GoogleChromeLabs/ProjectVisBug) (Adam Argyle,
Apache-2.0: Enter/Shift+Enter tree walking, Delete removes, Alt+Delete-style property stripping)
and [Onlook](https://github.com/onlook-dev/onlook) (Apache-2.0: the design/preview mode split).
No third-party code is vendored; the editor is an original, dependency-free implementation.

## Problem

Checking a visual change today means asking the agent to edit the real component, rebuild,
rerun, and look. A padding tweak costs a full feature cycle, and the feedback is typed
("move the button up a bit") when it would be faster shown. Lovable-style products solve this
with a hosted editor coupled to one framework. ECC needs the same loop for any component, any
harness, and nothing heavier than a loopback server.

## What it is

The agent writes one self-contained `.html` mockup. `ecc-ui-canvas open <file>` shows it in a
browser shell where the human:

- clicks to select (hover and selection outlines, size badge), Shift-clicks to add or remove,
  or drags across empty space to select every fully enclosed component; double-clicks to edit
  text; drags a selection to move it in place; drags the eight handles to scale it; Alt-drags
  to reorder among siblings or into another container; Alt-drags a handle to resize one
  element's CSS box (images keep ratio unless Shift); presses the arrows to nudge,
  Cmd/Ctrl+G to group, Cmd/Ctrl+Shift+G to ungroup, Delete to remove;
- edits style properties from a grouped inspector (size, arrangement, layout, fill, text,
  spacing, border, effects)
  with sliders, double-click-to-type values that are sanitized and clamped before they reach
  the mockup, HSL plus alpha color sliders, and a clear button per property;
- switches between desktop (fills the stage), mobile (393×852 with a device frame), and exact
  width × height, rotates, and scales the stage down only when it is too small, so media queries
  behave as in production;
- on a touch screen, pinches to zoom the view, pans with two fingers, and swipes to scroll
  (see Touch navigation);
- toggles an interact mode where clicks reach the component, and pauses animations;
- chats with the agent about the selected element while the agent is parked in
  `ecc-ui-canvas await`; the presence pill names the harness that is listening;
- clicks **Apply to file** to have the agent bake the hand edits into the mockup, or
  **Save and Finish** to hand over the final design.

Every change is recorded as a structured edit (`text`, `resize`, `move`, `nudge`, `remove`,
`style`, `transform`, `group`) against a CSS selector. The log is re-applied when the agent's file edit live-reloads
the frame, undone with Cmd/Ctrl+Z, and exported with a clean DOM snapshot to
`<name>.edited.html` and `<name>.edits.json` next to the artifact. The agent reads those and
reproduces the look in the real component.

`pending` returns a resumable command using `await --session-key <key>`. The key is exactly
twelve lowercase hexadecimal characters, so artifact filenames never enter generated shell
commands. File-based `await <file>` remains available. A saved, ended UI session remains
pending until its final handoff is consumed; resuming that key delivers the handoff without
reopening the review.

### Drafts: surviving a closed tab or a restart

Work the human has not sent yet lives in a server draft per UI session: the unsent edits, the
viewport, the message being typed, the source revision the edits were made against, and the
`surface` that wrote it (`browser` today). The shell autosaves it about 400 ms after every editor
edit, viewport change, and message change, and flushes a pending save when the page is hidden or
unloaded. It saves nothing before it has read the draft, and a failed read turns autosave off for
that page, so an unread draft is never overwritten. On load it restores the viewport and message
and replays the draft's edits through `uc:restore`; edits that no longer apply come back stale
through the same replay rules as any reload. When another tab saves a newer draft, this tab adopts
it unless it has unsaved changes of its own, in which case its next save wins.

The tab's sessionStorage copy stays the fast path for a same-tab reload and still holds the
pending Apply/Finish delivery. A tab adopts a draft only when no delivery is pending, and it drops
draft edits that the server already holds in a submitted or acknowledged batch. An Apply or Save
and Finish clears the draft on the server and tells every open tab which edits and batches left
with it, so a second tab never delivers them again. A chat message keeps the draft.

`revision` is `max(previous + 1, wall-clock ms)` and never decreases, even across a clear: a
clear leaves a tombstone with the last revision. Summaries report `draftRevision` 0 for no draft.
Drafts are stored as `<state dir>/drafts/<key>.json`, owner-only (`0600` in a `0700` directory),
written by temp file plus rename, and capped at 500 edits, 4,000 message characters, and 2 MiB.

### Prototype queue

A collapsible left rail in the shell lists every open UI canvas the server knows: title, file name,
and a presence dot (listening, thinking, typing, queued, waiting). Clicking a row navigates to that
canvas. A badge counts the canvases whose agent is parked in `await` waiting for the human
(presence `listening`); the same count prefixes the document title, for example
`(2) Card · UI Canvas`. Ended sessions leave the rail. `GET /canvas` serves the same queue as an
index page when no session key is given. The rail polls `/api/queue` every 3 s and remembers its
collapsed state in localStorage.

### CLI

- `ecc-ui-canvas list [--pending]` prints the open UI canvases as JSON: `key`, `file`, `title`,
  `presence`, `pendingCount`, `draftRevision`, and `url` when the server runs. `--pending` keeps
  only canvases with feedback queued for the agent. With no server running it reads the state dir,
  where nobody can be listening.
- `ecc-ui-canvas browser <file> [--no-open]` reuses the running server or starts it, prints the
  canvas URL, and opens it. The session must exist (`open` creates it). With no file it opens the
  queue page.
- Every other subcommand, flag, and `next_step` is unchanged; `open` still opens the browser.
  `list` and `browser` are UI Canvas commands; `ecc-plan-canvas` does not gain them.

## How it fits ECC

| Piece | Location | Notes |
|---|---|---|
| CLI entry | `scripts/ui-canvas.js` (npm bin `ecc-ui-canvas`) | A profile over `scripts/plan-canvas.js`: same transport, `mode: ui`, its own usage and next-step guidance |
| Server | `scripts/lib/plan-canvas/server.js` | Mode-aware routes: `/canvas/:key` renders the UI shell, `/artifact/:key/` injects the editor, `/ui-editor.js`, `/ui-client.js`, `/ui-canvas.css`; `edits`/`finish` batches are written to disk before queueing |
| Sessions | `scripts/lib/plan-canvas/sessions.js` | `mode`, `ui` options (viewport, title), `agent` descriptor; UI feedback normalized by `ui-canvas/feedback.js` |
| Feedback schema | `scripts/lib/ui-canvas/feedback.js` | Edit kinds, clamps, summaries, viewport presets, export writer |
| Shell | `scripts/lib/ui-canvas/ui.js` | Top bar, stage with device frame and scaling, inspector, edit log, conversation; ECC design tokens |
| Editor | `scripts/lib/ui-canvas/editor.js` | Script injected into the sandboxed frame; shadow-root overlay, edit log, restore, export. Inlines `editor-inspect.js` (style report), `editor-gestures.js` (layout resize, reorder, nudge, single-element setters), `editor-select.js` (selection, groups, transforms), `editor-touch.js` (touch navigation), `editor-events.js` (pointer and keyboard wiring) |
| Shell navigation | `scripts/lib/ui-canvas/navigation.js` | Zoom controls and pinch/pan handling inlined into the shell client |
| Drafts | `scripts/lib/ui-canvas/drafts.js` | Draft store under the state dir and the shell's autosave/restore client code |
| Queue | `scripts/lib/ui-canvas/queue.js` | Queue entries, the rail and `/canvas` index page, `/ui-queue.js`, `/ui-queue.css` |
| Agent identity | `scripts/lib/plan-canvas/agent-identity.js` | Harness detection from environment markers; `ECC_CANVAS_AGENT` override |
| Hooks | `scripts/hooks/plan-canvas-pending.js`, `plan-canvas-sessions.js` | Understand `edits`/`finish`, name the right bin per session mode |
| Skill | `skills/ui-canvas/SKILL.md` (+ `.agents/skills/ui-canvas/` for Codex) | Mockup rules, feedback shapes, finish handling |
| Command | `commands/ui-canvas.md` | Thin entrypoint |
| Tests | `tests/lib/ui-canvas-*.test.js`, `tests/lib/plan-canvas-agent-identity.test.js`, `tests/scripts/ui-canvas*.test.js`, `tests/integration/ui-canvas-e2e.test.js`, `tests/integration/ui-canvas-browser.test.js` | Schema, shell/editor contract, drafts, queue, server mode, CLI flow, real-browser gestures |

Registration mirrors plan-canvas: `package.json` (`bin`, `files`), `manifests/install-components.json`
and `install-modules.json` (workflow-quality), `manifests/pi-core.json` exclusions, `agent.yaml`,
`docs/COMMAND-REGISTRY.json`, `COMMANDS-QUICK-REF.md`, `docs/COMMAND-AGENT-MAP.md`.

## Protocol

Shell and editor talk only over `postMessage`. The frame is sandboxed without
`allow-same-origin`, exactly like Plan Canvas, so the mockup runs with an opaque origin. That alone
does not stop its scripts from making requests; the server does: every request must carry an
allowed loopback `Host`, and any `Origin` header must name an allowed loopback host, so requests
from the frame (which send `Origin: null`) get `403`, including the preflight a JSON POST needs. The
shell accepts only messages whose source is the frame window and only the `uc:*` types listed
below; a mockup script can post those too, so it can describe or alter its own edits (the agent
wrote that mockup) but cannot read or post anything else in the shell.
The editor accepts shell commands only from its immediate parent window, rejecting messages
from nested mockup frames. Export staging uses exclusive, randomly named, owner-only files
beside the selected artifact. This trusts the selected parent directory; it does not claim
protection against hostile concurrent replacement of an ancestor directory.

Editor → shell: `uc:ready`, `uc:selection` (descriptor, style report, breadcrumb; `size` is the
visual selection bounds, `layout` the primary element's box, plus `count`, `members` and
`grouped`), `uc:edits` (log plus undo/redo availability), `uc:status`, `uc:toggle-mode`,
`uc:scroll`, `uc:export`, `uc:view-gesture` and `uc:view-pan` (touch navigation only).
Shell → editor: `uc:set-mode`, `uc:restore` (edits, scroll, selection after a reload),
`uc:select`, `uc:deselect`, `uc:style`, `uc:size` (CSS layout resize of one element),
`uc:transform` (`scale`, `rotate` in degrees, or a target `width`/`height` for the visual
bounds), `uc:group`, `uc:ungroup`, `uc:remove`, `uc:edit-text`, `uc:undo`, `uc:redo`,
`uc:reset`, `uc:forget`, `uc:pause-animations`, `uc:export`, `uc:set-view-navigation`.
Every command stays on the editor's fixed `switch`; anything else is ignored. During Save and
Finish the shell refuses to forward the editing commands, the new ones included.

Browser → server feedback items (`POST /api/session/:key/feedback`):

- `chat` with optional `anchor` (selected element) and `pendingEdits` (one-line summaries of
  hand edits not yet in the file; context only, never to be applied by the agent);
- `edits` (Apply to file) and `finish` (Save and Finish) with `edits`, `viewport`, and `html`.
  The server writes `html` to `<name>.edited.html`, the log to `<name>.edits.json`, and queues
  the item with `exportPath`/`editsPath` instead of markup. `finish` ends the session.

Agent `await` adds `agent=<descriptor>` so the presence pill reads "Claude Code · listening".

Drafts and queue routes use the same Host/Origin checks: `GET` and `PUT /api/session/:key/draft`
(PUT requires `application/json`; `409` once the session ended; `400` for Plan Canvas sessions),
`GET /api/queue` (`{ sessions, awaiting }`), and `GET /canvas`. `GET /api/sessions` adds
`draftRevision` to UI summaries only. The shell's event stream sends `draft`
(`{ draftRevision }`, plus `delivered`, `deliveryId`, `acceptedEditIds`, `batches` when a delivery
cleared it) on connect and on every change.

## Selection, transforms and groups

| Gesture | Result | Edit |
|---|---|---|
| Click | Selects the element; a grouped element selects its whole group first, and a second click inside the selection drills into the exact element | none |
| Shift-click | Adds or removes the element (or its group) | none |
| Drag from unselected space | Draws a region in either direction; selects only fully enclosed components, outermost roots only, whole groups only; Shift adds | none |
| Drag the selection | Moves the actual components live through a CSS `transform`, so flex and grid siblings keep their layout | `transform` (`move`) |
| Drag a handle | Scales the selection bounds; the opposite edge stays put; Shift on a corner keeps the ratio | `transform` (`scale`) |
| Alt-drag the selection | Reorders one element among siblings or into a container | `move` |
| Alt-drag a handle | Resizes one element's CSS layout box | `resize` |
| Arrows (Shift for 10 px) | One element: offsets it from where it sits; several: moves them together | `nudge` / `transform` |
| Cmd/Ctrl+G, Cmd/Ctrl+Shift+G | Groups or ungroups the selection | `group` |
| Escape, pointer cancel, blur | Cancels an unfinished gesture and restores its starting styles | none |

Live moves won the default drag because they work for every layout and match what a designer
expects; the structural reorder keeps the Alt modifier, which also selects the CSS layout
resize on a handle, so Alt always means "change layout" and a plain drag never does. Pointer
capture carries each gesture through release. Clicking the frame focuses it so the keyboard
shortcuts work without another click.

Transforms compose through scaled or rotated ancestors (the screen delta is mapped through the
parents' linear transforms), move the transform origin to the center without changing the
render, and switch inline boxes to `inline-block` so the transform applies. A group is a shared
`data-ecc-canvas-group` attribute, never a wrapper, so flex and grid items are not reparented and
selectors stay valid; it is exported with the markup.

`transform` and `group` edits name every target with its selector and `before`/`after` values
(`transform`, `transform-origin`, `display` for transforms; the group id or `null` for groups),
plus an `action` (`move`, `scale`, `rotate`; `group`, `ungroup`). Replay resolves every target
or none: one missing target leaves the whole edit stale and its batch unapplied. The server
accepts only the matrix form the editor writes for `after` and refuses a record it could not
replay exactly (422) before writing any export. One action over a multi-selection (style or
remove) records one edit per element under a shared `transaction` and undoes as one; repeated
moves, scales, rotations, arrow nudges and colour drags coalesce within 1.5 to 2.5 s until a
delivery snapshot captures them. Older `resize`, `move` and `nudge` records replay as before.
The inspector's Size rows scale the visual bounds (`uc:transform`), its Layout rows resize the
CSS box (`uc:size`), and Arrange offers Group/Ungroup plus relative Scale and Rotate.

## Touch navigation

On coarse pointers the shell sends `uc:set-view-navigation` and shows zoom out, the shown scale,
zoom in and Fit in the status bar. Then, for touch input only:

- two fingers pinch-zoom the view, anchored at their midpoint, and pan it (`uc:view-gesture`
  start, move with ratio and screen deltas, end; the shell owns the zoom and stage scroll);
- one finger on unselected space scrolls nested scroll containers, then the document; leftover
  distance pans the stage (`uc:view-pan`);
- a tap still selects and a drag on the selection still moves it; a second finger cancels an
  unfinished move before navigation starts, and lifting one finger never resumes it;
- in interact mode a swipe scrolls and a tap reaches the page's controls.

Zoom and scroll are view state: they never enter the edit log, the export, or a draft, and
zooming never reloads the frame. Mouse and pen editing are unchanged.

## Responsiveness

The slow path in earlier Plan Canvas sessions was delivery: feedback only reached an agent
parked in `await`, and presence lied while nothing listened. UI Canvas inherits the fixes
(honest presence with expiry, Stop-hook drain, `pending`) and adds: the shell keeps the human's
edits client-side and replays them after every reload, so the agent's file write is the only
work between a chat request and the repaint (file watcher debounce 150 ms, reload, restore).
The skill tells the agent to signal `typing --state thinking` immediately and reply with
`await --reply`.

## Out of scope

- Framework-aware code generation. The export is DOM plus an edit log; translating it into
  React/Vue/Swift is the agent's job, guided by the skill.
- Multi-file apps or remote URLs. One local file per session.
- Pixel-exact device emulation (user agent, DPR). The viewport is exact in CSS pixels; hover
  and pointer media features follow the real browser. Touch navigation is a view feature of
  the real device, not an emulation.
- Collaborative sessions. One agent, one file; several tabs share one draft, last writer wins.

## Verification

`node tests/lib/ui-canvas-feedback.test.js`, `node tests/lib/ui-canvas-ui.test.js`,
`node tests/lib/plan-canvas-agent-identity.test.js`, `node tests/scripts/ui-canvas.test.js`,
`node tests/integration/ui-canvas-e2e.test.js`, `node tests/lib/ui-canvas-transform-edits.test.js`,
`node tests/scripts/ui-canvas-transform-replay.test.js`, `node tests/lib/ui-canvas-drafts.test.js`,
`node tests/scripts/ui-canvas-drafts-queue.test.js`, plus the existing Plan Canvas suites, run
under `node tests/run-all.js`. `node tests/integration/ui-canvas-browser.test.js` drives the real
shell and sandboxed editor in an installed headless Chrome over the DevTools protocol (mouse,
keyboard and touch input; selection, moves, groups, transforms, undo/redo, cancellation, Apply
export, replay and stale replay, pinch and swipe). It skips when no Chrome is found
(`CHROME_PATH` picks one) and on CI unless `ECC_BROWSER_QA=1`. Manual browser QA uses a mockup opened with
`ECC_PLAN_CANVAS_STATE_DIR=/tmp/uc ECC_PLAN_CANVAS_PORT=4599 node scripts/ui-canvas.js open <file> --no-open`.

Replay identifies a target only when its selector has exactly one match. Unique
`#id` targets (and `body`/`html`) may survive an unrelated save; positional paths
and positional move parents replay only against their captured source revision.
Changed positional targets and duplicate IDs stay stale rather than editing a
different element. Submitted batches replay atomically: if any target cannot be
resolved safely, the whole batch stays visibly unresolved and Apply/Finish wait
for agent resolution. Reset reverts unsent edits and retains unresolved submitted
changes. The agent may acknowledge specific incorporated batches using UI Canvas
`await --ack fb-123`; merely draining feedback or saving another change is not
acknowledgment. An exact exported snapshot can acknowledge only the batch and
older batches proven completely represented in that snapshot.

Apply and Finish preserve an immutable pending delivery in browser session storage
before posting it. Session-scoped delivery tokens bind the exact payload: a lost
response may be retried without duplicating a batch or overwriting its export,
and a changed payload cannot reuse the token. Only authoritative accepted edit
IDs are retired, so later edits and draft text remain pending. Unknown outcomes
retain the captured undo/coalescing barrier until confirmed; an uncertain Finish
stays read-only. Chat remains outside this delivery-deduplication contract.
