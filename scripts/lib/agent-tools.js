'use strict';

function hasSingleSurroundingQuotePair(trimmed, quote) {
  let escaped = false;
  for (let index = 1; index < trimmed.length - 1; index += 1) {
    const character = trimmed[index];
    if (escaped) {
      escaped = false;
    } else if (character === '\\') {
      escaped = true;
    } else if (character === quote) {
      return false;
    }
  }
  return !escaped;
}

function stripSurroundingQuotes(value) {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if (
    trimmed.length >= 2
    && (quote === '"' || quote === "'")
    && trimmed.endsWith(quote)
    && hasSingleSurroundingQuotePair(trimmed, quote)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Find the quote that closes the one at openIndex inside a tool argument, or -1
 * when that character is not a quote. A single quote next to a word character on
 * its outer side is an apostrophe, on either end of the string.
 */
function findArgumentQuoteEnd(value, openIndex) {
  const quote = value[openIndex];
  const isApostrophe = outerCharacter => quote === "'" && /\w/.test(outerCharacter || '');

  if (value[openIndex - 1] === '\\' || isApostrophe(value[openIndex - 1])) {
    return -1;
  }

  for (let index = openIndex + 1; index < value.length; index += 1) {
    if (value[index] === '\\') {
      index += 1;
    } else if (value[index] === quote && !isApostrophe(value[index + 1])) {
      return index;
    }
  }
  return -1;
}

function splitTopLevelToolList(value) {
  const items = [];
  const delimiters = [];
  let quote = null;
  let escaped = false;
  let itemStart = 0;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];

    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }

    // Inside a parenthesised argument an apostrophe may be plain text ("don't"),
    // so a quote only opens there when the argument also closes it. Otherwise it
    // would swallow the tools after it.
    if (character === '"' || character === "'") {
      if (delimiters.length === 0) {
        quote = character;
      } else {
        const closingIndex = findArgumentQuoteEnd(value, index);
        if (closingIndex !== -1) {
          index = closingIndex;
        }
      }
      continue;
    }

    if (character === '(' || character === '[' || character === '{') {
      delimiters.push(character);
      continue;
    }

    const expectedOpener = {
      ')': '(',
      ']': '[',
      '}': '{',
    }[character];
    if (expectedOpener && delimiters.at(-1) === expectedOpener) {
      delimiters.pop();
      continue;
    }

    if (character === ',' && delimiters.length === 0) {
      items.push(value.slice(itemStart, index));
      itemStart = index + 1;
    }
  }

  items.push(value.slice(itemStart));
  return items;
}

/**
 * Normalize Claude agent frontmatter tools to the array shape used internally.
 *
 * Claude Code expects tools to be a comma-separated scalar. Flow sequences are
 * still accepted here so ECC can read legacy or harness-adapted agent files.
 */
function normalizeAgentTools(value) {
  if (Array.isArray(value)) {
    return value
      .filter(item => typeof item === 'string')
      .map(stripSurroundingQuotes)
      .filter(Boolean);
  }

  if (typeof value !== 'string') {
    return [];
  }

  const trimmed = value.trim();
  const listValue = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : stripSurroundingQuotes(trimmed);

  if (!listValue.trim()) {
    return [];
  }

  return splitTopLevelToolList(listValue)
    .map(stripSurroundingQuotes)
    .filter(Boolean);
}

module.exports = {
  normalizeAgentTools,
};
