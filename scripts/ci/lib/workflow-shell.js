/**
 * Minimal shell lexer for workflow `run:` values and executable action
 * script inputs.
 *
 * Produces command segments with decoded words, blanks shell comments and
 * heredoc bodies from `clean`, and collects executable nested scripts from
 * command substitutions, backticks, and `sh/bash -c` arguments.
 */

const ANSI_ESCAPES = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  "'": "'",
  '"': '"',
  0: '\0',
};
const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SHELL_WRAPPERS = new Set(['env', 'sudo', 'command', 'exec', 'time', 'nohup']);
const JS_EXEC_FUNCTIONS = new Set([
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
]);

function createShellScanState() {
  return {
    index: 0,
    quote: null,
    atWordStart: true,
    word: null,
    words: [],
    commands: [],
    currentNestedRaw: [],
    pendingHeredocs: [],
    blankRanges: [],
  };
}

function scanShellRaw(script) {
  let state = createShellScanState();
  while (state.index < script.length) {
    state = advanceShellState(script, state);
  }
  const finished = finishShellCommand(state);
  return { commands: finished.commands, blankRanges: finished.blankRanges };
}

function advanceShellState(script, state) {
  const ch = script[state.index];
  if (state.quote === 'single') return advanceSingleQuote(script, state, ch);
  if (state.quote === 'ansi') return advanceAnsiQuote(script, state, ch);
  if (state.quote === 'double') return advanceDoubleQuote(script, state, ch);
  return advanceOutsideQuote(script, state, ch);
}

function startShellWord(state, position) {
  if (state.word) return state;
  return { ...state, word: { start: position, end: position, value: '' } };
}

function appendShellWord(state, value, end) {
  const base = state.word || { start: state.index, end: state.index, value: '' };
  return {
    ...state,
    word: { ...base, value: base.value + value, end },
  };
}

function extendShellWord(state, end) {
  if (!state.word) return state;
  return { ...state, word: { ...state.word, end } };
}

function finishShellWord(state) {
  if (!state.word) return state;
  return { ...state, words: [...state.words, state.word], word: null };
}

function finishShellCommand(state) {
  const withFinishedWord = finishShellWord(state);
  if (withFinishedWord.words.length === 0) {
    return { ...withFinishedWord, currentNestedRaw: [] };
  }
  const words = withFinishedWord.words;
  const command = {
    words,
    start: words[0].start,
    end: words[words.length - 1].end,
    nestedRaw: withFinishedWord.currentNestedRaw,
  };
  return {
    ...withFinishedWord,
    words: [],
    currentNestedRaw: [],
    commands: [...withFinishedWord.commands, command],
  };
}

function openShellQuote(state, quote, advance) {
  const withWord = startShellWord(state, state.index);
  return { ...withWord, quote, atWordStart: false, index: state.index + advance };
}

function closeShellQuote(state, nextIndex) {
  return { ...extendShellWord(state, nextIndex), quote: null, index: nextIndex };
}

function attachNestedShell(state, nested, blankStart, blankEnd) {
  const withWord = appendShellWord(startShellWord(state, state.index), '', blankEnd);
  return {
    ...withWord,
    index: blankEnd,
    atWordStart: false,
    currentNestedRaw: [...state.currentNestedRaw, nested],
    blankRanges: [...state.blankRanges, { start: blankStart, end: blankEnd }],
  };
}

function advanceOutsideQuote(script, state, ch) {
  if (ch === '\\') return advanceOutsideEscape(script, state);
  if (ch === '$') return advanceDollarOutside(script, state);
  if (ch === '`') return advanceBacktick(script, state);
  if (ch === "'") return openShellQuote(state, 'single', 1);
  if (ch === '"') return openShellQuote(state, 'double', 1);
  if (ch === '#') return advanceHash(script, state);
  if (ch === '\n') return advanceNewline(script, state);
  if (ch === ' ' || ch === '\t' || ch === '\r') return advanceSpace(state);
  if (ch === ';' || ch === '|') return advanceSeparator(state);
  if (ch === '&') return advanceAmpersand(script, state);
  if (ch === '<') return advanceLessThan(script, state);
  if (ch === '>' || ch === '(' || ch === ')') return advanceWordDelimiter(state);
  return advancePlainChar(state, ch);
}

function advanceSpace(state) {
  const finished = finishShellWord(state);
  return { ...finished, index: state.index + 1, atWordStart: true };
}

function advanceSeparator(state) {
  const finished = finishShellCommand(state);
  return { ...finished, index: state.index + 1, atWordStart: true };
}

