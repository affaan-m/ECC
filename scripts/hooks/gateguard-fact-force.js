#!/usr/bin/env node
/**
 * PreToolUse Hook: GateGuard Fact-Forcing Gate
 *
 * Forces Claude to investigate before editing files or running commands.
 * Instead of asking "are you sure?" (which LLMs always answer "yes"),
 * this hook demands concrete facts: importers, public API, data schemas.
 *
 * The act of investigation creates awareness that self-evaluation never did.
 *
 * Gates:
 *   - Edit/Write/MultiEdit/NotebookEdit (first touch): questions chosen by target class
 *   - Bash/PowerShell (destructive): list targets, rollback plan, quote instruction
 *   - Bash/PowerShell (routine): quote current instruction (once per session)
 *
 * Compatible with run-with-flags.js via module.exports.run().
 * Cross-platform (Windows, macOS, Linux).
 *
 * Full package with config support: pip install gateguard-ai
 * Repo: https://github.com/zunoworks/gateguard
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { showRecoveryHints } = require('../lib/hooks/recovery-hints');
const { extractCommandSubstitutions, extractSubshellGroups, extractBraceGroups } = require('../lib/shell-substitution');
const { classifyPowerShellDestructiveCommand } = require('../lib/powershell-destructive-command');
const { stripHeredocBodies } = require('./gateguard-heredoc');

// --- Lazily loaded modules ---
// see docs/gateguard/design-notes.md#lazy-loading

function lazily(load) {
  let loaded = null;
  return () => loaded || (loaded = load());
}

const targetClass = lazily(() => require('../lib/gateguard-target-class'));
const turnScan = lazily(() => require('../lib/gateguard-turn-scan'));
const changeProfile = lazily(() => require('../lib/gateguard-change-profile'));
const metricsLib = lazily(() => require('../lib/gateguard-metrics'));
const readOnlyShell = lazily(() => require('../lib/gateguard-readonly-shell').createReadOnlyShell({ quoteAwareSegments }));
const searchEvidence = lazily(() =>
  require('../lib/gateguard-search-evidence').createSearchEvidence({ quoteAwareSegments, commandBasename, SHELL_SEGMENT_SEPARATORS })
);

const questionIdsFor = (...args) => targetClass().questionIdsFor(...args);
const questionText = (...args) => targetClass().questionText(...args);
const condensedHintFor = (...args) => targetClass().condensedHintFor(...args);
const resolveTargetPath = (...args) => targetClass().resolveTargetPath(...args);
const canonicalPathKey = (...args) => targetClass().canonicalPathKey(...args);
const classifyTargetFor = (...args) => targetClass().classifyTargetFor(...args);
const collapseGateDir = (...args) => targetClass().collapseGateDir(...args);
const isSensitiveTargetFor = (...args) => targetClass().isSensitiveTargetFor(...args);
const isHardLinkedTargetFor = (...args) => targetClass().isHardLinkedTargetFor(...args);
const createTurnScanner = (...args) => turnScan().createTurnScanner(...args);
const currentTurnId = (...args) => turnScan().currentTurnId(...args);
const transcriptPathFor = (...args) => turnScan().transcriptPathFor(...args);
const profileChange = (...args) => changeProfile().profileChange(...args);
const appendMetrics = (...args) => metricsLib().appendMetrics(...args);
const metricsEvent = (...args) => metricsLib().metricsEvent(...args);
const isReadOnlyShellCommand = (...args) => readOnlyShell().isReadOnlyShellCommand(...args);
const hasEntries = list => Array.isArray(list) && list.length > 0;
const findCreditingSearch = (scan, filePath, allowDirMatch, data) =>
  scan && hasEntries(scan.searches) && (allowDirMatch || turnScan().searchesMayNameTarget(scan, filePath))
    ? searchEvidence().findCreditingSearch(scan, filePath, allowDirMatch, data)
    : null;
const findClosestMiss = (scan, filePath, allowDirMatch, data) =>
  scan && (hasEntries(scan.reads) || (hasEntries(scan.searches) && (allowDirMatch || turnScan().searchesMayNameTarget(scan, filePath))))
    ? searchEvidence().findClosestMiss(scan, filePath, allowDirMatch, data)
    : null;
const {
  getDenialCount,
  getCreditedCount,
  getCapAllowCount,
  getTrivialAllowCount,
  getRoutineReadonlyPassCount,
  getSiblingAllowCount,
  getClassCounts,
  mergeClassCounts,
  incrementClassCount,
  withEntry,
  dirGateKey,
  getDirGates,
  mergeDirGates,
  capDirGates,
  isDeniedCall,
  getBatchLocks,
  mergeBatchLocks,
  capBatchLocks
} = require('../lib/gateguard-state');

// Session state — scoped per session to avoid cross-session races.
const STATE_DIR = process.env.GATEGUARD_STATE_DIR || path.join(process.env.HOME || process.env.USERPROFILE || '/tmp', '.gateguard');
let activeStateFile = null;
let activeSessionKey = '';

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const SESSION_ID_TIMEOUT_MS = 8 * 60 * 60 * 1000;
const PROJECT_KEY_PREFIX = 'proj-';
let activeIdleWindowMs = SESSION_TIMEOUT_MS;
const READ_HEARTBEAT_MS = 60 * 1000;

// Maximum checked entries to prevent unbounded growth
const MAX_CHECKED_ENTRIES = 500;
const MAX_SESSION_KEYS = 50;
const ROUTINE_BASH_SESSION_KEY = '__bash_session__';
const EDIT_WRITE_HOOK_ID = 'pre:edit-write:gateguard-fact-force';
const BASH_HOOK_ID = 'pre:bash:gateguard-fact-force';
const POWERSHELL_HOOK_ID = 'pre:powershell:gateguard-fact-force';
const EDIT_WRITE_NARROW_RECOVERY_HINT =
  'Narrow recovery: add a matching path glob to `GATEGUARD_EXEMPT_GLOBS` to skip first-touch Edit/Write checks without disabling destructive Bash checks.';
const ROUTINE_BASH_NARROW_RECOVERY_HINT =
  'Narrow recovery: set `GATEGUARD_BASH_ROUTINE_DISABLED=1`; destructive Bash checks remain active.';
const ROUTINE_POWERSHELL_NARROW_RECOVERY_HINT =
  'Narrow recovery: set `GATEGUARD_BASH_ROUTINE_DISABLED=1`; destructive Bash and PowerShell checks remain active.';
const ECC_DISABLE_VALUES = new Set(['0', 'false', 'off', 'disabled', 'disable']);
const ECC_ENABLE_VALUES = new Set(['1', 'true', 'on', 'enabled', 'enable', 'yes']);

// SQL keywords remain a phrase check. Quoted strings are stripped before
// this regex runs so a commit message mentioning "drop table" stays passive.
// `dd if=` used to be a fourth arm here. Matching it as text could not work:
// the arm ended in `=`, so the shared trailing \b required the NEXT character
// to be a word character and `dd if=/dev/zero` slipped through while
// `echo dd if=x` — which runs no dd at all — was gated. The boundary decided
// the verdict instead of the command position, so dd moved to isDestructiveDd()
// alongside the other token-based detectors (#2642).
// DROP DATABASE / DROP SCHEMA remove at least as much data as DROP TABLE, and
// ALTER TABLE ... DROP COLUMN discards a column's data across every row. The
// DROP COLUMN arm is bounded by `;` so it cannot join two separate statements,
// and it requires the explicit COLUMN keyword so `ALTER COLUMN ... DROP
// DEFAULT` / `DROP NOT NULL` (metadata-only changes) stay passive.
const DESTRUCTIVE_SQL_STATEMENTS =
  /\b(drop\s+(?:table|database|schema)|delete\s+from|alter\s+table\b[^;]*?\bdrop\s+column)\b/i;
const DESTRUCTIVE_SQL =
  /\b(drop\s+(?:table|database|schema)|delete\s+from|truncate|alter\s+table\b[^;]*?\bdrop\s+column)\b/i;

// Operator-supplied additional destructive patterns. Lazily compiled from
// `GATEGUARD_BASH_EXTRA_DESTRUCTIVE` (regex source) on first use, then
// memoized keyed by the env-var value so a test or long-running process
// that flips the env between calls re-reads it without paying for a
// recompile on every invocation. A malformed regex is treated as
// "not configured" (the gate falls back to the built-in patterns) and
// the parse failure is logged once via `[gateguard-fact-force]` to
// stderr — hooks must never crash tool execution because of operator
// config errors.
let extraDestructiveCacheKey = null;
let extraDestructiveCacheRegex = null;
let extraDestructiveWarnLogged = false;
function getExtraDestructiveRegex() {
  const raw = process.env.GATEGUARD_BASH_EXTRA_DESTRUCTIVE || '';
  if (!raw) {
    extraDestructiveCacheKey = '';
    extraDestructiveCacheRegex = null;
    return null;
  }
  if (raw === extraDestructiveCacheKey) {
    return extraDestructiveCacheRegex;
  }
  // The env value just changed; reset the once-per-pattern warning gate
  // so a subsequent *different* invalid regex is also reported once. The
  // previous shape kept the flag sticky and silently swallowed the
  // second bad pattern in a long-running process.
  extraDestructiveCacheKey = raw;
  extraDestructiveWarnLogged = false;
  try {
    extraDestructiveCacheRegex = new RegExp(raw, 'i');
  } catch (err) {
    extraDestructiveCacheRegex = null;
    if (!extraDestructiveWarnLogged) {
      try {
        process.stderr.write(`[gateguard-fact-force] ignoring invalid GATEGUARD_BASH_EXTRA_DESTRUCTIVE regex: ${err.message}\n`);
      } catch (_) {
        /* stderr write failure is non-fatal */
      }
      extraDestructiveWarnLogged = true;
    }
  }
  return extraDestructiveCacheRegex;
}

// Operator-supplied path exemptions. Comma-separated globs (`GATEGUARD_EXEMPT_GLOBS`)
// matched against the normalized project-relative path (or full path for an
// explicitly absolute glob). First-touch
// fact-forcing is skipped for a matching Edit/Write/MultiEdit/NotebookEdit target — intended for
// low-import-value trees (tests, generated artifacts, scratch dirs) where "who imports
// this / what schema" carries no signal. Memoized on the env value; malformed
// patterns are dropped without granting exemptions. `*` matches within a path segment,
// `**` across segments, `?` a single char.
let exemptCacheKey = null;
let exemptCacheRegexes = null;
function exemptGlobRegex(glob) {
  let source = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      index++;
      if (glob[index + 1] === '/') {
        source += '(?:.*/)?';
        index++;
      } else source += '.*';
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  try {
    return new RegExp(`^${source}$`);
  } catch (_) {
    return null;
  }
}

function getExemptMatchers() {
  const raw = process.env.GATEGUARD_EXEMPT_GLOBS || '';
  if (raw === exemptCacheKey) {
    return exemptCacheRegexes;
  }
  exemptCacheKey = raw;
  exemptCacheRegexes = raw
    .split(',')
    .map(s => s.trim().replace(/\\/g, '/'))
    .filter(Boolean)
    .map(written => {
      const glob = normalizeForMatch(written);
      const regex = exemptGlobRegex(glob);
      return regex ? { written, regex, absolute: path.posix.isAbsolute(glob) || path.win32.isAbsolute(glob) } : null;
    })
    .filter(Boolean);
  return exemptCacheRegexes;
}

function matchesExemptGlob(target, projectRoot, paths, absoluteRegexFor = matcher => matcher.regex) {
  const relative = paths.relative(projectRoot, target);
  const contained = relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
  return getExemptMatchers().some(matcher => {
    if (!matcher.absolute) return contained && matcher.regex.test(normalizeForMatch(relative));
    const regex = absoluteRegexFor(matcher);
    return Boolean(regex) && regex.test(normalizeForMatch(target));
  });
}

