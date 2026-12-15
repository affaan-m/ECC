const { createInstallTargetAdapter, HOME_INSTALL_EXCLUDED_SOURCE_PATHS } = require('./helpers');

/**
 * AtomCode home install target — skills only.
 *
 * AtomCode's documented skill contract (~/.atomcode/skills/<name>/SKILL.md with
 * name/description frontmatter) matches ECC's skill assets, so skills install
 * cleanly. AtomCode's *role* files (~/.atomcode/agents/<role>.md) are NOT the
 * Claude agent format: they require `permission` (explore|worker) and
 * `difficulty` (simple|hard), ignore Claude's name/description/user_invocable,
 * and unparseable role files are silently skipped. ECC's agents/commands/rules
 * assets do not carry those fields, so copying them verbatim would install
 * assets AtomCode skips. This target therefore installs only kind:'skills'
 * modules.
 *
 * `acceptsUndeclaredModuleTargets` stays true (same approach as `grok`) so the
 * shared skill modules install for AtomCode without editing every module's
 * `targets` array; the kind filter below is what scopes the target. Listing
 * semantics stay declared-only (install-manifests.intersectTargets): synthetic
 * single-skill components list AtomCode through SUPPORTED_INSTALL_TARGETS.
 */

// kind:'skills' but Claude-scoped health scripts; not applicable to AtomCode.
const EXCLUDED_MODULE_IDS = new Set(['config-health']);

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
    if (!module || module.kind !== 'skills') return false;
    return !EXCLUDED_MODULE_IDS.has(module.id);
  },
});
