'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isAntigravityEagerMcpName } = require('./antigravity-hook-groups');

const MAX_CONFIG_BYTES = 1024 * 1024;
const SERVER_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readServers(root, segments) {
  const source = path.join(fs.realpathSync(root), ...segments);
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!stat) return { source, servers: {} };
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES || path.relative(source, fs.realpathSync(source))) {
    throw new Error('MCP registry is not a regular local file');
  }
  const data = JSON.parse(fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, ''));
  if (!isObject(data) || (data.mcpServers !== undefined && !isObject(data.mcpServers))) {
    throw new Error('Invalid MCP registry');
  }
  return { source, servers: data.mcpServers || {} };
}

function matchingAliases(name, servers) {
  return Object.keys(servers).filter(server => SERVER_ID.test(server)
    && name.startsWith(`mcp_${server}_`) && name.length > server.length + 5);
}

function contains(root, file) {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function hasPluginCollision(name, root, prefix) {
  const plugins = path.join(root, ...prefix, 'plugins');
  const stat = fs.lstatSync(plugins, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || path.relative(plugins, fs.realpathSync(plugins))) return true;
  const dir = fs.opendirSync(plugins);
  try {
    for (let count = 0; count < 64; count += 1) {
      const entry = dir.readSync();
      if (!entry) return false;
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory() && matchingAliases(name,
        readServers(root, [...prefix, 'plugins', entry.name, 'mcp_config.json']).servers).length) return true;
    }
    // If we cannot check the complete set, do not assume it is collision-free.
    return Boolean(dir.readSync());
  } finally {
    dir.closeSync();
  }
}

function configForTool(config, tool, requireEager = true) {
  if (!isObject(config) || config.disabled === true || config.enabled === false) return null;
  if (requireEager && (!isObject(config.tools) || !Object.hasOwn(config.tools, tool) || config.tools[tool]?.eager !== true)) return null;
  if (config.disabledTools?.includes(tool)
      || (config.enabledTools?.length && !config.enabledTools.includes(tool))) return null;
  const url = config.serverUrl || config.url;
  if (typeof url === 'string' && url) return { ...config, url };
  // The shared preflight runs from home; it cannot model custom stdio cwd.
  return config.cwd === undefined && typeof config.command === 'string' && config.command ? config : null;
}

function resolveProbe(config, workspaceRoots, searchPath, homeRoot, launchDirectory) {
  if (config.url) return { config };
  if (launchDirectory) {
    const launchRoot = fs.realpathSync(launchDirectory);
    if (path.relative(homeRoot, launchRoot)) {
      return resolveStdio(config, [...workspaceRoots, launchDirectory, launchRoot], searchPath);
    }
  }
  return resolveStdio(config, workspaceRoots, searchPath);
}

function resolveStdio(config, workspaceRoots, searchPath) {
  const windows = process.platform === 'win32';
  const command = config.command;
  const absolute = path.isAbsolute(command);
  if (!absolute && !/^[A-Za-z0-9_.-]+$/.test(command)) return null;
  const name = windows && !path.extname(command) ? `${command}.exe` : command;
  // Windows command scripts require a shell. Eager probes only use direct spawn.
  if (windows && !/\.exe$/i.test(name)) return null;

  const directories = searchPath.split(path.delimiter).filter(dir => path.isAbsolute(dir));
  const inWorkspace = file => workspaceRoots.some(root => contains(root, file));
  const checkedDirectories = directories.map(dir => {
    try {
      return { dir, real: fs.realpathSync(dir) };
    } catch {
      return { dir, real: null };
    }
  });
  const candidates = absolute ? [name] : checkedDirectories.map(({ dir }) => path.join(dir, name));
  for (const candidate of candidates) {
    let executable;
    try {
      executable = fs.realpathSync(candidate);
      if (!fs.statSync(executable).isFile()) continue;
      fs.accessSync(executable, fs.constants.X_OK);
    } catch {
      continue;
    }
    if (inWorkspace(candidate) || inWorkspace(executable)) return null;
    if (windows && !/\.exe$/i.test(executable)) return null;
    const executablePath = checkedDirectories.filter(({ dir, real }) => real && !inWorkspace(dir) && !inWorkspace(real))
      .map(({ real }) => real).join(path.delimiter);
    return { config: { ...config, command: candidate }, executablePath };
  }
  return null;
}

// The global registry is the sole source of probe config. Workspace registries
// can only veto a match, since they may shadow or collide with a global alias.
function resolveAntigravityTarget(name, {
  home, workspacePaths = [], launchDirectory, searchPath = process.env.PATH || '', lazyTarget = null,
}) {
  if ((!lazyTarget && !isAntigravityEagerMcpName(name)) || workspacePaths.length > 32) return null;
  if (lazyTarget && (!SERVER_ID.test(lazyTarget.server) || typeof lazyTarget.tool !== 'string'
    || !lazyTarget.tool.trim() || lazyTarget.tool.length > 256)) return null;
  try {
    const homeRoot = fs.realpathSync(home);
    const globalPrefix = ['.gemini', 'config'];
    const { source, servers } = readServers(homeRoot, [...globalPrefix, 'mcp_config.json']);
    const aliases = lazyTarget
      ? (Object.hasOwn(servers, lazyTarget.server) ? [lazyTarget.server] : [])
      : matchingAliases(name, servers);
    if (aliases.length !== 1) return null;
    const [server] = aliases;
    if (Object.hasOwn(Object.prototype, server)) return null;
    const tool = lazyTarget ? lazyTarget.tool : name.slice(server.length + 5);
    const config = configForTool(servers[server], tool, !lazyTarget);
    if (!config || hasPluginCollision(name, homeRoot, globalPrefix)) return null;
    const workspaceRoots = [];
    for (const root of new Set(workspacePaths)) {
      if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
      const workspaceRoot = fs.realpathSync(root);
      if (contains(workspaceRoot, source)) return null;
      workspaceRoots.push(root, workspaceRoot);
      const workspace = readServers(workspaceRoot, ['.agents', 'mcp_config.json']);
      if (matchingAliases(name, workspace.servers).length
        || hasPluginCollision(name, workspaceRoot, ['.agents'])) return null;
    }
    const probe = resolveProbe(config, workspaceRoots, searchPath, homeRoot, launchDirectory);
    return probe ? { server, tool, resolvedConfig: { ...probe, source } } : null;
  } catch {
    // Missing or unreadable identity is never a probe instruction.
    return null;
  }
}

function resolveAntigravityEagerTarget(name, options) {
  return resolveAntigravityTarget(name, options);
}

function resolveAntigravityLazyTarget(server, tool, options) {
  if (typeof server !== 'string' || typeof tool !== 'string') return null;
  return resolveAntigravityTarget(`mcp_${server}_${tool}`, { ...options, lazyTarget: { server, tool } });
}

module.exports = { resolveAntigravityEagerTarget, resolveAntigravityLazyTarget };
