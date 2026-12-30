'use strict';

const { heredocAt } = require('./shell-split');

/** @returns {{ body: string, endIndex: number }} */
function readBacktickSubstitution(source, startIndex, inDouble = false) {
  let body = '';
  let endIndex = startIndex + 1;
  while (endIndex < source.length) {
    const inner = source[endIndex];
    if (inner === '\\') {
      const escaped = source[endIndex + 1];
      if (escaped === undefined) {
        body = `${body}\\`;
        endIndex += 1;
        continue;
      }
      const unescape = escaped === '$' || escaped === '`' || escaped === '\\' || (inDouble && escaped === '"');
      body = unescape ? `${body}${escaped}` : `${body}\\${escaped}`;
      endIndex += 2;
      continue;
    }
    if (inner === '`') break;
    body = `${body}${inner}`;
    endIndex += 1;
  }
  return { body, endIndex };
}

/** @returns {{ body: string, endIndex: number }} */
function readDollarSubstitution(source, startIndex) {
  const { body, end } = readSubshellBody(source, startIndex + 2);
  return { body, endIndex: end };
}

/**
 * Iterate over command-substitution bodies, followed by nested bodies.
 * Quote characters in an unquoted heredoc are literal only at the outer level;
 * substitutions still use normal shell quote semantics internally.
 *
 * @param {string} input
 * @param {{ literalOuterQuotes?: boolean }} [options]
 * @returns {Generator<string>}
 */
function* iterateCommandSubstitutions(input, options = {}) {
  const source = String(input || '');
  const literalOuterQuotes = options.literalOuterQuotes === true;
  let quotes = { inSingle: false, inDouble: false, ansiC: false };
  let parameters = [];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\' && escapesActive(quotes)) {
      i += 1;
      continue;
    }
    if (!literalOuterQuotes) {
      const toggled = toggleQuote(source, i, quotes);
      if (toggled) {
        quotes = toggled;
        continue;
      }
    }
    if (quotes.inSingle) continue;
    if (substitutionIsLiteral(source, i)) {
      i = commentEnd(source, i);
      continue;
    }
    const parameter = parameterStep(source, i, quotes, parameters);
    parameters = parameter.parameters;
    if (parameter.skip) {
      i += 1;
      continue;
    }
    if (!literalOuterQuotes && !quotes.inDouble && startsComment(source, i, parameters)) {
      i = commentEnd(source, i);
      continue;
    }
    const span = ch === '`' ? readBacktickSubstitution(source, i, quotes.inDouble) : null;
    const substitution = ch === '$' && source[i + 1] === '(' ? readDollarSubstitution(source, i) : span;
    if (!substitution) continue;
    i = substitution.endIndex;
    if (!substitution.body.trim()) continue;
    yield substitution.body;
    yield* iterateCommandSubstitutions(substitution.body);
  }
}

/**
 * Extract executable command-substitution bodies from a shell line.
 *
 * @param {string} input
 * @param {{ literalOuterQuotes?: boolean }} [options]
 * @returns {string[]}
 */
function extractCommandSubstitutions(input, options = {}) {
  return [...iterateCommandSubstitutions(input, options)];
}

// --- Shared span readers ------------------------------------------------------
// The group extractors below all need the same quote-aware skipping of
// `$(...)`, backtick and `(...)` spans. Each reader takes the index of the
// first character inside the span and returns where scanning should resume.

function parenDelta(ch) {
  if (ch === '(') return 1;
  if (ch === ')') return -1;
  return 0;
}

// `$'...'` (ANSI-C quoting) opens only on a standalone unescaped `$`: even runs
// like `$$` expand to the PID (so `$$'...'` is a plain single-quoted string),
// and an odd run of backslashes before the `$` run escapes its leading `$`.
function opensAnsiC(source, i) {
  let dollars = 0;
  while (source[i - 1 - dollars] === '$') dollars += 1;
  if (dollars === 0) return false;
  let backslashes = 0;
  while (source[i - 1 - dollars - backslashes] === '\\') backslashes += 1;
  return (dollars - (backslashes % 2)) % 2 === 1;
}

