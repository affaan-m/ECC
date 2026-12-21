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

// Walk forward once. Trivia is discarded before matching imports, so a
// semicolon inside a comment cannot terminate an import declaration.
function* moduleTokens(source, jsx) {
  const typeParameters = /[A-Za-z_$][\w$]*\s*(?:,|extends\s|=)/y;
  const word = /[\w$]+/y;
  const contexts = [];
  let mode = 'js';
  let expression = true;
  let i = 0;
  while (i < source.length) {
    const ch = source[i++];
    const next = source[i];
    if (mode === 'template') {
      if (ch === '\\') i++;
      else if (ch === '`') {
        mode = contexts.pop();
        expression = false;
      } else if (ch === '$' && next === '{') {
        i++;
        contexts.push(mode);
        mode = 'js';
        expression = true;
      }
      continue;
    }
    // A comma or constraint after the type parameter distinguishes TSX arrows from tags.
    typeParameters.lastIndex = i;
    const startsTag = jsx && mode === 'js' && expression && ch === '<' &&
      next && /[A-Za-z>]/.test(next) && !typeParameters.test(source);
    if (mode === 'text' || startsTag) {
      if (ch === '<') {
        if (next === '/') mode = 'closing';
        else {
          contexts.push(mode);
          mode = 'tag';
        }
      } else if (ch === '{') {
        contexts.push(mode);
        mode = 'js';
        expression = true;
      }
      continue;
    }
    if (mode !== 'js' && ch === '>') {
      mode = mode === 'closing' || source[i - 2] === '/' ? contexts.pop() : 'text';
      expression = false;
      continue;
    }
    if (ch === '{') {
      contexts.push(mode);
      mode = 'js';
    } else if (ch === '}' && contexts.length) {
      mode = contexts.pop();
    } else if (ch === '"' || ch === "'") {
      const start = i;
      while (i < source.length && source[i] !== ch && !/[\r\n]/.test(source[i])) {
        i += source[i] === '\\' ? 2 : 1;
      }
      if (source[i] === ch) {
        if (mode === 'js') yield source.slice(start - 1, i + 1);
        i++;
      }
      expression = false;
      continue;
    } else if (mode !== 'js' || /\s/.test(ch)) continue;
    else if (ch === '/' && (next === '/' || next === '*')) {
      if (next === '/') {
        while (i < source.length && !/[\r\n\u2028\u2029]/.test(source[i])) i++;
      } else {
        const end = source.indexOf('*/', i + 1);
        if (end < 0) return;
        i = end + 2;
      }
      continue;
    } else if (ch === '`') {
      contexts.push(mode);
      mode = 'template';
      yield ch;
      continue;
    } else if (ch === '/' && expression) {
      let inClass = false;
      while (i < source.length) {
        const c = source[i++];
        if (c === '\\') i++;
        else if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if ((c === '/' && !inClass) || c === '\n') break;
      }
      expression = false;
      yield '/';
      continue;
    }
    word.lastIndex = i - 1;
    const match = word.exec(source);
    if (match) i = word.lastIndex;
    const token = match ? match[0] : ch;
    if (ch === '=' && next === '>') {
      i++;
      expression = true;
      yield '=>';
      continue;
    }
    expression = /^(?:return|throw|case|yield|default|await|[=(:,;!?&|{}+*%-])$/.test(token);
    yield token;
  }
}

function extractRelativeSpecifiers(source, file = '') {
  const required = new Set();
  const imports = new Set();
  // Type assertions in non-JSX TypeScript are not opening tags.
  const jsx = !/\.[cm]?ts$/i.test(file);
  const tokens = [...moduleTokens(source, jsx)];
  let declaration = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (token === ';') declaration = false;
    if (token === 'import' || token === 'export') {
      declaration = next !== '(' && next !== '.' && tokens[i - 1] !== '.';
    }
    if (!/^['"]/.test(token)) continue;
    const spec = token.slice(1, -1);
    const prev = tokens[i - 1];
    const isStatic = declaration && (prev === 'from' || prev === 'import');
    if (isStatic) declaration = false;
    if (!/^\.\.?\//.test(spec)) continue;
    const moduleRequire = tokens[i - 5] !== '.' && tokens[i - 4] === 'module' && tokens[i - 2] === 'require';
    if (prev === '(' && (tokens[i - 3] !== '.' || moduleRequire)) {
      const call = tokens[i - 2];
      if (call === 'require' && next === ')') required.add(spec);
      if (call === 'import' && (next === ')' || next === ',')) imports.add(spec);
    } else if (isStatic) {
      imports.add(spec);
    }
  }
  return [...new Set([...required, ...imports])];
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
    for (const spec of extractRelativeSpecifiers(source, normalized)) {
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
    for (const spec of extractRelativeSpecifiers(String(files.get(file) || ''), file)) {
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
