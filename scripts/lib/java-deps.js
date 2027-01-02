'use strict';

/**
 * Java dependency names from Maven and Gradle build files.
 *
 * Both readers are deliberately shallow: they collect the coordinates a build
 * declares, without resolving properties, profiles, or version catalogs.
 * Each scan only moves forward, so malformed files stay linear to read.
 */

const fs = require('fs');
const path = require('path');

const MAVEN_IDS = new Set(['groupId', 'artifactId']);
const MAVEN_OWNERS = new Set(['parent', 'dependency', 'plugin']);
const GRADLE_DEPENDENCY_BLOCKS = new Set(['dependencies', 'dependencyManagement']);
const GRADLE_IGNORED_CALLS = new Set(['exclude', 'because']);
const GRADLE_BRACKETS = new Set(['(', ')', '{', '}']);
const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Return the position after a delimiter, or the end of an unfinished file. */
function skipPast(content, delimiter, start) {
  const end = content.indexOf(delimiter, start);
  return end < 0 ? content.length : end + delimiter.length;
}

/** Decode character references once. Unknown or invalid ones stay as written. */
function decodeXml(text) {
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (reference, hex, decimal, entity) => {
    if (entity) return Object.hasOwn(XML_ENTITIES, entity) ? XML_ENTITIES[entity] : reference;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : reference;
  });
}

/**
 * Yield groupId and artifactId values that name something the project uses.
 * The project's own coordinates and excluded artifacts have other owners.
 * @param {string} content - pom.xml contents
 */
function* mavenDeps(content) {
  const tokens = /<!--|<!\[CDATA\[|<(\/?)([A-Za-z][\w.-]*)(?=[\s/>])[^<>]*>/g;
  let element = null;
  let text = '';
  let position = 0;
  for (let token = tokens.exec(content); token; token = tokens.exec(content)) {
    if (element?.isId) text += decodeXml(content.slice(position, token.index));
    if (token[0] === '<!--') {
      tokens.lastIndex = skipPast(content, '-->', tokens.lastIndex);
    } else if (token[0] === '<![CDATA[') {
      const start = tokens.lastIndex;
      tokens.lastIndex = skipPast(content, ']]>', start);
      if (element?.isId) text += content.slice(start, tokens.lastIndex).replace(/\]\]>$/, '');
    } else if (token[1]) {
      if (element?.isId && text.trim()) yield text.trim();
      element = element?.parent ?? null;
    } else if (!token[0].endsWith('/>')) {
      const isId = MAVEN_IDS.has(token[2]) && MAVEN_OWNERS.has(element?.name);
      element = { name: token[2], isId, parent: element };
      text = '';
    }
    position = tokens.lastIndex;
  }
}

/** Return the position after a block comment. Only Kotlin comments nest. */
function skipBlockComment(content, start, nested) {
  if (!nested) return skipPast(content, '*/', start);
  const markers = /\/\*|\*\//g;
  markers.lastIndex = start;
  let depth = 1;
  for (let marker = markers.exec(content); marker; marker = markers.exec(content)) {
    depth += marker[0] === '/*' ? 1 : -1;
    if (depth === 0) return markers.lastIndex;
  }
  return content.length;
}

/** Remove the opening quote and, when the string is finished, the closing one. */
function unquote(value) {
  const quote = value.startsWith(value[0].repeat(3)) ? value[0].repeat(3) : value[0];
  const inner = value.slice(quote.length);
  return inner.endsWith(quote) ? inner.slice(0, -quote.length) : inner;
}

/**
 * Yield the names, strings and punctuation of a Gradle script without comments.
 * Closing quotes are optional so an unfinished string is consumed only once.
 */
