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

/** Return the position after a delimiter, or the end of an unfinished file. */
function skipPast(content, delimiter, start) {
  const end = content.indexOf(delimiter, start);
  return end < 0 ? content.length : end + delimiter.length;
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
    if (element?.isId) text += content.slice(position, token.index);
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

/** Return the IDs one string declares, given the call and field it belongs to. */
function gradleStringIds(value, { owner, call, field, block }) {
  if (value === '') return [];
  if (call === 'apply') return field === null || field === 'plugin' ? [value] : [];
  if (call === 'id') return block?.inPlugins ? [value] : [];
  const isHandlerCall = owner === 'dependencies' && call === 'add';
  if (!(block?.inDependencies || isHandlerCall) || GRADLE_IGNORED_CALLS.has(call)) return [];
  if (field !== null) return field === 'group' || field === 'name' ? [value] : [];
  const coordinates = value.match(/^([\w.-]+):([\w.-]+)(?::.*)?$/);
  return coordinates ? coordinates.slice(1, 3) : [];
}

/** Return a nested block. Anything inside a dependency block stays in it. */
function openGradleBlock(parent, opener) {
  return {
    parent,
    inPlugins: opener === 'plugins',
    inDependencies: Boolean(parent?.inDependencies) || GRADLE_DEPENDENCY_BLOCKS.has(opener)
  };
}

/**
 * Yield plugin IDs and dependency coordinates from a Gradle build script.
 * Coordinates are split so either the group or the artifact can be matched.
 * @param {string} content - build.gradle or build.gradle.kts contents
 * @param {boolean} isKotlin - Whether the script uses the Kotlin DSL
 */
function* gradleDeps(content, isKotlin) {
  let block = null;
  let owner = null;
  let call = null;
  let field = null;
  let name = null;
  let mark = null;
  for (const { type, value } of gradleTokens(content, isKotlin)) {
    if (type === 'string') {
      if (name !== null) call = name;
      yield* gradleStringIds(value, { owner, call, field, block });
    } else if (type === 'name') {
      // Two names in a row start a new call; a name after a dot keeps its owner.
      if (name !== null) call = name;
      if (mark !== '.') owner = null;
    } else if (value === '.') {
      owner = name;
    } else if (value === '{') {
      // A closure passed as `call({ ... })` belongs to the call around it.
      block = openGradleBlock(block, mark === '(' ? call : name);
    } else if (value === '}') {
      block = block?.parent ?? null;
    } else if (value !== ':' && value !== '=' && name !== null) {
      call = name;
    }
    // A named field owns only the string that directly follows it.
    field = value === ':' || value === '=' ? name : null;
    name = type === 'name' ? value : null;
    mark = type === 'mark' ? value : null;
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
