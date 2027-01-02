/**
 * Session Manager Library for Claude Code
 * Provides core session CRUD operations for listing, loading, and managing sessions
 *
 * Sessions are stored as markdown files in ~/.claude/session-data/ with
 * legacy read compatibility for ~/.claude/sessions/:
 * - YYYY-MM-DD-session.tmp (old format)
 * - YYYY-MM-DD-<short-id>-session.tmp (new format)
 */

const fs = require('fs');
const path = require('path');

const {
  getSessionsDir,
  getSessionSearchDirs,
  readFile,
  log
} = require('./utils');

// Session filename pattern: YYYY-MM-DD-[session-id]-session.tmp
// The session-id is optional (old format) and can include letters, digits,
// underscores, and hyphens, but must not start with a hyphen.
// Matches: "2026-02-01-session.tmp", "2026-02-01-a1b2c3d4-session.tmp",
// "2026-02-01-frontend-worktree-1-session.tmp", and
// "2026-02-01-ChezMoi_2-session.tmp"
const SESSION_FILENAME_REGEX = /^(\d{4}-\d{2}-\d{2})(?:-([a-zA-Z0-9_][a-zA-Z0-9_-]*))?-session\.tmp$/;

/**
 * Resolve a file's creation time, preferring birthtime but falling back to
 * ctime when birthtime is unavailable. Some filesystems (e.g. overlayfs in
 * containers) report birthtime as epoch 0; a Date object is always truthy, so
 * `birthtime || ctime` would never fall back. Compare on milliseconds instead.
 * @param {import('fs').Stats} stats
 * @returns {Date}
 */
function resolveCreatedTime(stats) {
  return stats.birthtimeMs > 0 ? stats.birthtime : stats.ctime;
}

/**
 * Parse session filename to extract metadata
 * @param {string} filename - Session filename (e.g., "2026-01-17-abc123-session.tmp" or "2026-01-17-session.tmp")
 * @returns {object|null} Parsed metadata or null if invalid
 */
function parseSessionFilename(filename) {
  if (!filename || typeof filename !== 'string') return null;
  const match = filename.match(SESSION_FILENAME_REGEX);
  if (!match) return null;

  const dateStr = match[1];

  // Validate date components are calendar-accurate (not just format)
  const [year, month, day] = dateStr.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  // Reject impossible dates like Feb 31, Apr 31 — Date constructor rolls
  // over invalid days (e.g., Feb 31 → Mar 3), so check month roundtrips
  const d = new Date(year, month - 1, day);
  if (d.getMonth() !== month - 1 || d.getDate() !== day) return null;

  // match[2] is undefined for old format (no ID)
  const shortId = match[2] || 'no-id';

  return {
    filename,
    shortId,
    date: dateStr,
    // Use local-time constructor (consistent with validation on line 40)
    // new Date(dateStr) interprets YYYY-MM-DD as UTC midnight which shows
    // as the previous day in negative UTC offset timezones
    datetime: new Date(year, month - 1, day)
  };
}

/**
 * Get the full path to a session file
 * @param {string} filename - Session filename
 * @returns {string} Full path to session file
 */
function getSessionPath(filename) {
  return path.join(getSessionsDir(), filename);
}

function getSessionCandidates(options = {}) {
  const {
    date = null,
    search = null
  } = options;

  const candidates = [];

  for (const sessionsDir of getSessionSearchDirs()) {
    if (!fs.existsSync(sessionsDir)) {
      continue;
    }

    let entries;
    try {
      entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    } catch (error) {
      log(`[SessionManager] Error reading sessions directory ${sessionsDir}: ${error.message}`);
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue;

      const filename = entry.name;
      const metadata = parseSessionFilename(filename);

      if (!metadata) continue;
      if (date && metadata.date !== date) continue;
      if (search && !metadata.shortId.includes(search)) continue;

      const sessionPath = path.join(sessionsDir, filename);

      let stats;
      try {
        stats = fs.statSync(sessionPath);
      } catch (error) {
        log(`[SessionManager] Error stating session ${sessionPath}: ${error.message}`);
        continue;
      }

      candidates.push({
        ...metadata,
        sessionPath,
        hasContent: stats.size > 0,
        size: stats.size,
        modifiedTime: stats.mtime,
        createdTime: resolveCreatedTime(stats)
      });
    }
  }

  const deduped = [];
  const seenFilenames = new Set();

  for (const session of candidates) {
    if (seenFilenames.has(session.filename)) {
      continue;
    }
    seenFilenames.add(session.filename);
    deduped.push(session);
  }

  deduped.sort((a, b) => b.modifiedTime - a.modifiedTime);
  return deduped;
}

