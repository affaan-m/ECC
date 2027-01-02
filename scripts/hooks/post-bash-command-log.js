#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_STDIN = 1024 * 1024;
let raw = '';

const MODE_CONFIG = {
  audit: {
    fileName: 'bash-commands.log',
    format: command => `[${new Date().toISOString()}] ${command}`,
  },
  cost: {
    fileName: 'cost-tracker.log',
    format: command => `[${new Date().toISOString()}] tool=Bash command=${command}`,
  },
};

// A JWT header is base64url JSON, so it starts with `ey` (`{"`, `{ `) or
// `ew` (`{` followed by a newline or tab). The common `eyJ` form is always
// redacted; other headers must decode to an object with an `alg` field.
function isJwtHeader(header) {
  if (header.startsWith('eyJ')) return true;
  try {
    const decoded = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    return Boolean(decoded && typeof decoded === 'object' && typeof decoded.alg === 'string');
  } catch {
    // Not a JWT header; keep the text.
    return false;
  }
}

// Constant-time prefilter: the second decoded byte of a JSON object header is
// whitespace or `"`. Rejects word prefixes such as `eyewear` without decoding
// the whole segment.
function mayBeJwtHeader(seg, j) {
  const bytes = Buffer.from(seg.slice(j, j + 4), 'base64url');
  return bytes.length >= 2 && (bytes[1] === 0x22 || bytes[1] === 0x20 || bytes[1] === 0x09 || bytes[1] === 0x0a || bytes[1] === 0x0d);
}

// Full header decodes allowed per segment; keeps adversarial `eyAg-eyAg-...`
// runs linear while still trying every realistic candidate.
const MAX_HEADER_DECODES = 8;

// Index of the first JWT header in `seg`, starting at its beginning or after a
// `-` or `_`, or -1. A candidate that fails validation (e.g. `eyewear` in
// `eyewear_session_<JWT>`) does not stop the scan. Once the decode budget is
// spent, the next candidate that passes the prefilter is treated as a header
// (fail closed), so padding a JWT with decoy candidates cannot hide it.
function findJwtHeader(seg) {
  let decodes = 0;
  for (let j = 0; j + 10 <= seg.length; j++) {
    if (!((j === 0 || seg[j - 1] === '-' || seg[j - 1] === '_') && seg[j] === 'e' && (seg[j + 1] === 'y' || seg[j + 1] === 'w'))) continue;
    if (seg.startsWith('eyJ', j)) return j;
    if (!mayBeJwtHeader(seg, j)) continue;
    if (decodes >= MAX_HEADER_DECODES) return j;
    decodes++;
    if (isJwtHeader(seg.slice(j))) return j;
  }
  return -1;
}

// Redact JWTs inside one run of `[A-Za-z0-9_.-]` characters. A JWT may follow
// a word prefix joined by `-` or `_` (`session=jwt-<JWT>`, `session_<JWT>`), so
// each dot-separated segment is checked for a header starting at its beginning
// or after a `-` or `_`.
// Every segment is scanned once with a bounded number of decodes, keeping long
// `ey-ey-...` runs linear (a `\b`-anchored regex retries at each `-`).
function redactJwtsInChain(chain) {
  if (!chain.includes('.')) return chain;
  const segs = chain.split('.');
  const out = [];
  let i = 0;
  while (i < segs.length) {
    const seg = segs[i];
    if (i + 2 < segs.length && segs[i + 1].length > 0) {
      const start = findJwtHeader(seg);
      if (start >= 0) {
        out.push(`${seg.slice(0, start)}<REDACTED>`);
        i += 3;
        continue;
      }
    }
    out.push(seg);
    i++;
  }
  return out.join('.');
}

// A name that carries a credential word anywhere (`AWS_SECRET_ACCESS_KEY`,
// `NPM_TOKEN`, `ACCESS_TOKENS`, `--access-token`, `DB_PASSWD`, `--private_key`).
// `tokenizer` is not one.
const CREDENTIAL_WORD = /secret|token(?!iz)|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credentials?|auth\b|auth[_-]?config/i;
// A plain number after a limit such as `max_tokens` or `MAX_THINKING_TOKENS`
// is a token count, not a credential. Only names that matched CREDENTIAL_WORD
// get here, so once secret, API key and a single token are ruled out, as in
// `MAX_TOKENS_BOT_TOKEN`, the name has a plural `tokens`.
const USAGE_TOKEN_NAMES = /^(?:(?:prompt|completion|total|input|output|cached|reasoning)[_-]?tokens|--tokens)$/i;
function isTokenCount(name, value, assignment) {
  const unquoted = value.length > 1
    && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ? value.slice(1, -1)
    : value;
  if (!/^\d+$/.test(unquoted)) return false;
  if (USAGE_TOKEN_NAMES.test(name)) return true;
  if (/^tokens$/i.test(name)) return assignment.slice(name.length).trimStart().startsWith(':');
  return /max/i.test(name) && /tokens/i.test(name)
    && !/secret|api[_-]?key|access[_-]?key|private[_-]?key|token(?!s)|passw(?:or)?d|authorization|credentials?|auth\b|auth[_-]?config/i.test(name);
}
// A whole name and its separator. A name starts only where a run of name
// characters starts, so each run is scanned once and long commands stay linear.
// Shell word-splitting whitespace (POSIX blank + newline). Nonbreaking spaces
// (`\u00a0`) are NOT shell separators in bash, so using `[ \t\n]` prevents
// password tails after `\u00a0` from escaping redaction.
const ASSIGNMENT_KEY = /(?<![\w.-])([\w.-]+)(?:[ \t\n]*[:=][ \t\n]*|[ \t\n]+)/g;

