#!/usr/bin/env node
/**
 * Reject unsafe GitHub Actions patterns that execute or checkout untrusted PR code
 * from privileged events such as workflow_run or pull_request_target.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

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
    // Even without the standard `github.event.pull_request.head.*` expression,
    // a checkout under `pull_request_target` that fetches a `refs/pull/<N>/{head,merge}`
    // ref pulls attacker-controlled code into a workflow with write-scoped
    // tokens. GitHub's security guidance treats both forms equivalently;
    // we match the ref value directly so any interpolation that resolves
    // to such a ref (`refs/pull/${{ github.event.pull_request.number }}/merge`,
    // a hardcoded `refs/pull/123/head`, a `${{ env.X }}` that the maintainer
    // assumes is safe, etc.) trips the same rule.
    refPattern: /^\s*ref:\s*['"]?[^'"\n]*refs\/(?:remotes\/)?pull\/[^'"\n\s]+/m,
  },
];

const WRITE_PERMISSION_PATTERN = /^\s*(?:contents|issues|pull-requests|actions|checks|deployments|discussions|id-token|packages|pages|repository-projects|security-events|statuses):\s*write\b/m;
// `permissions: write-all` is GitHub Actions' shorthand for granting every
// scope write access. The named-scope pattern above misses it because there
// is no scope name on the left of the colon — just the literal `write-all`
// value at the permissions key. Treat both as equivalent for the purposes
// of the persist-credentials gate below. The optional single/double quotes
// match valid YAML `permissions: "write-all"` / `'write-all'` forms.
const WRITE_ALL_PATTERN = /^\s*permissions:\s*["']?write-all["']?\s*$/m;
const NPM_AUDIT_PATTERN = /\bnpm\s+audit\b(?!\s+signatures\b)/;
const NPM_AUDIT_SIGNATURES_PATTERN = /\bnpm\s+audit\s+signatures\b/;
const ACTIONS_CACHE_PATTERN = /uses:\s*['"]?actions\/cache@/m;
const ID_TOKEN_WRITE_PATTERN = /^\s*id-token:\s*write\b/m;
const TOP_LEVEL_JOBS_PATTERN = /^jobs:\s*$/m;
const UNSAFE_INSTALL_PATTERNS = [
  {
    command: ['npm', 'ci'],
    safeOption: '--ignore-scripts',
    description: 'npm ci must include --ignore-scripts',
  },
  {
    command: ['npm', ['install', 'i']],
    safeOption: '--ignore-scripts',
    description: 'npm install must include --ignore-scripts',
  },
  {
    command: ['pnpm', ['install', 'i']],
    safeOption: '--ignore-scripts',
    description: 'pnpm install must include --ignore-scripts',
  },
  {
    command: ['yarn', 'install'],
    safeOption: '--mode=skip-build',
    description: 'yarn install must use --mode=skip-build',
  },
  {
    command: ['bun', ['install', 'i']],
    safeOption: '--ignore-scripts',
    description: 'bun install must include --ignore-scripts',
  },
];

function stripComments(source) {
  const lines = source.split(/(\r?\n)/);
  const strippedLines = lines.map(line => {
    if (line === '\n' || line === '\r\n') return line;
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let commentStart = -1;

    for (let i = 0; i < line.length; i++) {
      const char = line[i];

      if (char === "'" && !inDoubleQuote) {
        let backslashes = 0;
        let k = i - 1;
        while (k >= 0 && line[k] === '\\') {
          backslashes++;
          k--;
        }
        if (backslashes % 2 === 0) {
          inSingleQuote = !inSingleQuote;
        }
      } else if (char === '"' && !inSingleQuote) {
        let backslashes = 0;
        let k = i - 1;
        while (k >= 0 && line[k] === '\\') {
          backslashes++;
          k--;
        }
        if (backslashes % 2 === 0) {
          inDoubleQuote = !inDoubleQuote;
        }
      } else if (
        char === '#'
        && !inSingleQuote
        && !inDoubleQuote
        && (i === 0 || /\s/.test(line[i - 1]))
      ) {
        commentStart = i;
        break;
      }
    }

    if (commentStart >= 0) {
      return line.slice(0, commentStart).padEnd(line.length, ' ');
    }
    return line;
  });

  return strippedLines.join('');
}

/** Split a shell script into commands and words while honoring quotes and comments. */
function splitShellCommands(script) {
  const commands = [];
  let words = [];
  let word = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;
  let atWordStart = true;

  const pushWord = () => {
    if (!atWordStart) words.push(word);
    word = '';
    atWordStart = true;
  };
  const pushCommand = () => {
    pushWord();
    if (words.length) commands.push(words);
    words = [];
  };

  for (let i = 0; i < script.length; i++) {
    const char = script[i];
    if (escaped) {
      escaped = false;
      if (char !== '\n' && char !== '\r') {
        word += char;
        atWordStart = false;
      }
      continue;
    }
    if (char === '\\' && !inSingleQuote) {
      escaped = true;
      continue;
    }
    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      atWordStart = false;
      continue;
    }
    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      atWordStart = false;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote) {
      if (
        char === '#'
        && (
          atWordStart
          || (script[i - 1] === '(' && ['$','<','>'].includes(script[i - 2]))
        )
      ) {
        while (i < script.length && script[i] !== '\n') i++;
        pushCommand();
        continue;
      }
      if (char === '\n' || char === ';' || char === '&' || char === '|') {
        pushCommand();
        if ((char === '&' || char === '|') && script[i + 1] === char) i++;
        continue;
      }
      if (/\s/.test(char)) {
        pushWord();
        continue;
      }
    }
    word += char;
    atWordStart = false;
  }
  if (escaped) word += '\\';
  pushCommand();
  return commands;
}

