/**
 * Control-flow scanning helpers for workflow-js.js. Computes end offsets for
 * conditional/loop/switch/try constructs so assignments inside branches can
 * be treated conservatively instead of as unconditional values.
 */

const CONDITIONAL_KEYWORDS = new Set(['if', 'for', 'while', 'do', 'switch', 'try']);

function skipString(script, index, quote) {
  let cursor = index + 1;
  while (cursor < script.length) {
    if (script[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (script[cursor] === quote) return cursor + 1;
    cursor += 1;
  }
  return script.length;
}

function skipLineComment(script, index) {
  const lineEnd = script.indexOf('\n', index);
  return lineEnd === -1 ? script.length : lineEnd + 1;
}

function skipBlockComment(script, index) {
  const end = script.indexOf('*/', index + 2);
  return end === -1 ? script.length : end + 2;
}

function skipTrivia(script, index) {
  let cursor = index;
  while (cursor < script.length) {
    if (/\s/.test(script[cursor])) {
      cursor += 1;
      continue;
    }
    if (script[cursor] === '/' && script[cursor + 1] === '/') {
      cursor = skipLineComment(script, cursor);
      continue;
    }
    if (script[cursor] === '/' && script[cursor + 1] === '*') {
      cursor = skipBlockComment(script, cursor);
      continue;
    }
    break;
  }
  return cursor;
}

function readIdentifierAt(script, index) {
  if (!/[A-Za-z_$]/.test(script[index] || '')) return null;
  let end = index + 1;
  while (end < script.length && /[A-Za-z0-9_$]/.test(script[end])) {
    end += 1;
  }
  return { value: script.slice(index, end), nextIndex: end };
}

function findMatchingDelimiter(script, startIndex, openChar, closeChar) {
  let depth = 1;
  let cursor = startIndex + 1;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (ch === "'" || ch === '"' || ch === '`') {
      cursor = skipString(script, cursor, ch);
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '/') {
      cursor = skipLineComment(script, cursor);
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '*') {
      cursor = skipBlockComment(script, cursor);
      continue;
    }
    if (ch === openChar) depth += 1;
    if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return cursor;
    }
    cursor += 1;
  }
  return -1;
}

function findStatementEnd(script, startIndex) {
  let depth = 0;
  let cursor = startIndex;
  while (cursor < script.length) {
    const ch = script[cursor];
    if (ch === "'" || ch === '"' || ch === '`') {
      cursor = skipString(script, cursor, ch);
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '/') {
      cursor = skipLineComment(script, cursor);
      continue;
    }
    if (ch === '/' && script[cursor + 1] === '*') {
      cursor = skipBlockComment(script, cursor);
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      cursor += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return cursor;
      depth -= 1;
      cursor += 1;
      continue;
    }
    if (depth === 0 && ch === ';') return cursor + 1;
    if (depth === 0 && ch === '\n') return cursor + 1;
    cursor += 1;
  }
  return script.length;
}

function findControlledStatementEnd(script, startIndex) {
  const cursor = skipTrivia(script, startIndex);
  if (cursor >= script.length) return script.length;
  if (script[cursor] === '{') {
    const close = findMatchingDelimiter(script, cursor, '{', '}');
    return close === -1 ? script.length : close + 1;
  }
  const keyword = readIdentifierAt(script, cursor);
  if (keyword && CONDITIONAL_KEYWORDS.has(keyword.value)) {
    const end = finishConditionalKeyword(script, keyword);
    if (end !== null) return end;
  }
  return findStatementEnd(script, cursor);
}

function finishIfStatement(script, index) {
  const cursor = skipTrivia(script, index);
  if (script[cursor] !== '(') return null;
  const close = findMatchingDelimiter(script, cursor, '(', ')');
  if (close === -1) return script.length;
  const consequentEnd = findControlledStatementEnd(script, skipTrivia(script, close + 1));
  const after = skipTrivia(script, consequentEnd);
  const elseKeyword = readIdentifierAt(script, after);
  if (elseKeyword && elseKeyword.value === 'else') {
    return findControlledStatementEnd(script, skipTrivia(script, elseKeyword.nextIndex));
  }
  return consequentEnd;
}

function finishParenStatement(script, index) {
  let cursor = skipTrivia(script, index);
  const maybeAwait = readIdentifierAt(script, cursor);
  if (maybeAwait && maybeAwait.value === 'await') {
    cursor = skipTrivia(script, maybeAwait.nextIndex);
  }
  if (script[cursor] !== '(') return null;
  const close = findMatchingDelimiter(script, cursor, '(', ')');
  if (close === -1) return script.length;
  return findControlledStatementEnd(script, skipTrivia(script, close + 1));
}

function finishDoStatement(script, index) {
  const bodyEnd = findControlledStatementEnd(script, skipTrivia(script, index));
  const cursor = skipTrivia(script, bodyEnd);
  const keyword = readIdentifierAt(script, cursor);
  if (!keyword || keyword.value !== 'while') return bodyEnd;
  const parenStart = skipTrivia(script, keyword.nextIndex);
  if (script[parenStart] !== '(') return bodyEnd;
  const close = findMatchingDelimiter(script, parenStart, '(', ')');
  if (close === -1) return script.length;
  const afterParen = skipTrivia(script, close + 1);
  return script[afterParen] === ';' ? afterParen + 1 : close + 1;
}

function finishTryStatement(script, index) {
  let end = findControlledStatementEnd(script, skipTrivia(script, index));
  let cursor = skipTrivia(script, end);
  const catchKeyword = readIdentifierAt(script, cursor);
  if (catchKeyword && catchKeyword.value === 'catch') {
    cursor = skipTrivia(script, catchKeyword.nextIndex);
    if (script[cursor] === '(') {
      const close = findMatchingDelimiter(script, cursor, '(', ')');
      if (close === -1) return script.length;
      cursor = skipTrivia(script, close + 1);
    }
    end = findControlledStatementEnd(script, cursor);
    cursor = skipTrivia(script, end);
  }
  const finallyKeyword = readIdentifierAt(script, cursor);
  if (finallyKeyword && finallyKeyword.value === 'finally') {
    end = findControlledStatementEnd(script, skipTrivia(script, finallyKeyword.nextIndex));
  }
  return end;
}

function finishConditionalKeyword(script, identifier) {
  if (identifier.value === 'if') return finishIfStatement(script, identifier.nextIndex);
  if (identifier.value === 'for' || identifier.value === 'while'
    || identifier.value === 'switch') {
    return finishParenStatement(script, identifier.nextIndex);
  }
  if (identifier.value === 'do') return finishDoStatement(script, identifier.nextIndex);
  if (identifier.value === 'try') return finishTryStatement(script, identifier.nextIndex);
  return null;
}

function findConditionalEnd(script, identifier) {
  if (!CONDITIONAL_KEYWORDS.has(identifier.value)) return null;
  return finishConditionalKeyword(script, identifier);
}

module.exports = {
  findConditionalEnd,
  findStatementEnd,
};
