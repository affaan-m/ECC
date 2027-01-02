'use strict';

const { stripAnsi } = require('./utils');

// A name that carries a credential word anywhere (`AWS_SECRET_ACCESS_KEY`,
// `DOCKER_AUTH_CONFIG`, `ACCESS_TOKENS`, Docker's `"auth":`), but not
// `tokenizer` or `author`.
const CREDENTIAL_WORD = /secret|token(?!iz)|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|auth\b|auth[_-]?config/i;
const EXPLICIT_CREDENTIAL_WORD = /secret|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|auth\b|auth[_-]?config|token(?!s|iz)|(?:access|refresh|session)[_-]?tokens/i;
// A plain number after a limit such as `max_tokens`, `maxTokens`, `max.tokens`,
// `MAX_THINKING_TOKENS`, `MAX_TOKENS_PER_CALL`, `--max-tokens`, a usage count
// (`prompt_tokens=10`, `completion_tokens=20`, `total_tokens=30`, `--tokens 4096`),
// or a bare `tokens:` count (e.g. `Unexpected tokens: 0`), is a count rather than a credential.
const USAGE_TOKEN_NAMES = /^(?:(?:prompt|completion|total|input|output|cached|reasoning)[_-]?tokens|--tokens)$/i;
function isTokenCount(name, value, separator) {
  const unquoted = value.length > 1
    && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ? value.slice(1, -1)
    : value;
  if (!/^\d+[,;]*$/.test(unquoted)) return false;
  if (/^tokens$/i.test(name)) return separator === ':';
  if (USAGE_TOKEN_NAMES.test(name)) return true;
  return /max/i.test(name) && /tokens/i.test(name) && !EXPLICIT_CREDENTIAL_WORD.test(name);
}
// Patterns stored as sources so each call builds fresh stateful regex instances
// (never mutating shared `.lastIndex`).
const ASSIGNMENT_SOURCE = /(?<![\w.-])([\w.-]+)(["']?)\s*([:=]|\s)\s*/.source;
// A quoted value may hold escaped quotes, and one that opens with { or [ is JSON
// that can hold spaces, so it is redacted to the end. A bare value after a quoted
// JSON key ends at the next field; any other (`NAME=a,b`, `secret: a,b`, or
// concatenated segments like `TOKEN=abc"def ghi"jkl`) runs to the next space.
const JSON_FIELD_VALUE_SOURCE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{[].*|[^ \t\r\n,;}\]"']+/.source;
const TEXT_VALUE_SOURCE = /[{[].*|[A-Za-z][A-Za-z0-9+.-]*:\/\/[^ \t\r\n]+|(?:\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^ \t\r\n"'\\;|&()<>])+(?:["'][^ \t\r\n;|&()<>]*)?|["'][^ \t\r\n;|&()<>]*/.source;
const DIGEST_PARAMS_SOURCE = /(?:[A-Za-z_][\w-]*=(?:"(?:\\.|[^"\\])*"|[^\s,]+)(?:\s*,\s*|(?=\s*$)))+/.source;
const KNOWN_AUTH_SCHEME = /^(?:bearer|basic|token|bot|negotiate|digest|ntlm)\s+/i;
const AUTH_SCHEME_TOKEN = /^[A-Za-z][A-Za-z0-9!#$%&'*+\-.^_`|~]*\s+/;
const AUTH_COMMAND_FOLLOW = /^(?:npm|yarn|pnpm|bun|node|python3?|pytest|curl|wget|git|docker|sh|bash|env|echo|cat|ls|go|cargo|make|npx|uv|pip3?|jest|vitest)(?:\s|$)/i;
const NEXT_ASSIGNMENT = /^([\w.-]+)\s*([:=])\s*([^\s]+)/;

function matchAuthScheme(afterMatch, isAuthHeader, isAuth, separator) {
  if (isAuthHeader && separator === ':') return /^\S+\s+/.exec(afterMatch);
  if (isAuthHeader && separator === '=') {
    const known = KNOWN_AUTH_SCHEME.exec(afterMatch);
    if (known) return known;
    const tok = AUTH_SCHEME_TOKEN.exec(afterMatch);
    if (!tok) return null;
    const afterScheme = afterMatch.slice(tok[0].length);
    if (!afterScheme || AUTH_COMMAND_FOLLOW.test(afterScheme)) return null;
    const nextAssign = NEXT_ASSIGNMENT.exec(afterScheme);
    if (nextAssign && isTokenCount(nextAssign[1], nextAssign[3], nextAssign[2])) return null;
    return tok;
  }
  if (isAuthHeader) return AUTH_SCHEME_TOKEN.exec(afterMatch);
  if (isAuth) return KNOWN_AUTH_SCHEME.exec(afterMatch);
  return /^(?:bearer|basic|token|bot)\s+/i.exec(afterMatch);
}

function redactCredentialValues(text) {
  const assignment = new RegExp(ASSIGNMENT_SOURCE, 'g');
  let redacted = '';
  let copied = 0;
  for (let match = assignment.exec(text); match; match = assignment.exec(text)) {
    if (!CREDENTIAL_WORD.test(match[1])) continue;
    if (match[1].toLowerCase() === 'auth' && !match[0].includes('=') && !match[0].includes(':')) continue;
    if (!match[0].includes('=') && !match[0].includes(':')
      && !/password|token(?!s)|authorization/i.test(match[1])
      && !/^--.*tokens$/i.test(match[1])
      && !(/tokens/i.test(match[1]) && EXPLICIT_CREDENTIAL_WORD.test(match[1]))) continue;
    // For ordinary shell assignments, a scheme word may itself be the
    // assigned value, followed by the command. Authorization headers and
    // explicitly named auth assignments can instead include a scheme prefix.
    const isAuthHeader = /^authorization$/i.test(match[1]);
    const isAuth = /^auth$/i.test(match[1]);
    const afterMatch = text.slice(match.index + match[0].length);
    const isKnownScheme = /^(?:bearer|basic|token|bot|negotiate|digest|ntlm)\s+/i.test(afterMatch);
    const isSchemeDocumentation = /^scheme\s+documentation(?:\s|$)/i.test(afterMatch);
    if (isAuthHeader && match[3] !== ':' && match[3] !== '=' && !isKnownScheme && isSchemeDocumentation) continue;
    const authScheme = (match[3] !== '=' || isAuthHeader || isAuth)
      ? matchAuthScheme(afterMatch, isAuthHeader, isAuth, match[3])
      : null;
    const valueStart = match.index + match[0].length + (authScheme ? authScheme[0].length : 0);
    const isDigestHeader = isAuthHeader && authScheme && /^digest\s+$/i.test(authScheme[0]);
    const digestMatch = isDigestHeader
      ? new RegExp(DIGEST_PARAMS_SOURCE, 'y')
      : null;
    let value = null;
    if (digestMatch) {
      digestMatch.lastIndex = valueStart;
      value = digestMatch.exec(text);
    }
    if (!value) {
      const valuePattern = new RegExp(
        match[2] && match[3] === ':' ? JSON_FIELD_VALUE_SOURCE : TEXT_VALUE_SOURCE,
        'y'
      );
      valuePattern.lastIndex = valueStart;
      value = valuePattern.exec(text);
    }
    if (!value || isTokenCount(match[1], value[0], match[3])) continue;
    const prefix = match[1].toLowerCase() === 'authorization'
      ? `${text.slice(copied, match.index)}Authorization:`
      : match[1].toLowerCase() === '--token'
        ? `${text.slice(copied, match.index)}--token=`
      : /password/i.test(match[1])
        ? `${text.slice(copied, match.index)}${match[1].replace(/password/i, 'password')}${match[0].slice(match[1].length)}`
        : text.slice(copied, valueStart);
    redacted += `${prefix}<REDACTED>`;
    copied = valueStart + value[0].length;
    assignment.lastIndex = copied;
  }
  return redacted + text.slice(copied);
}

// The JSON values above run to the end of the text with `.*`, and `.` stops
// at \r, U+2028 and U+2029 as well as \n, so all four become spaces first.
const LINE_BREAK = /\r\n?|[\n\u2028\u2029]/g;
// The first line of a PEM or PGP private key. A label may hold digits, as in
// post-bash-command-log.js.
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
// The whole key, up to the END line with the same label, or to the end of the
// text when that line is not in it.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g;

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

// JWT header detection. A header is base64url JSON, so it starts with `ey`
// or `ew` when the opening brace is followed by a quote or whitespace.
// Require a decoded object with an algorithm field to distinguish JWTs from
// ordinary dotted names, and bound full decoding work per segment.
function isJwtHeader(header) {
  try {
    const decoded = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    return Boolean(decoded && typeof decoded === 'object' && typeof decoded.alg === 'string');
  } catch {
    return false;
  }
}

function mayBeJwtHeader(seg, j) {
  const bytes = Buffer.from(seg.slice(j, j + 4), 'base64url');
  return bytes.length >= 2 && (bytes[1] === 0x22 || bytes[1] === 0x20 || bytes[1] === 0x09 || bytes[1] === 0x0a || bytes[1] === 0x0d);
}

const MAX_HEADER_DECODES = 8;

function findJwtHeader(seg) {
  let decodes = 0;
  for (let j = 0; j + 10 <= seg.length; j++) {
    if (!((j === 0 || seg[j - 1] === '-' || seg[j - 1] === '_') && seg[j] === 'e' && (seg[j + 1] === 'y' || seg[j + 1] === 'w'))) continue;
    if (!mayBeJwtHeader(seg, j)) continue;
    if (decodes >= MAX_HEADER_DECODES) return j;
    decodes++;
    if (isJwtHeader(seg.slice(j))) return j;
  }
  return -1;
}

const TWO_EYJ_HEAD = /(?:^|[^A-Za-z0-9_])(eyJ[A-Za-z0-9_-]{10,})$/;
const TWO_EYJ_MID = /^eyJ[A-Za-z0-9_-]{10,}$/;
const TWO_EYJ_TAIL = /^[A-Za-z0-9_-]{10,}/;

function twoEyjHeaderStart(segs, i) {
  if (!TWO_EYJ_MID.test(segs[i + 1]) || !TWO_EYJ_TAIL.test(segs[i + 2])) return -1;
  const m = TWO_EYJ_HEAD.exec(segs[i]);
  return m ? segs[i].length - m[1].length : -1;
}

function redactJwtsInChain(chain) {
  if (!chain.includes('.')) return chain;
  const segs = chain.split('.');
  let out = '';
  let i = 0;
  while (i < segs.length) {
    const seg = segs[i];
    if (i > 0) out += '.';
    if (i + 2 < segs.length && segs[i + 1].length > 0) {
      const eyjStart = twoEyjHeaderStart(segs, i);
      if (eyjStart >= 0) {
        out += `${seg.slice(0, eyjStart)}<REDACTED>`;
        i += 3;
        continue;
      }
      const start = findJwtHeader(seg);
      if (start >= 0) {
        out += `${seg.slice(0, start)}<REDACTED>`;
        i += 3;
        continue;
      }
    }
    out += seg;
    i++;
  }
  return out;
}

function redactSecrets(value) {
  // Strip ANSI escape codes before redaction so color codes cannot break
  // word boundaries or split keys like `sk-...`.
  const masked = redactUrlPasswords(stripAnsi(String(value || '')))
    .replace(LINE_BREAK, ' ')
    .replace(PRIVATE_KEY_BLOCK, '<REDACTED>')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/\bASIA[A-Z0-9]{16}\b/g, '<REDACTED>')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, '<REDACTED>')
    .replace(/[A-Za-z0-9_.-]+/g, redactJwtsInChain);
  const assigned = redactCredentialValues(masked)
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, '<REDACTED>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '<REDACTED>');
  return redactUrlPasswords(assigned);
}

// True when redactSecrets would hide any part of the text. Line breaks are
// compared as spaces and ANSI escapes stripped, matching redactSecrets.
function containsSecrets(value) {
  const text = stripAnsi(String(value || '')).replace(LINE_BREAK, ' ');
  return redactSecrets(text) !== text;
}

module.exports = { containsSecrets, PRIVATE_KEY_BEGIN, redactSecrets };
