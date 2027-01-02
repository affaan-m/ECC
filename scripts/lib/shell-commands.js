'use strict';

/**
 * The simple commands a Bash command line runs, read statically: each is the
 * list of its words, with every word's offsets in the line and its value after
 * quote removal. Nothing is expanded or run.
 *
 * - Lists, pipelines, subshells, brace groups, `!`, if, while, until, for,
 *   case and function definitions are taken apart into the simple commands
 *   inside them. Reserved words count only where Bash reads them: unquoted, as
 *   the first word of a command.
 * - Comments, backslash-newline continuations and here-document bodies are
 *   skipped, so text in them is never read as a command; only the
 *   substitutions in an unquoted here-document body run, and are read.
 * - A redirection and its target are not words of the command. A file
 *   descriptor number counts only when it is the whole word before the
 *   operator, and never before &> or &>> (`-m 123&>log` keeps `123`).
 * - The commands inside $(...), <(...), >(...) and `...`, also within ${...}
 *   and $((...)), are listed before the command whose word holds them. Inside
 *   a word, an expansion stays as it was written. A backquoted command whose
 *   escapes change its text has words without offsets (start and end null).
 * - Commands in a function definition run only when it is called, so they are
 *   listed after all the others.
 */

const { decodeAnsiC } = require('./shell-split');

const OPERATOR = /;;&|;;|;&|&&|\|\||\|&|[|&;()]/y;
// An optional file descriptor (digits or {name}) and a redirection operator, or &> and &>>,
// which take none. < and > before ( start a process substitution instead.
const REDIRECTION = /(?:(?:\d+|\{[A-Za-z_]\w*\})?(<<<|<<-|<<|<>|<&|>&|>>|>\||<(?!\()|>(?!\()))|(&>>|&>)/y;
const ANSI_C = /\$'((?:\\[\s\S]|[^'\\])*)'/y;
const METACHARACTER = /[ \t\n;&|()<>]/;
// Reserved words that begin or end a compound command around the simple command after them.
const PREFIX_KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', 'coproc']);
const CASE_ITEM_ENDS = new Set([';;', ';&', ';;&']);
// Expansions nested deeper than this count as unterminated, so the reader's recursion stays bounded.
const MAX_NESTING = 100;

function stickyMatch(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function closingBackquote(text, index) {
  for (let i = index; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '`') return i + 1;
  }
  return -1;
}

function newState(src, nesting = 0) {
  return { src, pos: 0, heredocs: [], commands: [], deferred: [], inFunction: 0, nesting };
}

/** Add a finished command: to the deferred list inside a function definition. */
function addCommand(state, words) {
  (state.inFunction > 0 ? state.deferred : state.commands).push(words);
}

/**
 * Parse the commands of a $( ), <( ) or >( ) body from `from`. The index after its `)`, or -1.
 * The body has its own pending here-documents: one opened before it is read after the outer line.
 */
function parseNested(state, from) {
  const outer = { pos: state.pos, inFunction: state.inFunction, heredocs: state.heredocs };
  state.pos = from;
  state.heredocs = [];
  const closed = parseList(state, true);
  const end = state.pos;
  state.pos = outer.pos;
  state.inFunction = outer.inFunction;
  state.heredocs = outer.heredocs;
  return closed ? end : -1;
}

/**
 * Read the backquoted command at `index`, whose text is the body with \\, \` and \$ unescaped.
 * Its words keep offsets in the line when that leaves the body unchanged. The index after it, or -1.
 */
