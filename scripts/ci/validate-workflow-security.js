#!/usr/bin/env node
/**
 * Reject unsafe GitHub Actions patterns that execute or checkout untrusted PR code
 * from privileged events such as workflow_run or pull_request_target.
 */

const fs = require('fs');
const path = require('path');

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
    pattern: /\bnpm\s+ci\b/g,
    guard: '--ignore-scripts',
    description: 'npm ci must include --ignore-scripts',
  },
  {
    pattern: /\bnpm\s+(?:install|i)\b/g,
    guard: '--ignore-scripts',
    description: 'npm install must include --ignore-scripts',
  },
  {
    pattern: /\bpnpm\s+(?:install|i)\b/g,
    guard: '--ignore-scripts',
    description: 'pnpm install must include --ignore-scripts',
  },
  {
    pattern: /\byarn\s+install\b/g,
    guard: '--mode=skip-build',
    description: 'yarn install must use --mode=skip-build',
  },
  {
    pattern: /\bbun\s+(?:install|i)\b/g,
    guard: '--ignore-scripts',
    description: 'bun install must include --ignore-scripts',
  },
];
const PERSIST_CREDENTIALS_FALSE_PATTERN = /^\s*persist-credentials:\s*['"]?false['"]?\s*$/m;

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

function stripComments(source) {
  return source.replace(/[^\r\n]*/g, line => {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (quote === '"' && ch === '\\') {
          i++;
        } else if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i) + ' '.repeat(line.length - i);
      }
    }
    return line;
  });
}

function parseYamlQuotedValue(value) {
  const quote = value[0];
  if (quote !== '"' && quote !== "'") {
    return value;
  }

  let result = '';
  for (let i = 1; i < value.length; i++) {
    const ch = value[i];
    if (quote === "'") {
      if (ch === "'") {
        if (value[i + 1] === "'") {
          result += "'";
          i++;
          continue;
        }
        return result;
      }
      result += ch;
      continue;
    }
    if (ch === '"') {
      return result;
    }
    if (ch !== '\\') {
      result += ch;
      continue;
    }
    const next = value[i + 1];
    if (next === undefined) {
      break;
    }
    i++;
    if (next === 'n') result += '\n';
    else if (next === 'r') result += '\r';
    else if (next === 't') result += '\t';
    else if (next === '"' || next === '\\' || next === '/') result += next;
    else result += next;
  }
  return result;
}

function stripShellComments(line) {
  let quote = null;
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
        out += line[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      out += ch + line[++i];
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;&|()<>]/.test(line[i - 1]))) {
      out += ' '.repeat(line.length - i);
      break;
    }
    out += ch;
  }
  return out;
}

function extractRunCommandLines(source) {
  const lines = source.split(/\r?\n/);
  const commandLines = [];
  const runPattern = /^(\s*(?:-\s+)?)(run:\s*)(.*)$/;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(runPattern);
    if (!match) {
      continue;
    }

    const runIndent = match[1].length;
    const rawValue = match[3].trim();
    if (/^[|>][+-]?\s*$/.test(rawValue)) {
      let j = i + 1;
      for (; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() !== '' && line.match(/^\s*/)[0].length <= runIndent) {
          break;
        }
        if (line.trim() !== '') {
          commandLines.push({ line: j + 1, text: stripShellComments(line) });
        }
      }
      i = j - 1;
      continue;
    }

    const decoded = parseYamlQuotedValue(rawValue);
    commandLines.push({ line: i + 1, text: stripShellComments(decoded) });
  }

  return commandLines;
}

