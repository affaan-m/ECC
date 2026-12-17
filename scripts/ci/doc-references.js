#!/usr/bin/env node
/**
 * Report which tracked docs no other tracked file references, for the Track A
 * exit criterion in docs/ROADMAP.md: "no zero-reference tracked doc outside
 * `docs/releases/`".
 *
 * Scope: git-tracked `*.md` and `*.mdx` files at the repository root and under
 * docs/, except docs/releases/. Root files that tools and GitHub read by
 * convention (README.md, AGENTS.md, CLAUDE.md, CODE_OF_CONDUCT.md,
 * CONTRIBUTING.md, SECURITY.md, SUPPORT.md) are listed as exempt, not
 * audited.
 *
 * Evidence contract: a doc is referenced when any other tracked file names it
 * as
 * - a link target: `[text](target)`, `[label]: target`, `href="target"` or
 *   `src="target"`, resolved against the referring file (`/` is the
 *   repository root);
 * - a GitHub URL into this repository, under its current or former name
 *   (`github.com/affaan-m/ECC/blob/<ref>/<path>`, `tree/`, `raw/`, or
 *   raw.githubusercontent.com), at any ref;
 * - a path literal ending in `.md` or `.mdx`, as in package.json or a script,
 *   resolved against both the referring file and the repository root.
 * A target that is a directory references that directory's README.md, which
 * GitHub renders when the directory opens. Link destinations follow CommonMark:
 * `<...>` may contain spaces, and unbracketed ones may contain balanced or
 * `\\(`-escaped parentheses. A file does not reference itself; binary files
 * and tracked paths missing from the working tree are skipped, and any other
 * read error fails the audit rather than hiding references.
 * Ambiguous text counts as a reference: a doc wrongly reported as unreferenced
 * could be deleted, while a false reference only keeps it in place.
 *
 * Read-only by design: the report never edits, moves, or deletes a doc, and
 * exits 0 whatever it finds. Removal stays a maintainer decision.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { decodeHTMLStrict, decodeHTMLAttribute } = require('entities');

const SCHEMA = 'ecc.doc-references/v1';
const DOC_PATTERN = /\.mdx?$/i;
const EXEMPT = ['AGENTS.md', 'CLAUDE.md', 'CODE_OF_CONDUCT.md', 'CONTRIBUTING.md', 'README.md', 'SECURITY.md', 'SUPPORT.md'];
const LOCALE_PATTERN = /^docs\/([a-z]{2}(?:-[A-Z]{2})?)\//;
// A tracked path that is gone from the working tree, or is a directory (a submodule).
const SKIPPED_READ_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

const INLINE_LINK_PATTERN = /\]\(\s*/g;
const REFERENCE_DEFINITION_PATTERN = /^ {0,3}\[[^\]]+\]:\s*/gm;
const HTML_LINK_PATTERN = /\b(?:href|src)\s*=\s*(["'])(.*?)\1/gis;
// Match the repository prefix first; destinationAt retains balanced parentheses.
const REPO_PREFIX = /(?:github\.com\/affaan-m\/(?:ECC|everything-claude-code)\/(?:blob|tree|raw)|raw\.githubusercontent\.com\/affaan-m\/(?:ECC|everything-claude-code))\//i;
const REPO_URL_PATTERN = new RegExp(`(?<![\\w./-])(?:https?://)?${REPO_PREFIX.source}`, 'gi');
// Backticks delimit inline code, while other symbols can belong to filenames.
const PATH_CHARACTER = String.raw`(?!\x60)[\p{L}\p{N}\p{M}\p{S}_.@-]`;
const PATH_LITERAL_PATTERN = new RegExp(String.raw`(?<![\p{L}\p{N}\p{M}_./-])((?:\.{1,2}/)*(?:${PATH_CHARACTER})+(?:/(?:${PATH_CHARACTER})+)*\.mdx?)(?![\p{L}\p{N}\p{M}_-])`, 'giu');
const MARKDOWN_ESCAPE_OR_ENTITY = /\\([!-/:-@[-`{-~])|&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;

function trackedFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return output.split('\0').filter(Boolean).sort();
}

function isAudited(file) {
  if (!DOC_PATTERN.test(file)) return false;
  if (!file.includes('/')) return true;
  return file.startsWith('docs/') && !file.startsWith('docs/releases/');
}

/**
 * The CommonMark link destination starting at `start`: `<...>` (spaces allowed),
 * or text up to whitespace or an unbalanced `)`, with `\\(` escapes skipped.
 */
function destinationAt(text, start) {
  if (text[start] === '<') {
    for (let end = start + 1; end < text.length; end += 1) {
      const char = text[end];
      if (char === '\\') end += 1;
      else if (char === '>') return text.slice(start + 1, end);
      else if (char === '<' || char === '\n' || char === '\r') return '';
    }
    return '';
  }
  let depth = 0;
  let end = start;
  for (; end < text.length; end += 1) {
    const char = text[end];
    if (char === '\\') end += 1;
    else if (char === '(') depth += 1;
    else if (char === ')' && depth === 0) break;
    else if (char === ')') depth -= 1;
    else if (/\s/.test(char)) break;
  }
  return text.slice(start, end);
}

/** Inline, reference-definition and HTML link targets in `text`, as [target, index]. */
function linkTargets(text) {
  const targets = [];
  for (const match of text.matchAll(INLINE_LINK_PATTERN)) targets.push([destinationAt(text, match.index + match[0].length), match.index]);
  for (const match of text.matchAll(REFERENCE_DEFINITION_PATTERN)) targets.push([destinationAt(text, match.index + match[0].length), match.index]);
  for (const match of text.matchAll(HTML_LINK_PATTERN)) targets.push([match[2], match.index, 'html']);
  return targets;
}

/** Scan quoted literals once, including escape pairs, without rescanning suffixes. */
function quotedPathTargets(text) {
  const targets = [];
  const previous = new Map();
  // Each quote type is independent, so prose apostrophes cannot hide code paths.
  // Adjacent spans total at most three passes over the text, including escapes.
  for (let index = 0; index < text.length; index += 1) {
    const quote = text[index];
    if (quote === '\\') { index += 1; continue; }
    if (quote === '\n' || quote === '\r') { previous.clear(); continue; }
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    const start = previous.get(quote);
    if (start !== undefined) {
      const target = text.slice(start + 1, index);
      if (DOC_PATTERN.test(target)) targets.push([target, start]);
    }
    previous.set(quote, index);
  }
  return targets;
}

function cleanTarget(raw, syntax = 'markdown') {
  // A single pass keeps escaped ampersands literal and avoids recursive decoding.
  let target = syntax === 'html' ? decodeHTMLAttribute(raw)
    : raw.replace(MARKDOWN_ESCAPE_OR_ENTITY, (match, escaped) => escaped ?? decodeHTMLStrict(match));
  target = target.replace(/[#?].*$/, '');
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep a target with a stray `%` as written.
  }
  return target;
}

/** Repository-relative paths a target could name, from `dir` and from the root. */
function resolveTarget(target, dir, { rootToo }) {
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return [];
  if (target.startsWith('/')) return [path.posix.normalize(target.slice(1))];
  const out = [path.posix.normalize(path.posix.join(dir, target))];
  if (rootToo) out.push(path.posix.normalize(target));
  return out.filter(candidate => !candidate.startsWith('../'));
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Each candidate path in `text` with the index of its first occurrence. */
function candidates(text, file) {
  const dir = path.posix.dirname(file);
  const found = new Map();
  const add = (paths, index) => {
    for (const candidate of paths) if (!found.has(candidate) || index < found.get(candidate)) found.set(candidate, index);
  };
  const addTarget = (raw, index, syntax) => {
    const target = cleanTarget(raw, syntax);
    add(resolveTarget(target, dir, { rootToo: false }), index);
    const repo = target.match(REPO_PREFIX);
    if (!repo || !/^(?:https?:\/\/)?$/i.test(target.slice(0, repo.index))) return;
    const segments = target.slice(repo.index + repo[0].length).split('/');
    // A ref can contain slashes. Keep every possible path suffix; only tracked
    // audited documents (or their README.md) receive credit downstream.
    for (let start = 1; start < segments.length; start += 1) {
      add([path.posix.normalize(segments.slice(start).join('/').replace(/\/+$/, ''))], index);
    }
  };
  for (const [target, index, syntax] of linkTargets(text)) addTarget(target, index, syntax);
  for (const match of text.matchAll(REPO_URL_PATTERN)) {
    const raw = destinationAt(text, match.index).split(/["'<>`]/, 1)[0];
    addTarget(raw, match.index);
  }
  for (const [target, index] of quotedPathTargets(text)) {
    add(resolveTarget(target, dir, { rootToo: true }), index);
  }
  for (const match of text.matchAll(PATH_LITERAL_PATTERN)) add(resolveTarget(match[1], dir, { rootToo: true }), match.index);
  return found;
}

/** A tracked file's text, or null for a binary file or a path with nothing to read; other errors propagate. */
function readText(root, file) {
  let buffer;
  try {
    buffer = fs.readFileSync(path.join(root, file));
  } catch (error) {
    if (SKIPPED_READ_CODES.has(error.code)) return null;
    throw error;
  }
  return buffer.includes(0) ? null : buffer.toString('utf8');
}

/** Per-locale totals, built as new objects from the rows. */
function localeCounts(rows) {
  const names = [...new Set(rows.map(row => row.locale).filter(Boolean))].sort();
  return Object.fromEntries(names.map(locale => {
    const inLocale = rows.filter(row => row.locale === locale);
    return [locale, { total: inLocale.length, unreferenced: inLocale.filter(row => row.referrers.length === 0).length }];
  }));
}

function collectDocReferences(root) {
  const resolved = path.resolve(root);
  const files = trackedFiles(resolved);
  const exempt = files.filter(file => EXEMPT.includes(file));
  const docs = files.filter(file => isAudited(file) && !EXEMPT.includes(file));
  const referrers = new Map(docs.map(doc => [doc, []]));
  for (const file of files) {
    const text = readText(resolved, file);
    if (text === null) continue;
    const lines = new Map();
    for (const [candidate, index] of candidates(text, file)) {
      const doc = referrers.has(candidate) ? candidate : `${candidate.replace(/\/$/, '')}/README.md`;
      if (!referrers.has(doc) || doc === file) continue;
      const line = lineAt(text, index);
      if (!lines.has(doc) || line < lines.get(doc)) lines.set(doc, line);
    }
    for (const [doc, line] of lines) referrers.get(doc).push({ file, line });
  }
  const rows = docs.map(doc => ({ path: doc, locale: (doc.match(LOCALE_PATTERN) || [])[1] || null, referrers: referrers.get(doc) }));
  const unreferenced = rows.filter(row => row.referrers.length === 0).map(row => row.path);
  return { schema: SCHEMA, total: docs.length, exempt, unreferenced, locales: localeCounts(rows), docs: rows };
}

function formatText(report) {
  const english = report.docs.filter(row => !row.locale);
  const unreferencedEnglish = english.filter(row => row.referrers.length === 0).map(row => row.path);
  const lines = [
    'Doc reference audit (report only)',
    `Tracked docs in scope: ${report.total} (exempt by convention: ${report.exempt.join(', ') || 'none'})`,
    `No reference from another tracked file: ${report.unreferenced.length}`,
    '',
    `Non-locale docs: ${unreferencedEnglish.length} of ${english.length} unreferenced`,
    ...unreferencedEnglish.map(doc => `  ${doc}`),
  ];
  const locales = Object.keys(report.locales).sort();
  if (locales.length) {
    lines.push('', 'Locale trees (paths in --json):');
    for (const locale of locales) {
      const { total, unreferenced } = report.locales[locale];
      lines.push(`  docs/${locale}/: ${unreferenced} of ${total} unreferenced`);
    }
  }
  return lines.join('\n') + '\n';
}

function formatDoc(report, doc) {
  const row = report.docs.find(entry => entry.path === doc);
  if (!row) return null;
  const lines = [doc, `  referrers: ${row.referrers.length ? '' : 'none'}`];
  for (const hit of row.referrers) lines.push(`    ${hit.file}:${hit.line}`);
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const options = { json: false, root: path.join(__dirname, '..', '..'), doc: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--root' || arg === '--doc') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

const USAGE = `Usage: node scripts/ci/doc-references.js [--json] [--doc <path>] [--root <repo>]

  --json          Emit the full report, with file:line referrers per doc
  --doc <path>    Show the referrers of one doc (repository-relative path)
  --root <repo>   Audit another git checkout (default: this repository)
`;

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  let report;
  try {
    report = collectDocReferences(options.root);
  } catch (error) {
    process.stderr.write(`Cannot audit ${options.root}: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.doc) {
    const doc = options.doc.split(path.sep).join('/').replace(/^\.\//, '');
    const text = formatDoc(report, doc);
    if (!text) {
      process.stderr.write(`Not an audited doc: ${options.doc}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(options.json ? `${JSON.stringify(report.docs.find(row => row.path === doc), null, 2)}\n` : text);
    return;
  }
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report));
}

module.exports = { SCHEMA, EXEMPT, collectDocReferences, formatText, formatDoc, parseArgs };

if (require.main === module) main();