function isQuoteStart(text, i) {
  return text[i] === '"' || text[i] === "'" || (text[i] === '$' && text[i + 1] === "'");
}

// Index just past the quoted fragment opening at `start`, or the end of the
// text when the quote is never closed.
function skipQuoted(text, start) {
  const ansi = text[start] === '$';
  const quote = ansi ? "'" : text[start];
  const escapes = ansi || quote === '"';
  let i = start + (ansi ? 2 : 1);
  while (i < text.length) {
    if (escapes && text[i] === '\\') i += 2;
    else if (text[i] === quote) return i + 1;
    else i++;
  }
  return text.length;
}

// End of the shell word starting at `start`. Bash joins adjacent fragments,
// so `'prefix-'suffix`, `a"b c"` and `first\ second` are each one value.
function wordEnd(text, start) {
  let i = start;
  const delimiters = [];
  while (i < text.length) {
    if (isQuoteStart(text, i)) i = skipQuoted(text, i);
    else if (text[i] === '\\') i += 2;
    else if (text[i] === '(') { delimiters.push(')'); i++; }
    else if (text[i] === '{' && text[i - 1] === '$') { delimiters.push('}'); i++; }
    else if (delimiters.length > 0 && text[i] === delimiters[delimiters.length - 1]) { delimiters.pop(); i++; }
    else if (delimiters.length === 0 && (/[ \t\n]/.test(text[i]) || /[;|&]/.test(text[i]))) break;
    else i++;
  }
  return Math.min(i, text.length);
}

// End of a literal data value inside a confirmed heredoc body: consumes an
// unquoted value through the line boundary (preserving shell operators and
// spaces inside data like `password=correct horse battery staple`), while
// keeping quoted-value scanning clamped to the same body line.
function dataValueEnd(text, start, bodyEnd = text.length) {
  const limit = Math.min(bodyEnd, text.length);
  let i = start;
  let quote = null;
  let escapes = false;
  while (i < limit) {
    if (quote === null) {
      if (text[i] === '\\' && text[i + 1] === '\n') { i += 2; continue; }
      if (text[i] === '\\' && text[i + 1] === '\r' && text[i + 2] === '\n') { i += 3; continue; }
      if (text[i] === '\n') break;
      if (isQuoteStart(text, i)) {
        const ansi = text[i] === '$';
        quote = ansi ? "'" : text[i];
        escapes = ansi || quote === '"';
        i += ansi ? 2 : 1;
        continue;
      }
      i++;
    } else if (escapes && text[i] === '\\' && i + 1 < limit) {
      i += 2;
    } else {
      if (text[i] === quote) quote = null;
      i++;
    }
  }
  while (i > start && (text[i - 1] === '\n' || text[i - 1] === '\r')) i--;
  return Math.min(i, limit);
}

function decodeAnsiCHeredocFragment(raw, start) {
  const simple = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  let out = '';
  let i = start + 2;
  while (i < raw.length) {
    if (raw[i] === "'") return { value: out, end: i };
    if (raw[i] !== '\\') { out += raw[i++]; continue; }
    const escape = raw[i + 1];
    if (escape === undefined) { out += '\\'; i++; continue; }
    const widths = { x: 2, u: 4, U: 8 };
    if (widths[escape]) {
      const digits = raw.slice(i + 2, i + 2 + widths[escape]);
      const hex = (escape === 'x' ? /^[\da-f]{1,2}/i : new RegExp(`^[\\da-f]{${widths[escape]}}`, 'i')).exec(digits);
      if (hex) {
        const point = parseInt(hex[0], 16);
        out += point <= 0x10ffff ? String.fromCodePoint(point) : raw.slice(i, i + 2 + hex[0].length);
        i += 2 + hex[0].length;
        continue;
      }
    }
    if (/^[0-7]$/.test(escape)) {
      const octal = /^[0-7]{1,3}/.exec(raw.slice(i + 1))[0];
      out += String.fromCharCode(parseInt(octal, 8));
      i += 1 + octal.length;
      continue;
    }
    if (simple[escape] !== undefined) out += simple[escape];
    else if (escape === '\\' || escape === "'" || escape === '"' || escape === '?') out += escape;
    else out += `\\${escape}`;
    i += 2;
  }
  return { value: out, end: raw.length };
}

