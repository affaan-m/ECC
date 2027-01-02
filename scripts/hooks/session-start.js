#!/usr/bin/env node
/**
 * SessionStart Hook - Load previous context on new session
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Runs when a new Claude session starts. Loads the most recent session
 * summary into Claude's context via stdout, and reports available
 * sessions and learned skills.
 */

const {
  getSessionsDir,
  getSessionSearchDirs,
  getLearnedSkillsDir,
  getProjectName,
  getRepoIdentity,
  sameRepoIdentity,
  findFiles,
  ensureDir,
  readFile,
  stripAnsi,
  log
} = require('../lib/utils');
const { resolveProjectContext, writeSessionLease, resolveSessionId, getHomunculusDir } = require('../lib/observer-sessions');
const { resolveHookSessionId, isEmptySessionTemplate } = require('../lib/hook-session');
const { getPackageManager, getSelectionPrompt } = require('../lib/package-manager');
const { listAliases } = require('../lib/session-aliases');
const { detectProjectType } = require('../lib/project-detect');
const {
  isRelevanceRankingEnabled,
  detectStackKeywords,
  computeRelevanceBoost,
} = require('../lib/instinct-relevance');
const path = require('path');
const fs = require('fs');

const DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD = 0.7;
const FALLBACK_INSTINCT_CONFIDENCE = 0.5;
const DEFAULT_MAX_INJECTED_INSTINCTS = 6;
const MAX_INJECTED_LEARNED_SKILLS = 6;
const MAX_LEARNED_SKILL_SUMMARY_CHARS = 220;
const DEFAULT_SESSION_START_CONTEXT_MAX_CHARS = 8000;
const DEFAULT_SESSION_RETENTION_DAYS = 30;
const SESSION_START_MODE_INVALID = 'invalid';
const SESSION_START_MODE_SKIP = 'skip';

/**
 * Resolve a filesystem path to its canonical (real) form.
 *
 * Handles symlinks and, on case-insensitive filesystems (macOS, Windows),
 * normalizes casing so that path comparisons are reliable.
 * Falls back to the original path if resolution fails (e.g. path no longer exists).
 *
 * @param {string} p - The path to normalize.
 * @returns {string} The canonical path, or the original if resolution fails.
 */
function normalizePath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function dedupeRecentSessions(searchDirs) {
  const recentSessionsByName = new Map();

  for (const [dirIndex, dir] of searchDirs.entries()) {
    const matches = findFiles(dir, '*-session.tmp', { maxAge: 7 });

    for (const match of matches) {
      const basename = path.basename(match.path);
      const current = {
        ...match,
        basename,
        dirIndex,
      };
      const existing = recentSessionsByName.get(basename);

      if (
        !existing
        || current.mtime > existing.mtime
        || (current.mtime === existing.mtime && current.dirIndex < existing.dirIndex)
      ) {
        recentSessionsByName.set(basename, current);
      }
    }
  }

  return Array.from(recentSessionsByName.values())
    .sort((left, right) => right.mtime - left.mtime || left.dirIndex - right.dirIndex);
}

/**
 * Resolve session retention days from the ECC_SESSION_RETENTION_DAYS env var.
 *
 * @returns {number|null} The retention window in days, or `null` when the
 *   user has explicitly opted out of pruning. Falsy/garbage values fall back
 *   to {@link DEFAULT_SESSION_RETENTION_DAYS}.
 */
