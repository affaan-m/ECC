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
const SHELL_COMMAND_PATTERN = /^(?:bash|sh|dash|zsh|ksh)$/;
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+/;
const COMMAND_WRAPPERS = new Set(['env', 'command', 'time', 'exec', 'sudo', 'nohup', 'nice', 'builtin', 'xargs', 'timeout']);
const WRAPPER_ARG_OPTIONS = {
  env: ['-u', '-C', '-S', '-P', '--unset', '--chdir', '--split-string'],
  exec: ['-a'], nice: ['-n', '--adjustment'], timeout: ['-s', '--signal', '-k', '--kill-after'],
  sudo: ['-u', '-g', '-C', '-p', '-r', '-t', '-T', '-U'],
  xargs: ['-I', '-n', '-P', '-d', '-a', '-E', '-L', '-s'],
};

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

function collectRunLines(source) {
  const runLines = new Map();
  const frames = [];
  const nextPath = parent => {
    if (!parent) {
      return [];
    }
    if (parent.kind === 'map') {
      parent.expectValue = false;
      return parent.path.concat(parent.key);
    }
    const path = parent.path.concat(parent.index);
    parent.index++;
    return path;
  };

  for (const event of yaml.parseEvents(source, {})) {
    const parent = frames[frames.length - 1];
    if (event.type === yaml.EVENT_ID.MAPPING || event.type === yaml.EVENT_ID.SEQUENCE) {
      const path = nextPath(parent);
      frames.push(event.type === yaml.EVENT_ID.MAPPING
        ? { kind: 'map', path, key: null, expectValue: false }
        : { kind: 'seq', path, index: 0 });
    } else if (event.type === yaml.EVENT_ID.POP) {
      frames.pop();
    } else if (event.type === yaml.EVENT_ID.SCALAR && parent) {
      if (parent.kind === 'seq') {
        parent.index++;
      } else if (!parent.expectValue) {
        parent.key = yaml.getScalarValue(source, event);
        parent.expectValue = true;
      } else {
        const path = parent.path.concat(parent.key);
        parent.key = null;
        parent.expectValue = false;
        if (path.length === 5 && path[0] === 'jobs' && path[2] === 'steps' && path[4] === 'run') {
          runLines.set(`${path[1]}\u0000${path[3]}`, getLineNumber(source, event.valueStart));
        }
      }
    }
  }
  return runLines;
}

function collectWorkflowRunSteps(source, workflow) {
  const runLines = collectRunLines(source);
  const runs = [];
  const jobs = workflow && typeof workflow === 'object' ? workflow.jobs : null;
  if (!jobs || typeof jobs !== 'object') {
    return runs;
  }
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || !Array.isArray(job.steps)) {
      continue;
    }
    job.steps.forEach((step, index) => {
      if (!step || typeof step.run !== 'string') {
        return;
      }
      runs.push({
        line: runLines.get(`${jobId}\u0000${index}`) || 1,
        value: step.run,
      });
    });
  }
  return runs;
}

function addShellTexts(commandLines, text, baseLine, depth = 0) {
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = stripShellComments(raw);
    if (line.trim() === '') {
      return;
    }
    const lineNumber = baseLine + index;
    if (!commandLines.some(entry => entry.line === lineNumber && entry.text === line)) {
      commandLines.push({ line: lineNumber, text: line });
    }
    if (depth >= 4) {
      return;
    }
    for (const extra of extractExecutableSources(line)) {
      addShellTexts(commandLines, extra, lineNumber, depth + 1);
    }
  });
}

function collectRunCommandLines(source, workflow) {
  const commandLines = [];
  for (const run of collectWorkflowRunSteps(source, workflow)) {
    addShellTexts(commandLines, run.value, run.line);
  }
  return commandLines;
}

function extractQuotedContents(line) {
  const contents = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch !== '"' && ch !== "'") {
      continue;
    }
    const quote = ch;
    let content = '';
    for (i++; i < line.length; i++) {
      const current = line[i];
      if (quote === "'") {
        if (current === "'") break;
        content += current;
        continue;
      }
      if (current === '"') break;
      if (current === '\\' && i + 1 < line.length) {
        const next = line[++i];
        content += next === '"' || next === '\\' || next === '$' || next === '`'
          ? next
          : `\\${next}`;
        continue;
      }
      content += current;
    }
    contents.push(content);
  }
  return contents;
}

function splitShellSegments(line) {
  const segments = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== ';' && ch !== '&' && ch !== '|') {
      continue;
    }
    if (ch === '&' && (line[i - 1] === '>' || line[i - 1] === '<')) {
      continue;
    }
    const sepStart = i;
    let sep = ch;
    if ((ch === '&' || ch === '|') && line[i + 1] === ch) {
      sep = ch + ch;
      i++;
    } else if (ch === '|' && line[i + 1] === '&') {
      sep = '|&';
      i++;
    }
    segments.push({ text: line.slice(start, sepStart), sepAfter: sep });
    start = i + 1;
  }
  segments.push({ text: line.slice(start), sepAfter: null });
  return segments;
}