// An absolute glob as it reads once its literal leading directories are
// symlink-resolved (`/tmp/...` is `/private/tmp/...` on macOS). Null when that
// prefix has no real location.
function realAbsoluteGlobRegex(glob, isWin) {
  const segments = glob.split('/');
  const wild = segments.findIndex(segment => /[*?]/.test(segment));
  const literal = wild === -1 ? segments.length - 1 : wild;
  const prefix = segments.slice(0, literal).join('/') || '/';
  const realPrefix = targetClass().realLocationOf(isWin ? prefix.replace(/\//g, '\\') : prefix, isWin);
  if (!realPrefix) return null;
  const rest = segments.slice(literal).join('/');
  return exemptGlobRegex(normalizeForMatch(`${realPrefix.replace(/[\\/]$/, '')}/${rest}`));
}

// The path as written and its real location must both match: a symlink inside
// an exempt tree does not exempt its target. See docs/gateguard/design-notes.md#exempt-globs
function isExemptPath(filePath, data) {
  const projectRoot = process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd();
  if (typeof projectRoot !== 'string' || typeof filePath !== 'string') return false;
  const isWin = targetClass().WINDOWS_PATH_PATTERN.test(projectRoot);
  const paths = isWin ? path.win32 : path.posix;
  if (!paths.isAbsolute(projectRoot)) return false;
  const target = paths.resolve(projectRoot, filePath);
  if (!matchesExemptGlob(target, projectRoot, paths)) return false;
  // A Windows-style path has no real location on a POSIX host (and vice versa).
  if (isWin !== (process.platform === 'win32')) return true;
  const realTarget = targetClass().realLocationOf(target, isWin);
  if (!realTarget) return false;
  if (realTarget === target) return true;
  const realRoot = targetClass().realLocationOf(projectRoot, isWin) || projectRoot;
  return matchesExemptGlob(realTarget, realRoot, paths, matcher =>
    matcher.regex.test(normalizeForMatch(realTarget)) ? matcher.regex : realAbsoluteGlobRegex(matcher.written, isWin)
  );
}

function isRoutineBashGateDisabled() {
  return ECC_ENABLE_VALUES.has(normalizeEnvValue(process.env.GATEGUARD_BASH_ROUTINE_DISABLED));
}

/**
 * Strip the contents of single- and double-quoted strings so phrases
 * mentioned inside a commit message or echoed argument do not trigger
 * the destructive detector. Command substitutions are scanned separately
 * before this runs because they execute even inside double quotes.
 *
 * @param {string} input
 * @returns {string}
 */
function stripQuotedStrings(input) {
  return input.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/**
 * Promote subshell delimiters to top-level segment separators so the
 * destructive check applies inside `$(...)` and backtick subshells.
 * Without this, `echo y | $(rm -rf /tmp)` and ``echo y | `rm -rf /tmp` ``
 * slip past the segment splitter because the destructive command lives
 * inside a sub-expression. Run iteratively to handle a layer of nesting.
 *
 * @param {string} input
 * @returns {string}
 */
function explodeSubshells(input) {
  let out = input;
  for (let i = 0; i < 4; i += 1) {
    const before = out;
    out = out.replace(/\$\(([^()`]*)\)/g, ';$1;');
    out = out.replace(/`([^`]*)`/g, ';$1;');
    if (out === before) break;
  }
  return out;
}

/**
 * Split a command line into top-level segments at unquoted shell
 * separators (`;`, `|`, `&`, `&&`, `||`) and across subshells
 * (`$(...)` / backticks). Quoted strings are stripped first so
 * separators inside quotes are not split on. Per-segment comments
 * are also stripped.
 *
 * @param {string} input
 * @returns {string[]}
 */
function splitCommandSegments(input) {
  const stripped = explodeSubshells(stripQuotedStrings(input));
  return stripped
    .split(/[;|&]+/)
    .map(segment => segment.replace(/(^|\s)#.*/, '$1').trim())
    .filter(Boolean);
}

/**
 * Tokenize a single command segment by whitespace. Quoted strings
 * are already collapsed to empty quotes by `stripQuotedStrings`, so
 * naive whitespace splitting is sufficient.
 *
 * @param {string} segment
 * @returns {string[]}
 */
function tokenize(segment) {
  return segment.split(/\s+/).filter(Boolean);
}

/**
 * Tokenize a short allowlisted shell command while preserving quoted
 * arguments. This is intentionally smaller than a full shell parser: the
 * caller rejects shell control characters before invoking it, so this only
 * needs to keep spaces inside quotes together for read-only git commands.
 *
 * @param {string} input
 * @returns {string[] | null}
 */
function tokenizeAllowlistedShellWords(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (const char of String(input || '')) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (escaped) current += '\\';
  if (quote) return null;
  if (current) tokens.push(current);
  return tokens;
}

const SHELL_SEGMENT_SEPARATORS = new Set([';', '|', '&', '\n', '\r']);
// Keep only the lexical information needed for Bash's reserved word `time`
// and the command prefix words below. Quoted/escaped, each is an external
// command, not shell syntax.
const SHELL_TIME_TOKENS = new WeakMap();
// Shell reserved words that a command can follow in the same segment:
// `if x; then rm -rf dist; fi` splits into `then rm -rf dist`.
const SHELL_COMMAND_PREFIX_WORDS = new Set(['!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'coproc']);

/**
 * Quote-aware split of a command line into segments, with quotes removed from
 * the resulting words. Splits only on UNQUOTED `;`, `|`, `&`, and newlines so:
 *  - a quoted command word (`'rm'`, `"rm"`) normalizes to `rm` (the shell
 *    treats quotes around a command name as transparent), and
 *  - a newline behaves as a command separator (the shell runs each line),
 * neither of which `stripQuotedStrings` + naive splitting handles — both were
 * destructive-classifier bypasses (GHSA-4v57-ph3x-gf55).
 *
 * @param {string} input
 * @returns {string[][]} array of dequoted token arrays, one per segment
 */
function quoteAwareSegments(input) {
  const segments = [];
  let words = [];
  let timeTokens = new Set();
  let current = '';
  let hasWord = false;
  let literalWord = true;
  let quote = null;
  let escaped = false;

  const flushWord = () => {
    if (hasWord) {
      if (literalWord && (['time', '-p', '--'].includes(current) || SHELL_COMMAND_PREFIX_WORDS.has(current))) timeTokens.add(words.length);
      words.push(current);
    }
    current = '';
    hasWord = false;
    literalWord = true;
  };
  const flushSegment = () => {
    flushWord();
    if (words.length) {
      SHELL_TIME_TOKENS.set(words, timeTokens);
      segments.push(words);
    }
    words = [];
    timeTokens = new Set();
  };

  const source = String(input || '');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      current += ch;
      hasWord = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      const next = source[i + 1];
      // Single quotes preserve every backslash; double quotes only escape
      // shell-special characters. env -S must receive those literal bytes.
      if (quote === '"' && next && !['$', '`', '"', '\\', '\n'].includes(next)) {
        current += ch;
        hasWord = true;
        continue;
      }
      if (next === '\n') {
        i += 1;
        continue;
      }
      literalWord = false;
      escaped = true;
      hasWord = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      hasWord = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      literalWord = false;
      hasWord = true; // entering a quote starts a word, even if its content is empty
      continue;
    }
    if (SHELL_SEGMENT_SEPARATORS.has(ch)) {
      flushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }
    current += ch;
    hasWord = true;
  }
  flushSegment();
  return segments;
}

const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/**
 * SQL clients whose `-c`/`-e`/positional arguments carry SQL statements.
 * Quoted SQL (e.g. `psql -c "drop table users"`) is invisible to the
 * quote-stripping SQL regex, so it is re-checked here against dequoted
 * tokens where quoted content is preserved (issue #3024). Restricted to
 * known clients so `git commit -m "drop table"` and `echo "drop table"`
 * stay allowed.
 */
const SQL_CLIENT_COMMANDS = new Set([
  'psql',
  'postgres',
  'mysql',
  'mariadb',
  'sqlite3',
  'sqlite',
  'sqlcmd',
  'isql',
  'pgcli',
  'mycli',
  'duckdb',
  'bq',
]);

/**
 * Strip SQL string literals so phrases inside query data do not trigger
 * the destructive detector (e.g. `SELECT 'drop table' ...` is a read).
 * Handles single-quoted literals with '' escapes, double-quoted
 * identifiers, and dollar-quoted blocks ($$...$$ and $tag$...$tag$).
 *
 * @param {string} input
 * @returns {string}
 */
function stripSqlLiterals(input) {
  return String(input || '')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/(\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$)[\s\S]*?\1/g, '$$$$');
}

const SUDO_VALUE_FLAGS = new Set([
  '-u',
  '--user',
  '-g',
  '--group',
  '-U',
  '--other-user',
  '-p',
  '--prompt',
  '-C',
  '--close-from',
  '-D',
  '--chdir',
  '-h',
  '--host',
  '-r',
  '--role',
  '-t',
  '--type',
  '-T',
  '--command-timeout',
  '-R',
  '--chroot',
  '-a',
  '--auth-type',
  '-c',
  '--login-class',
]);

const DOAS_VALUE_FLAGS = new Set(['-u', '-C', '-a']);
// Option letters that take no value (sudo's getopt string
// "+Aa:BbC:c:D:Eeg:Hh::iKklNnPp:R:r:SsT:t:U:u:Vv", doas's "+a:C:Lnsu:").
const SUDO_BOOLEAN_FLAGS = new Set('ABbEeHiKklNnPSsVv'.split('').map(c => `-${c}`));
const DOAS_BOOLEAN_FLAGS = new Set(['-L', '-n', '-s']);
// Modes that list, validate, edit, check config or report instead of running
// the command operand: `sudo -l rm -rf x` only checks whether rm is permitted.
const SUDO_NON_EXEC_FLAGS = new Set([
  '-l', '--list', '-v', '--validate', '-K', '--remove-timestamp', '-V', '--version', '-e', '--edit',
  '--help',
]);
const DOAS_NON_EXEC_FLAGS = new Set(['-L', '-C']);

/**
 * True when a privilege-wrapper option puts it in a mode that does not run the
 * command operand. A short cluster is read left to right: a value flag ends it
 * (the rest is its value, so `-ul` is user `l` and `-R/live` is a chroot), and
 * an unknown letter ends it too, so an unrecognized option never turns a
 * command into a non-executing one.
 */
function isNonExecPrivilegeOption(arg, valueFlags, nonExecFlags, booleanFlags) {
  if (arg.startsWith('--')) {
    const separator = arg.indexOf('=');
    return nonExecFlags.has(separator === -1 ? arg : arg.slice(0, separator));
  }
  for (let i = 1; i < arg.length; i += 1) {
    const name = `-${arg[i]}`;
    if (nonExecFlags.has(name)) return true;
    if (valueFlags.has(name) || !booleanFlags.has(name)) return false;
  }
  return false;
}

// Every sudo long option (parse_args.c sudo_long_opts). getopt_long accepts a
// unique prefix, so `--use root` is `--user root` and `--chro /x` is `--chroot /x`.
const SUDO_LONG_OPTIONS = [
  '--background', '--preserve-env', '--edit', '--set-home', '--login', '--remove-timestamp',
  '--list', '--preserve-groups', '--shell', '--other-user', '--validate', '--askpass',
  '--auth-type', '--bell', '--close-from', '--login-class', '--chdir', '--group', '--help',
  '--host', '--reset-timestamp', '--no-update', '--non-interactive', '--prompt', '--chroot',
  '--role', '--stdin', '--command-timeout', '--type', '--user', '--version',
];

/**
 * Expand a unique sudo long-option prefix to its full name, keeping any
 * attached `=value`. Exact names, ambiguous prefixes (sudo rejects those with
 * a usage error and runs nothing) and non-long arguments come back unchanged.
 */
function canonicalSudoLongOption(arg) {
  if (!arg.startsWith('--') || arg === '--') return arg;
  const separator = arg.indexOf('=');
  const name = separator === -1 ? arg : arg.slice(0, separator);
  if (SUDO_LONG_OPTIONS.includes(name)) return arg;
  const matches = SUDO_LONG_OPTIONS.filter(option => option.startsWith(name));
  if (matches.length !== 1) return arg;
  return separator === -1 ? matches[0] : `${matches[0]}${arg.slice(separator)}`;
}

// sudo accepts VAR=value environment assignments between its options
// (parse_args.c is_envar: not starting with '/' or '=', containing '=').
function isSudoEnvAssignment(arg) {
  return arg[0] !== '/' && arg[0] !== '=' && arg.includes('=');
}
const EXEC_VALUE_FLAGS = new Set(['-a']);
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-a', '--argv0', '-S', '--split-string']);
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split one literal env -S argument into argv, never into shell programs.
 * Operators, substitutions and variable spellings stay literal text; no host
 * environment is read. A dynamic executable name therefore remains opaque.
 * Unterminated quotes, unknown escapes and invalid quoted \c return null.
 * This is bounded literal parsing, not GNU env variable interpolation.
 *
 * @param {string} source
 * @returns {string[] | null}
 */
function splitEnvWords(source) {
  const words = [];
  let word = '';
  let hasWord = false;
  let quote = null;
  const flush = () => {
    if (hasWord) words.push(word);
    word = '';
    hasWord = false;
  };
  const escapes = { f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\' && quote !== "'") {
      const next = source[++i];
      if (next === undefined) return null;
      if (next === 'c') {
        if (quote) return null;
        flush();
        return words;
      }
      if (next === '_') {
        if (quote) {
          word += ' ';
          hasWord = true;
        } else flush();
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(escapes, next)) word += escapes[next];
      else if (['#', '$', '"', "'", '\\'].includes(next)) word += next;
      else return null;
      hasWord = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
      hasWord = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
    } else if (ch === '#' && !hasWord) {
      break;
    } else if (/\s/.test(ch)) {
      flush();
    } else {
      word += ch;
      hasWord = true;
    }
  }
  if (quote) return null;
  flush();
  return words;
}

/** Locate a value-taking flag, including the tail of a short-option cluster. */
function wrapperValueOption(arg, valueFlags) {
  if (arg.startsWith('--')) {
    const separator = arg.indexOf('=');
    const name = separator === -1 ? arg : arg.slice(0, separator);
    return valueFlags.has(name)
      ? { name, value: separator === -1 ? undefined : arg.slice(separator + 1) }
      : null;
  }
  if (!arg.startsWith('-')) return null;
  for (let i = 1; i < arg.length; i += 1) {
    const name = `-${arg[i]}`;
    if (valueFlags.has(name)) {
      return { name, value: i + 1 < arg.length ? arg.slice(i + 1) : undefined };
    }
  }
  return null;
}

// Explicit external-launcher argv grammars for dd, SQL clients and shell-wrapper discovery.
// Unknown flags do not justify guessing which later argument executes.
// This literal allowlist cannot prove arbitrary custom-wrapper semantics or
// resolve dynamically selected executables; quoted operand text stays data.
const DD_LAUNCHER_OPTIONS = {
  xargs: {
    values: new Set(['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-J', '-L', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars', '--process-slot-var']),
    optional: new Set(['-e', '--eof', '-i', '--replace', '-l', '--max-lines']),
    flags: new Set(['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-p', '--interactive', '-x', '--exit', '-o', '--open-tty', '--show-limits'])
  },
  timeout: {
    values: new Set(['-k', '--kill-after', '-s', '--signal']),
    optional: new Set(),
    flags: new Set(['-v', '--verbose', '--foreground', '--preserve-status'])
  },
  nice: { values: new Set(['-n', '--adjustment']), optional: new Set(), flags: new Set() },
  nohup: { values: new Set(), optional: new Set(), flags: new Set() },
  time: {
    values: new Set(['-f', '--format', '-o', '--output-file']),
    optional: new Set(),
    flags: new Set(['-p', '--portability', '-a', '--append', '-q', '--quiet', '-v', '--verbose']),
    nonCommand: new Set(['--help', '-V', '--version'])
  },
  stdbuf: {
    values: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
    optional: new Set(), flags: new Set()
  },
  ionice: {
    values: new Set(['-c', '--class', '-n', '--classdata']),
    optional: new Set(), flags: new Set(['-t', '--ignore']),
    // These modes query/change existing processes rather than launch argv.
    nonCommand: new Set(['-p', '--pid', '-P', '--pgid', '-u', '--uid'])
  },
  setsid: {
    values: new Set(), optional: new Set(),
    flags: new Set(['-c', '--ctty', '-f', '--fork', '-w', '--wait'])
  },
  taskset: {
    values: new Set(), optional: new Set(),
    flags: new Set(['-a', '--all-tasks', '-c', '--cpu-list'])
  }
};

/** Return the command position after one explicitly supported launcher's options. */

function ddLauncherCommandIndex(argv, index, name) {
  const options = DD_LAUNCHER_OPTIONS[name];
  // GNU time uses getopt_long: unique prefixes resolve against its complete
  // eight-option table, including terminating help/version. Other launchers
  // retain their explicit spellings; this does not affect shell-keyword time.
  const timeLongOptions = name === 'time'
    ? [...options.values, ...options.flags, ...options.nonCommand].filter(flag => flag.startsWith('--'))
    : null;
  index += 1;
  while (index < argv.length) {
    const arg = argv[index];
    if (arg === '--') {
      index += 1;
      break;
    }
    if (!arg.startsWith('-') || arg === '-') break;
    // nice retains the historical -N / --N priority spellings.
    if (name === 'nice' && /^--?\d+$/.test(arg)) {
      index += 1;
      continue;
    }
    const step = arg.startsWith('--')
      ? ddLauncherLongOptionStep(arg, options, timeLongOptions)
      : ddLauncherShortClusterStep(arg, options);
    if (step === -1) return argv.length;
    index += step;
  }
  // timeout's duration and taskset's mask or CPU list are data, followed by
  // exactly one executable position.
  return name === 'timeout' || name === 'taskset' ? index + 1 : index;
}

// One long option of a dd launcher: how many argv positions it consumes, or
// -1 when the launcher can no longer reach a command position.
function ddLauncherLongOptionStep(arg, options, timeLongOptions) {
  const { values, optional, flags, nonCommand } = options;
  const separator = arg.indexOf('=');
  let flag = separator === -1 ? arg : arg.slice(0, separator);
  if (timeLongOptions && !timeLongOptions.includes(flag)) {
    const matches = timeLongOptions.filter(option => option.startsWith(flag));
    if (matches.length !== 1) return -1;
    [flag] = matches;
  }
  if (nonCommand && nonCommand.has(flag)) return -1;
  if (values.has(flag)) return separator === -1 ? 2 : 1;
  if (optional.has(flag) || (separator === -1 && flags.has(flag))) return 1;
  return -1;
}

// One short-option cluster of a dd launcher, same contract as above.
function ddLauncherShortClusterStep(arg, options) {
  const { values, optional, flags, nonCommand } = options;
  for (let offset = 1; offset < arg.length; offset += 1) {
    const flag = `-${arg[offset]}`;
    if (nonCommand && nonCommand.has(flag)) return -1;
    if (values.has(flag)) return offset + 1 === arg.length ? 2 : 1;
    if (optional.has(flag)) return 1;
    if (!flags.has(flag)) return -1;
  }
  return 1;
}

/**
 * Resolve leading assignments, shell prefixes and sudo/doas/env into command
 * argv. Wrapper-specific option values never become executable names. Every
 * wrapper/split consumes source bytes, so the input-size budget bounds nested
 * expansion without rejecting a valid long chain at an arbitrary depth.
 *
 * @param {string[]} tokens dequoted tokens for one segment
 * @param {boolean} [allowShellBuiltins] false for external argv (e.g. find -exec)
 * @param {boolean} [allowDdLaunchers] opt-in; other shared callers retain their grammar
 * @returns {string[]} normalized argv, or [] when no literal command resolves
 */

function unwrapLeadWrappers(tokens, allowShellBuiltins = true, allowDdLaunchers = false) {
  let argv = tokens.slice();
  let index = 0;
  let allowAssignments = true;
  let allowShellTime = allowShellBuiltins;
  const timeTokens = SHELL_TIME_TOKENS.get(tokens);
  let budget = tokens.reduce((size, token) => size + token.length + 1, 1);

  // Each wrapper handler consumes its own options and returns true when no
  // literal command can resolve behind it.
  function isReservedTime() {
    return allowDdLaunchers && allowShellTime && argv[index] === 'time' && timeTokens && timeTokens.has(index);
  }
  function skipReservedTime() {
    // Current Bash accepts only raw -p and -- as reserved-time options.
    // Quotes/escapes make them executable words, unlike external time argv.
    // The next command/exec builtin or assignment keeps shell semantics.
    index += 1;
    if (argv[index] === '-p' && timeTokens.has(index)) index += 1;
    if (argv[index] === '--' && timeTokens.has(index)) index += 1;
    return false;
  }
  function skipReservedWord() {
    index += 1;
    return false;
  }
  function skipCommandBuiltin() {
    allowShellTime = false;
    index += 1;
    while (index < argv.length && argv[index].startsWith('-') && argv[index] !== '-') {
      const flag = argv[index++];
      if (flag === '--') break;
      // -v/-V (including -pv) only describe names; no command executes.
      if (!/^-[pVv]+$/.test(flag) || /[vV]/.test(flag)) return true;
    }
    allowAssignments = false;
    return false;
  }
  function skipExecBuiltin() {
    allowShellTime = false;
    index += 1;
    while (index < argv.length && argv[index].startsWith('-') && argv[index] !== '-') {
      const flag = argv[index];
      if (flag === '--') {
        index += 1;
        break;
      }
      const option = wrapperValueOption(flag, EXEC_VALUE_FLAGS);
      const flagLetters = option ? flag.slice(1, flag.indexOf('a')) : flag.slice(1);
      if (!/^[cl]*$/.test(flagLetters)) return true;
      index += option && option.value === undefined ? 2 : 1;
    }
    // exec replaces the shell with an external executable; its argument
    // 'command' is not the shell's builtin, and A=1 is not an assignment.
    allowShellBuiltins = false;
    allowAssignments = false;
    return false;
  }
  function skipDdLauncher(base) {
    index = ddLauncherCommandIndex(argv, index, base);
    allowShellTime = false;
    allowShellBuiltins = false;
    allowAssignments = false;
    return false;
  }
  function skipPrivilegeWrapper(base) {
    allowShellTime = false;
    allowShellBuiltins = false;
    allowAssignments = true;
    const valueFlags = base === 'sudo' ? SUDO_VALUE_FLAGS : DOAS_VALUE_FLAGS;
    const nonExecFlags = base === 'sudo' ? SUDO_NON_EXEC_FLAGS : DOAS_NON_EXEC_FLAGS;
    const booleanFlags = base === 'sudo' ? SUDO_BOOLEAN_FLAGS : DOAS_BOOLEAN_FLAGS;
    index += 1;
    while (index < argv.length) {
      const flag = base === 'sudo' ? canonicalSudoLongOption(argv[index]) : argv[index];
      if (flag === '--') {
        index += 1;
        break;
      }
      if (base === 'sudo' && isSudoEnvAssignment(flag)) {
        index += 1;
        continue;
      }
      if (flag === '-' || !flag.startsWith('-')) break;
      if (isNonExecPrivilegeOption(flag, valueFlags, nonExecFlags, booleanFlags)) return true;
      const option = wrapperValueOption(flag, valueFlags);
      index += option && option.value === undefined ? 2 : 1;
    }
    return false;
  }
  function expandEnvSplit(option) {
    const separate = option.value === undefined;
    const source = separate ? argv[index + 1] : option.value;
    if (source === undefined || budget-- <= 0) return true;
    const expanded = splitEnvWords(source);
    if (!expanded) return true;
    argv = [...expanded, ...argv.slice(index + (separate ? 2 : 1))];
    index = 0;
    return false;
  }
  function skipEnvWrapper() {
    allowShellTime = false;
    allowShellBuiltins = false;
    allowAssignments = true;
    index += 1;
    while (index < argv.length) {
      const arg = argv[index];
      if (arg === '--') {
        index += 1;
        break;
      }
      const option = wrapperValueOption(arg, ENV_VALUE_FLAGS);
      if (option && (option.name === '-S' || option.name === '--split-string')) {
        if (expandEnvSplit(option)) return true;
        continue;
      }
      if (option) {
        index += option.value === undefined ? 2 : 1;
        continue;
      }
      if (arg.startsWith('-') || SHELL_ASSIGNMENT.test(arg)) {
        index += 1;
        continue;
      }
      break;
    }
    return false;
  }
  function leadWrapperFor(base) {
    if (isReservedTime()) return skipReservedTime;
    // Like `time`, these are reserved only as raw words (a quoted or escaped
    // one names a program) and only until a wrapper or an assignment. Tokens
    // that carry no lexical information are read as raw, so they stay covered.
    if (allowShellTime && SHELL_COMMAND_PREFIX_WORDS.has(argv[index]) && (!timeTokens || timeTokens.has(index))) return skipReservedWord;
    if (allowShellBuiltins && base === 'command') return skipCommandBuiltin;
    if (allowShellBuiltins && base === 'exec') return skipExecBuiltin;
    if (allowDdLaunchers && Object.prototype.hasOwnProperty.call(DD_LAUNCHER_OPTIONS, base)) return skipDdLauncher;
    if (base === 'sudo' || base === 'doas') return skipPrivilegeWrapper;
    if (base === 'env') return skipEnvWrapper;
    return null;
  }

  while (index < argv.length && budget-- > 0) {
    while (allowAssignments && index < argv.length && SHELL_ASSIGNMENT.test(argv[index])) {
      index += 1;
      allowShellTime = false;
    }
    if (index >= argv.length) return [];
    const base = commandBasename(argv[index]);
    const wrapper = leadWrapperFor(base);
    if (!wrapper) return argv.slice(index);
    if (wrapper(base)) return [];
  }
  return [];
}

/**
 * The command lines `su` may run through the target user's shell: the value of
 * every `-c`/`--command`, or of a short-option cluster ending in `c` (`-lc`).
 * `su` runs only the last one, so each is checked rather than guessing which
 * wins. `su` passes the arguments after `--` to that shell, which runs a `-c`
 * there too, so the scan does not stop at `--`.
 *
 * @param {string[]} argv command argv starting at `su`
 * @returns {string[]}
 */
function suCommandLines(argv) {
  const commandLines = [];
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--command=')) {
      commandLines.push(arg.slice('--command='.length));
    } else if ((arg === '--command' || /^-[A-Za-z]*c$/.test(arg)) && i + 1 < argv.length) {
      commandLines.push(argv[i + 1]);
      i += 1;
    }
  }
  return commandLines;
}

/**
 * Detect destructive SQL passed as (possibly quoted) arguments to a known
 * SQL client. Operates on dequoted tokens from `quoteAwareSegments`, so
 * `psql -c "drop table users"` joins back to matchable text.
 *
 * @param {string[]} tokens dequoted tokens for one segment
 * @returns {boolean}
 */
function isDestructiveSqlClient(tokens) {
  if (!tokens || tokens.length === 0) return false;
  const argv = unwrapLeadWrappers(tokens, true, true);
  if (!SQL_CLIENT_COMMANDS.has(commandBasename(argv[0]))) return false;
  return DESTRUCTIVE_SQL.test(stripSqlLiterals(argv.join(' ')));
}

/**
 * Quote-aware destructive check: catches quoted command words, newline
 * separators, quoted `find -exec`, and `sh -c`/`bash -c` wrappers that evade
 * the quote-stripping path (GHSA-4v57-ph3x-gf55).
 *
 * Past the recursion limit the nested command is not visible, so the check
 * fails closed: a guard that allowed it would be bypassed by one more level.
 *
 * @param {string} raw
 * @param {number} [depth] recursion guard for shell -c wrappers
 * @returns {boolean}
 */
function isDestructiveQuoteAware(raw, depth = 0) {
  if (depth > 4) return true;
  // The outer command was preprocessed already; shell -c introduces a new
  // program whose literal heredoc data must also stay outside execution.
  const executable = depth === 0 ? raw : stripHeredocBodies(raw);
  for (const body of collectExecutableBodies(executable)) {
    for (const tokens of quoteAwareSegments(body)) {
      if (tokens.length === 0) continue;
      if (isDestructiveRmOrGit(tokens)) return true;
      if (isDestructiveDd(tokens)) return true;
      if (isDestructiveSqlClient(tokens)) return true;
      if (isDestructiveFindExec(tokens)) return true;
      const argv = unwrapLeadWrappers(tokens, true, true);
      // `sudo find . -exec rm {} \;` runs the same actions as a bare find.
      if (isDestructiveFindExec(argv)) return true;
      // A shell that find -exec starts runs its -c text like any other.
      const execShells = findExecArgvs(argv).map(exec => unwrapLeadWrappers(exec, false, true));
      for (const shellArgv of [argv, ...execShells]) {
        for (const commandLine of nestedShellCommandLines(shellArgv)) {
          if (isDestructiveQuoteAware(commandLine, depth + 1)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Command text a resolved argv hands to a nested shell: the `-c` operand of
 * sh/bash/zsh/dash/ksh (also inside a cluster such as `-lc` or `-ec`), or every
 * command line of `su`.
 *
 * @param {string[]} argv
 * @returns {string[]}
 */
function nestedShellCommandLines(argv) {
  const base = commandBasename(argv[0]);
  if (SHELL_WRAPPERS.has(base)) {
    const ci = argv.findIndex((arg, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
    return ci !== -1 && argv[ci + 1] ? [argv[ci + 1]] : [];
  }
  return base === 'su' ? suCommandLines(argv) : [];
}

/**
 * Strip a leading path and trailing `.exe` from a command token so
 * `/usr/bin/git`, `git.exe`, and `GIT` all normalize to `git`.
 *
 * @param {string} token
 * @returns {string}
 */
function commandBasename(token) {
  if (!token) return '';
  return token
    .replace(/^.*[\\/]/, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();
}

/**
 * Detect a `dd` invocation carrying an `if=` or `of=` operand.
 * Keep the existing input-file gate and include output-only writes from stdin.
 *
 * Token-based rather than a regex arm because the verdict has to depend on
 * `dd` being the command, not on `dd if=` appearing anywhere in the line:
 * `echo dd if=/dev/zero` executes nothing. dd operands are order-free, so
 * `dd of=/dev/sda if=/dev/zero` counts too — a text pattern anchored on
 * `dd\s+if=` missed that spelling entirely.
 *
 * Leading `sudo` / `doas` / `env`, their flags, and `VAR=value` assignment
 * prefixes are skipped so `sudo dd if=/dev/zero` stays the dd invocation it is.
 *
 * @param {string[]} tokens
 * @returns {boolean}
 */
function isDestructiveDd(tokens, allowShellBuiltins = true) {
  const argv = unwrapLeadWrappers(tokens, allowShellBuiltins, true);
  return commandBasename(argv[0]) === 'dd' && argv.slice(1).some(operand => /^(?:if|of)=/i.test(operand));
}

/**
 * rm/Git check on the segment as written and on the command it actually runs.
 * Both detectors key on argv[0], so `sudo rm -rf build`, `command rm -rf build`
 * and `env git reset --hard` read as calls to the wrapper and passed (#2832).
 * unwrapLeadWrappers resolves the wrapped command word the same way the dd
 * and `sh -c` paths already do. Argument text is left alone: in
 * `echo sudo rm -rf x` the resolved command is still `echo`.
 *
 * @param {string[]} tokens
 * @returns {boolean}
 */
function isDestructiveRmOrGit(tokens) {
  if (isDestructiveRm(tokens) || isDestructiveGit(tokens)) return true;
  const argv = unwrapLeadWrappers(tokens, true, true);
  return argv.length > 0 && (isDestructiveRm(argv) || isDestructiveGit(argv));
}

/**
 * Detect `rm` invocations that recursively force-delete files. Handles
 * combined (`-rf`, `-fr`, `-Rf`) and split (`-r -f`) flag forms.
 *
 * @param {string[]} tokens
 * @returns {boolean}
 */
function isDestructiveRm(tokens) {
  if (tokens.length === 0 || commandBasename(tokens[0]) !== 'rm') return false;
  let hasR = false;
  let hasF = false;
  for (const t of tokens.slice(1)) {
    if (t === '--recursive') {
      hasR = true;
      continue;
    }
    if (t === '--force') {
      hasF = true;
      continue;
    }
    if (!t.startsWith('-') || t.startsWith('--')) continue;
    const body = t.slice(1);
    if (/[rR]/.test(body)) hasR = true;
    if (/f/.test(body)) hasF = true;
  }
  return hasR && hasF;
}

/**
 * Locate the git subcommand within a token list, skipping over git's
 * global options like `-c key=value`, `-C <path>`, `--git-dir=...`,
 * `--work-tree=...`, `--namespace=...`, `--super-prefix=...`.
 *
 * @param {string[]} tokens
 * @returns {{ command: string, rest: string[] } | null}
 */
function findGitSubcommand(tokens) {
  if (tokens.length === 0 || commandBasename(tokens[0]) !== 'git') return null;
  const valueConsumingShort = new Set(['-c', '-C']);
  const valueConsumingLong = new Set(['--git-dir', '--work-tree', '--namespace', '--super-prefix']);
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (valueConsumingShort.has(t) || valueConsumingLong.has(t)) {
      i += 2;
      continue;
    }
    if (t.startsWith('--git-dir=') || t.startsWith('--work-tree=') || t.startsWith('--namespace=') || t.startsWith('--super-prefix=')) {
      i += 1;
      continue;
    }
    if (t.startsWith('-')) {
      // Unknown global option — skip without consuming a value.
      i += 1;
      continue;
    }
    return { command: t.toLowerCase(), rest: tokens.slice(i + 1) };
  }
  return null;
}

/**
 * Branch names treated as shared history: a forced update of one of
 * these rewrites commits other clones build on, even when the push is
 * lease-checked.
 */
const SHARED_GIT_BRANCHES = new Set(['main', 'master', 'develop', 'trunk']);

/**
 * Decide whether the positional arguments of a `git push` name a shared
 * branch as the destination of a refspec. The first positional token is
 * the remote (unless the remote came from `--repo`); every later
 * positional token is a refspec whose destination is the part after
 * `:` (or the whole token when there is no `:`). A leading `+` force
 * marker is stripped. When no refspec is given the target is the
 * current branch, which the hook cannot know, so this returns false.
 *
 * @param {string[]} rest tokens after `push`
 * @returns {boolean}
 */
function pushTargetsSharedBranch(rest) {
  const valueConsuming = new Set(['-o', '--push-option', '--receive-pack', '--exec']);
  const positional = [];
  let remoteViaFlag = false;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === '--repo') {
      remoteViaFlag = true;
      i += 1;
      continue;
    }
    if (t.startsWith('--repo=')) {
      remoteViaFlag = true;
      continue;
    }
    if (valueConsuming.has(t)) {
      i += 1;
      continue;
    }
    if (t.startsWith('-')) continue;
    positional.push(t);
  }
  // Unless the remote came from --repo, positional[0] is the remote and
  // the rest are refspecs.
  const refspecs = remoteViaFlag ? positional : positional.slice(1);
  for (const refspec of refspecs) {
    const cleaned = refspec.startsWith('+') ? refspec.slice(1) : refspec;
    const dst = cleaned.includes(':') ? cleaned.slice(cleaned.indexOf(':') + 1) : cleaned;
    const branch = dst.startsWith('refs/heads/') ? dst.slice('refs/heads/'.length) : dst;
    if (SHARED_GIT_BRANCHES.has(branch)) return true;
  }
  return false;
}

/** Short-option cluster carrying `letter` (`-f`, `-fd`); long options never match. */
function hasShortFlag(token, letter) {
  return token.startsWith('-') && !token.startsWith('--') && token.slice(1).includes(letter);
}

// `git checkout -- <path>`, `git checkout .`, and the force forms
// (`--force` / `-f`) all discard uncommitted working-tree changes,
// mirroring the `switch` handler.
function isDestructiveGitCheckout(rest) {
  return rest.some(t => t === '--' || t === '.' || t === '--force' || hasShortFlag(t, 'f'));
}

// `git switch` can discard local working-tree changes in three forms:
//   --discard-changes           explicit discard
//   --force / -f                ignore conflicts and overwrite
//   -C <branch>                 force-create (overwrites existing branch)
// Short combined form: -f, -fC, -Cf, -C
function isDestructiveGitSwitch(rest) {
  return rest.some(t => t === '--discard-changes' || t === '--force'
    || (t.startsWith('-') && !t.startsWith('--') && /[fC]/.test(t.slice(1))));
}

// Only `--force-with-lease` qualifies as a safety-checked force.
// `--force-if-includes` is a no-op when used WITHOUT
// `--force-with-lease` (per git-scm.com/docs/git-push), and when
// combined with a bare `--force` the bare force is still in effect.
// So `--force --force-if-includes` must be treated as destructive.
//
// A `+` refspec prefix (e.g. `git push origin +main`,
// `+refs/heads/main:refs/heads/main`) also forces a non-fast-forward
// update of that ref and is destructive on its own.
function isDestructiveGitPush(rest) {
  let withLease = false;
  let bareForce = false;
  let plusRefspecForce = false;
  for (const t of rest) {
    if (t === '--force-with-lease' || t.startsWith('--force-with-lease=')) {
      withLease = true;
      continue;
    }
    if (t === '--force' || t.startsWith('--force=') || hasShortFlag(t, 'f')) {
      bareForce = true;
      continue;
    }
    // Refspec prefix: `+<src>[:<dst>]`. Match tokens like `+main`,
    // `+refs/heads/main`, `+HEAD:branch`, `+:branch`. Exclude bare
    // `+` and numeric-only `+123` which are not refspecs.
    if (t.startsWith('+') && t.length > 1 && /^\+(?:[a-zA-Z_/.:]|HEAD)/.test(t)) plusRefspecForce = true;
  }
  if (bareForce || (plusRefspecForce && !withLease)) return true;
  // A lease-checked force still rewrites a shared branch's history.
  return withLease && pushTargetsSharedBranch(rest);
}

// `git branch -D` (long spelling: `--delete --force`) deletes a
// branch even when it is unmerged, orphaning its commits. Plain
// `-d` refuses when unmerged, so it is safe to leave ungated.
function isDestructiveGitBranch(rest) {
  let del = false;
  let force = false;
  for (const t of rest) {
    if (t === '--delete') { del = true; continue; }
    if (t === '--force') { force = true; continue; }
    if (!t.startsWith('-') || t.startsWith('--')) continue;
    const body = t.slice(1);
    if (body.includes('D')) return true;
    if (body.includes('d')) del = true;
    if (body.includes('f')) force = true;
  }
  return del && force;
}

// `git restore <path>` overwrites the working tree from the index
// by default, the modern spelling of gated `git checkout -- <path>`.
// Only `--staged` alone is non-destructive (it leaves the file on
// disk untouched); `--worktree` (the default target) is destructive.
function isDestructiveGitRestore(rest) {
  const has = (long, short) => rest.some(t => t === long || hasShortFlag(t, short));
  const staged = has('--staged', 'S');
  const worktree = has('--worktree', 'W');
  return worktree || !staged;
}

// Subcommand -> predicate over the tokens after it. Each entry is the
// smallest rule that identifies the destructive spelling of that command.
const DESTRUCTIVE_GIT_SUBCOMMANDS = new Map([
  ['reset', rest => rest.includes('--hard')],
  ['checkout', isDestructiveGitCheckout],
  // `git clean -f`, `-fd`, `-fdx`, `-df`, `--force`
  ['clean', rest => rest.some(t => t === '--force' || hasShortFlag(t, 'f'))],
  ['push', isDestructiveGitPush],
  ['commit', rest => rest.includes('--amend')],
  // `git rm -r` / `-rf` / `-r -f`: destructive within the index too.
  ['rm', rest => rest.some(t => t.startsWith('-') && !t.startsWith('--') && /[rR]/.test(t.slice(1)))],
  ['switch', isDestructiveGitSwitch],
  ['branch', isDestructiveGitBranch],
  // `drop` destroys one stash entry, `clear` the entire stash.
  // `list`, `show`, `pop` and `apply` keep the entries recoverable.
  ['stash', rest => rest[0] === 'drop' || rest[0] === 'clear'],
  // `expire` and `delete` remove the recovery net that makes every
  // other gated git command recoverable.
  ['reflog', rest => rest[0] === 'expire' || rest[0] === 'delete'],
  // `git update-ref -d <ref>` deletes a ref directly.
  ['update-ref', rest => rest.includes('-d') || rest.includes('--delete')],
  ['restore', isDestructiveGitRestore]
]);

/**
 * Detect destructive `git` invocations: `reset --hard`, `checkout --`,
 * `clean -f...`, `push --force` (`--force-with-lease` only to a shared
 * branch), `commit --amend`, `rm -rf`, `branch -D`, `stash drop` /
 * `stash clear`, `reflog expire` / `reflog delete`, `update-ref -d`,
 * and `restore` against the worktree.
 *
 * @param {string[]} tokens
 * @returns {boolean}
 */

function isDestructiveGit(tokens) {
  const sub = findGitSubcommand(tokens);
  if (!sub) return false;
  const check = DESTRUCTIVE_GIT_SUBCOMMANDS.get(sub.command);
  return check ? check(sub.rest) : false;
}

/**
 * Decide whether a bash command line contains a destructive action
 * the fact-forcing gate should challenge. Combines SQL-keyword
 * detection (regex on quote-stripped input) with per-segment shell
 * tokenization for shell commands.
 *
 * @param {string} command
 * @returns {boolean}
 */
/**
 * Walk every executable body reachable from a raw command line and
 * return them as a flat list. Bodies that bash will execute live in
 * three different syntactic constructs, each handled by a sibling
 * extractor in `scripts/lib/shell-substitution.js`:
 *   - `$(...)` and backticks via `extractCommandSubstitutions`
 *   - plain `(...)` subshells   via `extractSubshellGroups`
 *   - `{ ...; }` brace groups   via `extractBraceGroups`
 *
 * Each extractor recurses into its own syntax. The BFS here adds
 * cross-syntax discovery — e.g. a `(...)` inside a `$(...)` body, or
 * a `{ ...; }` inside a `(...)` body — by feeding every harvested
 * body back through all three extractors. A `seen` set bounds the
 * cost to O(unique bodies).
 *
 * @param {string} raw
 * @returns {string[]}
 */
function collectExecutableBodies(raw) {
  const bodies = [raw];
  const queue = [raw];
  const seen = new Set();

  while (queue.length) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);

    for (const body of extractCommandSubstitutions(current)) {
      if (seen.has(body)) continue;
      bodies.push(body);
      queue.push(body);
    }
    for (const body of extractSubshellGroups(current)) {
      if (seen.has(body)) continue;
      bodies.push(body);
      queue.push(body);
    }
    for (const body of extractBraceGroups(current)) {
      if (seen.has(body)) continue;
      bodies.push(body);
      queue.push(body);
    }
  }

  return bodies;
}

// Find predicates consume their arguments even when a value spells '-exec'.
const FIND_VALUE_PREDICATES = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex',
  '-type', '-xtype', '-maxdepth', '-mindepth', '-mtime', '-mmin', '-atime', '-amin',
  '-ctime', '-cmin', '-newer', '-anewer', '-cnewer', '-used', '-uid', '-gid', '-user',
  '-group', '-perm', '-size', '-inum', '-links', '-fstype', '-context', '-lname', '-ilname',
  '-printf', '-fprint', '-fprint0', '-fls', '-samefile', '-files0-from', '-regextype'
]);
const FIND_EXEC_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/**
 * Inspect each find executable action without mistaking its argv for another
 * action. -ok/-okdir still run the command after their own confirmation, so
 * they retain the explicit destructive gate. A + terminates exec/execdir only
 * after {}; elsewhere it remains an ordinary argument.
 *
 * @param {string | string[]} command raw segment or already dequoted argv
 * @returns {boolean}
 */

function isDestructiveFindExec(command) {
  const quoteAware = Array.isArray(command);
  const tokens = quoteAware ? command : tokenize(String(command || '').trim());
  return findExecArgvs(tokens).some(argv => isDestructiveFindExecArgv(argv, quoteAware));
}

/**
 * The argv of every executable action of one find invocation, or [] when the
 * tokens are not a find command.
 *
 * @param {string[]} tokens
 * @returns {string[][]}
 */
function findExecArgvs(tokens) {
  if (commandBasename(tokens[0]) !== 'find') return [];
  const actions = [];
  for (let index = 1; index < tokens.length; index += 1) {
    const action = tokens[index];
    if (action === '-fprintf') {
      index += 2;
      continue;
    }
    if (FIND_VALUE_PREDICATES.has(action) || /^-newer[a-zA-Z]{2}$/.test(action)) {
      index += 1;
      continue;
    }
    if (!FIND_EXEC_ACTIONS.has(action)) continue;
    const exec = readFindExecArgv(tokens, index + 1, action);
    index = exec.index;
    if (exec.argv.length) actions.push(exec.argv);
  }
  return actions;
}

// Collect the argv of one find action starting at `start`. Returns the argv
// and the index of its terminator (or the end of the token list).
function readFindExecArgv(tokens, start, action) {
  const argv = [];
  let index = start;
  for (; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === ';' || token === '\\;' || (
      token === '+' && (action === '-exec' || action === '-execdir') &&
      argv[argv.length - 1] === '{}'
    )) break;
    argv.push(token);
  }
  return { argv, index };
}

function isDestructiveFindExecArgv(argv, quoteAware) {
  // The legacy raw fallback can split quoted prose into apparent actions.
  // Preserve its old rm/Git coverage, but classify dd and wrappers only from
  // real argv.
  if (quoteAware && isDestructiveDd(argv, false)) return true;
  if (isDestructiveFindExecCommand(argv)) return true;
  if (!quoteAware) return false;
  // find execs argv directly, so `-exec sudo rm {} \;` and
  // `-exec timeout 5 rm {} \;` run rm just as `-exec rm {} \;` does (#2832).
  // Shell builtins do not apply: find never runs `command` or `exec` itself.
  const resolved = unwrapLeadWrappers(argv, false, true);
  return resolved.length > 0 && isDestructiveFindExecCommand(resolved);
}

// Preserve main's existing find rm/rmdir/unlink and git-reset handling.
function isDestructiveFindExecCommand(argv) {
  const baseCmd = commandBasename(argv[0]);
  if (baseCmd === 'rm' || baseCmd === 'rmdir' || baseCmd === 'unlink') return true;
  if (baseCmd !== 'git') return false;
  const sub = findGitSubcommand(argv);
  return Boolean(sub && sub.command === 'reset' && sub.rest.includes('--hard'));
}

// Search tools read their pattern as data: `grep -r truncate src/` runs no SQL.
// Similarly, bare read-only file viewers, safe git subcommands, and test runners
// naming a file or branch with `truncate` (e.g. `cat src/utils/truncate.ts`,
// `git add src/utils/truncate.ts`, `npx vitest run truncate.test.ts`) do not run
// SQL or the `truncate` CLI. Each exemption applies only to a single bare
// pipeline with no shell metacharacters, redirections, or non-passive targets.
const SQL_SEARCH_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const SQL_PASSIVE_PIPE_TARGETS = new Set([...SQL_SEARCH_COMMANDS, 'head', 'tail', 'wc', 'cut']);
const TRUNCATE_READONLY_COMMANDS = new Set(['cat', 'head', 'tail', 'wc', 'nl', 'ls', 'stat', 'diff', 'cmp']);
const TRUNCATE_SAFE_GIT_GLOBAL_FLAGS = new Set([
  '--no-pager', '-P', '--literal-pathspecs', '--glob-pathspecs',
  '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks'
]);
const TRUNCATE_SAFE_GIT_SUBCOMMANDS = new Set([
  'add', 'blame', 'branch', 'checkout', 'diff', 'log',
  'ls-files', 'merge', 'mv', 'push', 'show', 'status', 'switch'
]);
const TRUNCATE_BLOCKED_GIT_LONG_OPTIONS = [
  '--output', '--ext-diff', '--textconv', '--exec', '--receive-pack', '--upload-pack', '--strategy',
  '--discard-changes', '--delete', '--prune', '--mirror'
];
const TRUNCATE_BLOCKED_GIT_FORCE_OPTIONS = ['--force', '--force-with-lease', '--force-if-includes'];
const TRUNCATE_BLOCKED_GIT_SHORT_FLAGS = {
  branch: ['fDdMC', ''],
  checkout: ['fB', 'b'],
  switch: ['fC', 'c'],
  push: ['fd', ''],
  mv: ['f', ''],
  merge: ['s', ''],
};
const TRUNCATE_JS_TEST_RUNNERS = new Set(['vitest', 'jest', 'mocha', 'playwright', 'ava', 'tap']);
const TRUNCATE_BLOCKED_TEST_LONG_OPTIONS = [
  '--output', '--outputfile', '--output-file', '--junitxml', '--junit-xml', '--resultlog', '--log-file', '--debug',
  '--basetemp', '--override-ini', '--preload', '--script-shell', '--userconfig', '--globalconfig',
  '--eval', '--print', '--require', '--import', '--loader', '--experimental-loader', '--exec', '--call',
  '--shell', '--config', '--file', '--setupfiles', '--setupfilesafterenv', '--globalsetup',
  '--globalteardown', '--resolver', '--runner', '--testenvironment', '--transform', '--reporters',
  '--plugins', '--node-option', '--node-options'
];
const TRUNCATE_NODE_BUILTIN_REPORTERS = new Set(['spec', 'tap', 'dot', 'junit', 'lcov']);
const TRUNCATE_VITEST_BUILTIN_REPORTERS = new Set(['default', 'verbose', 'dot', 'basic', 'json', 'tap', 'junit', 'blob', 'hanging-process']);
const TRUNCATE_SQL_FILE_EXT = /\.(?:sql|cql|hql|ddl)$/i;

function matchesLongOptionOrPrefix(token, blockedOptions) {
  if (!token.startsWith('--') || token === '--') return false;
  const optName = token.split('=')[0].toLowerCase();
  return optName.length >= 3 && blockedOptions.some(blocked => blocked.startsWith(optName));
}

function parsePassivePipeline(raw) {
  // Expansions and escapes stay active inside double quotes and can rebuild options.
  if (/[$`\\]/.test(raw)) return null;
  // Quoted text is literal; outside it, separators, redirections, groups, braces and globs could hide execution or writes.
  const unquoted = stripQuotedStrings(raw);
  if (/[\n\r;&<>(){}*?[\]'"]|\|\|/.test(unquoted.replace(/''|""/g, ''))) return null;
  // rg launches programs via --pre/--hostname-bin, even when the option is quoted.
  if (/--(?:pre|hostname-bin)\b/.test(raw.replace(/["']/g, ''))) return null;
  const rawHeads = unquoted.split('|').map(segment => segment.trim().split(/\s+/)[0] || '');
  if (rawHeads.some(head => !head)) return null;
  const segments = quoteAwareSegments(raw);
  if (segments.length !== rawHeads.length) return null;
  if (segments.some((words, idx) => words[0] !== rawHeads[idx])) return null;
  // Inherited ripgrep configuration can also launch a preprocessor. Only a
  // leading --no-config is unambiguously an option, rather than another
  // option's value or a filename after --. Apply this to downstream rg too.
  if (process.env.RIPGREP_CONFIG_PATH && segments.some(
    words => words[0] === 'rg' && words[1] !== '--no-config'
  )) return null;
  if (!rawHeads.slice(1).every(name => SQL_PASSIVE_PIPE_TARGETS.has(name))) return null;
  return segments;
}

function isSafeTruncateGitCommand(argv) {
  let subcommand = null;
  let rest = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-C') {
      if (i + 1 >= argv.length || !argv[i + 1]) return false;
      i += 1;
      continue;
    }
    if (TRUNCATE_SAFE_GIT_GLOBAL_FLAGS.has(token)) continue;
    if (token.startsWith('-')) return false;
    subcommand = token.toLowerCase();
    rest = argv.slice(i + 1);
    break;
  }
  if (!subcommand || !TRUNCATE_SAFE_GIT_SUBCOMMANDS.has(subcommand)) return false;
  const blockedShort = TRUNCATE_BLOCKED_GIT_SHORT_FLAGS[subcommand];
  let sawCheckoutCreateBranch = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (subcommand === 'push' && arg.startsWith(':')) return false;
    if (arg === '--') {
      if (subcommand === 'checkout') return false;
      break;
    }
    if (blockedShort && arg.startsWith('-') && !arg.startsWith('--')
      && hasBlockedShortFlag(arg.slice(1), blockedShort[0], blockedShort[1])) return false;
    if (subcommand === 'checkout' && arg.startsWith('-') && !arg.startsWith('--')) {
      const bIdx = arg.indexOf('b', 1);
      if (bIdx !== -1 && (bIdx < arg.length - 1 || (i + 1 < rest.length && rest[i + 1] && !rest[i + 1].startsWith('-')))) {
        sawCheckoutCreateBranch = true;
      }
    }
    if (subcommand !== 'add' && matchesLongOptionOrPrefix(arg, TRUNCATE_BLOCKED_GIT_FORCE_OPTIONS)) return false;
    if (subcommand === 'checkout' && matchesLongOptionOrPrefix(arg, ['--pathspec-from-file'])) return false;
    if (matchesLongOptionOrPrefix(arg, TRUNCATE_BLOCKED_GIT_LONG_OPTIONS)) return false;
  }
  if (subcommand === 'checkout' && !sawCheckoutCreateBranch) return false;
  return true;
}

function resolveTruncateTestRunner(argv) {
  const cmd = argv[0];
  if (TRUNCATE_JS_TEST_RUNNERS.has(cmd) || cmd === 'pytest') {
    return { runner: cmd, args: argv.slice(1) };
  }
  if (cmd === 'npx') {
    let i = 1;
    while (i < argv.length && (argv[i] === '--no' || argv[i] === '--no-install')) i += 1;
    if (argv[i] === '--') i += 1;
    if (i >= argv.length || !TRUNCATE_JS_TEST_RUNNERS.has(argv[i])) return null;
    return { runner: argv[i], args: argv.slice(i + 1) };
  }
  if (cmd === 'npm' || cmd === 'bun' || cmd === 'go' || cmd === 'cargo') {
    return argv[1] === 'test' ? { runner: `${cmd}-test`, args: argv.slice(2) } : null;
  }
  if (cmd === 'pnpm' || cmd === 'yarn') {
    return (argv[1] === 'test' || TRUNCATE_JS_TEST_RUNNERS.has(argv[1]))
      ? { runner: argv[1], args: argv.slice(2) }
      : null;
  }
  if (cmd === 'node') {
    return argv[1] === '--test' ? { runner: 'node-test', args: argv.slice(2) } : null;
  }
  return null;
}

function readLongOptionValue(args, idx) {
  const eq = args[idx].indexOf('=');
  if (eq !== -1) return args[idx].slice(eq + 1);
  return idx + 1 < args.length ? args[idx + 1] : '';
}

function checkReporterOption(runner, args, idx) {
  const opt = args[idx].split('=')[0].toLowerCase();
  if ((runner === 'npm-test' || runner === 'test')
    && (opt === '--test-reporter' || opt.startsWith('--test-reporter-'))) return 'block';
  if (runner === 'node-test') {
    if (opt.startsWith('--test-reporter-')) return 'block';
    if (opt === '--test-reporter') {
      return TRUNCATE_NODE_BUILTIN_REPORTERS.has(readLongOptionValue(args, idx)) ? 'allow' : 'block';
    }
    return null;
  }
  if (runner === 'mocha' && matchesLongOptionOrPrefix(args[idx], ['--reporter'])) return 'block';
  if (runner === 'vitest' && opt === '--reporter') {
    return TRUNCATE_VITEST_BUILTIN_REPORTERS.has(readLongOptionValue(args, idx)) ? 'allow' : 'block';
  }
  return null;
}

function hasBlockedShortFlag(shortFlags, blockedChars, valueTakingChars = '') {
  for (const ch of shortFlags) {
    if (blockedChars.includes(ch)) return true;
    if (valueTakingChars.includes(ch)) return false;
  }
  return false;
}

function isBlockedTruncateTestArg(runner, args, idx) {
  const arg = args[idx];
  if (TRUNCATE_SQL_FILE_EXT.test(arg)) return true;
  const reporterDecision = checkReporterOption(runner, args, idx);
  if (reporterDecision === 'block') return true;
  if (reporterDecision === 'allow') return false;
  const option = runner === 'vitest' ? arg.split('.')[0] : arg;
  if (matchesLongOptionOrPrefix(option, TRUNCATE_BLOCKED_TEST_LONG_OPTIONS)) return true;
  if (runner === 'go-test') return /^--?(?:test\.)?(?:exec|toolexec|o|trace|outputdir|[a-z]*profile)(?:=|$)/i.test(arg);
  const shortFlags = arg.startsWith('-') && !arg.startsWith('--') ? arg.slice(1) : '';
  if (!shortFlags) return false;
  if (runner === 'node-test') return hasBlockedShortFlag(shortFlags, 'eprc');
  if (runner === 'mocha') return hasBlockedShortFlag(shortFlags, 'roRcn', 'gftj');
  if (runner === 'jest' || runner === 'vitest') return hasBlockedShortFlag(shortFlags, 'c', 't');
  if (runner === 'playwright') return hasBlockedShortFlag(shortFlags, 'c', 'gj');
  if (runner === 'bun-test') return hasBlockedShortFlag(shortFlags, 'r', 't');
  if (runner === 'npm-test' || runner === 'test') return hasBlockedShortFlag(shortFlags, 'rcepoR', 't');
  if (runner === 'pytest') return hasBlockedShortFlag(shortFlags, 'poc', 'kmrWn');
  return false;
}

function isSafeTruncateTestRunner(argv) {
  const resolved = resolveTruncateTestRunner(argv);
  if (!resolved || resolved.args.length === 0) return false;
  return !resolved.args.some((_, idx) => isBlockedTruncateTestArg(resolved.runner, resolved.args, idx));
}

function isSafeTruncateCommand(argv) {
  if (!argv || argv.length === 0) return false;
  if (TRUNCATE_READONLY_COMMANDS.has(argv[0])) return true;
  if (argv[0] === 'git') return isSafeTruncateGitCommand(argv);
  return isSafeTruncateTestRunner(argv);
}

function destructiveSqlPattern(raw, searchExemption) {
  if (!searchExemption) return DESTRUCTIVE_SQL;
  const passivePipeline = parsePassivePipeline(raw);
  if (!passivePipeline) return DESTRUCTIVE_SQL;
  if (SQL_SEARCH_COMMANDS.has(passivePipeline[0][0])) return null;
  return isSafeTruncateCommand(passivePipeline[0]) ? DESTRUCTIVE_SQL_STATEMENTS : DESTRUCTIVE_SQL;
}

function isDestructiveBash(command, { searchExemption = false } = {}) {
  // SQL phrases live in command bodies, not as flag-bearing
  // arguments, so we still match them by regex - but on the input
  // after quoting AND subshell delimiters are normalized so phrases
  // inside `$(...)` or backticks are also caught.
  const raw = String(command || '');
  // Keep main's heredoc stripping: a phrase inside a heredoc body is data, not a
  // command. dd is no longer part of this regex — see DESTRUCTIVE_SQL.
  const executable = stripHeredocBodies(raw);
  const flattened = explodeSubshells(stripQuotedStrings(executable));
  const sqlPattern = destructiveSqlPattern(raw, searchExemption);
  if (sqlPattern && sqlPattern.test(flattened)) return true;

  // Operator-supplied additional destructive patterns. Same scope as the
  // built-in SQL regex: matched against the quote-stripped, subshell-
  // exploded command so a phrase inside `$(...)` or backticks is caught.
  const extra = getExtraDestructiveRegex();
  if (extra && extra.test(flattened)) return true;

  // Check for destructive find -exec patterns on raw body segments (before quote-stripping)
  // so that quoted exec binaries and compound-command prefixes are both handled correctly.
  // splitCommandSegments strips quotes before splitting, so passing its output to
  // isDestructiveFindExec would turn `find . -exec 'rm' {} \;` into `find . -exec  {} \;`
  // — the binary name disappears and the check returns false.  Using raw body text avoids
  // that false-negative while also catching `&&`, `;`, `|`, and `||` compound forms.
  const bodies = collectExecutableBodies(executable);
  for (const body of bodies) {
    for (const rawSeg of body
      .split(/[;|&]+/)
      .map(s => s.trim())
      .filter(Boolean)) {
      if (isDestructiveFindExec(rawSeg)) return true;
    }
  }

  const segments = bodies.flatMap(splitCommandSegments);
  for (const segment of segments) {
    const stripped = stripQuotedStrings(segment);
    if (sqlPattern && sqlPattern.test(stripped)) return true;
    if (extra && extra.test(stripped)) return true;
    if (isDestructiveRmOrGit(tokenize(segment))) return true;
  }

  // Quote-aware pass: closes the quoted-command-word, newline-separator,
  // quoted-find-exec, and sh/bash -c bypasses (GHSA-4v57-ph3x-gf55).
  if (isDestructiveQuoteAware(executable)) return true;

  return false;
}

/**
 * Return the stable, non-sensitive rule IDs that drive the destructive gate.
 * PowerShell also passes through the existing Bash-compatible classifier so
 * shell-agnostic git, SQL, and operator-configured rules retain coverage.
 * Governance consumes this exact decision for PowerShell approval evidence.
 *
 * @param {string} toolName
 * @param {string} command
 * @returns {string[]}
 */
function classifyDestructiveCommand(toolName, command) {
  const normalizedTool = String(toolName || '').toLowerCase();
  if (normalizedTool !== 'bash' && normalizedTool !== 'powershell') return [];

  const findings = [
    // The search exemption follows Bash quoting rules, so PowerShell keeps the conservative SQL match.
    ...(isDestructiveBash(command, { searchExemption: normalizedTool === 'bash' }) ? ['gateguard.bash-compatible-destructive'] : []),
    ...(normalizedTool === 'powershell' ? classifyPowerShellDestructiveCommand(command) : []),
  ];
  return [...new Set(findings)];
}

// --- State management (per-session, atomic writes, bounded) ---

function normalizeEnvValue(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function isGateGuardDisabled() {
  if (normalizeEnvValue(process.env.GATEGUARD_DISABLED) === '1') {
    return true;
  }

  return ECC_DISABLE_VALUES.has(normalizeEnvValue(process.env.ECC_GATEGUARD));
}

function sanitizeSessionKey(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }

  const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  // Generated keys end in -<24 hex>. A plain ID already shaped like one
  // (work_1-<digest of work.1>) would land on the generated key, so plain
  // IDs in that shape are not returned unchanged either.
  if (sanitized === raw && sanitized.length <= 64 && !/^[a-zA-Z0-9_-]{1,39}-[0-9a-f]{24}$/.test(sanitized)) {
    return sanitized;
  }

  if (sanitized && sanitized.length <= 64) {
    // Sanitization changed the ID, so distinct raw IDs (work.1 vs work_1)
    // would collide on one state file. Suffix a digest of the raw value.
    const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
    return `${sanitized.slice(0, 39)}-${digest}`;
  }

  return hashSessionKey('sid', raw);
}

function hashSessionKey(prefix, value) {
  return `${prefix}-${crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24)}`;
}

function resolveSessionKey(data) {
  const directCandidates = [data && data.session_id, data && data.sessionId, data && data.session && data.session.id, process.env.CLAUDE_SESSION_ID, process.env.ECC_SESSION_ID];

  for (const candidate of directCandidates) {
    const sanitized = sanitizeSessionKey(candidate);
    if (sanitized) {
      return sanitized;
    }
  }

  const transcriptPath = (data && (data.transcript_path || data.transcriptPath)) || process.env.CLAUDE_TRANSCRIPT_PATH;
  if (transcriptPath && String(transcriptPath).trim()) {
    return hashSessionKey('tx', path.resolve(String(transcriptPath).trim()));
  }

  const projectFingerprint = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  return hashSessionKey('proj', path.resolve(projectFingerprint));
}

// see docs/gateguard/design-notes.md#idle-window
function idleWindowForKey(sessionKey) {
  return sessionKey.startsWith(PROJECT_KEY_PREFIX) ? SESSION_TIMEOUT_MS : SESSION_ID_TIMEOUT_MS;
}

function getStateFile(data) {
  if (!activeStateFile) {
    const sessionKey = resolveSessionKey(data);
    activeSessionKey = sessionKey;
    activeStateFile = path.join(STATE_DIR, `state-${sessionKey}.json`);
    activeIdleWindowMs = idleWindowForKey(sessionKey);
  }
  return activeStateFile;
}

// --- GateGuard state-file integrity (#4140) ---
//
// The gated agent can write to STATE_DIR, so a state file that merely parses
// is not evidence the hook wrote it. State files carry an HMAC-SHA256
// signature (`_sig`) over the whole payload, keyed by a per-directory secret
// (`.hmac-key`, 0600 on POSIX) and bound to the session key, so a forged,
// tampered, or cross-session-replayed file fails verification. Verification
// failure fails closed: the state is treated as empty and the gate denies.
// This is defense-in-depth, not a security boundary — a process running as
// the same OS user can read `.hmac-key` and forge signatures, so airtight
// isolation would need harness-managed protected storage. See
// docs/gateguard/design-notes.md#state-file-is-untrusted.
const HMAC_KEY_FILE = '.hmac-key';
const HMAC_DOMAIN = 'gateguard-state-v1';
const HMAC_HEX_RE = /^[0-9a-f]{64}$/;
let warnedIntegrityFailure = false;

function warnIntegrityOnce() {
  if (warnedIntegrityFailure) return;
  warnedIntegrityFailure = true;
  try {
    process.stderr.write('[gateguard-fact-force] State file failed integrity verification; ignoring untrusted state.\n');
  } catch (_) {
    /* stderr write failure is non-fatal */
  }
}

// Deterministic serialization for signing: object keys sorted, array order
// preserved, `undefined`/function/symbol values skipped the way JSON.stringify
// skips them. `skipTopLevelKey` excludes the signature field itself, and only
// at depth 0, without copying the object (so a `__proto__` key in the payload
// cannot change the object's prototype while being serialized).
function canonicalJson(value, skipTopLevelKey = null) {
  if (value && typeof value === 'object' && typeof value.toJSON === 'function') {
    value = value.toJSON();
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item)));
    return `[${items.join(',')}]`;
  }
  const pairs = [];
  for (const key of Object.keys(value).sort()) {
    if (skipTopLevelKey !== null && key === skipTopLevelKey) continue;
    const field = value[key];
    if (field === undefined || typeof field === 'function' || typeof field === 'symbol') continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(field)}`);
  }
  return `{${pairs.join(',')}}`;
}

function computeStateHmac(key, sessionKey, stateObj) {
  return crypto.createHmac('sha256', key).update(`${HMAC_DOMAIN}\0${sessionKey}\0`).update(canonicalJson(stateObj, '_sig')).digest();
}

// Read the integrity key without creating anything. A symlink is rejected:
// honoring #3655's symlink vector for the key file itself. O_NOFOLLOW is
// POSIX-only; where it is unavailable the check falls back to an lstat
// rejection before opening (a swap between the check and the open is
// accepted there — the directory itself is user-scoped on Windows).
function readKeyOnce(keyPath, nofollow) {
  let fd;
  try {
    if (nofollow) {
      // O_NONBLOCK: opening a FIFO without it blocks until a writer appears,
      // and the fstatSync type check below would never run. Regular files
      // are unaffected by the flag.
      fd = fs.openSync(keyPath, fs.constants.O_RDONLY | nofollow | (fs.constants.O_NONBLOCK || 0));
    } else {
      const linkStat = fs.lstatSync(keyPath);
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) return null;
      fd = fs.openSync(keyPath, fs.constants.O_RDONLY);
    }
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    return fs.readFileSync(fd, 'utf8').trim();
  } catch (err) {
    if (nofollow && err && (err.code === 'EINVAL' || err.code === 'ENOTSUP' || err.code === 'EOPNOTSUPP')) {
      try {
        const linkStat = fs.lstatSync(keyPath);
        if (linkStat.isSymbolicLink() || !linkStat.isFile()) return null;
        return fs.readFileSync(keyPath, 'utf8').trim();
      } catch (_) {
        return null;
      }
    }
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* ignore */
      }
    }
  }
}

function readKeyIfExists() {
  const keyPath = path.join(STATE_DIR, HMAC_KEY_FILE);
  const nofollow = fs.constants.O_NOFOLLOW || 0;
  // Atomic publication never leaves a visible empty file, so a transiently
  // empty read can only come from a key stranded by a killed pre-fix writer;
  // pause briefly between re-reads so the retry can actually observe the
  // file settling instead of spinning through all five attempts in
  // microseconds. A non-empty malformed key is corruption, not a race, and
  // fails at once. Any failure here fails closed downstream, never throws.
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 5; attempt++) {
    const hex = readKeyOnce(keyPath, nofollow);
    if (hex !== '') return HMAC_HEX_RE.test(hex) ? Buffer.from(hex, 'hex') : null;
    if (attempt < 4) Atomics.wait(waitCell, 0, 0, 2);
  }
  return null;
}

// A key file the hook will never trust: malformed contents, a symlink, or a
// non-regular file. Replacing it (rather than failing the save) keeps a
// corrupt key from converting a fail-closed verification into a fail-open
// persist failure. Replacement retires the file aside and publishes the
// fresh key with a hard link, so concurrent repairs converge on one key.

// How long an empty key file must have been sitting before it is treated
// as abandoned mid-creation rather than a concurrent creator's in-flight
// file. Atomic publish paths never leave a visible empty file, so an empty
// file older than the grace period was stranded by a killed process. The
// grace period exceeds FAT's 2s timestamp granularity.
const EMPTY_KEY_GRACE_MS = 5000;

function keyFileIsReplaceable(keyPath) {
  try {
    const linkStat = fs.lstatSync(keyPath);
    if (linkStat.isSymbolicLink()) return true;
    // A directory at the key path is never replaceable: it must be left in
    // place and surface as a persist failure, never renamed or deleted.
    if (linkStat.isDirectory()) return false;
    if (!linkStat.isFile()) return true;
    const content = fs.readFileSync(keyPath, 'utf8').trim();
    if (content === '') return Date.now() - linkStat.mtimeMs > EMPTY_KEY_GRACE_MS;
    return !HMAC_HEX_RE.test(content);
  } catch (_) {
    return false;
  }
}

// Retire an untrusted key file and publish the fresh key exclusively, so
// concurrent repairs converge instead of overwriting each other: the file
// is moved aside under a unique name (never deleted outright), the new key
// is published with a hard link (or a locked atomic rename where hard links
// are unavailable), and losing the publication race means another repair
// won — re-read the winner instead of racing it. The caller re-reads after
// any replacement so it never signs with a superseded key. Directories are
// never retired: they surface as a persist failure.
// Whether the key file at keyPath may be retired by a repair: a missing
// file has nothing to retire (the repair publishes below), a directory is
// never retired, and a file is retirable only when its contents are not a
// valid key. A valid key is never retirable — retiring it would discard
// state signed with it.
function keyFileIsRetirable(keyPath) {
  let linkStat;
  try {
    linkStat = fs.lstatSync(keyPath);
  } catch (err) {
    // Only a genuinely missing file has nothing to retire. Any other
    // lstat failure (EACCES/EIO/ENOTDIR) leaves the file's state unknown:
    // treating it as missing could retire a valid key we simply could
    // not stat, so surface the error instead of guessing.
    if (err && err.code === 'ENOENT') return true;
    throw err;
  }
  if (linkStat.isDirectory()) return false;
  return keyFileIsReplaceable(keyPath);
}

// Remove a retired key file. Best-effort — a leftover .retired file is
// inert (pruneStaleFiles only matches state-*.json) and never signed with.
function discardRetired(retiredPath) {
  try {
    fs.unlinkSync(retiredPath);
  } catch (_) {
    /* best-effort cleanup of the retired file */
  }
}

// The replaceability check, the retirement, and the publication all run
// under the fallback publication lock. Without it, a second repair can
// publish a valid key between this repair's check and its retirement, and
// this repair then renames that valid key aside — state signed with it
// stops verifying and the gate repeats first-touch denials. (The failure
// is fail-closed, never an allow, but the denials are spurious.) The lock
// is the same one the fallback publication uses, so a repair and a
// publisher cannot interleave either way round.
function recoverExistingKey(keyPath, tmpPath, key, err = new Error('integrity key file already exists')) {
  const raced = readKeyIfExists();
  if (raced) return raced;
  const lockPath = `${keyPath}.lock`;
  const deadline = Date.now() + 1000;
  let lockFd;
  for (;;) {
    if (Date.now() >= deadline) throw err;
    const acquired = acquireKeyLock(lockPath, deadline);
    if (acquired !== null) {
      lockFd = acquired;
      break;
    }
    const outcome = waitForPublishedKey(lockPath, deadline);
    if (outcome === 'published') {
      const published = readKeyIfExists();
      if (published) return published;
      throw err;
    }
    if (outcome === 'released') continue;
    throw err;
  }
  try {
    fs.writeFileSync(lockFd, String(process.pid), 'utf8');
    // Re-check under the lock: a valid key may have appeared while this
    // repair waited for the lock. Adopt it instead of retiring it.
    const current = readKeyIfExists();
    if (current) return current;
    if (!keyFileIsRetirable(keyPath)) throw err;
    // Re-check immediately before retiring: a hard-link publisher does
    // not take the fallback lock, so it may have published a valid key
    // into the absent destination in the gap after the first re-check
    // (notably when keyPath was missing and keyFileIsRetirable returned
    // true on ENOENT). Retiring that valid key would orphan state signed
    // with it; adopt it instead of renaming it aside.
    const justPublished = readKeyIfExists();
    if (justPublished) return justPublished;
    const retiredPath = `${keyPath}.retired.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    let retired = false;
    try {
      fs.renameSync(keyPath, retiredPath);
      retired = true;
    } catch (_) {
      // It vanished under us (or was never there): publish below and let
      // the publication decide the winner.
    }
    if (publishKeyFile(keyPath, tmpPath, lockFd)) {
      if (retired) discardRetired(retiredPath);
      const published = readKeyIfExists();
      return published || key;
    }
    // Another repair won the publication race: adopt its key.
    const winner = readKeyIfExists();
    if (winner) {
      if (retired) discardRetired(retiredPath);
      return winner;
    }
    throw err;
  } finally {
    releaseKeyLock(lockPath, lockFd);
  }
}

// Publish a fresh key file so concurrent writers converge on one key and no
// writer ever overwrites a live key: a hard link on POSIX, or a locked
// atomic rename where hard links are unavailable (Windows/FAT). Both fail
// instead of replacing a key another writer just published. The rename
// publishes the complete temp file in one step, so a reader sees either no
// key file or the complete key — never an empty or partial one. Returns
// true when this writer published, false when another writer won the race.
function publishKeyFile(keyPath, tmpPath, lockFd) {
  try {
    fs.linkSync(tmpPath, keyPath);
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    if (err && (err.code === 'EPERM' || err.code === 'ENOTSUP' || err.code === 'EXDEV')) {
      return publishKeyFileFallback(keyPath, tmpPath, lockFd);
    }
    throw err;
  }
}

// Fallback publication where hard links are unavailable: the complete temp
// file is published with a single atomic rename, so no reader ever observes
// an empty or partial key. A sibling lockfile serialises fallback writers —
// rename on its own is not exclusive (POSIX rename replaces), so without
// the lock a second writer could rename over the winner's key. The lock
// holds the holder's pid, so a contender can tell a stale lock (holder
// dead) from a live one and recover instead of wedging forever.
// A contender that finds the fallback lock held by a live publisher waits
// briefly for the key to appear instead of failing at once: the holder is
// mid-publication, and failing here turns a first-touch denial into a
// persistence warning that lets the edit through. Bounded: publication is
// sub-second, and a holder that never publishes must not stall the hook.
// If the holder releases the lock without publishing, the slot is free
// again, so the wait reports the release and the caller retries
// acquisition within the same budget instead of failing outright.
function waitForPublishedKey(lockPath, deadline) {
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  while (!readKeyIfExists() && Date.now() < deadline) {
    try {
      fs.lstatSync(lockPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return 'released';
      // Any other failure leaves the lock's state unknown: keep waiting
      // until the budget runs out rather than guessing.
    }
    Atomics.wait(waitCell, 0, 0, 10);
  }
  return readKeyIfExists() ? 'published' : 'timeout';
}

// Acquire the sibling publication lock for the fallback path. Returns the
// open file descriptor, or null when a live publisher holds it (the caller
// should wait for the key or give up within its budget). A stale lock
// (holder dead, or old with no readable holder) is removed and the
// acquisition retried. The caller owns the descriptor and must release it
// with releaseKeyLock(). Throws on unexpected errors.
function acquireKeyLock(lockPath, deadline) {
  for (;;) {
    if (Date.now() >= deadline) return null;
    try {
      return fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (stealStaleKeyLock(lockPath)) continue;
        return null;
      }
      throw err;
    }
  }
}

// Release a publication lock acquired with acquireKeyLock: close the
// descriptor and remove the lockfile — but only when the lockfile at the
// pathname is still the lock this descriptor refers to. A contender may
// have stolen a lock we were slow to release and re-created the file:
// unlinking by pathname would then delete the contender's live lock and
// let two publishers interleave. Compare the descriptor's identity
// (fstat at release) with the pathname's (lstatSync) and unlink only on
// a dev+ino match (a zero inode cannot identify a file, so it never
// counts as a match); otherwise just close our descriptor and leave the
// new lock alone. A lock left behind is stale after 30s and a contender
// can recover it.
function releaseKeyLock(lockPath, lockFd) {
  let owned = false;
  try {
    const fdStat = fs.fstatSync(lockFd);
    const pathStat = fs.lstatSync(lockPath);
    owned = fdStat.ino !== 0 && fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino;
  } catch (_) {
    // The descriptor is already closed or the lockfile is gone: there is
    // nothing of ours left to remove.
  }
  try {
    fs.closeSync(lockFd);
  } catch (_) {
    /* ignore */
  }
  if (!owned) return;
  try {
    fs.unlinkSync(lockPath);
  } catch (_) {
    /* ignore */
  }
}

// Publish under the fallback lock, only into an absent destination. An
// existing file — valid or corrupt — is the caller's problem:
// recoverExistingKey retires it or adopts the winner. Checking under the
// lock is what makes the rename safe: no cooperating writer can publish
// between the check and the rename.
function publishKeyFileFallbackLocked(keyPath, tmpPath) {
  try {
    fs.lstatSync(keyPath);
    return false;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  fs.renameSync(tmpPath, keyPath);
  return true;
}

function publishKeyFileFallback(keyPath, tmpPath, heldLockFd) {
  const lockPath = `${keyPath}.lock`;
  // The retirement path already holds the lock: publish under it directly
  // instead of acquiring it again (acquiring our own lock would wait on
  // ourselves). The caller owns the descriptor and releases it.
  if (heldLockFd !== undefined) {
    return publishKeyFileFallbackLocked(keyPath, tmpPath);
  }
  const deadline = Date.now() + 1000;
  for (;;) {
    if (Date.now() >= deadline) return false;
    const lockFd = acquireKeyLock(lockPath, deadline);
    if (lockFd === null) {
      const outcome = waitForPublishedKey(lockPath, deadline);
      if (outcome === 'published') return false;
      if (outcome === 'released') continue;
      return false;
    }
    try {
      fs.writeFileSync(lockFd, String(process.pid), 'utf8');
      return publishKeyFileFallbackLocked(keyPath, tmpPath);
    } finally {
      releaseKeyLock(lockPath, lockFd);
    }
  }
}

// Remove a fallback-publication lock only when its holder is provably gone:
// the pid recorded in the lockfile is dead, or the lock is old and its pid
// unreadable (publication is sub-second; a lock older than the grace with
// no readable holder cannot be a live publisher). The lock is unlinked only
// if it is still the same file that was examined — same inode and mtime —
// so a contender that already stole and re-created it is never disturbed.
// Returns true when the lock was removed and the caller should retry.
const STALE_KEY_LOCK_MS = 30000;
function stealStaleKeyLock(lockPath) {
  let before;
  try {
    before = fs.lstatSync(lockPath);
  } catch (_) {
    return true; // lock vanished; retry the acquisition
  }
  if (!before.isFile()) {
    // A live publisher's lock is always a regular file (created with
    // 'wx'), so a pipe, symlink or other non-regular file at the lock
    // path cannot be a holder. Reading it could block forever (a FIFO
    // with no writer), stalling the hook past its deadline; remove it
    // instead and let the acquisition retry. A directory cannot be
    // unlinked and falls through as not stolen. Re-check the file's
    // identity first, as the regular-file cleanup below does: another
    // hook may have already removed the same pipe and acquired a live
    // regular lock at this path, and unlinking by pathname would
    // delete that holder's lock and let two repairs interleave.
    try {
      const after = fs.lstatSync(lockPath);
      if (after.isFile() || after.mtimeMs !== before.mtimeMs || (before.ino !== 0 && after.ino !== before.ino)) return false;
    } catch (_) {
      return true; // lock vanished; retry the acquisition
    }
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (_) {
      return false;
    }
  }
  let pid = NaN;
  let lockFd;
  try {
    // O_NONBLOCK + fstat, as in readKeyOnce: the file could have been
    // swapped for a FIFO since the lstat above, and a blocking open or
    // read would stall past the caller's deadline.
    lockFd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    if (fs.fstatSync(lockFd).isFile()) {
      pid = parseInt(fs.readFileSync(lockFd, 'utf8').trim(), 10);
    }
  } catch (_) {
    /* unreadable lockfile: fall through to the age check */
  } finally {
    if (lockFd !== undefined) {
      try {
        fs.closeSync(lockFd);
      } catch (_) {
        /* ignore */
      }
    }
  }
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return false; // holder is alive
    } catch (err) {
      if (!err || err.code !== 'ESRCH') return false; // cannot tell; leave it
    }
    // Holder is dead: the lock is stale regardless of age.
  } else if (Date.now() - before.mtimeMs < STALE_KEY_LOCK_MS) {
    return false; // no holder pid and too young to call stale
  }
  try {
    const after = fs.lstatSync(lockPath);
    if (after.mtimeMs !== before.mtimeMs || (before.ino !== 0 && after.ino !== before.ino)) return false;
  } catch (_) {
    return true; // lock vanished; retry the acquisition
  }
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (_) {
    return false; // someone else removed it or raced us
  }
}

// Read the integrity key, creating it when a save needs one. Reads must
// never create it: a state file with no key file cannot have been signed by
// this hook. Publication is exclusive (hard link on POSIX, a locked atomic
// rename where hard links are unavailable), so a concurrent reader never sees a
// partial key and concurrent first writers converge on one key; losers
// re-read the winner's key instead of overwriting it. A recent empty key
// file is never replaced: the repair path enforces the abandonment age
// guard before anything is retired.
function getOrCreateKey() {
  const existing = readKeyIfExists();
  if (existing) return existing;

  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const keyPath = path.join(STATE_DIR, HMAC_KEY_FILE);
  const key = crypto.randomBytes(32);
  const keyHex = key.toString('hex');
  const tmpPath = path.join(STATE_DIR, `${HMAC_KEY_FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  try {
    // Write the complete key and flush it before publication, so whichever
    // path publishes it (hard link or rename) moves a durable, complete
    // file into place.
    const tmpFd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(tmpFd, keyHex, 'utf8');
      fs.fsyncSync(tmpFd);
    } finally {
      fs.closeSync(tmpFd);
    }
    if (publishKeyFile(keyPath, tmpPath)) return key;
    return recoverExistingKey(keyPath, tmpPath, key);
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {
      /* ignore */
    }
  }
}

// The single verified-read path for state files. Both loadState() and the
// concurrent-writer merge in saveState() read through here, so a forged file
// cannot resurrect through the merge. Statuses: 'ok' (verified), 'missing'
// (no file — a fresh session), 'invalid' (read but untrusted, or unreadable:
// either way the contents cannot be trusted). Only a file that was actually
// read and failed verification warns: a broken STATE_DIR surfaces through
// the persist-failure warning when a save is attempted, and warning here
// would conflate that with a forgery.
function readVerifiedState(filePath, sessionKey) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { state: null, status: err && err.code === 'ENOENT' ? 'missing' : 'invalid' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    warnIntegrityOnce();
    return { state: null, status: 'invalid' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnIntegrityOnce();
    return { state: null, status: 'invalid' };
  }

  const sig = parsed._sig;
  if (typeof sig !== 'string' || !HMAC_HEX_RE.test(sig)) {
    warnIntegrityOnce();
    return { state: null, status: 'invalid' };
  }

  const key = readKeyIfExists();
  if (!key) {
    warnIntegrityOnce();
    return { state: null, status: 'invalid' };
  }

  // Canonicalization recurses, so a hostile nesting depth throws a
  // RangeError here. Treat any such failure as invalid (fail closed):
  // nothing unverifiable may escape into the gate, where the runner's
  // catch would turn it into a silent pass.
  let expected;
  try {
    expected = computeStateHmac(key, sessionKey, parsed);
  } catch (_) {
    warnIntegrityOnce();
    return { state: null, status: 'invalid' };
  }
  if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), expected)) {
    warnIntegrityOnce();
    return { state: null, status: 'invalid' };
  }

  // Rebuild the payload as plain data: spreading copies `__proto__` as an
  // own data property instead of setting the prototype (a direct
  // assignment would not), and the signature field is dropped without
  // mutating the parsed object. A missing or non-array `checked` defaults
  // to empty so a signed-but-malformed payload cannot crash the gate into
  // failing open through the runner's catch.
  const state = { ...parsed };
  delete state._sig;
  if (!Array.isArray(state.checked)) state.checked = [];
  return { state, status: 'ok' };
}

function loadState() {
  const stateFile = getStateFile();
  const { state, status } = readVerifiedState(stateFile, activeSessionKey);
  if (status !== 'ok') {
    return { checked: [], last_active: Date.now() };
  }
  // The signature is verified before last_active is trusted. An expired
  // file is left in place: deleting by pathname could remove a replacement
  // published by a concurrent writer after this read, and stale files age
  // out through pruneStaleFiles (mtime-based, no trust in contents).
  if (Date.now() - (state.last_active || 0) > activeIdleWindowMs) {
    return { checked: [], last_active: Date.now() };
  }
  return state;
}

function pruneCheckedEntries(checked) {
  if (checked.length <= MAX_CHECKED_ENTRIES) {
    return checked;
  }

  const preserved = checked.includes(ROUTINE_BASH_SESSION_KEY) ? [ROUTINE_BASH_SESSION_KEY] : [];
  const sessionKeys = checked.filter(k => k.startsWith('__') && k !== ROUTINE_BASH_SESSION_KEY);
  const fileKeys = checked.filter(k => !k.startsWith('__'));
  const remainingSessionSlots = Math.max(MAX_SESSION_KEYS - preserved.length, 0);
  const cappedSession = sessionKeys.slice(-remainingSessionSlots);
  const remainingFileSlots = Math.max(MAX_CHECKED_ENTRIES - preserved.length - cappedSession.length, 0);
  const cappedFiles = fileKeys.slice(-remainingFileSlots);
  return [...preserved, ...cappedSession, ...cappedFiles];
}

function saveState(state) {
  const stateFile = getStateFile();
  let tmpFile = null;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });

    let mergedChecked = Array.isArray(state.checked) ? state.checked : [];
    let mergedLastActive = typeof state.last_active === 'number' ? state.last_active : 0;
    let mergedDenials = getDenialCount(state);
    let mergedCredited = getCreditedCount(state);
    let mergedDirGates = getDirGates(state);
    let mergedBatchLocks = getBatchLocks(state);
    let mergedDenialsByClass = getClassCounts(state, 'denials_by_class');
    let mergedCreditedByClass = getClassCounts(state, 'credited_by_class');
    let mergedSiblingAllows = getSiblingAllowCount(state);
    let mergedCapAllows = getCapAllowCount(state);
    let mergedTrivialAllows = getTrivialAllowCount(state);
    let mergedReadonlyPasses = getRoutineReadonlyPassCount(state);

    try {
      // The merge reads through the verified reader: an unverifiable disk
      // file contributes nothing, so forged entries cannot resurrect when a
      // concurrent writer saves. An expired snapshot contributes nothing
      // either: loadState no longer unlinks expired files, so the merge
      // must not revive entries an expired file holds.
      const { state: diskState, status } = readVerifiedState(stateFile, activeSessionKey);
      const diskExpired = status === 'ok' && diskState && (Date.now() - (diskState.last_active || 0) > activeIdleWindowMs);
      if (status === 'ok' && diskState && !diskExpired) {
        if (Array.isArray(diskState.checked)) {
          mergedChecked = Array.from(new Set([...diskState.checked, ...mergedChecked]));
        }
        if (typeof diskState.last_active === 'number') {
          mergedLastActive = Math.max(mergedLastActive, diskState.last_active);
        }
        mergedDenials = Math.max(mergedDenials, getDenialCount(diskState));
        mergedCredited = Math.max(mergedCredited, getCreditedCount(diskState));
        mergedDirGates = mergeDirGates(getDirGates(diskState), mergedDirGates);
        mergedBatchLocks = mergeBatchLocks(getBatchLocks(diskState), mergedBatchLocks);
        mergedDenialsByClass = mergeClassCounts(getClassCounts(diskState, 'denials_by_class'), mergedDenialsByClass);
        mergedCreditedByClass = mergeClassCounts(getClassCounts(diskState, 'credited_by_class'), mergedCreditedByClass);
        mergedSiblingAllows = Math.max(mergedSiblingAllows, getSiblingAllowCount(diskState));
        mergedCapAllows = Math.max(mergedCapAllows, getCapAllowCount(diskState));
        mergedTrivialAllows = Math.max(mergedTrivialAllows, getTrivialAllowCount(diskState));
        mergedReadonlyPasses = Math.max(mergedReadonlyPasses, getRoutineReadonlyPassCount(diskState));
      }
    } catch (_) {
      /* ignore malformed or transient disk state */
    }

    const finalState = {
      checked: pruneCheckedEntries(mergedChecked),
      last_active: Math.max(mergedLastActive, Date.now()),
      fact_force_denials: mergedDenials,
      fact_force_credited: mergedCredited,
      dir_gates: capDirGates(mergedDirGates),
      batch_locks: capBatchLocks(mergedBatchLocks),
      denials_by_class: mergedDenialsByClass,
      credited_by_class: mergedCreditedByClass,
      sibling_allows: mergedSiblingAllows,
      cap_allows: mergedCapAllows,
      trivial_allows: mergedTrivialAllows,
      routine_readonly_passes: mergedReadonlyPasses
    };

    // The signature is attached at serialization, not on the merged state
    // object, so the finalState literal stays the single source of the
    // payload shape. Key creation failure throws into the persist-failure
    // path below: no unsigned file is ever written.
    const key = getOrCreateKey();
    const signature = computeStateHmac(key, activeSessionKey, finalState).toString('hex');

    // Atomic write: temp file + rename prevents partial reads
    tmpFile = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpFile, JSON.stringify({ ...finalState, _sig: signature }, null, 2), 'utf8');
    // Failed replacement must leave the previous snapshot intact.
    fs.renameSync(tmpFile, stateFile);
    tmpFile = null;
    return true;
  } catch (_) {
    if (tmpFile) {
      try {
        fs.unlinkSync(tmpFile);
      } catch (_) {
        /* ignore */
      }
    }
    return false;
  }
}

