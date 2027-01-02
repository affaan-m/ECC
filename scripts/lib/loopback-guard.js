'use strict';

const net = require('node:net');

/**
 * Host/Origin gating for ECC's loopback HTTP servers (control pane, plan
 * canvas). DNS rebinding can point an attacker-controlled hostname at
 * 127.0.0.1, so every request must present a Host header from this
 * allowlist before the server does any work.
 */

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

// Lowercase a hostname, normalizing bracketed IPv6 literals through the
// URL parser (the same normalization isAllowedOrigin gets from `new URL`),
// so `[0:0:0:0:0:0:0:1]` and `[::1]` compare equal on both paths.
function normalizeHostname(hostname) {
  const lower = hostname.toLowerCase();
  if (!lower.startsWith('[')) return lower;
  // Only normalize a complete, valid IPv6 literal. Malformed bracketed
  // values (userinfo tricks, embedded tabs/control chars) are retained
  // verbatim instead of being coerced into a valid hostname.
  const inner = lower.endsWith(']') ? lower.slice(1, -1) : null;
  if (inner === null || net.isIP(inner) !== 6) return lower;
  try {
    return new URL(`http://${lower}/`).hostname.toLowerCase();
  } catch {
    return lower;
  }
}

// Extract the hostname portion of an HTTP Host header value, stripping any
// port. Returns null when the header is missing or malformed.
function parseHostHeader(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!match) return null;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port > 65535) return null;
  }
  return normalizeHostname(match[1]);
}

function buildAllowedHostnames(configuredHost) {
  const set = new Set(LOOPBACK_HOSTNAMES);
  if (configuredHost) {
    const trimmed = String(configuredHost).trim();
    if (trimmed) {
      if (net.isIP(trimmed) === 6) {
        const bracketed = normalizeHostname(`[${trimmed}]`);
        set.add(bracketed);
        set.add(bracketed.slice(1, -1));
      } else {
        const normalized = normalizeHostname(trimmed);
        set.add(normalized);
        if (normalized.startsWith('[') && normalized.endsWith(']')) {
          const inner = normalized.slice(1, -1);
          if (net.isIP(inner) === 6) set.add(inner);
        }
      }
    }
  }
  return set;
}

function isAllowedHostHeader(hostHeader, allowedHostnames) {
  const hostname = parseHostHeader(hostHeader);
  if (!hostname) return false;
  return allowedHostnames.has(hostname);
}

// Origin is absent on same-origin navigations and CLI clients; when present
// it must resolve to an allowed hostname.
function isAllowedOrigin(originHeader, allowedHostnames) {
  if (!originHeader || typeof originHeader !== 'string') return true;
  try {
    const url = new URL(originHeader);
    return allowedHostnames.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

module.exports = {
  LOOPBACK_HOSTNAMES,
  buildAllowedHostnames,
  isAllowedHostHeader,
  isAllowedOrigin,
  parseHostHeader
};
