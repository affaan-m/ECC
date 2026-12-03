const { createInstallTargetAdapter, HOME_INSTALL_EXCLUDED_SOURCE_PATHS } = require('./helpers');

/**
 * Modules whose payload belongs to another harness, or to a hook contract
 * AtomCode does not share, and must never be copied into the AtomCode root:
 *
 * - hermes-hooks: Hermes/OpenClaw hook wiring.
 * - config-health: Claude-scoped health scripts.
 * - hooks-runtime: installs Claude Code's hook contract. Its `hooks` path is
 *   copied recursively and contains hooks/hermes, so accepting this module
 *   would copy the excluded Hermes scripts anyway. AtomCode's own hook
 *   contract is unverified, so the module stays off this target until it is.
 * - docs-<locale>: translated documentation scoped to Claude installs.
 *
 * Undeclared modules are accepted by default so a new AtomCode target does not
 * require editing every module's `targets` array.
 */
const EXCLUDED_MODULE_IDS = new Set([
  'hermes-hooks',
  'config-health',
  'hooks-runtime',
]);

const EXCLUDED_MODULE_ID_PREFIXES = Object.freeze(['docs-']);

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
  excludedSourcePaths: HOME_INSTALL_EXCLUDED_SOURCE_PATHS,
  supportsModule(module) {
    if (EXCLUDED_MODULE_IDS.has(module.id)) return false;
    return !EXCLUDED_MODULE_ID_PREFIXES.some(prefix => module.id.startsWith(prefix));
  },
});