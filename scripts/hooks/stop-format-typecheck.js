#!/usr/bin/env node
/**
 * Stop Hook: Batch format and typecheck all JS/TS files edited this response
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Reads the accumulator written by post-edit-accumulator.js and processes all
 * edited files in one pass: groups files by project root for a single formatter
 * invocation per root, and groups .ts/.tsx/.mts/.cts files by tsconfig dir for a single
 * tsc --noEmit per tsconfig. The accumulator is cleared on read so repeated
 * Stop calls do not double-process files.
 *
 * Per-batch timeout is proportional to the number of batches so the total
 * never exceeds the Stop hook budget (90 s reserved for overhead).
 */

'use strict';

const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { findProjectRoot, detectFormatter, resolveFormatterBin } = require('../lib/resolve-formatter');
const { resolveHookSessionId } = require('../lib/hook-session');
const { getLinterInvocation } = require('./pre-bash-commit-quality');

const MAX_STDIN = 1024 * 1024;
const MAX_DIAGNOSTICS = 10;
const MAX_STOP_REASON_LENGTH = 4_000;
// Ends text the hook had to cut, so the agent does not take it for the whole.
const TRUNCATED_MARK = ' [truncated]';
// tsc prints every error in the project, not only the edited files'. Past
// Node's 1 MiB default the compiler is killed with ENOBUFS and the edited
// files' errors are lost with the rest.
const TSC_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
// Total ms budget reserved for all batches (leaves headroom below the 300s Stop timeout)
const DEFAULT_TOTAL_BUDGET_MS = 270_000;
const MAX_TOTAL_BUDGET_MS = 270_000;