// Unquote a bash heredoc delimiter, preserving literal backslashes inside
// single quotes and decoding ANSI-C escapes only in $'...' fragments.
function unquoteHeredocDelim(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '$' && raw[i + 1] === "'") {
      const fragment = decodeAnsiCHeredocFragment(raw, i);
      out += fragment.value;
      i = fragment.end;
    } else if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) {
        out += raw.slice(i + 1);
        break;
      }
      out += raw.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      i++;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === '\\' && i + 1 < raw.length && /[$`"\\]/.test(raw[i + 1])) i++;
        out += raw[i++];
      }
    } else if (ch === '\\' && i + 1 < raw.length) {
      out += raw[++i];
    } else {
      out += ch;
    }
  }
  return out;
}

function isShellWordBreak(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n'
    || ch === ';' || ch === '|' || ch === '&' || ch === '<'
    || ch === '>' || ch === '(' || ch === ')';
}

function advanceHeredocRange(ranges, idx, pos) {
  while (idx < ranges.length && ranges[idx][1] <= pos) idx++;
  const inRange = idx < ranges.length && pos >= ranges[idx][0] && pos < ranges[idx][1];
  return { idx, range: inRange ? ranges[idx] : null };
}

function skipHeredocDelim(line, start) {
  let i = start;
  while (i < line.length && !isShellWordBreak(line[i])) {
    if (isQuoteStart(line, i)) i = skipQuoted(line, i);
    else i += line[i] === '\\' && i + 1 < line.length ? 2 : 1;
  }
  return i;
}

function scanHeredocHeaderLine(line, quote, pending, arithmeticDepth) {
  let i = 0;
  let lineContinued = false;
  let wordStart = true;
  while (i < line.length) {
    const ch = line[i];
    if (quote !== null) {
      if (quote !== "'" && ch === '\\') {
        if (i + 1 >= line.length) { lineContinued = true; break; }
        i += 2;
      } else {
        if (ch === (quote === '"' ? '"' : "'")) quote = null;
        i++;
      }
    } else if (ch === '\\') {
      if (i + 1 >= line.length) { lineContinued = true; break; }
      wordStart = false;
      i += 2;
    } else if (ch === '#' && wordStart) {
      break;
    } else if (isQuoteStart(line, i)) {
      quote = line[i] === '$' ? "$'" : line[i];
      wordStart = false;
      i += quote.length;
    } else if ((ch === '$' && line[i + 1] === '(' && line[i + 2] === '(')
      || (ch === '(' && line[i + 1] === '(' && wordStart)) {
      arithmeticDepth++;
      wordStart = false;
      i += ch === '$' ? 3 : 2;
    } else if (arithmeticDepth > 0) {
      if (ch === '(') arithmeticDepth++;
      else if (ch === ')') arithmeticDepth--;
      i++;
    } else if (ch === '<' && line[i + 1] === '<') {
      if (line[i + 2] === '<') { wordStart = true; i += 3; continue; }
      i += 2;
      const stripTabs = line[i] === '-';
      if (stripTabs) i++;
      while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
      const delimEnd = skipHeredocDelim(line, i);
      if (delimEnd > i) {
        const rawDelim = line.slice(i, delimEnd);
        pending.push({
          stripTabs,
          delim: unquoteHeredocDelim(rawDelim),
          quoted: /['"\\]/.test(rawDelim),
        });
      }
      wordStart = delimEnd < line.length ? isShellWordBreak(line[delimEnd]) : false;
      i = delimEnd;
    } else {
      wordStart = isShellWordBreak(ch);
      i++;
    }
  }
  return { quote, lineContinued, arithmeticDepth };
}

function hasUnquotedLineContinuation(line) {
  let backslashes = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

function findHeredocRanges(text) {
  const ranges = [];
  const pending = [];
  let pos = 0;
  let active = null;
  let bodyStart = -1;
  let quote = null;
  let continuedLine = '';
  let arithmeticDepth = 0;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const rawLine = text.slice(pos, nl < 0 ? text.length : nl);
    const line = active ? rawLine : rawLine.replace(/\r$/, '');
    if (active) {
      const segment = active.stripTabs ? line.replace(/^\t+/, '') : line;
      if (!active.quoted && hasUnquotedLineContinuation(segment)) {
        continuedLine = (continuedLine + segment.slice(0, -1)).slice(0, active.delim.length + 1);
      } else {
        const candidate = (continuedLine + segment).slice(0, active.delim.length + 1);
        continuedLine = '';
        if (candidate === active.delim) {
          ranges.push([bodyStart, pos]);
          active = pending.shift() || null;
          bodyStart = active ? (nl < 0 ? text.length : nl + 1) : -1;
        }
      }
    } else {
      const scanned = scanHeredocHeaderLine(line, quote, pending, arithmeticDepth);
      quote = scanned.quote;
      arithmeticDepth = scanned.arithmeticDepth;
      if (pending.length > 0 && nl >= 0 && quote === null && !scanned.lineContinued) {
        active = pending.shift();
        bodyStart = nl + 1;
        continuedLine = '';
      }
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  if (active && bodyStart >= 0 && bodyStart < text.length) ranges.push([bodyStart, text.length]);
  return ranges;
}

// End of a value that sits inside an enclosing quoted string, e.g.
// `-H "x-api-key: VALUE"`: the value runs to the enclosing closing quote.
function enclosedEnd(text, start, open) {
  const close = open === '"' ? '"' : "'";
  const escapes = open !== "'";
  if (text[start] === close) {
    // `grep "secret =" file` is a search, not an assignment. If a word
    // follows the quote instead, the quote state was misread; fall back to
    // redacting the whole word so nothing leaks.
    const next = text[start + 1];
    return next === undefined || /[ \t\n]/.test(next) ? start : wordEnd(text, start);
  }
  let i = start;
  while (i < text.length && text[i] !== close) i += escapes && text[i] === '\\' ? 2 : 1;
  if (i >= text.length) return text.length;
  // Bash joins what follows the closing quote to the same word, as in
  // `-H "X-Auth-Token: password="VALUE`, so the value runs on through it to
  // the next space, like an unquoted value. An operator does not end it there:
  // inside `${...}` or `$(...)` it is still part of the word.
  const joined = wordEnd(text, i + 1);
  return joined > i + 1 ? joined : i;
}

// An empty shell assignment can occur at the start of a command, after prior
// NAME=value assignments, or after command wrappers like `env` (never `export`).
const SHELL_WRAPPERS = new Set(['env', 'sudo', 'command', 'exec', 'nohup']);
const ASSIGN_PREFIX_RE = /[A-Za-z_]\w*=/y;
const CMD_WORD_RE = /[^ \t\r\n;|&()`\\]+/y;