function advanceWordDelimiter(state) {
  const finished = finishShellWord(state);
  return { ...finished, index: state.index + 1, atWordStart: true };
}

function advancePlainChar(state, ch) {
  const appended = appendShellWord(state, ch, state.index + 1);
  return { ...appended, index: state.index + 1, atWordStart: false };
}

function advanceHash(script, state) {
  if (!state.atWordStart) return advancePlainChar(state, '#');
  const lineEnd = script.indexOf('\n', state.index);
  const end = lineEnd === -1 ? script.length : lineEnd;
  return {
    ...state,
    index: end,
    blankRanges: [...state.blankRanges, { start: state.index, end }],
  };
}

function advanceOutsideEscape(script, state) {
  const index = state.index;
  const next = script[index + 1];
  if (next === undefined) return advancePlainChar(state, '\\');
  if (next === '\n') return { ...state, index: index + 2 };
  const appended = appendShellWord(state, next, index + 2);
  return { ...appended, index: index + 2, atWordStart: false };
}

function advanceDollarOutside(script, state) {
  const next = script[state.index + 1];
  if (next === "'") return openShellQuote(state, 'ansi', 2);
  if (next === '"') return openShellQuote(state, 'double', 2);
  if (next === '(') return advanceDollarParen(script, state);
  return advancePlainChar(state, '$');
}

function advanceDollarParen(script, state) {
  const parsed = parseDollarSubstitution(script, state.index);
  const nested = {
    kind: 'substitution',
    text: parsed.body,
    start: parsed.bodyStart,
    outputToCommand: true,
  };
  return attachNestedShell(state, nested, state.index, parsed.endIndex);
}

function advanceBacktick(script, state) {
  const parsed = parseBacktickSubstitution(script, state.index);
  const nested = {
    kind: 'substitution',
    text: parsed.body,
    start: parsed.bodyStart,
    outputToCommand: true,
  };
  return attachNestedShell(state, nested, state.index, parsed.endIndex);
}

function advanceAmpersand(script, state) {
  const index = state.index;
  const prev = index > 0 ? script[index - 1] : '';
  const next = script[index + 1];
  if (prev === '>' || prev === '<' || next === '>') {
    const appended = appendShellWord(state, '&', index + 1);
    return { ...appended, index: index + 1, atWordStart: false };
  }
  const finished = finishShellCommand(state);
  return { ...finished, index: index + 1, atWordStart: true };
}

function advanceLessThan(script, state) {
  const index = state.index;
  if (script[index + 1] === '<') {
    if (script[index + 2] === '<') {
      const finished = finishShellWord(state);
      return { ...finished, index: index + 3, atWordStart: true };
    }
    const parsed = parseHeredocStart(script, index);
    if (parsed) {
      const base = finishShellWord(state);
      return {
        ...base,
        index: parsed.nextIndex,
        pendingHeredocs: [...base.pendingHeredocs, parsed.heredoc],
        atWordStart: true,
      };
    }
  }
  return advanceWordDelimiter(state);
}

function peekShellWords(state) {
  return state.word ? [...state.words, state.word] : state.words;
}

function advanceNewline(script, state) {
  if (state.pendingHeredocs.length === 0) {
    const finished = finishShellCommand(state);
    return { ...finished, index: state.index + 1, atWordStart: true };
  }
  const start = state.index + 1;
  const located = locateHeredocBodies(script, start, state.pendingHeredocs);
  const extraNested = buildHeredocNested(peekShellWords(state), located.bodies);
  const withNested = extraNested.length > 0
    ? { ...state, currentNestedRaw: [...state.currentNestedRaw, ...extraNested] }
    : state;
  const finished = finishShellCommand(withNested);
  return {
    ...finished,
    index: located.cursor,
    atWordStart: true,
    pendingHeredocs: [],
    blankRanges: [...finished.blankRanges, { start, end: located.cursor }],
  };
}

function advanceSingleQuote(script, state, ch) {
  const index = state.index;
  if (ch === "'") return closeShellQuote(state, index + 1);
  const appended = appendShellWord(state, ch, index + 1);
  return { ...appended, index: index + 1 };
}

function advanceAnsiQuote(script, state, ch) {
  const index = state.index;
  if (ch === '\\' && script[index + 1] !== undefined) {
    const escaped = script[index + 1];
    const decoded = ANSI_ESCAPES[escaped] !== undefined ? ANSI_ESCAPES[escaped] : escaped;
    const appended = appendShellWord(state, decoded, index + 2);
    return { ...appended, index: index + 2 };
  }
  if (ch === "'") return closeShellQuote(state, index + 1);
  const appended = appendShellWord(state, ch, index + 1);
  return { ...appended, index: index + 1 };
}