/** Include commands executed inside shell command substitutions. */
function splitShellCommandsDeep(script) {
  const commands = splitShellCommands(script);
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;
  let atWordStart = true;

  for (let i = 0; i < script.length - 1; i++) {
    const char = script[i];
    if (escaped) {
      escaped = false;
      if (char !== '\n' && char !== '\r') atWordStart = false;
      continue;
    }
    if (char === '\\' && !inSingleQuote) {
      escaped = true;
      continue;
    }
    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      atWordStart = false;
      continue;
    }
    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      atWordStart = false;
      continue;
    }
    if (
      char === '#'
      && !inSingleQuote
      && !inDoubleQuote
      && (
        atWordStart
        || (script[i - 1] === '(' && ['$','<','>'].includes(script[i - 2]))
      )
    ) {
      while (i < script.length && script[i] !== '\n') i++;
      atWordStart = true;
      continue;
    }
    if (/\s/.test(char) || char === ';' || char === '&' || char === '|') {
      atWordStart = true;
    } else if (
      char === '$'
      || ((char === '<' || char === '>') && script[i + 1] === '(')
    ) {
      atWordStart = false;
    } else {
      atWordStart = false;
    }
    if (
      (char !== '$' && char !== '<' && char !== '>')
      || script[i + 1] !== '('
      || inSingleQuote
      || (char !== '$' && inDoubleQuote)
    ) continue;

    let depth = 1;
    let nestedSingle = false;
    let nestedDouble = false;
    let nestedEscaped = false;
    let end = i + 2;
    for (; end < script.length && depth > 0; end++) {
      const nestedChar = script[end];
      if (nestedEscaped) {
        nestedEscaped = false;
      } else if (nestedChar === '\\' && !nestedSingle) {
        nestedEscaped = true;
      } else if (nestedChar === "'" && !nestedDouble) {
        nestedSingle = !nestedSingle;
      } else if (nestedChar === '"' && !nestedSingle) {
        nestedDouble = !nestedDouble;
      } else if (!nestedSingle && !nestedDouble && nestedChar === '(') {
        depth++;
      } else if (!nestedSingle && !nestedDouble && nestedChar === ')') {
        depth--;
      }
    }
    if (depth === 0) {
      commands.push(...splitShellCommandsDeep(script.slice(i + 2, end - 1)));
      i = end - 1;
    }
  }
  return commands;
}

/** Collect job steps from a parsed GitHub Actions workflow. */
function getWorkflowSteps(workflow) {
  const steps = [];
  for (const job of Object.values(workflow?.jobs || {})) {
    if (Array.isArray(job?.steps)) steps.push(...job.steps);
  }
  return steps;
}

function getWorkflowFiles(workflowsDir) {
  if (!fs.existsSync(workflowsDir)) {
    return [];
  }

  return fs.readdirSync(workflowsDir)
    .filter(file => /\.(?:yml|yaml)$/i.test(file))
    .map(file => path.join(workflowsDir, file))
    .sort();
}

