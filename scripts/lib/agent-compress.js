'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeAgentTools } = require('./agent-tools');

/**
 * Strip the quotes around a single YAML scalar.
 *
 * Quoting the whole value and quoting each part look identical to a plain
 * startsWith/endsWith check, so `'Read', 'Grep'` and `"a" and "b"` keep their
 * quotes: their items need them. YAML single quotes escape only by doubling,
 * which is why a trailing backslash does not escape the closing quote, and the
 * whitespace inside a quoted scalar is part of the value.
 */
function stripYamlQuotes(value) {
  if (value.length < 2) return value;
  const quote = value[0];
  if ((quote !== '"' && quote !== "'") || value[value.length - 1] !== quote) return value;
  const inner = value.slice(1, -1);

  if (quote === "'") {
    // YAML escapes a single quote by doubling it, so `'Don''t'` is one scalar
    // and decodes to `Don't`; any other lone quote means several quoted parts.
    if (inner.replace(/''/g, '').includes("'")) return value;
    return inner.replace(/''/g, "'");
  }

  // A double-quoted scalar escapes its own quote with a backslash; any other
  // occurrence means the value holds several quoted parts.
  let index = inner.indexOf('"');
  while (index !== -1) {
    let backslashes = 0;
    for (let i = index - 1; i >= 0 && inner[i] === '\\'; i--) backslashes++;
    if (backslashes % 2 === 0) return value;
    index = inner.indexOf('"', index + 1);
  }
  return inner;
}

/** Decode the apostrophe a YAML single-quoted scalar doubles. */
function decodeDoubledApostrophes(value) {
  return value.replace(/''/g, "'");
}

/** True when the value is one single-quoted YAML scalar, the style that doubles apostrophes. */
function isSingleQuotedScalar(value) {
  if (value.length < 2 || value[0] !== "'" || value[value.length - 1] !== "'") return false;
  return !value.slice(1, -1).replace(/''/g, '').includes("'");
}

/**
 * Parse YAML frontmatter from a markdown string.
 * Returns { frontmatter: {}, body: string }.
 */
function parseFrontmatter(content) {
  // A file saved with a UTF-8 BOM still opens with `---`; without this the whole
  // frontmatter block is read as body and every field falls back to a default.
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!match) {
    return { frontmatter: {}, body: text };
  }

  const frontmatter = {};
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();

    // Handle JSON arrays (e.g. tools: ["Read", "Grep"])
    if (value.startsWith('[') && value.endsWith(']')) {
      try {
        value = JSON.parse(value);
      } catch {
        // keep as string
      }
    }

    // The tool splitter needs the doubled apostrophe intact: it tracks quotes to
    // find top-level commas, so a decoded one would open a quote that never
    // closes and swallow every tool after it. Items are decoded after the split.
    if (key === 'tools') {
      // YAML escaping belongs to the scalar's style, not to the character: only a
      // single-quoted tools scalar doubles its apostrophes, so only that style is
      // decoded. A plain or double-quoted argument keeps the bytes it was written
      // with.
      // YAML escaping belongs to the scalar's style: only a single-quoted tools
      // scalar doubles its apostrophes, so only that style is unwrapped and
      // decoded. Items keep their own quotes through the split.
      const singleQuoted = typeof value === 'string' && isSingleQuotedScalar(value);
      value = normalizeAgentTools(
        singleQuoted ? decodeDoubledApostrophes(value.slice(1, -1)) : value
      );
      frontmatter[key] = value;
      continue;
    }

    // Strip surrounding quotes, single or double: YAML treats both as quoting.
    if (typeof value === 'string') {
      value = stripYamlQuotes(value);
    }

    frontmatter[key] = value;
  }

  return { frontmatter, body: match[2] || '' };
}

// An unmatched run is literal. Index possible closers lazily, stopping
// at a paragraph break or fence so later examples cannot close a span.
function codeSpanTracker(text) {
  const lastRun = new Map();
  let boundary = 0;
  return (start, width) => {
    if (start >= boundary) {
      lastRun.clear();
      boundary = text.length;
      const runs = /`+|\n[^\S\n]*(?:\n|`{3,}(?!`)(?=[^`\n]*(?:\n|$))|~{3}|(?:=+|-+)[ \t]*(?=\r?\n|$)|[#|>]|(?:[-*+]|\d{1,9}[.)])(?:\s|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*(?=\r?\n|$))/g;
      runs.lastIndex = start + width;
      for (const match of text.matchAll(runs)) {
        if (match[0][0] === '\n') {
          boundary = match.index;
          break;
        }
        lastRun.set(match[0].length, match.index);
      }
    }
    return lastRun.get(width) > start;
  };
}