function markChecked(key) {
  const state = loadState();
  if (!state.checked.includes(key)) {
    state.checked.push(key);
    return saveState(state);
  }
  return true;
}

// --- Fact-force denial dampening (#2142) ---
//
// In long sessions the near-identical four-fact deny blocks accumulate in
// the context window and measurably raise the odds of the model dropping
// into a degenerate repetition loop. Emit the full four-fact block only for
// the first GATEGUARD_FACT_FORCE_FULL_DENIALS denials per session (default
// 3); afterwards emit a condensed single-line denial that carries the
// denial ordinal, so consecutive denials are structurally different and
// never textually identical. True retries of an already-gated target are
// unaffected (they were always allowed). Destructive shell and routine shell
// gates are not denial-dampened.

const DEFAULT_FULL_DENIALS = 3;

function getFullDenialBudget() {
  const raw = Number.parseInt(process.env.GATEGUARD_FACT_FORCE_FULL_DENIALS || '', 10);
  if (Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return DEFAULT_FULL_DENIALS;
}

// --- Session cap on first-touch denials ---

const MAX_DENIALS_PATTERN = /^\d+$/;
const MAX_DENIALS_WARN_VALUE_CHARS = 64;
let maxDenialsWarnedFor = null;

function warnMalformedMaxDenials(raw) {
  if (raw === maxDenialsWarnedFor) return;
  maxDenialsWarnedFor = raw;
  const chars = Array.from(sanitizePath(raw));
  const shown = chars.length > MAX_DENIALS_WARN_VALUE_CHARS
    ? `${chars.slice(0, MAX_DENIALS_WARN_VALUE_CHARS - 3).join('')}...`
    : chars.join('');
  try {
    process.stderr.write(
      `[Fact-Forcing Gate] ignoring malformed GATEGUARD_FACT_FORCE_MAX_DENIALS=${shown}; the denial cap is not active.\n`
    );
  } catch (_) {
    /* stderr write failure is non-fatal */
  }
}

function getMaxDenialBudget() {
  const raw = process.env.GATEGUARD_FACT_FORCE_MAX_DENIALS || '';
  if (!raw) return Number.POSITIVE_INFINITY;
  const trimmed = raw.trim();
  if (MAX_DENIALS_PATTERN.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  warnMalformedMaxDenials(raw);
  return Number.POSITIVE_INFINITY;
}

function markCheckedWith(key, update) {
  const loaded = loadState();
  const withKey = loaded.checked.includes(key) ? loaded : { ...loaded, checked: [...loaded.checked, key] };
  const { state, value } = update(withKey);
  return { ok: saveState(state), value };
}

function markCheckedAndCountDenial(key, { cls, dirGate, denied = null, cap = Number.POSITIVE_INFINITY } = {}) {
  const { ok, value: denials } = markCheckedWith(key, state => {
    if (getDenialCount(state) >= cap) {
      return { state: { ...state, cap_allows: getCapAllowCount(state) + 1 }, value: null };
    }
    const ordinal = getDenialCount(state) + 1;
    const next = {
      ...state,
      fact_force_denials: ordinal,
      ...(cls ? { denials_by_class: incrementClassCount(getClassCounts(state, 'denials_by_class'), cls) } : {}),
      ...(dirGate
        ? {
            dir_gates: withEntry(getDirGates(state), dirGate.key, {
              turn: dirGate.turn || null,
              at: Date.now(),
              first: dirGate.first,
              ordinal,
              ...(denied ? { call: denied.call, seen: denied.seen, ...(denied.batch ? { batch: denied.batch } : {}) } : {})
            })
          }
        : {}),
      ...(denied ? { batch_locks: withEntry(getBatchLocks(state), key, { ...denied, at: Date.now() }) } : {})
    };
    return { state: next, value: ordinal };
  });
  return { ok, denials };
}

function markCheckedAndCountCredit(key, cls) {
  return markCheckedWith(key, state => ({
    state: {
      ...state,
      fact_force_credited: getCreditedCount(state) + 1,
      ...(cls ? { credited_by_class: incrementClassCount(getClassCounts(state, 'credited_by_class'), cls) } : {})
    },
    value: undefined
  })).ok;
}

// --- Trivial edits ---
// see docs/gateguard/change-profile.md#trivial-edits

const TRIVIAL_CLASSES = new Set(['code', 'test', 'prose']);

function countTrivialAllow() {
  const state = loadState();
  return saveState({ ...state, trivial_allows: getTrivialAllowCount(state) + 1 });
}

// see docs/gateguard/change-profile.md#when-a-change-is-profiled
function needsProfile(toolName, cls) {
  return targetClass().questionsUseProfile(cls) || ((toolName === 'Edit' || toolName === 'MultiEdit') && TRIVIAL_CLASSES.has(cls)) || isMetricsEnabled();
}

function isTrivialChange(cls, restricted, profile) {
  return !restricted && TRIVIAL_CLASSES.has(cls) && Boolean(profile) && profile.known === true && profile.trivial === true;
}

// --- Read-only first shell command ---

function countRoutineReadonlyPass() {
  const state = loadState();
  return saveState({ ...state, routine_readonly_passes: getRoutineReadonlyPassCount(state) + 1 });
}

// --- Sibling gates ---

const SIBLING_NO_TURN_WINDOW_MS = 120 * 1000;

function markCheckedAndCountSibling(key) {
  return markCheckedWith(key, state => ({
    state: { ...state, sibling_allows: getSiblingAllowCount(state) + 1 },
    value: undefined
  })).ok;
}

// see docs/gateguard/design-notes.md#sibling-collapse
function findSiblingGate(key, turnId, now = Date.now()) {
  const gates = getDirGates(loadState());
  if (!Object.hasOwn(gates, key)) return null;
  const entry = gates[key];
  const age = now - entry.at;
  if (!(age >= 0) || entry.ordinal < 1) return null;
  if (turnId) return entry.turn === turnId ? entry : null;
  return entry.turn === null && age <= SIBLING_NO_TURN_WINDOW_MS ? entry : null;
}

function isChecked(key) {
  const state = loadState();
  const keys = Array.isArray(key) ? key : [key];
  const found = keys.some(k => state.checked.includes(k));
  if (found && Date.now() - (state.last_active || 0) > READ_HEARTBEAT_MS) {
    saveState(state);
  }
  return found;
}

(function pruneStaleFiles() {
  try {
    const files = fs.readdirSync(STATE_DIR);
    const now = Date.now();
    for (const f of files) {
      const isStateFile = f.startsWith('state-') && (f.endsWith('.json') || f.includes('.json.tmp.'));
      if (!isStateFile) continue;
      const fp = path.join(STATE_DIR, f);
      const window = f.endsWith('.json') ? idleWindowForKey(f.slice('state-'.length)) : SESSION_TIMEOUT_MS;
      try {
        const stat = fs.statSync(fp);
        if (now - stat.mtimeMs > window * 2) {
          fs.unlinkSync(fp);
        }
      } catch (_) {
        // Ignore files that disappear between readdir/stat/unlink.
      }
    }
  } catch (_) {
    /* ignore */
  }
})();

// --- Sanitize file path against injection ---

// Unicode policy for sanitizePath starts with the repo-wide dangerous set in
// scripts/ci/check-unicode-safety.js and adds display-ambiguity characters such
// as soft hyphen. Source text may use those legitimately, but denial paths must
// remain visually unambiguous. Named constants keep that stricter boundary
// auditable.
const ASCII_CONTROL_MAX = 0x1f;
const ASCII_DELETE = 0x7f;
const C1_CONTROLS = [0x80, 0x9f]; // Unicode C1 control block (U+0080..U+009F)
const BIDI_MARKS = [0x200e, 0x200f]; // LRM/RLM
const BIDI_EMBEDDINGS = [0x202a, 0x202e]; // LRE..PDF
const BIDI_ISOLATES = [0x2066, 0x2069]; // LRI..PDI
const ZERO_WIDTHS = [0x200b, 0x200d]; // ZWSP..ZWJ
const WORD_JOINER = 0x2060;
const BYTE_ORDER_MARK = 0xfeff;
const SOFT_HYPHEN = 0x00ad;
const VARIATION_SELECTORS = [0xfe00, 0xfe0f];
const VARIATION_SUPPLEMENTS = [0xe0100, 0xe01ef]; // MONGOLIAN..TAGS (VS17..VS256)
const TAG_BLOCK = [0xe0000, 0xe007f]; // ASCII-smuggling tag characters
const MONGOLIAN_VOWEL_SEPARATOR = 0x180e;
const HANGUL_CHOSEONG_FILLER = 0x115f;
const HANGUL_JUNGSEONG_FILLER = 0x1160;
const HANGUL_FILLER = 0x3164;
const INVISIBLE_MATH_OPERATORS = [0x2061, 0x2064]; // FUNCTION APPLICATION..INVISIBLE PLUS
const LINE_SEPARATOR = 0x2028;
const PARAGRAPH_SEPARATOR = 0x2029;
const SANITIZED_PATH_MAX_LENGTH = 500;

function inRange(code, [lo, hi]) {
  return code >= lo && code <= hi;
}


function sanitizePath(filePath) {
  let sanitized = '';
  for (const char of String(filePath || '')) {
    sanitized += isUnsafePathCodePoint(char.codePointAt(0)) ? ' ' : char;
  }
  return sanitized.trim().slice(0, SANITIZED_PATH_MAX_LENGTH);
}

// Control chars (including null), bidi overrides, separators, and the
// dangerous invisible characters defined by the constants above (mirroring
// scripts/ci/check-unicode-safety.js), so a denial message cannot carry
// content a human reviewer cannot see.
function isUnsafePathCodePoint(code) {
  return isAsciiControlCodePoint(code)
    || isBidiOverrideCodePoint(code)
    || code === LINE_SEPARATOR || code === PARAGRAPH_SEPARATOR
    || isDangerousInvisibleCodePoint(code);
}

function isAsciiControlCodePoint(code) {
  return code <= ASCII_CONTROL_MAX || code === ASCII_DELETE || inRange(code, C1_CONTROLS);
}

function isBidiOverrideCodePoint(code) {
  return inRange(code, BIDI_MARKS) || inRange(code, BIDI_EMBEDDINGS) || inRange(code, BIDI_ISOLATES);
}

function isDangerousInvisibleCodePoint(code) {
  return (
    inRange(code, ZERO_WIDTHS) ||
    code === WORD_JOINER ||
    code === BYTE_ORDER_MARK ||
    code === SOFT_HYPHEN ||
    inRange(code, VARIATION_SELECTORS) ||
    inRange(code, VARIATION_SUPPLEMENTS) ||
    inRange(code, TAG_BLOCK) ||
    code === MONGOLIAN_VOWEL_SEPARATOR ||
    code === HANGUL_CHOSEONG_FILLER ||
    code === HANGUL_JUNGSEONG_FILLER ||
    code === HANGUL_FILLER ||
    inRange(code, INVISIBLE_MATH_OPERATORS)
  );
}

function normalizeForMatch(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .toLowerCase();
}

function isReadOnlyGitIntrospection(command) {
  const trimmed = String(command || '').trim();
  if (!trimmed || /[\r\n;&|><`$()]/.test(trimmed)) return false;
  if (splitCommandSegments(trimmed).length !== 1) return false;
  const tokens = tokenizeAllowlistedShellWords(trimmed);
  if (!tokens || commandBasename(tokens[0]) !== 'git' || tokens.length < 2) return false;
  const check = READ_ONLY_GIT_SUBCOMMANDS.get(tokens[1].toLowerCase());
  return check ? check(tokens.slice(2)) : false;
}

const READ_ONLY_GIT_SHOW_REF = /^[a-zA-Z0-9._:/ -]+$/;
const READ_ONLY_GIT_DIFF_ARGS = new Set(['--name-only', '--name-status', '--cached', '--staged', '--stat']);

// Permits: git show <ref>, git show --stat, git show --name-only,
// git show <ref> --stat, git show <ref> --name-only
function isReadOnlyGitShow(args) {
  if (args.length === 1) {
    const arg = args[0];
    if (arg === '--stat' || arg === '--name-only') return true;
    return !arg.startsWith('--') && READ_ONLY_GIT_SHOW_REF.test(arg);
  }
  if (args.length === 2) {
    const [first, second] = args;
    return !first.startsWith('--') && READ_ONLY_GIT_SHOW_REF.test(first) && (second === '--stat' || second === '--name-only');
  }
  return false;
}

// Subcommand -> predicate over its arguments. Only these exact spellings are
// treated as read-only introspection that skips the shell gate.
const READ_ONLY_GIT_SUBCOMMANDS = new Map([
  ['status', args => args.every(arg => ['--porcelain', '--short', '--branch'].includes(arg))],
  // git diff without arguments is read-only introspection
  ['diff', args => args.length === 0 || (args.length <= 2 && args.every(arg => READ_ONLY_GIT_DIFF_ARGS.has(arg)))],
  ['log', args => args.every(arg => arg === '--oneline' || /^--max-count=\d+$/.test(arg))],
  ['show', isReadOnlyGitShow],
  ['branch', args => args.length === 1 && args[0] === '--show-current'],
  ['rev-parse', args => args.length === 2 && args[0] === '--abbrev-ref' && /^head$/i.test(args[1])]
]);

// --- Gate messages ---

// Closing line of every full fact-forcing denial. The gate never reads the
// assistant's text, so facts written before a denial, even in the message
// that sent the call, do not count. Saying so keeps agents from writing
// them once in advance and again after the denial (#4242).
const PRIOR_FACTS_NOTICE = 'Facts stated before this denial, including in the message that sent this call, are not counted. ';
const RETRY_LINE = PRIOR_FACTS_NOTICE + 'Present the facts in your reply now, then retry the same operation.';
const DESTRUCTIVE_RETRY_LINE = PRIOR_FACTS_NOTICE +
  'Present the facts in your reply now, then resend the identical command verbatim (any edit, added flag, chained command, or split path counts as a new attempt).';

/**
 * Batch-consistency note (#3136, #3936). A first-touch denial marks the
 * file checked so the retry passes. When the pending call's batch is found
 * in the transcript, the denial also locks the file for that batch, so the
 * later siblings are denied too (`locked`), but earlier allowed edits are
 * never rolled back. Otherwise
 * the hook cannot tell siblings from the retry, so the denial says out
 * loud that siblings may already have been applied.
 * see docs/gateguard/design-notes.md#same-batch-siblings
 */
function batchSiblingWarning(safePath, locked = false) {
  if (locked) {
    return (
      `Other edits to ${safePath} from this batch are denied too. Earlier edits may already have been applied. ` +
      'Re-read the file and resend every denied edit with the retry.'
    );
  }
  return (
    `If this call was sent in a parallel batch, other edits to ${safePath} from that batch ` +
    'may already have been applied. Re-read the file before building on them.'
  );
}

/** see docs/gateguard/design-notes.md#sibling-collapse */
function sameBatchSiblingGateMsg(filePath, gate) {
  return (
    `[Fact-Forcing Gate] The write of ${sanitizePath(gate.first)} in this same batch was denied at first touch, ` +
    `so the new file ${sanitizePath(filePath)} in the same directory is denied too. ` +
    'Present the facts that denial asked for, then resend every denied write from this batch.'
  );
}

function sameBatchGateMsg(filePath) {
  const safe = sanitizePath(filePath);
  return (
    `[Fact-Forcing Gate] An earlier edit to ${safe} in this same batch was denied at first touch, ` +
    `so this one is denied too. Earlier edits may already have been applied. ` +
    'Re-read the file, present the facts that denial asked for, then resend every denied edit to this file from this batch.'
  );
}

// see docs/gateguard/change-profile.md#external-contract-question
function questionOptions() {
  return { externalContract: ECC_ENABLE_VALUES.has(normalizeEnvValue(process.env.GATEGUARD_EXTERNAL_CONTRACT_QUESTION)) };
}

function firstTouchGateMsg(filePath, isWrite, cls, profile, locked = false) {
  const safe = sanitizePath(filePath);
  const questions = questionIdsFor(cls, isWrite, profile, questionOptions()).map(questionText);
  return [
    '[Fact-Forcing Gate]',
    '',
    `Before ${isWrite ? 'creating' : 'editing'} ${safe}, present these facts:`,
    '',
    ...questions.map((question, index) => `${index + 1}. ${question}`),
    '',
    batchSiblingWarning(safe, locked),
    '',
    RETRY_LINE
  ].join('\n');
}

/**
 * Condensed single-line denial used after the full-block budget is spent
 * (#2142). Carries the denial ordinal so consecutive denials differ
 * textually, and a one-line recovery hint instead of the multi-line block.
 */
function condensedGateMsg(action, filePath, ordinal, { cls = 'code', targetNote = '', profile = null, missNote = '', locked = false } = {}) {
  const safe = sanitizePath(filePath);
  const hint = condensedHintFor(cls, action === 'creation', profile, questionOptions());
  return (
    `[Fact-Forcing Gate] (denial #${ordinal} this session) First ${action} of ${safe}: ` +
    `${hint} ` +
    `${batchSiblingWarning(safe, locked)} ` +
    (missNote ? `${missNote} ` : '') +
    (targetNote ? `${targetNote} ` : '') +
    (showRecoveryHints()
      ? '(Use GATEGUARD_EXEMPT_GLOBS for path-scoped exemptions; GATEGUARD_FACT_FORCE_MAX_DENIALS caps denials per session; ECC_GATEGUARD=off disables this gate.)'
      : '')
  );
}

const SENSITIVE_TARGET_NOTE = 'Sensitive target: prior-search credit, sibling collapse, and the denial cap do not apply.';
const HARD_LINKED_TARGET_NOTE = 'Hard-linked target: prior-search credit, sibling collapse, and the denial cap do not apply.';

function withNoteBeforeRetry(message, note) {
  if (!note) return message;
  const at = message.lastIndexOf(RETRY_LINE);
  if (at < 0) return `${message}\n\n${note}`;
  return `${message.slice(0, at)}${note}\n\n${message.slice(at)}`;
}

function restrictedTargetNote(sensitive, linked) {
  if (sensitive) return SENSITIVE_TARGET_NOTE;
  return linked ? HARD_LINKED_TARGET_NOTE : '';
}

function denialReason(sensitive, linked, missNote, miss) {
  if (sensitive) return 'sensitive';
  if (linked) return 'hard-linked';
  return missNote ? `near-miss:${miss.reason}` : 'first-touch';
}

function firstTouchDenial(filePath, { isWrite, denials, cls, sensitive, linked = false, profile, miss, reason, locked = false }) {
  const targetNote = restrictedTargetNote(sensitive, linked);
  const missNote = targetNote ? '' : closestMissNote(miss);
  recordDecision('deny', reason || denialReason(sensitive, linked, missNote, miss), {
    target: filePath,
    cls,
    sensitive,
    profile,
    questions: questionIdsFor(cls, isWrite, profile, questionOptions())
  });
  if (denials > getFullDenialBudget()) {
    const action = isWrite ? 'creation' : 'edit';
    return denyResult(condensedGateMsg(action, filePath, denials, { cls, targetNote, profile, missNote, locked }), { includeRecoveryHint: false });
  }
  const message = withNoteBeforeRetry(firstTouchGateMsg(filePath, isWrite, cls, profile, locked), missNote);
  return denyResult(targetNote ? withNoteBeforeRetry(message, targetNote) : message, {
    narrowRecoveryHint: EDIT_WRITE_NARROW_RECOVERY_HINT
  });
}

function destructiveBashMsg() {
  return [
    '[Fact-Forcing Gate]',
    '',
    'Destructive command detected. Before running, present:',
    '',
    '1. List all files/data this command will modify or delete',
    '2. Write a one-line rollback procedure',
    "3. Quote the user's current instruction verbatim",
    '',
    DESTRUCTIVE_RETRY_LINE
  ].join('\n');
}

function routineShellMsg(toolName) {
  const shellName = toolName === 'PowerShell' ? 'PowerShell' : 'Bash';
  return [
    '[Fact-Forcing Gate]',
    '',
    `Before the first ${shellName} command this session, present these facts:`,
    '',
    '1. The current user request in one sentence',
    '2. What this specific command verifies or produces',
    '',
    RETRY_LINE
  ].join('\n');
}

function withRecoveryHint(message, hookIds = [EDIT_WRITE_HOOK_ID], narrowRecoveryHint = '') {
  if (!showRecoveryHints()) return message;
  const disableTargets = hookIds.map(hookId => `\`${hookId}\``).join(' or ');
  const recoveryLines = narrowRecoveryHint ? [narrowRecoveryHint, ''] : [];
  return [
    message,
    '',
    ...recoveryLines,
    `Recovery: if GateGuard is blocking setup or repair work, run this session with \`ECC_GATEGUARD=off\` or add ${disableTargets} to \`ECC_DISABLED_HOOKS\`.`
  ].join('\n');
}

function isSubagentInvocation(data) {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const candidates = [data.agent_id, data.agentId, data.parent_tool_use_id, data.parentToolUseId];

  return candidates.some(candidate => typeof candidate === 'string' && candidate.trim());
}

// --- Deny helper ---

function denyResult(reason, options = {}) {
  const includeRecoveryHint = options.includeRecoveryHint !== false;
  const hookIds = Array.isArray(options.hookIds) && options.hookIds.length > 0 ? options.hookIds : [EDIT_WRITE_HOOK_ID];
  const narrowRecoveryHint = typeof options.narrowRecoveryHint === 'string' ? options.narrowRecoveryHint : '';
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: includeRecoveryHint
          ? withRecoveryHint(reason, hookIds, narrowRecoveryHint)
          : reason
      }
    }),
    exitCode: 0
  };
}

