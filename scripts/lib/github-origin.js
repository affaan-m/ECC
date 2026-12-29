'use strict';

function normalizeGitHubGitOrigin(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\/+$/, '');
  if (/(?:^|\/)\.git$/i.test(trimmed)) return null;
  const normalized = trimmed.replace(/\.git$/i, '').replace(/\/+$/, '');
  const match = normalized.match(
    /^(?:https:\/\/github\.com(?::443)?\/|ssh:\/\/git@(?:github\.com(?::22)?|ssh\.github\.com:443)\/|git@github\.com:)([^/]+\/[^/]+)$/i
  );
  return match ? match[1].toLowerCase() : null;
}

module.exports = {
  normalizeGitHubGitOrigin,
};