function getLineNumber(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

function extractCheckoutSteps(source) {
  const blocks = [];
  const lines = source.split(/\r?\n/);
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!line.trim()) {
      if (current) {
        current.lines.push(line);
      }
      continue;
    }

    const stepStart = line.match(/^(\s*)-\s+/);
    const lineIndent = line.match(/^(\s*)/)[1].length;

    if (current) {
      if (lineIndent === current.indent && stepStart) {
        blocks.push(current);
        current = {
          indent: lineIndent,
          startLine: i + 1,
          lines: [line],
        };
      } else if (lineIndent <= current.indent && !stepStart) {
        blocks.push(current);
        current = null;
      } else {
        current.lines.push(line);
      }
    } else if (stepStart) {
      current = {
        indent: stepStart[1].length,
        startLine: i + 1,
        lines: [line],
      };
    }
  }

  if (current) {
    blocks.push(current);
  }

  return blocks
    .map(block => ({
      startLine: block.startLine,
      text: block.lines.join('\n'),
    }))
    .filter(block => /["']?uses["']?:\s*['"]?actions\/checkout@/m.test(block.text));
}

function findViolations(filePath, source) {
  const cleanSource = stripComments(source);
  const violations = [];
  const checkoutSteps = extractCheckoutSteps(cleanSource);
  let parsedSteps = [];
  try {
    parsedSteps = getWorkflowSteps(yaml.load(source) || {});
  } catch (error) {
    violations.push({
      filePath,
      event: 'workflow YAML parsing',
      description: 'workflow YAML must parse before security checks can be applied',
      expression: error.message,
      line: error.mark?.line !== undefined ? error.mark.line + 1 : 1,
    });
  }
  const jobsIndex = cleanSource.search(TOP_LEVEL_JOBS_PATTERN);
  const workflowHeader = jobsIndex >= 0 ? cleanSource.slice(0, jobsIndex) : cleanSource;

  for (const rule of RULES) {
    if (!rule.eventPattern.test(cleanSource)) {
      continue;
    }

    for (const step of checkoutSteps) {
      // Track whether the expression-based rule already produced a
      // violation for this step. If it did, skip the refPattern fallback
      // — a `refs/pull/${{ github.event.pull_request.head.sha }}/merge`
      // value matches both patterns under the same rule, and the second
      // push would print a duplicate ERROR line that says exactly the
      // same thing with a different `expression:` echo.
      let stepFlagged = false;
      for (const match of step.text.matchAll(rule.expressionPattern)) {
        violations.push({
          filePath,
          event: rule.event,
          description: rule.description,
          expression: match[0],
          line: step.startLine + getLineNumber(step.text, match.index) - 1,
        });
        stepFlagged = true;
      }
      if (rule.refPattern && !stepFlagged) {
        const refMatch = step.text.match(rule.refPattern);
        if (refMatch) {
          violations.push({
            filePath,
            event: rule.event,
            description: rule.description,
            expression: refMatch[0].trim(),
            line: step.startLine + getLineNumber(step.text, refMatch.index) - 1,
          });
        }
      }
    }
  }

  if (WRITE_PERMISSION_PATTERN.test(cleanSource) || WRITE_ALL_PATTERN.test(cleanSource)) {
    const parsedCheckoutSteps = parsedSteps.filter(item => /^actions\/checkout@/.test(item?.uses || ''));
    for (const [index, parsedStep] of parsedCheckoutSteps.entries()) {
      const step = checkoutSteps[index];
      const persistCredentials = parsedStep?.with?.['persist-credentials'];
      if (persistCredentials !== false && persistCredentials !== 'false') {
        violations.push({
          filePath,
          event: 'write-permission checkout',
          description: 'workflows with write permissions must disable checkout credential persistence',
          expression: 'actions/checkout without persist-credentials: false',
          line: step?.startLine || 1,
        });
      }
    }

  }

  if (ID_TOKEN_WRITE_PATTERN.test(workflowHeader)) {
    violations.push({
      filePath,
      event: 'workflow-scoped id-token',
      description: 'id-token: write must be scoped to a publish-only job, not the entire workflow',
      expression: 'top-level id-token: write',
      line: getLineNumber(source, cleanSource.search(ID_TOKEN_WRITE_PATTERN)),
    });
  }

  let scriptSearchOffset = 0;
  const runScripts = parsedSteps.filter(step => typeof step?.run === 'string').map(step => step.run);
  for (const script of runScripts) {
    const firstLine = script.split(/\r?\n/).find(line => line.trim())?.trim() || '';
    const firstLineIndex = cleanSource.indexOf(firstLine, scriptSearchOffset);
    const scriptLine = firstLineIndex >= 0 ? getLineNumber(cleanSource, firstLineIndex) : 1;
    if (firstLineIndex >= 0) scriptSearchOffset = firstLineIndex + firstLine.length;
    let commandSearchOffset = firstLineIndex >= 0 ? firstLineIndex : scriptSearchOffset;
    for (const words of splitShellCommandsDeep(script)) {
      for (const installRule of UNSAFE_INSTALL_PATTERNS) {
        let commandOffset = 0;
        while (commandOffset < words.length) {
          const prefix = words[commandOffset]?.toLowerCase();
          if (
            /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[commandOffset] || '')
            || ['then', 'do', '{', 'command', 'exec', 'builtin', 'nohup', 'time'].includes(prefix)
            || /^[^\s()]+\)$/.test(words[commandOffset] || '')
          ) {
            commandOffset++;
            continue;
          }
          if (prefix === 'env') {
            commandOffset++;
            while (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[commandOffset] || '')) commandOffset++;
            continue;
          }
          break;
        }
        const commandWords = words.slice(commandOffset);
        const matchesCommand = installRule.command.every((part, index) => {
          const actual = commandWords[index]?.toLowerCase();
          return Array.isArray(part) ? part.includes(actual) : part === actual;
        });
        if (matchesCommand && !commandWords.slice(installRule.command.length).includes(installRule.safeOption)) {
          const expression = commandWords.slice(0, installRule.command.length).join(' ');
          const commandIndex = cleanSource.indexOf(expression, commandSearchOffset);
          if (commandIndex >= 0) commandSearchOffset = commandIndex + expression.length;
          violations.push({
            filePath,
            event: 'dependency install scripts',
            description: `workflow dependency installs must not run lifecycle scripts: ${installRule.description}`,
            expression,
            line: commandIndex >= 0 ? getLineNumber(cleanSource, commandIndex) : scriptLine,
          });
        }
      }
    }
  }

  if (ID_TOKEN_WRITE_PATTERN.test(cleanSource) && ACTIONS_CACHE_PATTERN.test(cleanSource)) {
    violations.push({
      filePath,
      event: 'id-token cache',
      description: 'workflows with id-token: write must not restore or save shared dependency caches',
      expression: 'id-token: write + actions/cache',
      line: getLineNumber(source, cleanSource.search(ID_TOKEN_WRITE_PATTERN)),
    });
  }

  if (ACTIONS_CACHE_PATTERN.test(cleanSource)) {
    violations.push({
      filePath,
      event: 'dependency cache',
      description: 'GitHub Actions dependency caches are disabled during active supply-chain hardening',
      expression: 'actions/cache',
      line: getLineNumber(source, cleanSource.search(ACTIONS_CACHE_PATTERN)),
    });
  }

  if (/\bpull_request_target\s*:/m.test(cleanSource) && ACTIONS_CACHE_PATTERN.test(cleanSource)) {
    violations.push({
      filePath,
      event: 'pull_request_target cache',
      description: 'pull_request_target workflows must not restore or save shared dependency caches',
      expression: 'pull_request_target + actions/cache',
      line: getLineNumber(source, cleanSource.search(/\bpull_request_target\s*:/m)),
    });
  }

  if (NPM_AUDIT_PATTERN.test(cleanSource) && !NPM_AUDIT_SIGNATURES_PATTERN.test(cleanSource)) {
    violations.push({
      filePath,
      event: 'npm audit signatures',
      description: 'workflows that run npm audit must also verify registry signatures',
      expression: 'npm audit without npm audit signatures',
      line: getLineNumber(source, cleanSource.search(NPM_AUDIT_PATTERN)),
    });
  }

  return violations;
}

function validateWorkflowSecurity(workflowsDir = DEFAULT_WORKFLOWS_DIR) {
  const files = getWorkflowFiles(workflowsDir);
  const violations = [];

  for (const filePath of files) {
    const source = fs.readFileSync(filePath, 'utf8');
    violations.push(...findViolations(filePath, source));
  }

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
  stripComments,
  validateWorkflowSecurity,
};
