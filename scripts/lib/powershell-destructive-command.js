'use strict';

/**
 * Pure PowerShell destructive-command classifier.
 *
 * This is deliberately a small policy parser rather than a PowerShell
 * interpreter. It understands the quoting, escaping, subexpression, and
 * nested-shell forms needed to make GateGuard and governance reach the same
 * decision without retaining raw command text.
 */

const { parseBoolean } = require('./hook-flags');
const { createHash } = require('crypto');
const {
  ROOT_SITE,
  addBlockBinding,
  addCall,
  addInvocation,
  addValueBinding,
  bindingScope,
  bodySite,
  comparePositions,
  countBefore,
  createBindingTimeline,
  evaluateCalls,
  nestedSite,
  payloadSite,
  positionAt,
  processSite,
} = require('./powershell-binding-order');

const RULE_IDS = Object.freeze({
  REMOVE_RECURSE: 'powershell.remove-item.recurse',
  REMOVE_FORCE: 'powershell.remove-item.force',
  REMOVE_WILDCARD: 'powershell.remove-item.wildcard',
  REMOVE_SPLAT: 'powershell.remove-item.splat',
  PIPELINE_RECURSE: 'powershell.remove-item.pipeline-recurse',
  CLEAR_CONTENT: 'powershell.clear-content',
  CLEAR_DISK: 'powershell.clear-disk',
  FORMAT_VOLUME: 'powershell.format-volume',
  DOTNET_DIRECTORY_DELETE: 'powershell.dotnet.directory-delete',
  DOTNET_FILE_DELETE: 'powershell.dotnet.file-delete',
  CMD_RECURSIVE_DELETE: 'powershell.cmd.recursive-delete',
  DYNAMIC_EXECUTION: 'powershell.dynamic-execution',
  SCAN_DEPTH_EXCEEDED: 'powershell.scan-depth-exceeded',
});

const DELETE_COMMANDS = new Set([
  'remove-item',
  'remove-itemproperty',
  'rp',
  'ri',
  'rm',
  'rmdir',
  'rd',
  'del',
  'erase',
]);

const POWERSHELL_COMMANDS = new Set(['powershell', 'pwsh']);
const CMD_DELETE_COMMANDS = new Set(['rd', 'rmdir', 'del', 'erase']);
const START_PROCESS_VALUE_PARAMETERS = new Set([
  'argumentlist',
  'credential',
  'environment',
  'filepath',
  'redirectstandarderror',
  'redirectstandardinput',
  'redirectstandardoutput',
  'verb',
  'windowstyle',
  'workingdirectory',
]);
const START_PROCESS_SWITCH_PARAMETERS = new Set([
  'loaduserprofile',
  'nonewwindow',
  'passthru',
  'usenewenvironment',
  'wait',
]);
const ALIAS_VALUE_PARAMETERS = new Set([
  'name', 'value', 'description', 'option', 'scope',
  'erroraction', 'warningaction', 'informationaction', 'progressaction',
  'errorvariable', 'warningvariable', 'informationvariable',
  'outvariable', 'outbuffer', 'pipelinevariable',
]);
const ALIAS_SWITCH_PARAMETERS = new Set([
  'force', 'passthru', 'whatif', 'confirm', 'verbose', 'debug',
]);
const ALIAS_PARAMETER_ABBREVIATIONS = Object.freeze({
  ea: 'erroraction', wa: 'warningaction', infa: 'informationaction', proga: 'progressaction',
  ev: 'errorvariable', wv: 'warningvariable', iv: 'informationvariable',
  ov: 'outvariable', ob: 'outbuffer', pv: 'pipelinevariable',
  wi: 'whatif', cf: 'confirm', vb: 'verbose', db: 'debug',
});
const MAX_SCAN_DEPTH = 4;
// Script blocks ({...}) are substrings of source that is already being scanned, so
// they do not spend the budget above. Parenthesized values still do, because they
// can produce the text of a command that the scan has to recover.
const MAX_BLOCK_DEPTH = 32;
const MAX_CONTEXT_LENGTH = 4096;
const DYNAMIC_EXECUTION_MARKER = '__ecc_dynamic_execution__';
const STOP_PARSING_OPERATOR = '--%__ecc_operator__';
// Stands for a `#` or `<#` that is text. It is no longer, so the command never grows.
const COMMENT_OPENER_IN_WORD = '_';

function normalizeSmartQuotes(value) {
  return String(value || '')
    // PowerShell takes only ASCII dashes for its stop-parsing token.
    .replace(/[-\u2013\u2014\u2015]{2}%/g, token => (token === '--%' ? token : STOP_PARSING_OPERATOR))
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-');
}

function commandBasename(value) {
  const parts = String(value || '').split(/[\\/]/);
  return (parts[parts.length - 1] || '').replace(/\.exe$/i, '').toLowerCase();
}

function isParameterPrefix(token, parameter) {
  const raw = String(token || '');
  if (!raw.startsWith('-')) return false;
  const name = raw.replace(/^-+/, '').split(':')[0].toLowerCase();
  return name.length > 0 && parameter.startsWith(name);
}

function isEnabledSwitch(token, parameter) {
  if (!isParameterPrefix(token, parameter)) return false;
  const separator = String(token).indexOf(':');
  if (separator === -1) return true;
  return !/^\$?(?:false|null|0)$/i.test(String(token).slice(separator + 1));
}

function isEncodedCommandFlag(token) {
  return isParameterPrefix(token, 'encodedcommand');
}

function isCommandFlag(token) {
  const name = String(token || '').replace(/^-+/, '').split(':')[0].toLowerCase();
  return isParameterPrefix(token, 'command') ||
    isParameterPrefix(token, 'commandwithargs') || name === 'cwa';
}

/**
 * Shared inert-region tracking for the character scanners below. Comments,
 * `${}` variable names, quoted strings, and backtick escapes never contain
 * container delimiters or here-string openers, so every scanner skips them
 * the same way.
 */
function createLexState() {
  return {
    quote: null,
    lineComment: false,
    blockComment: false,
    bracedVariable: false,
    comment: false,
  };
}

/**
 * Consume the character at `index` when it belongs to an open inert region.
 * Returns the last index consumed, or -1 when the character is live and the
 * caller must interpret it. `state.comment` reports whether the consumed run
 * is comment text.
 */
function consumeInertChar(state, input, index) {
  const char = input[index];
  const next = input[index + 1];
  state.comment = false;
  if (state.lineComment) {
    if (char === '\n' || char === '\r') {
      state.lineComment = false;
    } else {
      state.comment = true;
    }
    return index;
  }
  if (state.blockComment) {
    if (char === '#' && next === '>') {
      state.blockComment = false;
      state.comment = true;
      return index + 1;
    }
    state.comment = char !== '\n' && char !== '\r';
    return index;
  }
  if (state.bracedVariable) {
    if (char === '`') return index + 1;
    if (char === '}') state.bracedVariable = false;
    return index;
  }
  if (state.quote === "'") {
    if (char === "'" && next === "'") return index + 1;
    if (char === "'") state.quote = null;
    return index;
  }
  if (char === '`') return index + 1;
  if (state.quote === '"') {
    if (char === '"') state.quote = null;
    return index;
  }
  return -1;
}

/**
 * Open an inert region at a live character. Returns the last index consumed,
 * or -1 when the character does not start a region.
 */
function openInertRegion(state, input, index) {
  const char = input[index];
  const next = input[index + 1];
  state.comment = false;
  if (char === "'" || char === '"') {
    state.quote = char;
    return index;
  }
  if (char === '$' && next === '{') {
    state.bracedVariable = true;
    return index + 1;
  }
  if (char === '<' && next === '#') {
    state.blockComment = true;
    state.comment = true;
    return index + 1;
  }
  if (char === '#') {
    state.lineComment = true;
    state.comment = true;
    return index;
  }
  return -1;
}

function hereStringOpenerLineEnd(input, index) {
  let openerLineEnd = index + 2;
  while (input[openerLineEnd] === ' ' || input[openerLineEnd] === '\t') openerLineEnd += 1;
  if (input[openerLineEnd] === '\r' && input[openerLineEnd + 1] === '\n') openerLineEnd += 1;
  return openerLineEnd;
}

function hereStringClosingEnd(input, openerLineEnd, quote) {
  for (let lineStart = openerLineEnd + 1; lineStart < input.length;) {
    let contentStart = lineStart;
    while (input[contentStart] === ' ' || input[contentStart] === '\t') contentStart += 1;
    if (input[contentStart] === quote && input[contentStart + 1] === '@') {
      return contentStart + 2;
    }
    while (lineStart < input.length && input[lineStart] !== '\n') lineStart += 1;
    if (lineStart < input.length) lineStart += 1;
  }
  return -1;
}

// Expandable here-strings execute their unescaped subexpressions while the
// string value is being formed, independently of any later consumer.
function collectHereStringSubexpressions(input, start, end, executablePayloads, stopParsing) {
  for (let offset = start; offset < end; offset += 1) {
    if (input[offset] === '`') {
      offset += 1;
      continue;
    }
    if (input[offset] !== '$' || input[offset + 1] !== '(') continue;
    const group = readBalancedGroup(input, offset + 1, '(', ')', stopParsing);
    if (!group || group.end > end) break;
    executablePayloads.push(group.body);
    offset = group.end - 1;
  }
}

function applyReplacements(output, replacements) {
  let normalized = '';
  let cursor = 0;
  for (const replacement of replacements) {
    normalized += output.slice(cursor, replacement.start).join('');
    normalized += replacement.value;
    cursor = replacement.end;
  }
  return normalized + output.slice(cursor).join('');
}

function isStopParsingToken(input, index) {
  if (!input.startsWith('--%', index)) return false;
  const after = input[index + 3];
  return after === undefined || (/[\s\u0085;,(){}|&]/.test(after) && after !== '\uFEFF');
}

