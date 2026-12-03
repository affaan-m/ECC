const { createInstallTargetAdapter } = require('./helpers');

/**
 * Modules that belong to another harness only. They must never be copied into
 * the AtomCode root: their payload is harness-specific configuration (Hermes /
 * OpenClaw hook wiring, OpenCode plugin build output, translated doc sets that
 * are Claude-scoped) and would be dead weight or actively misleading there.
 *
 * Undeclared modules are accepted by default so a new AtomCode target does not
 * require editing every module's `targets` array.
 */
const FOREIGN_HARNESS_MODULES = new Set([
  'hermes-hooks',
  'config-health',
]);

/**
 * AtomCode home install target.
 *
 * AtomCode reads its shared assets from ~/.atomcode (skills, hooks, MCP
 * configuration in ~/.atomcode/config.toml and .mcp.json). ECC's catalog is
 * copied verbatim into that root, mirroring the `hermes`/`openclaw` targets:
 * no per-harness content transform is required because ECC assets are plain
 * Markdown/YAML/JSON.
 */
module.exports = createInstallTargetAdapter({
  id: 'atomcode-home',
  target: 'atomcode',
  kind: 'home',
  acceptsUndeclaredModuleTargets: true,
  rootSegments: ['.atomcode'],
  installStatePathSegments: ['ecc-install-state.json'],
  nativeRootRelativePath: '.atomcode',
  supportsModule(module) {
    return !FOREIGN_HARNESS_MODULES.has(module.id);
  },
});