function advanceDoubleQuote(script, state, ch) {
  const index = state.index;
  if (ch === '\\') return advanceDoubleEscape(script, state);
  if (ch === '"') return closeShellQuote(state, index + 1);
  if (ch === '$' && script[index + 1] === '(') return advanceDollarParen(script, state);
  if (ch === '`') return advanceBacktick(script, state);
  const appended = appendShellWord(state, ch, index + 1);
  return { ...appended, index: index + 1 };
}

function advanceDoubleEscape(script, state) {
  const index = state.index;
  const next = script[index + 1];
  if (next === undefined) {
    const appended = appendShellWord(state, '\\', index + 1);
    return { ...appended, index: index + 1 };
  }
  if (next === '\n') return { ...state, index: index + 2 };
  if (next === '$' || next === '`' || next === '"' || next === '\\') {
    const appended = appendShellWord(state, next, index + 2);
    return { ...appended, index: index + 2 };
  }
  const appended = appendShellWord(state, '\\', index + 1);
  return { ...appended, index: index + 1 };
}

function parseDollarSubstitution(script, index) {
  const bodyStart = index + 2;
  const closeIndex = findMatchingParen(script, bodyStart);
  return {
    body: script.slice(bodyStart, closeIndex),
    bodyStart,
    endIndex: Math.min(closeIndex + 1, script.length),
  };
}

function parseBacktickSubstitution(script, index) {
  const bodyStart = index + 1;
  const closeIndex = findMatchingBacktick(script, bodyStart);
  return {
    body: script.slice(bodyStart, closeIndex),
    bodyStart,
    endIndex: Math.min(closeIndex + 1, script.length),
  };
}

function findMatchingParen(script, startIndex) {
  let depth = 1;
  let i = startIndex;
  while (i < script.length) {
    const ch = script[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipSubstitutionQuoted(script, i, ch);
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return script.length;
}

function skipSubstitutionQuoted(script, startIndex, quote) {
  let i = startIndex + 1;
  while (i < script.length) {
    if (quote !== "'" && script[i] === '\\') {
      i += 2;
      continue;
    }
    if (script[i] === quote) return i + 1;
    i += 1;
  }
  return script.length;
}

function findMatchingBacktick(script, startIndex) {
  let i = startIndex;
  while (i < script.length) {
    if (script[i] === '\\') {
      i += 2;
      continue;
    }
    if (script[i] === '`') return i;
    i += 1;
  }
  return script.length;
}

function parseHeredocStart(script, index) {
  const stripTabs = script[index + 2] === '-';
  const cursor = skipHorizontalSpace(script, index + (stripTabs ? 3 : 2));
  if (cursor >= script.length || /[\n;|&<>()]/.test(script[cursor])) {
    return null;
  }
  const delimiter = readHeredocDelimiter(script, cursor);
  if (!delimiter || delimiter.value === '') {
    return null;
  }
  return {
    heredoc: { delimiter: delimiter.value, stripTabs, quoted: delimiter.quoted },
    nextIndex: delimiter.nextIndex,
  };
}

function skipHorizontalSpace(script, cursor) {
  let i = cursor;
  while (i < script.length && (script[i] === ' ' || script[i] === '\t')) {
    i += 1;
  }
  return i;
}

function readHeredocDelimiter(script, startIndex) {
  let value = '';
  let quoted = false;
  let i = startIndex;
  while (i < script.length) {
    const ch = script[i];
    if (/[\s;|&<>()]/.test(ch)) break;
    if (ch === "'") {
      const close = script.indexOf("'", i + 1);
      if (close === -1) return null;
      quoted = true;
      value += script.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      const close = findQuotedEnd(script, i + 1, '"');
      quoted = true;
      value += decodeDoubleQuotedSlice(script.slice(i + 1, close));
      i = close + 1;
      continue;
    }
    if (ch === '\\' && i + 1 < script.length) {
      quoted = true;
      value += script[i + 1];
      i += 2;
      continue;
    }
    value += ch;
    i += 1;
  }
  return { value, nextIndex: i, quoted };
}

function findQuotedEnd(script, startIndex, quote) {
  let i = startIndex;
  while (i < script.length) {
    if (script[i] === '\\') {
      i += 2;
      continue;
    }
    if (script[i] === quote) return i;
    i += 1;
  }
  return script.length;
}

function decodeDoubleQuotedSlice(value) {
  let result = '';
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '\\' && i + 1 < value.length) {
      i += 1;
      result += value[i];
    } else {
      result += value[i];
    }
  }
  return result;
}

