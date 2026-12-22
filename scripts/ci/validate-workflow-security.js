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

function getLineNumber(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

function leadingIndent(line) {
  const match = line.match(/^\s*/);
  return match ? match[0].length : 0;
}

// Strip YAML comments from a single line while preserving column positions.
// YAML quoted scalars are tracked across lines; a quote only opens at a token
// boundary so apostrophes in plain scalars (e.g. "Don't") do not start one.
function stripYamlLineComments(line, state) {
  const chars = line.split('');
  let quote = state.quote;
  let escaped = false;

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];

    if (quote) {
      if (quote === '"') {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          quote = null;
        }
      } else if (ch === "'") {
        if (chars[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    const prev = i === 0 ? '\n' : chars[i - 1];
    if ((ch === '"' || ch === "'") && /[\s:=,;[{(|&>]/.test(prev)) {
      quote = ch;
      continue;
    }

    if (ch === '#' && (i === 0 || /\s/.test(prev))) {
      for (let j = i; j < chars.length; j++) {
        chars[j] = ' ';
      }
      break;
    }
  }

  state.quote = quote;
  return chars.join('');
}

function decodeYamlDoubleQuoted(value) {
  let result = '';
  for (let i = 1; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"') {
      return result;
    }
    if (ch !== '\\') {
      result += ch;
      continue;
    }
    i++;
    if (i >= value.length) {
      break;
    }
    const esc = value[i];
    if (esc === 'n') result += '\n';
    else if (esc === 't') result += '\t';
    else if (esc === 'r') result += '\r';
    else if (esc === '0') result += '\0';
    else if (esc === '/') result += '/';
    else if (esc === ' ') result += ' ';
    else if (esc === '"') result += '"';
    else if (esc === '\\') result += '\\';
    else result += esc;
  }
  return result;
}

function decodeYamlSingleQuoted(value) {
  let result = '';
  for (let i = 1; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'") {
      if (value[i + 1] === "'") {
        result += "'";
        i++;
      } else {
        return result;
      }
    } else {
      result += ch;
    }
  }
  return result;
}

function decodeYamlScalarValue(value) {
  if (value.startsWith('"')) {
    return decodeYamlDoubleQuoted(value);
  }
  if (value.startsWith("'")) {
    return decodeYamlSingleQuoted(value);
  }
  return value;
}

function foldBlockScalar(lines) {
  let result = '';
  for (const line of lines) {
    if (line === '') {
      result += '\n';
    } else {
      if (result !== '' && !result.endsWith('\n')) {
        result += ' ';
      }
      result += line;
    }
  }
  return result;
}

// Shell lexer for `run:` scripts. Returns:
// - clean: script with shell comments blanked out (same length and line count)
// - commands: command segments split on unquoted, unescaped shell separators,
//   each holding decoded shell words with source offsets.
// Quotes may open anywhere outside quotes, span newlines, and `$'...'` / `"..."`
// ANSI-C quoting is honored; unquoted backslash escapes (including escaped
// spaces that keep `#` inside a word) prevent separator/comment detection.
function scanShell(script) {
  const clean = script.split('');
  const commands = [];
  let words = [];
  let word = null;
  let quote = null;
  let atWordStart = true;

  const startWord = position => {
    if (!word) {
      word = { start: position, end: position, value: '' };
    }
  };

  const append = (value, start, end) => {
    startWord(start);
    word.value += value;
    word.end = end;
  };

  const finishWord = () => {
    if (word) {
      words.push(word);
      word = null;
    }
  };

  const finishCommand = () => {
    finishWord();
    if (words.length > 0) {
      commands.push({
        words,
        start: words[0].start,
        end: words[words.length - 1].end,
      });
      words = [];
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];

    if (quote) {
      if (quote === 'single') {
        if (ch === "'") {
          quote = null;
          if (word) word.end = i + 1;
          continue;
        }
        append(ch, i, i + 1);
        continue;
      }

      if (quote === 'ansi') {
        if (ch === '\\' && i + 1 < script.length) {
          const escaped = script[i + 1];
          const decodedMap = {
            n: '\n',
            t: '\t',
            r: '\r',
            '\\': '\\',
            "'": "'",
            '"': '"',
            0: '\0',
          };
          const decoded = decodedMap[escaped];
          append(decoded !== undefined ? decoded : escaped, i, i + 2);
          i++;
          continue;
        }
        if (ch === "'") {
          quote = null;
          if (word) word.end = i + 1;
          continue;
        }
        append(ch, i, i + 1);
        continue;
      }

      // Double-quoted string.
      if (ch === '\\' && i + 1 < script.length) {
        const next = script[i + 1];
        if (next === '\n') {
          i++;
          continue;
        }
        if (next === '$' || next === '`' || next === '"' || next === '\\') {
          append(next, i, i + 2);
          i++;
          continue;
        }
        append('\\', i, i + 1);
        continue;
      }
      if (ch === '"') {
        quote = null;
        if (word) word.end = i + 1;
        continue;
      }
      append(ch, i, i + 1);
      continue;
    }

    if (ch === '\\') {
      if (i + 1 < script.length) {
        const next = script[i + 1];
        if (next === '\n') {
          i++;
          continue;
        }
        append(next, i, i + 2);
        atWordStart = false;
        i++;
        continue;
      }
      append('\\', i, i + 1);
      atWordStart = false;
      continue;
    }

    if (ch === '$' && (script[i + 1] === "'" || script[i + 1] === '"')) {
      startWord(i);
      word.end = i + 2;
      quote = script[i + 1] === "'" ? 'ansi' : 'double';
      atWordStart = false;
      i++;
      continue;
    }

    if (ch === "'") {
      startWord(i);
      word.end = i + 1;
      quote = 'single';
      atWordStart = false;
      continue;
    }

    if (ch === '"') {
      startWord(i);
      word.end = i + 1;
      quote = 'double';
      atWordStart = false;
      continue;
    }

    if (ch === '#') {
      if (atWordStart) {
        const lineEnd = script.indexOf('\n', i);
        const stop = lineEnd === -1 ? script.length : lineEnd;
        for (let j = i; j < stop; j++) {
          clean[j] = ' ';
        }
        i = stop - 1;
        continue;
      }
      append(ch, i, i + 1);
      atWordStart = false;
      continue;
    }

    if (ch === '\n') {
      finishCommand();
      atWordStart = true;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      finishWord();
      atWordStart = true;
      continue;
    }

    if (ch === ';' || ch === '|') {
      finishCommand();
      atWordStart = true;
      continue;
    }

    if (ch === '&') {
      const prev = i > 0 ? script[i - 1] : '';
      const next = script[i + 1];
      if (prev === '>' || prev === '<' || next === '>') {
        append(ch, i, i + 1);
        atWordStart = false;
        continue;
      }
      finishCommand();
      atWordStart = true;
      continue;
    }

    if (ch === '(' || ch === ')' || ch === '<' || ch === '>') {
      finishWord();
      atWordStart = true;
      continue;
    }

    append(ch, i, i + 1);
    atWordStart = false;
  }

  finishCommand();
  return { clean: clean.join(''), commands };
}

const BLOCK_SCALAR_HEADER_PATTERN = /^(\s*)(-\s+)?(?:([A-Za-z0-9_.-]+)\s*:\s*)?([|>])([0-9]*[+-]?|[+-][0-9]*)\s*$/;

// YAML layer: strips YAML comments (preserving line/column structure), keeps
// block scalar contents structurally intact, and collects shell scripts from
// `run:` keys (inline plain/quoted or block scalars) for shell-aware checks.
function parseWorkflow(source) {
  const rawLines = source.split(/\r?\n/);
  const sanitizedLines = new Array(rawLines.length).fill('');
  const runScripts = [];
  const yamlState = { quote: null };
  let block = null;

  const finalizeBlock = () => {
    if (!block) {
      return;
    }

    const entries = block.lines;
    let contentIndent = null;
    for (const entry of entries) {
      if (entry.raw.trim() !== '') {
        contentIndent = leadingIndent(entry.raw);
        break;
      }
    }
    if (contentIndent === null) {
      contentIndent = block.parentIndent + 1;
    }

    const dedentedLines = entries.map(entry => {
      if (entry.raw.trim() === '') {
        return '';
      }
      const indent = leadingIndent(entry.raw);
      return entry.raw.slice(Math.min(indent, contentIndent));
    });

    if (block.key !== 'run') {
      for (const entry of entries) {
        sanitizedLines[entry.index] = stripYamlLineComments(entry.raw, { quote: null });
      }
      block = null;
      return;
    }

    const script = block.indicator === '>'
      ? foldBlockScalar(dedentedLines)
      : dedentedLines.join('\n');
    const scan = scanShell(script);
    runScripts.push({
      script,
      scan,
      startLine: block.headerIndex + 2,
    });

    if (block.indicator === '|') {
      const cleanLines = scan.clean.split('\n');
      if (cleanLines.length === dedentedLines.length) {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const prefixLength = entry.raw.length - dedentedLines[i].length;
          sanitizedLines[entry.index] = entry.raw.slice(0, prefixLength) + cleanLines[i];
        }
      } else {
        for (const entry of entries) {
          sanitizedLines[entry.index] = stripYamlLineComments(entry.raw, { quote: null });
        }
      }
    } else {
      for (const entry of entries) {
        sanitizedLines[entry.index] = stripYamlLineComments(entry.raw, { quote: null });
      }
    }

    block = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];

    if (block) {
      if (rawLine.trim() !== '' && leadingIndent(rawLine) <= block.parentIndent) {
        finalizeBlock();
      } else {
        block.lines.push({ index: i, raw: rawLine });
        continue;
      }
    }

    const cleaned = stripYamlLineComments(rawLine, yamlState);
    sanitizedLines[i] = cleaned;

    const blockMatch = cleaned.match(BLOCK_SCALAR_HEADER_PATTERN);
    if (blockMatch) {
      const key = blockMatch[3] || null;
      const dashPrefix = blockMatch[2] || '';
      block = {
        key,
        indicator: blockMatch[4],
        headerIndex: i,
        parentIndent: key
          ? blockMatch[1].length + dashPrefix.length
          : blockMatch[1].length,
        lines: [],
      };
      continue;
    }

    const runMatch = cleaned.match(/^(\s*)(?:-\s+)?run\s*:\s*(.*)$/);
    if (runMatch) {
      const value = runMatch[2].trim();
      if (value !== '') {
        const script = decodeYamlScalarValue(value);
        const scan = scanShell(script);
        runScripts.push({ script, scan, startLine: i + 1 });
      }
    }
  }

  finalizeBlock();

  return {
    yamlSource: sanitizedLines.join('\n'),
    runScripts,
  };
}

function extractCheckoutSteps(source) {
  const blocks = [];
  const lines = source.split(/\r?\n/);
  let current = null;

  const flush = () => {
    if (current) {
      blocks.push(current);
      current = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const stepStart = line.match(/^(\s*)-\s+/);

    if (current) {
      if (line.trim() === '') {
        current.lines.push(line);
        continue;
      }

      const indent = line.match(/^\s*/)[0].length;

      if (stepStart) {
        // Deeper `- ` bullets (e.g. inside a block scalar) belong to the
        // active step; sibling or dedented list items start a new step.
        if (stepStart[1].length > current.indent) {
          current.lines.push(line);
          continue;
        }
        flush();
      } else if (indent <= current.indent) {
        // A dedented mapping key is a parent key (job, workflow, etc.) and
        // closes the active step block.
        flush();
      }
    }

    if (stepStart) {
      current = {
        indent: stepStart[1].length,
        startLine: i + 1,
        lines: [line],
      };
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  flush();

  return blocks
    .map(block => ({
      startLine: block.startLine,
      text: block.lines.join('\n'),
    }))
    .filter(block => /uses:\s*['"]?actions\/checkout@/m.test(block.text));
}

function parseYamlMappingLine(content) {
  const match = content.match(/^(['"]?)([A-Za-z0-9_.-]+)\1\s*:\s*(.*)$/);
  if (!match) {
    return null;
  }
  return { key: match[2], value: match[3].trimEnd() };
}

function isBlockScalarIndicator(value) {
  return /^[|>](?:[0-9]*[+-]?|[+-][0-9]*)\s*$/.test(value.trim());
}

function isFalseYamlValue(rawValue) {
  const trimmed = rawValue.trim();
  if (trimmed === '') {
    return false;
  }
  return decodeYamlScalarValue(trimmed).trim().toLowerCase() === 'false';
}

function flowMappingDisablesPersistCredentials(value) {
  return /(?:^|[{,])\s*['"]?persist-credentials['"]?\s*:\s*['"]?false['"]?\s*(?=[,}])/i.test(value);
}

// Parse the checkout step's top-level YAML mapping and verify the real
// `with.persist-credentials` entry (ignoring block scalar contents such as
// `env.NOTE: |`, which may contain text that mimics settings).
function checkoutDisablesPersistCredentials(stepText) {
  const lines = stepText.split(/\r?\n/);
  const dashMatch = lines[0] ? lines[0].match(/^(\s*)-\s+/) : null;
  if (!dashMatch) {
    return false;
  }
  const keyIndent = dashMatch[0].length;
  let inWith = false;
  let withIndent = null;
  let blockScalarParent = null;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    let indent;
    let content;

    if (lineIndex === 0) {
      indent = keyIndent;
      content = lines[0].slice(keyIndent);
    } else {
      const line = lines[lineIndex];
      if (line.trim() === '') {
        continue;
      }
      indent = leadingIndent(line);
      content = line.slice(indent);
    }

    if (blockScalarParent !== null) {
      if (indent > blockScalarParent) {
        continue;
      }
      blockScalarParent = null;
    }

    if (inWith) {
      if (indent <= keyIndent) {
        inWith = false;
        withIndent = null;
      } else {
        if (withIndent === null) {
          withIndent = indent;
        }
        if (indent === withIndent) {
          const entry = parseYamlMappingLine(content);
          if (entry) {
            if (entry.key === 'persist-credentials' && isFalseYamlValue(entry.value)) {
              return true;
            }
            if (isBlockScalarIndicator(entry.value)) {
              blockScalarParent = indent;
            }
          }
        }
        continue;
      }
    }

    if (indent !== keyIndent) {
      continue;
    }

    const entry = parseYamlMappingLine(content);
    if (!entry) {
      continue;
    }

    if (entry.key === 'with') {
      const value = entry.value.trim();
      if (value.startsWith('{')) {
        if (flowMappingDisablesPersistCredentials(value)) {
          return true;
        }
      } else if (value === '') {
        inWith = true;
        withIndent = null;
      }
    } else if (isBlockScalarIndicator(entry.value)) {
      blockScalarParent = indent;
    }
  }

  return false;
}

function findInstallViolations(filePath, runScript) {
  const violations = [];
  const { script, scan, startLine } = runScript;

  for (const command of scan.commands) {
    const { words } = command;
    for (let i = 0; i < words.length - 1; i++) {
      const commandName = words[i].value.replace(/^.*\//, '');
      const subcommand = words[i + 1].value;
      const rule = UNSAFE_INSTALL_RULES.find(
        candidate => candidate.command === commandName && candidate.subcommand === subcommand,
      );
      if (!rule) {
        continue;
      }
      if (words.some(candidate => candidate.value === rule.flag)) {
        continue;
      }
      violations.push({
        filePath,
        event: 'dependency install scripts',
        description: `workflow dependency installs must not run lifecycle scripts: ${rule.description}`,
        expression: script.slice(words[i].start, words[i + 1].end).trim(),
        line: startLine + getLineNumber(script, words[i].start) - 1,
      });
    }
  }

  return violations;
}

function findPatternInRunScripts(runScripts, pattern) {
  for (const runScript of runScripts) {
    const clean = runScript.scan.clean;
    const match = clean.match(pattern);
    if (match) {
      return {
        match,
        line: runScript.startLine + getLineNumber(clean, match.index) - 1,
      };
    }
  }
  return null;
}

function findViolations(filePath, rawSource) {
  const violations = [];
  const { yamlSource: source, runScripts } = parseWorkflow(rawSource);
  const checkoutSteps = extractCheckoutSteps(source);
  const jobsIndex = source.search(TOP_LEVEL_JOBS_PATTERN);
  const workflowHeader = jobsIndex >= 0 ? source.slice(0, jobsIndex) : source;

  for (const rule of RULES) {
    if (!rule.eventPattern.test(source)) {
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

  if (WRITE_PERMISSION_PATTERN.test(source) || WRITE_ALL_PATTERN.test(source)) {
    for (const step of checkoutSteps) {
      if (!checkoutDisablesPersistCredentials(step.text)) {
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
      line: getLineNumber(source, source.search(ID_TOKEN_WRITE_PATTERN)),
    });
  }

  for (const runScript of runScripts) {
    violations.push(...findInstallViolations(filePath, runScript));
  }

  if (ID_TOKEN_WRITE_PATTERN.test(source) && ACTIONS_CACHE_PATTERN.test(source)) {
    violations.push({
      filePath,
      event: 'id-token cache',
      description: 'workflows with id-token: write must not restore or save shared dependency caches',
      expression: 'id-token: write + actions/cache',
      line: getLineNumber(source, source.search(ID_TOKEN_WRITE_PATTERN)),
    });
  }

  if (ACTIONS_CACHE_PATTERN.test(source)) {
    violations.push({
      filePath,
      event: 'dependency cache',
      description: 'GitHub Actions dependency caches are disabled during active supply-chain hardening',
      expression: 'actions/cache',
      line: getLineNumber(source, source.search(ACTIONS_CACHE_PATTERN)),
    });
  }

  if (/\bpull_request_target\s*:/m.test(source) && ACTIONS_CACHE_PATTERN.test(source)) {
    violations.push({
      filePath,
      event: 'pull_request_target cache',
      description: 'pull_request_target workflows must not restore or save shared dependency caches',
      expression: 'pull_request_target + actions/cache',
      line: getLineNumber(source, source.search(/\bpull_request_target\s*:/m)),
    });
  }

  const auditMatch = findPatternInRunScripts(runScripts, NPM_AUDIT_PATTERN);
  const auditSignaturesMatch = findPatternInRunScripts(runScripts, NPM_AUDIT_SIGNATURES_PATTERN);
  if (auditMatch && !auditSignaturesMatch) {
    violations.push({
      filePath,
      event: 'npm audit signatures',
      description: 'workflows that run npm audit must also verify registry signatures',
      expression: 'npm audit without npm audit signatures',
      line: auditMatch.line,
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
