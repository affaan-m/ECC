'use strict';

/**
 * Lightweight dependency-graph builder for the agent-proximity metric.
 *
 * Edge f → g iff f imports/requires g. This is the structure the dependency
 * channel (distance.js, eqs. 4-5) walks: two agents far apart in the tree still
 * collide if one edits a file the other imports.
 *
 * v0 scans JS/TS `require()` / `import ... from` / `import(...)` for relative
 * specifiers and resolves them to repo-relative paths. It is intentionally
 * static and dependency-free; richer languages and call-graph edges are future
 * channels that slot into the same adjacency shape.
 */

const fs = require('fs');
const path = require('path');

const SOURCE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const RESOLVE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json'];
const TYPESCRIPT_SOURCE_EXTENSIONS = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx', '.d.ts'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
};

function resolutionCandidates(target, pathApi) {
  const extension = pathApi.extname(target);
  const sourceExtensions = TYPESCRIPT_SOURCE_EXTENSIONS[extension] || [];
  // NodeNext source imports name the emitted JS file, which may not exist yet.
  // Keep literal files first, then recover the corresponding TypeScript source.
  return [
    target,
    ...sourceExtensions.map(ext => target.slice(0, -extension.length) + ext),
    ...RESOLVE_EXTENSIONS.map(ext => target + ext),
    ...RESOLVE_EXTENSIONS.map(ext => pathApi.join(target, 'index' + ext)),
  ];
}

// Lexical scope only. A graph scan does not sandbox filesystem symlinks.
function isRepoPath(file) {
  return file !== '..' && !file.startsWith('../') && !path.isAbsolute(file);
}

function toRepoRel(repoRoot, absPath) {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

// Match relative specifiers only (./ or ../). Bare specifiers are node_modules
// and never the target of an in-repo collision.
// Consume import whitespace once; a word boundary before `from` avoids
// overlapping whitespace quantifiers on incomplete import statements.
const SPEC_PATTERNS = [
  /\brequire\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  /\bimport\b\s*(?![\s(.])(?:[^;'"]*?\bfrom\s*)?['"](\.[^'"]+)['"]/g,
  /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*[,)]/g,
  /export\s+(?:\*|\{[^}]*\})\s+from\s+['"](\.[^'"]+)['"]/g
];

function maskComments(source) {
  let masked = '';
  let state = 'code';
  let quote = '';
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === 'line-comment') {
      if (character === '\n' || character === '\r') {
        state = 'code';
        masked += character;
      } else {
        masked += ' ';
      }
      continue;
    }
    if (state === 'block-comment') {
      if (character === '*' && next === '/') {
        masked += '  ';
        index += 1;
        state = 'code';
      } else {
        masked += character === '\n' || character === '\r' ? character : ' ';
      }
      continue;
    }
    if (state === 'string') {
      masked += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) state = 'code';
      continue;
    }
    if (character === '/' && next === '/') {
      masked += '  ';
      index += 1;
      state = 'line-comment';
    } else if (character === '/' && next === '*') {
      masked += '  ';
      index += 1;
      state = 'block-comment';
    } else {
      masked += character;
      if (character === '"' || character === "'" || character === '`') {
        quote = character;
        state = 'string';
      }
    }
  }
  return masked;
}

function extractRelativeSpecifiers(source) {
  const specs = new Set();
  const scanned = maskComments(String(source || ''));
  for (const re of SPEC_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(scanned)) !== null) {
      specs.add(m[1]);
    }
  }
  return [...specs];
}

/**
 * Resolve a relative specifier from `fromFile` to a repo-relative path, trying
 * extension and /index resolution like Node/TS would.
 */
function resolveSpecifier(repoRoot, fromFile, spec, deps = {}) {
  const baseDir = path.dirname(path.join(repoRoot, fromFile));
  return resolveTarget(repoRoot, path.resolve(baseDir, spec), deps);
}

function resolveTarget(repoRoot, target, deps) {
  const exists = deps.existsSync || fs.existsSync;
  const stat = deps.statSync || fs.statSync;
  const candidates = resolutionCandidates(target, path);
  for (const cand of candidates) {
    const relative = toRepoRel(repoRoot, cand);
    if (!isRepoPath(relative)) continue;
    try {
      if (exists(cand) && stat(cand).isFile()) {
        return relative;
      }
    } catch {
      /* ignore unreadable candidate */
    }
  }
  return null;
}

function isSourceFile(p) {
  return SOURCE_EXTENSIONS.includes(path.extname(p));
}

/**
 * Build a dependency graph from an explicit list of repo-relative files.
 * Returns { adjacency: { file: [importedFile, ...] }, files: [...] }.
 *
 * @param {string} repoRoot
 * @param {string[]} files repo-relative paths to scan
 * @param {object} [deps] injectable fs for testing: { readFileSync, existsSync, statSync }
 */
function buildDependencyGraph(repoRoot, files, deps = {}) {
  const read = deps.readFileSync || fs.readFileSync;
  const adjacency = {};
  const scanned = [];
  // Keep misses local to this scan so new files are visible on the next tick.
  const resolutions = new Map();
  for (const rel of files || []) {
    const normalized = path.posix.normalize(String(rel).replace(/\\/g, '/'));
    if (!isRepoPath(normalized) || !isSourceFile(normalized)) continue;
    scanned.push(normalized);
    let source = '';
    try {
      source = String(read(path.join(repoRoot, normalized), 'utf8'));
    } catch {
      adjacency[normalized] = adjacency[normalized] || [];
      continue;
    }
    const edges = new Set(adjacency[normalized] || []);
    const baseDir = path.dirname(path.join(repoRoot, normalized));
    for (const spec of extractRelativeSpecifiers(source)) {
      const target = path.resolve(baseDir, spec);
      if (!resolutions.has(target)) resolutions.set(target, resolveTarget(repoRoot, target, deps));
      const resolved = resolutions.get(target);
      if (resolved && resolved !== normalized) edges.add(resolved);
    }
    adjacency[normalized] = [...edges];
  }
  return { adjacency, files: scanned };
}

/**
 * Build a graph directly from an in-memory map of { file: sourceText }, for
 * callers that already have file contents (and for tests). Specifiers are
 * resolved against the provided file set rather than the filesystem.
 */
function buildDependencyGraphFromSources(sources = {}) {
  const adjacency = {};
  const files = new Map(Object.entries(sources).map(([file, source]) => [
    path.posix.normalize(file.replace(/\\/g, '/')), source,
  ]).filter(([file]) => isRepoPath(file)));
  const fileList = [...files.keys()];
  const tryResolve = (fromFile, spec) => {
    const base = path.posix.dirname(fromFile);
    const target = path.posix.normalize(path.posix.join(base, spec));
    const candidates = resolutionCandidates(target, path.posix);
    return candidates.find(c => files.has(c)) || null;
  };
  for (const file of fileList) {
    const edges = new Set();
    for (const spec of extractRelativeSpecifiers(String(files.get(file) || ''))) {
      const resolved = tryResolve(file, spec);
      if (resolved && resolved !== file) edges.add(resolved);
    }
    adjacency[file] = [...edges];
  }
  return { adjacency, files: fileList };
}

module.exports = {
  buildDependencyGraph,
  buildDependencyGraphFromSources,
  extractRelativeSpecifiers,
  resolveSpecifier,
  isSourceFile
};