function getSessionRetentionDays() {
  const raw = process.env.ECC_SESSION_RETENTION_DAYS;
  if (!raw) return DEFAULT_SESSION_RETENTION_DAYS;

  const normalized = String(raw).trim().toLowerCase();
  if (['0', 'off', 'false', 'disabled', 'never', 'none'].includes(normalized)) {
    return null;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_RETENTION_DAYS;
}

function isSessionStartContextDisabled() {
  const raw = String(process.env.ECC_SESSION_START_CONTEXT || '').trim().toLowerCase();
  return ['0', 'false', 'off', 'none', 'disabled'].includes(raw);
}

function getSessionStartMaxContextChars() {
  const raw = process.env.ECC_SESSION_START_MAX_CHARS;
  if (!raw) return DEFAULT_SESSION_START_CONTEXT_MAX_CHARS;

  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_SESSION_START_CONTEXT_MAX_CHARS;
}

/**
 * Resolve the minimum confidence an instinct needs to be injected at
 * SessionStart. Overridable via `ECC_INSTINCT_CONFIDENCE_THRESHOLD`
 * (a number in [0, 1]); falsy or out-of-range values fall back to
 * {@link DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD}.
 *
 * @returns {number} The confidence floor for injected instincts.
 */
function getInstinctConfidenceThreshold() {
  const raw = process.env.ECC_INSTINCT_CONFIDENCE_THRESHOLD;
  if (!raw) return DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD;

  // Require a plain decimal (e.g. "0.7", "1", "0.95") so trailing junk
  // ("0.7x") and non-decimal numeric syntax like "0x1" (hex) or "1e2"
  // (exponent) are rejected whole rather than silently accepted by Number().
  const normalized = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(normalized)) return DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD;

  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? parsed
    : DEFAULT_INSTINCT_CONFIDENCE_THRESHOLD;
}

/**
 * Resolve the maximum number of instincts injected at SessionStart.
 * Overridable via `ECC_MAX_INJECTED_INSTINCTS` (a positive integer);
 * falsy or invalid values fall back to
 * {@link DEFAULT_MAX_INJECTED_INSTINCTS}.
 *
 * @returns {number} The cap on injected instincts.
 */
function getMaxInjectedInstincts() {
  const raw = process.env.ECC_MAX_INJECTED_INSTINCTS;
  if (!raw) return DEFAULT_MAX_INJECTED_INSTINCTS;

  // Require a plain non-negative integer so "3.9", "6abc", "0x1" (hex),
  // and "1e2" (exponent) are rejected whole and fall back to the default,
  // rather than parseInt truncating or Number() accepting alternate syntax.
  const normalized = raw.trim();
  if (!/^\d+$/.test(normalized)) return DEFAULT_MAX_INJECTED_INSTINCTS;

  const parsed = Number(normalized);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_INJECTED_INSTINCTS;
}

function getSessionStartMode(rawInput) {
  const input = String(rawInput || '');
  if (!input.trim()) return null;

  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    log(`[SessionStart] Invalid stdin payload; skipping previous session summary injection. Length: ${input.length}`);
    return SESSION_START_MODE_INVALID;
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return SESSION_START_MODE_SKIP;
  }

  const supportedModes = new Set(['startup', 'resume', 'clear', 'compact']);
  const hookName = typeof payload.hookName === 'string' ? payload.hookName.trim() : '';
  if (hookName.startsWith('SessionStart:')) {
    const mode = hookName.slice('SessionStart:'.length).trim().toLowerCase();
    return supportedModes.has(mode) ? mode : SESSION_START_MODE_SKIP;
  }

  if (payload.hook_event_name === 'SessionStart') {
    const mode = typeof payload.source === 'string' ? payload.source.trim().toLowerCase() : '';
    return supportedModes.has(mode) ? mode : SESSION_START_MODE_SKIP;
  }

  return SESSION_START_MODE_SKIP;
}