const STATE_PERSISTENCE_WARNING = '[Fact-Forcing Gate] GateGuard state could not be persisted. Check GATEGUARD_STATE_DIR or filesystem permissions.';

function withPersistenceWarning(result, persisted) {
  return persisted ? result : { ...result, stderr: STATE_PERSISTENCE_WARNING };
}

function allowWithStateWarning() {
  recordDecision('pass', 'state-error');
  return { stderr: `${STATE_PERSISTENCE_WARNING} Allowing this operation to avoid a permanent retry loop.`, exitCode: 0 };
}

// --- Prior-search credit ---

const CREDIT_DETAIL_MAX_CHARS = 80;

function creditNote(match, filePath) {
  const chars = Array.from(sanitizePath(match.detail).replace(/\s+/g, ' '));
  const detail = chars.length > CREDIT_DETAIL_MAX_CHARS ? `${chars.slice(0, CREDIT_DETAIL_MAX_CHARS - 3).join('')}...` : chars.join('');
  const calls = `${match.callsAgo} tool call${match.callsAgo === 1 ? '' : 's'} ago`;
  return (
    `[Fact-Forcing Gate] Prior search seen in this turn (${match.name} ${detail}, ${calls}); ` +
    `first-touch check satisfied for ${sanitizePath(filePath)}.`
  );
}

