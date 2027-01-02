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

const CLOSING_DELIMITERS = { ')': '(', ']': '[', '}': '{' };

function isMidWordApostrophe(value, index) {
  return value[index] === "'" && /\w/.test(value[index - 1] || '') && /\w/.test(value[index + 1] || '');
}

/**
 * Find the quote that closes the one at openIndex, or -1 when that character is
 * plain text: it is escaped, never closed, or closed only inside a later tool.
 */
function findClosingQuote(value, openIndex, { keepApostrophes, crossTools }) {
  if (value[openIndex - 1] === '\\' || (keepApostrophes && isMidWordApostrophe(value, openIndex))) {
    return -1;
  }

  for (let index = openIndex + 1; index < value.length; index += 1) {
    if (value[index] === '\\') {
      index += 1;
    } else if (value[index] === value[openIndex] && !(keepApostrophes && isMidWordApostrophe(value, index))) {
      const mayBeApostrophe = value[openIndex] === "'" && !crossTools;
      const startsAnotherTool = /\)\s*,\s*[A-Za-z_].*\(/s.test(value.slice(openIndex, index));
      // A quote followed by the end of an argument is a plausible closing
      // quote even when its content resembles a separate tool call. A quote
      // opening a word in a subsequent tool is still treated as an apostrophe.
      const endsQuotedArgument = /^\s*[)\]}]+\s*(?:,|$)/.test(value.slice(index + 1));
      return mayBeApostrophe && startsAnotherTool && !endsQuotedArgument ? -1 : index;
    }
  }
  return -1;
}

/**
 * Find the delimiter that closes the argument opened at openIndex, or -1.
 */
function findArgumentEnd(value, openIndex, quoteRules) {
  const delimiters = [];

  for (let index = openIndex; index < value.length; index += 1) {
    const character = value[index];

    if (character === '"' || character === "'") {
      const closingIndex = findClosingQuote(value, index, quoteRules);
      if (closingIndex !== -1) {
        index = closingIndex;
      }
    } else if ('([{'.includes(character)) {
      delimiters.push(character);
    } else if (CLOSING_DELIMITERS[character] && delimiters.at(-1) === CLOSING_DELIMITERS[character]) {
      delimiters.pop();
      if (delimiters.length === 0) {
        return index;
      }
    }
  }
  return -1;
}

/**
 * Skip a tool argument. The same character is a quote in foo'('bar and an
 * apostrophe in don't, so take the first reading in which the argument closes
 * right before the next comma or the end of the list.
 */
function skipArgument(value, openIndex) {
  const ends = [
    { keepApostrophes: false, crossTools: false },
    { keepApostrophes: true, crossTools: false },
    { keepApostrophes: false, crossTools: true }
  ].map(quoteRules => findArgumentEnd(value, openIndex, quoteRules));

  const cleanEnd = ends.find(end => end !== -1 && /^\s*(,|$)/.test(value.slice(end + 1)));
  return cleanEnd ?? ends.find(end => end !== -1) ?? value.length;
}

function splitTopLevelToolList(value) {
  const items = [];
  let itemStart = 0;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];

    if (character === '"' || character === "'") {
      do {
        index += value[index] === '\\' ? 2 : 1;
      } while (index < value.length && value[index] !== character);
    } else if ('([{'.includes(character)) {
      index = skipArgument(value, index);
    } else if (character === ',') {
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
