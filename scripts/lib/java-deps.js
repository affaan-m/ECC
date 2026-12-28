'use strict';

/**
 * Java dependency names from Maven and Gradle build files.
 *
 * Both readers are deliberately shallow: they collect the coordinates a build
 * declares, without resolving properties, profiles, or version catalogs.
 */

const fs = require('fs');
const path = require('path');

const MAVEN_OWNERS = new Set(['parent', 'dependency', 'plugin']);

/**
 * Collect groupId and artifactId values that name something the project uses.
 * The project's own coordinates and excluded artifacts have other owners.
 * @param {string} content - pom.xml contents
 * @returns {string[]} Group and artifact IDs in source order
 */
function parseMavenDeps(content) {
  const tokens = /<!--|<(\/?)([A-Za-z][\w.-]*)(?=[\s/>])[^<>]*>/g;
  const deps = [];
  const open = [];
  for (let token = tokens.exec(content); token; token = tokens.exec(content)) {
    if (token[0] === '<!--') {
      const end = content.indexOf('-->', tokens.lastIndex);
      if (end < 0) break;
      tokens.lastIndex = end + 3;
      continue;
    }
    if (token[1]) {
      open.pop();
      continue;
    }
    if (token[0].endsWith('/>')) continue;
    const name = token[2];
    if ((name === 'groupId' || name === 'artifactId') && MAVEN_OWNERS.has(open[open.length - 1])) {
      const end = content.indexOf('<', tokens.lastIndex);
      if (end < 0) break;
      const value = content.slice(tokens.lastIndex, end).trim();
      if (value) deps.push(value);
    }
    open.push(name);
  }
  return deps;
}

/**
 * Collect plugin IDs and dependency coordinates from a Gradle build script.
 * Coordinates are split so either the group or the artifact can be matched.
 * @param {string} content - build.gradle or build.gradle.kts contents
 * @returns {string[]} Plugin IDs, group IDs and artifact IDs
 */
function parseGradleDeps(content) {
  // The closing quote is optional so an unfinished string is consumed once
  // instead of being rescanned from every quote inside it.
  const code = content.replace(
    /("(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?)|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    (_, quoted) => quoted || ' '
  );
  const deps = [];
  const declarations = [
    // id 'x', id("x"), apply plugin: 'x', apply(plugin = "x")
    /\b(?:id|apply)\s*(?:\(\s*)?(?:plugin\s*[:=]\s*)?["']([\w.-]+)["']/g,
    // 'group:artifact:version', with the version optional
    /["']([\w.-]+):([\w.-]+)(?::[^"'\r\n]*)?["']/g,
    // group: 'x', name: 'y'
    /\bgroup\s*[:=]\s*["']([\w.-]+)["']\s*,\s*name\s*[:=]\s*["']([\w.-]+)["']/g
  ];
  for (const declaration of declarations) {
    for (const [, first, second] of code.matchAll(declaration)) {
      deps.push(first);
      if (second) deps.push(second);
    }
  }
  return deps;
}

/**
 * Read Maven and Gradle build files for Java dependencies
 * @param {string} projectDir - Project root directory
 * @returns {string[]} Unique group, artifact and plugin IDs
 */
function getJavaDeps(projectDir) {
  const readers = [
    ['pom.xml', parseMavenDeps],
    ['build.gradle', parseGradleDeps],
    ['build.gradle.kts', parseGradleDeps]
  ];
  const deps = new Set();
  for (const [file, parse] of readers) {
    try {
      const buildPath = path.join(projectDir, file);
      if (!fs.existsSync(buildPath)) continue;
      parse(fs.readFileSync(buildPath, 'utf8')).forEach(dep => deps.add(dep));
    } catch {
      /* ignore */
    }
  }
  return [...deps];
}

module.exports = { getJavaDeps };
