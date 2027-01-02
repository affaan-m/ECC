'use strict';

/** Read one quoted TOML value, advancing monotonically even if unfinished. */
function readTomlQuotedValue(content, start) {
  const quote = content[start];
  const delimiter = content.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  const multiline = delimiter.length === 3;
  let index = start + delimiter.length;
  if (multiline && content.startsWith('\r\n', index)) index += 2;
  else if (multiline && content[index] === '\n') index++;
  let valueStart = index;
  let value = '';
  const continuation = /\\[ \t]*\r?\n[ \t\r\n]*/y;
  while (index < content.length) {
    if (quote === '"' && content[index] === '\\') {
      if (multiline) {
        continuation.lastIndex = index;
        const match = continuation.exec(content);
        if (match) {
          value += content.slice(valueStart, index);
          index = continuation.lastIndex;
          valueStart = index;
          continue;
        }
      }
      index += 2;
      continue;
    }
    if (content.startsWith(delimiter, index)) {
      let end = index + delimiter.length;
      if (multiline) {
        while (end < index + 5 && content[end] === quote) end++;
      }
      return { value: value + content.slice(valueStart, end - delimiter.length), end };
    }
    if (!multiline && (content[index] === '\n' || content[index] === '\r')) return null;
    index++;
  }
  return null;
}

function stripTomlMultilineStrings(content) {
  const tokens = /#[^\r\n]*|["']/g;
  const parts = [];
  let start = 0;
  for (let token = tokens.exec(content); token; token = tokens.exec(content)) {
    if (token[0].startsWith('#')) continue;
    const quoted = readTomlQuotedValue(content, token.index);
    if (!quoted) {
      if (content.startsWith(token[0].repeat(3), token.index)) {
        return parts.concat(content.slice(start, token.index)).join('');
      }
      continue;
    }
    tokens.lastIndex = quoted.end;
    if (content.slice(token.index, quoted.end).includes('\n')) {
      parts.push(content.slice(start, token.index), '""');
      start = quoted.end;
    }
  }
  return parts.concat(content.slice(start)).join('');
}

/** Visit TOML keys and table headers without entering strings or comments. */
function* tomlKeyStarts(content) {
  const tokens = /#[^\n]*|[^ \t\r]/g;
  let depth = 0;
  let keyStart = true;
  for (let token = tokens.exec(content); token; token = tokens.exec(content)) {
    const character = token[0][0];
    if (character === '#') continue;
    if (character === '\n') {
      if (depth === 0) keyStart = true;
      continue;
    }
    if (keyStart) yield { index: token.index, depth };
    keyStart = character === '{' || character === ',';
    if (character === '[' || character === '{') depth++;
    if (character === ']' || character === '}') depth--;
    if (character === '"' || character === "'") {
      const quoted = readTomlQuotedValue(content, token.index);
      if (!quoted) return;
      tokens.lastIndex = quoted.end;
    }
  }
}

function skipTomlSpaces(content, index) {
  while (content[index] === ' ' || content[index] === '\t') index++;
  return index;
}

/** Match a key segment and return the position of the following delimiter. */
function tomlKeyEnd(content, index, name) {
  index = skipTomlSpaces(content, index);
  const quote = content[index];
  if (quote !== '"' && quote !== "'") {
    return content.startsWith(name, index) ? skipTomlSpaces(content, index + name.length) : -1;
  }
  const quoted = readTomlQuotedValue(content, index);
  if (!quoted) return -1;
  const value = quote === '"' ? quoted.value.replace(
    /\\(?:u00|U000000|x)([0-7][0-9a-fA-F])/g,
    (_, hex) => String.fromCharCode(parseInt(hex, 16))
  ) : quoted.value;
  return value === name ? skipTomlSpaces(content, quoted.end) : -1;
}

module.exports = {
  readTomlQuotedValue,
  stripTomlMultilineStrings,
  tomlKeyStarts,
  skipTomlSpaces,
  tomlKeyEnd,
};
