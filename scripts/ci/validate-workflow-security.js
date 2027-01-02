#!/usr/bin/env node
/**
 * Reject unsafe GitHub Actions patterns that execute or checkout untrusted PR code
 * from privileged events such as workflow_run or pull_request_target.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { createBudget, scanShell } = require('../hooks/lib/shell-scan');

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

function hasSafeInstallOption(args, safeOption) {
  const [optionName, safeValue] = safeOption.split('=');
  let effectiveValue;

  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--') break;

    if (argument === optionName) {
      if (safeValue === undefined) {
        effectiveValue = true;
      } else {
        const nextValue = args[index + 1];
        if (nextValue !== undefined && !nextValue.startsWith('-')) {
          effectiveValue = nextValue === safeValue;
          index++;
        }
      }
      continue;
    }

    if (argument.startsWith(`${optionName}=`)) {
      effectiveValue = argument.slice(optionName.length + 1) === (safeValue ?? 'true');
      continue;
    }

    if (safeValue === undefined && argument === `--no-${optionName.slice(2)}`) {
      effectiveValue = false;
    }
  }

  return effectiveValue === true;
}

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
  const scan = scanShell(script, createBudget(script.length));
  const commands = scan.commands.map(command => command.words.map(word => word.value));
  for (const nested of scan.nested) commands.push(...splitShellCommandsDeep(nested));
  return commands;
}

/** Split the literal argument language used by GNU env's -S option. */
function splitEnvString(value) {
  const words = [];
  let word = '';
  let quote = null;
  let escaped = false;
  let began = false;

  const pushWord = () => {
    if (began) words.push(word);
    word = '';
    began = false;
  };

  for (const char of value) {
    if (escaped) {
      word += char;
      began = true;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      began = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      began = true;
      continue;
    }
    if (/\s/.test(char)) {
      pushWord();
      continue;
    }
    word += char;
    began = true;
  }
  if (escaped) word += '\\';
  pushWord();
  return words;
}

/** Include commands passed through GNU env's split-string option. */
function splitEnvCommand(words) {
  let commandOffset = 0;
  while (
    commandOffset < words.length
    && (
      /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[commandOffset] || '')
      || ['if', 'elif', 'else', 'then', 'while', 'until', 'do', '{', '!'].includes(words[commandOffset]?.toLowerCase())
    )
  ) commandOffset++;
  if (words[commandOffset]?.toLowerCase() !== 'env') return [];

  for (let optionOffset = commandOffset + 1; optionOffset < words.length; optionOffset++) {
    const option = words[optionOffset];
    if (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(option || '')) continue;
    if (['-i', '--ignore-environment', '-0', '--null', '-v', '--debug'].includes(option)) continue;
    if (['-u', '--unset', '-C', '--chdir'].includes(option)) {
      optionOffset++;
      continue;
    }
    if (/^--(?:unset|chdir)=/.test(option || '')) continue;
    let splitString;
    let trailingArgsOffset;
    if (option === '-S' || option === '--split-string') {
      splitString = words[optionOffset + 1] || '';
      trailingArgsOffset = optionOffset + 2;
    } else if (option.startsWith('--split-string=')) {
      splitString = option.slice('--split-string='.length);
      trailingArgsOffset = optionOffset + 1;
    } else if (option.startsWith('-S') && option.length > 2) {
      splitString = option.slice(2);
      trailingArgsOffset = optionOffset + 1;
    }
    if (splitString !== undefined) {
      const command = splitEnvString(splitString);
      if (command.length) command.push(...words.slice(trailingArgsOffset));
      return command.length ? [command] : [];
    }
    if (option === '--') break;
    if (!option.startsWith('-')) break;
  }
  return [];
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
      const commandCandidates = [words, ...splitEnvCommand(words)];
      for (const candidateWords of commandCandidates) {
        for (const installRule of UNSAFE_INSTALL_PATTERNS) {
          let commandOffset = 0;
          while (commandOffset < candidateWords.length) {
            const prefix = candidateWords[commandOffset]?.toLowerCase();
            if (
              /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(candidateWords[commandOffset] || '')
              || [
                'if', 'elif', 'else', 'then', 'while', 'until', 'do', '{', '!',
                'command', 'exec', 'builtin', 'nohup', 'time',
              ].includes(prefix)
              || /^[^\s()]+\)$/.test(candidateWords[commandOffset] || '')
            ) {
              commandOffset++;
              continue;
            }
            if (prefix === 'env') {
              commandOffset++;
              while (commandOffset < candidateWords.length) {
                const envOption = candidateWords[commandOffset];
                if (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(candidateWords[commandOffset] || '')) {
                  commandOffset++;
                  continue;
                }
                if (['-i', '--ignore-environment', '-0', '--null', '-v', '--debug'].includes(envOption)) {
                  commandOffset++;
                  continue;
                }
                if (['-u', '--unset', '-C', '--chdir'].includes(envOption)) {
                  commandOffset += 2;
                  continue;
                }
                if (/^--(?:unset|chdir)=/.test(envOption || '')) {
                  commandOffset++;
                  continue;
                }
                if (envOption === '--') commandOffset++;
                break;
              }
              continue;
            }
            break;
          }
          const commandWords = candidateWords.slice(commandOffset);
          const matchesCommand = installRule.command.every((part, index) => {
            const actual = commandWords[index]?.toLowerCase();
            return Array.isArray(part) ? part.includes(actual) : part === actual;
          });
          const installArgs = commandWords.slice(installRule.command.length);
          if (matchesCommand && !hasSafeInstallOption(installArgs, installRule.safeOption)) {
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