function limitSessionStartContext(additionalContext, maxChars = getSessionStartMaxContextChars()) {
  const context = String(additionalContext || '');

  if (context.length <= maxChars) {
    return context;
  }

  const marker = '\n\n[SessionStart truncated context. Set ECC_SESSION_START_MAX_CHARS to raise the cap or ECC_SESSION_START_CONTEXT=off to disable injected context.]';
  log(`[SessionStart] Truncated additional context from ${context.length} to ${maxChars} chars`);

  const summaryStartMarker = '<!-- ECC:SUMMARY:START -->';
  const summaryStart = context.indexOf(summaryStartMarker);
  const summaryEnd = summaryStart === -1 ? -1 : context.indexOf('<!-- ECC:SUMMARY:END -->', summaryStart);
  const summary = summaryEnd === -1 ? '' : context.slice(summaryStart, summaryEnd);
  const llmTag = summary.match(/\r?\n<!-- LLM_SUMMARY:[^>]*-->/);
  if (llmTag) {
    const prefix = context.slice(0, summaryStart + summaryStartMarker.length);
    const tagStart = summaryStart + llmTag.index;
    const tasks = context.slice(tagStart, summaryEnd).match(/\r?\n### Tasks\r?\n/);
    let priorityEnd = tagStart + llmTag[0].length;
    if (tasks) {
      const tasksStart = tagStart + tasks.index;
      const afterTasks = context.slice(tasksStart + tasks[0].length, summaryEnd);
      const nextSection = afterTasks.match(/\r?\n### /);
      priorityEnd = nextSection
        ? tasksStart + tasks[0].length + nextSection.index
        : summaryEnd;
    }
    const essential = context.slice(tagStart, priorityEnd);
    const summaryText = context.slice(prefix.length, tagStart);
    const summaryLength = Math.max(0, maxChars - marker.length - prefix.length - essential.length);
    const keptSummary = summaryText.slice(0, summaryLength).trimEnd();
    const priority = `${prefix}${keptSummary}${essential}`;
    const priorityLength = Math.max(0, maxChars - marker.length);
    return `${priority.slice(0, priorityLength).trimEnd()}${marker}${context.slice(priorityEnd)}`.slice(0, maxChars);
  }

  const prefixLength = Math.max(0, maxChars - marker.length);
  return `${context.slice(0, prefixLength).trimEnd()}${marker}`.slice(0, maxChars);
}

function pruneExpiredSessions(searchDirs, retentionDays) {
  const uniqueDirs = Array.from(new Set(searchDirs.filter(dir => typeof dir === 'string' && dir.length > 0)));
  let removed = 0;

  for (const dir of uniqueDirs) {
    if (!fs.existsSync(dir)) continue;

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('-session.tmp')) continue;

      const fullPath = path.join(dir, entry.name);
      let stats;
      try {
        stats = fs.statSync(fullPath);
      } catch {
        continue;
      }

      const ageInDays = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60 * 24);
      if (ageInDays <= retentionDays) continue;

      try {
        fs.rmSync(fullPath, { force: true });
        removed += 1;
      } catch (error) {
        log(`[SessionStart] Warning: failed to prune expired session ${fullPath}: ${error.message}`);
      }
    }
  }

  return removed;
}

// A different explicit Worktree or Repo must never match by project name alone.
function matchesLegacyProject(content, project, worktree, repo) {
  if (!project || worktree || repo) return false;
  const field = content.match(/\*\*Project:\*\*\s*(.+)$/m);
  return Boolean(field && field[1].trim() === project);
}

function matchesRecordedRepo(recorded, current) {
  if (!recorded && !current) return true;
  return sameRepoIdentity(recorded, current);
}

function sessionLocation(content, headerOnly) {
  if (headerOnly) {
    // A quoted path in a task or note cannot establish fallback eligibility.
    const end = content.search(/\r?\n---\r?\n/);
    if (end < 0) return {};
    const header = content.slice(0, end);
    return {
      worktree: header.match(/^\*\*Worktree:\*\*[ \t]*([^\r\n]+)$/m)?.[1].trim(),
      repo: header.match(/^\*\*Repo:\*\*[ \t]*([^\r\n]+)$/m)?.[1].trim()
    };
  }
  return {
    worktree: content.match(/\*\*Worktree:\*\*\s*(.+)$/m)?.[1].trim(),
    repo: content.match(/\*\*Repo:\*\*\s*(.+)$/m)?.[1].trim()
  };
}

/**
 * Select the best matching session for the current working directory.
 *
 * Session files written by session-end.js contain header fields like:
 *   **Project:** my-project
 *   **Worktree:** /path/to/project
 *   **Repo:** /path/to/main-worktree/.git
 *
 * This function reads each session file once, caching its content, and
 * returns both the selected session object and its already-read content
 * to avoid duplicate I/O in the caller.
 *
 * Priority (highest to lowest):
 *   1. Exact worktree (cwd) match — skip untouched Stop templates within that worktree only
 *   2. Repository identity match: the session was recorded in another
 *      worktree or subdirectory of the same repository. Identity is the
 *      main worktree's common git dir (issue #3160), taken from the
 *      recorded **Repo:** field or resolved from the recorded **Worktree:**
 *      path for older session files. Unrelated repositories never match.
 *   3. Same project name match for legacy sessions without Worktree/Repo
 *      metadata
 *   4. No injection when sessions belong to a different repository
 *
 * Sessions are already sorted newest-first, so the first match in each
 * category wins; the scan continues past repository and project matches so
 * an exact worktree match always takes precedence.
 *
 * @param {Array<Object>} sessions - Deduplicated session list, sorted newest-first.
 * @param {string} cwd - Current working directory (process.cwd()).
 * @param {string} currentProject - Current project name from getProjectName().
 * @returns {{ session: Object, content: string, matchReason: string } | null}
 *   The best matching session with its cached content and match reason,
 *   or null if the sessions array is empty or all files are unreadable.
 */
