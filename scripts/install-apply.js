#!/usr/bin/env node
/**
 * Refactored ECC installer runtime.
 *
 * Keeps the legacy language-based install entrypoint intact while moving
 * target-specific mutation logic into testable Node code.
 */

const os = require('os');
const {
  SUPPORTED_INSTALL_TARGETS,
  listLegacyCompatibilityLanguages,
  listSupportedLocales,
} = require('./lib/install-manifests');
const {
  LEGACY_INSTALL_TARGETS,
  normalizeInstallRequest,
  parseInstallArgs,
} = require('./lib/install/request');
const { getComputeSponsorCopy } = require('./lib/compute-sponsor');
const { stripAnsi } = require('./lib/utils');
const { describeMissingDependencyError } = require('./lib/missing-dependency');

function getHelpText() {
  const languages = listLegacyCompatibilityLanguages();
  const locales = listSupportedLocales();

  return `
Usage: install.sh [--target <${LEGACY_INSTALL_TARGETS.join('|')}>] [--dry-run] [--json] <language> [<language> ...]
       install.sh [--target <${SUPPORTED_INSTALL_TARGETS.join('|')}>] [--dry-run] [--json] --profile <name> [--with <component>]... [--without <component>]...
       install.sh [--target <${SUPPORTED_INSTALL_TARGETS.join('|')}>] [--dry-run] [--json] --modules <id,id,...> [--with <component>]... [--without <component>]...
       install.sh [--target <${SUPPORTED_INSTALL_TARGETS.join('|')}>] [--dry-run] [--json] --skills <skill-id[,skill-id...]>
       install.sh [--target claude|claude-project] [--dry-run] [--json] --locale <locale-code>
       install.sh [--dry-run] [--json] --config <path>

Targets:
  claude       (default) - Install ECC into ~/.claude/ with managed rules under rules/ecc and flat skills under skills/
  claude-project - Install ECC into ./.claude/ (per-project) with managed rules under rules/ecc and flat skills under skills/
  cursor       - Install rules, hooks, and bundled Cursor configs to ./.cursor/
  antigravity  - Install rules, workflows, skills, and agents to ./.agents/
  codex        - Install shared agents/config into ~/.codex/
  copilot      - Install skills and agents into ./.github/ for GitHub Copilot CLI (ECC hooks not configured)
  gemini       - Install project-local Gemini config into ./.gemini/
  opencode     - Install into OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME/opencode, or ~/.config/opencode/
  codebuddy    - Install commands, agents, skills, and flattened rules into ./.codebuddy/
  joycode      - Install commands, agents, skills, and flattened rules into ./.joycode/
  qwen         - Install commands, agents, skills, rules, and Qwen config into ~/.qwen/
  zed          - Install project settings, commands, agents, skills, and flattened rules into ./.zed/
  hermes       - Install shared rules/skills/commands into ~/.hermes/
  kimi         - Install Kimi Code project instructions, skills, and MCP config into ./.kimi-code/ (ECC hooks not configured)
  kimi-home    - Install ECC into ~/.kimi-code/ for the current user (no global MCP or ECC hooks)
  omp          - Install commands, agents, and skills into ~/.omp/agent; hooks run through the omp hook adapter (requires --trust and --enable-hooks)
  grok         - Install through the canonical plan/apply/receipt lifecycle into ~/.grok/plugins/ecc/
  openclaw     - Install shared rules/skills/commands into ~/.openclaw/
  adal         - Install shared rules/skills/commands into ./.adal/
  mistral-vibe - Install selected skills into ./.vibe/skills/ (Vibe hooks and agents not configured)
  continue     - Install selected skills into ./.continue/skills/ for the Continue CLI (cn rules, agents, MCP, and hooks not configured)

Options:
  --profile <name>    Resolve and install a manifest profile
  --modules <ids>     Resolve and install explicit module IDs
  --with <component>  Include a user-facing install component
  --skills <ids>      Install one or more skill directories by ID, e.g. continuous-learning-v2
  --without <component>
                      Exclude a user-facing install component
  --locale <code>     Install translated docs to ~/.claude/docs/<locale>/ (or ./.claude/docs/<locale>/ for claude-project)
                      (claude or claude-project target only; can be combined with --profile or --with)
  --config <path>     Load install intent from ecc-install.json
  --enable-hooks      Confirm installing the automatic hook runtime (required
                      when the selected profile/modules materialize hooks)
  --no-hooks          Install everything except the automatic hook runtime
  --trust             Trust executable harness capabilities (still requires each consent flag)
  --consent-hooks     Allow Grok hooks for this install
  --consent-mcp <ids> Allow named Grok MCP servers, comma-separated
  --source-sha <sha>   Install or roll back Grok to an exact 40-character Git commit
  --dry-run    Show the install plan without copying files
  --json       Emit machine-readable plan/result JSON
  --help       Show this help text

Compute:
  ${getComputeSponsorCopy()}

Available languages:
${languages.map(language => `  - ${language}`).join('\n')}

Available locales (--locale):
${locales.map(locale => `  - ${locale}`).join('\n')}
`;
}