function stepTrackerQuote(text, s) {
  if (s.quote !== "'" && text[s.pos] === '\\') s.pos += 2;
  else {
    if (text[s.pos] === (s.quote === '"' ? '"' : "'")) s.quote = null;
    s.pos++;
  }
}

function stepTrackerSub(text, s, ch) {
  if (ch === '`') {
    if (s.stack.length > 0 && s.stack[s.stack.length - 1].kind === 'backtick') {
      const frame = s.stack.pop();
      s.prefixOk = frame.outerPrefixOk;
      s.inAssignValue = frame.outerAssignValue;
    } else {
      s.stack.push({ kind: 'backtick', outerPrefixOk: s.inAssignValue, outerAssignValue: s.inAssignValue });
      s.prefixOk = true;
      s.inAssignValue = false;
    }
    s.pos++;
  } else if (ch === '$' && text[s.pos + 1] === '(') {
    s.stack.push({ kind: 'paren', outerPrefixOk: s.inAssignValue, outerAssignValue: s.inAssignValue });
    s.prefixOk = true; s.inAssignValue = false; s.pos += 2;
  } else if (ch === '(') {
    s.stack.push({ kind: 'paren', outerPrefixOk: false, outerAssignValue: false });
    s.prefixOk = true; s.inAssignValue = false; s.pos++;
  } else {
    const frame = s.stack.length > 0 && s.stack[s.stack.length - 1].kind === 'paren' ? s.stack.pop() : null;
    s.prefixOk = frame ? frame.outerPrefixOk : false;
    s.inAssignValue = frame ? frame.outerAssignValue : false;
    s.pos++;
  }
  s.wordStart = true;
}

