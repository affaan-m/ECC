'use strict';

const fs = require('fs');
const path = require('path');
const {
  readTomlQuotedValue,
  tomlKeyStarts,
  skipTomlSpaces,
  tomlKeyEnd,
} = require('./toml-keys');

function readPipfileKey(content, index) {
  index = skipTomlSpaces(content, index);
  const quote = content[index];
  if (quote !== '"' && quote !== "'") {
    const match = /^[\w-]+/.exec(content.slice(index));
    return match ? { name: match[0], end: index + match[0].length } : null;
  }
  const quoted = readTomlQuotedValue(content, index);
  if (!quoted) return null;
  const name = quote === '"' ? quoted.value.replace(
    /\\(?:u00|U000000|x)([0-7][0-9a-fA-F])/g,
    (_, hex) => String.fromCharCode(parseInt(hex, 16))
  ) : quoted.value;
  return { name, end: quoted.end };
}

function readPipfileDeps(content) {
  const deps = [];
  let inPackages = false;
  for (const { index, depth } of tomlKeyStarts(content)) {
    if (depth !== 0) continue;
    if (content[index] === '[') {
      const packagesEnd = tomlKeyEnd(content, index + 1, 'packages');
      inPackages = content[packagesEnd] === ']';
      if (content[packagesEnd] === '.') {
        const key = readPipfileKey(content, packagesEnd + 1);
        if (key && /[.\]]/.test(content[skipTomlSpaces(content, key.end)])) {
          deps.push(key.name.toLowerCase());
        }
      }
      continue;
    }
    if (!inPackages) continue;
    const key = readPipfileKey(content, index);
    if (!key) continue;
    let cursor = key.end;
    while (content[skipTomlSpaces(content, cursor)] === '.') {
      const segment = readPipfileKey(content, skipTomlSpaces(content, cursor) + 1);
      if (!segment) break;
      cursor = segment.end;
    }
    if (content[skipTomlSpaces(content, cursor)] === '=') {
      deps.push(key.name.toLowerCase());
    }
  }
  return deps;
}

function getPipfileDeps(projectDir) {
  try {
    const pipfile = path.join(projectDir, 'Pipfile');
    if (!fs.existsSync(pipfile)) return [];
    return readPipfileDeps(fs.readFileSync(pipfile, 'utf8'));
  } catch {
    return [];
  }
}

module.exports = { getPipfileDeps, readPipfileDeps };