function locateHeredocBodies(script, startIndex, heredocs) {
  return heredocs.reduce((state, heredoc) => {
    const found = findHeredocEnd(script, state.cursor, heredoc);
    const rawBody = script.slice(state.cursor, found.bodyEnd);
    const body = heredoc.stripTabs ? rawBody.replace(/^\t+/gm, '') : rawBody;
    return {
      cursor: found.nextIndex,
      bodies: [...state.bodies, { heredoc, body, bodyStart: state.cursor }],
    };
  }, { cursor: startIndex, bodies: [] });
}

function findHeredocEnd(script, startIndex, heredoc) {
  let cursor = startIndex;
  while (cursor <= script.length) {
    const lineEnd = script.indexOf('\n', cursor);
    const end = lineEnd === -1 ? script.length : lineEnd;
    const rawLine = script.slice(cursor, end).replace(/\r$/, '');
    const candidate = heredoc.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
    if (candidate === heredoc.delimiter) {
      return { bodyEnd: cursor, nextIndex: lineEnd === -1 ? script.length : lineEnd + 1 };
    }
    if (lineEnd === -1) return { bodyEnd: script.length, nextIndex: script.length };
    cursor = lineEnd + 1;
  }
  return { bodyEnd: script.length, nextIndex: script.length };
}

function buildHeredocNested(words, bodies) {
  const shellProgram = isShellStdinProgram(words);
  return bodies.flatMap((entry, index) => {
    if (index === 0 && shellProgram) {
      return [{ kind: 'heredoc', text: entry.body, start: entry.bodyStart }];
    }
    if (entry.heredoc.quoted) return [];
    return collectHeredocSubstitutions(entry.body, entry.bodyStart);
  });
}

function isShellStdinProgram(words) {
  const commandIndex = findShellCommandIndex(words);
  if (commandIndex === -1) return false;
  const args = words.slice(commandIndex + 1).map(word => word.value);
  if (args.some(arg => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg))) return false;
  return args.every(arg => /^-/.test(arg));
}

function collectHeredocSubstitutions(body, bodyStart) {
  let nested = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$' && body[i + 1] === '(') {
      const parsed = parseDollarSubstitution(body, i);
      nested = [...nested, {
        kind: 'substitution',
        text: parsed.body,
        start: bodyStart + parsed.bodyStart,
        outputToCommand: false,
      }];
      i = parsed.endIndex;
      continue;
    }
    if (ch === '`') {
      const parsed = parseBacktickSubstitution(body, i);
      nested = [...nested, {
        kind: 'substitution',
        text: parsed.body,
        start: bodyStart + parsed.bodyStart,
        outputToCommand: false,
      }];
      i = parsed.endIndex;
      continue;
    }
    i += 1;
  }
  return nested;
}

function applyBlankRanges(script, ranges) {
  return ranges.reduce((text, range) => blankRange(text, range), script);
}

function blankRange(text, range) {
  const start = Math.max(0, range.start);
  const end = Math.min(text.length, range.end);
  if (end <= start) return text;
  const masked = text.slice(start, end).replace(/[^\r\n]/g, ' ');
  return text.slice(0, start) + masked + text.slice(end);
}

function resolveCommandNested(command) {
  const nested = command.nestedRaw.map(raw => ({
    ...raw,
    analysis: analyzeShell(raw.text),
  }));
  return { command, nested };
}

function toResolvedCommand(entry) {
  const { command, nested } = entry;
  return {
    words: command.words,
    start: command.start,
    end: command.end,
    substitutedWords: nested
      .filter(item => item.kind === 'substitution' && item.outputToCommand)
      .flatMap(item => deterministicSubstitutionWords(item)),
  };
}