function stepTrackerPlain(text, s, index, ch) {
  if (ch === ' ' || ch === '\t') { s.inAssignValue = false; s.wordStart = true; s.pos++; return; }
  if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
    s.inAssignValue = false; s.prefixOk = true; s.wordStart = true; s.pos++; return;
  }
  if (isQuoteStart(text, s.pos)) {
    if (!s.inAssignValue) s.prefixOk = false;
    s.quote = text[s.pos] === '$' ? "$'" : text[s.pos];
    s.wordStart = false; s.pos += s.quote.length; return;
  }
  if (s.inAssignValue || !s.prefixOk) { s.wordStart = isShellWordBreak(ch); s.pos++; return; }
  ASSIGN_PREFIX_RE.lastIndex = s.pos;
  const eq = ASSIGN_PREFIX_RE.exec(text);
  if (eq && s.pos + eq[0].length <= index) { s.pos += eq[0].length; s.inAssignValue = true; s.wordStart = false; return; }
  CMD_WORD_RE.lastIndex = s.pos;
  const word = CMD_WORD_RE.exec(text);
  if (word && s.pos + word[0].length <= index && SHELL_WRAPPERS.has(word[0])) {
    s.pos += word[0].length; s.wordStart = false; return;
  }
  s.prefixOk = false; s.wordStart = false;
  s.pos += word && s.pos + word[0].length <= index ? word[0].length : 1;
}

function createCommandStartTracker(text, heredocRanges = []) {
  const s = { pos: 0, hIdx: 0, prefixOk: true, inAssignValue: false, quote: null, wordStart: true, stack: [] };
  return function startsShellCommandAt(index) {
    while (s.pos < index) {
      const adv = advanceHeredocRange(heredocRanges, s.hIdx, s.pos);
      s.hIdx = adv.idx;
      if (adv.range) {
        s.pos = adv.range[1]; s.hIdx++;
        if (s.quote === null) { s.prefixOk = true; s.inAssignValue = false; s.wordStart = true; }
        continue;
      }
      if (s.quote !== null) { stepTrackerQuote(text, s); continue; }
      const ch = text[s.pos];
      if (ch === '#' && s.wordStart) {
        const nl = text.indexOf('\n', s.pos);
        s.pos = nl < 0 || nl >= index ? index : nl + 1;
        if (nl >= 0 && nl < index) { s.prefixOk = true; s.inAssignValue = false; s.wordStart = true; }
      } else if (ch === '\\') {
        if (text[s.pos + 1] === '\n') { s.wordStart = true; }
        else { if (!s.inAssignValue) s.prefixOk = false; s.wordStart = false; }
        s.pos += 2;
      } else if (ch === '`' || ch === '(' || ch === ')' || (ch === '$' && text[s.pos + 1] === '(')) {
        stepTrackerSub(text, s, ch);
      } else {
        stepTrackerPlain(text, s, index, ch);
      }
    }
    return s.prefixOk && !s.inAssignValue;
  };
}

function advanceShellQuote(text, heredocRanges, s, target) {
  while (s.scan < target) {
    const adv = advanceHeredocRange(heredocRanges, s.hIdx, s.scan);
    s.hIdx = adv.idx;
    if (adv.range) { s.scan = adv.range[1]; s.hIdx++; s.wordStart = true; s.inComment = false; s.commentOpen = null; continue; }
    const ch = text[s.scan];
    if (s.inComment) {
      if (ch === '\n') { s.inComment = false; s.commentOpen = null; s.wordStart = true; s.scan++; continue; }
      if (s.commentOpen === null) {
        if (isQuoteStart(text, s.scan)) { s.commentOpen = ch === '$' ? "$'" : ch; s.scan += s.commentOpen.length; }
        else s.scan += ch === '\\' && text[s.scan + 1] !== '\n' ? 2 : 1;
      } else if (s.commentOpen !== "'" && ch === '\\') s.scan += text[s.scan + 1] !== '\n' ? 2 : 1;
      else { if (ch === (s.commentOpen === '"' ? '"' : "'")) s.commentOpen = null; s.scan++; }
    } else if (s.open === null) {
      if (ch === '#' && s.wordStart) { s.inComment = true; s.commentOpen = null; s.scan++; continue; }
      if (isQuoteStart(text, s.scan)) { s.open = ch === '$' ? "$'" : ch; s.wordStart = false; s.scan += s.open.length; }
      else if (ch === '\\') { s.wordStart = text[s.scan + 1] === '\n'; s.scan += 2; }
      else { s.wordStart = isShellWordBreak(ch); s.scan++; }
    } else if (s.open !== "'" && ch === '\\') s.scan += 2;
    else { if (ch === (s.open === '"' ? '"' : "'")) s.open = null; s.scan++; }
  }
}