// A fence owns its entire info string. Inline code owns all characters
// through the closing run of the same length, including comment markers.
function scanLine(raw, lineStart, { inComment, ticks }, hasCloser) {
  let visible = '';
  for (let i = 0; i < raw.length;) {
    if (inComment) {
      const end = raw.indexOf('-->', i);
      if (end < 0) break;
      i = end + 3;
      inComment = false;
      continue;
    }
    if (!ticks && !visible && /^[`~]/.test(raw[i])) {
      const opener = /^(`{3,}|~{3,})/.exec(raw.slice(i));
      if (opener && (opener[0][0] !== '`' || !raw.includes('`', i + opener[0].length))) {
        return { visible: '', fence: opener[0], inComment, ticks };
      }
    }
    if (!ticks && raw.startsWith('<!--', i)) {
      inComment = true;
      i += 4;
    } else if (!ticks && raw[i] === '\\') {
      visible += raw.slice(i, i + 2);
      i += 2;
    } else if (raw[i] === '`') {
      const start = i;
      while (raw[i] === '`') i++;
      const width = i - start;
      if (!ticks && hasCloser(lineStart + start, width)) ticks = width;
      else if (width === ticks) ticks = 0;
      visible += raw.slice(start, i);
    } else if (!visible && /\s/.test(raw[i])) {
      i++;
    } else {
      visible += raw[i++];
    }
  }
  return { visible, fence: '', inComment, ticks };
}

const SETEXT = Symbol('setext underline');