function stripWrapperOptions(text, name) {
  let rest = text.trimStart();
  const argOptions = WRAPPER_ARG_OPTIONS[name] || [];
  while (rest.startsWith('-')) {
    const match = rest.match(/^(\S+)(?:\s+|$)/);
    if (!match) return '';
    const option = match[1];
    rest = rest.slice(match[0].length);
    if (option === '--') break;
    if (argOptions.includes(option)) rest = rest.replace(/^\S+(?:\s+|$)/, '');
  }
  if (name === 'timeout') rest = rest.replace(/^\S+(?:\s+|$)/, '');
  while (ENV_ASSIGNMENT_PATTERN.test(rest)) rest = rest.replace(ENV_ASSIGNMENT_PATTERN, '');
  return rest;
}

function unwrapShellCommand(text) {
  let rest = text.trimStart();
  for (let depth = 0; depth < 10; depth++) {
    const match = rest.match(/^([^\s]+)([\s\S]*)$/);
    if (!match) return null;
    const rawName = match[1];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rawName)) {
      rest = match[2].trimStart();
      continue;
    }
    const name = rawName.slice(rawName.lastIndexOf('/') + 1);
    if (!COMMAND_WRAPPERS.has(name)) return { name, args: match[2] };
    rest = stripWrapperOptions(match[2], name).trimStart();
    if (!rest) return null;
  }
  return null;
}

function isShellCommand(text) {
  const command = unwrapShellCommand(text);
  return Boolean(command && SHELL_COMMAND_PATTERN.test(command.name));
}

function extractShellCCommand(text) {
  const command = unwrapShellCommand(text);
  if (!command || !SHELL_COMMAND_PATTERN.test(command.name)) return null;
  let rest = command.args.trimStart();
  while (rest.startsWith('-')) {
    const optionMatch = rest.match(/^(\S+)(?:\s+|$)/);
    if (!optionMatch) return null;
    const option = optionMatch[1];
    rest = rest.slice(optionMatch[0].length);
    if (!/^-[A-Za-z]*c[A-Za-z]*$/.test(option)) continue;
    const trimmed = rest.trimStart();
    if (trimmed[0] !== '"' && trimmed[0] !== "'") return null;
    const quoted = extractQuotedContents(trimmed);
    return quoted.length > 0 ? quoted[0] : null;
  }
  return null;
}

function extractEvalCommand(text) {
  const command = unwrapShellCommand(text);
  if (!command || command.name !== 'eval') return null;
  const quoted = extractQuotedContents(command.args);
  return quoted.length > 0 ? quoted.join(' ') : null;
}

function isPipeSeparator(separator) {
  return separator === '|' || separator === '|&';
}

function readCommandSubstitution(line, start) {
  let depth = 1;
  let quote = null;
  let content = '';
  for (let i = start; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'" || quote === '"') {
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
        content += ch + line[++i];
        continue;
      }
      content += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      content += ch + line[++i];
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      content += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')' && --depth === 0) {
      return { content, end: i };
    }
    content += ch;
  }
  return { content, end: line.length - 1 };
}

function readBacktickSubstitution(line, start) {
  let content = '';
  for (let i = start; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) {
      content += line[++i];
    } else if (line[i] === '`') {
      return { content, end: i };
    } else {
      content += line[i];
    }
  }
  return { content, end: line.length - 1 };
}

function extractCommandSubstitutions(line) {
  const results = [];
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '$' && line[i + 1] === '(') {
      const match = readCommandSubstitution(line, i + 2);
      results.push(match.content);
      i = match.end;
    } else if (ch === '`') {
      const match = readBacktickSubstitution(line, i + 1);
      results.push(match.content);
      i = match.end;
    }
  }
  return results;
}

function extractExecutableSources(line) {
  const sources = [];
  for (const substitution of extractCommandSubstitutions(line)) {
    if (!sources.includes(substitution)) {
      sources.push(substitution);
    }
  }
  const segments = splitShellSegments(line);
  let pipelineStart = 0;
  for (let i = 0; i < segments.length; i++) {
    const script = segments[i].text.trim();
    if (i > 0 && isPipeSeparator(segments[i - 1].sepAfter) && isShellCommand(script)) {
      const piped = segments.slice(pipelineStart, i).map(segment => segment.text).join(' ');
      const quoted = extractQuotedContents(piped);
      if (quoted.length > 0 && !sources.includes(quoted.join(' '))) {
        sources.push(quoted.join(' '));
      }
    }
    const shellCommand = extractShellCCommand(script);
    if (shellCommand !== null && !sources.includes(shellCommand)) {
      sources.push(shellCommand);
    }
    const evalCommand = extractEvalCommand(script);
    if (evalCommand !== null && !sources.includes(evalCommand)) {
      sources.push(evalCommand);
    }
    if (!isPipeSeparator(segments[i].sepAfter)) {
      pipelineStart = i + 1;
    }
  }
  return sources;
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
  const seen = new Set();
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
        const key = `${command.line}\u0000${match[0]}\u0000${installRule.description}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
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
  let workflow;
  try {
    workflow = yaml.load(source);
  } catch (error) {
    const reason = String((error && error.message) || error).split(/\r?\n/)[0];
    return [{
      filePath,
      event: 'workflow YAML',
      description: `workflow YAML must parse cleanly: ${reason}`,
      expression: 'invalid workflow YAML',
      line: error && error.mark && Number.isInteger(error.mark.line) ? error.mark.line + 1 : 1,
    }];
  }
  const commandLines = collectRunCommandLines(source, workflow);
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
