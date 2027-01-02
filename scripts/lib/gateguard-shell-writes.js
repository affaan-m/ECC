'use strict';

/**
 * The files a Bash command line writes through redirections and `tee`, read
 * statically, so GateGuard can ask the same first-touch facts for them as for
 * Write (#4688). Nothing is expanded or run.
 *
 * - Write redirections: `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, and `>&` when its
 *   target is a file rather than a descriptor (`>&2`, `>&-`), each with an
 *   optional descriptor (`2>log`).
 * - `tee` and its file operands, after its options and `--`.
 * - Commands in `$(...)`, backquotes and `<(...)`/`>(...)` are read too.
 *   Here-document bodies are data and are not read.
 * - Only targets whose text is known are returned: a word with a parameter,
 *   substitution, glob, leading `~` or `$'...'` quoting is skipped, as are
 *   `/dev/*` paths. After `cd`, `pushd` or `popd` the directory is unknown, so
 *   later relative targets are skipped.
 * - Other ways of writing a file (cp, sed -i, a script) are not recognized.
 */

const path = require('path');
const { splitShellSegments } = require('./shell-split');
const { extractCommandSubstitutions } = require('./shell-substitution');

// A write redirection, with an optional file descriptor (digits or {name}).
const WRITE_OPERATOR = /(?:\d+|\{[A-Za-z_]\w*\})?(&>>|&>|>>|>\||>&|<>|>)/y;
// A read redirection, whose word (a file or a here-document delimiter) is not written.
const READ_OPERATOR = /(?:\d+|\{[A-Za-z_]\w*\})?(<<<|<<-|<<|<&|<)/y;
const METACHARACTER = /[\s|&;()<>]/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Words before the command that run it: reserved words and plain wrappers.
const LEAD_WORDS = new Set(['!', '{', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', 'command', 'exec', 'sudo', 'nohup']);
const DIRECTORY_CHANGES = new Set(['cd', 'pushd', 'popd']);

function stickyMatch(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

/** The index after the `)` that balances the `(` at `index`, or the text's length. */
function closingParen(text, index) {
  let depth = 0;
  let quote = null;
  for (let i = index; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && quote !== "'") i++;
    else if (quote) quote = ch === quote ? null : quote;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i + 1;
  }
  return text.length;
}

/** Read a quoted part of a word at `index`: { text, end, known }. */
function readQuoted(text, index) {
  const quote = text[index];
  let value = '';
  let known = true;
  let i = index + 1;
  while (i < text.length && text[i] !== quote) {
    if (quote === '"' && text[i] === '\\' && '$`"\\\n'.includes(text[i + 1] ?? '')) {
      value += text[i + 1];
      i += 2;
    } else {
      if (quote === '"' && (text[i] === '$' || text[i] === '`')) known = false;
      value += text[i];
      i++;
    }
  }
  return { text: value, end: Math.min(i + 1, text.length), known: known && i < text.length };
}

/** The end of an unquoted expansion at `index` ($..., `...`), which makes its word unknown. */
function expansionEnd(text, index) {
  if (text[index] === '`') {
    const close = text.indexOf('`', index + 1);
    return close === -1 ? text.length : close + 1;
  }
  if (text[index + 1] === '(') return closingParen(text, index + 1);
  if (text[index + 1] === '{') {
    const close = text.indexOf('}', index + 2);
    return close === -1 ? text.length : close + 1;
  }
  if (text[index + 1] === "'") {
    const close = text.indexOf("'", index + 2);
    return close === -1 ? text.length : close + 1;
  }
  return index + 1;
}

/** The word at `index`, after quote removal: { value, end }, with value null when it is not known. */
function readWord(text, index) {
  let value = '';
  let known = text[index] !== '~';
  let i = index;
  while (i < text.length && !METACHARACTER.test(text[i])) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const part = readQuoted(text, i);
      value += part.text;
      known = known && part.known;
      i = part.end;
    } else if (ch === '\\') {
      value += text[i + 1] ?? '';
      i += 2;
    } else if (ch === '$' || ch === '`') {
      known = false;
      i = expansionEnd(text, i);
    } else {
      if ('*?['.includes(ch)) known = false;
      value += ch;
      i++;
    }
  }
  return { value: known ? value : null, end: Math.max(i, index + 1) };
}

