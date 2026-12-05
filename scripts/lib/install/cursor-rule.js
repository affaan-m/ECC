'use strict';

const FRONTMATTER = /^---(\r?\n)((?:[^\r\n]*\r?\n)*?)---(?:\r?\n|$)/;

function adaptCursorRule(source, sourceRelativePath) {
  const match = source.match(FRONTMATTER);
  // Load YAML only at the content transform boundary.
  const frontmatter = match ? (require('js-yaml').load(match[2]) ?? {}) : {};
  if (typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
    throw new Error(`Cannot adapt Cursor rule ${sourceRelativePath}: frontmatter must be an object`);
  }

  const body = match ? source.slice(match[0].length) : source;
  const globs = frontmatter.paths === undefined ? [] : [].concat(frontmatter.paths);
  if (!globs.every(glob => typeof glob === 'string' && glob.trim())) {
    throw new Error(`Cannot adapt Cursor rule ${sourceRelativePath}: paths must contain non-empty strings`);
  }
  const description = typeof frontmatter.description === 'string' && frontmatter.description.trim()
    ? frontmatter.description.trim()
    : body.match(/^#[ \t]+([^\r\n]+)/m)?.[1].trim();
  const alwaysApply = globs.length === 0 && /^rules[\\/]common[\\/]/.test(sourceRelativePath);
  const eol = match?.[1] ?? source.match(/\r?\n/)?.[0] ?? '\n';

  return [
    '---',
    ...(description ? [`description: ${JSON.stringify(description)}`] : []),
    ...(globs.length ? [`globs: ${JSON.stringify(globs)}`] : []),
    `alwaysApply: ${alwaysApply}`,
    '---',
    body,
  ].join(eol);
}

module.exports = { adaptCursorRule };
