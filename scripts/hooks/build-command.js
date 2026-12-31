'use strict';

const { splitShellSegments } = require('../lib/shell-split');

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S+$/;

function isBuildCommand(command) {
  return splitShellSegments(String(command || '')).some(segment => {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    let index = 0;
    while (ENV_ASSIGNMENT.test(words[index] || '')) index += 1;
    return (words[index] === 'npm' && words[index + 1] === 'run' && words[index + 2] === 'build')
      || (['pnpm', 'yarn'].includes(words[index]) && words[index + 1] === 'build');
  });
}

module.exports = { isBuildCommand };