// Redact credential values in one pass, tracking the enclosing quote.
function redactAssignments(text) {
  let out = '';
  let copied = 0;
  let matchHeredocIdx = 0;
  const quoteState = { scan: 0, hIdx: 0, open: null, wordStart: true, inComment: false, commentOpen: null };
  const heredocRanges = text.includes('<<') ? findHeredocRanges(text) : [];
  const startsShellCommandAt = createCommandStartTracker(text, heredocRanges);
  ASSIGNMENT_KEY.lastIndex = 0;
  let match;
  while ((match = ASSIGNMENT_KEY.exec(text))) {
    if (!CREDENTIAL_WORD.test(match[1])) continue;
    if (match[1].toLowerCase() === 'auth' && !match[0].includes('=') && !match[0].includes(':')) continue;
    if (!match[0].includes('=') && !match[0].includes(':') && !/passw(?:or)?d|token|authorization/i.test(match[1])) continue;
    const password = /passw(?:or)?d/i.test(match[1]);
    const authScheme = password ? null : match[1].toLowerCase() === 'authorization'
      ? /^\S+\s+/.exec(text.slice(match.index + match[0].length))
      : /^(?:bearer|basic|token|bot)(?:\s+|[-_](?=<REDACTED>))/i.exec(text.slice(match.index + match[0].length));
    const valueStart = match.index + match[0].length + (authScheme ? authScheme[0].length : 0);
    const adv = advanceHeredocRange(heredocRanges, matchHeredocIdx, match.index);
    matchHeredocIdx = adv.idx;
    const heredocRange = adv.range;
    advanceShellQuote(text, heredocRanges, quoteState, heredocRange ? heredocRange[0] : valueStart);
    const effectiveOpen = heredocRange ? null : (quoteState.inComment ? quoteState.commentOpen : quoteState.open);
    if (effectiveOpen === null && !heredocRange
      && /^[A-Za-z_]\w*$/.test(match[1])
      && match[0].slice(match[1].length).startsWith('=')
      && /=[ \t\n]+$/.test(match[0]) && !quoteState.inComment
      && startsShellCommandAt(match.index)) continue;
    const end = effectiveOpen === null
      ? (heredocRange ? dataValueEnd(text, valueStart, heredocRange[1]) : wordEnd(text, valueStart))
      : enclosedEnd(text, valueStart, effectiveOpen);
    if (end > valueStart && !isTokenCount(match[1], text.slice(valueStart, end), match[0])) {
      const prefix = match[1].toLowerCase() === 'authorization'
        ? `${text.slice(copied, match.index)}Authorization:`
        : match[1].toLowerCase() === '--token'
          ? `${text.slice(copied, match.index)}--token=`
        : password
          ? `${text.slice(copied, match.index)}${match[1].replace(/passw(?:or)?d/i, 'password')}=`
          : text.slice(copied, valueStart);
      out += `${prefix}<REDACTED>`;
      copied = end;
      ASSIGNMENT_KEY.lastIndex = end;
    }
  }
  return out + text.slice(copied);
}

// The password in `scheme://user:PASSWORD@host`; scheme, user and host stay
// readable. A deterministic scan supports shell quote fragments without
// backtracking across a closing quote into a later argument.
const URL_PASSWORD_PREFIX = /:\/\/[^\s:/?#"']*:/g;
const URL_SCHEME_BOUNDARY = /[\s:"'()[\]{}=,;|&\\/]/;
const URL_NAMED_CREDENTIAL = /^\d+;user(?:name)?=[^;]*;(?:passw(?:or)?d|secret|token|api[_-]?key)=/i;
const URL_JSON_FIELD_BOUNDARY = /","[\w.-]+":"[^"]*$/;

function findUrlPasswordEnd(text, start, enclosingQuote, enclosingJson) {
  let quote = enclosingQuote;
  let closedEnclosingQuote = false;
  let end = -1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && quote !== "'") { i++; continue; }
    if (quote !== null && ch === quote) {
      if (ch === enclosingQuote) closedEnclosingQuote = true;
      quote = null;
      continue;
    }
    if (quote === null && (ch === '"' || ch === "'")) { quote = ch; continue; }
    if (ch === '@') end = i;
    if (/[/?#]/.test(ch) || (quote === null && (
      /\s/.test(ch) || (closedEnclosingQuote && (
        /[;|&()<>]/.test(ch) || (enclosingJson && /[,}\]]/.test(ch))
      ))
    ))) break;
  }
  return end;
}

function getQuoteStates(text) {
  const states = new Array(text.length);
  let state = 0;
  let inComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    states[i] = state;
    if (ch === '\n') {
      state = 0;
      inComment = false;
    } else if (inComment) {
      states[i] = 0;
    } else if (state === 0 && ch === '#' && (i === 0 || /[\s;|&()]/.test(text[i - 1]))) {
      state = 0;
      states[i] = 0;
      inComment = true;
    } else if (ch === '\\' && state !== 1) {
      if (i + 1 < text.length) states[i + 1] = state;
      i++;
    } else if ((state === 1 && ch === "'") || (state >= 2 && ch === '"')) {
      state = 0;
    } else if (state === 0 && (ch === '"' || ch === "'")) {
      let previous = i - 1;
      while (previous >= 0 && /[ \t]/.test(text[previous])) previous--;
      const json = ch === '"' && (text[previous] === ':' || text[previous] === '[' || text[previous] === '{');
      state = ch === "'" ? 1 : json ? 3 : 2;
    }
  }
  return states;
}

