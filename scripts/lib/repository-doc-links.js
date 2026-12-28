'use strict';

const path = require('path');

function rewriteRepositoryDocLinks(text, sourcePath, _destinationPath, repoRoot) {
  const docsRoot = path.join(repoRoot, 'docs') + path.sep;
  // Angle-delimited destinations can contain spaces and closing parentheses.
  // Leave any title after the closing angle bracket outside the replacement.
  const link = /(!?\[[^\]]*\]\()(?:(<)([^<>\r\n]+)>|([^)<][^)]*)\))/g;
  return text.replace(link, (match, opener, wrapped, angled, plain) => {
    const href = wrapped ? angled : plain;
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(href)) return match;
    const target = path.resolve(path.dirname(sourcePath), href);
    if (!target.startsWith(docsRoot)) return match;
    const relative = path.relative(repoRoot, target).split(path.sep).join('/');
    const url = 'https://github.com/affaan-m/ECC/blob/main/' + relative;
    return opener + (wrapped ? `<${url}>` : url + ')');
  });
}

module.exports = { rewriteRepositoryDocLinks };