// --- Closest search that did not count ---

const MISS_DETAIL_MAX_CHARS = 60;
const MISS_REASON_TEXT = Object.freeze({
  'same-batch': 'it was sent in the same batch as this call, so its result was not seen yet',
  lookup: 'it only looked this file up by its own name, so it found nothing that uses it',
  excluded: 'its filters exclude this file',
  'out-of-scope': 'its search path does not contain this file',
  'stdin-only': 'it searched piped input, not the tree',
  'not-a-search': 'only Glob, Grep, LS and shell search commands count',
  'generic-stem': 'this file name is too generic to match a search'
});

function closestMissNote(miss) {
  if (!miss || !Object.hasOwn(MISS_REASON_TEXT, miss.reason)) return '';
  const chars = Array.from(sanitizePath(miss.detail).replace(/\s+/g, ' ').trim());
  const detail = chars.length > MISS_DETAIL_MAX_CHARS ? `${chars.slice(0, MISS_DETAIL_MAX_CHARS - 3).join('')}...` : chars.join('');
  return `Closest search this turn did not count (${sanitizePath(miss.name)} ${detail}): ${MISS_REASON_TEXT[miss.reason]}.`;
}

function isMissingOnDisk(resolved) {
  try {
    fs.lstatSync(resolved);
    return false;
  } catch (error) {
    return Boolean(error) && error.code === 'ENOENT';
  }
}

