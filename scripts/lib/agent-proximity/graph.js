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

// Keep speculative TSX lookahead bounded even on repeated '<' prefixes.
function genericArrow(source, start) {
  const prefix = source.slice(start, start + 1024)
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, ' ');
  const skipQuote = index => {
    const quote = prefix[index];
    for (index++; index < prefix.length && prefix[index] !== quote; index++) {
      if (prefix[index] === '\\') index++;
    }
    return index;
  };
  const startsRegex = index => {
    let previous = index - 1;
    while (previous >= 0 && /\s/.test(prefix[previous])) previous--;
    return previous < 0 || /[=(,:[!&|?{};]/.test(prefix[previous])
      || (prefix[previous] === '>' && prefix[previous - 1] === '=');
  };
  let angle = 1;
  for (let i = 0; i < prefix.length && angle > 0; i++) {
    if (prefix[i] === '"' || prefix[i] === "'" || prefix[i] === '`') {
      i = skipQuote(i);
      continue;
    }
    if (prefix[i] === '<') angle++;
    if (prefix[i] === '>' && prefix[i - 1] !== '=') angle--;
    if (angle !== 0) continue;
    if (!/^\s*\(/.test(prefix.slice(i + 1))) return false;
    let depth = 0;
    for (let j = i + 1; j < prefix.length; j++) {
      if (prefix[j] === '"' || prefix[j] === "'" || prefix[j] === '`') {
        j = skipQuote(j);
        continue;
      }
      if (prefix[j] === '/' && startsRegex(j)) {
        j = skipRegex(prefix, j + 1) - 1;
        continue;
      }
      if (prefix[j] === '(') depth++;
      if (prefix[j] === ')' && --depth === 0) {
        return /^\s*(?::[^;=]+)?=>/.test(prefix.slice(j + 1));
      }
    }
    return false;
  }
  return false;
}

function skipRegex(source, i) {
  let inClass = false;
  while (i < source.length) {
    const c = source[i++];
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if ((c === '/' && !inClass) || c === '\n') break;
  }
  return i;
}

function scanString(state, quote) {
  const start = state.i;
  const { source } = state;
  state.assertion = 0;
  while (state.i < source.length && source[state.i] !== quote && !/[\r\n]/.test(source[state.i])) {
    state.i += source[state.i] === '\\' && source[state.i + 1] === '\r' && source[state.i + 2] === '\n' ? 3 : source[state.i] === '\\' ? 2 : 1;
  }
  state.expression = false;
  if (source[state.i] !== quote) return;
  state.i++;
  if (state.mode === 'js') return source.slice(start - 1, state.i);
}

function enterExpression(state) {
  state.contexts.push(state.mode);
  state.mode = 'js';
  state.expression = true;
}

function scanMarkup(state, ch, next) {
  if (state.mode === 'template') {
    if (ch === '\\') state.i++;
    else if (ch === '`') {
      state.mode = state.contexts.pop();
      state.expression = false;
    } else if (ch === '$' && next === '{') {
      state.i++;
      enterExpression(state);
    }
    return;
  }
  if (ch === '<') {
    if (next === '/') state.mode = 'closing';
    else {
      state.contexts.push(state.mode);
      state.mode = 'tag';
    }
  } else if (ch === '{') enterExpression(state);
  else if (state.mode !== 'text') {
    if (ch === '>') {
      state.mode = state.mode === 'closing' || state.source[state.i - 2] === '/'
        ? state.contexts.pop() : 'text';
      state.expression = false;
    } else if (ch === '"' || ch === "'") scanString(state, ch);
  }
}

function scanScript(state, ch, next) {
  const { source, contexts } = state;
  if (ch === '{') enterExpression(state);
  else if (ch === '}' && contexts.length) state.mode = contexts.pop();
  else if (ch === '"' || ch === "'") return scanString(state, ch);
  else if (/\s/.test(ch)) return;
  else if (ch === '/' && next === '/') {
    while (state.i < source.length && !/[\r\n\u2028\u2029]/.test(source[state.i])) state.i++;
    return;
  } else if (ch === '/' && next === '*') {
    const end = source.indexOf('*/', state.i + 1);
    state.i = end < 0 ? source.length : end + 2;
    return;
  } else if (ch === '`') {
    contexts.push(state.mode);
    state.mode = 'template';
    return ch;
  } else if (ch === '/' && state.expression) {
    state.i = skipRegex(source, state.i);
    state.expression = false;
    return '/';
  } else if ((ch === '+' || ch === '-') && next === ch) {
    // A postfix update ends an expression, a prefix update still needs one.
    state.i++;
    return ch + ch;
  } else if (ch === '=' && next === '>') {
    state.i++;
    state.expression = true;
    return '=>';
  }
  return scanOperatorOrWord(state, ch);
}

function looksLikeTypeArgument(source, start) {
  const text = source.slice(start, start + 256);
  let angle = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if (text.startsWith('//', i)) {
      const end = text.slice(i + 2).search(/[\r\n]/);
      if (end < 0) return null;
      i += end + 1;
      continue;
    }
    if (text[i] === '"' || text[i] === "'" || text[i] === '`') {
      const quote = text[i];
      for (i++; i < text.length && text[i] !== quote; i++) {
        if (text[i] === '\\') i++;
      }
      continue;
    }
    if (text.startsWith('&&', i) || text.startsWith('||', i) || text[i] === ';') return false;
    if (text[i] === '<') angle++;
    if (text[i] === '>' && text[i - 1] !== '=') {
      angle--;
      if (angle === 0) return true;
    }
  }
  return null;
}

function scanOperatorOrWord(state, ch) {
  const { word, source } = state;
  word.lastIndex = state.i - 1;
  const match = word.exec(source);
  if (match) state.i = word.lastIndex;
  const token = match ? match[0] : ch;
  // Division after a TS assertion such as "as Scalar<number> / 2".
  const typeArgument = ch === '<' && !state.expression ? looksLikeTypeArgument(source, state.i) : false;
  if (typeArgument || (typeArgument === null && state.assertion > 0)) state.angles++;
  const typeEnd = ch === '>' && state.angles > 0;
  if (typeEnd) state.angles--;
  if (/[;{}]/.test(ch)) state.angles = 0;
  if (token === 'as') state.assertion = state.previous !== '.' && !state.expression ? 2 : 0;
  else if (ch !== '<' && state.assertion > 0) state.assertion--;
  if (ch === '(') {
    const headerType = state.previous === 'await' && state.beforePrevious === 'for' ? 'for' : state.previous;
    state.headers.push(state.beforePrevious !== '.' && /^(?:if|while|for|with)$/.test(headerType));
    state.headerTypes.push(headerType);
  }
  const afterHeader = ch === ')' && state.headers.pop();
  if (ch === ')') state.headerTypes.pop();
  const keyword = (state.previous !== '.' && /^(?:return|throw|case|yield|default|await|else|do|void|typeof|instanceof|in|new|delete)$/.test(token))
    || (token === 'of' && state.previous !== '.' && state.headerTypes[state.headerTypes.length - 1] === 'for');
  state.expression = afterHeader || keyword || (!typeEnd && /^(?:[>=(:,;!?&|{}+*%<-])$/.test(token));
  return token;
}

// Discard trivia before matching imports, so a semicolon inside a comment
// cannot terminate an import declaration.
function* moduleTokens(source, jsx) {
  const state = {
    previous: '', beforePrevious: '', headers: [], headerTypes: [],
    source, word: /[\w$]+/y, contexts: [], mode: 'js', expression: true, i: 0, angles: 0, assertion: 0,
  };
  while (state.i < source.length) {
    const ch = source[state.i++];
    const next = source[state.i];
    const startsTag = jsx && state.mode === 'js' && state.expression && ch === '<' &&
      next && /[A-Za-z>]/.test(next) && !genericArrow(source, state.i);
    if (state.mode !== 'js' || startsTag) scanMarkup(state, ch, next);
    else {
      const token = scanScript(state, ch, next);
      if (token) {
        state.beforePrevious = state.previous;
        state.previous = token;
        yield token;
      }
    }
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
    if (!/^\.\.?(?:\/|$)/.test(spec)) continue;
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