function deterministicSubstitutionWords(item) {
  const analysis = item.analysis;
  if (!analysis || analysis.commands.length !== 1) return [];
  if (/[<>|;&\n`]/.test(analysis.clean.trim())) return [];
  const words = analysis.commands[0].words.map(word => word.value);
  const commandName = words[0] ? words[0].replace(/^.*\//, '') : '';
  if (commandName !== 'echo') return [];
  return words.slice(1).filter(word => !/^-[neE]+$/.test(word));
}

function analyzeShell(script) {
  const scanned = scanShellRaw(script);
  const resolved = scanned.commands.map(resolveCommandNested);
  const commands = resolved.map(toResolvedCommand);
  const substitutionNested = resolved.flatMap(entry => entry.nested);
  const shellNested = commands
    .flatMap(command => findShellCommandNested(command.words))
    .map(entry => ({ ...entry, analysis: analyzeShell(entry.text) }));
  return {
    text: script,
    clean: applyBlankRanges(script, scanned.blankRanges),
    commands,
    nested: [...substitutionNested, ...shellNested],
  };
}

function findShellCommandNested(words) {
  const commandIndex = findShellCommandIndex(words);
  if (commandIndex === -1) return [];
  return shellDashCArguments(words.slice(commandIndex + 1));
}

function findShellCommandIndex(words) {
  for (let i = 0; i < words.length; i++) {
    const value = words[i].value;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) continue;
    const base = value.replace(/^.*\//, '');
    if (SHELL_BINARIES.has(base)) return i;
    if (SHELL_WRAPPERS.has(base) || /^-[A-Za-z-]+$/.test(value)) continue;
    return -1;
  }
  return -1;
}

function shellDashCArguments(args) {
  const flagIndex = args.findIndex(arg => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg.value));
  if (flagIndex === -1) return [];
  const target = args[flagIndex + 1];
  if (!target) return [];
  return [{ kind: 'shell-c', text: target.value, start: target.start }];
}

function flattenShellAnalysis(analysis) {
  const direct = { analysis, offset: 0 };
  return [
    direct,
    ...analysis.nested.flatMap(nested =>
      flattenShellAnalysis(nested.analysis).map(child => ({
        ...child,
        offset: nested.start + child.offset,
      })),
    ),
  ];
}

function extractJavaScriptCommandStrings(script) {
  let commands = [];
  let index = 0;
  while (index < script.length) {
    const ch = script[index];
    if (ch === '/' && script[index + 1] === '/') {
      index = skipJavaScriptLineComment(script, index);
      continue;
    }
    if (ch === '/' && script[index + 1] === '*') {
      index = skipJavaScriptBlockComment(script, index);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      index = readJavaScriptStringLiteral(script, index, ch).nextIndex;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const identifier = readJavaScriptIdentifier(script, index);
      const argument = JS_EXEC_FUNCTIONS.has(identifier.value)
        ? readExecCallArgument(script, identifier.nextIndex)
        : null;
      if (argument) {
        commands = [...commands, argument];
        index = argument.nextIndex;
        continue;
      }
      index = identifier.nextIndex;
      continue;
    }
    index += 1;
  }
  return commands;
}

function readJavaScriptIdentifier(script, index) {
  let end = index + 1;
  while (end < script.length && /[A-Za-z0-9_$]/.test(script[end])) {
    end += 1;
  }
  return { value: script.slice(index, end), nextIndex: end };
}

function readExecCallArgument(script, index) {
  let cursor = skipJavaScriptTrivia(script, index);
  if (script[cursor] !== '(') return null;
  cursor = skipJavaScriptTrivia(script, cursor + 1);
  const quote = script[cursor];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  const literal = readJavaScriptStringLiteral(script, cursor, quote);
  return { text: literal.value, start: literal.start, nextIndex: literal.nextIndex };
}

function skipJavaScriptTrivia(script, index) {
  let cursor = index;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (/\s/.test(ch)) {
      cursor += 1;
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '/') {
      cursor = skipJavaScriptLineComment(script, cursor);
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '*') {
      cursor = skipJavaScriptBlockComment(script, cursor);
      continue;
    }
    break;
  }
  return cursor;
}

function skipJavaScriptLineComment(script, index) {
  const lineEnd = script.indexOf('\n', index);
  return lineEnd === -1 ? script.length : lineEnd + 1;
}

function skipJavaScriptBlockComment(script, index) {
  const end = script.indexOf('*/', index + 2);
  return end === -1 ? script.length : end + 2;
}

function readJavaScriptStringLiteral(script, index, quote) {
  let value = '';
  let cursor = index + 1;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (ch === '\\' && cursor + 1 < script.length) {
      const escaped = script[cursor + 1];
      value += ANSI_ESCAPES[escaped] !== undefined ? ANSI_ESCAPES[escaped] : escaped;
      cursor += 2;
      continue;
    }
    if (ch === quote) {
      return { value, start: index + 1, nextIndex: cursor + 1 };
    }
    value += ch;
    cursor += 1;
  }
  return { value, start: index + 1, nextIndex: script.length };
}

module.exports = {
  analyzeShell,
  extractJavaScriptCommandStrings,
  flattenShellAnalysis,
};