function isNewFileTarget(filePath, data) {
  try {
    const target = resolveTargetPath(filePath, data);
    return Boolean(target) && isMissingOnDisk(target.resolved);
  } catch (_) {
    return false;
  }
}

function newFileGateKey(filePath, data, cls) {
  try {
    const dir = collapseGateDir(filePath, data, cls);
    return dir ? dirGateKey(cls, dir) : null;
  } catch (_) {
    return null;
  }
}

function trivialNote(filePath) {
  return (
    `[Fact-Forcing Gate] Comment or whitespace-only change to ${sanitizePath(filePath)}; no first-touch check needed. ` +
    'The next change to this file that alters code is still checked.'
  );
}

function siblingNote(gate) {
  return (
    `[Fact-Forcing Gate] Sibling of ${sanitizePath(gate.first)} (gated earlier at denial #${gate.ordinal} this session); ` +
    'proceeding without a repeat denial.'
  );
}

// --- Allowance eligibility ---
// see docs/gateguard/design-notes.md#hard-linked-targets

function allowanceFacts(filePath, data) {
  const sensitive = isSensitiveTargetFor(filePath, data);
  const linked = !sensitive && isHardLinkedTargetFor(filePath, data);
  return { sensitive, linked, restricted: sensitive || linked };
}

// --- Subagents ---
// see docs/gateguard/design-notes.md#subagents