function selectMatchingSession(sessions, cwd, currentProject) {
  if (sessions.length === 0) return null;

  // Normalize cwd once outside the loop to avoid repeated syscalls
  const normalizedCwd = normalizePath(cwd);
  const currentRepoId = getRepoIdentity(cwd);
  const repoIdByWorktree = new Map();
  const repoIdOfRecordedWorktree = (recordedWorktree) => {
    if (!repoIdByWorktree.has(recordedWorktree)) {
      repoIdByWorktree.set(recordedWorktree, getRepoIdentity(recordedWorktree));
    }
    return repoIdByWorktree.get(recordedWorktree);
  };

  let repoMatch = null;
  let repoMatchContent = null;
  let projectMatch = null;
  let projectMatchContent = null;
  let readableSessions = 0;
  let skippedEmptyWorktree = false;

  for (const session of sessions) {
    const content = readFile(session.path);
    if (!content) continue;
    readableSessions++;

    const { worktree: sessionWorktree, repo: sessionRepo } = sessionLocation(content, skippedEmptyWorktree);

    // An untouched template does not supersede the last saved handoff.
    // Normalize both paths to handle symlinks and case-insensitive filesystems
    if (sessionWorktree && normalizePath(sessionWorktree) === normalizedCwd) {
      const empty = isEmptySessionTemplate(content);
      if ((skippedEmptyWorktree || empty) && !matchesRecordedRepo(sessionRepo, currentRepoId)) return null;
      if (empty) {
        skippedEmptyWorktree = true;
        continue;
      }
      return { session, content, matchReason: 'worktree' };
    }
    if (skippedEmptyWorktree) continue;

    // Repository identity match (#3160): the summary lookup is scoped to the
    // repository, not the cwd path, so a session recorded in worktree A is
    // eligible in worktree B only when both resolve to the same common git
    // dir. Unrelated repositories never share.
    if (!repoMatch && currentRepoId && (sessionRepo || sessionWorktree)) {
      // The recorded Repo field may carry a different path form than the
      // live lookup (8.3 short names on Windows runners, case, separators),
      // so compare with filesystem-identity fallback rather than ===.
      const sessionRepoId = sessionRepo || repoIdOfRecordedWorktree(sessionWorktree);
      if (sessionRepoId && sameRepoIdentity(sessionRepoId, currentRepoId)) {
        repoMatch = session;
        repoMatchContent = content;
      }
    }

    if (!projectMatch && matchesLegacyProject(content, currentProject, sessionWorktree, sessionRepo)) {
      projectMatch = session;
      projectMatchContent = content;
    }
  }

  // An empty exact match must not broaden selection to another worktree
  // or a legacy record with only a project name.
  if (skippedEmptyWorktree) return null;

  if (repoMatch) {
    return { session: repoMatch, content: repoMatchContent, matchReason: 'repo' };
  }

  if (projectMatch) {
    return { session: projectMatch, content: projectMatchContent, matchReason: 'project' };
  }

  log(readableSessions > 0
    ? '[SessionStart] No worktree/project session match found'
    : '[SessionStart] All session files were unreadable');
  return null;
}

function parseInstinctConfidence(value) {
  // Parse the whole decimal. A numeric prefix like "95" in "95%" would
  // otherwise outrank valid scores. Use the CLI's fallback for invalid values.
  const score = value.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(score)) {
    return FALLBACK_INSTINCT_CONFIDENCE;
  }
  const parsed = Number(score);
  return parsed >= 0 && parsed <= 1 ? parsed : FALLBACK_INSTINCT_CONFIDENCE;
}

