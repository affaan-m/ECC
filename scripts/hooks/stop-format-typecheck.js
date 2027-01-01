#!/usr/bin/env node
/**
 * Stop Hook: Batch format and typecheck all JS/TS files edited this response
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Reads the accumulator written by post-edit-accumulator.js and processes all
 * edited files in one pass: groups files by project root for a single formatter
 * invocation per root, and groups .ts/.tsx/.mts/.cts files by tsconfig dir for a single
 * tsc --noEmit per tsconfig, or one per config it references if it lists no files
 * itself. The accumulator is cleared on read so repeated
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
const { parseJsoncConfig } = require('../lib/install/hook-consent');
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

// A `composite` project writes a .tsbuildinfo file even with --noEmit, by default
// next to its config. Turn that off, and the options that are only valid with it.
const NO_BUILD_INFO_ARGS = [
  '--composite', 'false', '--incremental', 'false', '--tsBuildInfoFile', 'null',
  '--emitDeclarationOnly', 'false', '--declarationMap', 'false', '--declarationDir', 'null',
];

function readTsConfig(configPath) {
  try {
    return parseJsoncConfig(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''), configPath);
  } catch {
    return {};
  }
}

/** The config file a name in `extends` stands for, or null: a path, or a file in an npm package. */
function findBaseConfig(name, fromDir) {
  const names = [name, `${name}.json`, `${name}/tsconfig.json`];
  if (path.isAbsolute(name) || /^\.\.?[\\/]/.test(name)) {
    return names.map(file => path.resolve(fromDir, file)).find(file => file.endsWith('.json') && fs.existsSync(file)) || null;
  }
  for (const file of names) {
    try {
      const found = require.resolve(file, { paths: [fromDir] });
      if (found.endsWith('.json')) return found;
    } catch { /* not installed, or not under this name */ }
  }
  return null;
}

/**
 * `files`, `include` (as absolute paths) and `paths` of a config with what it
 * inherits through `extends`. As in tsc, each replaces the inherited one whole.
 * `unresolved` is set if a base config was not found.
 */
function resolveTsConfig(configPath, seen = []) {
  const { extends: bases, files, include, compilerOptions } = readTsConfig(configPath);
  const absolute = list => list.map(entry => String(entry).startsWith('${configDir}') ? entry : path.resolve(path.dirname(configPath), String(entry)));
  const inherited = [bases || []].flat().map(name => {
    const base = findBaseConfig(String(name), path.dirname(configPath));
    return base && !seen.includes(base) ? resolveTsConfig(base, [...seen, configPath]) : { unresolved: true };
  });
  return Object.assign({}, ...inherited,
    Array.isArray(files) && { files: absolute(files) },
    Array.isArray(include) && { include: absolute(include) },
    compilerOptions?.paths && { paths: compilerOptions.paths });
}

function isInside(dir, file) {
  const rel = path.relative(dir, file);
  return !/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel);
}

/** The folders a config takes its files from. */
function sourceDirs(configPath) {
  const configDir = path.dirname(configPath);
  const { files, include } = resolveTsConfig(configPath);
  if (!files && !include) return [configDir];
  return [...(files || []), ...(include || [])].map(entry => {
    const file = path.resolve(entry.replace('${configDir}', () => configDir));
    const fixed = file.split(/[*?]/)[0];
    // `src` is a folder, `src/main.ts` a file in one, and `src/**/*.ts` starts in one.
    return fixed === file && !path.extname(file) ? file : path.dirname(`${fixed}x`);
  });
}

function withParentDirs(dir) {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...withParentDirs(parent)];
}

// Looks in the parent folders too, as npx does: a workspace installs its tools at the root.
function hasLocalBin(startDir, name) {
  // A folder with its own tsc ends the search: what is further up belongs to another project.
  const binDir = withParentDirs(startDir)
    .map(dir => path.join(dir, 'node_modules', '.bin'))
    .find(dir => fs.existsSync(path.join(dir, name)) || fs.existsSync(path.join(dir, 'tsc')));
  return Boolean(binDir) && fs.existsSync(path.join(binDir, name));
}

