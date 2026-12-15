'use strict';

const fs = require('fs');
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
const OMP_ADAPTER_ENTRY_SOURCE = 'integrations/omp/ecc-hooks.ts';
const OMP_ADAPTER_DIR = 'integrations/omp';
const OMP_INSTALL_RECEIPT_SOURCE = 'integrations/omp/ecc-install.json';

// The adapter is split into sibling modules that resolve each other through
// relative imports, so every module file must land in hooks/pre/ together.
// Every .ts/.js file under integrations/omp is an adapter module (README.md
// and the ecc-install.json receipt template are not); the list is scanned
// from the checkout, with the entry file as a fallback for partial sources.
function adapterModuleSources(repoRoot) {
  if (!repoRoot) return [OMP_ADAPTER_ENTRY_SOURCE];
  try {
    const modules = fs
      .readdirSync(path.join(repoRoot, ...OMP_ADAPTER_DIR.split('/')))
      .filter((name) => /\.(ts|js)$/.test(name))
      .sort()
      .map((name) => `${OMP_ADAPTER_DIR}/${name}`);
    return modules.length > 0 ? modules : [OMP_ADAPTER_ENTRY_SOURCE];
  } catch {
    return [OMP_ADAPTER_ENTRY_SOURCE];
  }
}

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
      for (const sourceRelativePath of adapterModuleSources(input.repoRoot)) {
        operations.push({
          ...adapter.createScaffoldOperation(
            OMP_HOOKS_ADAPTER_MODULE_ID,
            sourceRelativePath,
            input
          ),
          // Sibling layout: omp loads hooks/pre/*.ts as hook factories and the
          // adapter modules resolve each other through relative imports.
          destinationPath: path.join(targetRoot, 'hooks', 'pre', path.posix.basename(sourceRelativePath)),
        });
      }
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