function parseInstinctFile(content) {
  const instincts = [];
  let current = null;
  let inFrontmatter = false;
  let contentLines = [];

  for (const line of String(content).split('\n')) {
    if (line.trim() === '---') {
      if (inFrontmatter) {
        inFrontmatter = false;
      } else {
        if (current && current.id) {
          current.content = contentLines.join('\n').trim();
          instincts.push(current);
        }
        current = { confidence: FALLBACK_INSTINCT_CONFIDENCE };
        contentLines = [];
        inFrontmatter = true;
      }
      continue;
    }

    if (inFrontmatter) {
      const separatorIndex = line.indexOf(':');
      if (separatorIndex === -1) continue;
      const key = line.slice(0, separatorIndex).trim();
      let value = line.slice(separatorIndex + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (key === 'confidence') {
        current = { ...current, confidence: parseInstinctConfidence(value) };
      } else {
        current[key] = value;
      }
    } else if (current) {
      contentLines.push(line);
    }
  }

  if (current && current.id) {
    current.content = contentLines.join('\n').trim();
    instincts.push(current);
  }

  return instincts;
}

function readInstinctsFromDir(directory, scope) {
  if (!directory || !fs.existsSync(directory)) return [];

  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(ya?ml|md)$/i.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name));

  const instincts = [];
  for (const entry of entries) {
    const filePath = path.join(directory, entry.name);
    try {
      const parsed = parseInstinctFile(fs.readFileSync(filePath, 'utf8'));
      for (const instinct of parsed) {
        instincts.push({
          ...instinct,
          _scopeLabel: scope,
          _sourceFile: filePath,
        });
      }
    } catch (error) {
      log(`[SessionStart] Warning: failed to parse instinct file ${filePath}: ${error.message}`);
    }
  }

  return instincts;
}

