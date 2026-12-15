'use strict';

const path = require('path');

const {
  createInstallTargetAdapter,
  createManagedScaffoldOperation,
} = require('./helpers');

function parseSkillSourcePath(sourceRelativePath, label) {
  if (typeof sourceRelativePath !== 'string' || sourceRelativePath.length === 0) {
    throw new Error(`Unsafe ${label} skill source path: expected skills/<name>`);
  }
  if (path.isAbsolute(sourceRelativePath) || path.win32.isAbsolute(sourceRelativePath)) {
    throw new Error(`Unsafe ${label} skill source path: ${sourceRelativePath}`);
  }

  const segments = sourceRelativePath.replace(/\\/g, '/').split('/');
  if (
    segments.length < 2
    || segments[0] !== 'skills'
    || segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes('\0'))
  ) {
    throw new Error(`Unsafe ${label} skill source path: ${sourceRelativePath}`);
  }

  return segments;
}

/**
 * Project adapter that installs only canonical `skills/<name>` sources into
 * `<project>/<root>/skills/<name>`. Every other module kind is skipped, so
 * the harness gets no hooks, agents, commands, rules, or config writes.
 */
function createSkillOnlyProjectAdapter({ id, target, label, rootSegments }) {
  return createInstallTargetAdapter({
    id,
    target,
    kind: 'project',
    rootSegments,
    installStatePathSegments: ['ecc-install-state.json'],
    supportsModule(module) {
      const paths = Array.isArray(module && module.paths) ? module.paths : [];
      return Boolean(module) && module.kind === 'skills' && paths.length > 0;
    },
    planOperations(input, adapter) {
      const modules = Array.isArray(input.modules)
        ? input.modules
        : (input.module ? [input.module] : []);
      const targetRoot = adapter.resolveRoot(input);

      return modules.flatMap(module => {
        if (!adapter.supportsModule(module, input)) return [];

        return module.paths.map(sourceRelativePath => {
          const segments = parseSkillSourcePath(sourceRelativePath, label);
          return createManagedScaffoldOperation(
            module.id,
            sourceRelativePath,
            path.join(targetRoot, 'skills', ...segments.slice(1)),
            'preserve-relative-path'
          );
        });
      });
    },
  });
}

module.exports = {
  createSkillOnlyProjectAdapter,
  parseSkillSourcePath,
};