function buildSessionRecord(sessionPath, metadata) {
  let stats;
  try {
    stats = fs.statSync(sessionPath);
  } catch (error) {
    log(`[SessionManager] Error stating session ${sessionPath}: ${error.message}`);
    return null;
  }

  return {
    ...metadata,
    sessionPath,
    hasContent: stats.size > 0,
    size: stats.size,
    modifiedTime: stats.mtime,
    createdTime: resolveCreatedTime(stats)
  };
}

/** Match allowed lookup kinds, optionally excluding short-ID prefix matches. */
function sessionMatchesId(metadata, normalizedSessionId, exact = false, matchBy = 'auto') {
  const filename = metadata.filename;
  const shortIdMatch = metadata.shortId !== 'no-id' && (exact
    ? metadata.shortId === normalizedSessionId
    : metadata.shortId.startsWith(normalizedSessionId));
  const filenameMatch = filename === normalizedSessionId || filename === `${normalizedSessionId}.tmp`;
  const noIdMatch = metadata.shortId === 'no-id' && filename === `${normalizedSessionId}-session.tmp`;

  return (matchBy !== 'filename' && (shortIdMatch || noIdMatch)) ||
    (matchBy !== 'id' && filenameMatch);
}

/** Keep canonical-first records and rank exact matches for the selected lookup kind. */
function getMatchingSessionCandidates(normalizedSessionId, matchBy) {
  const matches = [];
  const seenFilenames = new Set();

  for (const sessionsDir of getSessionSearchDirs()) {
    if (!fs.existsSync(sessionsDir)) {
      continue;
    }

    let entries;
    try {
      entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    } catch (error) {
      log(`[SessionManager] Error reading sessions directory ${sessionsDir}: ${error.message}`);
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue;

      const metadata = parseSessionFilename(entry.name);
      if (!metadata || !sessionMatchesId(metadata, normalizedSessionId, false, matchBy)) {
        continue;
      }

      if (seenFilenames.has(metadata.filename)) {
        continue;
      }

      const sessionPath = path.join(sessionsDir, metadata.filename);
      const sessionRecord = buildSessionRecord(sessionPath, metadata);
      if (!sessionRecord) {
        continue;
      }

      seenFilenames.add(metadata.filename);
      matches.push(sessionRecord);
    }
  }

  // Automatic lookup keeps exact aliases tied; explicit ID lookup prefers the ID.
  const exactMatch = session => matchBy === 'id'
    ? session.shortId === normalizedSessionId
    : sessionMatchesId(session, normalizedSessionId, true, matchBy);
  matches.sort((a, b) =>
    Number(exactMatch(b)) - Number(exactMatch(a)) ||
    b.modifiedTime - a.modifiedTime
  );
  return matches;
}

/**
 * Read and parse session markdown content
 * @param {string} sessionPath - Full path to session file
 * @returns {string|null} Session content or null if not found
 */
function getSessionContent(sessionPath) {
  return readFile(sessionPath);
}

/**
 * Compute CommonMark column width of leading spaces/tabs (tab stops every 4 cols).
 */
function leadingColumnWidth(text) {
  let width = 0;
  for (const ch of text) {
    width += ch === '\t' ? 4 - (width % 4) : 1;
  }
  return width;
}

/**
 * Return a copy of `stack` with containers closed by `line`'s indentation removed.
 */
function popContainersForLine(stack, line) {
  if (line.trim() === '') return stack.slice();
  const leadingCols = leadingColumnWidth(line.match(/^[ \t]*/)[0]);
  let keep = stack.length;
  while (keep > 0 && leadingCols < stack[keep - 1]) {
    keep -= 1;
  }
  return stack.slice(0, keep);
}

/**
 * Return an updated stack of active list-item content indents for one line
 * outside a fenced code block. Blank lines keep the current container open.
 */
function advanceContainerStack(stack, line) {
  if (line.trim() === '') return stack.slice();
  const next = popContainersForLine(stack, line);
  const leadingCols = leadingColumnWidth(line.match(/^[ \t]*/)[0]);
  const currentIndent = next.length > 0 ? next[next.length - 1] : 0;
  const listMatch = line.match(/^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)/);
  if (listMatch && leadingCols <= currentIndent + 3) {
    return [...next, leadingColumnWidth(listMatch[1])];
  }
  return next;
}