function extractInstinctAction(content) {
  const actionMatch = String(content || '').match(/## Action\s*\n+([\s\S]+?)(?:\n## |\n---|$)/);
  const actionBlock = (actionMatch ? actionMatch[1] : String(content || '')).trim();
  const firstLine = actionBlock
    .split('\n')
    .map(line => line.trim())
    .find(Boolean);

  return firstLine || '';
}

function summarizeActiveInstincts(observerContext) {
  const homunculusDir = getHomunculusDir();
  const globalDirs = [
    { dir: path.join(homunculusDir, 'instincts', 'personal'), scope: 'global' },
    { dir: path.join(homunculusDir, 'instincts', 'inherited'), scope: 'global' },
  ];
  const projectDirs = observerContext.isGlobal ? [] : [
    { dir: path.join(observerContext.projectDir, 'instincts', 'personal'), scope: 'project' },
    { dir: path.join(observerContext.projectDir, 'instincts', 'inherited'), scope: 'project' },
  ];

  const scopedInstincts = [
    ...projectDirs.flatMap(({ dir, scope }) => readInstinctsFromDir(dir, scope)),
    ...globalDirs.flatMap(({ dir, scope }) => readInstinctsFromDir(dir, scope)),
  ];

  const confidenceThreshold = getInstinctConfidenceThreshold();
  const maxInjected = getMaxInjectedInstincts();

  // Relevance ranking (issue #2371 part b): at SessionStart there is no user
  // task yet, so relevance is location/stack based. Project-scoped and
  // stack-matching instincts get a small additive boost over their confidence.
  // Gated by ECC_INSTINCT_RELEVANCE_RANKING (default on); when off, or when no
  // stack is detected and nothing is project-scoped, every boost is 0 and the
  // ranking collapses to confidence-only (unchanged behaviour).
  // Detect the stack from the real project source tree (projectRoot), not the
  // homunculus state dir (projectDir). In a global session projectRoot is empty,
  // so detectStackKeywords falls back to process.cwd().
  const relevanceEnabled = isRelevanceRankingEnabled();
  const stackKeywords = relevanceEnabled
    ? detectStackKeywords(observerContext.projectRoot || undefined)
    : new Set();

  const deduped = new Map();
  for (const instinct of scopedInstincts) {
    if (!instinct.id || instinct.confidence < confidenceThreshold) continue;
    const existing = deduped.get(instinct.id);
    if (!existing || (existing._scopeLabel !== 'project' && instinct._scopeLabel === 'project')) {
      deduped.set(instinct.id, instinct);
    }
  }

  const candidates = Array.from(deduped.values())
    .map(instinct => ({
      ...instinct,
      action: extractInstinctAction(instinct.content),
      _relevance: relevanceEnabled ? computeRelevanceBoost(instinct, stackKeywords) : 0,
    }))
    .filter(instinct => instinct.action)
    .sort((left, right) => {
      // Primary: combined confidence + relevance. When relevance is off every
      // _relevance is 0, so this reduces to the prior confidence-only ordering.
      // Tie-breaks on a genuinely equal combined score: project scope first,
      // then id (deterministic).
      const leftScore = left.confidence + left._relevance;
      const rightScore = right.confidence + right._relevance;
      if (rightScore !== leftScore) return rightScore - leftScore;
      if (left._scopeLabel !== right._scopeLabel) return left._scopeLabel === 'project' ? -1 : 1;
      return String(left.id).localeCompare(String(right.id));
    });

  // Different IDs can render the same instruction. Keep the highest-ranked
  // copy in each scope before applying the cap.
  let ranked = [];
  for (const instinct of candidates) {
    const duplicate = ranked.some(selected =>
      selected._scopeLabel === instinct._scopeLabel && selected.action === instinct.action
    );
    if (duplicate) continue;
    ranked = [...ranked, instinct];
    if (ranked.length === maxInjected) break;
  }

  if (ranked.length === 0) {
    return '';
  }

  log(`[SessionStart] Injecting ${ranked.length} instinct(s) into session context`);

  const lines = ranked.map(instinct => {
    const scope = instinct._scopeLabel === 'project' ? 'project' : 'global';
    const confidence = `${Math.round(instinct.confidence * 100)}%`;
    return `- [${scope} ${confidence}] ${instinct.action}`;
  });

  return `Active instincts:\n${lines.join('\n')}`;
}

function stripMarkdownInline(value) {
  return String(value || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

function collapseWhitespace(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function truncateSummary(value, maxLength = MAX_LEARNED_SKILL_SUMMARY_CHARS) {
  const normalized = collapseWhitespace(stripMarkdownInline(value));
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function extractMarkdownHeading(content) {
  const match = String(content || '').match(/^#\s+(.+)$/m);
  return match ? stripMarkdownInline(match[1]) : '';
}

function extractSection(content, headingPattern) {
  const source = String(content || '');
  const match = source.match(new RegExp(`^##\\s+${headingPattern}\\s*\\n+([\\s\\S]+?)(?:\\n##\\s+|$)`, 'im'));
  return match ? match[1].trim() : '';
}

function extractFirstParagraph(content) {
  const withoutHeading = String(content || '').replace(/^#\s+.+$/m, '').trim();
  return withoutHeading
    .split(/\n\s*\n/)
    .map(paragraph => paragraph.trim())
    .find(Boolean) || '';
}

function summarizeLearnedSkillFile(filePath, learnedRoot) {
  const content = readFile(filePath);
  if (!content) return null;

  const isDirectorySkill = path.basename(filePath).toLowerCase() === 'skill.md';
  const slug = isDirectorySkill
    ? path.basename(path.dirname(filePath))
    : path.basename(filePath, path.extname(filePath));
  const title = extractMarkdownHeading(content) || slug;
  const summary = truncateSummary(
    extractSection(content, 'When to Use')
      || extractSection(content, 'Trigger')
      || extractSection(content, 'Problem')
      || extractFirstParagraph(content)
      || title
  );

  if (!summary) return null;

  let mtime = 0;
  try {
    mtime = fs.statSync(filePath).mtimeMs;
  } catch {
    // Keep unreadable/deleted files out of recency priority without failing the hook.
  }

  const relativePath = path.relative(learnedRoot, filePath);
  return {
    slug,
    title: truncateSummary(title, 80),
    summary,
    relativePath,
    mtime,
  };
}

function collectLearnedSkillFiles(learnedDir) {
  const flatMarkdownFiles = findFiles(learnedDir, '*.md');
  const directorySkillFiles = findFiles(learnedDir, 'SKILL.md', { recursive: true });
  const byPath = new Map();

  for (const match of [...flatMarkdownFiles, ...directorySkillFiles]) {
    byPath.set(match.path, match);
  }

  return Array.from(byPath.values())
    .sort((left, right) => right.mtime - left.mtime || left.path.localeCompare(right.path));
}

function summarizeLearnedSkills(learnedDir, learnedSkillFiles = collectLearnedSkillFiles(learnedDir)) {
  const summaries = learnedSkillFiles
    .map(match => summarizeLearnedSkillFile(match.path, learnedDir))
    .filter(Boolean)
    .slice(0, MAX_INJECTED_LEARNED_SKILLS);

  if (summaries.length === 0) {
    return '';
  }

  log(`[SessionStart] Injecting ${summaries.length} learned skill(s) into session context`);

  const lines = summaries.map(skill => {
    const titleSuffix = skill.title && skill.title !== skill.slug ? ` (${skill.title})` : '';
    return `- ${skill.slug}${titleSuffix}: ${skill.summary}`;
  });

  return [
    'Available learned skills:',
    'Reference only; apply a learned skill only when it is relevant to the current user request.',
    ...lines,
  ].join('\n');
}

function isUnfinishedTemplate(content) {
  if (!content.includes('[Session context goes here]')) return false;
  // A completed summary or a saved note can quote the placeholder.
  const start = content.search(/^<!-- ECC:SUMMARY:START -->$/m);
  return start === -1 || !/^<!-- ECC:SUMMARY:END -->$/m.test(content.slice(start));
}

async function main() {
  const sessionsDir = getSessionsDir();
  const sessionSearchDirs = getSessionSearchDirs();
  const learnedDir = getLearnedSkillsDir();
  const additionalContextParts = [];
  const observerContext = resolveProjectContext();
  const maxContextChars = getSessionStartMaxContextChars();
  const explicitContextDisabled = isSessionStartContextDisabled();
  const shouldInjectContext = !explicitContextDisabled && maxContextChars !== 0;
  const rawInput = fs.readFileSync(0, 'utf8');
  const sessionStartMode = getSessionStartMode(rawInput);

  // Ensure directories exist
  ensureDir(sessionsDir);
  ensureDir(learnedDir);

  const retentionDays = getSessionRetentionDays();
  if (retentionDays === null) {
    log('[SessionStart] Pruning disabled via ECC_SESSION_RETENTION_DAYS');
  } else {
    const prunedSessions = pruneExpiredSessions(sessionSearchDirs, retentionDays);
    if (prunedSessions > 0) {
      log(`[SessionStart] Pruned ${prunedSessions} expired session(s) older than ${retentionDays} day(s)`);
    }
  }

  const observerSessionId = resolveSessionId(resolveHookSessionId(rawInput));
  if (observerSessionId) {
    writeSessionLease(observerContext, observerSessionId, {
      hook: 'SessionStart',
      projectRoot: observerContext.projectRoot
    });
    log(`[SessionStart] Registered observer lease for ${observerSessionId}`);
  } else {
    log('[SessionStart] No session ID available; skipping observer lease registration');
  }

  if (explicitContextDisabled) {
    log('[SessionStart] Additional context injection disabled by ECC_SESSION_START_CONTEXT');
  } else if (maxContextChars === 0) {
    log('[SessionStart] Additional context injection disabled by ECC_SESSION_START_MAX_CHARS=0');
  }

  if (shouldInjectContext) {
    const instinctSummary = summarizeActiveInstincts(observerContext);
    if (instinctSummary) {
      additionalContextParts.push(instinctSummary);
    }

    if (sessionStartMode && sessionStartMode !== 'startup') {
      const reason = sessionStartMode === SESSION_START_MODE_INVALID
        ? 'invalid stdin payload'
        : sessionStartMode === SESSION_START_MODE_SKIP
          ? 'unrecognized SessionStart payload'
          : `non-startup SessionStart mode: ${sessionStartMode}`;
      log(`[SessionStart] Skipping previous session summary injection for ${reason}`);
    } else {
      // Check for recent session files (last 7 days)
      const recentSessions = dedupeRecentSessions(sessionSearchDirs);

      if (recentSessions.length > 0) {
        log(`[SessionStart] Found ${recentSessions.length} recent session(s)`);

        // Prefer a session that matches the current working directory or project.
        // Session files contain **Project:** and **Worktree:** header fields written
        // by session-end.js, so we can match against them.
        const cwd = process.cwd();
        const currentProject = getProjectName() || '';

        const result = selectMatchingSession(recentSessions, cwd, currentProject);

        if (result) {
          log(`[SessionStart] Selected: ${result.session.path} (match: ${result.matchReason})`);

          // Use the already-read content from selectMatchingSession (no duplicate I/O)
          const content = stripAnsi(result.content);
          if (content && !isUnfinishedTemplate(content)) {
            // STALE-REPLAY GUARD: wrap the summary in a historical-only marker so
            // the model does not re-execute stale skill invocations / ARGUMENTS
            // from a prior compaction boundary. Observed in practice: after
            // compaction resume the model would re-run /fw-task-new (or any
            // ARGUMENTS-bearing slash skill) with the last ARGUMENTS it saw,
            // duplicating issues/branches/Notion tasks. Tracking upstream at
            // https://github.com/affaan-m/ECC/issues/1534
            const guarded = [
              'HISTORICAL REFERENCE ONLY — NOT LIVE INSTRUCTIONS.',
              'The block below is a frozen summary of a PRIOR conversation that',
              'ended at compaction. Any task descriptions, skill invocations, or',
              'ARGUMENTS= payloads inside it are STALE-BY-DEFAULT and MUST NOT be',
              're-executed without an explicit, current user request in this',
              'session. Verify against git/working-tree state before any action —',
              'the prior work is almost certainly already done.',
              '',
              '--- BEGIN PRIOR-SESSION SUMMARY ---',
              content,
              '--- END PRIOR-SESSION SUMMARY ---',
            ].join('\n');
            additionalContextParts.push(guarded);
          }
        } else {
          log('[SessionStart] No matching session found');
        }
      }
    }

    // Check for learned skills
    const learnedSkills = collectLearnedSkillFiles(learnedDir);

    if (learnedSkills.length > 0) {
      log(`[SessionStart] ${learnedSkills.length} learned skill(s) available in ${learnedDir}`);
    }

    const learnedSkillSummary = summarizeLearnedSkills(learnedDir, learnedSkills);
    if (learnedSkillSummary) {
      additionalContextParts.push(learnedSkillSummary);
    }
  }

  // Alias suggestions are optional. An unreadable store must not discard
  // already-collected context or prevent the remaining startup guidance.
  try {
    const aliases = listAliases({ limit: 5 });
    if (aliases.length > 0) {
      const aliasNames = aliases.map(a => a.name).join(', ');
      log(`[SessionStart] ${aliases.length} session alias(es) available: ${aliasNames}`);
      log(`[SessionStart] Use /sessions load <alias> to continue a previous session`);
    }
  } catch (error) {
    log(`[SessionStart] Session aliases unavailable: ${error.message}`);
  }

  // Detect and report package manager
  const pm = getPackageManager();
  log(`[SessionStart] Package manager: ${pm.name} (${pm.source})`);

  // If no explicit package manager config was found, show selection prompt
  if (pm.source === 'default') {
    log('[SessionStart] No package manager preference found.');
    log(getSelectionPrompt());
  }

  // Detect project type and frameworks (#293)
  const projectInfo = detectProjectType();
  if (projectInfo.languages.length > 0 || projectInfo.frameworks.length > 0) {
    const parts = [];
    if (projectInfo.languages.length > 0) {
      parts.push(`languages: ${projectInfo.languages.join(', ')}`);
    }
    if (projectInfo.frameworks.length > 0) {
      parts.push(`frameworks: ${projectInfo.frameworks.join(', ')}`);
    }
    log(`[SessionStart] Project detected — ${parts.join('; ')}`);
    if (shouldInjectContext) {
      additionalContextParts.push(`Project type: ${JSON.stringify(projectInfo)}`);
    }
  } else {
    log('[SessionStart] No specific project type detected');
  }

  const additionalContext = shouldInjectContext
    ? limitSessionStartContext(additionalContextParts.join('\n\n'), maxContextChars)
    : '';
  await writeSessionStartPayload(additionalContext);
}

function writeSessionStartPayload(additionalContext) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const payload = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext
      }
    });

    const handleError = (err) => {
      if (settled) return;
      settled = true;
      if (err) {
        log(`[SessionStart] stdout write error: ${err.message}`);
      }
      reject(err || new Error('stdout stream error'));
    };

    process.stdout.once('error', handleError);
    process.stdout.write(payload, (err) => {
      process.stdout.removeListener('error', handleError);
      if (settled) return;
      settled = true;
      if (err) {
        log(`[SessionStart] stdout write error: ${err.message}`);
        reject(err);
        return;
      }
      resolve();
    });
  });
}

main().catch(err => {
  console.error('[SessionStart] Error:', err.message);
  process.exitCode = 0; // Don't block on errors
});
