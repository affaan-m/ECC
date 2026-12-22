#!/usr/bin/env node
/**
 * Reject unsafe GitHub Actions patterns that execute or checkout untrusted PR code
 * from privileged events such as workflow_run or pull_request_target.
 */

const fs = require('fs');
const path = require('path');
const {
  checkoutDisablesPersistCredentials,
  collectChildScalars,
  collectExecutableScripts,
  extractCheckoutSteps,
  findCheckoutSteps,
  firstTokenAt,
  getCheckoutRefNode,
  lineForDecodedOffset,
  lineNumberAt,
  parseWorkflowDocuments,
  scalarText,
  stripYamlComments,
} = require('./lib/workflow-yaml');
const {
  extractJavaScriptCommandStrings,
} = require('./lib/workflow-js');
const {
  analyzeShell,
  flattenShellAnalysis,
} = require('./lib/workflow-shell');

const DEFAULT_WORKFLOWS_DIR = path.join(__dirname, '../../.github/workflows');

const RULES = [
  {
    event: 'workflow_run',
    eventPattern: /\bworkflow_run\s*:/m,
    description: 'workflow_run must not checkout an untrusted workflow_run head ref/repository',
    expressionPattern: /\$\{\{\s*github\.event\.workflow_run\.(?:head_branch|head_sha|head_repository(?:\.[A-Za-z0-9_.]+)?)\s*\}\}|\$\{\{\s*github\.event\.workflow_run\.pull_requests\[\d+\]\.head\.(?:ref|sha|repo\.full_name)\s*\}\}/g,
  },
  {
    event: 'pull_request_target',
    eventPattern: /\bpull_request_target\s*:/m,
    description: 'pull_request_target must not checkout an untrusted pull_request head ref/repository',
    expressionPattern: /\$\{\{\s*github\.event\.pull_request\.head\.(?:ref|sha|repo\.full_name)\s*\}\}/g,
    refPattern: /^refs\/(?:remotes\/)?pull\/[^'"\n\s]+/,
  },
];

const WRITE_PERMISSION_PATTERN = /^\s*(?:contents|issues|pull-requests|actions|checks|deployments|discussions|id-token|packages|pages|repository-projects|security-events|statuses):\s*write\b/m;
// `permissions: write-all` is GitHub Actions' shorthand for granting every
// scope write access. The named-scope pattern above misses it because there
// is no scope name on the left of the colon — just the literal `write-all`
// value at the permissions key. Treat both as equivalent for the purposes
// of the persist-credentials gate below.
const WRITE_ALL_PATTERN = /^\s*permissions:\s*["']?write-all["']?\s*$/m;
const NPM_AUDIT_PATTERN = /\bnpm\s+audit\b(?!\s+signatures\b)/;
const NPM_AUDIT_SIGNATURES_PATTERN = /\bnpm\s+audit\s+signatures\b/;
const ACTIONS_CACHE_PATTERN = /uses:\s*['"]?actions\/cache@/m;
const ID_TOKEN_WRITE_PATTERN = /^\s*id-token:\s*write\b/m;
const TOP_LEVEL_JOBS_PATTERN = /^jobs:\s*$/m;
const PULL_REQUEST_TARGET_PATTERN = /\bpull_request_target\s*:/m;
const UNSAFE_INSTALL_RULES = [
  { command: 'npm', subcommand: 'ci', flag: '--ignore-scripts', description: 'npm ci must include --ignore-scripts' },
  { command: 'npm', subcommand: 'install', flag: '--ignore-scripts', description: 'npm install must include --ignore-scripts' },
  { command: 'npm', subcommand: 'i', flag: '--ignore-scripts', description: 'npm i must include --ignore-scripts' },
  { command: 'pnpm', subcommand: 'install', flag: '--ignore-scripts', description: 'pnpm install must include --ignore-scripts' },
  { command: 'pnpm', subcommand: 'i', flag: '--ignore-scripts', description: 'pnpm i must include --ignore-scripts' },
  { command: 'yarn', subcommand: 'install', flag: '--mode=skip-build', description: 'yarn install must use --mode=skip-build' },
  { command: 'bun', subcommand: 'install', flag: '--ignore-scripts', description: 'bun install must include --ignore-scripts' },
  { command: 'bun', subcommand: 'i', flag: '--ignore-scripts', description: 'bun i must include --ignore-scripts' },
];

function getWorkflowFiles(workflowsDir) {
  if (!fs.existsSync(workflowsDir)) {
    return [];
  }

  return fs.readdirSync(workflowsDir)
    .filter(file => /\.(?:yml|yaml)$/i.test(file))
    .map(file => path.join(workflowsDir, file))
    .sort();
}

function makeStepViolation(context, rule, scalar, match) {
  return {
    filePath: context.filePath,
    event: rule.event,
    description: rule.description,
    expression: match[0],
    line: lineForDecodedOffset(context.rawSource, scalar, scalar.value, match.index),
  };
}

function checkoutStepRuleViolations(context, rule, stepNode) {
  const scalars = collectChildScalars(stepNode).filter(scalar => typeof scalar.value === 'string');
  const expressionViolations = scalars.flatMap(scalar =>
    [...scalar.value.matchAll(rule.expressionPattern)].map(match =>
      makeStepViolation(context, rule, scalar, match)),
  );
  if (expressionViolations.length > 0 || !rule.refPattern) {
    return expressionViolations;
  }
  const refNode = getCheckoutRefNode(stepNode);
  const refValue = scalarText(refNode);
  if (!refValue) return [];
  const normalizedRef = refValue.trim();
  const refMatch = normalizedRef.match(rule.refPattern);
  if (!refMatch) return [];
  return [{
    filePath: context.filePath,
    event: rule.event,
    description: rule.description,
    expression: `ref: ${normalizedRef}`,
    line: lineForDecodedOffset(
      context.rawSource,
      refNode,
      refValue,
      0,
      firstTokenAt(normalizedRef, 0),
    ),
  }];
}

function collectCheckoutRuleViolations(context) {
  const steps = findCheckoutSteps(context.documents);
  return RULES.flatMap(rule => {
    if (!rule.eventPattern.test(context.sanitizedSource)) return [];
    return steps.flatMap(step => checkoutStepRuleViolations(context, rule, step.node));
  });
}

function collectWriteCheckoutViolations(context) {
  const source = context.sanitizedSource;
  if (!WRITE_PERMISSION_PATTERN.test(source) && !WRITE_ALL_PATTERN.test(source)) {
    return [];
  }
  return findCheckoutSteps(context.documents)
    .filter(step => !checkoutDisablesPersistCredentials(step.node))
    .map(step => ({
      filePath: context.filePath,
      event: 'write-permission checkout',
      description: 'workflows with write permissions must disable checkout credential persistence',
      expression: 'actions/checkout without persist-credentials: false',
      line: lineNumberAt(context.rawSource, step.node.start),
    }));
}

function collectWorkflowScopeViolations(context) {
  const { filePath, sanitizedSource } = context;
  const jobsIndex = sanitizedSource.search(TOP_LEVEL_JOBS_PATTERN);
  const workflowHeader = jobsIndex >= 0 ? sanitizedSource.slice(0, jobsIndex) : sanitizedSource;
  if (!ID_TOKEN_WRITE_PATTERN.test(workflowHeader)) return [];
  const index = sanitizedSource.search(ID_TOKEN_WRITE_PATTERN);
  return [{
    filePath,
    event: 'workflow-scoped id-token',
    description: 'id-token: write must be scoped to a publish-only job, not the entire workflow',
    expression: 'top-level id-token: write',
    line: lineNumberAt(sanitizedSource, index),
  }];
}

function makeScriptContext(rawSource, filePath, scalarNode, rootText, rootOffsetBase, analysis) {
  return { rawSource, filePath, scalarNode, rootText, rootOffsetBase, analysis };
}

function makeUnresolvedScriptContext(rawSource, filePath, scalarNode, rootText, rootOffsetBase) {
  return {
    rawSource,
    filePath,
    scalarNode,
    rootText,
    rootOffsetBase,
    analysis: null,
    unresolved: true,
  };
}

function buildGithubScriptContext(rawSource, filePath, script, command) {
  if (command.unresolved) {
    return makeUnresolvedScriptContext(
      rawSource,
      filePath,
      script.node,
      script.text,
      command.start,
    );
  }
  return makeScriptContext(
    rawSource,
    filePath,
    script.node,
    script.text,
    command.start,
    analyzeShell(command.text),
  );
}

function buildContextsForScript(rawSource, filePath, script) {
  if (script.kind === 'run') {
    return [makeScriptContext(rawSource, filePath, script.node, script.text, 0, analyzeShell(script.text))];
  }
  return extractJavaScriptCommandStrings(script.text)
    .map(command => buildGithubScriptContext(rawSource, filePath, script, command));
}

function buildScriptContexts(rawSource, filePath, documents) {
  return collectExecutableScripts(documents)
    .flatMap(script => buildContextsForScript(rawSource, filePath, script));
}

function findInstallInvocations(words) {
  return words.slice(0, -1).flatMap((word, i) => {
    const name = word.value.replace(/^.*\//, '');
    const rule = UNSAFE_INSTALL_RULES.find(
      candidate => candidate.command === name && candidate.subcommand === words[i + 1].value,
    );
    return rule ? [{ rule, commandWord: word, subcommandWord: words[i + 1] }] : [];
  });
}

function buildInstallViolation(scriptContext, fragment, command, invocation) {
  const { rawSource, scalarNode, rootText, rootOffsetBase, filePath } = scriptContext;
  const text = fragment.analysis.text;
  const start = invocation.commandWord.start;
  const rootIndex = rootOffsetBase + fragment.offset + start;
  const snippet = firstTokenAt(text, start);
  return {
    filePath,
    event: 'dependency install scripts',
    description: `workflow dependency installs must not run lifecycle scripts: ${invocation.rule.description}`,
    expression: text.slice(start, invocation.subcommandWord.end).trim(),
    line: lineForDecodedOffset(rawSource, scalarNode, rootText, rootIndex, snippet),
  };
}

function installViolationsForFragment(scriptContext, fragment) {
  return fragment.analysis.commands.flatMap(command => {
    const flags = [
      ...command.words.map(word => word.value),
      ...command.substitutedWords,
    ];
    return findInstallInvocations(command.words)
      .filter(invocation => !flags.includes(invocation.rule.flag))
      .map(invocation => buildInstallViolation(scriptContext, fragment, command, invocation));
  });
}

function makeUnresolvedViolation(scriptContext) {
  const { rawSource, filePath, scalarNode, rootText, rootOffsetBase } = scriptContext;
  const snippet = firstTokenAt(rootText, rootOffsetBase);
  return {
    filePath,
    event: 'dependency install scripts',
    description: 'workflow dependency installs must not run lifecycle scripts: github-script command cannot be statically checked',
    expression: 'unresolved github-script command',
    line: lineForDecodedOffset(rawSource, scalarNode, rootText, rootOffsetBase, snippet),
  };
}

function collectInstallViolations(context) {
  const scriptContexts = buildScriptContexts(context.rawSource, context.filePath, context.documents);
  return scriptContexts.flatMap(scriptContext => {
    if (scriptContext.unresolved) return [makeUnresolvedViolation(scriptContext)];
    return flattenShellAnalysis(scriptContext.analysis)
      .flatMap(fragment => installViolationsForFragment(scriptContext, fragment));
  });
}

function makeAuditHit(scriptContext, fragment, match) {
  const { rawSource, scalarNode, rootText, rootOffsetBase } = scriptContext;
  const rootIndex = rootOffsetBase + fragment.offset + match.index;
  const snippet = firstTokenAt(fragment.analysis.text, match.index);
  return {
    line: lineForDecodedOffset(rawSource, scalarNode, rootText, rootIndex, snippet),
  };
}

function scanAuditInFragment(scriptContext, state, fragment) {
  const clean = fragment.analysis.clean;
  const hasSignatures = state.hasSignatures || NPM_AUDIT_SIGNATURES_PATTERN.test(clean);
  if (state.auditHit) {
    return { auditHit: state.auditHit, hasSignatures };
  }
  const match = clean.match(NPM_AUDIT_PATTERN);
  const auditHit = match && match.index !== undefined
    ? makeAuditHit(scriptContext, fragment, match)
    : null;
  return { auditHit, hasSignatures };
}

function scanAuditInScriptContext(scriptContext, state) {
  return flattenShellAnalysis(scriptContext.analysis)
    .reduce((current, fragment) => scanAuditInFragment(scriptContext, current, fragment), state);
}

function collectAuditViolations(context) {
  const scriptContexts = buildScriptContexts(context.rawSource, context.filePath, context.documents)
    .filter(scriptContext => !scriptContext.unresolved);
  const state = scriptContexts.reduce(
    (current, scriptContext) => scanAuditInScriptContext(scriptContext, current),
    { auditHit: null, hasSignatures: false },
  );
  if (!state.auditHit || state.hasSignatures) return [];
  return [{
    filePath: context.filePath,
    event: 'npm audit signatures',
    description: 'workflows that run npm audit must also verify registry signatures',
    expression: 'npm audit without npm audit signatures',
    line: state.auditHit.line,
  }];
}

function makeCacheViolation(context, event, description, expression, pattern) {
  const source = context.sanitizedSource;
  return {
    filePath: context.filePath,
    event,
    description,
    expression,
    line: lineNumberAt(source, source.search(pattern)),
  };
}

function collectCacheViolations(context) {
  const source = context.sanitizedSource;
  if (!ACTIONS_CACHE_PATTERN.test(source)) return [];
  const hasIdToken = ID_TOKEN_WRITE_PATTERN.test(source);
  const hasPrTarget = PULL_REQUEST_TARGET_PATTERN.test(source);
  const idTokenViolation = makeCacheViolation(
    context,
    'id-token cache',
    'workflows with id-token: write must not restore or save shared dependency caches',
    'id-token: write + actions/cache',
    ID_TOKEN_WRITE_PATTERN,
  );
  const cacheViolation = makeCacheViolation(
    context,
    'dependency cache',
    'GitHub Actions dependency caches are disabled during active supply-chain hardening',
    'actions/cache',
    ACTIONS_CACHE_PATTERN,
  );
  const prViolation = makeCacheViolation(
    context,
    'pull_request_target cache',
    'pull_request_target workflows must not restore or save shared dependency caches',
    'pull_request_target + actions/cache',
    PULL_REQUEST_TARGET_PATTERN,
  );
  return [
    ...(hasIdToken ? [idTokenViolation] : []),
    cacheViolation,
    ...(hasPrTarget ? [prViolation] : []),
  ];
}

function makeParseErrorViolation(context, error) {
  const line = error && error.mark && Number.isInteger(error.mark.line)
    ? error.mark.line + 1
    : 1;
  const reason = error && error.reason ? error.reason : String(error && error.message || error);
  return {
    filePath: context.filePath,
    event: 'yaml parse error',
    description: `workflow YAML must parse cleanly: ${reason}`,
    expression: reason,
    line,
  };
}

function findViolations(filePath, rawSource) {
  const sanitizedSource = stripYamlComments(rawSource);
  const parsed = parseWorkflowDocuments(rawSource);
  const context = { filePath, rawSource, sanitizedSource, documents: parsed.documents };
  if (!parsed.ok) {
    return [makeParseErrorViolation(context, parsed.error)];
  }
  return [
    ...collectCheckoutRuleViolations(context),
    ...collectWriteCheckoutViolations(context),
    ...collectWorkflowScopeViolations(context),
    ...collectInstallViolations(context),
    ...collectCacheViolations(context),
    ...collectAuditViolations(context),
  ];
}

function validateWorkflowSecurity(workflowsDir = DEFAULT_WORKFLOWS_DIR) {
  const files = getWorkflowFiles(workflowsDir);
  const violations = files.flatMap(filePath =>
    findViolations(filePath, fs.readFileSync(filePath, 'utf8')));

  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(
        `ERROR: ${path.basename(violation.filePath)}:${violation.line} - ${violation.description}`,
      );
      console.error(`  Unsafe expression: ${violation.expression}`);
    }
    return 1;
  }

  console.log(`Validated workflow security for ${files.length} workflow files`);
  return 0;
}

if (require.main === module) {
  process.exit(validateWorkflowSecurity(process.env.ECC_WORKFLOWS_DIR || DEFAULT_WORKFLOWS_DIR));
}

module.exports = {
  DEFAULT_WORKFLOWS_DIR,
  extractCheckoutSteps,
  findViolations,
  validateWorkflowSecurity,
};
