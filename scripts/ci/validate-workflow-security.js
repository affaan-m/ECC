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

function findUnquotedColon(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ':') {
      return i;
    }
  }
  return -1;
}

function parseMappingEntry(text) {
  const colon = findUnquotedColon(text);
  if (colon < 0) {
    return null;
  }
  const rawKey = text.slice(0, colon).trim();
  const key = rawKey.startsWith('"') || rawKey.startsWith("'")
    ? parseYamlQuotedValue(rawKey)
    : rawKey;
  return { key, value: text.slice(colon + 1).trim() };
}

function parseFlowMap(text, startIndex) {
  const entries = [];
  let quote = null;
  let depth = 0;
  let start = startIndex + 1;

  for (let i = startIndex + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (ch === '}') {
        entries.push(text.slice(start, i));
        return { entries, endIndex: i };
      }
      return null;
    } else if (ch === ',' && depth === 0) {
      entries.push(text.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(text.slice(start));
  return { entries, endIndex: text.length - 1 };
}

function extractFlowRunValues(text) {
  const values = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      for (i++; i < text.length; i++) {
        if (quote === '"' && text[i] === '\\') i++;
        else if (text[i] === quote) break;
      }
      continue;
    }
    if (ch !== '{') {
      continue;
    }
    const map = parseFlowMap(text, i);
    if (!map) {
      continue;
    }
    for (const entry of map.entries) {
      const parsed = parseMappingEntry(entry);
      if (parsed && parsed.key === 'run') {
        values.push(parseYamlQuotedValue(parsed.value));
      }
    }
    i = map.endIndex;
  }
  return values;
}

function parseBlockHeader(value) {
  const match = value.trim().match(/^([|>])([+-]?[1-9]?|[1-9][+-]?)?$/);
  if (!match) {
    return null;
  }
  const indicator = (match[2] || '').match(/[1-9]/);
  return {
    style: match[1],
    indent: indicator ? Number(indicator[0]) : null,
  };
}

function collectBlockScalarLines(lines, startIndex, runIndent, header) {
  const rawLines = [];
  let j = startIndex + 1;
  for (; j < lines.length; j++) {
    const line = lines[j];
    if (line.trim() !== '' && line.match(/^\s*/)[0].length <= runIndent) {
      break;
    }
    rawLines.push({ line: j + 1, text: line });
  }

  let baseIndent = header.indent === null ? Infinity : runIndent + header.indent;
  if (header.indent === null) {
    for (const item of rawLines) {
      if (item.text.trim() !== '') {
        baseIndent = Math.min(baseIndent, item.text.match(/^\s*/)[0].length);
      }
    }
  }
  if (!Number.isFinite(baseIndent)) {
    baseIndent = 0;
  }

  return {
    endIndex: j,
    content: rawLines.map(item => {
      if (item.text.trim() === '') {
        return { line: item.line, text: '' };
      }
      const indent = item.text.match(/^\s*/)[0].length;
      return { line: item.line, text: item.text.slice(Math.min(indent, baseIndent)) };
    }),
  };
}

function foldBlockLines(lines) {
  let result = '';
  let pendingBreaks = 0;
  let previousMoreIndented = null;
  for (const line of lines) {
    if (line === '') {
      pendingBreaks++;
      continue;
    }
    const moreIndented = /^[ \t]/.test(line);
    if (previousMoreIndented !== null) {
      if (pendingBreaks > 0) {
        result += '\n'.repeat(pendingBreaks);
      } else if (previousMoreIndented || moreIndented) {
        result += '\n';
      } else {
        result += ' ';
      }
    }
    result += line;
    previousMoreIndented = moreIndented;
    pendingBreaks = 0;
  }
  return result;
}

function appendBlockCommands(commandLines, block, header) {
  if (header.style === '|') {
    for (const item of block.content) {
      if (item.text.trim() === '') continue;
      const text = stripShellComments(item.text);
      if (text.trim() !== '') {
        commandLines.push({ line: item.line, text });
      }
    }
    return;
  }

  const firstItem = block.content.find(item => item.text.trim() !== '');
  const firstLine = firstItem ? firstItem.line : 0;
  const folded = foldBlockLines(block.content.map(item => item.text));
  for (const line of folded.split('\n')) {
    if (line.trim() === '') continue;
    const text = stripShellComments(line);
    if (text.trim() !== '') {
      commandLines.push({ line: firstLine, text });
    }
  }
}

function extractRunCommandLines(source) {
  const lines = source.split(/\r?\n/);
  const commandLines = [];
  const prefixPattern = /^(\s*(?:-\s+)?)(.*)$/;

  for (let i = 0; i < lines.length; i++) {
    const prefixMatch = lines[i].match(prefixPattern);
    if (!prefixMatch) {
      continue;
    }
    const runIndent = prefixMatch[1].length;
    const rest = prefixMatch[2];
    const entry = parseMappingEntry(rest);

    if (entry && entry.key === 'run') {
      const header = parseBlockHeader(entry.value);
      if (header) {
        const block = collectBlockScalarLines(lines, i, runIndent, header);
        appendBlockCommands(commandLines, block, header);
        i = block.endIndex - 1;
      } else {
        const decoded = parseYamlQuotedValue(entry.value);
        const text = stripShellComments(decoded);
        if (text.trim() !== '') {
          commandLines.push({ line: i + 1, text });
        }
      }
      continue;
    }

    if (rest.startsWith('{') || /^\s*steps\s*:\s*\[/.test(lines[i])) {
      const textSource = rest.startsWith('{') ? rest : lines[i];
      for (const value of extractFlowRunValues(textSource)) {
        const text = stripShellComments(value);
        if (text.trim() !== '') {
          commandLines.push({ line: i + 1, text });
        }
      }
    }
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