function interruptsQuote(raw) {
  return /^(?:#{1,6}(?:\s|$)|`{3,}[^`]*$|~{3,}|<!--|(?:[-*+]|\d{1,9}[.)])(?:\s|$)|([-*_])(?:[ \t]*\1){2,}$)/.test(raw);
}

function* visibleLines(body) {
  let quoted = false;
  let state = { fence: '', inComment: false, ticks: 0 };
  const hasCloser = codeSpanTracker(body);
  for (const { 0: line, index } of body.matchAll(/[^\n]*(?:\n|$)/g)) {
    const raw = line.trim();
    if (state.fence) {
      if (raw.startsWith(state.fence) && /^(`+|~+)$/.test(raw)) state = { ...state, fence: '' };
      continue;
    }
    if (!raw) {
      quoted = false;
      state = { ...state, ticks: 0 };
      if (!state.inComment) yield '';
      continue;
    }

    if (!state.inComment && raw.startsWith('>')) {
      quoted = raw.slice(1).trim().length > 0;
      state = { ...state, ticks: 0 };
      yield '';
      continue;
    }
    if (quoted && !interruptsQuote(raw)) continue;
    quoted = false;

    // Block syntax belongs to the source line, before inline comments disappear.
    if (!state.inComment && /^(?:=+|-+)$/.test(raw)) {
      state = { ...state, ticks: 0 };
      yield SETEXT;
      continue;
    }
    const lineStart = index + line.indexOf(raw);
    if (!state.ticks && !state.inComment && raw.startsWith('<!--')) yield '';
    state = scanLine(raw, lineStart, state, hasCloser);
    if (state.fence) yield '';
    if (state.visible) yield state.visible.trim();
  }
}

// Track matching delimiter runs outside code. A wildcard or unmatched
// run is literal text and must not turn a dot into a sentence boundary.
function sentenceMarkers(text) {
  const hasCloser = codeSpanTracker(text);
  const spans = [];
  const open = new Set();
  const closers = new Set();
  let ticks = 0;
  const delimiters = /`+|\\+|[*]+|_+/g;
  let match;
  while ((match = delimiters.exec(text)) !== null) {
    const token = match[0];
    const i = match.index;
    if (token[0] === '`') {
      if (!ticks && hasCloser(i, token.length)) {
        ticks = token.length;
        spans.push([i]);
      } else if (ticks === token.length) {
        spans[spans.length - 1].push(i);
        ticks = 0;
      }
    } else if (!ticks && token[0] === '\\') {
      if (token.length % 2) delimiters.lastIndex++;
    } else if (!ticks) {
      const before = text[i - 1] || ' ';
      const after = text[i + token.length] || ' ';
      const boundaryAfter = /[\s\p{P}\p{S}]/u.test(after);
      const canClose = /\S/.test(before) &&
        (boundaryAfter || (token[0] === '*' && !/[\p{P}\p{S}]/u.test(before)));
      if (open.has(token) && canClose) {
        closers.add(i);
        open.delete(token);
      } else if (/[\s([{“"']/.test(before) && /\S/.test(after)) {
        open.add(token);
      }
    }
  }
  return { closers, spans };
}

function firstProse(body) {
  const current = [];
  for (const trimmed of visibleLines(body)) {
    if (trimmed === SETEXT) {
      current.length = 0;
      continue;
    }
    if (
      trimmed.startsWith('>') ||
      !trimmed ||
      trimmed.startsWith('#') ||
      /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/.test(trimmed) ||
      /^(?:-(?:\s*-){2,}|\*(?:\s*\*){2,}|_(?:\s*_){2,})$/.test(trimmed) ||
      trimmed.startsWith('|')
    ) {
      if (current.length) break;
      continue;
    }
    current.push(trimmed);
  }
  return current.join(' ');
}

/**
 * Extract the first meaningful paragraph from agent body as a summary.
 * Skips headings, list items, code blocks, and table rows.
 */
function extractSummary(body, maxSentences = 1) {
  const firstParagraph = firstProse(body);
  if (!firstParagraph) return '';

  // Only break at token boundaries so .NET, Vue.js and URLs stay intact.
  const sentences = [];
  let span = 0;
  const { closers, spans } = sentenceMarkers(firstParagraph);
  let start = 0;
  for (const match of firstParagraph.matchAll(/[.!?]["'’”)\]]*(\*+|_+)?(?=\s|$)|[。！？]+[”’」』]*(\*+|_+)?/gu)) {
    while (span < spans.length && spans[span][1] < match.index) span++;
    if (span < spans.length && spans[span][0] < match.index) continue;
    let end = match.index + match[0].length;
    if (match[2] && !closers.has(end - match[2].length)) end -= match[2].length;
    if (match[1] && !closers.has(end - match[1].length)) continue;
    sentences.push(firstParagraph.slice(start, end).trim());
    if (sentences.length === maxSentences) return sentences.join(' ');
    start = end;
  }
  const tail = firstParagraph.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences.slice(0, maxSentences).join(' ');
}

/**
 * Load and parse a single agent file.
 */
function loadAgent(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const { frontmatter, body } = parseFrontmatter(content);
  const fileName = path.basename(filePath, '.md');

  return {
    fileName,
    name: frontmatter.name || fileName,
    description: frontmatter.description || '',
    tools: Array.isArray(frontmatter.tools) ? frontmatter.tools : [],
    model: frontmatter.model || 'sonnet',
    body,
    byteSize: Buffer.byteLength(content, 'utf8'),
  };
}

/**
 * Load all agents from a directory.
 */
function loadAgents(agentsDir) {
  if (!fs.existsSync(agentsDir)) return [];

  return fs.readdirSync(agentsDir)
    .filter(f => f.endsWith('.md'))
    .sort()
    .map(f => loadAgent(path.join(agentsDir, f)));
}

/**
 * Compress an agent to catalog entry (metadata only).
 */
function compressToCatalog(agent) {
  return {
    name: agent.name,
    description: agent.description,
    tools: agent.tools,
    model: agent.model,
  };
}

/**
 * Compress an agent to summary entry (metadata + first paragraph).
 */
function compressToSummary(agent) {
  return {
    ...compressToCatalog(agent),
    summary: extractSummary(agent.body),
  };
}

const allowedModes = ['catalog', 'summary', 'full'];

/**
 * Build a compressed catalog from a directory of agents.
 *
 * Modes:
 *  - 'catalog': name, description, tools, model only (~2-3k tokens for 27 agents)
 *  - 'summary': catalog + first paragraph summary (~4-5k tokens)
 *  - 'full':    no compression, full body included
 *
 * Returns { agents: [], stats: { totalAgents, originalBytes, compressedBytes, compressedTokenEstimate, mode } }
 */
function buildAgentCatalog(agentsDir, options = {}) {
  const mode = options.mode || 'catalog';

  if (!allowedModes.includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Allowed modes: ${allowedModes.join(', ')}`);
  }

  const filter = options.filter || null;

  let agents = loadAgents(agentsDir);

  if (typeof filter === 'function') {
    agents = agents.filter(filter);
  }

  const originalBytes = agents.reduce((sum, a) => sum + a.byteSize, 0);

  let compressed;
  if (mode === 'catalog') {
    compressed = agents.map(compressToCatalog);
  } else if (mode === 'summary') {
    compressed = agents.map(compressToSummary);
  } else {
    compressed = agents.map(a => ({
      name: a.name,
      description: a.description,
      tools: a.tools,
      model: a.model,
      body: a.body,
    }));
  }

  const compressedJson = JSON.stringify(compressed);
  // Rough token estimate: ~4 chars per token for English text
  const compressedTokenEstimate = Math.ceil(compressedJson.length / 4);

  return {
    agents: compressed,
    stats: {
      totalAgents: agents.length,
      originalBytes,
      compressedBytes: Buffer.byteLength(compressedJson, 'utf8'),
      compressedTokenEstimate,
      mode,
    },
  };
}

/**
 * Lazy-load a single agent's full content by name.
 * Returns null if not found.
 */
function lazyLoadAgent(agentsDir, agentName) {
  // Validate agentName: only allow alphanumeric, hyphen, underscore
  if (!/^[\w-]+$/.test(agentName)) {
    return null;
  }

  const filePath = path.resolve(agentsDir, `${agentName}.md`);

  // Verify the resolved path is still within agentsDir
  const resolvedAgentsDir = path.resolve(agentsDir);
  if (!filePath.startsWith(resolvedAgentsDir + path.sep)) {
    return null;
  }

  if (!fs.existsSync(filePath)) return null;
  return loadAgent(filePath);
}

module.exports = {
  buildAgentCatalog,
  compressToCatalog,
  compressToSummary,
  extractSummary,
  lazyLoadAgent,
  loadAgent,
  loadAgents,
  parseFrontmatter,
};