function* gradleTokens(content, isKotlin) {
  const tokens = /\/\/[^\r\n]*|\/\*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[A-Za-z_]\w*|[^\s\w]/g;
  for (let token = tokens.exec(content); token; token = tokens.exec(content)) {
    const [value] = token;
    if (value.startsWith('//')) continue;
    if (value === '/*') {
      tokens.lastIndex = skipBlockComment(content, tokens.lastIndex, isKotlin);
    } else if (/^["']/.test(value)) {
      yield { type: 'string', value: unquote(value) };
    } else {
      yield { type: /^\w/.test(value) ? 'name' : 'mark', value };
    }
  }
}

function isMark(token, value) {
  return token?.type === 'mark' && token.value === value;
}

/** Return the IDs one string declares, given the call, field and scope around it. */
function gradleStringIds(value, { owner, call, field, scope }) {
  if (value === '') return [];
  if (call === 'apply') return field === null || field === 'plugin' ? [value] : [];
  if (call === 'id') return scope?.inPlugins ? [value] : [];
  const inDependencies = scope?.inDependencies || isDependencyAdd(owner, call);
  if (!inDependencies || GRADLE_IGNORED_CALLS.has(call)) return [];
  if (field !== null) return field === 'group' || field === 'name' ? [value] : [];
  const coordinates = value.match(/^([\w.-]+):([\w.-]+)(?::.*)?$/);
  return coordinates ? coordinates.slice(1, 3) : [];
}

function isDependencyAdd(owner, call) {
  return owner === 'dependencies' && call === 'add';
}

/** Return the scope of a `{ ... }` block. Anything in a dependency block stays in it. */
function openGradleBlock(parent, opener, outerCall) {
  return {
    parent,
    outerCall,
    isBlock: true,
    field: null,
    inPlugins: opener === 'plugins',
    inDependencies: Boolean(parent?.inDependencies) || GRADLE_DEPENDENCY_BLOCKS.has(opener)
  };
}

/** Return the scope of `( ... )`: the arguments of a call, or a parenthesized value. */
function openGradleParens(parent, { owner, name, field, outerCall }) {
  return {
    parent,
    outerCall,
    isBlock: false,
    field,
    inPlugins: Boolean(parent?.inPlugins),
    inDependencies: Boolean(parent?.inDependencies) || isDependencyAdd(owner, name)
  };
}

/** Return the scope a closing mark ends. A brace also ends unclosed parentheses. */
function closingGradleScope(scope, mark) {
  let closed = scope;
  if (mark === '}') while (closed && !closed.isBlock) closed = closed.parent;
  return closed;
}

/** Return the scope, call and owner that apply after a bracket. */
function moveGradleScope(state, mark, previous, name) {
  const { scope, owner, call, field } = state;
  if (mark === '{') {
    // A closure passed as `call({ ... })` belongs to the call around it.
    const opener = isMark(previous, '(') ? call : name;
    return { scope: openGradleBlock(scope, opener, call), owner, call: null };
  }
  if (mark === '(') {
    // `name(` and `"name"(` are calls. Other parentheses only group a value.
    const isCall = name !== null || previous?.type === 'string';
    const groupField = isCall ? null : field;
    const opened = openGradleParens(scope, { owner, name, field: groupField, outerCall: call });
    return { scope: opened, owner: null, call: isCall ? name : call };
  }
  const closed = closingGradleScope(scope, mark);
  if (mark === ')' && closed?.isBlock) return { scope, owner: null, call };
  return { scope: closed?.parent ?? null, owner: null, call: closed?.outerCall ?? null };
}

/**
 * Yield plugin IDs and dependency coordinates from a Gradle build script.
 * Coordinates are split so either the group or the artifact can be matched.
 * @param {string} content - build.gradle or build.gradle.kts contents
 * @param {boolean} isKotlin - Whether the script uses the Kotlin DSL
 */
function* gradleDeps(content, isKotlin) {
  let scope = null;
  let owner = null;
  let call = null;
  let field = null;
  let previous = null;
  for (const token of gradleTokens(content, isKotlin)) {
    const { type, value } = token;
    const mark = type === 'mark' ? value : null;
    const name = previous?.type === 'name' ? previous.value : null;
    const isField = mark === ':' || mark === '=';
    if (GRADLE_BRACKETS.has(mark)) {
      ({ scope, owner, call } = moveGradleScope({ scope, owner, call, field }, mark, previous, name));
    } else if (mark === '.') {
      owner = name;
    } else if (name !== null && !isField) {
      // A name followed by a string, a name or another mark starts a call.
      call = name;
    }
    if (type === 'string') yield* gradleStringIds(value, { owner, call, field, scope });
    // A name after a dot keeps its owner.
    if (type === 'name' && !isMark(previous, '.')) owner = null;
    // A named field owns only the value that directly follows it.
    field = isField ? name : scope?.field ?? null;
    previous = token;
  }
}

/** Read one build file. A missing file is normal; any other failure is reported. */
function readBuildFile(projectDir, file, parse) {
  try {
    return [...parse(fs.readFileSync(path.join(projectDir, file), 'utf8'))];
  } catch (error) {
    if (error.code !== 'ENOENT') {
      process.stderr.write(`[ProjectDetect] Could not read ${file}: ${error.message}\n`);
    }
    return [];
  }
}

/**
 * Read Maven and Gradle build files for Java dependencies
 * @param {string} projectDir - Project root directory
 * @returns {string[]} Unique group, artifact and plugin IDs
 */
function getJavaDeps(projectDir) {
  return [...new Set([
    ...readBuildFile(projectDir, 'pom.xml', mavenDeps),
    ...readBuildFile(projectDir, 'build.gradle', content => gradleDeps(content, false)),
    ...readBuildFile(projectDir, 'build.gradle.kts', content => gradleDeps(content, true))
  ])];
}

module.exports = { getJavaDeps };
