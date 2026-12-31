'use strict';

const { splitShellSegments } = require('../lib/shell-split');

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S+$/;

function splitUnquotedPipes(segment) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];
    if (quote) {
      current += char;
      if (char === '\\' && quote !== "'" && index + 1 < segment.length) {
        current += segment[index + 1];
        index += 1;
      } else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (char === '\\' && index + 1 < segment.length) {
      current += char + segment[index + 1];
      index += 1;
    } else if (char === '|' && segment[index - 1] !== '|' && segment[index + 1] !== '|') {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

function isBuildCommand(command) {
  return splitShellSegments(String(command || '')).some(segment => splitUnquotedPipes(segment).some(part => {
    const words = part.trim().split(/\s+/).filter(Boolean);
    let index = 0;
    while (ENV_ASSIGNMENT.test(words[index] || '')) index += 1;
    return (words[index] === 'npm' && words[index + 1] === 'run' && words[index + 2] === 'build')
      || (['pnpm', 'yarn'].includes(words[index]) && words[index + 1] === 'build');
  }));
}

module.exports = { isBuildCommand };
