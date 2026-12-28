#!/usr/bin/env node
/**
 * PreToolUse Hook: Pre-commit Quality Check
 *
 * Runs quality checks before git commit commands:
 * - Detects staged files
 * - Runs linter on staged files (if available)
 * - Checks for common issues (console.log, TODO, etc.)
 * - Validates commit message format (if provided)
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Exit codes:
 *   0 - Success (allow commit)
 *   2 - Block commit (quality issues found)
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { findCommitMessage } = require('../lib/git-commit-message');
const { readWord } = require('../lib/shell-split');

const MAX_STDIN = 1024 * 1024; // 1MB limit

/**
 * Detect staged files for commit
 * @returns {string[]} Array of staged file paths
 */
function getStagedFiles() {
  // -z: without it Git quotes non-ASCII and special names, and the quoted
  // name matches no extension below. diff.relative=false keeps every name
  // relative to the repository root, whatever the session's directory.
  const result = spawnSync('git', ['-c', 'diff.relative=false', 'diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  if (result.status !== 0) {
    return [];
  }
  return result.stdout.split('\0').filter(f => f.length > 0);
}

function getStagedFileContent(filePath) {
  const result = spawnSync('git', ['show', `:${filePath}`], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  if (result.status !== 0) {
    return null;
  }
  return result.stdout;
}

// Read index blobs in request order. A failed or incomplete batch (including
// older Git without -z or stdout over maxBuffer) falls back to git show.
function readStagedBatch(files) {
  if (files.length < 2) return null;
  const { status, stdout, error } = spawnSync('git', ['cat-file', '--batch', '-z'], {
    input: files.map(file => `:${file}\0`).join('')
  });
  if (error || status !== 0) return null;

  const contents = [];
  let offset = 0;
  for (let i = 0; i < files.length; i++) {
    const newline = stdout.indexOf(10, offset);
    if (newline === -1) return null;
    const header = /^[0-9a-f]+ blob (\d+)$/.exec(stdout.toString('utf8', offset, newline));
    if (!header) return null;
    // Git counts bytes, and file contents can themselves contain newlines.
    const end = newline + 1 + Number(header[1]);
    if (stdout[end] !== 10) return null;
    contents.push(stdout.toString('utf8', newline + 1, end));
    offset = end + 1;
  }
  return offset === stdout.length ? contents : null;
}

/**
 * Full paths for linters. Git lists staged files from the repository root,
 * and the session can run in a subdirectory of it.
 * @param {string[]} files - Paths from the repository root
 * @returns {string[]} Absolute paths, or the input when the root is unknown
 */
function toLintPaths(files) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  if (result.status !== 0) {
    return files;
  }
  const root = result.stdout.replace(/\r?\n$/, '');
  return files.map(file => path.join(root, file));
}

/**
 * Check if a file should be quality-checked
 * @param {string} filePath 
 * @returns {boolean}
 */
function shouldCheckFile(filePath) {
  const checkableExtensions = ['.js', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs'];
  return checkableExtensions.some(ext => filePath.endsWith(ext));
}

/**
 * Decide whether a captured api-key value is an OBVIOUS non-secret placeholder so
 * the heuristic generic api-key rule does not emit a false positive. Deliberately
 * narrow: only suppresses whole-value env references / interpolations / angle-bracket
 * tokens and a short explicit whitelist of placeholder + env-var NAME tokens. It must
 * NOT suppress arbitrary high-entropy data (uppercase-hex, base32, digit-only, mixed
 * tokens), since the generic rule is the only net catching non-prefixed secrets and a
 * false-negative there is the safety-critical failure this hook exists to prevent.
 * @param {string} value
 * @returns {boolean}
 */
function isPlaceholderSecret(value) {
  const v = (value || '').trim();
  if (v.length === 0) return true;                                  // empty value
  if (/^process\.env\.[A-Za-z0-9_]+$/.test(v)) return true;          // entire value is a process.env.NAME reference
  if (/^\$\{[^}]*\}$/.test(v)) return true;                          // entire value is a ${...} interpolation
  if (/^<[^<>]*>$/.test(v)) return true;                             // entire value is a <PLACEHOLDER> token
  // Short explicit whitelist of placeholder + env-var NAME tokens (whole-value match only).
  // No general all-caps clause: real all-caps/hex/base32/digit secrets must still flag.
  if (/^(REPLACE_ME|CHANGE_?ME|YOUR[_-]?API[_-]?KEY|YOUR[_-]?KEY[_-]?HERE|API[_-]?KEY|SECRET|TOKEN|KEY|TODO|TBD|FIXME|XXX+)$/i.test(v)) return true;
  return false;
}

/**
 * Find issues in file content
 * @param {string} filePath
 * @param {string} [stagedContent] Staged blob from a successful batch
 * @returns {object[]} Array of issues found
 */
function findFileIssues(filePath, stagedContent) {
  const issues = [];
  
  try {
    const content = stagedContent ?? getStagedFileContent(filePath);
    if (content === null || content === undefined) {
      return issues;
    }
    const lines = content.split('\n');
    
    lines.forEach((line, index) => {
      const lineNum = index + 1;
      
      // Check for console.log
      if (line.includes('console.log') && !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('#')) {
        issues.push({
          type: 'console.log',
          message: `console.log found at line ${lineNum}`,
          line: lineNum,
          severity: 'warning'
        });
      }
      
      // Check for debugger statements, which only JavaScript and TypeScript have
      if (/\.[jt]sx?$/.test(filePath) && /\bdebugger\b/.test(line) && !line.trim().startsWith('//') && !line.trim().startsWith('#')) {
        issues.push({
          type: 'debugger',
          message: `debugger statement at line ${lineNum}`,
          line: lineNum,
          severity: 'error'
        });
      }
      
      // Check for TODO/FIXME without issue reference
    const todoMatch = line.match(/(?:\/\/|#)\s*(TODO|FIXME):?\s*(\S.*)/);
      if (todoMatch && !todoMatch[2].match(/#\d+|issue/i)) {
        issues.push({
          type: 'todo',
          message: `TODO/FIXME without issue reference at line ${lineNum}: "${todoMatch[2].trim()}"`,
          line: lineNum,
          severity: 'info'
        });
      }
      
      // Check for hardcoded secrets (basic patterns)
      const secretPatterns = [
        { pattern: /sk-ant-[a-zA-Z0-9_-]{20,}/, name: 'Anthropic API key' },
        { pattern: /sk-[a-zA-Z0-9]{20,}/, name: 'OpenAI API key' },
        { pattern: /ghp_[a-zA-Z0-9]{36}/, name: 'GitHub PAT' },
        { pattern: /AKIA[A-Z0-9]{16}/, name: 'AWS Access Key' },
        // Capture the quoted value so obvious non-secret placeholders can be excluded
        { pattern: /api[_-]?key\s*[=:]\s*['"]([^'"]+)['"]/i, name: 'API key', valueGroup: 1 },
        // Unquoted form (API_KEY=..., api_key: ... without quotes). Scoped to a
        // single alnum/underscore/hyphen token of 12+ chars containing at least
        // one digit — real secrets are near-always alphanumeric, whereas bare
        // identifiers/expressions common in this hook's checkable languages
        // (config.apiKey, getApiKey(), process.env.API_KEY) are pure-alpha or
        // contain '.'/'(' that fall outside the character class, so they don't
        // match. Kept deliberately narrow to avoid flagging ordinary code.
        { pattern: /api[_-]?key\s*[=:]\s*(?!['"])((?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{12,})/i, name: 'API key', valueGroup: 1 }
      ];
      
      for (const { pattern, name, valueGroup } of secretPatterns) {
        const secretMatch = line.match(pattern);
        if (secretMatch && !(valueGroup && isPlaceholderSecret(secretMatch[valueGroup]))) {
          issues.push({
            type: 'secret',
            message: `Potential ${name} exposed at line ${lineNum}`,
            line: lineNum,
            severity: 'error'
          });
        }
      }
    });
  } catch {
    // File not readable, skip
  }
  
  return issues;
}

/**
 * The body and expansion mode of the here-document that `value` starts with,
 * as in `$(cat <<'EOF'`, or null.
 * It ends at the line that holds only the delimiter, after leading tabs for <<-, which also
 * strips them from the body. In an unquoted here-document, a line that ends in an unescaped
 * backslash is joined with the next one before the delimiter is looked for, so a delimiter
 * line right after it does not end the body. A quoted body stays literal, as Bash 4 and later
 * and zsh read it; `bash32Body` is how Bash 3.2 reads it inside "$(...)", with those lines
 * joined too.
 * @param {string} value
 * @returns {{body: string, expands: boolean, bash32Body: string|null}|null}
 */
function heredocBody(value) {
  const opener = /^\$\(\s*cat\s+<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2[ \t]*\r?\n/.exec(value);
  if (!opener) return null;
  const [, stripTabs, quote, delimiter] = opener;
  const raw = value.slice(opener[0].length).split('\n');
  const lines = raw.map(line => line.replace(/\r$/, ''));
  // Where the delimiter line ends in `value`, for the text after the substitution.
  let end = -1;
  const read = joinLines => {
    const body = [];
    let joined = '';
    let offset = opener[0].length;
    for (const [index, line] of lines.entries()) {
      offset += raw[index].length + 1;
      // <<- strips leading tabs while the line read so far is empty, so not from a line
      // that a backslash continues after some text
      const text = joined + (stripTabs && !joined ? line.replace(/^\t+/, '') : line);
      // An odd number of trailing backslashes escapes the newline
      if (joinLines && /(?:^|[^\\])(?:\\\\)*\\$/.test(text)) {
        joined = text.slice(0, -1);
        continue;
      }
      joined = '';
      if (text === delimiter) {
        if (end === -1) end = Math.min(offset, value.length);
        return body.join('\n');
      }
      body.push(text);
    }
    return null;
  };
  const expands = quote === '';
  const body = read(expands);
  return body === null ? null : { body, expands, bash32Body: expands ? null : read(true), end };
}

// Git drops leading blank lines and trailing whitespace, and the first line left is the subject.
function subjectOf(message) {
  return (message.split('\n').find(line => line.trim()) || '').trimEnd();
}

// Bash expands parameters, commands and arithmetic in an unquoted here-document.
// Only backslashes before $, `, \\ and newline suppress the following character.
function hasHeredocExpansion(body) {
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const next = body[i + 1] || '';
    if (ch === '\\' && next && '$`\\\n'.includes(next)) { i++; continue; }
    if (ch === '`' || (ch === '$' && next && (/[A-Za-z0-9_]/.test(next) || '$@*#?!-({['.includes(next)))) return true;
  }
  return false;
}

// The message a `-m "$(cat <<…)"` value gives Git, or an `issue` when the literal command
// does not show it: an expansion in an unquoted body, or commands or expansions after the
// here-document. Text after the substitution's `)` is part of the message: `$(…)."` adds a
// period to the body, whose trailing newlines the substitution drops first.
function readHeredocMessage(value, heredoc) {
  if (heredoc.expands && hasHeredocExpansion(heredoc.body)) {
    return { issue: {
      type: 'unverifiable',
      message: 'Cannot validate a commit message with unquoted here-document expansions',
      suggestion: 'Quote the here-document delimiter to keep the message literal'
    } };
  }
  const after = /^[ \t\r\n]*\)((?:\\[\s\S]|[^"\\])*)"/.exec(value.slice(heredoc.end));
  // In double quotes Bash drops a backslash-newline before it expands anything, so
  // `$\<newline>HOME` is `$HOME`; other escapes stay for the expansion check to skip.
  const continued = after && after[1].replace(/\\([\s\S])/g, (escape, next) => (next === '\n' ? '' : escape));
  if (!after || hasHeredocExpansion(continued)) {
    return { issue: {
      type: 'unverifiable',
      message: 'Cannot validate a commit message that adds commands or expansions to its here-document',
      suggestion: 'Write the whole message inside the here-document'
    } };
  }
  const tail = after[1].replace(/\\([\n$`"\\])/g, (escape, next) => (next === '\n' ? '' : next));
  const withTail = body => (tail ? body.replace(/\n+$/, '') + tail : body);
  // An unquoted here-document also loses the backslash before $, ` and \.
  const body = heredoc.expands ? heredoc.body.replace(/\\([$`\\])/g, '$1') : heredoc.body;
  const message = withTail(body);
  const bash32Message = heredoc.bash32Body === null ? null : withTail(heredoc.bash32Body);
  const note = bash32Message !== null && subjectOf(bash32Message) !== subjectOf(message)
    ? {
      type: 'shell-dependent',
      message: 'Bash 3.2 joins a subject line that ends in a backslash with the next line, even with a quoted delimiter',
      suggestion: 'Do not end the subject line with a backslash'
    }
    : null;
  return { message, note };
}

/**
 * Validate commit message format
 * @param {string} command 
 * @returns {object|null} Validation result or null if no message to validate
 */
function validateCommitMessage(command) {
  // Find the first -m/--message value of the git commit command itself, as Git's option
  // parser reads it (scripts/lib/git-commit-message.js): in a short-flag cluster (-am),
  // attached (-m"msg", -m=msg), and not a value another option consumes (-F -m.txt).
  const found = findCommitMessage(command);
  if (!found) return null;
  // Quoting around the option itself (`"-mFix"`) leaves only the decoded value.
  if (found.message !== undefined) return checkMessage(found.message, null);
  const { text, start } = found;

  // A message written as -m "$(cat <<'EOF' ... EOF)", as Claude Code writes them, is the
  // body of that here-document. It is read from the command itself, since it may hold quotes.
  const value = text.slice(start + 1);
  const heredoc = text.startsWith('"$(', start) ? heredocBody(value) : null;
  const fromHeredoc = heredoc && readHeredocMessage(value, heredoc);
  if (fromHeredoc?.issue) return { message: null, issues: [fromHeredoc.issue] };
  // Otherwise the message is that one shell word with its quoting removed, as Bash passes
  // it to Git: in double quotes a backslash escapes only $ ` " \ and a newline.
  const word = fromHeredoc ? null : readWord(text, start);
  const message = fromHeredoc?.message ?? word?.word;
  if (typeof message !== 'string') return null;
  return checkMessage(message, fromHeredoc?.note ?? null);
}

/**
 * Check a commit message against the format rules, which apply to its subject.
 * @param {string} message
 * @param {object|null} note An issue found while reading the message, reported first
 * @returns {{message: string, issues: object[]}}
 */
function checkMessage(message, note) {
  const subject = subjectOf(message);
  const issues = [];

  if (note) issues.push(note);
  
  // Check conventional commit format
const conventionalCommit = /^(feat|fix|docs|style|refactor|test|chore|build|ci|perf|revert)(\(.+\))?!?:\s*.+/;
  if (!conventionalCommit.test(subject)) {
    issues.push({
      type: 'format',
      message: 'Commit message does not follow conventional commit format',
      suggestion: 'Use format: type(scope): description (e.g., "feat(auth): add login flow")'
    });
  }
  
  // Check message length
  if (subject.length > 72) {
    issues.push({
      type: 'length',
      message: `Commit message too long (${subject.length} chars, max 72)`,
      suggestion: 'Keep the first line under 72 characters'
    });
  }
  
  // Check for lowercase first letter (conventional)
  if (conventionalCommit.test(subject)) {
    const afterColon = subject.split(':')[1];
    if (afterColon && /^[A-Z]/.test(afterColon.trim())) {
      issues.push({
        type: 'capitalization',
        message: 'Subject should start with lowercase after type',
        suggestion: 'Use lowercase for the first letter of the subject'
      });
    }
  }
  
  // Check for trailing period
  if (subject.endsWith('.')) {
    issues.push({
      type: 'punctuation',
      message: 'Commit message should not end with a period',
      suggestion: 'Remove the trailing period'
    });
  }
  
  return { message, issues };
}

function getPathEnv() {
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  return process.env[pathKey] || '';
}

function isPathLike(command) {
  return command.includes(path.sep) || (process.platform === 'win32' && /[\\/]/.test(command));
}

function getExecutableCandidates(command) {
  if (process.platform !== 'win32' || path.extname(command)) {
    return [command];
  }

  const pathExt = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  return [command, ...pathExt.split(';').filter(Boolean).map(ext => `${command}${ext.toLowerCase()}`)];
}

function resolveCommand(command) {
  if (isPathLike(command)) {
    return getExecutableCandidates(command).find(candidate => fs.existsSync(candidate)) || null;
  }

  for (const dir of getPathEnv().split(path.delimiter).filter(Boolean)) {
    for (const candidate of getExecutableCandidates(path.join(dir, command))) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

const LINTER_TIMEOUT_MS = 30000;
const UNSAFE_CMD_TOKEN = /["\0\r\n]/;
const CMD_TOKEN_ENV_PREFIX = 'ECC_LINTER_TOKEN_';

function validateCmdToken(value) {
  const token = String(value);
  if (UNSAFE_CMD_TOKEN.test(token)) {
    throw new Error(`Unsafe character in Windows linter argument: ${JSON.stringify(token)}`);
  }
  return token;
}

function getLinterInvocation(command, args, platform = process.platform) {
  const useCmd = platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);

  if (useCmd) {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const normalizedRoot = systemRoot.replace(/\\+$/, '');
    if (systemRoot.length > 248 || !/^[A-Za-z]:\\[^\\/:*?"<>|\0\r\n]+(?:\\[^\\/:*?"<>|\0\r\n]+)*$/.test(normalizedRoot)) {
      throw new Error('Invalid SystemRoot for Windows linter invocation');
    }
    const commandInterpreter = path.win32.resolve(normalizedRoot, 'System32', 'cmd.exe');
    const environment = { ...process.env };
    for (const name of Object.keys(environment)) {
      if (name.toUpperCase().startsWith(CMD_TOKEN_ENV_PREFIX)) {
        delete environment[name];
      }
    }

    // Keep untrusted values out of cmd.exe source. Percent expansion is
    // non-recursive, so percent signs introduced by these environment values
    // stay literal. Disabling delayed expansion likewise preserves exclamation
    // marks. Quotes and line controls remain invalid because they could escape
    // the quoted token boundary or create another command line.
    const values = [command, ...args];
    for (let index = 0; index < values.length; index++) {
      environment[`${CMD_TOKEN_ENV_PREFIX}${index}`] = validateCmdToken(values[index]);
    }
    // Build cmd source only from constant variable names and numeric indexes.
    // Argument contents stay exclusively in the validated child environment.
    const tokenReferences = [];
    for (let index = 0; index < values.length; index++) {
      tokenReferences.push(`"%${CMD_TOKEN_ENV_PREFIX}${index}%"`);
    }
    const commandLine = tokenReferences.join(' ');
    return {
      command: commandInterpreter,
      args: ['/d', '/v:off', '/s', '/c', `"${commandLine}"`],
      options: {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: LINTER_TIMEOUT_MS,
        shell: false,
        windowsVerbatimArguments: true,
        env: environment
      }
    };
  }

  return {
    command,
    args,
    options: {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: LINTER_TIMEOUT_MS,
      shell: false
    }
  };
}

function runLinterCommand(command, args) {
  try {
    const invocation = getLinterInvocation(command, args);
    return spawnSync(invocation.command, invocation.args, { ...invocation.options, shell: false });
  } catch (error) {
    return { status: null, stdout: '', stderr: '', error };
  }
}

function commandOutput(result) {
  return result.stdout || result.stderr || result.error?.message || '';
}

function golintSucceeded(result) {
  return result.status === 0 && !result.error && (!result.stdout || result.stdout.trim() === '');
}

/**
 * Run linter on staged files
 * @param {string[]} files 
 * @returns {object} Lint results
 */
function runLinter(files) {
  const jsFiles = files.filter(f => /\.(js|jsx|ts|tsx)$/.test(f));
  const pyFiles = files.filter(f => f.endsWith('.py'));
  const goFiles = files.filter(f => f.endsWith('.go'));
  
  const results = {
    eslint: null,
    pylint: null,
    golint: null
  };
  
  // Run ESLint if available
  if (jsFiles.length > 0) {
    const eslintBin = process.platform === 'win32' ? 'eslint.cmd' : 'eslint';
    const eslintPath = path.join(process.cwd(), 'node_modules', '.bin', eslintBin);
    if (fs.existsSync(eslintPath)) {
      const result = runLinterCommand(eslintPath, jsFiles);
      results.eslint = {
        success: result.status === 0,
        output: commandOutput(result)
      };
    }
  }
  
  // Run Pylint if available
  if (pyFiles.length > 0) {
    try {
      const pylintPath = resolveCommand('pylint');
      if (!pylintPath) {
        results.pylint = null;
      } else {
        const result = runLinterCommand(pylintPath, ['--output-format=text', ...pyFiles]);
        results.pylint = {
          success: result.status === 0,
          output: commandOutput(result)
        };
      }
    } catch {
      // Pylint not available
    }
  }
  
  // Run golint if available
  if (goFiles.length > 0) {
    try {
      const golintPath = resolveCommand('golint');
      if (!golintPath) {
        results.golint = null;
      } else {
        const result = runLinterCommand(golintPath, goFiles);
        results.golint = {
          success: golintSucceeded(result),
          output: commandOutput(result)
        };
      }
    } catch {
      // golint not available
    }
  }
  
  return results;
}

/**
 * Core logic — exported for direct invocation
 * @param {string} rawInput - Raw JSON string from stdin
 * @returns {{output:string, exitCode:number}} Pass-through output and exit code
 */
/**
 * True when evaluate() would run git or linters for this command. Exported so
 * an in-process caller can route such commands to a supervised child process.
 * @param {string} command - The Bash command
 * @returns {boolean}
 */
function mayRunChildProcess(command) {
  return command.includes('git commit');
}

/**
 * Print the commit message's issues as warnings. Returns how many were printed.
 * @param {string} command
 * @returns {number}
 */
function reportMessageIssues(command) {
  const messageValidation = validateCommitMessage(command);
  if (!messageValidation || messageValidation.issues.length === 0) return 0;
  console.error('\nCommit Message Issues:');
  for (const issue of messageValidation.issues) {
    console.error(`  WARNING ${issue.message}`);
    if (issue.suggestion) {
      console.error(`     TIP ${issue.suggestion}`);
    }
  }
  return messageValidation.issues.length;
}

function evaluate(rawInput) {
  try {
    const input = JSON.parse(rawInput);
    const command = input.tool_input?.command || '';
    
    // Only run for git commit commands
    if (!mayRunChildProcess(command)) {
      return { output: rawInput, exitCode: 0 };
    }
    
    // Check if this is an amend (skip checks for amends to avoid blocking)
    if (command.includes('--amend')) {
      return { output: rawInput, exitCode: 0 };
    }
    
    // Get staged files
    const stagedFiles = getStagedFiles();
    
    if (stagedFiles.length === 0) {
      // -a/--all stages tracked changes only when Git runs, so the message is still checked.
      reportMessageIssues(command);
      console.error('[Hook] No staged files found. Use "git add" to stage files first.');
      return { output: rawInput, exitCode: 0 };
    }
    
    console.error(`[Hook] Checking ${stagedFiles.length} staged file(s)...`);
    
    // Check each staged file
    const filesToCheck = stagedFiles.filter(shouldCheckFile);
    let totalIssues = 0;
    let errorCount = 0;
    let warningCount = 0;
    let infoCount = 0;
    
    const staged = readStagedBatch(filesToCheck);
    for (const [index, file] of filesToCheck.entries()) {
      const fileIssues = findFileIssues(file, staged?.[index]);
      if (fileIssues.length > 0) {
        console.error(`\n[FILE] ${file}`);
        for (const issue of fileIssues) {
          const label = issue.severity === 'error' ? 'ERROR' : issue.severity === 'warning' ? 'WARNING' : 'INFO';
          console.error(`  ${label} Line ${issue.line}: ${issue.message}`);
          totalIssues++;
          if (issue.severity === 'error') errorCount++;
          if (issue.severity === 'warning') warningCount++;
          if (issue.severity === 'info') infoCount++;
        }
      }
    }
    
    // Validate commit message if provided
    const messageIssues = reportMessageIssues(command);
    totalIssues += messageIssues;
    warningCount += messageIssues;
    
    // Run linter
    const lintResults = runLinter(toLintPaths(filesToCheck));
    
    if (lintResults.eslint && !lintResults.eslint.success) {
      console.error('\nESLint Issues:');
      console.error(lintResults.eslint.output);
      totalIssues++;
      errorCount++;
    }
    
    if (lintResults.pylint && !lintResults.pylint.success) {
      console.error('\nPylint Issues:');
      console.error(lintResults.pylint.output);
      totalIssues++;
      errorCount++;
    }
    
    if (lintResults.golint && !lintResults.golint.success) {
      console.error('\ngolint Issues:');
      console.error(lintResults.golint.output);
      totalIssues++;
      errorCount++;
    }
    
    // Summary
    if (totalIssues > 0) {
      console.error(`\nSummary: ${totalIssues} issue(s) found (${errorCount} error(s), ${warningCount} warning(s), ${infoCount} info)`);
      
      if (errorCount > 0) {
        console.error('\n[Hook] ERROR: Commit blocked due to critical issues. Fix them before committing.');
        return { output: rawInput, exitCode: 2 };
      } else {
        console.error('\n[Hook] WARNING: Warnings found. Consider fixing them, but commit is allowed.');
        console.error('[Hook] To bypass these checks, use: git commit --no-verify');
      }
    } else {
      console.error('\n[Hook] PASS: All checks passed!');
    }
    
  } catch (error) {
    console.error(`[Hook] Error: ${error.message}`);
    // Non-blocking on error
  }
  
  return { output: rawInput, exitCode: 0 };
}

function run(rawInput) {
  const result = evaluate(rawInput);
  return {
    stdout: result.output,
    exitCode: result.exitCode,
  };
}

// ── stdin entry point ────────────────────────────────────────────
if (require.main === module) {
  let data = '';
  process.stdin.setEncoding('utf8');
  
  process.stdin.on('data', chunk => {
    if (data.length < MAX_STDIN) {
      const remaining = MAX_STDIN - data.length;
      data += chunk.substring(0, remaining);
    }
  });
  
  process.stdin.on('end', () => {
    const result = evaluate(data);
    process.stdout.write(result.output);
    process.exit(result.exitCode);
  });
}

module.exports = {
  run,
  evaluate,
  mayRunChildProcess,
  validateCommitMessage,
  findFileIssues,
  isPlaceholderSecret,
  getLinterInvocation,
  golintSucceeded,
  runLinter
};