function fileContains(file, pattern) {
  try {
    return pattern.test(fs.readFileSync(file, 'utf8'));
  } catch {
    return false; // missing, or not ours to read
  }
}

/** Does a folder hold files of this framework, or a .d.ts file that declares them? */
function hasFrameworkFiles(dir, name) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false; // missing, or not ours to read
  }
  const declares = new RegExp(`['"](?:\\*\\.)?${name}['"]`);
  return entries.some(entry => entry.isFile() && (entry.name.endsWith(`.${name}`)
      || (entry.name.endsWith('.d.ts') && fileContains(path.join(dir, entry.name), declares))))
    || entries.some(entry => entry.isDirectory() && !/^(?:\.|node_modules$)/.test(entry.name)
      && hasFrameworkFiles(path.join(dir, entry.name), name));
}

/**
 * Does this config's project use the framework?
 *
 * The config or the package.json next to it says so. A package.json further up
 * can be a workspace's and name it for another package, so look for its files.
 */
function usesFramework(configPath, name) {
  const isDependencyIn = dir => fileContains(path.join(dir, 'package.json'), new RegExp(`"${name}"\\s*:`));
  const [configDir, ...parents] = withParentDirs(path.dirname(configPath));
  return fileContains(configPath, new RegExp(`\\b${name}\\b`, 'i')) || isDependencyIn(configDir)
    || (parents.some(isDependencyIn) && sourceDirs(configPath).some(dir => hasFrameworkFiles(dir, name)));
}

/**
 * Why a referenced config can't be checked reliably, or null.
 *
 * tsc knows nothing about the contents of a .svelte file, and only vue-tsc reads
 * a .vue file. What is imported from one is then `any`, which causes errors in
 * correct code that do not mention the file, such as TS7006 on a callback.
 */
function skipReason(tsConfigDir, project) {
  const configPath = path.join(tsConfigDir, project);
  // Build output is missing or out of date while editing, so errors can be false.
  // tsc reads it for references, and through `paths` in an Angular workspace with a library.
  if (readTsConfig(configPath).references?.length) return 'it has references of its own';
  const importsBuildOutput = Object.values(resolveTsConfig(configPath).paths || {}).flat()
    // `dist/lib` and `../ui/build`, but not the source folder `src/build`.
    .some(target => /(?:^|\/)(?:dist|(?<!(?:^|\/)src\/)build)(?:\/|$)/.test(target));
  if (importsBuildOutput) return 'its paths point to build output';

  if (usesFramework(configPath, 'svelte')) return 'tsc cannot read .svelte files';
  if (usesFramework(configPath, 'vue') && !hasLocalBin(tsConfigDir, 'vue-tsc')) return 'tsc cannot read .vue files, and vue-tsc is not installed';
  return null;
}

/**
 * The configs to pass to `tsc -p` for these files, or [null] for tsconfig.json itself.
 *
 * The Vite, Angular and Vue templates ship a tsconfig.json with `"files": []`
 * and `references` to tsconfig.app.json and the like. `tsc --noEmit` checks no
 * file there and exits 0, so check the referenced configs instead.
 */