function redactUrlPasswords(text) {
  let output = '';
  let copied = 0;
  const quoteStates = getQuoteStates(text);
  URL_PASSWORD_PREFIX.lastIndex = 0;
  for (let match = URL_PASSWORD_PREFIX.exec(text); match; match = URL_PASSWORD_PREFIX.exec(text)) {
    const passwordStart = match.index + match[0].length;
    let schemeStart = match.index;
    while (schemeStart > 0 && !URL_SCHEME_BOUNDARY.test(text[schemeStart - 1])) schemeStart--;
    const quoteState = quoteStates[schemeStart] || 0;
    const enclosingQuote = quoteState === 1 ? "'" : quoteState >= 2 ? '"' : null;
    const end = findUrlPasswordEnd(text, passwordStart, enclosingQuote, quoteState === 3);
    if (end <= passwordStart) continue;
    const password = text.slice(passwordStart, end);
    if (URL_NAMED_CREDENTIAL.test(password) || URL_JSON_FIELD_BOUNDARY.test(password)) continue;
    output += `${text.slice(copied, passwordStart)}<REDACTED>`;
    copied = end;
    URL_PASSWORD_PREFIX.lastIndex = end + 1;
  }
  return output + text.slice(copied);
}

function sanitizeCommand(command) {
  const masked = String(command || '')
    // Keep this standalone hook consistent with scripts/lib/utils.js.
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|\([A-Z]|[A-Z])/g, '')
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g, '<REDACTED>')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, '<REDACTED>')
    .replace(/[A-Za-z0-9_.-]+/g, redactJwtsInChain);
  const assigned = redactAssignments(redactUrlPasswords(masked))
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/\bASIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '<REDACTED>')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '<REDACTED>');
  return redactUrlPasswords(assigned).replace(/\n/g, ' ');
}

// The logs hold every Bash command, so they are owner-only and size-capped:
// past LOG_MAX_BYTES the log moves to `<log>.1` (replacing the previous one)
// and a fresh log starts. Same scheme as scripts/lib/gateguard-metrics.js,
// inlined because hooks cannot require scripts/lib/ (see #3259).
const LOG_MAX_BYTES = 10 * 1024 * 1024;
const LOG_FILE_MODE = 0o600;

// Keep this hook standalone: managed copies may omit scripts/lib. Lock
// publication and release use descriptor identities, as the installer does.
const LOG_LOCK_WAIT_MS = 500;
function sameLogLock(left, right) {
  return left.ino === right.ino && (left.dev === right.dev
    || (process.platform === 'win32' && (!left.dev || !right.dev)));
}

function restoreLogLock(quarantine, lockPath) {
  // Exclusive publication never overwrites a replacement owner's lock. Keep
  // the displaced file for inspection if another owner already holds the path.
  fs.linkSync(quarantine, lockPath);
  fs.unlinkSync(quarantine);
}

function reserveLogQuarantine(lockPath, phase) {
  const quarantine = `${lockPath}.${phase}-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  // Reserve exclusively before rename, which otherwise overwrites a colliding
  // foreign file. A failed reservation must never enter path cleanup.
  const descriptor = fs.openSync(quarantine, 'wx', LOG_FILE_MODE);
  fs.closeSync(descriptor);
  return quarantine;
}

function publishLogLock(lockPath) {
  const temporary = `${lockPath}.create-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  let descriptor = fs.openSync(temporary, 'wx', LOG_FILE_MODE);
  let identity;
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid }));
    fs.fsyncSync(descriptor);
    identity = fs.fstatSync(descriptor, { bigint: true });
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.linkSync(temporary, lockPath);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
  return () => {
    const quarantine = reserveLogQuarantine(lockPath, 'release');
    fs.renameSync(lockPath, quarantine);
    if (!sameLogLock(fs.lstatSync(quarantine, { bigint: true }), identity)) {
      restoreLogLock(quarantine, lockPath);
      throw new Error('Command log lock changed owner before release');
    }
    fs.unlinkSync(quarantine);
  };
}

