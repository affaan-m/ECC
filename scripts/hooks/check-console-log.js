#!/usr/bin/env node

/**
 * Stop Hook: Check for console.log statements in modified files
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Runs after each response and checks if any modified JavaScript/TypeScript
 * files contain console.log statements. Provides warnings to help developers
 * remember to remove debug statements before committing.
 *
 * Exclusions: test files, config files, and scripts/ directory (where
 * console.log is often intentional).
 */

const fs = require('fs');
const path = require('path');
const { isGitRepo, getGitModifiedFiles, readFile, log, runCommand } = require('../lib/utils');

// Files where console.log is expected and should not trigger warnings
const EXCLUDED_PATTERNS = [
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /\.config\.[cm]?[jt]s$/,
  /(^|\/)scripts\//,
  /__tests__\//,
  /__mocks__\//,
];

// Source extensions checked for debug logging, including ESM and CommonJS.
const SCRIPT_EXTENSIONS = ['\\.[cm]?[jt]sx?$'];

// A real `console.log` member access outside comments and string literals.
// Also accepts `console?.log` and whitespace around the dot, while refusing
// longer identifiers such as `myconsole.log` or `console.logger`.
const CONSOLE_LOG_RE = /(^|[^\w$])console\s*(?:\?\.|\.)\s*log(?![\w$])/;
const REGEX_PREFIX_KEYWORDS = new Set([
  'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of',
  'return', 'throw', 'typeof', 'void', 'yield',
]);

const MAX_DIRECT_STDIN_BYTES = 16 * 1024 * 1024;

function regexCanStart(out) {
  let index = out.length - 1;
  while (index >= 0 && /\s/.test(out[index])) index -= 1;
  if (index < 0) return true;
  const previous = out[index];
  if ('([{=,:;!?&|+-*%^~<>'.includes(previous)) return true;
  if (!/[\w$]/.test(previous)) return false;
  let start = index;
  while (start >= 0 && /[\w$]/.test(out[start])) start -= 1;
  return REGEX_PREFIX_KEYWORDS.has(out.slice(start + 1, index + 1).join(''));
}

const blankChar = char => (char === '\n' || char === '\r' ? char : ' ');

function skipLineComment(source, out, index) {
  while (index < source.length && source[index] !== '\n' && source[index] !== '\r') {
    out.push(' ');
    index += 1;
  }
  return index;
}

function skipBlockComment(source, out, index) {
  out.push('  ');
  index += 2;
  while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
    out.push(blankChar(source[index]));
    index += 1;
  }
  return index < source.length ? index + 2 : index;
}

function skipRegexLiteral(source, out, index) {
  out.push(' ');
  index += 1;
  let inCharacterClass = false;
  while (index < source.length) {
    const current = source[index];
    if (current === '\\') {
      out.push(' ', ' ');
      index += 2;
      continue;
    }
    if (current === '\n' || current === '\r') break;
    if (current === '[') inCharacterClass = true;
    else if (current === ']') inCharacterClass = false;
    else if (current === '/' && !inCharacterClass) {
      out.push(' ');
      return index + 1;
    }
    out.push(' ');
    index += 1;
  }
  return index;
}

// Consume the tail of a quoted string; returns the mode to continue in.
function skipQuotedTail(source, out, index, quote) {
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      out.push(' ', ' ');
      index += 2;
    } else if (char === quote) {
      out.push(' ');
      return { index: index + 1, mode: 'code' };
    } else {
      out.push(blankChar(char));
      index += 1;
    }
  }
  return { index, mode: quote };
}

// Consume template literal text up to the closing backtick or `${`.
function skipTemplateChunk(source, out, index, templateExpressions) {
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      out.push(' ', ' ');
      index += 2;
    } else if (char === '`') {
      out.push(' ');
      return { index: index + 1, mode: 'code' };
    } else if (char === '$' && source[index + 1] === '{') {
      out.push(' ', ' ');
      templateExpressions.push({ depth: 0 });
      return { index: index + 2, mode: 'code' };
    } else {
      out.push(blankChar(char));
      index += 1;
    }
  }
  return { index, mode: 'template' };
}