function subagentGateKey(fileKey) {
  return `__subagent__${crypto.createHash('sha256').update(fileKey).digest('hex').slice(0, 16)}`;
}

function subagentRestrictedDenial(filePath, data, isWrite) {
  const { sensitive, linked, restricted } = allowanceFacts(filePath, data);
  if (!restricted) return null;
  const fileKey = canonicalPathKey(filePath, data);
  const subKey = subagentGateKey(fileKey);
  if (isChecked([fileKey, filePath, subKey])) return null;
  const cls = classifyTargetFor(filePath, data);
  const { ok, denials } = markCheckedAndCountDenial(subKey, { cls });
  if (!ok) return allowWithStateWarning();
  const reason = sensitive ? 'subagent-sensitive' : 'subagent-hard-linked';
  return firstTouchDenial(filePath, { isWrite, denials, cls, sensitive, linked, profile: null, miss: null, reason });
}

// --- Change profile ---
// see docs/gateguard/change-profile.md#file-context

const MAX_CONTEXT_FILE_BYTES = 1024 * 1024;

function readTargetText(filePath, data) {
  let fd = null;
  try {
    const target = resolveTargetPath(filePath, data);
    if (!target) return null;
    fd = fs.openSync(target.resolved, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONTEXT_FILE_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < buffer.length) {
      const n = fs.readSync(fd, buffer, read, buffer.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.toString('utf8', 0, read).replace(/\r\n/g, '\n');
  } catch (_) {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* ignore */
      }
    }
  }
}

function changeProfileFor(toolName, filePath, edits, content, data) {
  const tool = toolName === 'Write' ? 'Write' : 'Edit';
  const fileText = tool === 'Edit' ? readTargetText(filePath, data) : null;
  return profileChange({ filePath, tool, edits, content, fileText });
}

