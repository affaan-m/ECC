'use strict';

const path = require('path');

const {
  HOME_INSTALL_EXCLUDED_SOURCE_PATHS,
  createInstallTargetAdapter,
  isForeignPlatformPath,
  normalizeRelativePath,
} = require('./helpers');

// The omp hook adapter and its install receipt live under integrations/omp and
// are only materialized when the user opts into hooks (trust + consent.hooks),
// mirroring the grok-home consent gate. The adapter emulates the Claude hook
// contract against the ECC checkout; ECC's hooks/ tree is never copied into
// the omp home, and the hooks-runtime module does not target omp.
const OMP_HOOKS_ADAPTER_MODULE_ID = 'omp-hooks-adapter';
const OMP_HOOKS_ADAPTER_SOURCE = 'integrations/omp/ecc-hooks.ts';
const OMP_INSTALL_RECEIPT_SOURCE = 'integrations/omp/ecc-install.json';

function isMcpSourcePath(sourceRelativePath) {
  const normalized = normalizeRelativePath(sourceRelativePath);
  return normalized === 'mcp-configs'
    || normalized.startsWith('mcp-configs/')
    || normalized === '.mcp.json'
    || normalized.startsWith('.mcp.json/');
}

module.exports = createInstallTargetAdapter({
  id: 'omp-home',
  target: 'omp',
  kind: 'home',
  rootSegments: ['.omp', 'agent'],
  installStatePathSegments: ['ecc-install-state.json'],
  excludedSourcePaths: HOME_INSTALL_EXCLUDED_SOURCE_PATHS,
  planOperations(input = {}, adapter) {
    const modules = Array.isArray(input.modules)
      ? input.modules
      : (input.module ? [input.module] : []);
    const targetRoot = adapter.resolveRoot(input);

    const operations = modules.flatMap((module) => {
      const paths = Array.isArray(module.paths) ? module.paths : [];
      return paths
        .filter((sourceRelativePath) => !isForeignPlatformPath(sourceRelativePath, adapter.target))
        .filter((sourceRelativePath) => !adapter.excludesSourcePath(sourceRelativePath))
        // No MCP servers are configured for the omp install; the agent
        // frontmatter projection drops MCP-only tool declarations for the
        // same reason.
        .filter((sourceRelativePath) => !isMcpSourcePath(sourceRelativePath))
        .map((sourceRelativePath) => {
          const operation = adapter.createScaffoldOperation(module.id, sourceRelativePath, input);
          // omp agent files use omp tool names and inherit the invoking model;
          // the executor applies the projection per Markdown file.
          return /^agents(?:[\\/]|$)/.test(operation.sourceRelativePath)
            ? { ...operation, contentTransform: 'omp-agent-frontmatter' }
            : operation;
        });
    });

    const consent = input.consent && typeof input.consent === 'object' ? input.consent : {};
    const allowHooks = input.trust === true && consent.hooks === true;
    if (allowHooks) {
      operations.push({
        ...adapter.createScaffoldOperation(
          OMP_HOOKS_ADAPTER_MODULE_ID,
          OMP_HOOKS_ADAPTER_SOURCE,
          input
        ),
        destinationPath: path.join(targetRoot, 'hooks', 'pre', 'ecc-hooks.ts'),
      });
      if (input.repoRoot) {
        // The receipt tells the adapter which ECC checkout owns hooks/hooks.json
        // when ECC_ROOT is not set. json-set fills the template's empty source.
        operations.push({
          ...adapter.createScaffoldOperation(
            OMP_HOOKS_ADAPTER_MODULE_ID,
            OMP_INSTALL_RECEIPT_SOURCE,
            input
          ),
          destinationPath: path.join(targetRoot, 'ecc-install.json'),
          contentTransform: {
            type: 'json-set',
            values: { source: path.resolve(input.repoRoot) },
          },
        });
      }
    }

    return operations;
  },
});