function showHelp(exitCode = 0) {
  console.log(getHelpText());
  process.exit(exitCode);
}

function printHumanPlan(plan, dryRun) {
  console.log(`${dryRun ? 'Dry-run install plan' : 'Applying install plan'}:\n`);
  console.log(`Mode: ${plan.mode}`);
  console.log(`Target: ${plan.target}`);
  console.log(`Adapter: ${plan.adapter.id}`);
  console.log(`Install root: ${plan.installRoot}`);
  console.log(`Install-state: ${plan.installStatePath}`);
  if (plan.mode === 'legacy') {
    console.log(`Languages: ${plan.languages.join(', ')}`);
  } else {
    if (plan.mode === 'legacy-compat') {
      console.log(`Legacy languages: ${plan.legacyLanguages.join(', ')}`);
    }
    console.log(`Profile: ${plan.profileId || '(custom modules)'}`);
    console.log(`Included components: ${plan.includedComponentIds.join(', ') || '(none)'}`);
    console.log(`Excluded components: ${plan.excludedComponentIds.join(', ') || '(none)'}`);
    console.log(`Requested modules: ${plan.requestedModuleIds.join(', ') || '(none)'}`);
    console.log(`Selected modules: ${plan.selectedModuleIds.join(', ') || '(none)'}`);
    if (plan.skippedModuleIds.length > 0) {
      console.log(`Skipped modules: ${plan.skippedModuleIds.join(', ')}`);
    }
    if (plan.excludedModuleIds.length > 0) {
      console.log(`Excluded modules: ${plan.excludedModuleIds.join(', ')}`);
    }
  }
  console.log(`${dryRun ? 'Operations' : 'Applied operations'}: ${plan.operations.length}`);
  if (Array.isArray(plan.skippedOperations) && plan.skippedOperations.length > 0) {
    console.log(`Skipped operations: ${plan.skippedOperations.length}`);
  }

  if (plan.warnings.length > 0) {
    console.log('\nWarnings:');
    for (const warning of plan.warnings) {
      console.log(`- ${warning}`);
    }
  }

  console.log(`\n${dryRun ? 'Planned' : 'Applied'} file operations:`);
  for (const operation of plan.operations) {
    console.log(`- ${operation.sourceRelativePath} -> ${operation.destinationPath}`);
  }

  if (Array.isArray(plan.skippedOperations) && plan.skippedOperations.length > 0) {
    console.log('\nSkipped file operations:');
    for (const operation of plan.skippedOperations) {
      console.log(`- ${operation.sourceRelativePath} -> ${operation.destinationPath}`);
    }
  }

  if (Array.isArray(plan.reconciledExcludedPaths) && plan.reconciledExcludedPaths.length > 0) {
    console.log('\nReconciled excluded paths:');
    for (const removedPath of plan.reconciledExcludedPaths) {
      console.log(`- removed ${removedPath}`);
    }
  }

  if (Array.isArray(plan.reconciledStalePaths) && plan.reconciledStalePaths.length > 0) {
    console.log('\nRemoved files no longer in the install plan:');
    for (const removedPath of plan.reconciledStalePaths) {
      console.log(`- removed ${removedPath}`);
    }
  }

  if (!dryRun) {
    console.log(`\nDone. Install-state written to ${plan.installStatePath}`);
  }

  console.log('\nCompute: ' + getComputeSponsorCopy());
}