// see docs/gateguard/design-notes.md#multiedit-paths
function multiEditEntries(toolInput) {
  const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [];
  const shared = typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
  return edits.map(edit => (edit && typeof edit === 'object' && !edit.file_path && shared ? { ...edit, file_path: shared } : edit));
}

function entriesFor(edits, fileKey, data) {
  return edits.filter(edit => edit && typeof edit.file_path === 'string' && canonicalPathKey(edit.file_path, data) === fileKey);
}

// --- Metrics ---
// see docs/gateguard/design-notes.md#metrics

let pendingMetrics = null;

function isMetricsEnabled() {
  return ECC_ENABLE_VALUES.has(normalizeEnvValue(process.env.GATEGUARD_METRICS));
}

function recordDecision(decision, reason, fields = {}) {
  if (!pendingMetrics) return;
  if (fields.key !== undefined) {
    if (pendingMetrics.keys.has(fields.key)) return;
    pendingMetrics.keys.add(fields.key);
  }
  pendingMetrics.entries.push({ ...fields, decision, reason });
}

function targetFacts(entry, data) {
  if (!entry.target) {
    return { cls: entry.cls === undefined ? null : entry.cls, sensitive: entry.sensitive === true };
  }
  try {
    return {
      cls: entry.cls === undefined ? classifyTargetFor(entry.target, data) : entry.cls,
      sensitive: entry.sensitive === undefined ? isSensitiveTargetFor(entry.target, data) : entry.sensitive
    };
  } catch (_) {
    return { cls: null, sensitive: false };
  }
}

function flushMetrics() {
  const batch = pendingMetrics;
  pendingMetrics = null;
  if (!batch || batch.entries.length === 0) return;
  try {
    const now = Date.now();
    const events = batch.entries.map(entry =>
      metricsEvent({
        sessionKey: activeSessionKey,
        tool: batch.tool,
        ...targetFacts(entry, batch.data),
        decision: entry.decision,
        reason: entry.reason,
        questions: entry.questions,
        profile: entry.profile,
        now
      })
    );
    appendMetrics(STATE_DIR, events);
  } catch (_) {
    /* ignore */
  }
}

function exemptReason(filePath, data) {
  if (!filePath) return 'no-path';
  // .claude/settings*.json holds the switches for GateGuard and the other
  // hooks, so a first-touch edit there must go through the same gate as any
  // other new target. Exempting it let an agent disable the guard (#3845).
  return isExemptPath(filePath, data) ? 'exempt-glob' : '';
}

// --- Core logic (exported for run-with-flags.js) ---

function run(rawInput) {
  pendingMetrics = null;
  try {
    return gate(rawInput);
  } finally {
    flushMetrics();
  }
}


function gate(rawInput) {
  let data;
  try {
    data = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  } catch (_) {
    return rawInput; // allow on parse error
  }

  if (isGateGuardDisabled()) {
    return rawInput;
  }

  activeStateFile = null;
  getStateFile(data);

  const rawToolName = data.tool_name || '';
  const toolInput = data.tool_input || {};
  const toolName = TOOL_MAP[rawToolName.toLowerCase()] || rawToolName;
  if (isMetricsEnabled()) {
    pendingMetrics = { tool: toolName, data, entries: [], keys: new Set() };
  }
  let turnScanner = null;
  const ctx = {
    rawInput,
    data,
    toolInput,
    toolName,
    inSubagent: isSubagentInvocation(data),
    getTurnScan: () => (turnScanner || (turnScanner = createTurnScanner(data)))()
  };

  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') return gateSingleEdit(ctx);
  if (toolName === 'MultiEdit') return gateMultiEdit(ctx);
  if (toolName === 'Bash' || toolName === 'PowerShell') return gateShell(ctx);
  return rawInput; // allow
}

// Normalize: case-insensitive matching via lookup map
const TOOL_MAP = { edit: 'Edit', write: 'Write', multiedit: 'MultiEdit', notebookedit: 'NotebookEdit', bash: 'Bash', powershell: 'PowerShell' };

// --- Edit / Write / NotebookEdit ---

function gateSingleEdit(ctx) {
  const { toolName, toolInput, data, rawInput, inSubagent } = ctx;
  const filePath = (toolName === 'NotebookEdit' ? toolInput.notebook_path : toolInput.file_path) || '';
  const exempt = exemptReason(filePath, data);
  if (exempt) {
    recordDecision('pass-exempt', exempt, { target: filePath });
    return rawInput; // allow
  }

  if (inSubagent) {
    const denial = subagentRestrictedDenial(filePath, data, toolName === 'Write');
    if (!denial) recordDecision('pass-subagent', 'subagent', { target: filePath });
    return denial || rawInput;
  }

  const fileKey = canonicalPathKey(filePath, data);
  if (!isChecked([fileKey, filePath])) return firstTouchSingleEdit(ctx, filePath, fileKey);

  const { denial, persisted } = sameBatchDenial(ctx, filePath, fileKey);
  if (denial) return withPersistenceWarning(denial, persisted);
  if (!persisted) return allowWithStateWarning();

  recordDecision('pass-checked', 'checked', { target: filePath });
  return rawInput; // allow
}

// --- Same-batch siblings ---
// see docs/gateguard/design-notes.md#same-batch-siblings

/** The pending call as a denial records it; null when it could not be told apart later. */
function pendingDeniedCall(ctx) {
  const denied = turnScan().deniedCallFor(ctx.getTurnScan(), ctx.data);
  // Ids the state file would drop on read are not recorded, so no denial promises a lock it cannot keep.
  return isDeniedCall(denied) ? denied : null;
}

/** Positive evidence ending inference, rather than absence caused by a clipped tail. */
function inferenceEnded(scan, denied) {
  if (!denied.turn || !scan || !(scan.resultIds instanceof Set) || !(scan.batchIds instanceof Map) || currentTurnId(scan) !== denied.turn) return false;
  if (scan.resultIds.has(denied.call)) return true;
  const newest = scan.newestMessageId;
  const previous = denied.batch || scan.batchIds.get(denied.call) || denied.seen;
  return typeof newest === 'string' && newest !== '' && newest !== previous;
}

/** Batch membership and whether observed settlement could be persisted. */
function inDeniedBatch(ctx, denied) {
  if (!isDeniedCall(denied)) return { sameBatch: false, persisted: true };
  const scan = ctx.getTurnScan();
  const located = scan && scan.batchIds instanceof Map ? scan.batchIds.get(denied.call) : null;
  const batch = denied.batch || (typeof located === 'string' && located.length <= 128 && located ? located : undefined);
  const ended = denied.inference_ended === true || inferenceEnded(scan, denied);
  const enriched = { ...denied, ...(batch ? { batch } : {}), ...(ended ? { inference_ended: true } : {}) };
  let persisted = true;
  if (batch !== denied.batch || (ended && denied.inference_ended !== true)) {
    const state = loadState();
    const enrich = entries => Object.fromEntries(Object.entries(entries).map(([key, entry]) => [
      key, entry.call === denied.call && entry.turn === denied.turn
        ? { ...entry, ...(batch ? { batch } : {}), ...(ended ? { inference_ended: true } : {}) }
        : entry
    ]));
    const next = { ...state, batch_locks: enrich(getBatchLocks(state)), dir_gates: enrich(getDirGates(state)) };
    persisted = saveState(next) || saveState(next);
  }
  return { sameBatch: turnScan().isSameBatchAsDenied(scan, ctx.data, enriched), persisted };
}

/** Deny a checked file's edit when it comes from the batch whose first touch was denied. */
function sameBatchDenial(ctx, filePath, fileKey) {
  const locks = getBatchLocks(loadState());
  if (!Object.hasOwn(locks, fileKey)) return { denial: null, persisted: true };
  const { sameBatch, persisted } = inDeniedBatch(ctx, locks[fileKey]);
  if (!sameBatch) return { denial: null, persisted };
  recordDecision('batch-deny', 'same-batch', { target: filePath, key: fileKey });
  return { denial: denyResult(sameBatchGateMsg(filePath), { includeRecoveryHint: false }), persisted };
}

function singleEditProfile(ctx, filePath, cls, restricted) {
  const { toolName, toolInput, data } = ctx;
  if (restricted || toolName === 'NotebookEdit' || !needsProfile(toolName, cls)) return null;
  return changeProfileFor(toolName, filePath, [toolInput], toolInput.content, data);
}

// see docs/gateguard/design-notes.md#sibling-collapse
function newFileCollapse(ctx, filePath, cls, isNewFile, restricted) {
  if (!isNewFile || restricted) return { sibling: null, dirGate: undefined };
  const turnId = currentTurnId(ctx.getTurnScan());
  const collapsible = turnId !== null || !transcriptPathFor(ctx.data);
  const gateKey = collapsible ? newFileGateKey(filePath, ctx.data, cls) : null;
  const sibling = gateKey ? findSiblingGate(gateKey, turnId) : null;
  const dirGate = gateKey ? { key: gateKey, turn: turnId, first: sanitizePath(filePath) } : undefined;
  return { sibling, dirGate };
}

function firstTouchSingleEdit(ctx, filePath, fileKey) {
  const { toolName, data, rawInput, getTurnScan } = ctx;
  const isNewFile = toolName === 'Write' && isNewFileTarget(filePath, data);
  const cls = classifyTargetFor(filePath, data);
  // see docs/gateguard/design-notes.md#sensitive-targets
  const { sensitive, linked, restricted } = allowanceFacts(filePath, data);
  const credit = restricted ? null : findCreditingSearch(getTurnScan(), filePath, isNewFile, data);
  if (credit) {
    if (!markCheckedAndCountCredit(fileKey, cls)) {
      return allowWithStateWarning();
    }
    recordDecision('credit', 'prior-search', { target: filePath, cls, sensitive });
    return { additionalContext: creditNote(credit, filePath), exitCode: 0 };
  }
  const profile = singleEditProfile(ctx, filePath, cls, restricted);
  if (toolName === 'Edit' && isTrivialChange(cls, restricted, profile)) {
    if (!countTrivialAllow()) {
      return allowWithStateWarning();
    }
    recordDecision('trivial', 'comment-whitespace', { target: filePath, cls, sensitive, profile });
    return { additionalContext: trivialNote(filePath), exitCode: 0 };
  }
  const { sibling, dirGate } = newFileCollapse(ctx, filePath, cls, isNewFile, restricted);
  const siblingBatch = sibling ? inDeniedBatch(ctx, sibling) : { sameBatch: false, persisted: true };
  if (siblingBatch.sameBatch) {
    // The gate was opened by a denial in this call's own batch, which the model
    // has not read yet. Nothing is marked checked: the resend collapses.
    recordDecision('batch-deny', 'same-batch-dir', { target: filePath, cls, sensitive, profile });
    return withPersistenceWarning(denyResult(sameBatchSiblingGateMsg(filePath, sibling), { includeRecoveryHint: false }), siblingBatch.persisted);
  }
  if (!siblingBatch.persisted) return allowWithStateWarning();
  if (sibling) {
    if (!markCheckedAndCountSibling(fileKey)) {
      return allowWithStateWarning();
    }
    recordDecision('sibling', 'same-turn-dir', { target: filePath, cls, sensitive, profile });
    return { additionalContext: siblingNote(sibling), exitCode: 0 };
  }
  const cap = restricted ? Number.POSITIVE_INFINITY : getMaxDenialBudget();
  const denied = pendingDeniedCall(ctx);
  const { ok, denials } = markCheckedAndCountDenial(fileKey, { cls, dirGate, denied, cap });
  if (!ok) {
    return allowWithStateWarning();
  }
  if (denials === null) {
    // see docs/gateguard/design-notes.md#denial-cap
    recordDecision('cap', 'max-denials', { target: filePath, cls, sensitive, profile });
    return rawInput;
  }
  const miss = restricted ? null : findClosestMiss(getTurnScan(), filePath, isNewFile, data);
  return firstTouchDenial(filePath, { isWrite: toolName === 'Write', denials, cls, sensitive, linked, profile, miss, locked: denied !== null });
}

// --- MultiEdit ---

function gateMultiEdit(ctx) {
  const { toolInput, data, rawInput, inSubagent } = ctx;
  const edits = multiEditEntries(toolInput);
  if (inSubagent) return gateMultiEditSubagent(edits, data, rawInput);

  const batch = { notes: [], trivialKeys: new Set() };
  let persisted = true;
  for (const edit of edits) {
    const filePath = (edit && edit.file_path) || '';
    const exempt = exemptReason(filePath, data);
    if (exempt) {
      recordDecision('pass-exempt', exempt, { target: filePath, key: `exempt:${filePath}` });
      continue;
    }
    const fileKey = canonicalPathKey(filePath, data);
    if (batch.trivialKeys.has(fileKey)) continue;
    if (isChecked([fileKey, filePath])) {
      const checked = sameBatchDenial(ctx, filePath, fileKey);
      persisted = persisted && checked.persisted;
      if (checked.denial) return withPersistenceWarning(checked.denial, persisted);
      recordDecision('pass-checked', 'checked', { target: filePath, key: fileKey });
      continue;
    }
    const result = firstTouchMultiEdit(ctx, edits, filePath, fileKey, batch);
    if (result) return withPersistenceWarning(result, persisted);
  }
  if (batch.notes.length > 0) {
    return withPersistenceWarning({ additionalContext: batch.notes, exitCode: 0 }, persisted);
  }
  return persisted ? rawInput : allowWithStateWarning(); // allow
}

function gateMultiEditSubagent(edits, data, rawInput) {
  for (const edit of edits) {
    const filePath = (edit && edit.file_path) || '';
    if (!filePath || isExemptPath(filePath, data)) continue;
    const denial = subagentRestrictedDenial(filePath, data, false);
    if (denial) return denial;
  }
  recordDecision('pass-subagent', 'subagent');
  return rawInput;
}

// Returns a gate result to stop on, or null when the batch loop should move
// to the next edit. `batch` collects notes and trivially allowed file keys.
function firstTouchMultiEdit(ctx, edits, filePath, fileKey, batch) {
  const { data, getTurnScan } = ctx;
  const cls = classifyTargetFor(filePath, data);
  const { sensitive, linked, restricted } = allowanceFacts(filePath, data);
  const credit = restricted ? null : findCreditingSearch(getTurnScan(), filePath, false, data);
  if (credit) {
    if (!markCheckedAndCountCredit(fileKey, cls)) {
      return allowWithStateWarning();
    }
    recordDecision('credit', 'prior-search', { target: filePath, cls, sensitive, key: fileKey });
    batch.notes.push(creditNote(credit, filePath));
    return null;
  }
  const profile = restricted || !needsProfile('MultiEdit', cls)
    ? null
    : changeProfileFor('Edit', filePath, entriesFor(edits, fileKey, data), undefined, data);
  if (isTrivialChange(cls, restricted, profile)) {
    if (!countTrivialAllow()) {
      return allowWithStateWarning();
    }
    batch.trivialKeys.add(fileKey);
    recordDecision('trivial', 'comment-whitespace', { target: filePath, cls, sensitive, profile, key: fileKey });
    batch.notes.push(trivialNote(filePath));
    return null;
  }
  const cap = restricted ? Number.POSITIVE_INFINITY : getMaxDenialBudget();
  const denied = pendingDeniedCall(ctx);
  const { ok, denials } = markCheckedAndCountDenial(fileKey, { cls, denied, cap });
  if (!ok) {
    return allowWithStateWarning();
  }
  if (denials === null) {
    // see docs/gateguard/design-notes.md#denial-cap
    recordDecision('cap', 'max-denials', { target: filePath, cls, sensitive, profile, key: fileKey });
    return null;
  }
  const miss = restricted ? null : findClosestMiss(getTurnScan(), filePath, false, data);
  return firstTouchDenial(filePath, { isWrite: false, denials, cls, sensitive, linked, profile, miss, locked: denied !== null });
}

// --- Bash / PowerShell ---

function gateShell(ctx) {
  const { toolName, toolInput, rawInput } = ctx;
  const command = toolInput.command || '';
  if (isReadOnlyGitIntrospection(command)) {
    recordDecision('pass', 'readonly-git');
    return rawInput;
  }

  if (classifyDestructiveCommand(toolName, command).length > 0) return gateDestructiveShell(command, rawInput);

  // Operator opt-out: skip the routine shell gate entirely. The destructive
  // gate above still fires. This is the documented escape hatch for hosts
  // (Cursor, OpenCode, etc.) where the once-per-session routine gate is
  // friction without signal.
  if (isRoutineBashGateDisabled()) {
    recordDecision('pass-exempt', 'routine-disabled');
    return rawInput; // routine gate opted out via env
  }

  if (!isChecked(ROUTINE_BASH_SESSION_KEY)) return gateRoutineShell(toolName, command, rawInput);

  recordDecision('pass-checked', 'routine-checked');
  return rawInput; // allow
}

// Gate destructive commands on first attempt; allow retry after facts presented
function gateDestructiveShell(command, rawInput) {
  const key = '__destructive__' + crypto.createHash('sha256').update(command).digest('hex').slice(0, 16);
  if (isChecked(key)) {
    recordDecision('pass-checked', 'destructive-retry');
    return rawInput; // allow retry after facts presented
  }
  if (!markChecked(key)) {
    return allowWithStateWarning();
  }
  recordDecision('destructive-deny', 'destructive');
  return denyResult(destructiveBashMsg(), { includeRecoveryHint: false });
}

function gateRoutineShell(toolName, command, rawInput) {
  if (isReadOnlyShellCommand(toolName, command)) {
    if (!countRoutineReadonlyPass()) {
      return allowWithStateWarning();
    }
    recordDecision('routine-readonly', 'readonly');
    return rawInput;
  }
  if (!markChecked(ROUTINE_BASH_SESSION_KEY)) {
    return allowWithStateWarning();
  }
  recordDecision('routine-deny', 'first-command');
  const hookId = toolName === 'PowerShell' ? POWERSHELL_HOOK_ID : BASH_HOOK_ID;
  const narrowRecoveryHint = toolName === 'PowerShell'
    ? ROUTINE_POWERSHELL_NARROW_RECOVERY_HINT
    : ROUTINE_BASH_NARROW_RECOVERY_HINT;
  return denyResult(routineShellMsg(toolName), {
    hookIds: [hookId],
    narrowRecoveryHint
  });
}

module.exports = {
  run,
  classifyDestructiveCommand,
  findCreditingSearch,
  findClosestMiss,
  get classifyTarget() {
    return targetClass().classifyTarget;
  },
  get classifyTargetFor() {
    return targetClass().classifyTargetFor;
  },
  get isReadOnlyShellCommand() {
    return readOnlyShell().isReadOnlyShellCommand;
  },
  get scanCurrentTurn() {
    return turnScan().scanCurrentTurn;
  }
};
