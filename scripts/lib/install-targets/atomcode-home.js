const fs = require('fs');
const path = require('path');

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
 * semantics stay declared-only (install-manifests.intersectTargets). Exact
 * single-skill projections are scoped to AtomCode by the shared skill selector.
 */

// kind:'skills' but Claude-scoped health scripts; not applicable to AtomCode.
// The synthetic single-skill module for the same directory carries the id
// `skill-config-health`, so the canonical skill path is checked too.
const EXCLUDED_MODULE_IDS = new Set(['config-health', 'skill-config-health']);
const EXCLUDED_MODULE_PATHS = new Set(['skills/config-health']);

// Skill modules whose transitive dependencies reach a non-skills module (e.g.
// `platform-configs`, kind 'configs') would resolve to an empty plan with no
// error for this target, because the shared planner silently skips modules the
// target filter rejects. Such collections are rejected up front instead, so
// users get an explicit "not supported for atomcode" result rather than a
// successful no-op install.
function loadNonSkillsDependencyClosureIds(repoRoot) {
  const manifestPath = path.join(repoRoot, 'manifests', 'install-modules.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const modules = Array.isArray(manifest) ? manifest : manifest.modules;
  const byId = new Map(modules.map(module => [module.id, module]));
  const nonSkillsClosure = new Set();

  function closureRequiresNonSkills(moduleId, visiting) {
    if (nonSkillsClosure.has(moduleId)) return true;
    if (nonSkillsClosure.has(`ok:${moduleId}`) || visiting.has(moduleId)) {
      return nonSkillsClosure.has(moduleId);
    }
    const module = byId.get(moduleId);
    if (!module) return false;
    if (module.kind !== 'skills') {
      nonSkillsClosure.add(moduleId);
      return true;
    }
    visiting.add(moduleId);
    let result = false;
    for (const dependencyId of module.dependencies || []) {
      if (closureRequiresNonSkills(dependencyId, visiting)) result = true;
    }
    visiting.delete(moduleId);
    if (result) nonSkillsClosure.add(moduleId);
    else nonSkillsClosure.add(`ok:${moduleId}`);
    return result;
  }

  for (const moduleId of byId.keys()) {
    closureRequiresNonSkills(moduleId, new Set());
  }
  return nonSkillsClosure;
}

const nonSkillsClosureCache = new Map(); // repoRoot -> Set

function modulesRequiringPlatformAssets(repoRoot) {
  if (!repoRoot) return null;
  if (!nonSkillsClosureCache.has(repoRoot)) {
    // Manifest read/parse failures must propagate (repo directive: never
    // silently swallow errors) — caching an empty set would silently treat
    // every skill as platform-independent. Only successful loads are cached.
    nonSkillsClosureCache.set(repoRoot, loadNonSkillsDependencyClosureIds(repoRoot));
  }
  return nonSkillsClosureCache.get(repoRoot);
}

module.exports = createInstallTargetAdapter({
  id: 'atomcode-home',
  target: 'atomcode',
  kind: 'home',
  acceptsUndeclaredModuleTargets: true,
  rootSegments: ['.atomcode'],
  installStatePathSegments: ['ecc-install-state.json'],
  nativeRootRelativePath: '.atomcode',
  excludedSourcePaths: HOME_INSTALL_EXCLUDED_SOURCE_PATHS,
  supportsModule(module, input = {}) {
    if (!module || module.kind !== 'skills') return false;
    if (EXCLUDED_MODULE_IDS.has(module.id)) return false;
    if ((module.paths || []).some(modulePath => EXCLUDED_MODULE_PATHS.has(modulePath))) {
      return false;
    }
    const platformDependent = modulesRequiringPlatformAssets(
      input.repoRoot || path.resolve(__dirname, '..', '..', '..')
    );
    if (platformDependent && platformDependent.has(module.id)) return false;
    return true;
  },
});
