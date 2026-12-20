'use strict';

const path = require('path');

function rewriteRepositoryDocLinks(text, sourcePath, destinationPath, repoRoot) {
  const docsRoot = path.join(repoRoot, 'docs') + path.sep;
  return text.replace(/(!?\[[^\]]*\]\()([^)]+)(\))/g, (match, opener, destination, closer) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(destination)) return match;
    const target = path.resolve(path.dirname(sourcePath), destination);
    if (!target.startsWith(docsRoot)) return match;
    const relative = path.relative(path.dirname(destinationPath), target).split(path.sep).join('/');
    return opener + relative + closer;
  });
}

module.exports = { rewriteRepositoryDocLinks };
