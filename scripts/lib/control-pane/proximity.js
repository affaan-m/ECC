'use strict';

/**
 * Control-pane integration for the agent-space proximity metric.
 *
 * Turns live sessions into agent working sets (the files each session's worktree
 * has changed), builds the dependency graph over those files, and runs the
 * TCAS-style airspace scan — so the board can surface "two agents are converging"
 * advisories and a 3D position per agent. See docs/design/agent-proximity.md.
 */

const path = require('path');
const { execFileSync } = require('child_process');

const { scanAirspace, buildProximityTriggers } = require('../agent-proximity');
const { buildDependencyGraph } = require('../agent-proximity/graph');

/** Decode Git C-style path escapes as bytes before UTF-8 decoding. */
function decodeGitPath(header) {
  const value = header.replace(/\t$/, '');
  if (!value.startsWith('"')) return value;
  if (!value.endsWith('"')) return null;
  const parts = [];
  let literal = '';
  const escaped = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 1; i < value.length - 1; i += 1) {
    const character = value[i];
    if (character !== '\\') { literal += character; continue; }
    if (literal) { parts.push(Buffer.from(literal, 'utf8')); literal = ''; }
    const next = value[++i];
    if (/[0-7]/.test(next || '')) {
      let octal = next;
      while (octal.length < 3 && /[0-7]/.test(value[i + 1] || '')) octal += value[++i];
      const byte = parseInt(octal, 8);
      if (byte > 255) return null;
      parts.push(Buffer.from([byte]));
    } else {
      if (!Object.prototype.hasOwnProperty.call(escaped, next)) return null;
      parts.push(Buffer.from([escaped[next]]));
    }
  }
  if (literal) parts.push(Buffer.from(literal, 'utf8'));
  return Buffer.concat(parts).toString('utf8');
}

function diffHeaderPath(header, prefix) {
  const gitPath = decodeGitPath(header);
  return gitPath && gitPath.startsWith(prefix) ? gitPath.slice(prefix.length) : null;
}

/**
 * Parse `git diff --unified=0` output into per-file line ranges. The default
 * keeps the new side for existing callers. Production comparisons request
 * base-side ranges so insertions/deletions in one worktree cannot move its
 * coordinates relative to another. Insertions occupy their base position;
 * new files, deleted files and renamed paths retain whole-file treatment.
 *
 * @param {string} diff
 * @returns {Map<string, Array<[number,number]>>}
 */
function parseDiffRanges(diff, { side = 'new' } = {}) {
  const byFile = new Map();
  let current = null;
  let source = null;
  let inHunk = false;
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = null;
      source = null;
      inHunk = false;
      continue;
    }
    // Deleted "-- ..." or added "++ ..." source lines look like file headers.
    // Only consume headers before the first hunk of each diff --git section.
    if (!inHunk) {
      if (line.startsWith('--- ')) {
        source = diffHeaderPath(line.slice(4), 'a/');
        continue;
      }
      if (line.startsWith('+++ ')) {
        current = diffHeaderPath(line.slice(4), 'b/');
        if (current && !byFile.has(current)) byFile.set(current, []);
        continue;
      }
    }
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      inHunk = true;
      if (!current) continue;
      if (side === 'base' && (!source || source !== current)) continue;
      const offset = side === 'base' ? 1 : 3;
      const start = parseInt(hunk[offset], 10);
      const count = hunk[offset + 1] === undefined ? 1 : parseInt(hunk[offset + 1], 10);
      if (count > 0) byFile.get(current).push([start, start + count - 1]);
      else if (side === 'base') byFile.get(current).push([start, start]);
    }
  }
  return byFile;
}

function runGit(worktreePath, args) {
  // GIT_DIFF_OPTS overrides --unified=0. Remove it only from child probes so
  // surrounding context cannot become edited ranges or alter the caller's env.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.toUpperCase() !== 'GIT_DIFF_OPTS'));
  return execFileSync('git', ['-C', worktreePath, ...args], {
    env,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore']
  });
}

function runGitDiff(worktreePath, base, extraArgs, knownMergeBase) {
  const mergeBase = knownMergeBase || runGit(worktreePath, ['merge-base', '--', base, 'HEAD']).trim();
  // The range parser needs source hunks with stable headers, not a user's
  // colored, prefix-free, merged-context or externally transformed display.
  return runGit(worktreePath, ['-c', 'core.quotePath=false', 'diff',
    '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/',
    '--inter-hunk-context=0', ...extraArgs, mergeBase, '--']);
}