// Backslash escapes apply outside single quotes and inside `$'...'`.
function escapesActive(quotes) {
  return !quotes.inSingle || quotes.ansiC;
}

function isEscaped(source, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i--) count += 1;
  return count % 2 === 1;
}

function hasCommentBoundary(source, index) {
  let before = index - 1;
  while (before >= 1 && source[before] === '\n' && source[before - 1] === '\\' && !isEscaped(source, before - 1)) {
    before -= 2;
  }
  return before < 0 || (/[ \t\n;&|(]/.test(source[before]) && !isEscaped(source, before));
}

function parameterStep(source, index, quotes, parameters) {
  if (source[index] === '$' && source[index + 1] === '{') {
    return { parameters: [...parameters, { inDouble: quotes.inDouble }], skip: 1 };
  }
  const top = parameters[parameters.length - 1];
  if (source[index] === '}' && top && (!quotes.inDouble || top.inDouble)) {
    return { parameters: parameters.slice(0, -1), skip: 0 };
  }
  return { parameters, skip: 0 };
}

function heredocOpeners(source, start, end) {
  const openers = [];
  let quotes = { inSingle: false, inDouble: false, ansiC: false };
  let parameters = [];
  for (let i = start; i < end; i++) {
    const ch = source[i];
    if (ch === '\\' && escapesActive(quotes)) {
      i += 1;
      continue;
    }
    const toggled = toggleQuote(source, i, quotes);
    if (toggled) {
      quotes = toggled;
      continue;
    }
    if (quotes.inSingle) continue;
    const parameter = parameterStep(source, i, quotes, parameters);
    parameters = parameter.parameters;
    if (parameter.skip) {
      i += 1;
      continue;
    }
    if (!quotes.inDouble && ch === '#' && parameters.length === 0 && hasCommentBoundary(source, i)) break;
    if (!quotes.inDouble && ch === '<' && source[i + 1] === '<') {
      const heredoc = heredocAt(source, i);
      if (heredoc) {
        openers.push(heredoc);
        i += heredoc.text.length - 1;
      }
    }
  }
  return openers;
}

function heredocBodyAt(source, index) {
  if (!source.includes('\n') || source.lastIndexOf('<<', index) === -1) return null;
  let pending = [];
  let inBody = false;
  let start = 0;
  while (start < index) {
    const newline = source.indexOf('\n', start);
    const end = newline === -1 ? source.length : newline;
    if (inBody && pending.length > 0) {
      const heredoc = pending[0];
      const line = source.slice(start, end);
      if ((heredoc.stripTabs ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) {
        pending.shift();
        if (pending.length === 0) inBody = false;
      }
    } else if (!inBody) {
      pending = heredocOpeners(source, start, end);
    }
    if (newline === -1) break;
    if (pending.length > 0) inBody = true;
    start = newline + 1;
  }
  return inBody ? pending[0] : null;
}

function startsComment(source, index, parameters) {
  if (source[index] !== '#' || parameters.length > 0 || !hasCommentBoundary(source, index)) return false;
  return !heredocBodyAt(source, index);
}

function substitutionIsLiteral(source, index) {
  if (source[index] !== '$' && source[index] !== '`') return false;
  const heredoc = heredocBodyAt(source, index);
  return Boolean(heredoc && !heredoc.expands);
}

function commentEnd(source, index) {
  const newline = source.indexOf('\n', index);
  return newline === -1 ? source.length : newline;
}

/**
 * Quote state after the quote character at `source[i]`, as a new object, or
 * null when it neither opens nor closes a quote. Callers consume escapes
 * first, so a quote after a backslash here still closes (`'C:\'`, `"C:\\"`),
 * while `\'` inside `$'...'` is consumed before it can close the string.
 */
function toggleQuote(source, i, quotes) {
  const ch = source[i];
  if (ch === "'" && !quotes.inDouble) {
    const inSingle = !quotes.inSingle;
    return { ...quotes, inSingle, ansiC: inSingle && opensAnsiC(source, i) };
  }
  if (ch === '"' && !quotes.inSingle) {
    return { ...quotes, inDouble: !quotes.inDouble };
  }
  return null;
}

/**
 * Index just past a `$(...)` or backtick command-substitution span starting at
 * `source[i]`, or -1 when `source[i]` does not open one. Both forms start a
 * fresh quote context even when nested inside double quotes.
 */
function findSubstitutionSpanEnd(source, i) {
  const ch = source[i];
  if (ch === '$' && source[i + 1] === '(') return findParenSpanEnd(source, i + 2);
  if (ch === '`') return Math.min(findBacktickEnd(source, i + 1) + 1, source.length);
  return -1;
}

/**
 * Index just past the `)` that closes a paren span whose first inner character
 * is at `start`, honoring quotes, escapes, and nested substitutions iteratively
 * so deep `$()` nesting cannot overflow the JS call stack.
 */
function findParenSpanEnd(source, start) {
  const stack = [{ quotes: { inSingle: false, inDouble: false, ansiC: false }, parameters: [], depth: 1 }];
  let i = start;
  while (i < source.length && stack.length > 0) {
    const topIndex = stack.length - 1;
    const frame = stack[topIndex];
    const inner = source[i];
    if (inner === '\\' && escapesActive(frame.quotes)) {
      i = Math.min(i + 2, source.length);
      continue;
    }
    const toggled = toggleQuote(source, i, frame.quotes);
    if (toggled) {
      stack[topIndex] = { ...frame, quotes: toggled };
    } else if (!frame.quotes.inSingle) {
      if (substitutionIsLiteral(source, i)) {
        i = commentEnd(source, i);
        continue;
      }
      const parameter = parameterStep(source, i, frame.quotes, frame.parameters);
      if (parameter.parameters !== frame.parameters) stack[topIndex] = { ...frame, parameters: parameter.parameters };
      if (parameter.skip) {
        i += 2;
        continue;
      }
      if (!frame.quotes.inDouble && startsComment(source, i, frame.parameters)) {
        i = commentEnd(source, i);
        continue;
      }
      if (inner === '$' && source[i + 1] === '(') {
        stack.push({ quotes: { inSingle: false, inDouble: false, ansiC: false }, parameters: [], depth: 1 });
        i += 2;
        continue;
      }
      if (inner === '`') {
        i = Math.min(findBacktickEnd(source, i + 1) + 1, source.length);
        continue;
      }
      if (!frame.quotes.inDouble) {
        const nextDepth = frame.depth + parenDelta(inner);
        if (nextDepth === 0) stack.pop();
        else if (nextDepth !== frame.depth) stack[topIndex] = { ...frame, depth: nextDepth };
      }
    }
    i += 1;
  }
  return i;
}

/**
 * Index of the backtick that closes a span whose first inner character is at
 * `start`, or `source.length` when the span is unterminated.
 */
function findBacktickEnd(source, start) {
  let i = start;
  while (i < source.length && source[i] !== '`') {
    if (source[i] === '\\' && i + 1 < source.length) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return i;
}

/**
 * Top-level scan step shared by the group extractors: escapes, quote state,
 * `$(...)` and backtick spans. Returns the quote state after `source[i]` and
 * `skipped`, the last index consumed so a `for` loop's `i++` resumes after it,
 * or -1 when the caller must inspect `source[i]`.
 */
function skipOuterSpan(source, i, quotes, parameters) {
  const ch = source[i];
  if (ch === '\\' && escapesActive(quotes)) return { skipped: i + 1, quotes, parameters };
  const toggled = toggleQuote(source, i, quotes);
  if (toggled) return { skipped: i, quotes: toggled, parameters };
  if (quotes.inSingle) return { skipped: i, quotes, parameters };
  const parameter = parameterStep(source, i, quotes, parameters);
  if (parameter.skip) return { skipped: i + 1, quotes, parameters: parameter.parameters };
  parameters = parameter.parameters;
  if (!quotes.inDouble && startsComment(source, i, parameters)) return { skipped: commentEnd(source, i) - 1, quotes, parameters };
  const subEnd = findSubstitutionSpanEnd(source, i);
  if (subEnd !== -1) return { skipped: subEnd - 1, quotes, parameters };
  if (quotes.inDouble) return { skipped: i, quotes, parameters };
  return { skipped: -1, quotes, parameters };
}

/**
 * Read a `(...)` subshell or `$(...)` body starting just inside the opening
 * paren. Returns the body text and the index of the closing paren (or where
 * input ran out).
 */
function readSubshellBody(source, start) {
  let quotes = { inSingle: false, inDouble: false, ansiC: false };
  let parameters = [];
  let depth = 1;
  let body = '';
  let i = start;
  while (i < source.length && depth > 0) {
    const inner = source[i];
    if (inner === '\\' && escapesActive(quotes)) {
      // Keep the escape and its operand together; a trailing backslash at the
      // end of an unterminated span is appended once and the scan stops.
      body += source.slice(i, i + 2);
      i = Math.min(i + 2, source.length);
      continue;
    }
    const toggled = toggleQuote(source, i, quotes);
    if (toggled) {
      quotes = toggled;
    } else if (!quotes.inSingle) {
      if (substitutionIsLiteral(source, i)) {
        const end = commentEnd(source, i);
        body += source.slice(i, end);
        i = end;
        continue;
      }
      const parameter = parameterStep(source, i, quotes, parameters);
      parameters = parameter.parameters;
      if (parameter.skip) {
        body += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (!quotes.inDouble && startsComment(source, i, parameters)) {
        const end = commentEnd(source, i);
        body += source.slice(i, end);
        i = end;
        continue;
      }
      const spanEnd = findSubstitutionSpanEnd(source, i);
      if (spanEnd !== -1) {
        body += source.slice(i, spanEnd);
        i = spanEnd;
        continue;
      }
      if (!quotes.inDouble) {
        depth += parenDelta(inner);
        if (depth === 0) break;
      }
    }
    body += inner;
    i += 1;
  }
  return { body, end: i };
}

/**
 * Extract bodies of plain `(...)` subshell groups.
 *
 * Bash treats `(npm run dev)` as a subshell that executes its contents, but
 * the regex-light segment splitters used by our PreToolUse hooks don't peer
 * inside those parens. This helper finds top-level `(...)` groups (skipping
 * `$(...)` command substitutions and backticks, which `extractCommandSubstitutions`
 * already covers) and returns each body, recursing for nested groups.
 *
 * Quote semantics:
 * - Single quotes are literal: `'( ... )'` is a string, not a subshell.
 * - Double quotes are literal *for parens*: `"( ... )"` is a string too —
 *   bash only honors `$( )` inside double quotes, not bare `( )`.
 *
 * @param {string} input
 * @returns {string[]}
 */
function extractSubshellGroups(input) {
  const source = String(input || '');
  const groups = [];
  let quotes = { inSingle: false, inDouble: false, ansiC: false };
  let parameters = [];

  for (let i = 0; i < source.length; i++) {
    const step = skipOuterSpan(source, i, quotes, parameters);
    quotes = step.quotes;
    parameters = step.parameters;
    if (step.skipped !== -1) {
      i = step.skipped;
      continue;
    }
    if (source[i] !== '(') continue;
    const { body, end } = readSubshellBody(source, i + 1);
    i = end;
    if (body.trim()) {
      groups.push(body);
      groups.push(...extractSubshellGroups(body));
    }
  }

  return groups;
}

/**
 * Inside a brace body, `$(...)`, backtick and `(...)` spans are copied through
 * verbatim so a `}` inside them cannot close the group. Returns the index just
 * past the span, or -1 when `source[i]` does not open one.
 */
function findNestedSpanEnd(source, i) {
  const subEnd = findSubstitutionSpanEnd(source, i);
  if (subEnd !== -1) return subEnd;
  if (source[i] === '(') return findParenSpanEnd(source, i + 1);
  return -1;
}

// `{` is a reserved word only when followed by whitespace and preceded by the
// line start, whitespace, or a shell operator (`;`, `|`, `&`, `(`).
function opensBraceGroup(source, i) {
  if (source[i] !== '{' || !/\s/.test(source[i + 1] || '')) return false;
  return i === 0 || /[\s;|&(]/.test(source[i - 1]);
}

// Inside a brace body, nested `{` opens a sub-group only after a delimiter and
// before whitespace, and `}` closes a group only after `;` or whitespace.
function braceDepthDelta(source, i) {
  const inner = source[i];
  const prev = source[i - 1];
  if (inner === '{' && /\s/.test(source[i + 1] || '') && /[\s;|&(]/.test(prev)) return 1;
  if (inner === '}' && (prev === ';' || /\s/.test(prev))) return -1;
  return 0;
}

/**
 * Read a `{ ...; }` brace body starting just after the opening brace. Returns
 * the body text and the index of the closing brace (or where input ran out).
 */
function readBraceBody(source, start) {
  let quotes = { inSingle: false, inDouble: false, ansiC: false };
  let parameters = [];
  let depth = 1;
  let body = '';
  let i = start;
  while (i < source.length && depth > 0) {
    const inner = source[i];
    if (inner === '\\' && escapesActive(quotes)) {
      body += source.slice(i, i + 2);
      i = Math.min(i + 2, source.length);
      continue;
    }
    const toggled = toggleQuote(source, i, quotes);
    if (toggled) quotes = toggled;
    if (toggled || quotes.inSingle) {
      body += inner;
      i += 1;
      continue;
    }
    const parameter = parameterStep(source, i, quotes, parameters);
    parameters = parameter.parameters;
    if (parameter.skip) {
      body += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (!quotes.inDouble && startsComment(source, i, parameters)) {
      const end = commentEnd(source, i);
      body += source.slice(i, end);
      i = end;
      continue;
    }
    const spanEnd = quotes.inDouble ? findSubstitutionSpanEnd(source, i) : findNestedSpanEnd(source, i);
    if (spanEnd !== -1) {
      body += source.slice(i, spanEnd);
      i = spanEnd;
      continue;
    }
    if (!quotes.inDouble) {
      depth += braceDepthDelta(source, i);
      if (depth === 0) break;
    }
    body += inner;
    i += 1;
  }
  return { body, end: i };
}

/**
 * Extract bodies of `{ ...; }` brace groups.
 *
 * Bash brace groups run their body in the *current* shell (unlike `(...)`,
 * which forks a subshell). Both forms group multiple commands, so for the
 * purposes of destructive-bash and dev-server detection they are equivalent:
 * a `rm -rf` or `npm run dev` inside `{ ...; }` still executes.
 *
 * Recognition rules match bash's own reserved-word semantics:
 * - `{` is a reserved word only when followed by whitespace and preceded by
 *   the line start, whitespace, or a shell operator (`;`, `|`, `&`, `(`).
 *   So `{npm run dev}` is NOT a brace group (single token starting with `{`).
 * - `}` closes the group only when preceded by `;` or whitespace.
 *   So `foo}` inside the body is not a closing brace.
 * - Single quotes are literal; double quotes are also literal for `{`/`}`.
 * - `$(...)`, backticks, and plain `(...)` spans are skipped so we don't
 *   double-extract bodies the sibling extractors already cover.
 *
 * @param {string} input
 * @returns {string[]}
 */
function extractBraceGroups(input) {
  const source = String(input || '');
  const groups = [];
  let quotes = { inSingle: false, inDouble: false, ansiC: false };
  let parameters = [];

  for (let i = 0; i < source.length; i++) {
    const step = skipOuterSpan(source, i, quotes, parameters);
    quotes = step.quotes;
    parameters = step.parameters;
    if (step.skipped !== -1) {
      i = step.skipped;
      continue;
    }
    if (source[i] === '(') {
      i = findParenSpanEnd(source, i + 1) - 1;
      continue;
    }
    if (!opensBraceGroup(source, i)) continue;
    const { body, end } = readBraceBody(source, i + 1);
    i = end;
    if (body.trim()) {
      groups.push(body);
      groups.push(...extractBraceGroups(body));
    }
  }

  return groups;
}

module.exports = { extractCommandSubstitutions, extractSubshellGroups, extractBraceGroups };