function getTotalBudgetMs(env = process.env) {
  const raw = String(env.ECC_STOP_FORMAT_TYPECHECK_BUDGET_MS || '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_TOTAL_BUDGET_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, MAX_TOTAL_BUDGET_MS)
    : DEFAULT_TOTAL_BUDGET_MS;
}

function getPerBatchBudgetMs(totalBudgetMs, totalBatches) {
  return totalBatches > 0
    ? Math.max(1, Math.floor(totalBudgetMs / totalBatches))
    : 60_000;
}

/** Parse the accumulator text into a deduplicated array of file paths. */
function parseAccumulator(raw) {
  return [...new Set(raw.split('\n').map(l => l.trim()).filter(Boolean))];
}

/**
 * Is this file part of an installed plugin or marketplace clone?
 *
 * Those trees are third-party checkouts we merely read. Formatting them writes
 * to code the user does not own, and when a repo's committed code has drifted
 * from its own formatter config the rewrite is large: an unrelated bugfix ends
 * up carrying hundreds of reformatted lines it never touched, which is enough
 * to sink the contribution it was meant to support.
 *
 * Checks both a project-local install root and the user-level one, mirroring
 * the lookup in scripts/harness-audit.js.
 */
function isPluginClonePath(filePath, cwd = process.cwd(), homeDir = os.homedir()) {
  const resolved = path.resolve(filePath);
  const roots = [path.join(cwd, '.claude', 'plugins')];
  if (homeDir) roots.push(path.join(homeDir, '.claude', 'plugins'));

  return roots.some(root => {
    const rel = path.relative(root, resolved);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

function getAccumFile(rawSessionId) {
  const raw =
    rawSessionId ||
    crypto.createHash('sha1').update(process.cwd()).digest('hex').slice(0, 12);
  const sessionId = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return path.join(os.tmpdir(), `ecc-edited-${sessionId}.txt`);
}

function formatBatch(projectRoot, files, timeoutMs) {
  const formatter = detectFormatter(projectRoot);
  if (!formatter) return;

  const resolved = resolveFormatterBin(projectRoot, formatter);
  if (!resolved) return;

  const existingFiles = files.filter(f => fs.existsSync(f));
  if (existingFiles.length === 0) return;

  const fileArgs =
    formatter === 'biome'
      ? [...resolved.prefix, 'check', '--write', ...existingFiles]
      : [...resolved.prefix, '--write', ...existingFiles];

  try {
    if (process.platform === 'win32' && resolved.bin.endsWith('.cmd')) {
      // cmd.exe runs the .cmd shim but never parses the paths: they travel as
      // environment values (the quality-gate.js runner), so a batch with a space
      // or a route group such as app\(marketing)\page.tsx is still formatted.
      // The platform is passed so this module's process decides (tests swap it).
      const invocation = getLinterInvocation(resolved.bin, fileArgs, process.platform);
      const result = spawnSync(invocation.command, invocation.args, {
        ...invocation.options, cwd: projectRoot, timeout: timeoutMs, shell: false
      });
      if (result.error) throw result.error;
    } else {
      execFileSync(resolved.bin, fileArgs, { cwd: projectRoot, stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs });
    }
  } catch {
    // Formatter not installed or failed — non-blocking
  }
}

function findTsConfigDir(filePath) {
  let dir = path.dirname(filePath);
  const fsRoot = path.parse(dir).root;
  let depth = 0;
  while (dir !== fsRoot && depth < 20) {
    if (fs.existsSync(path.join(dir, 'tsconfig.json'))) return dir;
    dir = path.dirname(dir);
    depth++;
  }
  return null;
}

// tsc --pretty false starts each diagnostic with the file it is about:
// `src/a.ts(1,14): error TS2322: ...`. Compare that path instead of looking for
// the edited path anywhere in the line, which let a root `index.ts` claim the
// errors of `src/index.ts`, and `src/utils.ts` those of `web/src/utils.ts`.
function diagnosticFile(line) {
  const location = /^(.+?)\(\d+,\d+\): /.exec(line);
  return location ? location[1].replace(/\\/g, '/') : null;
}

function diagnosticMatchesFile(line, paths) {
  const file = diagnosticFile(line);
  if (file === null) return false;
  for (const candidate of paths) {
    if (file === candidate.replace(/\\/g, '/')) return true;
  }
  return false;
}

function typecheckBatch(tsConfigDir, editedFiles, timeoutMs) {
  const isWin = process.platform === 'win32';
  const npxBin = isWin ? 'npx.cmd' : 'npx';
  // Without --no-install and with no TypeScript installed, npx downloads and runs
  // the npm package named `tsc`, which is not the compiler.
  const args = ['--no-install', 'tsc', '--noEmit', '--pretty', 'false'];
  const result = spawnSync(npxBin, args, {
    cwd: tsConfigDir,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: TSC_MAX_BUFFER_BYTES,
    shell: isWin,
  });

  // Only a completed compiler failure can produce actionable diagnostics, with
  // one exception: output past the buffer means Node stopped tsc while it was
  // still printing errors, and the ones it printed before that still count.
  const overflowed = result.error?.code === 'ENOBUFS';
  if (result.error || result.signal || !Number.isInteger(result.status)) {
    const detail = result.error
      ? result.error.code || result.error.message
      : result.signal || 'missing exit status';
    process.stderr.write(`[Hook] TypeScript check could not complete in ${tsConfigDir}: ${detail}\n`);
    if (!overflowed) return [];
  } else if (result.status <= 0) {
    return [];
  } else if (![result.stdout, result.stderr].some(output => /error TS\d+:/.test(output))) {
    // tsc prints a code with every error. Without one, npx found no TypeScript,
    // or ran the wrong `tsc` from its cache.
    process.stderr.write(`[Hook] TypeScript check could not complete in ${tsConfigDir}: is TypeScript installed?\n`);
    return [];
  }

  const isTscError = line => /^.+?\(\d+,\d+\): error TS\d+:\s+\S/.test(line);
  const lines = [result.stdout, result.stderr]
    .filter(stream => typeof stream === 'string')
    .flatMap(stream => {
      const streamLines = stream.split(/\r\n?|[\n\u2028\u2029]/);
      // After an overflow, the text past the last line break is the line tsc
      // was printing when Node stopped it, so an error there is cut short.
      const complete = overflowed ? streamLines.slice(0, -1) : streamLines;
      const cutOff = overflowed ? streamLines[streamLines.length - 1] : '';
      const errors = complete.filter(isTscError);
      return isTscError(cutOff) ? [...errors, cutOff + TRUNCATED_MARK] : errors;
    });

  // Read the file each diagnostic names once, keeping the positions of the
  // first MAX_DIAGNOSTICS per file. Matching every line against every edited
  // file instead takes seconds once the output can run to 64 MiB.
  const firstLinesByFile = new Map();
  lines.forEach((line, index) => {
    const file = diagnosticFile(line);
    const found = firstLinesByFile.get(file) || [];
    if (file !== null && found.length < MAX_DIAGNOSTICS) firstLinesByFile.set(file, [...found, index]);
  });

  let diagnostics = [];
  for (const filePath of editedFiles) {
    const relPath = path.relative(tsConfigDir, filePath);
    const names = new Set([filePath, relPath].map(name => name.replace(/\\/g, '/')));
    // A diagnostic can name the file by either path; keep the output's order.
    const relevantLines = [...names]
      .flatMap(name => firstLinesByFile.get(name) || [])
      .sort((a, b) => a - b)
      .slice(0, MAX_DIAGNOSTICS)
      .map(index => lines[index]);
    if (relevantLines.length > 0) {
      process.stderr.write(`[Hook] TypeScript errors in ${path.basename(filePath)}:\n`);
      relevantLines.forEach(line => process.stderr.write(line + '\n'));
      const qualified = relevantLines.map(line => line.replace(/^.+?(?=\(\d+,\d+\): )/, () => filePath));
      diagnostics = diagnostics.concat(qualified).slice(0, MAX_DIAGNOSTICS);
    }
  }
  return diagnostics;
}

function main(sessionId) {
  const accumFile = getAccumFile(sessionId);

  let raw;
  try {
    raw = fs.readFileSync(accumFile, 'utf8');
    fs.unlinkSync(accumFile);
  } catch (err) {
    if (err.code !== 'ENOENT') process.stderr.write('[Hook] Could not consume the edit accumulator\n');
    return;
  }

  const files = parseAccumulator(raw);
  if (files.length === 0) return;

  const byProjectRoot = new Map();
  for (const filePath of files) {
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(filePath)) continue;
    if (isPluginClonePath(filePath)) continue;
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) continue;
    const root = findProjectRoot(path.dirname(resolved));
    if (!byProjectRoot.has(root)) byProjectRoot.set(root, []);
    byProjectRoot.get(root).push(resolved);
  }

  const byTsConfigDir = new Map();
  for (const filePath of files) {
    if (!/\.(?:[cm]?ts|tsx)$/.test(filePath)) continue;
    if (isPluginClonePath(filePath)) continue;
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) continue;
    const tsDir = findTsConfigDir(resolved);
    if (!tsDir) continue;
    if (!byTsConfigDir.has(tsDir)) byTsConfigDir.set(tsDir, []);
    byTsConfigDir.get(tsDir).push(resolved);
  }

  // Distribute the budget evenly across all batches so the cumulative total
  // stays within the Stop hook wall-clock limit even in large monorepos.
  const totalBatches = byProjectRoot.size + byTsConfigDir.size;
  const totalBudgetMs = getTotalBudgetMs();
  const perBatchMs = getPerBatchBudgetMs(totalBudgetMs, totalBatches);

  for (const [root, batch] of byProjectRoot) formatBatch(root, batch, perBatchMs);
  let diagnostics = [];
  for (const [tsDir, batch] of byTsConfigDir) {
    diagnostics = diagnostics.concat(typecheckBatch(tsDir, batch, perBatchMs)).slice(0, MAX_DIAGNOSTICS);
  }
  return diagnostics;
}

/**
 * Exported so run-with-flags.js uses require() instead of spawnSync,
 * letting the 300s hooks.json timeout govern the full batch.
 *
 * @param {string} rawInput - Raw JSON string from stdin (Stop event payload)
 * @returns {string} Stop decision for edited-file errors, otherwise the original input
 */
function run(rawInput) {
  try {
    const diagnostics = main(resolveHookSessionId(rawInput));
    if (diagnostics && diagnostics.length) {
      const event = JSON.parse(rawInput);
      const active = event?.stop_hook_active;
      if (event?.hook_event_name === 'Stop' && (active === false || active === undefined)) {
        const guidance = process.env.ECC_STOP_BUILD_FIX === '1'
          ? 'Use the /build-fix workflow for one repair attempt limited to the reported edited files. ' +
            'Re-run the project typecheck. Report remaining errors if the fix fails or requires broader changes.\n\n'
          : '';
        let reason = guidance + diagnostics.join('\n');
        if (reason.length > MAX_STOP_REASON_LENGTH) {
          let cut = MAX_STOP_REASON_LENGTH - TRUNCATED_MARK.length;
          // A character outside the BMP takes two UTF-16 units. Cutting between
          // them would leave a lone high surrogate before the mark.
          const last = reason.charCodeAt(cut - 1);
          if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
          reason = reason.slice(0, cut) + TRUNCATED_MARK;
        }
        return JSON.stringify({ decision: 'block', reason });
      }
    }
  } catch (err) {
    process.stderr.write(`[Hook] stop-format-typecheck error: ${err.message}\n`);
  }
  return rawInput;
}

if (require.main === module) {
  let stdinData = '';
  let truncated = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (stdinData.length < MAX_STDIN) {
      const remaining = MAX_STDIN - stdinData.length;
      stdinData += chunk.substring(0, remaining);
      if (chunk.length > remaining) truncated = true;
    } else {
      truncated = true;
    }
  });
  process.stdin.on('end', () => {
    const output = run(stdinData);
    // Never echo truncated stdin (invalid JSON would be reported as a Stop
    // hook failure, #2090); flush stdout before exiting so large payloads
    // are not cut at the pipe buffer.
    if (truncated) {
      process.stderr.write('[Hook] stop-format-typecheck: stdin exceeded 1MB; suppressing pass-through (fail-open)\n');
      process.exit(0);
    }
    if (!output) {
      process.exit(0);
    }
    process.stdout.write(output, () => process.exit(0));
  });
}

module.exports = {
  diagnosticMatchesFile,
  run,
  parseAccumulator,
  isPluginClonePath,
  getTotalBudgetMs,
  getPerBatchBudgetMs,
};