/** The next token of a segment at `index`: { token, end }, or null at a comment or the end. */
function nextToken(segment, index) {
  let i = index;
  while (i < segment.length && /\s/.test(segment[i])) i++;
  if (i >= segment.length || segment[i] === '#') return null;
  const ch = segment[i];
  if ((ch === '<' || ch === '>') && segment[i + 1] === '(') {
    const end = closingParen(segment, i + 1);
    return { token: { type: 'word', value: null, body: segment.slice(i + 2, end - 1) }, end };
  }
  const write = stickyMatch(WRITE_OPERATOR, segment, i);
  if (write) return { token: { type: 'write', op: write[1] }, end: i + write[0].length };
  const read = stickyMatch(READ_OPERATOR, segment, i);
  if (read) return { token: { type: 'read' }, end: i + read[0].length };
  if (ch === '|' || ch === '(' || ch === ')' || ch === '&' || ch === ';') {
    return { token: { type: 'boundary' }, end: i + (segment[i + 1] === '&' && ch === '|' ? 2 : 1) };
  }
  const word = readWord(segment, i);
  return { token: { type: 'word', value: word.value }, end: word.end };
}

/** The tokens of one segment, and the process-substitution bodies in it. */
function tokensOf(segment) {
  const tokens = [];
  const bodies = [];
  for (let next = nextToken(segment, 0); next; next = nextToken(segment, next.end)) {
    tokens.push(next.token);
    if (next.token.body !== undefined) bodies.push(next.token.body);
  }
  return { tokens, bodies };
}

/** Split tokens into commands: { words, targets } with the redirection targets each writes. */
function commandsOf(tokens) {
  const commands = [];
  let current = { words: [], targets: [] };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type === 'boundary') {
      commands.push(current);
      current = { words: [], targets: [] };
    } else if (token.type === 'word') {
      current.words.push(token.value);
    } else {
      const target = tokens[index + 1] && tokens[index + 1].type === 'word' ? tokens[index + 1] : null;
      if (target) index++;
      const duplicate = token.op === '>&' && target && /^(?:\d+-?|-)$/.test(target.value ?? '');
      if (token.type === 'write' && target && !duplicate) current.targets.push(target.value);
    }
  }
  commands.push(current);
  return commands.filter(command => command.words.length > 0 || command.targets.length > 0);
}

/** The index of the word a command runs, after assignments, reserved words and plain wrappers. */
function commandIndex(words) {
  let index = 0;
  while (index < words.length && words[index] !== null && (ASSIGNMENT.test(words[index]) || LEAD_WORDS.has(words[index]))) index++;
  return index;
}

/** The files `tee` writes: its operands after its options, or after `--`. */
function teeTargets(args) {
  const targets = [];
  let options = true;
  for (const arg of args) {
    if (options && arg === '--') options = false;
    else if (options && arg !== null && arg.startsWith('-') && arg !== '-') continue;
    else {
      options = false;
      if (arg !== '-') targets.push(arg);
    }
  }
  return targets;
}

/** The files a command writes, and whether it changes the directory. */
function commandWrites(command) {
  const index = commandIndex(command.words);
  const program = command.words[index];
  const name = typeof program === 'string' ? path.posix.basename(program) : null;
  const tee = name === 'tee' ? teeTargets(command.words.slice(index + 1)) : [];
  return { targets: [...command.targets, ...tee], changesDirectory: DIRECTORY_CHANGES.has(name) };
}

/** A target the hook can place: known text, not a device, and not relative to an unknown directory. */
function isPlaceable(target, directoryKnown) {
  if (typeof target !== 'string' || target === '' || target.startsWith('/dev/')) return false;
  return directoryKnown || path.posix.isAbsolute(target) || path.win32.isAbsolute(target);
}

/** Collect the targets of a command line into `found`. Returns whether the directory is still known. */
function collectTargets(command, found, directoryKnown, nested) {
  let known = directoryKnown;
  for (const segment of splitShellSegments(command)) {
    const { tokens, bodies } = tokensOf(segment);
    const inner = nested ? bodies : [...bodies, ...extractCommandSubstitutions(segment)];
    for (const body of inner) collectTargets(body, found, known, true);
    for (const parsed of commandsOf(tokens)) {
      const writes = commandWrites(parsed);
      for (const target of writes.targets) if (isPlaceable(target, known)) found.add(target);
      if (writes.changesDirectory) known = false;
    }
  }
  return known;
}

/**
 * The files a Bash command line writes through redirections and tee, in order, each once.
 * @param {string} command
 * @returns {string[]}
 */
function shellWriteTargets(command) {
  if (typeof command !== 'string' || command === '') return [];
  const found = new Set();
  collectTargets(command, found, true, false);
  return [...found];
}

module.exports = { shellWriteTargets };