function findTsProjects(tsConfigDir, editedFiles) {
  const configPath = path.join(tsConfigDir, 'tsconfig.json');
  const { references } = readTsConfig(configPath);
  if (!Array.isArray(references)) return [null];
  const { files, include, unresolved } = resolveTsConfig(configPath);
  if (!(files || include) || files?.length || include?.length) return [null];

  const candidates = references
    .map(reference => reference?.path)
    .filter(ref => typeof ref === 'string')
    // As tsc does: a path that is not a .json file is a directory.
    .map(ref => path.resolve(tsConfigDir, ref.endsWith('.json') ? ref : `${ref}/tsconfig.json`))
    .filter(file => fs.existsSync(file))
    // A root config can reference every package; skip those without an edit.
    .filter(file => [path.dirname(file), ...sourceDirs(file)].some(dir => editedFiles.some(edited => isInside(dir, edited))))
    .map(file => path.relative(tsConfigDir, file).replace(/\\/g, '/'));
  const projects = candidates.filter(ref => {
    const reason = skipReason(tsConfigDir, ref);
    if (reason) process.stderr.write(`[Hook] TypeScript check skipped for ${ref} in ${tsConfigDir}: ${reason}\n`);
    return !reason;
  });
  if (candidates.length === 0) {
    process.stderr.write(`[Hook] TypeScript check skipped in ${tsConfigDir}: tsconfig.json lists no files and references no usable config\n`);
  }
  // A base config that was not found may list files, so check tsconfig.json too.
  return [...new Set(projects.length === 0 || unresolved ? [null, ...projects] : projects)];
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

// What a failed run without a single diagnostic points to.
const NO_DIAGNOSTICS_HINTS = {
  tsc: 'is TypeScript installed?',
  'vue-tsc': 'vue-tsc failed without a type error, does it support this TypeScript version?',
};

const UNREADABLE_IMPORT = 'the compiler cannot read its .vue or .svelte files';

/** Why the result for a referenced config cannot be trusted or is incomplete, or null. */
function projectProblem(compiler, stdout) {
  // A project can use these files without naming them in its config or package.json.
  // The errors name the module: `module './App.vue'`, `Module '"*.vue"'`, `import("*.svelte")`.
  const unreadable = new RegExp(`: error TS\\d+: .*\\b(?:module '"?|import\\("|import of ')[^'"]*\\.${compiler === 'tsc' ? '(?:vue|svelte)' : 'svelte'}['"]`, 'i');
  if (unreadable.test(stdout)) return UNREADABLE_IMPORT;
  // After an error about the config itself, tsc checks no types.
  const configError = /^(?:[^\n]*\.json\(\d+,\d+\): )?error TS\d+: .*$/m.exec(stdout);
  return configError && configError[0];
}

function projectArgs(project, isWin) {
  // A referenced config can have any name, so on Windows cmd.exe gets it as an
  // environment value, which it does not parse.
  return project ? ['-p', isWin ? '"%ECC_TSC_PROJECT%"' : project, ...NO_BUILD_INFO_ARGS] : [];
}

function typecheckBatch(tsConfigDir, project, editedFiles, timeoutMs) {
  const isWin = process.platform === 'win32';
  const npxBin = isWin ? 'npx.cmd' : 'npx';
  // Without --no-install and with no TypeScript installed, npx downloads and runs
  // the npm package named `tsc`, which is not the compiler.
  // The Vue template checks with vue-tsc, which prints the same lines as tsc.
  const compiler = project && hasLocalBin(tsConfigDir, 'vue-tsc') ? 'vue-tsc' : 'tsc';
  const args = ['--no-install', compiler, '--noEmit', '--pretty', 'false', ...projectArgs(project, isWin)];
  const result = spawnSync(npxBin, args, {
    cwd: tsConfigDir,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: TSC_MAX_BUFFER_BYTES,
    shell: isWin,
    env: { ...process.env, ECC_TSC_PROJECT: project || '' },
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
    process.stderr.write(`[Hook] TypeScript check could not complete in ${tsConfigDir}: ${NO_DIAGNOSTICS_HINTS[compiler]}\n`);
    return [];
  }

  const problem = project && projectProblem(compiler, result.stdout);
  if (problem) {
    process.stderr.write(`[Hook] TypeScript check could not complete for ${project} in ${tsConfigDir}: ${problem}\n`);
    if (problem === UNREADABLE_IMPORT) return [];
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
  const typechecks = [...byTsConfigDir].flatMap(([tsDir, batch]) =>
    findTsProjects(tsDir, batch).map((project, _, all) => ({ tsDir, project, batch, share: all.length })));
  const totalBatches = byProjectRoot.size + byTsConfigDir.size;
  const totalBudgetMs = getTotalBudgetMs();
  const perBatchMs = getPerBatchBudgetMs(totalBudgetMs, totalBatches);

  for (const [root, batch] of byProjectRoot) formatBatch(root, batch, perBatchMs);
  let diagnostics = [];
  for (const { tsDir, project, batch, share } of typechecks) {
    // Two referenced configs can include the same file and repeat its errors.
    diagnostics = [...new Set(diagnostics.concat(typecheckBatch(tsDir, project, batch, getPerBatchBudgetMs(perBatchMs, share))))].slice(0, MAX_DIAGNOSTICS);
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