function backquoteEnd(state, index) {
  const close = closingBackquote(state.src, index + 1);
  if (close === -1) return -1;
  const raw = state.src.slice(index + 1, close - 1);
  const body = raw.replace(/\\([\\`$])/g, '$1');
  const inner = newState(body, state.nesting);
  parseList(inner, false);
  const place = word => body === raw
    ? { ...word, start: word.start + index + 1, end: word.end + index + 1 }
    : { ...word, start: null, end: null };
  for (const words of inner.commands) addCommand(state, words.map(place));
  for (const words of inner.deferred) state.deferred.push(words.map(place));
  return close;
}

/**
 * The index after the `close` that balances the `open` at `index`, or -1, reading the
 * substitutions inside, as in ${x:-$(cmd)} and $((1 + $(cmd))).
 */
function balancedEnd(state, index, open, close) {
  const { src } = state;
  let depth = 0;
  let i = index;
  while (i < src.length && i !== -1) {
    const ch = src[i];
    if (ch === '\\') i += 2;
    else if (ch === "'") {
      const quote = src.indexOf("'", i + 1);
      i = quote === -1 ? -1 : quote + 1;
    }
    else if (ch === '"') i = scanDoubleQuoted(state, i + 1, { value: '', expands: false });
    else if (ch === '$' || ch === '`') i = expansionEnd(state, i);
    else {
      i++;
      if (ch === open) depth++;
      else if (ch === close && --depth === 0) return i;
    }
  }
  return -1;
}

/** The index after the expansion at `index` ($..., ${...}, $(...), $((...)), `...`), or -1. */
function expansionEnd(state, index) {
  if (state.nesting >= MAX_NESTING) return -1;
  state.nesting++;
  try {
    return expansionEndAt(state, index);
  } finally {
    state.nesting--;
  }
}

function expansionEndAt(state, index) {
  const { src } = state;
  if (src[index] === '`') return backquoteEnd(state, index);
  if (src.startsWith('$((', index)) return balancedEnd(state, index + 1, '(', ')');
  if (src.startsWith('$(', index)) return parseNested(state, index + 2);
  if (src.startsWith('${', index)) return balancedEnd(state, index + 1, '{', '}');
  return index + 1;
}

function scanExpansion(state, index, word) {
  const end = expansionEnd(state, index);
  if (end === -1) return -1;
  word.value += state.src.slice(index, end);
  word.expands = true;
  return end;
}

/** Read double-quoted text from `index` (after the opening quote). The index after the closing quote, or -1. */
function scanDoubleQuoted(state, index, word) {
  const { src } = state;
  let i = index;
  while (i < src.length && src[i] !== '"') {
    if (src[i] === '\\' && i + 1 < src.length && '$`"\\\n'.includes(src[i + 1])) {
      if (src[i + 1] !== '\n') word.value += src[i + 1];
      i += 2;
    } else if (src[i] === '$' || src[i] === '`') {
      i = scanExpansion(state, i, word);
      if (i === -1) return -1;
    } else {
      word.value += src[i];
      i++;
    }
  }
  return i < src.length ? i + 1 : -1;
}

/** Read one part of a word at `index` into `word`. The index after it, or -1 when a quote does not close. */
function scanWordPart(state, index, word) {
  const { src } = state;
  const ch = src[index];
  if (ch === '\\') {
    if (src[index + 1] !== '\n') word.value += src[index + 1] ?? '';
    return Math.min(index + 2, src.length);
  }
  if (ch === "'") {
    const close = src.indexOf("'", index + 1);
    if (close === -1) return -1;
    word.value += src.slice(index + 1, close);
    return close + 1;
  }
  if (ch === '"') return scanDoubleQuoted(state, index + 1, word);
  if (ch === '$' && src[index + 1] === '"') return scanDoubleQuoted(state, index + 2, word);
  if (ch === '$' && src[index + 1] === "'") {
    const quoted = stickyMatch(ANSI_C, src, index);
    if (!quoted) return -1;
    word.value += (decodeAnsiC(quoted[1]) ?? '').split('\0', 1)[0];
    return index + quoted[0].length;
  }
  if (ch === '$' || ch === '`') return scanExpansion(state, index, word);
  word.value += ch;
  return index + 1;
}

/**
 * The word at `start` as { start, end, value, plain }: `plain` when it has no quoting,
 * escapes or expansions. A process substitution is { substitution: true } with value null,
 * and a word whose quote or substitution does not close runs to the end with value null.
 */
function scanWord(state, start) {
  const { src } = state;
  const unterminated = { start, end: src.length, value: null, plain: false, unterminated: true };
  if ((src[start] === '<' || src[start] === '>') && src[start + 1] === '(') {
    if (state.nesting >= MAX_NESTING) return unterminated;
    state.nesting++;
    const end = parseNested(state, start + 2);
    state.nesting--;
    return end === -1 ? unterminated : { start, end, value: null, plain: false, substitution: true };
  }
  const word = { value: '', expands: false };
  let i = start;
  while (i < src.length && !METACHARACTER.test(src[i])) {
    i = scanWordPart(state, i, word);
    if (i === -1) return unterminated;
  }
  return { start, end: i, value: word.value, plain: !word.expands && src.slice(start, i) === word.value };
}

/** Skip blanks, backslash-newline continuations and a comment that starts a word. */
function skipBlanks(state) {
  const { src } = state;
  for (;;) {
    const ch = src[state.pos];
    if (ch === ' ' || ch === '\t') state.pos++;
    else if (ch === '\\' && src[state.pos + 1] === '\n') state.pos += 2;
    else if (ch === '#') {
      const newline = src.indexOf('\n', state.pos);
      state.pos = newline === -1 ? src.length : newline;
    } else return;
  }
}

/** Skip a quoted here-document's body: literal lines up to the delimiter line. */
function skipLiteralBody(state, { delimiter, stripTabs }) {
  const { src } = state;
  while (state.pos < src.length) {
    const newline = src.indexOf('\n', state.pos);
    const line = src.slice(state.pos, newline === -1 ? src.length : newline);
    state.pos = newline === -1 ? src.length : newline + 1;
    if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) return;
  }
}

/** The line at `from` with backslash-newlines joined, as text, and the index after its newline. */
function joinedLine(src, from, stripTabs) {
  let i = from;
  while (stripTabs && src[i] === '\t') i++;
  let line = '';
  while (i < src.length && src[i] !== '\n') {
    const next = src[i] === '\\' ? Math.min(i + 2, src.length) : i + 1;
    if (src.slice(i, next) !== '\\\n') line += src.slice(i, next);
    i = next;
  }
  return { line, end: Math.min(i + 1, src.length) };
}

/** Read past one line of an unquoted body, with its continued lines, reading the substitutions in it. */
function readExpandedLine(state, stripTabs) {
  const { src } = state;
  let i = state.pos;
  while (stripTabs && src[i] === '\t') i++;
  while (i < src.length && src[i] !== '\n') {
    if (src[i] === '\\') i = Math.min(i + 2, src.length);
    else if (src[i] === '$' || src[i] === '`') i = expansionEnd(state, i);
    else i++;
    if (i === -1) i = src.length;
  }
  state.pos = Math.min(i + 1, src.length);
}

/**
 * Read an unquoted here-document's body: its substitutions run, so their commands are read.
 * The delimiter line is matched as text first, since Bash does not expand it.
 */
function readExpandedBody(state, { delimiter, stripTabs }) {
  while (state.pos < state.src.length) {
    const plain = joinedLine(state.src, state.pos, stripTabs);
    if (plain.line === delimiter) {
      state.pos = plain.end;
      return;
    }
    readExpandedLine(state, stripTabs);
  }
}

/** After a newline, read past the bodies of the here-documents opened on the line before it. */
function skipHeredocBodies(state) {
  const pending = state.heredocs;
  state.heredocs = [];
  for (const heredoc of pending) {
    if (heredoc.expands) readExpandedBody(state, heredoc);
    else skipLiteralBody(state, heredoc);
    // A here-document opened inside a body's substitution has had its own body read there.
    state.heredocs = [];
  }
}

/** The next token: { type: 'end' }, { type: 'op', op }, { type: 'redirection', op } or { type: 'word', word }. */
function nextToken(state) {
  skipBlanks(state);
  const { src } = state;
  if (state.pos >= src.length) return { type: 'end' };
  if (src[state.pos] === '\n') {
    state.pos++;
    skipHeredocBodies(state);
    return { type: 'op', op: '\n' };
  }
  const redirection = stickyMatch(REDIRECTION, src, state.pos);
  if (redirection) {
    state.pos += redirection[0].length;
    return { type: 'redirection', op: redirection[1] ?? redirection[2] };
  }
  const operator = stickyMatch(OPERATOR, src, state.pos);
  if (operator) {
    state.pos += operator[0].length;
    return { type: 'op', op: operator[0] };
  }
  const word = scanWord(state, state.pos);
  state.pos = word.end;
  return { type: 'word', word };
}

/** Read a redirection's target, which is not a word of the command. A here-document's body is skipped later. */
function readRedirectionTarget(state, op) {
  const before = state.pos;
  const listed = { commands: state.commands.length, deferred: state.deferred.length };
  const token = nextToken(state);
  if (token.type !== 'word') {
    state.pos = before;
    return;
  }
  const heredoc = op === '<<' || op === '<<-';
  if (heredoc) {
    // Bash does not expand a here-document delimiter, so the commands written in it do not run.
    state.commands.length = listed.commands;
    state.deferred.length = listed.deferred;
  }
  if (heredoc && token.word.value !== null) {
    // Any quoting in the delimiter keeps the body literal.
    const expands = !/['"\\]/.test(state.src.slice(token.word.start, token.word.end));
    state.heredocs.push({ delimiter: token.word.value, stripTabs: op === '<<-', expands });
  }
}

function endCommand(state, context) {
  if (context.words.length > 0) addCommand(state, context.words);
  context.words = [];
  context.skip = false;
  context.skipName = false;
}

/** Track brace groups, and the one that is a function's body, at an unquoted { or }. */
function readBrace(state, context, value) {
  if (value === '{') {
    context.braces++;
    if (context.pendingBody) {
      context.functionBraces.push(context.braces);
      state.inFunction++;
    }
  } else if (context.braces > 0) {
    if (context.functionBraces.at(-1) === context.braces) {
      context.functionBraces.pop();
      state.inFunction--;
    }
    context.braces--;
  }
}

/** Handle an unquoted reserved word at the start of a command. True when it is one. */
function readKeyword(state, context, caseItem, value) {
  if (value === '{' || value === '}') readBrace(state, context, value);
  context.pendingBody = false;
  if (PREFIX_KEYWORDS.has(value)) return true;
  if (value === 'case') context.cases.push({ mode: 'header' });
  else if (value === 'esac' && caseItem) context.cases.pop();
  // The words of a for or select header are names and values, not a command.
  else if (value === 'for' || value === 'select') context.skip = true;
  else if (value === 'function') context.skipName = true;
  else return false;
  return true;
}

function addWord(state, context, word) {
  const caseItem = context.cases[context.cases.length - 1];
  if (caseItem && caseItem.mode !== 'body') {
    // The subject before `in`, then patterns, until `)` starts an item's commands.
    if (!word.plain) return;
    if (caseItem.mode === 'header' && word.value === 'in') caseItem.mode = 'pattern';
    else if (caseItem.mode === 'pattern' && word.value === 'esac') context.cases.pop();
    return;
  }
  if (context.skip) return;
  if (context.skipName) {
    context.skipName = false;
    context.pendingBody = true;
    return;
  }
  if (context.words.length === 0 && word.plain && readKeyword(state, context, caseItem, word.value)) return;
  context.pendingBody = false;
  context.words.push(word);
}

function openParen(state, context) {
  const emptyParens = /^[ \t]*\)/.exec(state.src.slice(state.pos, state.pos + 80));
  if (context.pendingBody && emptyParens) {
    // function name () body
    state.pos += emptyParens[0].length;
  } else if (state.src[state.pos] === '(' && context.words.length === 0) {
    // (( arithmetic )), also in for (( ... ))
    const end = balancedEnd(state, state.pos - 1, '(', ')');
    state.pos = end === -1 ? state.src.length : end;
  } else if (context.words.length > 0) {
    // name () body: the name is not a command
    context.words = [];
    context.definingName = true;
  } else {
    context.depth++;
    if (context.pendingBody) {
      // name () ( body ): a subshell as the function's body
      context.functionParens.push(context.depth);
      state.inFunction++;
      context.pendingBody = false;
    }
  }
}

/** Handle an operator. Returns 'close' when a `)` closes the list itself. */
function readOperator(state, context, op) {
  const caseItem = context.cases[context.cases.length - 1];
  if (caseItem && caseItem.mode !== 'body') {
    if (op === ')' && caseItem.mode === 'pattern') caseItem.mode = 'body';
    return null;
  }
  if (op === '(') {
    openParen(state, context);
    return null;
  }
  if (op === ')' && context.definingName) {
    context.definingName = false;
    context.pendingBody = true;
    return null;
  }
  endCommand(state, context);
  // A function's body may start on a later line.
  if (op !== '\n') context.pendingBody = false;
  if (CASE_ITEM_ENDS.has(op) && caseItem) caseItem.mode = 'pattern';
  if (op !== ')') return null;
  if (context.depth === 0) return 'close';
  if (context.functionParens.at(-1) === context.depth) {
    context.functionParens.pop();
    state.inFunction--;
  }
  context.depth--;
  return null;
}

/** Parse commands until the end, or until an unbalanced `)` when `nested`. True when that `)` was found. */
function parseList(state, nested) {
  const context = {
    words: [], skip: false, skipName: false, definingName: false, pendingBody: false,
    depth: 0, braces: 0, functionBraces: [], functionParens: [], cases: [],
  };
  for (;;) {
    const token = nextToken(state);
    if (token.type === 'end') {
      endCommand(state, context);
      return false;
    }
    if (token.type === 'redirection') readRedirectionTarget(state, token.op);
    else if (token.type === 'word') addWord(state, context, token.word);
    else if (readOperator(state, context, token.op) === 'close' && nested) return true;
  }
}

/**
 * The simple commands of `command`, in the order Bash starts them and then those in function
 * definitions, each a list of words { start, end, value, plain } with offsets in `command`.
 * @param {string} command
 * @returns {Array<Array<{start: number|null, end: number|null, value: string|null, plain: boolean}>>}
 */
function commandsOf(command) {
  const state = newState(command);
  parseList(state, false);
  return [...state.commands, ...state.deferred];
}

module.exports = { commandsOf };