async function main() {
  let rawPlan = null;
  try {
    const options = parseInstallArgs(process.argv);

    if (options.help) {
      showHelp(0);
    }

    const {
      findDefaultInstallConfigPath,
      loadInstallConfig,
    } = require('./lib/install/config');
    const {
      applyInstallPlan,
      previewInstallPlan,
    } = require('./lib/install-executor');
    const { createInstallPlanFromRequest } = require('./lib/install/runtime');
    const defaultConfigPath = options.configPath || options.languages.length > 0
      ? null
      : findDefaultInstallConfigPath({ cwd: process.cwd() });
    const config = options.configPath
      ? loadInstallConfig(options.configPath, { cwd: process.cwd() })
      : (defaultConfigPath ? loadInstallConfig(defaultConfigPath, { cwd: process.cwd() }) : null);
    const request = normalizeInstallRequest({
      ...options,
      config,
    });

    rawPlan = createInstallPlanFromRequest(request, {
      projectRoot: process.cwd(),
      homeDir: process.env.HOME || os.homedir(),
      env: process.env,
      claudeRulesDir: process.env.CLAUDE_RULES_DIR || null,
    });

    if (options.dryRun) {
      const plan = previewInstallPlan(rawPlan);
      if (options.json) {
        console.log(JSON.stringify({ dryRun: true, plan }, null, 2));
      } else {
        printHumanPlan(plan, true);
      }
      return;
    }

    let result = applyInstallPlan(rawPlan);
    const { projectCanonicalInstallState } = require('./lib/install-state-store-sync');
    const installStateProjection = await projectCanonicalInstallState(result.statePreview, {
      homeDir: process.env.HOME || os.homedir(),
    });
    result = {
      ...result,
      installStateProjection,
      warnings: installStateProjection.warning
        ? [...result.warnings, `Install health projection warning: ${installStateProjection.warning.message}`]
        : result.warnings,
    };
    if (options.json) {
      console.log(JSON.stringify({ dryRun: false, result }, null, 2));
    } else {
      printHumanPlan(result, false);
    }
  } catch (error) {
    const missingDependencyMessage = describeMissingDependencyError(error);
    process.stderr.write(
      missingDependencyMessage
        ? `Error: ${missingDependencyMessage}\n`
        : `Error: ${error.message}${getHelpText()}`
    );
    process.exitCode = 1;
  } finally {
    if (rawPlan && typeof rawPlan.dispose === 'function') {
      rawPlan.dispose();
    }
  }
}

function sanitizeTerminalText(value) {
  return stripAnsi(String(value || '')).replace(/[^\x20-\x7E]/g, '?');
}

function runGuidedMain(guidedArgs) {
  Promise.resolve()
    .then(() => require('./install-guided').main(guidedArgs))
    .then(exitCode => {
      process.exitCode = exitCode;
    })
    .catch(error => {
      process.stderr.write(`Error: ${sanitizeTerminalText(error?.message)}\n`);
      process.exitCode = 1;
    });
}

const cliArgs = process.argv.slice(2);
if (cliArgs.includes('--guided')) {
  const guidedArgs = cliArgs.filter(argument => argument !== '--guided');
  runGuidedMain(guidedArgs);
} else {
  main();
}