function isQuotedAt(text, index) {
  let quote = null;
  for (let i = 0; i < index; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (ch === '\\') {
      i++;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return quote !== null;
}

function findShellSeparator(text, startIndex) {
  let quote = null;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (ch === '\\') {
      i++;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\r' || ch === '\n') {
      return i;
    }
  }
  return text.length;
}

function extractCheckoutSteps(source) {
  const blocks = [];
  const lines = stripComments(source).split(/\r?\n/);
  let current = null;

  const closeCurrent = () => {
    if (current) {
      blocks.push(current);
      current = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const stepStart = line.match(/^(\s*)-\s+/);

    if (stepStart) {
      const indent = stepStart[1].length;
      if (current && indent <= current.indent) {
        closeCurrent();
      }
      if (current) {
        // Deeper-indented `- ` bullets (e.g. block scalar content) stay
        // inside the active step instead of splitting it.
        current.lines.push(line);
      } else {
        current = {
          indent,
          startLine: i + 1,
          lines: [line],
        };
      }
      continue;
    }

    if (current) {
      const indent = line.match(/^\s*/)[0].length;
      if (line.trim() !== '' && indent <= current.indent) {
        // Dedent back to a parent key (e.g. a new job) closes the step.
        closeCurrent();
        continue;
      }
      current.lines.push(line);
    }
  }

  closeCurrent();

  return blocks
    .map(block => ({
      startLine: block.startLine,
      text: block.lines.join('\n'),
    }))
    .filter(block => /uses:\s*['"]?actions\/checkout@/m.test(block.text));
}

function collectInstallViolations(filePath, commandLines) {
  const violations = [];
  for (const installRule of UNSAFE_INSTALL_PATTERNS) {
    for (const command of commandLines) {
      for (const match of command.text.matchAll(installRule.pattern)) {
        if (isQuotedAt(command.text, match.index)) {
          continue;
        }
        const commandEnd = match.index + match[0].length;
        const separator = findShellSeparator(command.text, commandEnd);
        if (command.text.slice(commandEnd, separator).includes(installRule.guard)) {
          continue;
        }
        violations.push({
          filePath,
          event: 'dependency install scripts',
          description: `workflow dependency installs must not run lifecycle scripts: ${installRule.description}`,
          expression: match[0],
          line: command.line,
        });
      }
    }
  }
  return violations;
}

function findViolations(filePath, source) {
  const cleaned = stripComments(source);
  const violations = [];
  const commandLines = extractRunCommandLines(cleaned);
  const checkoutSteps = extractCheckoutSteps(cleaned);
  const jobsIndex = cleaned.search(TOP_LEVEL_JOBS_PATTERN);
  const workflowHeader = jobsIndex >= 0 ? cleaned.slice(0, jobsIndex) : cleaned;

  for (const rule of RULES) {
    if (!rule.eventPattern.test(cleaned)) {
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

  if (WRITE_PERMISSION_PATTERN.test(cleaned) || WRITE_ALL_PATTERN.test(cleaned)) {
    for (const step of checkoutSteps) {
      if (!PERSIST_CREDENTIALS_FALSE_PATTERN.test(step.text)) {
        violations.push({
          filePath,
          event: 'write-permission checkout',
          description: 'workflows with write permissions must disable checkout credential persistence',
          expression: 'actions/checkout without persist-credentials: false',
          line: step.startLine,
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
      line: getLineNumber(cleaned, cleaned.search(ID_TOKEN_WRITE_PATTERN)),
    });
  }

  violations.push(...collectInstallViolations(filePath, commandLines));

  if (ID_TOKEN_WRITE_PATTERN.test(cleaned) && ACTIONS_CACHE_PATTERN.test(cleaned)) {
    violations.push({
      filePath,
      event: 'id-token cache',
      description: 'workflows with id-token: write must not restore or save shared dependency caches',
      expression: 'id-token: write + actions/cache',
      line: getLineNumber(cleaned, cleaned.search(ID_TOKEN_WRITE_PATTERN)),
    });
  }

  if (ACTIONS_CACHE_PATTERN.test(cleaned)) {
    violations.push({
      filePath,
      event: 'dependency cache',
      description: 'GitHub Actions dependency caches are disabled during active supply-chain hardening',
      expression: 'actions/cache',
      line: getLineNumber(cleaned, cleaned.search(ACTIONS_CACHE_PATTERN)),
    });
  }

  if (/\bpull_request_target\s*:/m.test(cleaned) && ACTIONS_CACHE_PATTERN.test(cleaned)) {
    violations.push({
      filePath,
      event: 'pull_request_target cache',
      description: 'pull_request_target workflows must not restore or save shared dependency caches',
      expression: 'pull_request_target + actions/cache',
      line: getLineNumber(cleaned, cleaned.search(/\bpull_request_target\s*:/m)),
    });
  }

  const auditLine = commandLines.find(entry => NPM_AUDIT_PATTERN.test(entry.text));
  if (auditLine && !commandLines.some(entry => NPM_AUDIT_SIGNATURES_PATTERN.test(entry.text))) {
    violations.push({
      filePath,
      event: 'npm audit signatures',
      description: 'workflows that run npm audit must also verify registry signatures',
      expression: 'npm audit without npm audit signatures',
      line: auditLine.line,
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
  validateWorkflowSecurity,
};
