'use strict';

/**
 * Resolve a raw hook session ID from stdin before legacy environment fallbacks.
 * Callers must retain their own filename sanitization at the storage boundary.
 * @param {string} rawInput - Hook stdin JSON.
 * @param {object} env - Environment variables; defaults to the current process.
 * @returns {string} A nonblank session ID, or an empty string when unavailable.
 */
function resolveHookSessionId(rawInput, env = process.env) {
  let sessionId;
  try {
    const input = JSON.parse(rawInput);
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      sessionId = input.session_id;
    }
  } catch {
    // Empty or malformed hook input can still use an environment session ID.
  }

  return [sessionId, env.ECC_SESSION_ID, env.CLAUDE_SESSION_ID]
    .find(value => typeof value === 'string' && value.trim().length > 0) || '';
}

const NEXT_SESSION_FOOTER = '\n\n### Notes for Next Session\n-\n\n### Context to Load\n```\n[relevant files]\n```';
const SESSION_PLACEHOLDER = '[Session context goes here]';
const EMPTY_SESSION_BODY = `## Current State\n\n${SESSION_PLACEHOLDER}\n\n### Completed\n- [ ]\n\n### In Progress\n- [ ]${NEXT_SESSION_FOOTER}`;

/** Only an untouched Stop template is safe to look past. Keep edited files authoritative. */
function isEmptySessionTemplate(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  const separator = '\n---\n';
  const start = normalized.indexOf(separator);
  return start !== -1 && normalized.slice(start + separator.length).trimEnd() === EMPTY_SESSION_BODY;
}

module.exports = {
  resolveHookSessionId,
  isEmptySessionTemplate,
  NEXT_SESSION_FOOTER,
  SESSION_PLACEHOLDER,
  EMPTY_SESSION_BODY,
};