/**
 * Advance fenced-code-block state for one line using CommonMark rules relative
 * to `containerIndent`.
 * @param {{char: string, length: number, containerIndent: number}|null} fence
 * @param {string} line
 * @param {number} [containerIndent]
 * @returns {{char: string, length: number, containerIndent: number}|null}
 */
function updateFenceState(fence, line, containerIndent = 0) {
  const match = line.match(fence
    ? /^([ \t]*)(`{3,}|~{3,})(.*)$/
    : /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/);
  if (!match) return fence;
  const [, leading, marker, rest] = match;
  const leadingCols = leadingColumnWidth(leading);
  if (!fence) {
    if (leadingCols > containerIndent + 3) return null;
    if (marker[0] === '`' && rest.includes('`')) return null;
    const inlineList = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+$/.test(leading);
    return { char: marker[0], length: marker.length, containerIndent: inlineList ? leadingCols : containerIndent };
  }
  if (
    marker[0] === fence.char &&
    marker.length >= fence.length &&
    leadingCols <= fence.containerIndent + 3 &&
    rest.trim() === ''
  ) {
    return null;
  }
  return fence;
}

/**
 * Precompute suffix max closing-fence lengths for top-level (`0..3` cols)
 * lines so unclosed top-level openers skip in O(1).
 */
function buildMaxTopLevelCloseLengths(lineCount, getLine) {
  const table = { '`': new Array(lineCount + 1).fill(0), '~': new Array(lineCount + 1).fill(0) };
  for (let idx = lineCount - 1; idx >= 0; idx -= 1) {
    table['`'][idx] = table['`'][idx + 1];
    table['~'][idx] = table['~'][idx + 1];
    const match = getLine(idx).match(/^([ \t]*)(`{3,}|~{3,})[ \t]*$/);
    if (!match || leadingColumnWidth(match[1]) > 3) continue;
    const marker = match[2];
    const char = marker[0];
    table[char][idx] = Math.max(table[char][idx], marker.length);
  }
  return table;
}

/**
 * Find the closing line index for `opener`, stopping a list-contained fence
 * at the last line before a non-blank line exits its list container.
 */
function findFenceCloseIndex(opener, startIndex, lineCount, getLine) {
  let recoveryIndex = -1;
  const recovered = () => recoveryIndex < 0 ? null : {
    closeIndex: recoveryIndex - 1, exitedList: true, recoveredSection: true,
  };
  for (let cursor = startIndex + 1; cursor < lineCount; cursor += 1) {
    const line = getLine(cursor);
    if (recoveryIndex < 0 && /^ {0,3}#{1,3}[ \t]+(?:Completed|In Progress|Notes for Next Session|Context to Load)[ \t]*$/.test(line)) {
      recoveryIndex = cursor;
    }
    if (opener.containerIndent > 0 && line.trim() !== '') {
      const leadingCols = leadingColumnWidth(line.match(/^[ \t]*/)[0]);
      if (leadingCols < opener.containerIndent) {
        return recovered() || { closeIndex: cursor - 1, exitedList: true };
      }
    }
    if (!updateFenceState(opener, line)) {
      return { closeIndex: cursor, exitedList: false };
    }
  }
  return recovered() || { closeIndex: opener.containerIndent > 0 ? lineCount - 1 : -1, exitedList: false, unclosed: opener.containerIndent > 0 };
}

/**
 * Find `{ start, end }` line ranges belonging to closed fenced code blocks.
 */
function findClosedFenceRanges(lineCount, getLine) {
  const topLevelCloseLengths = buildMaxTopLevelCloseLengths(lineCount, getLine);
  const ranges = [];
  let containerStack = [];
  let index = 0;

  while (index < lineCount) {
    const line = getLine(index);
    const openerStack = popContainersForLine(containerStack, line);
    const containerIndent = openerStack.length > 0 ? openerStack[openerStack.length - 1] : 0;
    const opener = updateFenceState(null, line, containerIndent);
    if (!opener) {
      containerStack = advanceContainerStack(containerStack, line);
      index += 1;
      continue;
    }

    if (opener.containerIndent === 0 && topLevelCloseLengths[opener.char][index + 1] < opener.length) {
      containerStack = openerStack;
      index += 1;
      continue;
    }

    const { closeIndex, exitedList } = findFenceCloseIndex(opener, index, lineCount, getLine);
    if (closeIndex === -1) {
      containerStack = openerStack;
      index += 1;
      continue;
    }
    ranges.push({ start: index, end: closeIndex, unclosed: closeIndex >= 0 && updateFenceState(opener, getLine(closeIndex)) !== null });
    if (exitedList) {
      containerStack = popContainersForLine(openerStack, getLine(closeIndex + 1));
      index = closeIndex + 1;
    } else {
      containerStack = popContainersForLine(openerStack, getLine(closeIndex));
      index = closeIndex + 1;
    }
  }

  return ranges;
}

/**
 * Identify line indices belonging to properly closed fenced code blocks.
 */
function collectClosedFenceLines(lineCount, getLine) {
  const closed = new Set();
  for (const { start, end } of findClosedFenceRanges(lineCount, getLine)) {
    for (let cursor = start; cursor <= end; cursor += 1) {
      closed.add(cursor);
    }
  }
  return closed;
}

function isSessionHeading(line, heading) {
  const match = line.match(/^ {0,3}### (.*)$/);
  return Boolean(match && match[1].replace(/[ \t]+$/, '') === heading);
}

/**
 * Extract the raw body of a level-3 session section (`### <heading>`),
 * preserving original line endings and ignoring headings inside closed fences.
 */
function extractSessionSection({ lines, lineCount, closedFenceLines }, heading) {
  const boundaryPattern = /^ {0,3}#{1,3}[ \t]+/;
  let capturing = false;
  let body = '';

  for (let idx = 0; idx < lineCount; idx += 1) {
    const line = lines[idx * 2];
    const ending = lines[idx * 2 + 1] || '';
    const inFence = closedFenceLines.has(idx);

    if (!capturing) {
      if (!inFence && isSessionHeading(line, heading)) {
        capturing = true;
      }
      continue;
    }

    if (!inFence && boundaryPattern.test(line)) {
      break;
    }
    body += line + ending;
  }

  return capturing ? body : null;
}

/**
 * Extract Markdown checklist items from a section body while skipping lines
 * inside closed fenced code blocks (including fences nested under list items).
 * Keeps lowercase `[x]` to match existing behavior.
 */
function extractChecklistItems(sectionBody, checked) {
  if (!sectionBody) return [];
  const itemPattern = checked ? /- \[x\]\s*(.+)/ : /- \[ \]\s*(.+)/;
  const lines = sectionBody.split(/\r?\n/);
  const closedFenceLines = collectClosedFenceLines(lines.length, idx => lines[idx]);
  const items = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    if (closedFenceLines.has(idx)) continue;
    const match = lines[idx].match(itemPattern);
    const text = match ? match[1].trim() : '';
    if (text) items.push(text);
  }

  return items;
}

/**
 * Extract the body of the first closed fenced code block in a section,
 * supporting optional info strings (e.g. ```text, ```bash), tilde fences,
 * and recovery past an unclosed outer opener.
 */
function extractContextCodeBlock(sectionBody) {
  if (!sectionBody) return '';
  const lines = sectionBody.split(/(\r?\n)/);
  const lineCount = Math.ceil(lines.length / 2);
  const ranges = findClosedFenceRanges(lineCount, idx => lines[idx * 2]);
  if (ranges.length === 0) return '';
  const { start, end, unclosed } = ranges[0];
  const contentEnd = unclosed || end === lines.length / 2 - 1 ? end + 1 : end;
  return lines.slice((start + 1) * 2, contentEnd * 2).join('').trim();
}

/**
 * Parse session metadata from markdown content
 * @param {string} content - Session markdown content
 * @returns {object} Parsed metadata
 */
function parseSessionMetadata(content) {
  const metadata = {
    title: null,
    date: null,
    started: null,
    lastUpdated: null,
    project: null,
    branch: null,
    worktree: null,
    completed: [],
    inProgress: [],
    notes: '',
    context: ''
  };

  if (!content) return metadata;

  // Extract title from first heading
  const titleMatch = content.match(/^#\s+(.+)$/m);
  if (titleMatch) {
    metadata.title = titleMatch[1].trim();
  }

  // Extract date
  const dateMatch = content.match(/\*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) {
    metadata.date = dateMatch[1];
  }

  // A leading YAML block may precede the session header in hand-edited files.
  const session = content.replace(/^\uFEFF?---[ \t]*\r?\n(?:[^\r\n]*\r?\n)*?---[ \t]*(?:\r?\n|$)/, '');
  // Session times precede the separator, body sections and fenced examples.
  const headerLines = [];
  for (const [line] of session.matchAll(/[^\r\n\u2028\u2029]+/g)) {
    const text = line.trimStart().replace(/^(?:[-+*]|\d{1,9}[.)])[ \t]+/, '');
    if (/^(?:---[ \t]*$|#{2,6}(?:[ \t]|$))/.test(text) || updateFenceState(null, text)) break;
    headerLines.push(text);
  }
  function readTime(label) {
    // Keep an empty first field empty even if the label occurs again.
    const line = headerLines.find(text => text.startsWith(label));
    if (!line) return null;
    const value = line.slice(label.length).trimStart();
    return value.match(/^(~?[\d:]+(?:[\t\p{Zs}]*[aApP][mM]\b)?)/u)?.[1] ?? null;
  }
  metadata.started = readTime('**Started:**');
  metadata.lastUpdated = readTime('**Last Updated:**');

  // Extract control-plane metadata
  const projectMatch = content.match(/\*\*Project:\*\*\s*(.+)$/m);
  if (projectMatch) {
    metadata.project = projectMatch[1].trim();
  }

  const branchMatch = content.match(/\*\*Branch:\*\*\s*(.+)$/m);
  if (branchMatch) {
    metadata.branch = branchMatch[1].trim();
  }

  const worktreeMatch = content.match(/\*\*Worktree:\*\*\s*(.+)$/m);
  if (worktreeMatch) {
    metadata.worktree = worktreeMatch[1].trim();
  }

  const lines = content.split(/(\r?\n)/);
  const lineCount = Math.ceil(lines.length / 2);
  const closedFenceLines = collectClosedFenceLines(lineCount, idx => lines[idx * 2]);
  const sections = { lines, lineCount, closedFenceLines };

  metadata.completed = extractChecklistItems(
    extractSessionSection(sections, 'Completed'),
    true
  );
  metadata.inProgress = extractChecklistItems(
    extractSessionSection(sections, 'In Progress'),
    false
  );

  const notesSection = extractSessionSection(sections, 'Notes for Next Session');
  if (notesSection !== null) {
    metadata.notes = notesSection.trim();
  }

  metadata.context = extractContextCodeBlock(
    extractSessionSection(sections, 'Context to Load')
  );

  return metadata;
}

/**
 * Calculate statistics for a session
 * @param {string} sessionPathOrContent - Full path to session file, OR
 *   the pre-read content string (to avoid redundant disk reads when
 *   the caller already has the content loaded).
 * @returns {object} Statistics object
 */
function getSessionStats(sessionPathOrContent) {
  // Accept pre-read content string to avoid redundant file reads.
  // If the argument looks like a file path (no newlines, ends with .tmp,
  // starts with / on Unix or drive letter on Windows), read from disk.
  // Otherwise treat it as content.
  const looksLikePath = typeof sessionPathOrContent === 'string' &&
    !sessionPathOrContent.includes('\n') &&
    sessionPathOrContent.endsWith('.tmp') &&
    (sessionPathOrContent.startsWith('/') || /^[A-Za-z]:[/\\]/.test(sessionPathOrContent));
  const content = looksLikePath
    ? getSessionContent(sessionPathOrContent)
    : sessionPathOrContent;

  const metadata = parseSessionMetadata(content);

  return {
    totalItems: metadata.completed.length + metadata.inProgress.length,
    completedItems: metadata.completed.length,
    inProgressItems: metadata.inProgress.length,
    lineCount: content ? content.split('\n').length : 0,
    hasNotes: !!metadata.notes,
    hasContext: !!metadata.context
  };
}

/**
 * Get all sessions with optional filtering and pagination
 * @param {object} options - Options object
 * @param {number} options.limit - Maximum number of sessions to return
 * @param {number} options.offset - Number of sessions to skip
 * @param {string} options.date - Filter by date (YYYY-MM-DD format)
 * @param {string} options.search - Search in short ID
 * @returns {object} Object with sessions array and pagination info
 */
function getAllSessions(options = {}) {
  const {
    limit: rawLimit = 50,
    offset: rawOffset = 0,
    date = null,
    search = null
  } = options;

  // Clamp offset and limit to safe non-negative integers.
  // Without this, negative offset causes slice() to count from the end,
  // and NaN values cause slice() to return empty or unexpected results.
  // Note: cannot use `|| default` because 0 is falsy — use isNaN instead.
  const offsetNum = Number(rawOffset);
  const offset = Number.isNaN(offsetNum) ? 0 : Math.max(0, Math.floor(offsetNum));
  const limitNum = Number(rawLimit);
  const limit = Number.isNaN(limitNum) ? 50 : Math.max(1, Math.floor(limitNum));

  const sessions = getSessionCandidates({ date, search });

  if (sessions.length === 0) {
    return { sessions: [], total: 0, offset, limit, hasMore: false };
  }

  // Apply pagination
  const paginatedSessions = sessions.slice(offset, offset + limit);

  return {
    sessions: paginatedSessions,
    total: sessions.length,
    offset,
    limit,
    hasMore: offset + limit < sessions.length
  };
}

/**
 * Find a session by ID or filename. Automatic lookup ranks exact IDs and
 * filename/date aliases before prefixes, with modification time breaking ties.
 * Use matchBy to disambiguate an extensionless filename and another short ID.
 * @param {string} sessionId - Short ID prefix, session filename, or legacy date alias
 * @param {boolean} includeContent - Include session content
 * @param {{matchBy?: 'auto'|'id'|'filename'}} [options={}] - Restrict lookup to IDs or filenames
 * @returns {object|null} Session object, or null for no match or invalid options
 */
function getSessionById(sessionId, includeContent = false, options = {}) {
  if (typeof sessionId !== 'string' || !options || typeof options !== 'object' || Array.isArray(options)) {
    return null;
  }
  const { matchBy = 'auto' } = options;
  if (!['auto', 'id', 'filename'].includes(matchBy)) {
    return null;
  }

  const normalizedSessionId = sessionId.trim();
  if (!normalizedSessionId) {
    return null;
  }

  const sessions = getMatchingSessionCandidates(normalizedSessionId, matchBy);

  for (const session of sessions) {
    const sessionRecord = { ...session };

    if (includeContent) {
      sessionRecord.content = getSessionContent(sessionRecord.sessionPath);
      sessionRecord.metadata = parseSessionMetadata(sessionRecord.content);
      // Pass pre-read content to avoid a redundant disk read
      sessionRecord.stats = getSessionStats(sessionRecord.content || '');
    }

    return sessionRecord;
  }

  return null;
}

/**
 * Get session title from content
 * @param {string} sessionPath - Full path to session file
 * @returns {string} Title or default text
 */
function getSessionTitle(sessionPath) {
  const content = getSessionContent(sessionPath);
  const metadata = parseSessionMetadata(content);

  return metadata.title || 'Untitled Session';
}

/**
 * Format session size in human-readable format
 * @param {string} sessionPath - Full path to session file
 * @returns {string} Formatted size (e.g., "1.2 KB")
 */
function getSessionSize(sessionPath) {
  let stats;
  try {
    stats = fs.statSync(sessionPath);
  } catch {
    return '0 B';
  }
  const size = stats.size;

  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Write session content to file
 * @param {string} sessionPath - Full path to session file
 * @param {string} content - Markdown content to write
 * @returns {boolean} Success status
 */
function writeSessionContent(sessionPath, content) {
  try {
    fs.writeFileSync(sessionPath, content, 'utf8');
    return true;
  } catch (err) {
    log(`[SessionManager] Error writing session: ${err.message}`);
    return false;
  }
}

/**
 * Append content to a session
 * @param {string} sessionPath - Full path to session file
 * @param {string} content - Content to append
 * @returns {boolean} Success status
 */
function appendSessionContent(sessionPath, content) {
  try {
    fs.appendFileSync(sessionPath, content, 'utf8');
    return true;
  } catch (err) {
    log(`[SessionManager] Error appending to session: ${err.message}`);
    return false;
  }
}

/**
 * Delete a session file
 * @param {string} sessionPath - Full path to session file
 * @returns {boolean} Success status
 */
function deleteSession(sessionPath) {
  try {
    if (fs.existsSync(sessionPath)) {
      fs.unlinkSync(sessionPath);
      return true;
    }
    return false;
  } catch (err) {
    log(`[SessionManager] Error deleting session: ${err.message}`);
    return false;
  }
}

/**
 * Check if a session exists
 * @param {string} sessionPath - Full path to session file
 * @returns {boolean} True if session exists
 */
function sessionExists(sessionPath) {
  try {
    return fs.statSync(sessionPath).isFile();
  } catch {
    return false;
  }
}

module.exports = {
  parseSessionFilename,
  getSessionPath,
  getSessionContent,
  parseSessionMetadata,
  getSessionStats,
  getSessionTitle,
  getSessionSize,
  getAllSessions,
  getSessionById,
  writeSessionContent,
  appendSessionContent,
  deleteSession,
  sessionExists
};