function trackedFiles(worktreePath, base, knownMergeBase) {
  // A detected rename lists only its destination in --name-only. Keep both
  // paths for overlap checks without expanding moves into full patches.
  return runGitDiff(worktreePath, base, ['--no-renames', '--name-only', '-z'], knownMergeBase)
    .split('\0').filter(Boolean);
}

function untrackedFiles(worktreePath) {
  try {
    return runGit(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  } catch {
    // Keep successful tracked-file diffs when this optional probe is unavailable.
    return [];
  }
}

/**
 * Default working-set source: a session's worktree diff against its base, with
 * per-file base-side line ranges. Keep the revision alongside the files so
 * two different merge bases are not mistaken for one coordinate system.
 */
function defaultWorkingSetSnapshotFor(session) {
  const wt = session && session.worktree;
  if (!wt || !wt.path) return { files: [], baseRevision: null };
  const base = wt.base || 'HEAD';
  try {
    const baseRevision = runGit(wt.path, ['merge-base', '--', base, 'HEAD']).trim();
    const ranges = parseDiffRanges(runGitDiff(wt.path, base, ['--unified=0'], baseRevision), { side: 'base' });
    // Binary changes and other paths without usable hunks remain whole-file.
    try {
      for (const file of trackedFiles(wt.path, base, baseRevision)) {
        if (!ranges.has(file)) ranges.set(file, []);
      }
    } catch {
      // Preserve ranges already read if the supplementary filename probe fails.
    }
    for (const file of untrackedFiles(wt.path)) ranges.set(file, []);
    return {
      files: [...ranges.entries()].map(([path, lines]) => (lines.length > 0 ? { path, lines } : { path })),
      baseRevision
    };
  } catch {
    return { files: [], baseRevision: null };
  }
}

/** Base-side working-set files, or [] when the probe is unavailable. */
function defaultWorkingSetFor(session) {
  return defaultWorkingSetSnapshotFor(session).files;
}

/**
 * Back-compat file-name-only source (no line ranges).
 */
function defaultChangedFilesFor(session) {
  const wt = session && session.worktree;
  if (!wt || !wt.path) return [];
  const base = wt.base || 'HEAD';
  try {
    return [...new Set([...trackedFiles(wt.path, base), ...untrackedFiles(wt.path)])];
  } catch {
    return [];
  }
}

/**
 * Map sessions to agent working sets. Only sessions with a worktree and at least
 * one changed file participate (an agent with no edits cannot collide).
 * Inject `workingSetFor` (returns [{path,lines?}]) or `changedFilesFor`
 * (returns file-name strings) for tests.
 */
function sessionsToAgents(sessions, deps = {}) {
  const workingSetFor = deps.workingSetFor || (deps.changedFilesFor ? session => deps.changedFilesFor(session).map(p => ({ path: p })) : null);
  const agents = [];
  for (const session of sessions || []) {
    const workingSet = workingSetFor ? { files: workingSetFor(session) } : defaultWorkingSetSnapshotFor(session);
    const files = workingSet.files.map(f => ({ weight: 1, ...f }));
    if (files.length === 0) continue;
    agents.push({
      agentId: session.id,
      label: session.task || session.id,
      startedAt: session.createdAt || null,
      ...(workingSet.baseRevision ? { baseRevision: workingSet.baseRevision } : {}),
      files
    });
  }
  return agents;
}

/**
 * Compute the proximity snapshot from the control-pane sessions.
 *
 * @param {Array} sessions normalized control-pane sessions
 * @param {object} [options] { repoRoot, changedFilesFor, ...scanOptions }
 * @returns {{ enabled, advisories, positions, links, counts }}
 */
function buildProximitySnapshot(sessions, options = {}) {
  const repoRoot = path.resolve(options.repoRoot || path.join(__dirname, '..', '..', '..'));
  const agents = sessionsToAgents(sessions, options);

  // Need at least two participating agents for a collision to be possible.
  const agentSummaries = agents.map(a => ({
    agentId: a.agentId,
    label: a.label,
    startedAt: a.startedAt,
    fileCount: a.files.length,
    progress: a.files.reduce((s, f) => s + (f.weight ?? 1), 0),
    files: a.files.map(f => f.path)
  }));

  if (agents.length < 2) {
    return {
      enabled: true,
      advisories: [],
      triggers: [],
      agents: agentSummaries,
      positions: agents.map(a => ({ agentId: a.agentId, position: [0, 0, 0], fileCount: a.files.length })),
      links: [],
      counts: { agents: agents.length, advisories: 0, resolutions: 0 }
    };
  }

  const touched = [...new Set(agents.flatMap(a => a.files.map(f => f.path)))];
  let graph = { adjacency: {}, files: [] };
  try {
    graph = options.graph || buildDependencyGraph(repoRoot, touched, options.graphDeps || {});
  } catch {
    graph = { adjacency: {}, files: [] };
  }

  const scan = scanAirspace(agents, graph, options);
  const labels = new Map(agents.map(a => [a.agentId, a.label]));
  const advisories = scan.advisories.map(adv => ({
    ...adv,
    aLabel: labels.get(adv.a) || adv.a,
    bLabel: labels.get(adv.b) || adv.b
  }));
  return {
    enabled: true,
    advisories,
    triggers: buildProximityTriggers(scan.advisories),
    agents: agentSummaries,
    positions: scan.positions,
    links: scan.links,
    counts: scan.counts
  };
}

/**
 * Deliver proximity triggers via an injected message sink. The sink is
 * `sendMessage({ fromSession, toSession, content, msgType })` — e.g. a writer
 * for the ECC `messages` table the control pane already reads. Best-effort:
 * a failing send is skipped, never thrown. Returns the dispatched count.
 */
function dispatchProximityTriggers(triggers, deps = {}) {
  const send = deps.sendMessage;
  if (typeof send !== 'function') return { dispatched: 0, skipped: (triggers || []).length };
  let dispatched = 0;
  let skipped = 0;
  for (const t of triggers || []) {
    try {
      send({ fromSession: t.from, toSession: t.to, content: t.content, msgType: t.type });
      dispatched += 1;
    } catch {
      skipped += 1;
    }
  }
  return { dispatched, skipped };
}

/**
 * Stateful dispatcher with per-trigger cooldown, so a collision that persists
 * across many ticks fires once and then stays quiet until it clears or the
 * cooldown lapses — agents get steered, not spammed. Inject `sendMessage`
 * (e.g. createEccMessageSink) and optionally `now`/`cooldownMs` for tests.
 */
function createProximityDispatcher(deps = {}) {
  const send = deps.sendMessage;
  const cooldownMs = Number.isFinite(deps.cooldownMs) ? deps.cooldownMs : 5 * 60 * 1000;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const lastFired = new Map();
  const keyOf = t => `${t.to}<-${t.from}:${t.type}`;

  return {
    dispatch(triggers) {
      let dispatched = 0;
      let suppressed = 0;
      let skipped = 0;
      for (const t of triggers || []) {
        const key = keyOf(t);
        const last = lastFired.get(key);
        const ts = now();
        if (last !== undefined && ts - last < cooldownMs) {
          suppressed += 1;
          continue;
        }
        if (typeof send !== 'function') {
          skipped += 1;
          continue;
        }
        try {
          send({ fromSession: t.from, toSession: t.to, content: t.content, msgType: t.type });
          lastFired.set(key, ts);
          dispatched += 1;
        } catch {
          skipped += 1;
        }
      }
      return { dispatched, suppressed, skipped };
    },
    reset() {
      lastFired.clear();
    }
  };
}

/**
 * One proximity tick: build the snapshot, then dispatch its triggers (steer the
 * agents). `buildSnapshot()` returns a control-pane snapshot with a `proximity`
 * field; `dispatcher` is a createProximityDispatcher. `dryRun` reports what
 * would fire without sending. Both are injected so the CLI stays a thin wrapper
 * and the logic is unit-testable.
 */
async function runProximityTick(deps = {}) {
  const snapshot = await deps.buildSnapshot();
  const prox = (snapshot && snapshot.proximity) || { advisories: [], triggers: [], counts: {} };
  const triggers = prox.triggers || [];
  let result;
  if (deps.dryRun || !deps.dispatcher) {
    result = { dispatched: 0, suppressed: 0, skipped: triggers.length, dryRun: Boolean(deps.dryRun) };
  } else {
    result = deps.dispatcher.dispatch(triggers);
  }
  return {
    counts: prox.counts || {},
    advisories: prox.advisories || [],
    triggers,
    result
  };
}

module.exports = {
  buildProximitySnapshot,
  sessionsToAgents,
  defaultWorkingSetFor,
  defaultChangedFilesFor,
  parseDiffRanges,
  dispatchProximityTriggers,
  createProximityDispatcher,
  runProximityTick
};