// Track braces inside a `${...}` expression. True when its closing brace
// returns the scanner to the enclosing template text.
function closeTemplateExpression(char, templateExpressions) {
  const frame = templateExpressions[templateExpressions.length - 1];
  if (!frame || (char !== '{' && char !== '}')) return false;
  if (char === '{') {
    frame.depth += 1;
    return false;
  }
  if (frame.depth > 0) {
    frame.depth -= 1;
    return false;
  }
  templateExpressions.pop();
  return true;
}

// Blank comments, string literals, template text, and regex literals so a
// `console.log` mentioned in prose or a pattern cannot trigger the warning.
// Template `${...}` expressions stay in code mode so calls inside them count.
function stripNonCode(source) {
  const out = [];
  const templateExpressions = [];
  let mode = 'code';
  let index = 0;

  while (index < source.length) {
    if (mode !== 'code') {
      const result = mode === 'template'
        ? skipTemplateChunk(source, out, index, templateExpressions)
        : skipQuotedTail(source, out, index, mode);
      index = result.index;
      mode = result.mode;
      continue;
    }

    const char = source[index];
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      index = skipLineComment(source, out, index);
    } else if (char === '/' && next === '*') {
      index = skipBlockComment(source, out, index);
    } else if (char === '/' && regexCanStart(out)) {
      index = skipRegexLiteral(source, out, index);
    } else if (char === "'" || char === '"' || char === '`') {
      out.push(' ');
      index += 1;
      mode = char === '`' ? 'template' : char;
    } else if (closeTemplateExpression(char, templateExpressions)) {
      out.push(' ');
      index += 1;
      mode = 'template';
    } else {
      out.push(char);
      index += 1;
    }
  }

  return out.join('');
}

function hasConsoleLog(source) {
  if (typeof source !== 'string' || !source.includes('console')) return false;
  return CONSOLE_LOG_RE.test(stripNonCode(source));
}

// This Stop hook inspects the session's working directory. Inherited GIT_*
// variables from another Git process can silently redirect discovery and diff
// commands to a different repository, so give every Git call the same clean env.
function sessionGitOptions() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith('GIT_')) delete env[name];
  }
  return { env };
}

let data = '';
let stdinBytes = 0;
let oversized = false;
process.stdin.setEncoding('utf8');

process.stdin.on('data', chunk => {
  if (oversized) return;
  stdinBytes += Buffer.byteLength(chunk, 'utf8');
  if (stdinBytes > MAX_DIRECT_STDIN_BYTES) {
    data = '';
    oversized = true;
    return;
  }
  data += chunk;
});

/**
 * Echo stdin back (ECC pass-through convention), then exit once the pipe has
 * flushed. Direct/legacy entrypoints preserve complete supported payloads up
 * to 16MiB; the production runner applies its stricter bounded-input policy.
 */
function passThroughAndExit() {
  if (oversized) {
    log('[Hook] check-console-log: direct stdin exceeded 16MiB; suppressing pass-through');
    process.exit(0);
  }
  if (!data) {
    process.exit(0);
  }
  process.stdout.write(data, () => process.exit(0));
}

process.stdin.on('end', () => {
  try {
    const gitOptions = sessionGitOptions();
    if (!isGitRepo(gitOptions)) {
      passThroughAndExit();
      return;
    }

    // git reports paths from the repository root, and the session can run in a
    // subdirectory of it, so read each file from the root.
    const root = runCommand('git rev-parse --show-toplevel', gitOptions).output;
    const files = getGitModifiedFiles(SCRIPT_EXTENSIONS, gitOptions)
      .filter(f => fs.existsSync(path.join(root, f)))
      .filter(f => !EXCLUDED_PATTERNS.some(pattern => pattern.test(f)));

    let hasConsole = false;

    for (const file of files) {
      const content = readFile(path.join(root, file));
      if (hasConsoleLog(content)) {
        log(`[Hook] WARNING: console.log found in ${file}`);
        hasConsole = true;
      }
    }

    if (hasConsole) {
      log('[Hook] Remove console.log statements before committing');
    }
  } catch (err) {
    log(`[Hook] check-console-log error: ${err.message}`);
  }

  // Always output the complete original data.
  passThroughAndExit();
});
