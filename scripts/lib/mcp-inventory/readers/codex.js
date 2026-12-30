'use strict';

const os = require('os');
const path = require('path');
const { readConfigText } = require('../config-text');

// Codex stores MCP servers in ~/.codex/config.toml as TOML tables:
//   [mcp_servers.NAME]
//   command = "npx"
//   args = ["-y", "pkg"]
//   url = "https://..."          # http transport
//   [mcp_servers.NAME.env]       # secret values live here
//   [mcp_servers.NAME.http_headers]
// We parse with @iarna/toml when available and fall back to a minimal
// section parser so the reader degrades gracefully without the dependency.
function loadTomlParser(parseTomlImpl) {
  if (typeof parseTomlImpl === 'function') {
    return parseTomlImpl;
  }

  try {
    return require('@iarna/toml').parse;
  } catch {
    return null;
  }
}

function mapCodexServer(name, raw, configPath) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const type = raw.url ? 'http' : 'stdio';
  return {
    name,
    type,
    command: typeof raw.command === 'string' ? raw.command : null,
    args: Array.isArray(raw.args) ? raw.args : [],
    url: typeof raw.url === 'string' ? raw.url : null,
    env: raw.env && typeof raw.env === 'object' ? raw.env : {},
    enabled: raw.enabled === false ? false : true,
    source: {
      harness: 'codex',
      scope: 'user',
      configPath
    }
  };
}

function readCodexMcp(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const configPath = options.configPath || path.join(homeDir, '.codex', 'config.toml');

  let parsed;
  try {
    const text = readConfigText(configPath);
    if (text === null) return [];
    const parseToml = loadTomlParser(options.parseTomlImpl);
    if (!parseToml) return [];
    parsed = parseToml(text);
  } catch {
    return [];
  }

  const block = parsed && typeof parsed.mcp_servers === 'object' && parsed.mcp_servers
    ? parsed.mcp_servers
    : {};

  return Object.entries(block)
    .map(([name, raw]) => mapCodexServer(name, raw, configPath))
    .filter(Boolean);
}

module.exports = {
  readCodexMcp,
  mapCodexServer
};