// What an expression statement starts with. Other text is a command name, such as
// `7z`, `-a` and `1.a`.
const NUMBER = new RegExp(
  String.raw`[+-]?(?:0x[\da-f]+|0b[01]+|(?:\d+\.(?!\.)\d*|\d+(?!\.[^.])|\.\d+)(?:e[+-]?\d+)?)` +
  String.raw`(?:u?[lsyn]|u|d)?(?:[kmgtp]b)?(?=[\s{}();,|&!%*+\-/<=>#\].]|$)`,
  'iy'
);
const EXPRESSION_START = /[$[({@"',]|!(?![\p{L}\p{Nd}_.\\/])|-(?:[ic]?split|join|b?not)\b|[+-](?![\p{L}\p{Nd}_.])/iuy;
const BREAK_LABEL = /[ \t]*[\p{L}_][\p{L}\p{Nd}_]*(?=[\s#;|&)}]|<#|$)/uy;
// Keywords whose statement ends with its block or parentheses: 1 opens a list of
// names, 2 may end at `)`. After a pipe `foreach` is a command.
const BLOCK_KEYWORD = new RegExp(
  String.raw`(?::\w+[ \t]+)?(?:(class|enum)|(param|until|while)|begin|catch|clean|data|do|dynamicparam|else|elseif|` +
  String.raw`end|filter|finally|for|foreach|function|if|process|switch|trap|try|workflow)(?=[\s{}();,|&]|$)`,
  'iy'
);

// The tokens of a command that end before a blank or delimiter does. What follows
// them starts a new argument, unless it is a member of a value.
const MEMBER_NAME = /(?:\.|::)(?:`\r?\n)*[\p{L}_][\p{L}\p{Nd}_]*/uy;
// The `.` or `::` of a value before a member name that is quoted or a variable,
// or before a block comment. After the comment the member name may follow past
// blanks, line breaks and more comments.
const MEMBER_ACCESS_BEFORE_NAME = /(?:\.|::)(?:`\r?\n)*(?=<#|["'$])/y;
const DUE_MEMBER_NAME = /[\p{L}_][\p{L}\p{Nd}_]*/uy;
const REDIRECTION = /[1-6*]>&[12]|([1-6*]?>>?|<)/y;
const VALUE_BEFORE_MEMBER = /(?:\$\{(?:`[^]|[^`}])*\}(?=\.|\[)|[$@][\p{L}\p{Nd}_][\p{L}\p{Nd}_?]*(?::(?!:)[\p{L}\p{Nd}_?]*)*(?=\.|\[|::))/uy;
const LONE_CHARACTER = /\$(?=\()|\.(?=["'$(])|@(?![\p{L}\p{Nd}_?$^:])|\]/uy;
// A parameter (`-a`) or a label (`:a`). A backtick at the end of the line is part
// of it, so the line break after that ends the statement.
const PARAMETER_NAME = /(?:-[\p{L}_?]|:[\p{L}_])[^\s{}();,|&.[:'"`]*/uy;

function matchAt(pattern, input, index) {
  pattern.lastIndex = index;
  return pattern.exec(input);
}

// Follows what PowerShell reads, per open group. `mode` says whether the
// statement is a command or an expression (`value`), and `word` what the next
// character continues: the `text` of an argument, a `value` that a member may
// follow, the `member` name that is due, the `last` word of a statement, or nothing. Up to `next` it is in a
// token, and `after` that is the word. `open` is what has to follow: the `name` of
// a command after `&`, or a `value`, as after a comma.
function createWordLevel(close, isNames = false) {
  return {
    close, isNames, mode: '', start: -1, ends: '', holdsNames: false, isPipelined: false, hasLabel: false,
    word: '', next: -1, after: '', open: '',
  };
}

function createWordTracker() {
  return { levels: [createWordLevel('')], last: -1 };
}

function currentWordLevel(tracker, index) {
  const level = tracker.levels[tracker.levels.length - 1];
  if (level.next !== -1 && index >= level.next) {
    level.word = level.after;
    level.next = -1;
  }
  return level;
}

function endStatement(level) {
  level.mode = '';
  level.word = '';
  level.open = '';
  level.hasLabel = false;
}

// A comma goes on with its list on the next line, and `$x.` with a member name.
function continuesOnNextLine(tracker, level, input) {
  const { last } = tracker;
  return input[last] === ',' ||
    (level.mode === 'value' && (input[last] === '.' || input.slice(last - 1, last + 1) === '::'));
}

// Whether a statement starts after the blank at `index`: past `return`, a label
// or `foreach ($x in`.
function startsStatementAfter(level, input, index) {
  if (level.hasLabel) return true;
  if (level.mode === 'value') return level.close === ')' && /^\sin$/i.test(input.slice(index - 3, index));
  if (level.isPipelined || index - level.start > 8) return false;
  const word = input.slice(level.start, index);
  level.hasLabel = /^(?:break|continue)$/i.test(word) && matchAt(BREAK_LABEL, input, index) !== null;
  if (level.hasLabel) level.mode = 'value';
  return !level.hasLabel && /^(?:break|continue|exit|return|throw)$/i.test(word);
}

// A blank ends a word, and a line break also a statement. Neither ends the wait
// for a member name.
function trackBlank(tracker, level, input, index) {
  if (level.word === 'member') return;
  level.word = '';
  const isLineBreak = /[\r\n]/.test(input[index]);
  if (isLineBreak && continuesOnNextLine(tracker, level, input)) return;
  if (isLineBreak) level.assigned = false;
  if (isLineBreak || (tracker.last === index - 1 && startsStatementAfter(level, input, index))) endStatement(level);
}

function closeWordLevel(tracker, index, char) {
  if (tracker.levels.length > 1) {
    const { inText } = tracker.levels.pop();
    const level = currentWordLevel(tracker, index);
    level.word = inText ? 'text' : 'value';
    if (level.ends.includes(char)) endStatement(level);
  }
}

// Notes a character that ends a group, a statement or a word, if it is one.
function trackDelimiter(tracker, level, input, index) {
  const char = input[index];
  if (char === ')' || char === '}') {
    if (level.close === ']') tracker.levels.pop();
    closeWordLevel(tracker, index, char);
    return true;
  }
  if (char === ']' && level.close === ']') {
    closeWordLevel(tracker, index, char);
    return true;
  }
  if (char === ',') {
    level.word = '';
    level.open = 'value';
    return true;
  }
  const isAssignment = char === '=' && level.mode === 'value';
  if (!isAssignment && !/[;|&]/.test(char)) return false;
  const isCall = char === '&' && !(tracker.last === index - 1 && input[index - 1] === '&') && !level.mode;
  endStatement(level);
  level.assigned = isAssignment || (level.assigned && char !== ';');
  if (isCall) {
    level.mode = 'command';
    level.start = index;
    level.open = 'name';
  }
  return true;
}

function startStatement(tracker, level, input, index) {
  const { last } = tracker;
  level.start = index;
  // Past a pipe or `(` a keyword is a command name.
  level.isPipelined = (input[last] === '|' && input[last - 1] !== '|') ||
    (input[last] === '(' && !/[$@]/.test(input[last - 1] || ''));
  const keyword = level.isPipelined ? null : matchAt(BLOCK_KEYWORD, input, index);
  if (keyword) level.ends = keyword[2] ? ')}' : '}';
  else if (input[index] !== '{') level.ends = '';
  level.holdsNames = Boolean(keyword && keyword[1]);
  const isValue = level.holdsNames || (level.isNames && !level.assigned) ||
    (!/^[1-6]>&[12]/.test(input.slice(index, index + 4)) && matchAt(NUMBER, input, index)) ||
    matchAt(EXPRESSION_START, input, index);
  level.mode = isValue ? 'value' : 'command';
}

function trackExpression(level, input, index) {
  if (input[index] === '>') {
    if (/^>&[12]/.test(input.slice(index, index + 3))) {
      level.next = index + 3;
      level.after = '';
    } else {
      // What follows a redirection is read as an argument.
      level.mode = 'command';
      level.word = '';
      level.open = 'value';
    }
    return;
  }
  const number = /[\w$.:)\]]/.test(input[index - 1] || '') ? null : matchAt(NUMBER, input, index);
  if (!number) return;
  level.next = index + number[0].length;
  level.after = '';
}

// The token that starts an argument at `index`: its length, and the word it leaves.
function readArgumentStart(input, index) {
  if (/["']/.test(input[index])) return { length: 1, after: 'value' };
  if (input[index] === '@' && /["']/.test(input[index + 1] || '')) return { length: 1, after: 'value' };
  const redirection = matchAt(REDIRECTION, input, index);
  if (redirection) return { length: redirection[0].length, after: '', open: redirection[1] && 'value' };
  const value = matchAt(VALUE_BEFORE_MEMBER, input, index);
  if (value) return { length: value[0].length, after: 'value' };
  if (matchAt(LONE_CHARACTER, input, index)) return { length: 1, after: '' };
  const parameter = matchAt(PARAMETER_NAME, input, index);
  if (!parameter) return { length: 1, after: 'text' };
  const { length } = parameter[0];
  const next = input[index + length] || '';
  const isLabel = parameter[0].startsWith(':');
  if (next === ':' && !isLabel) return { length: length + 1, after: '', open: 'value' };
  const ends = (/[.[]/.test(next) && !isLabel) || (/[({]/.test(next) && parameter[0].endsWith('$'));
  if (/^`[\r\n]/.test(input.slice(index + length, index + length + 2))) return { length, after: 'last' };
  return { length, after: ends ? '' : 'text' };
}

// The token that goes on with a value, or the member name that is due: its
// length, and the word it leaves. Null when the argument starts another token.
function readMemberToken(level, input, index) {
  const name = (level.word === 'value' && matchAt(MEMBER_NAME, input, index)) ||
    (level.word === 'member' && matchAt(DUE_MEMBER_NAME, input, index));
  if (name) return { length: name[0].length, after: 'value' };
  const access = level.word === 'value' && matchAt(MEMBER_ACCESS_BEFORE_NAME, input, index);
  return access ? { length: access[0].length, after: 'member' } : null;
}

function trackArgument(level, input, index) {
  if (level.word === 'text') return;
  const token = readMemberToken(level, input, index) || readArgumentStart(input, index);
  level.word = 'text';
  level.next = index + token.length;
  level.after = token.after;
  // A name or value that is due takes what stands there, also `>` or `-a:`.
  const isDue = level.open !== '' || index === level.start;
  level.open = (!isDue && token.open) || '';
  if (index === level.start && /^\.[\s"'$({]/.test(input.slice(index, index + 2))) level.open = 'name';
}

// `[` opens an index after a value. Attribute arguments (`[Alias(`) and `@{` hold
// names.
function openWordLevel(tracker, level, input, index) {
  const char = input[index];
  const before = input[index - 1] || '';
  const isAttribute = char === '(' && level.mode === 'value' &&
    /\[[\w.]+$/.test(input.slice(Math.max(0, index - 128), index));
  const isNames = isAttribute || (char === '{' && (before === '@' || level.holdsNames));
  const opened = createWordLevel({ '(': ')', '{': '}', '[': ']' }[char], isNames);
  opened.inText = char === '(' && before === '$' && level.mode === 'command' && level.word === 'text';
  level.word = '';
  level.open = '';
  tracker.levels.push(opened);
}

// Notes a live character, or the one that opens quoted or escaped text.
function trackWord(tracker, state, input, index) {
  if (state.comment) return;
  const char = input[index];
  const level = currentWordLevel(tracker, index);
  if (index < level.next) return;
  if (/[\s\u0085]/.test(char) && char !== '\uFEFF') {
    trackBlank(tracker, level, input, index);
    return;
  }
  if (!trackDelimiter(tracker, level, input, index)) {
    if (!level.mode) startStatement(tracker, level, input, index);
    const opensIndex = char === '[' && level.mode === 'command' && level.word === 'value';
    if (char === '(' || char === '{' || opensIndex) openWordLevel(tracker, level, input, index);
    else if (level.mode === 'command') trackArgument(level, input, index);
    else trackExpression(level, input, index);
  }
  tracker.last = index;
}

// Escaped text is part of a word, and an escaped line break only of one that is
// open. Quoted text was noted where it opened.
function trackInertCharacter(tracker, state, input, index) {
  if (input[index] !== '`' || state.quote || state.blockComment || state.bracedVariable || state.comment) return;
  const isLineBreak = /[\r\n]/.test(input[index + 1] || '\n');
  const level = currentWordLevel(tracker, index);
  if (!isLineBreak) trackWord(tracker, state, input, index);
  else if (level.word === 'last') endStatement(level);
  else if (level.word === 'value') level.word = '';
}

// Opens an inert region like `openInertRegion`, but reads `# comment` at once, so
// that the line break after it is live.
function openTrackedRegion(tracker, state, input, index) {
  const end = openInertRegion(state, input, index);
  trackWord(tracker, state, input, index);
  if (!state.lineComment) return end;
  state.lineComment = false;
  let lineEnd = index;
  while (lineEnd < input.length && !/[\r\n]/.test(input[lineEnd])) lineEnd += 1;
  return lineEnd - 1;
}

// In a command `#` and `<#` go on with the word before them (`C#`, `$x<#`).
// Elsewhere they start a comment, and this is null.
function readCommentOpenerInWord(tracker, input, index, stopParsing) {
  if (!stopParsing || (input[index] !== '#' && !input.startsWith('<#', index))) return null;
  const level = currentWordLevel(tracker, index);
  if (level.mode !== 'command' || level.word !== 'text') return null;
  stopParsing.found = true;
  return { start: index, end: index + (input[index] === '#' ? 1 : 2), value: COMMENT_OPENER_IN_WORD };
}

// The tail ends at a line break, or outside double quotes at a pipe or `&&`.
function stopParsingTailEnd(input, start) {
  let end = start;
  for (let quoted = false; end < input.length; end += 1) {
    const char = input[end];
    if (char === '\r' || char === '\n') break;
    if (!quoted && (char === '|' || input.startsWith('&&', end))) break;
    if (char === '"') quoted = !quoted;
  }
  return end;
}

// What one scan knows about stop-parsing tokens and comment openers: whether it
// read anything `main` does not, the tails it took out of the text, how a child
// PowerShell is handed one (`split`), whether one was (`childTail`), and how many
// of those around the text being scanned read differently by it (`splitTails`). The words
// that stand for the tails carry a digest of the command, so nothing the command
// spells, plainly or encoded, can be taken for one of them.
function createStopParsing(command, split = 0) {
  const digest = createHash('sha256').update(command).digest('hex').slice(0, 16);
  return {
    tailName: `__ecc_stop_parsing_tail_${digest}_`, split, found: false, tails: [], childTail: false, splitTails: 0,
  };
}

/**
 * The stop-parsing token `--%` passes the rest of its line to a native command
 * as written. Take that text out and leave a word naming it, so no scanner
 * reads it as PowerShell and a nested scan cannot normalize it again. The
 * commands that run it look it up with `withStopParsingTail`. In an expression
 * `--%` is the operators `--` and `%`, and after a comma or `-Name:` an argument.
 */
function readStopParsingToken(tracker, input, index, stopParsing) {
  if (!stopParsing || !isStopParsingToken(input, index)) return null;
  const level = currentWordLevel(tracker, index);
  if (level.mode === 'command' && level.word === 'text') return null;
  stopParsing.found = true;
  if (level.mode !== 'command' || level.open === 'value') {
    return { start: index, end: index + 3, value: STOP_PARSING_OPERATOR };
  }
  const end = stopParsingTailEnd(input, index + 3);
  stopParsing.tails.push(input.slice(index + 3, end));
  return { start: index, end, value: ` ${stopParsing.tailName}${stopParsing.tails.length - 1}__ ` };
}

// The scanners end a statement at every line break. Where one of these words made
// the text differ from what `main` reads, a list goes on after its comma.
function readListLineBreak(tracker, input, index, stopParsing) {
  if (!stopParsing?.found || !/[\r\n]/.test(input[index]) || input[tracker.last] !== ',') return null;
  return { start: index, end: index + 1, value: ' ' };
}

function readReplacedWord(tracker, input, index, stopParsing) {
  return readCommentOpenerInWord(tracker, input, index, stopParsing) ||
    readStopParsingToken(tracker, input, index, stopParsing) ||
    readListLineBreak(tracker, input, index, stopParsing);
}

// Words of a native command line: double quotes group. Backslashes before a
// quote count in pairs, each pair one backslash, and an odd one left over makes
// the quote a character of the word; anywhere else a backslash is itself. `""`
// inside quotes is one quote character. After it pwsh is still inside the
// quotes and Windows PowerShell is outside them (`doubledQuoteCloses`).
function splitNativeArguments(text, doubledQuoteCloses = false) {
  const words = [];
  let word = null;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') {
      let run = 1;
      while (text[index + run] === '\\') run += 1;
      const beforeQuote = text[index + run] === '"';
      const escapesQuote = beforeQuote && run % 2 === 1;
      word = `${word ?? ''}${'\\'.repeat(beforeQuote ? Math.floor(run / 2) : run)}${escapesQuote ? '"' : ''}`;
      index += escapesQuote ? run : run - 1;
    } else if (char === '"' && quoted && text[index + 1] === '"') {
      word += '"';
      index += 1;
      quoted = !doubledQuoteCloses;
    } else if (char === '"') {
      word = word ?? '';
      quoted = !quoted;
    } else if (!quoted && /\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = `${word ?? ''}${char}`;
    }
  }
  return word === null ? words : [...words, word];
}

// The ways a tail reaches a child PowerShell. Windows PowerShell, and a later
// one in its Legacy mode, pass it as written and the child splits it: pwsh, then
// Windows PowerShell. Otherwise PowerShell 7.3 and later split it at spaces and
// pass each word as it is written, quotes included.
const STOP_PARSING_TAIL_SPLITS = [
  tail => splitNativeArguments(tail),
  tail => splitNativeArguments(tail, true),
  tail => tail.split(' ').filter(Boolean),
];

// Without a quote, or a blank other than a space, they all give the same words.
const STOP_PARSING_SPLITS_DIFFER = /"|[^\S ]/;

// Whether a child PowerShell took a tail that these ways do not all read alike.
function hasOtherTailSplits(stopParsing) {
  return stopParsing.childTail && stopParsing.tails.some(tail => STOP_PARSING_SPLITS_DIFFER.test(tail));
}

// The tail that each token names, or null.
function stopParsingTailsOf(tokens, state) {
  const { tails = [], tailName } = state?.stopParsing || {};
  return tokens.map(token => {
    const word = String(token);
    if (!tailName || !word.startsWith(tailName)) return null;
    const number = word.slice(tailName.length).match(/^(\d+)__$/);
    return (number && tails[Number(number[1])]) ?? null;
  });
}

// Replaces each word that names a stop-parsing tail with the words of the tail,
// marked as single-quoted: this PowerShell expands nothing in them.
function withStopParsingTail(tokens, state, split) {
  const words = stopParsingTailsOf(tokens, state).map(tail => (tail === null ? null : split(tail)));
  if (words.every(entry => entry === null)) return tokens;
  const expand = (values, replace) => tokens.flatMap((_, index) => (
    words[index] === null ? [values?.[index]] : words[index].map(replace)
  ));
  return Object.defineProperties(expand(tokens, word => word), {
    quoteKinds: { value: expand(tokens.quoteKinds, () => "'") },
    tokenSources: { value: expand(tokens.tokenSources, word => word) },
    inlineValueQuoteKinds: { value: expand(tokens.inlineValueQuoteKinds, () => "'") },
  });
}

// `payloadOffsets` takes, for each payload, where its literal starts in the result.
function normalizeHereStrings(input, executablePayloads = [], stopParsing = null, payloadOffsets = []) {
  let lengthChange = 0;
  // One entry per UTF-16 code unit, so lexer offsets index it directly.
  const output = input.split('');
  const replacements = [];
  const state = createLexState();
  const tracker = createWordTracker();

  for (let index = 0; index < input.length - 1; index += 1) {
    const inertEnd = consumeInertChar(state, input, index);
    if (inertEnd !== -1) {
      trackInertCharacter(tracker, state, input, index);
      index = inertEnd;
      continue;
    }

    const replacedWord = readReplacedWord(tracker, input, index, stopParsing);
    if (replacedWord) {
      trackWord(tracker, state, input, index);
      replacements.push(replacedWord);
      lengthChange += replacedWord.value.length - (replacedWord.end - replacedWord.start);
      index = replacedWord.end - 1;
      continue;
    }

    const quote = input[index + 1];
    if (input[index] !== '@' || (quote !== "'" && quote !== '"')) {
      const regionEnd = openTrackedRegion(tracker, state, input, index);
      if (regionEnd !== -1) index = regionEnd;
      continue;
    }
    trackWord(tracker, state, input, index);

    const openerLineEnd = hereStringOpenerLineEnd(input, index);
    if (input[openerLineEnd] !== '\n') {
      if (openerLineEnd >= input.length) break;
      continue;
    }

    const closingEnd = hereStringClosingEnd(input, openerLineEnd, quote);
    const contentEnd = closingEnd === -1 ? input.length : closingEnd - 2;
    const content = input.slice(openerLineEnd + 1, contentEnd);

    // Represent a here-string as one ordinary literal token. Standalone
    // literals remain inert, while static consumers such as Invoke-Expression
    // and `pwsh -Command -` can recover the value from normal token flow.
    const end = closingEnd === -1 ? input.length : closingEnd;
    const value = `'${content.replace(/'/g, "''")}'`;
    replacements.push({ end, start: index, value });
    if (quote === '"') {
      const known = executablePayloads.length;
      collectHereStringSubexpressions(input, openerLineEnd + 1, contentEnd, executablePayloads, stopParsing);
      for (let added = known; added < executablePayloads.length; added += 1) payloadOffsets.push(index + lengthChange);
    }
    lengthChange += value.length - (end - index);

    if (closingEnd === -1) break;
    index = closingEnd - 1;
  }

  if (replacements.length === 0) return output.join('');
  return applyReplacements(output, replacements);
}

function blankRange(output, start, end) {
  for (let offset = start; offset <= end; offset += 1) {
    if (output[offset] !== '\n' && output[offset] !== '\r') output[offset] = ' ';
  }
}

function stripPowerShellComments(input) {
  const output = input.split('');
  const state = createLexState();

  for (let index = 0; index < input.length; index += 1) {
    let end = consumeInertChar(state, input, index);
    if (end === -1) end = openInertRegion(state, input, index);
    if (end === -1) continue;
    if (state.comment) blankRange(output, index, end);
    index = end;
  }

  return output.join('');
}

/**
 * Read one balanced PowerShell container. Quotes do not affect delimiter
 * balance, and a backtick protects exactly the following character. Callers
 * stop after the first unmatched opener, which keeps malformed input linear.
 * With `stopParsing`, a `#` or `<#` inside a word is text. The scan without it reads
 * the comment.
 */
function readBalancedGroup(input, openingIndex, open, close, stopParsing = null) {
  let depth = 1;
  const state = createLexState();
  const tracker = stopParsing && createWordTracker();
  // The tails stay in the body, which is scanned on its own.
  const reading = stopParsing && { ...stopParsing, tails: [] };

  for (let index = openingIndex + 1; index < input.length; index += 1) {
    let end = consumeInertChar(state, input, index);
    if (end !== -1) {
      if (tracker) trackInertCharacter(tracker, state, input, index);
      index = end;
      continue;
    }

    const word = readReplacedWord(tracker, input, index, reading);
    if (word) {
      stopParsing.found = true;
      trackWord(tracker, state, input, index);
      index = word.end - 1;
      continue;
    }

    end = tracker ? openTrackedRegion(tracker, state, input, index) : openInertRegion(state, input, index);
    if (end !== -1) {
      index = end;
      continue;
    }

    const char = input[index];
    if (char === open) {
      depth += 1;
    } else if (char === close) {
      depth -= 1;
      if (depth === 0) {
        return {
          body: input.slice(openingIndex + 1, index),
          end: index + 1,
        };
      }
    }
  }

  return null;
}

/**
 * Decide whether a script block is executed at its declaration site. Function
 * and variable declarations remain inert, while call operators, control-flow
 * clauses, and common script-block-consuming commands execute their bodies.
 */
function currentClause(prefix) {
  const clauseStart = Math.max(
    prefix.lastIndexOf(';'),
    prefix.lastIndexOf('\n'),
    prefix.lastIndexOf('\r')
  );
  return prefix.slice(clauseStart + 1).trim();
}

function invokesContainerResult(prefix, options = {}) {
  const clause = currentClause(prefix);
  const pipelineStart = clause.lastIndexOf('|');
  const pipelineCommand = clause.slice(pipelineStart + 1).trim();
  const isForeachLoopHeader = Boolean(options.groupingExpression) &&
    pipelineStart === -1 &&
    /^foreach$/i.test(pipelineCommand);
  return /(?:^|\s)(?:&|\.)\s*$/.test(clause) ||
    /\.\s*(?:foreach|where)\s*$/i.test(clause) ||
    /-(?:action|begin|command|end|expression|filter|initializationscript|parallel|process|scriptblock)(?:\s*:\s*)?$/i.test(clause) ||
    (!isForeachLoopHeader &&
      /^(?:(?:[\w.-]+\\)?(?:foreach-object|where-object|foreach|where|invoke-command|start-job|measure-command)|%|\?)(?:\s|$)/i.test(pipelineCommand));
}

function invokesDynamicResult(prefix, options = {}) {
  return invokesContainerResult(prefix, options) ||
    /(?:^|\s)(?:iex|invoke-expression)\s*$/i.test(currentClause(prefix));
}

function deferredScriptBlockName(prefix) {
  const clause = currentClause(prefix);
  const functionMatch = clause.match(/^(?:function|filter|workflow)\s+(?:(?:global|local|script|private):)?([A-Za-z_][\w-]*)\b/i);
  if (functionMatch) return functionMatch[1].toLowerCase();
  const classMatch = clause.match(/^class\s+([A-Za-z_][\w-]*)\b/i);
  if (classMatch) return `__class__:${classMatch[1].toLowerCase()}`;
  const variableMatch = clause.match(
    /^((?:\$\{[^}]+\}|\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\[[^\]]+\]|\.[A-Za-z_][\w-]*)*))\s*=\s*$/
  );
  return variableMatch ? variableMatch[1].toLowerCase() : null;
}

function isExecutableScriptBlock(prefix, options = {}) {
  if (options.executeBareScriptBlocks) return true;
  const clause = currentClause(prefix);
  const pipelineStart = clause.lastIndexOf('|');
  const pipelineCommand = clause.slice(pipelineStart + 1).trim();

  if (invokesContainerResult(prefix)) return true;
  if (/^(?:if|elseif|else|for|foreach|while|do|switch|default|try|catch|finally|trap|begin|process|end|dynamicparam|clean)\b/i.test(clause)) {
    return true;
  }
  return /^(?:(?:[\w.-]+\\)?(?:foreach-object|where-object|foreach|where|invoke-command|start-job|measure-command)|%|\?)(?:\s|$)/i.test(pipelineCommand);
}

function isInvokedAfterContainer(input, end) {
  let index = end;
  const skipSpacing = () => {
    while (index < input.length) {
      if (/\s/.test(input[index])) {
        index += 1;
      } else if (input[index] === '`' && /[\r\n]/.test(input[index + 1] || '')) {
        index += input[index + 1] === '\r' && input[index + 2] === '\n' ? 3 : 2;
      } else {
        break;
      }
    }
  };

  while (index < input.length) {
    skipSpacing();
    if (input[index] !== '.') return false;
    index += 1;
    skipSpacing();

    let method = '';
    const quote = input[index] === "'" || input[index] === '"' ? input[index++] : null;
    while (index < input.length) {
      const char = input[index];
      if (char === '`' && index + 1 < input.length) {
        method += input[index + 1];
        index += 2;
      } else if (quote ? char === quote : !/[A-Za-z]/.test(char)) {
        if (quote) index += 1;
        break;
      } else {
        method += char;
        index += 1;
      }
    }
    skipSpacing();
    if (input[index] !== '(') return false;

    const normalizedMethod = method.toLowerCase();
    if (['invoke', 'invokereturnasis', 'invokewithcontext'].includes(normalizedMethod)) {
      return true;
    }
    if (normalizedMethod !== 'getnewclosure') return false;
    index += 1;
    skipSpacing();
    if (input[index] !== ')') return false;
    index += 1;
  }
  return false;
}

function staticStringResult(body) {
  const value = String(body || '').trim();
  if (value.length < 2) return null;
  const quote = value[0];
  if ((quote !== "'" && quote !== '"') || value[value.length - 1] !== quote) return null;
  const content = value.slice(1, -1);
  return quote === "'" ? content.replace(/''/g, "'") : decodeDoubleQuotedString(content);
}

function decodeDoubleQuotedString(content) {
  const input = String(content || '');
  let value = '';
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char !== '`' || index + 1 >= input.length) {
      value += char;
      continue;
    }
    const escaped = input[index + 1];
    index += 1;
    if (escaped === '\r' && input[index + 1] === '\n') index += 1;
    if (escaped !== '\r' && escaped !== '\n') value += escaped;
  }
  return value;
}

function expandStaticDoubleQuotedString(content, state, findings) {
  const input = String(content || '');
  let value = '';

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char === '`' && index + 1 < input.length) {
      const escaped = input[index + 1];
      index += 1;
      if (escaped === '\r' && input[index + 1] === '\n') index += 1;
      if (escaped !== '\r' && escaped !== '\n') value += escaped;
      continue;
    }
    if (char !== '$') {
      value += char;
      continue;
    }

    if (input[index + 1] === '(') {
      const group = readBalancedGroup(input, index + 1, '(', ')');
      const reference = group ? variableReference(group.body) : null;
      const staticValue = reference ? state?.staticScalars.get(reference) : undefined;
      if (!group || staticValue === undefined) {
        findings.add(RULE_IDS.DYNAMIC_EXECUTION);
        return null;
      }
      value += staticValue;
      index = group.end - 1;
      continue;
    }

    const referenceMatch = input.slice(index).match(
      /^(?:\$\{[^}]+\}|\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\[[^\]]+\]|\.[A-Za-z_][\w-]*)*)/
    );
    if (!referenceMatch) {
      value += char;
      continue;
    }

    const reference = variableReference(referenceMatch[0]);
    const staticValue = reference ? state?.staticScalars.get(reference) : undefined;
    if (staticValue === undefined) {
      findings.add(RULE_IDS.DYNAMIC_EXECUTION);
      return null;
    }
    value += staticValue;
    index += referenceMatch[0].length - 1;
  }

  return value;
}

function leadingStaticStringResult(source) {
  const input = String(source || '');
  let index = 0;
  while (/\s/.test(input[index] || '')) index += 1;
  const quote = input[index];
  if (quote !== "'" && quote !== '"') return null;
  index += 1;
  let value = '';
  while (index < input.length) {
    const char = input[index];
    if (quote === "'" && char === "'" && input[index + 1] === "'") {
      value += "'";
      index += 2;
      continue;
    }
    if (quote === '"' && char === '`' && index + 1 < input.length) {
      const escaped = input[index + 1];
      index += 2;
      if (escaped === '\r' && input[index] === '\n') index += 1;
      if (escaped !== '\r' && escaped !== '\n') value += escaped;
      continue;
    }
    if (char === quote) return value;
    value += char;
    index += 1;
  }
  return null;
}

function staticScalarResult(body, depth = 0) {
  if (depth > MAX_SCAN_DEPTH) return null;
  const value = String(body || '').trim();
  const literal = staticStringResult(value);
  if (literal !== null) return literal;

  const isSubexpression = value.startsWith('$(');
  const openingIndex = isSubexpression ? 1 : 0;
  if (value[openingIndex] !== '(') return null;
  const group = readBalancedGroup(value, openingIndex, '(', ')');
  if (!group || group.end !== value.length) return null;
  return staticScalarResult(group.body, depth + 1);
}

function staticCommandResult(body) {
  const value = staticScalarResult(body);
  const command = value === null ? '' : value.trim();
  return command && /^[A-Za-z_][\w./\\-]*$/.test(command) ? command : null;
}

/**
 * Split an argument list on top-level commas, keeping quotes and nested
 * parentheses intact. Returns null for unbalanced input.
 */
function splitStaticArrayItems(input) {
  const items = [];
  let item = '';
  let quote = null;
  let depth = 0;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char === '`' && quote === '"' && index + 1 < input.length) {
      item += char + input[index + 1];
      index += 1;
      continue;
    }
    if (quote === "'" && char === "'" && input[index + 1] === "'") {
      item += "''";
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = quote === char ? null : (quote || char);
      item += char;
      continue;
    }
    if (!quote) {
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      else if (depth === 0 && char === ',') {
        items.push(item);
        item = '';
        continue;
      }
    }
    item += char;
  }
  if (quote || depth !== 0) return null;
  items.push(item);
  return items;
}

function staticStringArrayResult(body) {
  const items = splitStaticArrayItems(String(body || ''));
  if (!items) return null;
  const values = items.map(value => staticScalarResult(value));
  return values.length > 0 && values.every(value => value !== null)
    ? values.join(' ')
    : null;
}

function staticTypeNameResult(body) {
  const value = String(body || '').trim();
  const match = value.match(/^\[([A-Za-z_][\w-]*)\]$/);
  if (match) return match[1];
  const scalar = staticScalarResult(value);
  if (scalar !== null && /^[A-Za-z_][\w-]*$/.test(scalar)) return scalar;
  const openingIndex = value.startsWith('(') ? 0 : -1;
  if (openingIndex === -1) return null;
  const group = readBalancedGroup(value, openingIndex, '(', ')');
  return group && group.end === value.length ? staticTypeNameResult(group.body) : null;
}

function variableReference(value) {
  const variable = String(value || '').trim();
  return /^(?:\$\{[^}]+\}|\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\[[^\]]+\]|\.[A-Za-z_][\w-]*)*)$/.test(variable)
    ? variable.toLowerCase()
    : null;
}

function staticOutputResult(body, depth = 0) {
  if (depth > MAX_SCAN_DEPTH) return null;
  const scalar = staticScalarResult(body);
  if (scalar !== null) return scalar.trim();
  const value = String(body || '').trim();
  const openingIndex = value.startsWith('$(') ? 1 : 0;
  if (value[openingIndex] === '(') {
    const group = readBalancedGroup(value, openingIndex, '(', ')');
    if (group && group.end === value.length) {
      return staticOutputResult(group.body, depth + 1);
    }
  }
  const statements = parseStatements(value);
  if (statements.length !== 1 || statements[0].length !== 1) return null;
  const tokens = statements[0][0];
  const command = commandBasename(tokens[0]);
  if ((command !== 'write-output' && command !== 'echo') || tokens.length < 2) return null;
  return tokens.slice(1).join(' ');
}

function isPipedToPowerShellStdin(input, end) {
  return /^\s*\|\s*(?:pwsh|powershell)(?:\.exe)?\s+-(?:command|c)\s+-\s*(?:[;\r\n]|$)/i.test(
    input.slice(end)
  );
}

/**
 * Extract executable `$()`, `@()`, grouping parentheses, and selected script
 * blocks while masking every container from the outer statement pass. `$()`
 * also executes inside double quotes. Other containers are literal there.
 */
const CONTEXT_CLAUSE_KEYWORDS = /^(?:if|elseif|else|for|foreach|while|do|switch|default|try|catch|finally|trap|function|filter|workflow|begin|process|end|dynamicparam|clean)\b/i;

/**
 * How one scan of a command handles `foreach` statements. The first scan ends
 * the statement at its body and sets `endsLoop` when it does, `changed` when
 * that gave something after the body another reading, and `onLoopAccount`
 * when a block was scanned only because the loop used to run it. The `alone`
 * one ends the statement too and scans nothing on the loop's account. The
 * `prior` one works as every scan did before; see `scanLoopHandlings`.
 */
function createLoopHandling(handling = {}) {
  return { prior: false, alone: false, endsLoop: false, changed: false, onLoopAccount: false, ...handling };
}

/**
 * `context` is the clause a container belongs to. After a loop body the scan
 * also follows `priorContext`: the clause as it was read before a `foreach`
 * statement ended with its body, when the loop kept everything up to the next
 * `;`. A body is scanned if either clause says that it runs, so ending the
 * statement takes no body out of the scan. It is null while the two agree.
 */
function createContainerScan(input, options) {
  return {
    input,
    options,
    bodies: [],
    deferredFunctions: [],
    masked: input.split(''),
    quote: null,
    bracedVariable: false,
    context: '',
    contextTruncated: false,
    priorContext: null,
    loopHeaderEnd: -1,
    loopBodyEnds: [],
    // Script blocks that are read on their own, and those run in a child scope.
    rescannedRanges: [],
    childRanges: [],
    // Containers replaced by a command longer than the one character they were.
    grown: [],
    loops: options.loops ?? createLoopHandling(),
  };
}

function resetContext(target) {
  target.context = '';
  target.contextTruncated = false;
}

function appendContextSpace(target) {
  if (target.context && !target.context.endsWith(' ')) target.context += ' ';
}

function appendContext(target, value) {
  for (const contextChar of value) {
    if (contextChar === ';' || contextChar === '}') {
      resetContext(target);
    } else if (contextChar === '\n' || contextChar === '\r') {
      if (CONTEXT_CLAUSE_KEYWORDS.test(currentClause(target.context))) {
        appendContextSpace(target);
      } else {
        resetContext(target);
      }
    } else if (/\s/.test(contextChar)) {
      appendContextSpace(target);
    } else {
      target.context += contextChar;
    }
    if (target.context.length > MAX_CONTEXT_LENGTH) {
      target.context = target.context.slice(-Math.floor(MAX_CONTEXT_LENGTH / 2));
      target.contextTruncated = true;
    }
  }
}

// Two clauses that read the same go on the same, so one is enough again.
function mergePriorContext(scan) {
  const { priorContext } = scan;
  if (priorContext && priorContext.context === scan.context &&
    priorContext.contextTruncated === scan.contextTruncated) scan.priorContext = null;
}

function appendContainerContext(scan, value) {
  appendContext(scan, value);
  if (!scan.priorContext) return;
  appendContext(scan.priorContext, value);
  mergePriorContext(scan);
}

function maskRange(masked, start, end) {
  for (let offset = start; offset < end; offset += 1) masked[offset] = ' ';
}

function consumeBracedVariableChar(scan, index) {
  const { input } = scan;
  const char = input[index];
  if (char === '`' && index + 1 < input.length) {
    appendContainerContext(scan, input[index + 1]);
    return index + 1;
  }
  if (char === '}') {
    scan.context += char;
    if (scan.priorContext) scan.priorContext.context += char;
    scan.bracedVariable = false;
  } else {
    appendContainerContext(scan, char);
  }
  return index;
}

// A backtick outside quotes folds the escaped character into the clause
// context; inside quotes it only protects the next character.
function consumeContainerEscape(scan, index) {
  const { input } = scan;
  if (!scan.quote && index + 1 < input.length) {
    const escaped = input[index + 1];
    appendContainerContext(scan, escaped === '\n' || escaped === '\r' ? ' ' : escaped);
    if (escaped === '\r' && input[index + 2] === '\n') return index + 2;
  }
  return index + 1;
}

/**
 * Consume characters that cannot open a container: `${}` names, single-quoted
 * text, backtick escapes, and quote delimiters. Returns the last consumed
 * index, or -1 for a live character.
 */
function consumeContainerInertChar(scan, index) {
  const { input } = scan;
  const char = input[index];
  if (scan.bracedVariable) return consumeBracedVariableChar(scan, index);
  if (scan.quote === "'") {
    if (char === "'" && input[index + 1] === "'") return index + 1;
    if (char === "'") scan.quote = null;
    return index;
  }
  if (char === '`') return consumeContainerEscape(scan, index);
  if (!scan.quote && char === "'") {
    scan.quote = "'";
    appendContainerContext(scan, ' ');
    return index;
  }
  if (!scan.quote && char === '$' && input[index + 1] === '{') {
    appendContainerContext(scan, '${');
    scan.bracedVariable = true;
    return index + 1;
  }
  if (char === '"') {
    scan.quote = scan.quote === '"' ? null : '"';
    if (scan.quote === '"') appendContainerContext(scan, ' ');
    return index;
  }
  return -1;
}

function containerDescriptor(input, index, flags) {
  const { isSubexpression, isArrayExpression, isScriptBlock } = flags;
  return {
    ...flags,
    isHashtable: isScriptBlock && input[index - 1] === '@',
    openingIndex: isSubexpression || isArrayExpression ? index + 1 : index,
    open: isScriptBlock ? '{' : '(',
    close: isScriptBlock ? '}' : ')',
  };
}

/**
 * Classify the live character at `index`. Returns a container descriptor, or
 * null after folding a non-container character into the clause context.
 */
function readContainerOpener(scan, index) {
  const { input, quote } = scan;
  const char = input[index];
  const isSubexpression = char === '$' && input[index + 1] === '(';
  if (quote === '"' && !isSubexpression) return null;

  const isArrayExpression = !quote && char === '@' && input[index + 1] === '(';
  const isGroupingExpression = !quote && char === '(';
  const isScriptBlock = !quote && char === '{';
  if (!isSubexpression && !isArrayExpression && !isGroupingExpression && !isScriptBlock) {
    if (!quote) appendContainerContext(scan, char);
    return null;
  }
  const isCmdPayloadGroup = isGroupingExpression &&
    /(?:^|\s)cmd(?:\.exe)?\s+\/[ck](?:\s|$)/i.test(currentClause(scan.context));
  if (isCmdPayloadGroup) {
    appendContainerContext(scan, char);
    return null;
  }
  return containerDescriptor(input, index, {
    isSubexpression,
    isArrayExpression,
    isGroupingExpression,
    isScriptBlock,
  });
}

// The scope a container's assignments go to. A dot-sourced block and anything in
// parentheses runs in this one, a called block runs in a child, and any other
// block may or may not run.
function containerSiteKind(container, prefix, invokedAfter) {
  if (!container.isScriptBlock) return 'same';
  const clause = currentClause(prefix);
  if (invokedAfter || /(?:^|[\s|=(])&$/.test(clause)) return 'child';
  return /(?:^|[\s|=(])\.$/.test(clause) ? 'same' : 'branch';
}

function queueCreatedScriptBlock(scan, group, clause, invokedAfter, openingIndex) {
  const { options } = scan;
  const createsScriptBlock = /\[\s*(?:system\.management\.automation\.)?scriptblock\s*\]\s*::\s*create\s*$/i.test(clause);
  if (!createsScriptBlock || !(invokedAfter || options.executeBareScriptBlocks)) return;
  const scalarReference = variableReference(group.body);
  const scriptText = staticStringResult(group.body) ||
    (scalarReference ? options.staticScalars?.get(scalarReference) : null);
  if (scriptText) {
    scan.bodies.push({
      body: scriptText, offset: openingIndex, pinned: true, options: { executeBareScriptBlocks: true },
    });
  }
}

// Whether the clause in `info` has the container's body scanned now, and with
// the script blocks in it taken to run.
function containerBodyScan(scan, container, info) {
  const { options } = scan;
  const { isScriptBlock, isHashtable } = container;
  const { prefix, truncated, invokesContainer, invokedAfter } = info;
  const executesNestedScriptBlocks = isScriptBlock && /^switch\b/i.test(currentClause(prefix));
  return {
    shouldScan: truncated || !isScriptBlock || isHashtable || invokedAfter ||
      isExecutableScriptBlock(prefix, options),
    executeBareScriptBlocks: Boolean(options.executeBareScriptBlocks) ||
      invokedAfter || executesNestedScriptBlocks ||
      (!isScriptBlock && invokesContainer),
  };
}

function queueContainerBody(scan, container, group, info) {
  const { prefix, invokedAfter, prior } = info;
  const own = containerBodyScan(scan, container, { ...info, truncated: scan.contextTruncated });
  const before = prior ? containerBodyScan(scan, container, { ...prior, invokedAfter }) : null;
  const range = { start: container.openingIndex, end: group.end };
  if (own.shouldScan || before?.shouldScan) {
    const kind = containerSiteKind(container, prefix, invokedAfter);
    if (container.isScriptBlock) scan.rescannedRanges.push(range);
    if (kind === 'child') scan.childRanges.push(range);
    scan.bodies.push({
      body: group.body,
      offset: container.openingIndex + 1,
      kind,
      isScriptBlock: container.isScriptBlock,
      options: {
        executeBareScriptBlocks: (own.shouldScan && own.executeBareScriptBlocks) ||
          Boolean(before?.shouldScan && before.executeBareScriptBlocks),
      },
    });
  }
  if (!own.shouldScan) {
    const functionName = deferredScriptBlockName(prefix);
    if (functionName) {
      scan.deferredFunctions.push({ body: group.body, functionName, index: container.openingIndex });
      if (!before?.shouldScan) scan.rescannedRanges.push(range);
      // Before, the loop ran this block at once and its name stayed unknown.
      if (before?.shouldScan) scan.loops.changed = true;
    } else if (before?.shouldScan) {
      scan.loops.onLoopAccount = true;
    }
  }
  queueCreatedScriptBlock(scan, group, currentClause(prefix), invokedAfter, container.openingIndex);
}

function staticContainerCommand(scan, container, group, info) {
  const clause = currentClause(info.prefix);
  if (container.isSubexpression || info.invokesContainer) {
    const output = staticOutputResult(group.body);
    if (output !== null || !container.isSubexpression) return output;
    const scalarReference = variableReference(group.body);
    return scalarReference ? scan.options.staticScalars?.get(scalarReference) ?? null : null;
  }
  if (/^(?:start-process|saps|start)\b/i.test(clause)) return staticStringArrayResult(group.body);
  if (/^new-object\b/i.test(clause)) return staticTypeNameResult(group.body);
  if (isPipedToPowerShellStdin(scan.input, group.end)) return staticScalarResult(group.body);
  return staticCommandResult(group.body);
}

function resolveContainerCommand(scan, container, group, info) {
  const resolvedCommand = container.isScriptBlock
    ? null
    : staticContainerCommand(scan, container, group, info);
  if (resolvedCommand || container.isScriptBlock) return resolvedCommand;
  const executableBlockExpression = /\{|\[\s*(?:system\.management\.automation\.)?scriptblock\s*\]\s*::\s*create/i.test(
    maskQuotedStrings(group.body)
  );
  const dynamic = invokesDynamicResult(info.prefix, {
    groupingExpression: container.isGroupingExpression,
  });
  return dynamic && !executableBlockExpression ? DYNAMIC_EXECUTION_MARKER : null;
}

// `foreach ($name in ...)`, with any variable PowerShell accepts for a name.
const LOOP_HEADER = /^\s*(?:\$\{(?:\x60[\s\S]|[^}\x60])+\}\s*|\$[^\s{}()]+\s+)in\b/i;

// The clause after a container: it takes the resolved command, a script block
// keeps or ends it, and any other container leaves a blank.
function advanceContext(target, container, step) {
  const { resolvedCommand, keepsClause, prefix, withinDoubleQuote } = step;
  if (resolvedCommand) {
    if (!withinDoubleQuote) appendContext(target, resolvedCommand);
  } else if (container.isScriptBlock) {
    if (keepsClause) {
      target.context = prefix;
    } else {
      resetContext(target);
    }
  } else if (!withinDoubleQuote) {
    appendContext(target, ' ');
  }
}

function recordContainer(scan, container, group, index) {
  const withinDoubleQuote = scan.quote === '"';
  const prefix = scan.context;
  const groupingExpression = container.isGroupingExpression;
  const invokesContainer = invokesContainerResult(prefix, { groupingExpression });
  const invokedAfter = isInvokedAfterContainer(scan.input, group.end);
  // A `foreach ($x in ...) {...}` statement ends with its body. Only the
  // pipeline alias takes further blocks, so only it keeps its clause.
  const isLoopBody = !scan.loops.prior && container.isScriptBlock && scan.loopHeaderEnd !== -1 &&
    !/[^\s`]/.test(scan.input.slice(scan.loopHeaderEnd, index));
  const isLoopHeader = groupingExpression && !withinDoubleQuote &&
    /^foreach$/i.test(currentClause(prefix)) && LOOP_HEADER.test(group.body);
  scan.loopHeaderEnd = isLoopHeader ? group.end : -1;
  if (isLoopBody && !scan.priorContext && !scan.loops.alone) {
    scan.priorContext = { context: prefix, contextTruncated: scan.contextTruncated };
  }
  const { priorContext } = scan;
  const prior = priorContext && {
    prefix: priorContext.context,
    truncated: priorContext.contextTruncated,
    invokesContainer: invokesContainerResult(priorContext.context, { groupingExpression }),
  };
  queueContainerBody(scan, container, group, { prefix, invokesContainer, invokedAfter, prior });
  maskRange(scan.masked, index, group.end);
  if (isLoopBody) {
    scan.loops.endsLoop = true;
    // PowerShell needs no separator after the body, so give the next command
    // one. Before, a command on the same line was read as words of the loop.
    scan.masked[group.end - 1] = ';';
    scan.loopBodyEnds.push(group.end - 1);
    if (/^[ \t]*[^ \t\r\n;})]/.test(scan.input.slice(group.end))) scan.loops.changed = true;
  }

  const resolvedCommand = resolveContainerCommand(scan, container, group, { prefix, invokesContainer });
  if (resolvedCommand) {
    scan.masked[index] = resolvedCommand;
    scan.grown.push({ index, extra: resolvedCommand.length - 1 });
  }
  if (prior) {
    const priorCommand = resolveContainerCommand(scan, container, group, prior);
    if (priorCommand !== resolvedCommand) scan.loops.changed = true;
    advanceContext(priorContext, container, {
      resolvedCommand: priorCommand,
      keepsClause: prior.invokesContainer,
      prefix: prior.prefix,
      withinDoubleQuote,
    });
  }
  advanceContext(scan, container, {
    resolvedCommand, keepsClause: invokesContainer && !isLoopBody, prefix, withinDoubleQuote,
  });
  mergePriorContext(scan);
}

function extractExecutableContainers(input, options = {}) {
  const scan = createContainerScan(input, options);

  for (let index = 0; index < input.length; index += 1) {
    const inertEnd = consumeContainerInertChar(scan, index);
    if (inertEnd !== -1) {
      index = inertEnd;
      continue;
    }

    const container = readContainerOpener(scan, index);
    if (!container) continue;

    const group = readBalancedGroup(input, container.openingIndex, container.open, container.close, options.stopParsing);
    if (!group) {
      maskRange(scan.masked, index, input.length);
      break;
    }
    recordContainer(scan, container, group, index);
    index = group.end - 1;
  }

  return {
    bodies: scan.bodies,
    deferredFunctions: scan.deferredFunctions,
    outer: scan.masked.join(''),
    loopBodyEnds: scan.loopBodyEnds,
    rescannedRanges: scan.rescannedRanges,
    childRanges: scan.childRanges,
    grown: scan.grown,
  };
}

// The text with `;` for the closing brace of each loop body, as in the masked
// text, so that an assignment on the line of a loop body starts a statement.
// The offsets are those of the text the containers were read from.
function endLoopBodies(text, loopBodyEnds) {
  if (loopBodyEnds.length === 0) return text;
  const chars = text.split('');
  for (const end of loopBodyEnds) chars[end] = ';';
  return chars.join('');
}

/**
 * Split PowerShell into statements, pipelines, and dequoted words. Backticks
 * are interpreted before token comparison so `Rem`ove-Item` normalizes to the
 * command PowerShell executes. Backslashes remain ordinary characters.
 */
function createWordState() {
  return {
    text: '',
    source: '',
    hasQuotedContent: false,
    hasUnquotedContent: false,
    quoteKind: null,
    inlineValueQuoteKind: null,
    inlineValueQuoteClosed: false,
  };
}

function createSegmentState() {
  return {
    tokens: [],
    quotedTokens: [],
    quoteKinds: [],
    tokenSources: [],
    inlineValueQuoteKinds: [],
    start: null,
  };
}

function createStatementParser() {
  return {
    statements: [],
    statement: [],
    segment: createSegmentState(),
    word: createWordState(),
    quote: null,
    parenDepth: 0,
    callOperatorPending: false,
  };
}

function markInlineValueMixed(word) {
  if (word.inlineValueQuoteClosed) word.inlineValueQuoteKind = 'mixed';
}

function appendUnquotedChar(word, char) {
  word.text += char;
  word.source += char;
  word.hasUnquotedContent = true;
}

function appendQuotedChar(word, char) {
  word.text += char;
  word.source += char;
  word.hasQuotedContent = true;
}

function flushWord(parser) {
  const { word, segment } = parser;
  if (word.text) {
    const quotedOnly = word.hasQuotedContent && !word.hasUnquotedContent;
    segment.tokens.push(word.text);
    segment.quotedTokens.push(quotedOnly);
    segment.quoteKinds.push(quotedOnly ? word.quoteKind : null);
    segment.tokenSources.push(word.source);
    segment.inlineValueQuoteKinds.push(
      word.inlineValueQuoteClosed && word.inlineValueQuoteKind !== 'mixed'
        ? word.inlineValueQuoteKind
        : null
    );
  }
  parser.word = createWordState();
}

function flushSegment(parser) {
  flushWord(parser);
  const { segment } = parser;
  if (segment.tokens.length) {
    Object.defineProperties(segment.tokens, {
      invokedByCallOperator: { value: parser.callOperatorPending },
      quotedTokens: { value: segment.quotedTokens },
      quoteKinds: { value: segment.quoteKinds },
      tokenSources: { value: segment.tokenSources },
      inlineValueQuoteKinds: { value: segment.inlineValueQuoteKinds },
      start: { value: segment.start },
    });
    parser.statement.push(segment.tokens);
    parser.callOperatorPending = false;
  }
  parser.segment = createSegmentState();
}

function flushStatement(parser) {
  flushSegment(parser);
  if (parser.statement.length) parser.statements.push(parser.statement);
  parser.statement = [];
}

// Each consume* helper returns the last input index it consumed.
function consumeSingleQuotedChar(parser, input, index) {
  const { word } = parser;
  const char = input[index];
  if (char === "'" && input[index + 1] === "'") {
    word.text += "'";
    word.source += "''";
    return index + 1;
  }
  if (char === "'") {
    parser.quote = null;
    if (word.inlineValueQuoteKind === "'") word.inlineValueQuoteClosed = true;
    return index;
  }
  appendQuotedChar(word, char);
  return index;
}

function consumeDoubleQuotedChar(parser, input, index) {
  const { word } = parser;
  const char = input[index];
  if (char === '"') {
    parser.quote = null;
    if (word.inlineValueQuoteKind === '"') word.inlineValueQuoteClosed = true;
    return index;
  }
  appendQuotedChar(word, char);
  return index;
}

function consumeBacktickEscape(parser, input, index) {
  const { word } = parser;
  if (index + 1 >= input.length) {
    word.text += '`';
    word.source += '`';
    return index;
  }
  const escaped = input[index + 1];
  word.source += `\`${escaped}`;
  if (escaped === '\n' || escaped === '\r') {
    if (escaped === '\r' && input[index + 2] === '\n') {
      word.source += '\n';
      return index + 2;
    }
    return index + 1;
  }
  markInlineValueMixed(word);
  word.text += escaped;
  if (parser.quote) word.hasQuotedContent = true;
  else word.hasUnquotedContent = true;
  return index + 1;
}

function openWordQuote(parser, char) {
  const { word } = parser;
  if (word.inlineValueQuoteClosed) {
    word.inlineValueQuoteKind = 'mixed';
  } else if (word.inlineValueQuoteKind === null && /^-+[^:\s]+:$/.test(word.text)) {
    word.inlineValueQuoteKind = char;
  }
  parser.quote = char;
  word.hasQuotedContent = true;
  word.quoteKind = word.quoteKind === null || word.quoteKind === char ? char : 'mixed';
}

// Parentheses, statement and pipeline separators, the call operator, and
// whitespace. Returns false when `char` is an ordinary word character.
function consumeStructuralChar(parser, char) {
  if (char === '(') {
    markInlineValueMixed(parser.word);
    parser.parenDepth += 1;
    appendUnquotedChar(parser.word, char);
    return true;
  }
  if (char === ')' && parser.parenDepth > 0) {
    markInlineValueMixed(parser.word);
    parser.parenDepth -= 1;
    appendUnquotedChar(parser.word, char);
    return true;
  }
  if (parser.parenDepth === 0 && (char === ';' || char === '\n' || char === '\r')) {
    flushStatement(parser);
    return true;
  }
  if (parser.parenDepth === 0 && char === '|') {
    flushSegment(parser);
    return true;
  }
  if (parser.parenDepth === 0 && char === '&') {
    if (parser.word.text || parser.segment.tokens.length) flushStatement(parser);
    parser.callOperatorPending = true;
    return true;
  }
  if (/\s/.test(char)) {
    flushWord(parser);
    return true;
  }
  return false;
}

function parseStatements(input) {
  const parser = createStatementParser();

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (parser.segment.start === null && !/[\s;|&]/.test(char)) parser.segment.start = index;

    if (parser.quote === "'") {
      index = consumeSingleQuotedChar(parser, input, index);
      continue;
    }
    if (char === '`') {
      index = consumeBacktickEscape(parser, input, index);
      continue;
    }
    if (parser.quote === '"') {
      index = consumeDoubleQuotedChar(parser, input, index);
      continue;
    }
    if (char === "'" || char === '"') {
      openWordQuote(parser, char);
      continue;
    }
    if (consumeStructuralChar(parser, char)) continue;

    markInlineValueMixed(parser.word);
    appendUnquotedChar(parser.word, char);
  }

  flushStatement(parser);
  return parser.statements;
}

// Outside quotes a backtick is dropped and the character after it kept. `dropped`
// takes the length of the result at each one, for `unmaskedOffset`.
function maskQuotedStrings(input, dropped = null) {
  let output = '';
  let quote = null;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quote === "'") {
      output += ' ';
      if (char === "'" && input[index + 1] === "'") {
        output += ' ';
        index += 1;
      } else if (char === "'") {
        quote = null;
      }
      continue;
    }
    if (char === '`') {
      if (index + 1 < input.length) {
        if (!quote && dropped) dropped.push(output.length);
        output += quote ? '  ' : input[index + 1];
        index += 1;
      } else {
        output += quote ? ' ' : '`';
      }
      continue;
    }
    if (quote === '"') {
      output += ' ';
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      output += ' ';
      continue;
    }
    output += char;
  }

  return output;
}

// Where the character at `index` of a masked text stands in the text it was made
// from: one further for each backtick dropped up to there.
function unmaskedOffset(dropped, index) {
  let low = 0;
  let high = dropped.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (dropped[middle] <= index) low = middle + 1;
    else high = middle;
  }
  return index + low;
}

function decodeUtf16LeBase64(value) {
  const encoded = String(value || '').trim();
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return null;
  }

  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length === 0 || bytes.length % 2 !== 0) return null;
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) return null;

  const decoded = bytes.toString('utf16le');
  if (!decoded || decoded.includes('\uFFFD') || decoded.includes('\u0000')) return null;
  return decoded;
}

function createScanState(loops = createLoopHandling(), stopParsing = null) {
  return {
    loops,
    stopParsing,
    deferredFunctions: new Map(),
    definitionHistory: new Map(),
    invocationSites: new Map(),
    invokedCommands: new Set(),
    invokedVariables: new Set(),
    pendingInvocations: [],
    resolvingFunctions: false,
    scannedFunctions: new Set(),
    staticScalars: new Map(),
    aliases: new Map(),
    blockDepth: 0,
    // Where the text being read runs, and the statement being read in it.
    timeline: createBindingTimeline(),
    site: ROOT_SITE,
    position: null,
  };
}

function collectStaticScalarAssignments(input, state) {
  const variable = String.raw`(\$\{[^}]+\}|\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\[[^\]]+\]|\.[A-Za-z_][\w-]*)*)`;
  const firstReferences = new Map();
  const referencePattern = new RegExp(variable, 'g');
  let reference;
  while ((reference = referencePattern.exec(input)) !== null) {
    const name = reference[1].toLowerCase();
    if (!firstReferences.has(name)) firstReferences.set(name, reference.index);
  }
  const assignmentCounts = new Map();
  const assignmentPattern = new RegExp(`${variable}\\s*(?:\\+=|-=|\\*=|\\/=|%=|=)`, 'g');
  let assignmentMatch;
  while ((assignmentMatch = assignmentPattern.exec(input)) !== null) {
    const name = assignmentMatch[1].toLowerCase();
    assignmentCounts.set(name, (assignmentCounts.get(name) || 0) + 1);
  }
  const pattern = new RegExp(
    String.raw`(?:^|[;\r\n])\s*${variable}\s*=\s*(?:'((?:''|[^'])*)'|"((?:\x60[\s\S]|[^\x60"])*)")\s*(?=;|\r?\n|$)`,
    'g'
  );
  let recorded = false;
  let match;
  while ((match = pattern.exec(input)) !== null) {
    const name = match[1].toLowerCase();
    // The scan pre-collects immutable scalars for nested executable bodies.
    // A value assigned after an earlier reference cannot explain that use.
    // Keep it unresolved so dynamic execution remains gated. Counting even
    // quoted references is deliberately conservative, with a linear scan.
    const assignmentIndex = match.index + match[0].indexOf(match[1]);
    if (firstReferences.get(name) !== assignmentIndex) continue;
    if (match[3] !== undefined && /(^|[^`])\$/.test(match[3])) continue;
    const value = match[2] !== undefined
      ? match[2].replace(/''/g, "'")
      : decodeDoubleQuotedString(match[3]);
    state.staticScalars.set(name, value);
    recorded = true;
  }
  for (const [name, count] of assignmentCounts) {
    if (count !== 1) state.staticScalars.delete(name);
  }
  return recorded;
}

function recordInvocation(state, commandName, index) {
  if (!commandName) return;
  state.invokedCommands.add(commandName);
  const sites = state.invocationSites.get(commandName) || [];
  if (index === undefined) {
    if (sites.length === 0) sites.push(null);
  } else if (!sites.includes(index)) {
    sites.push(index);
  }
  state.invocationSites.set(commandName, sites);
  if (state.resolvingFunctions) state.pendingInvocations.push({ commandName, index });
  // A variable's invocation is recorded with its call, in `noteVariableCall`.
  if (state.position && !commandName.startsWith('$')) {
    addInvocation(state.timeline, commandName, state.site, state.position);
  }
}

// A statement that runs what a variable holds.
function noteVariableCall(state, reference, position = state.position) {
  if (!position || !reference?.startsWith('$')) return;
  addCall(state.timeline, reference, state.site, position, state.deferredFunctions.has(reference));
}

function registerDeferredFunction(state, definition) {
  const history = state.definitionHistory.get(definition.functionName) || [];
  for (const previous of history) {
    // A definition in a child scope leaves the ones around it in place.
    if (previous.index <= definition.index && previous.supersededAt === undefined &&
      previous.scope.startsWith(definition.scope)) previous.supersededAt = definition.index;
  }
  history.push(definition);
  state.definitionHistory.set(definition.functionName, history);
  state.deferredFunctions.set(definition.functionName, [definition]);
  if (state.resolvingFunctions && state.invokedCommands.has(definition.functionName)) {
    state.pendingInvocations.push({ commandName: definition.functionName, index: definition.index });
  }
}

function isWithinRanges(ranges, offset) {
  const range = ranges[countBefore(ranges, entry => entry.start <= offset) - 1];
  return Boolean(range) && offset < range.end;
}

// `outer` is this level's text, which lost a character at each of `dropped`. An
// assignment in one of `childRanges` is read with that block, in its own scope.
function registerDeferredBindings(state, definitions, outer, dropped = [], childRanges = []) {
  const { site } = state;
  // An assignment reaches its own scope and the ones inside it.
  const events = definitions.map(definition => ({
    type: 'definition', index: definition.index, position: definition.position, definition,
  }));
  const rootAssignment = /(?:^|[;\r\n])\s*(\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*)\s*=/g;
  let match;
  while ((match = rootAssignment.exec(outer)) !== null) {
    const name = match[1].toLowerCase();
    const scope = bindingScope(site, name);
    if (scope === site.scope &&
      isWithinRanges(childRanges, unmaskedOffset(dropped, match.index + match[0].indexOf('$')))) continue;
    const position = positionAt(site, unmaskedOffset(dropped, match.index));
    events.push({ type: 'assignment', index: position[0], position, name, scope });
  }
  events.sort((left, right) => comparePositions(left.position, right.position));
  for (const event of events) {
    if (event.type === 'definition') {
      registerDeferredFunction(state, event.definition);
      continue;
    }
    for (const binding of state.deferredFunctions.keys()) {
      if (binding === event.name || binding.startsWith(`${event.name}.`) || binding.startsWith(`${event.name}[`)) {
        for (const definition of state.definitionHistory.get(binding) || []) {
          if (definition.index <= event.index && definition.supersededAt === undefined &&
            definition.scope.startsWith(event.scope)) definition.supersededAt = event.index;
        }
        if (state.deferredFunctions.get(binding)[0].scope.startsWith(event.scope)) state.deferredFunctions.delete(binding);
      }
    }
  }
}

// Where an offset in the text left outside containers stands in the text they
// were read from. `grown` lists the containers that made it longer.
function containerSourceOffsets(grown) {
  const entries = [];
  let added = 0;
  for (const { index, extra } of grown) {
    entries.push({ at: index + added, index, extra, added });
    added += extra;
  }
  return offset => {
    const entry = entries[countBefore(entries, candidate => candidate.at < offset) - 1];
    if (!entry) return offset;
    return offset <= entry.at + entry.extra ? entry.index : offset - entry.added - entry.extra;
  };
}

// Records the assignments of this level's own statements. One takes effect when
// its statement ends, so that the statement still calls what was there before.
// An assigned script block is recorded where the block opens instead.
function recordValueBindings(state, outer, toSource, definitions) {
  const blocks = new Map();
  for (const { functionName, index } of definitions) {
    if (!blocks.has(functionName)) blocks.set(functionName, []);
    blocks.get(functionName).push(index);
  }
  const dropped = [];
  const masked = maskQuotedStrings(outer, dropped);
  const sourceOffset = offset => toSource(unmaskedOffset(dropped, offset));
  // A line break starts a statement itself, so the indent is one line's.
  const assignment = /(?:^|[;\r\n])[^\S\r\n]*(\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*)\s*=/g;
  const separator = /[;\r\n]/g;
  let match;
  while ((match = assignment.exec(masked)) !== null) {
    separator.lastIndex = assignment.lastIndex;
    const end = separator.exec(masked)?.index ?? masked.length;
    const name = match[1].toLowerCase();
    const start = sourceOffset(match.index + match[0].indexOf('$'));
    const stop = sourceOffset(end);
    const opened = blocks.get(name) || [];
    if (opened[countBefore(opened, index => index < start)] < stop) continue;
    addValueBinding(state.timeline, name, state.site, positionAt(state.site, stop));
  }
}

function addNestedScan(payload, depth, findings, analysis, options = {}, scanState = null) {
  if (depth >= MAX_SCAN_DEPTH) {
    findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
    return;
  }
  scanPowerShell(payload, depth + 1, findings, analysis, options, scanState);
}

function addBlockScan(payload, depth, findings, analysis, options, state) {
  if (options.blockDepth > MAX_BLOCK_DEPTH) {
    findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
    return;
  }
  scanPowerShell(payload, depth, findings, analysis, options, state);
}

function staticTokenValue(tokens, index, state, findings, inline = false) {
  const value = inline ? parameterValue(tokens[index]) : tokens[index];
  const quoteKind = inline ? tokens.inlineValueQuoteKinds?.[index] : tokens.quoteKinds?.[index];
  if (quoteKind === "'") return value;
  const source = inline
    ? parameterValue(tokens.tokenSources?.[index] || tokens[index])
    : tokens.tokenSources?.[index] ?? value;
  return expandStaticDoubleQuotedString(source, state, findings);
}

function staticPipelineInput(tokens, state, findings) {
  if (!tokens || tokens.length === 0) return null;
  if (tokens.length === 1) return staticTokenValue(tokens, 0, state, findings);
  const command = commandBasename(tokens[0]);
  if ((command === 'write-output' || command === 'echo') && tokens.length === 2) {
    return staticTokenValue(tokens, 1, state, findings);
  }
  return null;
}

function scanEncodedCommandFlag(tokens, index, scan) {
  const { findings, scanState } = scan;
  const token = tokens[index];
  const inlinePayload = parameterValue(token);
  let encodedPayload = inlinePayload || tokens[index + 1];
  const payloadIndex = index + 1;
  const quoteKind = tokens.quoteKinds?.[payloadIndex];
  const inlineQuoteKind = tokens.inlineValueQuoteKinds?.[index];
  if ((inlinePayload && inlineQuoteKind !== "'") ||
      (!inlinePayload && encodedPayload && quoteKind !== "'")) {
    const source = inlinePayload
      ? parameterValue(tokens.tokenSources?.[index] || token)
      : tokens.tokenSources?.[payloadIndex] ?? encodedPayload;
    const expanded = expandStaticDoubleQuotedString(
      source || encodedPayload,
      scanState,
      findings
    );
    if (expanded === null) return;
    encodedPayload = expanded;
  }
  const decoded = decodeUtf16LeBase64(encodedPayload);
  if (decoded !== null) addNestedScan(decoded, scan.depth, findings, scan.analysis, {}, scanState);
}

// Inline `-Command:value` payloads. Returns null when expansion is unresolved.
function resolveInlineCommandPayload(tokens, index, scan) {
  const token = tokens[index];
  const inlinePayload = parameterValue(token);
  const rest = tokens.slice(index + 1);
  if (tokens.inlineValueQuoteKinds?.[index] === "'") return [inlinePayload, ...rest].join(' ');
  const inlineSource = parameterValue(tokens.tokenSources?.[index] || token);
  const expanded = expandStaticDoubleQuotedString(
    inlineSource || inlinePayload,
    scan.scanState,
    scan.findings
  );
  return expanded === null ? null : [expanded, ...rest].join(' ');
}

// `-Command value` payloads. Returns null when expansion is unresolved.
function resolvePositionalCommandPayload(tokens, payloadIndex, payload, scan) {
  const { findings, scanState } = scan;
  const quoteKind = tokens.quoteKinds?.[payloadIndex];
  if (tokens[payloadIndex] && quoteKind !== "'") {
    const expanded = expandStaticDoubleQuotedString(
      tokens.tokenSources?.[payloadIndex] ?? tokens[payloadIndex],
      scanState,
      findings
    );
    return expanded === null ? null : [expanded, ...tokens.slice(payloadIndex + 1)].join(' ');
  }
  const payloadReference = quoteKind === "'" ? null : variableReference(payload);
  if (!payloadReference) return payload;
  const staticValue = scanState?.staticScalars.get(payloadReference);
  if (staticValue === undefined) {
    findings.add(RULE_IDS.DYNAMIC_EXECUTION);
    return null;
  }
  return staticValue;
}

function scanCommandFlag(tokens, index, scan, upstreamTokens) {
  const { findings, scanState } = scan;
  const inlinePayload = parameterValue(tokens[index]);
  const rawPayload = inlinePayload
    ? [inlinePayload, ...tokens.slice(index + 1)].join(' ')
    : tokens.slice(index + 1).join(' ');
  const pipelinePayload = rawPayload === '-' ? staticPipelineInput(upstreamTokens, scanState, findings) : null;
  const payload = inlinePayload
    ? resolveInlineCommandPayload(tokens, index, scan)
    : resolvePositionalCommandPayload(tokens, index + 1, rawPayload, scan);
  if (payload === null) return;
  if (pipelinePayload || (payload && payload !== '-')) {
    addNestedScan(
      pipelinePayload || payload,
      scan.depth,
      findings,
      scan.analysis,
      { executeBareScriptBlocks: true },
      scanState
    );
  }
}

function scanNestedPowerShell(commandTokens, depth, findings, analysis, scanState, upstreamTokens = null) {
  const outer = scanState?.site;
  if (outer) scanState.site = processSite(outer, scanState.position ?? positionAt(outer, 0));
  scanPowerShellCommandLine(commandTokens, depth, findings, analysis, scanState, upstreamTokens);
  if (outer) scanState.site = outer;
}

function scanPowerShellCommandLine(commandTokens, depth, findings, analysis, scanState, upstreamTokens) {
  const scan = { depth, findings, analysis, scanState };
  const stopParsing = scanState?.stopParsing;
  const tokens = withStopParsingTail(commandTokens, scanState, STOP_PARSING_TAIL_SPLITS[stopParsing?.split ?? 0]);
  if (tokens === commandTokens) {
    scanPowerShellFlags(tokens, scan, upstreamTokens);
    return;
  }
  stopParsing.childTail = true;
  const tails = stopParsingTailsOf(commandTokens, scanState);
  const splits = tails.some(tail => tail !== null && STOP_PARSING_SPLITS_DIFFER.test(tail)) ? 1 : 0;
  // Each scan hands every tail on in one way. A child may hand its own on in
  // another, as after it sets $PSNativeCommandArgumentPassing. Where that makes
  // a difference for a tail and for one inside it, it is reported, not followed.
  if (splits && stopParsing.splitTails > 0) findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
  stopParsing.splitTails += splits;
  scanPowerShellFlags(tokens, scan, upstreamTokens);
  stopParsing.splitTails -= splits;
}

function scanPowerShellFlags(tokens, scan, upstreamTokens) {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isEncodedCommandFlag(token)) {
      scanEncodedCommandFlag(tokens, index, scan);
      return;
    }
    if (isCommandFlag(token)) {
      scanCommandFlag(tokens, index, scan, upstreamTokens);
      return;
    }
  }
}

function splitCmdSegments(payload) {
  const segments = [];
  let segment = '';
  let quote = false;

  for (let index = 0; index < payload.length; index += 1) {
    const char = payload[index];
    if (char === '^' && index + 1 < payload.length) {
      segment += payload[index + 1];
      index += 1;
      continue;
    }
    if (char === '"') {
      quote = !quote;
      continue;
    }
    if (!quote && (char === '&' || char === '|')) {
      if (segment.trim()) segments.push(segment.trim());
      segment = '';
      continue;
    }
    segment += char;
  }
  if (segment.trim()) segments.push(segment.trim());
  return segments;
}

function stripCmdRedirections(words) {
  while (words.length > 0 && /^\d*(?:>>?|<<?)/.test(words[0])) {
    const redirection = words.shift();
    if (/^\d*(?:>>?|<<?)$/.test(redirection)) words.shift();
  }
}

// Index of the command that follows a cmd `if` condition.
function cmdIfCommandIndex(trueBranch) {
  let commandIndex = 1;
  if (/^\/i$/i.test(trueBranch[commandIndex])) commandIndex += 1;
  if (/^not$/i.test(trueBranch[commandIndex])) commandIndex += 1;
  if (/^(?:exist|defined|errorlevel|cmdextversion)$/i.test(trueBranch[commandIndex])) {
    return commandIndex + 2;
  }
  if (/^(?:equ|neq|lss|leq|gtr|geq)$/i.test(trueBranch[commandIndex + 1])) {
    return commandIndex + 3;
  }
  return commandIndex + 1;
}

function scanCmdIf(words, scan, wrapperDepth) {
  const elseIndex = words.findIndex((word, index) => index > 0 && /^else$/i.test(word));
  const trueBranch = elseIndex === -1 ? words : words.slice(0, elseIndex);
  scanCmdWords(trueBranch.slice(cmdIfCommandIndex(trueBranch)), scan, wrapperDepth + 1);
  if (elseIndex !== -1) {
    scanCmdWords(words.slice(elseIndex + 1), scan, wrapperDepth + 1);
  }
}

// Words after `start [options] [title] ...`, skipping options that take a
// value and a leading window title when a known command follows it.
function cmdStartTarget(inputWords) {
  let words = inputWords.slice(1);
  while (words.length > 0 && /^\//.test(words[0])) {
    const option = words.shift().toLowerCase();
    if (/^\/(?:d|node|affinity)$/.test(option)) words.shift();
  }
  const knownCommands = new Set([
    ...CMD_DELETE_COMMANDS,
    ...POWERSHELL_COMMANDS,
    'call',
    'cmd',
    'for',
    'if',
    'start',
  ]);
  if (words.length > 1 && !knownCommands.has(commandBasename(words[0]))) {
    const commandIndex = words.findIndex(word => knownCommands.has(commandBasename(word)));
    if (commandIndex > 0) words = words.slice(commandIndex);
  }
  return words;
}

function scanCmdWords(inputWords, scan, wrapperDepth = 0) {
  if (wrapperDepth > 64) {
    scan.findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
    return;
  }

  const words = inputWords.filter(Boolean).map(word => String(word));
  if (words.length === 0) return;
  words[0] = words[0].replace(/^@+/, '').replace(/^\(+/, '');
  words[words.length - 1] = words[words.length - 1].replace(/\)+$/, '');
  stripCmdRedirections(words);
  if (words.length === 0) return;

  const firstCommand = commandBasename(words[0].replace(/^@+/, '').replace(/^\(+/, ''));
  if (firstCommand === 'if') {
    scanCmdIf(words, scan, wrapperDepth);
    return;
  }
  if (firstCommand === 'for') {
    const doIndex = words.findIndex(word => /^do$/i.test(word));
    if (doIndex !== -1) scanCmdWords(words.slice(doIndex + 1), scan, wrapperDepth + 1);
    return;
  }
  if (firstCommand === 'call') {
    scanCmdWords(words.slice(1), scan, wrapperDepth + 1);
    return;
  }
  if (firstCommand === 'start') {
    scanCmdWords(cmdStartTarget(words), scan, wrapperDepth + 1);
    return;
  }

  if (POWERSHELL_COMMANDS.has(firstCommand) || firstCommand === 'cmd') {
    addNestedScan(
      [firstCommand, ...words.slice(1)].join(' '),
      scan.depth,
      scan.findings,
      scan.analysis,
      { executeBareScriptBlocks: true },
      scan.scanState
    );
    return;
  }
  if (CMD_DELETE_COMMANDS.has(firstCommand) && words.slice(1).some(word => /^[-/]s$/i.test(word))) {
    scan.findings.add(RULE_IDS.CMD_RECURSIVE_DELETE);
  }
}

function scanCmd(commandTokens, depth, findings, analysis, scanState) {
  // cmd parses the quotes in its command line itself, so they stay in the words.
  const tokens = withStopParsingTail(commandTokens, scanState, tail => tail.split(/\s+/).filter(Boolean));
  const flagIndex = tokens.findIndex((token, index) => index > 0 && /^\/[ck]$/i.test(token));
  if (flagIndex === -1) return;

  const payload = tokens
    .slice(flagIndex + 1)
    .filter(token => token !== '--%' && token !== STOP_PARSING_OPERATOR)
    .join(' ');
  const scan = { depth, findings, analysis, scanState };
  for (const segment of splitCmdSegments(payload)) {
    scanCmdWords(segment.trim().split(/\s+/), scan);
  }
}

function scanDeleteSegment(tokens, findings, quotedTokens = []) {
  if (tokens.length === 0) return false;

  const command = commandBasename(tokens[0]);
  if (!DELETE_COMMANDS.has(command)) return false;

  const usesLiteralPath = tokens.slice(1).some(
    (token, index) => !quotedTokens[index + 1] && isParameterPrefix(token, 'literalpath')
  );
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!quotedTokens[index] && token.startsWith('@')) {
      findings.add(RULE_IDS.REMOVE_SPLAT);
      continue;
    }
    if (!quotedTokens[index] && isEnabledSwitch(token, 'recurse')) {
      findings.add(RULE_IDS.REMOVE_RECURSE);
      continue;
    }
    if (!quotedTokens[index] && isEnabledSwitch(token, 'force')) {
      findings.add(RULE_IDS.REMOVE_FORCE);
      continue;
    }
    if (!usesLiteralPath && !token.startsWith('-') && /[*?]/.test(token)) {
      findings.add(RULE_IDS.REMOVE_WILDCARD);
    }
  }

  return true;
}

function parameterValue(token) {
  const separator = String(token || '').indexOf(':');
  return separator === -1 ? '' : String(token).slice(separator + 1);
}

function startProcessParameterName(token) {
  const raw = String(token || '');
  if (!raw.startsWith('-')) return null;
  const name = raw.replace(/^-+/, '').split(':')[0].toLowerCase();
  if (name === 'args') return 'argumentlist';
  const candidates = [...START_PROCESS_VALUE_PARAMETERS, ...START_PROCESS_SWITCH_PARAMETERS]
    .filter(parameter => parameter.startsWith(name));
  return candidates.length === 1 ? candidates[0] : null;
}

function normalizeArgumentList(parts) {
  let payload = parts.join(' ').trim();
  if (/^@?\(/.test(payload) && /\)$/.test(payload)) {
    payload = payload.replace(/^@?\(\s*/, '').replace(/\s*\)$/, '');
  }
  return payload.replace(/\s*,\s*/g, ' ').trim();
}

function hasSplattedStartProcessArguments(tokens, quotedTokens) {
  return tokens.slice(1).some((token, index) =>
    !quotedTokens[index + 1] &&
      /^@(?:(?:global|script|local|private):)?[A-Za-z_][\w-]*$/i.test(token)
  );
}

function startProcessFilePath(tokens, quotedTokens) {
  for (let index = 1; index < tokens.length; index += 1) {
    if (quotedTokens[index]) continue;
    if (startProcessParameterName(tokens[index]) !== 'filepath') continue;
    return parameterValue(tokens[index]) || tokens[index + 1] || null;
  }
  return null;
}

function startProcessArgumentListParts(tokens, quotedTokens, index) {
  const inlineValue = parameterValue(tokens[index]);
  const end = tokens.findIndex(
    (candidate, candidateIndex) => candidateIndex > index &&
      !quotedTokens[candidateIndex] && startProcessParameterName(candidate)
  );
  const remaining = tokens.slice(index + 1, end === -1 ? tokens.length : end);
  return inlineValue ? [inlineValue, ...remaining] : remaining;
}

// Walk named parameters once: pick up `-ArgumentList` and, when `-FilePath`
// was absent, the first positional value as the executable.
function startProcessNamedTarget(tokens, quotedTokens, filePath) {
  let executable = filePath;
  let argumentParts = null;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    const quoted = quotedTokens[index] === true;
    const parameter = quoted ? null : startProcessParameterName(token);
    if (parameter === 'argumentlist') {
      argumentParts = startProcessArgumentListParts(tokens, quotedTokens, index);
      break;
    }
    if (parameter) {
      if (START_PROCESS_VALUE_PARAMETERS.has(parameter) && !parameterValue(token)) index += 1;
      continue;
    }
    if (!quoted && token.startsWith('-')) continue;
    if (executable === null) executable = token;
  }
  return { executable, argumentParts };
}

// Positional arguments are everything after the executable once named
// parameters and their values are skipped.
function startProcessPositionalArguments(tokens, quotedTokens, executable) {
  let executableSeen = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    const parameter = quotedTokens[index] ? null : startProcessParameterName(token);
    if (parameter) {
      if (parameter === 'filepath') executableSeen = true;
      if (START_PROCESS_VALUE_PARAMETERS.has(parameter) && !parameterValue(token)) index += 1;
      continue;
    }
    if (!executableSeen && token === executable) {
      executableSeen = true;
      continue;
    }
    if (executableSeen) return tokens.slice(index);
  }
  return null;
}

function startProcessTarget(tokens, quotedTokens) {
  const filePath = startProcessFilePath(tokens, quotedTokens);
  const target = startProcessNamedTarget(tokens, quotedTokens, filePath);
  if (target.argumentParts === null && target.executable !== null) {
    target.argumentParts = startProcessPositionalArguments(tokens, quotedTokens, target.executable);
  }
  return target;
}

function scanStartProcess(tokens, depth, findings, analysis, scanState) {
  const command = commandBasename(tokens[0]);
  if (!['start-process', 'saps', 'start'].includes(command)) return;
  const quotedTokens = tokens.quotedTokens || [];
  if (hasSplattedStartProcessArguments(tokens, quotedTokens)) {
    findings.add(RULE_IDS.DYNAMIC_EXECUTION);
    return;
  }

  const { executable, argumentParts } = startProcessTarget(tokens, quotedTokens);
  const nestedCommand = commandBasename(executable);
  if (!POWERSHELL_COMMANDS.has(nestedCommand) && nestedCommand !== 'cmd') return;

  let argumentList = argumentParts ? normalizeArgumentList(argumentParts) : '';
  const argumentReference = variableReference(argumentList);
  if (argumentReference) {
    const staticValue = scanState.staticScalars.get(argumentReference);
    if (staticValue === undefined) {
      findings.add(RULE_IDS.DYNAMIC_EXECUTION);
      return;
    }
    argumentList = staticValue;
  }
  if (argumentList) {
    addNestedScan(
      `${executable} ${argumentList}`,
      depth,
      findings,
      analysis,
      { executeBareScriptBlocks: true },
      scanState
    );
  }
}

function isAssignmentTarget(value) {
  const variable = String(value || '');
  const oneTarget = String.raw`(?:\$\{[^}]+\}|\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\[[^\]]+\]|\.[A-Za-z_][\w-]*)*)`;
  return new RegExp(`^(?:\\[[^\\]]+\\])?${oneTarget}(?:,${oneTarget})*$`).test(variable);
}

function executableSegment(tokens) {
  if (!tokens || tokens.length === 0) {
    return { firstTokenQuoted: false, quotedTokens: [], tokens: [] };
  }
  const first = String(tokens[0] || '');
  const inlineAssignment = first.match(/^(.+?)(\+=|-=|\*=|\/=|%=|=)(.+)$/);
  if (inlineAssignment && isAssignmentTarget(inlineAssignment[1])) {
    return {
      firstTokenQuoted: false,
      quotedTokens: [false, ...(tokens.quotedTokens || []).slice(1)],
      tokens: [inlineAssignment[3], ...tokens.slice(1)],
    };
  }
  if (tokens.length >= 2 && isAssignmentTarget(first) && /^(?:=|\+=|-=|\*=|\/=|%=)$/.test(tokens[1])) {
    return {
      firstTokenQuoted: tokens.quotedTokens?.[2] === true,
      quotedTokens: (tokens.quotedTokens || []).slice(2),
      tokens: tokens.slice(2),
    };
  }
  if (/^(?:return)$/i.test(first) && tokens.length > 1) {
    return {
      firstTokenQuoted: tokens.quotedTokens?.[1] === true,
      quotedTokens: (tokens.quotedTokens || []).slice(1),
      tokens: tokens.slice(1),
    };
  }
  return {
    firstTokenQuoted: tokens.quotedTokens?.[0] === true,
    quotedTokens: tokens.quotedTokens || [],
    tokens,
  };
}

function newObjectClassName(tokens, quotedTokens = []) {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!quotedTokens[index] && isParameterPrefix(token, 'typename')) {
      return parameterValue(token) || tokens[index + 1] || null;
    }
    if (!String(token).startsWith('-')) return token;
  }
  return null;
}

function markPowerShellElevation(tokens, analysis) {
  if (!analysis || analysis.elevated || tokens.length === 0) return;
  const commandName = commandBasename(tokens[0]);
  if (['set-acl', 'icacls', 'takeown', 'runas', 'sudo', 'chmod', 'chown'].includes(commandName)) {
    analysis.elevated = true;
    return;
  }
  if (!['start-process', 'saps', 'start'].includes(commandName)) return;

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!isParameterPrefix(token, 'verb')) continue;
    const inlineValue = String(token).split(':').slice(1).join(':');
    const value = inlineValue || tokens[index + 1] || '';
    if (/^runas$/i.test(value)) analysis.elevated = true;
    return;
  }
}

// Whether a consumer takes the token as data for its block, not as the block.
function isDataArgument(tokens, index) {
  const previous = String(tokens[index - 1]);
  return previous.endsWith(',') ||
    ['argumentlist', 'args', 'inputobject'].some(name => isParameterPrefix(previous, name));
}

function scanScriptBlockConsumer(tokens, quotedTokens, findings, state) {
  const command = commandBasename(tokens[0]);
  const consumers = new Set([
    'foreach',
    'foreach-object',
    'icm',
    'invoke-command',
    'measure-command',
    'register-engineevent',
    'register-objectevent',
    'register-wmievent',
    'start-job',
    'sajb',
    'trace-command',
    'where',
    'where-object',
    '%',
    '?',
  ]);
  if (!consumers.has(command)) return;

  for (let index = 1; index < tokens.length; index += 1) {
    const reference = variableReference(tokens[index]);
    // A name that ever held a block may hold it here, whatever it holds later.
    if (!reference || !state.definitionHistory.has(reference)) continue;
    if (state.deferredFunctions.has(reference)) recordInvocation(state, reference);
    if (!isDataArgument(tokens, index)) noteVariableCall(state, reference);
  }

  if (tokens.length === 2) {
    const positionalReference = variableReference(tokens[1]);
    if (positionalReference) {
      recordInvocation(state, positionalReference);
      noteVariableCall(state, positionalReference);
      if (!state.deferredFunctions.has(positionalReference)) {
        findings.add(RULE_IDS.DYNAMIC_EXECUTION);
      }
      return;
    }
  }

  const parameters = [
    'action',
    'begin',
    'end',
    'expression',
    'filter',
    'initializationscript',
    'parallel',
    'process',
    'scriptblock',
  ];
  for (let index = 1; index < tokens.length; index += 1) {
    if (quotedTokens[index]) continue;
    const parameter = parameters.find(name => isParameterPrefix(tokens[index], name));
    if (!parameter) continue;
    const reference = variableReference(parameterValue(tokens[index]) || tokens[index + 1]);
    if (!reference) continue;
    recordInvocation(state, reference);
    noteVariableCall(state, reference);
    if (!state.deferredFunctions.has(reference)) findings.add(RULE_IDS.DYNAMIC_EXECUTION);
  }
}

function aliasParameterName(token) {
  const name = String(token).replace(/^-+/, '').split(':')[0].toLowerCase();
  if (Object.hasOwn(ALIAS_PARAMETER_ABBREVIATIONS, name)) return ALIAS_PARAMETER_ABBREVIATIONS[name];
  const parameters = [...ALIAS_VALUE_PARAMETERS, ...ALIAS_SWITCH_PARAMETERS];
  if (parameters.includes(name)) return name;
  const matches = parameters.filter(parameter => name && parameter.startsWith(name));
  return matches.length === 1 ? matches[0] : null;
}

function aliasArguments(tokens, quotedTokens) {
  const named = new Map();
  const positional = [];
  let ambiguous = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = String(tokens[index]);
    if (quotedTokens[index] || !token.startsWith('-')) {
      positional.push({ index, inline: false });
      if (!quotedTokens[index] && token.startsWith('@')) ambiguous = true;
      continue;
    }
    const parameter = aliasParameterName(token);
    if (!parameter) {
      ambiguous = true;
      continue;
    }
    if (named.has(parameter)) ambiguous = true;
    const inline = token.includes(':');
    const argument = { index: ALIAS_VALUE_PARAMETERS.has(parameter) && !inline ? ++index : index, inline };
    if (ALIAS_VALUE_PARAMETERS.has(parameter) && tokens[argument.index] === undefined) ambiguous = true;
    named.set(parameter, argument);
    // Option accepts a comma-separated array; its continuation belongs to the
    // named parameter rather than the remaining positional name/value slots.
    if (parameter === 'option') {
      while (index + 1 < tokens.length && !quotedTokens[index] &&
          (String(tokens[index]).endsWith(',') || String(tokens[index + 1]).startsWith(','))) index += 1;
    }
  }
  return { named, positional, ambiguous };
}

function staticAliasDefinitions(tokens, quotedTokens, state) {
  const args = aliasArguments(tokens, quotedTokens);
  // Definitions stay inert. Uncertain binding is gated only when a candidate
  // alias is invoked, without allowing auxiliary values to hide its target.
  const unresolved = new Set();
  const resolve = argument => argument
    ? staticTokenValue(tokens, argument.index, state, unresolved, argument.inline)
    : null;
  let positionalIndex = 0;
  const nameArgument = args.named.get('name') || args.positional[positionalIndex++];
  const valueArgument = args.named.get('value') || args.positional[positionalIndex++];
  const name = resolve(nameArgument);
  const value = resolve(valueArgument);
  const ambiguous = args.ambiguous || positionalIndex < args.positional.length;
  const possibleNames = args.named.has('value') ? args.positional : args.positional.slice(0, -1);
  const names = ambiguous && !args.named.has('name')
    ? [name, ...possibleNames.map(resolve)]
    : [name];
  const target = ambiguous || value === null || /^@/.test(value)
    ? DYNAMIC_EXECUTION_MARKER
    : value;
  if (!/^[A-Za-z_][\w./\\-]*$/.test(target || '')) return [];
  return [...new Set(names.filter(candidate => /^[A-Za-z_][\w-]*$/.test(candidate || '')))]
    .map(candidate => ({ name: candidate.toLowerCase(), value: target }));
}

function scanInvokeScriptCalls(source, unquoted, depth, findings, analysis, state) {
  let dropped = null;
  const pattern = /(?:\$\{executioncontext\}|\$executioncontext)\.invokecommand\.invokescript\s*\(/gi;
  while (pattern.exec(unquoted) !== null) {
    if (!dropped) {
      dropped = [];
      maskQuotedStrings(source, dropped);
    }
    const argumentSource = source.slice(pattern.lastIndex);
    const payload = leadingStaticStringResult(argumentSource);
    if (payload === null) {
      findings.add(RULE_IDS.DYNAMIC_EXECUTION);
    } else {
      addNestedScan(
        payload,
        depth,
        findings,
        analysis,
        {
          executeBareScriptBlocks: true,
          site: payloadSite(state.site, positionAt(state.site, unmaskedOffset(dropped, pattern.lastIndex))),
        },
        state
      );
    }
  }
}

const DIRECT_COMMAND_FINDINGS = Object.freeze({
  'clear-content': RULE_IDS.CLEAR_CONTENT,
  clc: RULE_IDS.CLEAR_CONTENT,
  'clear-disk': RULE_IDS.CLEAR_DISK,
  'format-volume': RULE_IDS.FORMAT_VOLUME,
});

function scanStaticDotNetCalls(unquoted, findings, state) {
  if (/\[\s*(?:system\.)?io\.directory\s*\]\s*::\s*delete\s*\(/i.test(unquoted)) {
    findings.add(RULE_IDS.DOTNET_DIRECTORY_DELETE);
  }
  if (/\[\s*(?:system\.)?io\.file\s*\]\s*::\s*delete\s*\(/i.test(unquoted)) {
    findings.add(RULE_IDS.DOTNET_FILE_DELETE);
  }
  const activatorPattern = /\[\s*(?:system\.)?activator\s*\]\s*::\s*createinstance\s*\(\s*\[([A-Za-z_][\w-]*)\]/gi;
  let activatorMatch;
  while ((activatorMatch = activatorPattern.exec(unquoted)) !== null) {
    recordInvocation(state, `__class__:${activatorMatch[1].toLowerCase()}`);
  }
}

// A block read on its own records its own calls, so those in `rescannedRanges`
// are not placed here.
function recordInvokedBlockVariables(unquoted, state, dropped = [], rescannedRanges = []) {
  const record = match => {
    const name = match[1].toLowerCase();
    const offset = unmaskedOffset(dropped, match.index);
    const position = positionAt(state.site, offset);
    recordInvocation(state, name, position[0]);
    if (!isWithinRanges(rescannedRanges, offset)) noteVariableCall(state, name, position);
  };
  const invokedBlockVariable = /(\$\{[^}]+\}|\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\[[^\]]+\]|\.(?!getnewclosure\b)[A-Za-z_][\w-]*)*)(?:\.getnewclosure\s*\(\s*\))+\.\s*(?:invoke|invokereturnasis|invokewithcontext)\s*\(/gi;
  let invokedBlockMatch;
  while ((invokedBlockMatch = invokedBlockVariable.exec(unquoted)) !== null) {
    record(invokedBlockMatch);
  }
  const invokedMember = /(\$\{[^}]+\}|\$(?:[A-Za-z_][\w-]*:)?[A-Za-z_][\w-]*(?:\[[^\]]+\]|\.[A-Za-z_][\w-]*)+)\.\s*(?:invoke|invokereturnasis|invokewithcontext)\s*\(/gi;
  while ((invokedBlockMatch = invokedMember.exec(unquoted)) !== null) {
    record(invokedBlockMatch);
  }
}

function scanAliasInvocation(commandName, tokens, executable, scan) {
  const { state } = scan;
  const aliasTarget = state.aliases.get(commandName);
  if (aliasTarget) {
    addNestedScan(
      [aliasTarget, ...tokens.slice(1)].join(' '),
      scan.depth,
      scan.findings,
      scan.analysis,
      { executeBareScriptBlocks: true },
      state
    );
  }
  if (['set-alias', 'new-alias', 'sal', 'nal'].includes(commandName)) {
    for (const definition of staticAliasDefinitions(tokens, executable.quotedTokens, state)) {
      state.aliases.set(definition.name, definition.value);
      if (scan.pastSharedBudget) scan.findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
    }
  }
}

function recordNewObjectClass(tokens, quotedTokens, scan) {
  const { findings, state } = scan;
  let className = newObjectClassName(tokens, quotedTokens);
  const classReference = variableReference(className);
  if (classReference) {
    const staticClassName = state.staticScalars.get(classReference);
    if (staticClassName === undefined) {
      findings.add(RULE_IDS.DYNAMIC_EXECUTION);
      className = null;
    } else {
      className = staticClassName;
    }
  }
  if (className && /^[A-Za-z_][\w-]*$/.test(className)) {
    recordInvocation(state, `__class__:${className.toLowerCase()}`);
  }
}

function recordClassInvocations(commandName, tokens, executable, scan) {
  const { state } = scan;
  const classInvocation = commandName.match(/^\[([a-z_][\w-]*)\]::/i);
  if (classInvocation) recordInvocation(state, `__class__:${classInvocation[1].toLowerCase()}`);
  if (commandName === 'new-object') recordNewObjectClass(tokens, executable.quotedTokens, scan);
  const invokedMethod = /^((?:\$\{[^}]+\}|\$(?:[a-z_][\w-]*:)?[a-z_][\w-]*(?:\[[^\]]+\]|\.[a-z_][\w-]*)*))(?:\.getnewclosure\(\))*\.(?:invoke|invokereturnasis|invokewithcontext)(?:\(|$)/i;
  const invokedVariable = commandName.match(invokedMethod);
  if (invokedVariable) {
    state.invokedVariables.add(invokedVariable[1].toLowerCase());
    recordInvocation(state, invokedVariable[1].toLowerCase());
  }
  // A call already marked as dynamic still runs what the variable holds.
  const called = commandName.replace(DYNAMIC_EXECUTION_MARKER, '').match(invokedMethod);
  if (called) noteVariableCall(state, called[1].toLowerCase());
  if (commandName === '.' && tokens[1]) {
    recordInvocation(state, commandBasename(tokens[1]));
    noteVariableCall(state, variableReference(tokens[1]));
  }
}

// `& $variable ...` where the variable holds a static command string.
function scanCallOperatorReference(tokens, upstreamTokens, scan) {
  const { findings, state } = scan;
  const invokedReference = variableReference(tokens[0]);
  if (!invokedReference) return;
  // Whether a known block is the one in place at this call is settled once the
  // whole command has been read.
  noteVariableCall(state, invokedReference);
  if (state.deferredFunctions.has(invokedReference)) return;
  const commandValue = state.staticScalars.get(invokedReference);
  if (commandValue === undefined) {
    findings.add(RULE_IDS.DYNAMIC_EXECUTION);
  } else if (POWERSHELL_COMMANDS.has(commandBasename(commandValue))) {
    scanNestedPowerShell(
      [commandValue, ...tokens.slice(1)],
      scan.depth,
      findings,
      scan.analysis,
      state,
      upstreamTokens
    );
  } else {
    addNestedScan(
      [commandValue, ...tokens.slice(1)].join(' '),
      scan.depth,
      findings,
      scan.analysis,
      { executeBareScriptBlocks: true },
      state
    );
  }
}

function scanInvokeExpression(tokens, scan) {
  const { findings, state } = scan;
  let payload = tokens.slice(1).join(' ');
  const payloadReference = variableReference(payload);
  if (payloadReference) {
    const staticValue = state.staticScalars.get(payloadReference);
    if (staticValue === undefined) {
      findings.add(RULE_IDS.DYNAMIC_EXECUTION);
      return;
    }
    payload = staticValue;
  }
  if (payload) {
    addNestedScan(
      payload,
      scan.depth,
      findings,
      scan.analysis,
      { executeBareScriptBlocks: true },
      state
    );
  }
}

function scanCommandFamily(commandName, tokens, upstreamTokens, scan) {
  const { findings, state } = scan;
  if (POWERSHELL_COMMANDS.has(commandName)) {
    scanNestedPowerShell(tokens, scan.depth, findings, scan.analysis, state, upstreamTokens);
  } else if (commandName === 'cmd') {
    scanCmd(tokens, scan.depth, findings, scan.analysis, state);
  } else if (commandName === 'invoke-expression' || commandName === 'iex') {
    scanInvokeExpression(tokens, scan);
  } else if (Object.hasOwn(DIRECT_COMMAND_FINDINGS, commandName)) {
    findings.add(DIRECT_COMMAND_FINDINGS[commandName]);
  }
}

/**
 * Scan one pipeline segment. Returns null for inert segments, otherwise
 * whether the segment deletes and whether it carries `-Recurse`.
 */
function scanStatementSegment(statement, index, scan) {
  const { findings, state } = scan;
  const segmentTokens = statement[index];
  state.position = scan.positionOf(segmentTokens);
  const executable = executableSegment(segmentTokens);
  const tokens = executable.tokens;
  if (tokens.length === 0) return null;
  if (executable.firstTokenQuoted && !segmentTokens.invokedByCallOperator) return null;

  const commandName = commandBasename(tokens[0]);
  recordInvocation(state, commandName);
  scanAliasInvocation(commandName, tokens, executable, scan);
  recordClassInvocations(commandName, tokens, executable, scan);
  markPowerShellElevation(tokens, scan.analysis);
  scanStartProcess(tokens, scan.depth, findings, scan.analysis, state);
  scanScriptBlockConsumer(tokens, executable.quotedTokens, findings, state);
  if (tokens.some(token => commandBasename(token) === DYNAMIC_EXECUTION_MARKER)) {
    findings.add(RULE_IDS.DYNAMIC_EXECUTION);
  }
  if (segmentTokens.invokedByCallOperator) {
    scanCallOperatorReference(tokens, statement[index - 1], scan);
  }
  scanCommandFamily(commandName, tokens, statement[index - 1], scan);

  return {
    deletes: scanDeleteSegment(tokens, findings, executable.quotedTokens),
    recurses: tokens.some(
      (token, tokenIndex) => !executable.quotedTokens[tokenIndex] &&
        isEnabledSwitch(token, 'recurse')
    ),
  };
}

function scanStatement(statement, scan) {
  const deleteSegments = new Set();
  const recurseSegments = new Set();

  for (let index = 0; index < statement.length; index += 1) {
    const result = scanStatementSegment(statement, index, scan);
    if (!result) continue;
    if (result.deletes) deleteSegments.add(index);
    if (result.recurses) recurseSegments.add(index);
  }

  const hasUpstreamRecurse = [...recurseSegments].some(index => !deleteSegments.has(index));
  if (statement.length > 1 && deleteSegments.size > 0 && hasUpstreamRecurse) {
    scan.findings.add(RULE_IDS.PIPELINE_RECURSE);
  }
}

// Places this level's stored blocks: in the text, in their scope, and as the
// bodies they run as.
function bindBlockDefinitions(state, deferredFunctions, depth, blockDepth) {
  const { site } = state;
  const definitions = deferredFunctions.map(definition => {
    const position = positionAt(site, definition.index);
    return {
      ...definition,
      index: position[0],
      position,
      scope: bindingScope(site, definition.functionName),
      branch: site.branch,
      bodySite: bodySite(site, definition.index, definition.functionName),
      depth,
      blockDepth,
    };
  });
  for (const definition of definitions) {
    if (definition.functionName.startsWith('$')) addBlockBinding(state.timeline, definition);
  }
  return definitions;
}

// Points the shared state at one level of text. Text that is not cut from the
// level around it runs where that level is. `leave` restores that level.
function enterScanLevel(state, options) {
  const { blockDepth: enclosingBlockDepth, site: enclosingSite, position: enclosingPosition } = state;
  const blockDepth = options.blockDepth ?? enclosingBlockDepth;
  const site = options.site ?? payloadSite(enclosingSite, enclosingPosition ?? positionAt(enclosingSite, 0));
  state.blockDepth = blockDepth;
  state.site = site;
  state.position = null;
  const leave = () => {
    state.blockDepth = enclosingBlockDepth;
    state.site = enclosingSite;
    state.position = enclosingPosition;
  };
  return { blockDepth, site, leave };
}

function scanHereStringExpressions(expressions, offsets, level) {
  const { depth, findings, analysis, state, site } = level;
  expressions.forEach((payload, index) => {
    const literal = payloadSite(site, positionAt(site, offsets[index]));
    const options = { executeBareScriptBlocks: true, site: nestedSite(literal, 0, 'branch') };
    addNestedScan(payload, depth, findings, analysis, options, state);
  });
}

// Records what this level's text binds and calls.
function recordLevelBindings(containers, text, toSource, level) {
  const { depth, state, blockDepth } = level;
  const { deferredFunctions, outer, rescannedRanges, childRanges } = containers;
  const definitions = bindBlockDefinitions(state, deferredFunctions, depth, blockDepth + 1);
  recordValueBindings(state, outer, toSource, deferredFunctions);
  registerDeferredBindings(state, definitions, text.assignments, text.dropped, childRanges);
  recordInvokedBlockVariables(text.unquoted, state, text.dropped, rescannedRanges);
}

function scanContainerBodies(bodies, level) {
  const { depth, findings, analysis, state, blockDepth, site } = level;
  for (const entry of bodies) {
    const entrySite = entry.pinned
      ? nestedSite(payloadSite(site, positionAt(site, entry.offset)), 0, 'branch')
      : nestedSite(site, entry.offset, entry.kind);
    if (entry.isScriptBlock) {
      const blockOptions = { ...entry.options, blockDepth: blockDepth + 1, site: entrySite };
      addBlockScan(entry.body, depth, findings, analysis, blockOptions, state);
    } else {
      addNestedScan(entry.body, depth, findings, analysis, { ...entry.options, blockDepth, site: entrySite }, state);
    }
  }
}

function scanPowerShell(command, depth, findings, analysis = null, options = {}, scanState = null) {
  const raw = normalizeSmartQuotes(command);
  if (!raw.trim()) return;

  const state = scanState || createScanState();
  const { blockDepth, site, leave } = enterScanLevel(state, options);
  const level = { depth, findings, analysis, state, blockDepth, site };
  // Blocks are scanned before the statements around them, so past the original
  // budget a recorded scalar or alias is reported: its order is not known.
  // Re-parsed text (iex, aliases) shares this state and stays inside its blocks.
  const pastSharedBudget = depth + blockDepth > MAX_SCAN_DEPTH;
  const collectScalars = text => {
    if (collectStaticScalarAssignments(text, state) && pastSharedBudget) findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
  };

  const hereStringExpressions = [];
  const hereStringOffsets = [];
  const normalizedHereStrings = normalizeHereStrings(raw, hereStringExpressions, state.stopParsing, hereStringOffsets);
  const withoutComments = stripPowerShellComments(normalizedHereStrings);
  collectScalars(withoutComments);
  // Where each dropped backtick was, so that bindings and calls are both
  // counted in the text before backticks were dropped.
  const dropped = [];
  const unquoted = maskQuotedStrings(withoutComments, dropped);
  scanInvokeScriptCalls(withoutComments, unquoted, depth, findings, analysis, state);
  scanStaticDotNetCalls(unquoted, findings, state);
  scanHereStringExpressions(hereStringExpressions, hereStringOffsets, level);

  const { staticScalars, loops, stopParsing } = state;
  const containers = extractExecutableContainers(withoutComments, { ...options, staticScalars, loops, stopParsing });
  // An assignment on the line of a loop body is a statement too.
  let assignments = unquoted;
  if (containers.loopBodyEnds.length > 0) {
    const ended = endLoopBodies(withoutComments, containers.loopBodyEnds);
    collectScalars(ended);
    assignments = maskQuotedStrings(ended);
  }
  const toSource = containerSourceOffsets(containers.grown);
  recordLevelBindings(containers, { assignments, unquoted, dropped }, toSource, level);
  scanContainerBodies(containers.bodies, level);

  const positionOf = tokens => positionAt(site, toSource(tokens.start));
  const scan = { depth, findings, analysis, state, pastSharedBudget, positionOf };
  for (const statement of parseStatements(containers.outer)) scanStatement(statement, scan);
  leave();
}

function invocationIndexes(state, commandName) {
  const explicit = (state.invocationSites.get(commandName) || []).filter(index => Number.isInteger(index));
  return explicit.length > 0 ? explicit : [Number.POSITIVE_INFINITY];
}

function activeDefinitions(state, commandName, index) {
  const active = (state.definitionHistory.get(commandName) || []).filter(definition => (
    definition.index <= index && (definition.supersededAt === undefined || index < definition.supersededAt)
  ));
  return active.length > 0 ? [active[active.length - 1]] : [];
}

function scanDefinition(definition, findings, analysis, state) {
  if (state.scannedFunctions.has(definition)) return;
  state.scannedFunctions.add(definition);
  const options = definition.functionName.startsWith('__class__:')
    ? { executeBareScriptBlocks: true }
    : {};
  if (definition.blockDepth > MAX_BLOCK_DEPTH) {
    findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
    return;
  }
  options.blockDepth = definition.blockDepth;
  options.site = definition.bodySite;
  addNestedScan(definition.body, definition.depth, findings, analysis, options, state);
}

// Read the bodies that are invoked by name, then the blocks that variable calls
// can find in source order and scope, until no new body turns up.
function resolveDeferredFunctions(findings, analysis, state) {
  state.pendingInvocations.push(...[...state.invokedCommands].map(commandName => ({ commandName })));
  state.resolvingFunctions = true;
  let cursor = 0;
  let foundBlocks = true;
  while (foundBlocks) {
    for (; cursor < state.pendingInvocations.length; cursor += 1) {
      const { commandName, index } = state.pendingInvocations[cursor];
      for (const invocationIndex of index === undefined ? invocationIndexes(state, commandName) : [index]) {
        for (const definition of activeDefinitions(state, commandName, invocationIndex)) {
          scanDefinition(definition, findings, analysis, state);
        }
      }
    }
    const calls = evaluateCalls(state.timeline);
    if (calls.unbound) findings.add(RULE_IDS.DYNAMIC_EXECUTION);
    if (calls.exceeded) findings.add(RULE_IDS.SCAN_DEPTH_EXCEEDED);
    const unread = [...calls.definitions].filter(definition => !state.scannedFunctions.has(definition));
    for (const definition of unread) scanDefinition(definition, findings, analysis, state);
    foundBlocks = unread.length > 0;
  }
  state.resolvingFunctions = false;
}

function flagUnresolvedVariableInvocations(findings, state) {
  for (const commandName of state.invokedVariables) {
    if (invocationIndexes(state, commandName).some(index => activeDefinitions(state, commandName, index).length === 0)) {
      findings.add(RULE_IDS.DYNAMIC_EXECUTION);
    }
  }
}

/**
 * Bounded command-resolution probes:
 *   $p = (Get-Command python).Source; & $p --version
 * The same variable is invoked immediately after the lookup with one literal
 * version or help flag (--version, -v, -V, --help, -h), no quoting, pipe,
 * redirection or second command, so Get-Command can only decide where the
 * call resolves, not what runs. Get-Command can still resolve a shadowed
 * command, so the allowance is opt-in via GATEGUARD_ALLOW_COMMAND_PROBES.
 */
const COMMAND_PROBE_PATTERN = /^[ \t]*\$([a-z_]\w*)[ \t]*=[ \t]*\([ \t]*Get-Command[ \t]+[a-z0-9_.-]+[ \t]*\)\.Source[ \t]*;[ \t]*&[ \t]+\$\1[ \t]+(--version|-v|-V|--help|-h)[ \t]*$/i;
const COMMAND_PROBE_FLAGS = new Set(['--version', '-v', '-V', '--help', '-h']);

function isCommandResolutionProbe(command) {
  const match = COMMAND_PROBE_PATTERN.exec(command);
  return match !== null && COMMAND_PROBE_FLAGS.has(match[2]);
}

function commandResolutionProbesAllowed(env) {
  const value = env
    ? env.GATEGUARD_ALLOW_COMMAND_PROBES
    : process.env.GATEGUARD_ALLOW_COMMAND_PROBES;
  return parseBoolean(value, false);
}

function scanCommand(command, findings, analysis, loops, stopParsing = null) {
  const state = createScanState(loops, stopParsing);
  scanPowerShell(command, 0, findings, analysis, { site: ROOT_SITE }, state);
  resolveDeferredFunctions(findings, analysis, state);
  flagUnresolvedVariableInvocations(findings, state);
}

/**
 * Scan a command with one reading of its stop-parsing tokens; a `split` of null
 * reads it without them. If a loop ended in it, two more scans follow, and the
 * findings are combined. Every scan has its own state, so the stop-parsing state
 * of each is returned.
 *
 * The first scan ends each `foreach` statement at its body and also scans every
 * body that the loop used to run, so nothing inside those goes unseen. Those
 * bodies can leave values and names behind that the command never sets, so the
 * `alone` scan reads the command without them. The `prior` scan reads it as it
 * was read before. Its `dynamic-execution` is left out only when ending the
 * loop `changed` a reading: an expression in parentheses that counted as one
 * the loop runs, a block that the loop ran at once so that its name stayed
 * unknown, or a command on the line of the loop body. The first scan cannot
 * answer for a block that only the loop made it scan, such as the cases of
 * `$x = switch`, so then nothing is left out.
 */
function scanLoopHandlings(command, findings, analysis, split = null) {
  const scanWith = (target, handling) => {
    const stopParsing = split === null ? null : createStopParsing(command, split);
    scanCommand(command, target, analysis, handling, stopParsing);
    return stopParsing;
  };
  const loops = createLoopHandling();
  const first = scanWith(findings, loops);
  if (!loops.endsLoop) return [first];
  const alone = scanWith(findings, createLoopHandling({ alone: true }));
  const priorFindings = new Set();
  const prior = scanWith(priorFindings, createLoopHandling({ prior: true }));
  for (const ruleId of priorFindings) {
    if (ruleId !== RULE_IDS.DYNAMIC_EXECUTION || !loops.changed || loops.onLoopAccount) findings.add(ruleId);
  }
  return [first, alone, prior];
}

/**
 * Scan the command as PowerShell reads its stop-parsing tokens and the comment
 * openers inside its words. A command with any of these is also scanned without
 * this handling, so it never reports less for having one.
 */
function scanCommandReadings(command, findings, analysis) {
  const readings = scanLoopHandlings(command, findings, analysis, 0);
  if (readings.some(reading => reading.found)) scanLoopHandlings(command, findings, analysis);
  if (!readings.some(hasOtherTailSplits)) return;
  for (let split = 1; split < STOP_PARSING_TAIL_SPLITS.length; split += 1) {
    scanLoopHandlings(command, findings, analysis, split);
  }
}

function classifyPowerShellDestructiveCommand(command, options = {}) {
  if (typeof command !== 'string' || !command.trim()) return [];

  const findings = new Set();
  scanCommandReadings(command, findings, null);
  if (
    findings.size === 1 &&
    findings.has(RULE_IDS.DYNAMIC_EXECUTION) &&
    commandResolutionProbesAllowed(options.env) &&
    isCommandResolutionProbe(command)
  ) {
    return [];
  }
  return [...findings];
}

function isElevatedPowerShellCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;

  const analysis = { elevated: false };
  scanCommandReadings(command, new Set(), analysis);
  return analysis.elevated;
}

module.exports = {
  RULE_IDS,
  classifyPowerShellDestructiveCommand,
  isElevatedPowerShellCommand,
};