function inspectLogLock(lockPath) {
  const descriptor = fs.openSync(lockPath, fs.constants.O_RDONLY
    | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const identity = fs.fstatSync(descriptor, { bigint: true });
    const named = fs.lstatSync(lockPath, { bigint: true });
    if (!identity.isFile() || named.isSymbolicLink() || !sameLogLock(identity, named)
      || identity.size > 4096n) return null;
    const bytes = Buffer.alloc(4097);
    const count = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
    if (count > 4096) return null;
    const owner = JSON.parse(bytes.subarray(0, count).toString('utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return null;
    try { process.kill(owner.pid, 0); return null; }
    catch (error) { return error.code === 'ESRCH' ? identity : null; }
  } finally { fs.closeSync(descriptor); }
}

function recoverLogLock(lockPath) {
  let releaseGuard;
  try { releaseGuard = publishLogLock(`${lockPath}.recover`); }
  catch { return null; }
  // The recovery guard is not recursively reclaimed. A crash here may leave
  // it behind, so later calls preserve events through append-only fallback.
  try {
    const identity = inspectLogLock(lockPath);
    if (!identity) return null; // Never take a live or unverifiable owner's lock.
    const quarantine = reserveLogQuarantine(lockPath, 'stale');
    fs.renameSync(lockPath, quarantine);
    if (!sameLogLock(fs.lstatSync(quarantine, { bigint: true }), identity)) {
      restoreLogLock(quarantine, lockPath);
      return null;
    }
    fs.unlinkSync(quarantine);
    return publishLogLock(lockPath);
  } finally { releaseGuard(); }
}

function acquireLogLock(filePath) {
  const lockPath = `${filePath}.lock`;
  const deadline = performance.now() + LOG_LOCK_WAIT_MS;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try { return publishLogLock(lockPath); }
    catch (error) { if (error.code !== 'EEXIST') return null; }
    try {
      const release = recoverLogLock(lockPath);
      if (release) return release;
    } catch { /* A writer can finish while recovery inspects the path. */ }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    Atomics.wait(sleeper, 0, 0, Math.min(10, remaining));
  }
}

function appendOnly(filePath, data) {
  const descriptor = fs.openSync(filePath, 'a', LOG_FILE_MODE);
  try {
    if (process.platform !== 'win32') fs.fchmodSync(descriptor, LOG_FILE_MODE);
    fs.writeSync(descriptor, data);
  } finally { fs.closeSync(descriptor); }
}

function appendLine(filePath, line) {
  const data = `${line}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const release = acquireLogLock(filePath);
  if (!release) {
    // Preserve the command after a bounded wait or unsupported lock operation.
    // Only the lock owner rotates; size enforcement resumes when the lock
    // becomes available. An orphan recovery guard can defer this indefinitely.
    appendOnly(filePath, data);
    return;
  }
  try {
    let stat = null;
    try {
      stat = fs.statSync(filePath);
    } catch {
      // No log yet.
    }
    // Logs written by earlier versions were group/world readable. Tighten an
    // existing log before it can be rotated, so the `.1` copy is private too.
    // Windows has no POSIX permission bits to tighten.
    if (stat && stat.isFile() && process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      fs.chmodSync(filePath, LOG_FILE_MODE);
    }
    if (stat && stat.isFile() && stat.size > 0 && stat.size + Buffer.byteLength(data) > LOG_MAX_BYTES) {
      try {
        fs.renameSync(filePath, `${filePath}.1`);
      } catch {
        // Rotation is best effort (another process may have rotated first, or
        // Windows may refuse the rename); still record this command.
      }
    }
    appendOnly(filePath, data);
  } finally {
    try { release(); } catch { /* Preserve the write result and foreign locks. */ }
  }
}

// Resolve the Claude profile directory the same way everywhere.
//
// Duplicated rather than imported on purpose: hooks ship in managed installs
// that carry top-level `scripts/` without `scripts/lib/` (see #3259), so a
// require into lib/ would make the hook unloadable there. `~` is expanded the
// way `scripts/lib/agent-data-home.js` expands it, so a profile written as
// `~/.claude-work` resolves to one place rather than two.
function claudeConfigDir() {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  const trimmed = configured ? String(configured).trim() : '';
  if (!trimmed) return path.join(os.homedir(), '.claude');
  if (trimmed.startsWith('~')) {
    const remainder = trimmed.slice(1).replace(/^[/\\]+/, '');
    return remainder ? path.join(os.homedir(), remainder) : os.homedir();
  }
  return path.resolve(trimmed);
}

function run(rawInput, mode = 'audit') {
  const config = MODE_CONFIG[mode];

  try {
    if (config) {
      const input = String(rawInput || '').trim() ? JSON.parse(String(rawInput)) : {};
      const command = sanitizeCommand(input.tool_input?.command || '?');
      appendLine(path.join(claudeConfigDir(), config.fileName), config.format(command));
    }
  } catch {
    // Logging must never block the calling hook.
  }

  return typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
}

function main() {
  const mode = process.argv[2];

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (raw.length < MAX_STDIN) {
      const remaining = MAX_STDIN - raw.length;
      raw += chunk.substring(0, remaining);
    }
  });

  process.stdin.on('end', () => {
    process.stdout.write(run(raw, mode));
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  LOG_MAX_BYTES,
  run,
  sanitizeCommand,
};
