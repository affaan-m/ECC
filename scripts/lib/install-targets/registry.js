const adalProject = require('./adal-project');
const antigravityHome = require('./antigravity-home');
const antigravityProject = require('./antigravity-project');
const atomcodeHome = require('./atomcode-home');
const claudeHome = require('./claude-home');
const claudeProject = require('./claude-project');
const codebuddyProject = require('./codebuddy-project');
const codexHome = require('./codex-home');
const continueProject = require('./continue-project');
const copilotProject = require('./copilot-project');
const cursorProject = require('./cursor-project');
const geminiProject = require('./gemini-project');
const grokHome = require('./grok-home');
const hermesHome = require('./hermes-home');
const joycodeProject = require('./joycode-project');
const kimiProject = require('./kimi-project');
const kimiHome = require('./kimi-home');
const mistralVibeProject = require('./mistral-vibe-project');
const openclawHome = require('./openclaw-home');
const opencodeHome = require('./opencode-home');
const qwenHome = require('./qwen-home');
const zedProject = require('./zed-project');
const { resolveInvocationEnvironment } = require('../invocation-environment');

const ADAPTERS = Object.freeze([
  claudeHome,
  claudeProject,
  cursorProject,
  antigravityHome,
  antigravityProject,
  codexHome,
  copilotProject,
  geminiProject,
  grokHome,
  hermesHome,
  opencodeHome,
  openclawHome,
  codebuddyProject,
  joycodeProject,
  kimiProject,
  kimiHome,
  mistralVibeProject,
  continueProject,
  qwenHome,
  zedProject,
  adalProject,
  atomcodeHome,
]);

function listInstallTargetAdapters() {
  return ADAPTERS.slice();
}

function getInstallTargetAdapter(targetOrAdapterId) {
  const adapter = ADAPTERS.find(candidate => candidate.supports(targetOrAdapterId));

  if (!adapter) {
    throw new Error(`Unknown install target adapter: ${targetOrAdapterId}`);
  }

  return adapter;
}

function planInstallTargetScaffold(options = {}) {
  const adapter = getInstallTargetAdapter(options.target);
  const modules = Array.isArray(options.modules) ? options.modules : [];
  const exemptValidationCodes = new Set(Array.isArray(options.exemptValidationCodes) ? options.exemptValidationCodes : []);
  const planningInput = {
    repoRoot: options.repoRoot,
    projectRoot: options.projectRoot || options.repoRoot,
    homeDir: options.homeDir,
    env: resolveInvocationEnvironment(options),
    trust: options.trust === true,
    consent: options.consent || {},
    sourceSha: options.sourceSha || null,
  };
  const validationIssues = adapter.validate(planningInput);
  const blockingIssues = validationIssues.filter(issue => (
    issue.severity === 'error' && !exemptValidationCodes.has(issue.code)
  ));
  if (blockingIssues.length > 0) {
    throw new Error(blockingIssues.map(issue => issue.message).join('; '));
  }
  const targetRoot = adapter.resolveRoot(planningInput);
  const installStatePath = adapter.getInstallStatePath(planningInput);
  const trustedRoots = typeof adapter.resolveTrustedRoots === 'function'
    ? adapter.resolveTrustedRoots(planningInput)
    : [targetRoot];
  const operations = adapter.planOperations({
    ...planningInput,
    modules,
  });

  return {
    adapter: {
      id: adapter.id,
      target: adapter.target,
      kind: adapter.kind,
    },
    targetRoot,
    trustedRoots,
    installStatePath,
    validationIssues,
    operations,
  };
}

module.exports = {
  getInstallTargetAdapter,
  listInstallTargetAdapters,
  planInstallTargetScaffold,
};
