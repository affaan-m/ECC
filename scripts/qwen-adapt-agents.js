#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { normalizeAgentTools } = require('./lib/agent-tools');

// Qwen Code is a Gemini CLI descendant, so most tool ids match Gemini's. Three
// entries deliberately differ from gemini-adapt-agents.js:
//
//   Edit      -> edit            (Gemini uses `replace`)
//   WebSearch -> web_search      (Gemini uses `google_web_search`)
//   mcp__*    -> unchanged       (Gemini lowercases to mcp_server_tool; Qwen
//                                 keeps the double-underscore form)
const TOOL_NAME_MAP = new Map([
  ['Read', 'read_file'],
  ['ReadFile', 'read_file'],
  ['NotebookRead', 'read_file'],
  ['Write', 'write_file'],
  ['Edit', 'edit'],
  ['MultiEdit', 'edit'],
  ['Bash', 'run_shell_command'],
  ['Grep', 'grep_search'],
  ['Glob', 'glob'],
  ['WebFetch', 'web_fetch'],
  // `web_search` is a deferred tool and only resolves for providers that offer a
  // search agent, so it is not universally present. Mapping it is still the
  // better default than dropping it: where the provider supports it the agent
  // gains the capability, and where it does not Qwen Code ignores an unresolvable
  // entry in `tools:` without warning.
  ['WebSearch', 'web_search'],
  ['TodoWrite', 'todo_write'],
  ['Task', 'agent'],
]);

// Qwen Code supports `color:`, but only this palette. An unlisted value is
// dropped at load time with a SUBAGENT_MANAGER warning, so remap where the
// intent is clear and drop the rest rather than shipping a field that warns.
const VALID_COLORS = new Set([
  'red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan', 'auto',
]);
const COLOR_MAP = new Map([['teal', 'cyan']]);

function usage() {
  return [
    'Adapt ECC agent frontmatter for Qwen Code.',
    '',
    'Usage:',
    '  node scripts/qwen-adapt-agents.js [agents-dir]',
    '',
    "Defaults to .qwen/agents under the current working directory.",
    'Rewrites tools: to Qwen Code tool ids and remaps color: values outside the',
    'Qwen Code palette.',
  ].join('\n');
}

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { help: true };
  }

  const positional = [];
  for (const arg of argv) {
    if (arg.startsWith('-')) {
      // Reject rather than ignore. This script rewrites files in place, so
      // silently discarding an unrecognized flag would let `--dry-run` — or any
      // mistyped option — modify every installed agent and still exit 0.
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  if (positional.length > 1) {
    throw new Error('Expected at most one agents directory argument');
  }

  return {
    help: false,
    agentsDir: path.resolve(positional[0] || path.join(process.cwd(), '.qwen', 'agents')),
  };
}

function ensureDirectory(dirPath) {
  if (!fs.existsSync(dirPath)) {
    throw new Error(`Agents directory not found: ${dirPath}`);
  }

  if (!fs.statSync(dirPath).isDirectory()) {
    throw new Error(`Expected a directory: ${dirPath}`);
  }
}

function adaptToolName(toolName) {
  const mapped = TOOL_NAME_MAP.get(toolName);
  if (mapped) {
    return mapped;
  }

  // Qwen Code keeps the mcp__server__tool shape, so MCP entries pass through.
  return toolName;
}

function formatToolLine(tools) {
  // Comma-separated scalar rather than the JSON flow sequence
  // gemini-adapt-agents.js emits: Qwen Code parses both, and the scalar form is
  // what its own agent examples use.
  const joined = tools.join(', ');
  const plainLine = `tools: ${joined}`;
  // A tool name may hold characters YAML would read as a comment or as flow
  // syntax (`custom #tool`), so the plain form is used only when it parses back
  // to exactly the same tools list; otherwise the whole scalar is quoted.
  if (yamlLoadsToolValue(plainLine, joined)) {
    return plainLine;
  }
  return `tools: ${JSON.stringify(joined)}`;
}

function yamlLoadsToolValue(line, expected) {
  try {
    const parsed = yaml.load(line);
    return Boolean(parsed) && parsed.tools === expected;
  } catch (_error) {
    return false;
  }
}

// YAML separates tokens with a space or a tab only. Every other character,
// no-break spaces included, is ordinary scalar content, so value matching and
// comment tails must not use the wider JS `\s` or `trim()`.
function trimYamlSpace(value) {
  return value.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
}

function trimYamlStart(value) {
  return value.replace(/^[ \t]+/, '');
}

// A quote opens a YAML scalar only where a scalar may begin: at the start of
// the value, directly after a flow collection opener or separator, after a
// `:`/`?` mapping indicator that is followed by whitespace, or after a node
// property such as `!!str` or `&anchor` that starts the scalar itself. Any
// other quote character belongs to a plain scalar; reading it as an opening
// quote makes `tools: [Read, custom'tool]` swallow every field after it while
// the conversion still reports success.
function createYamlScanState() {
  return {
    depth: 0,
    quote: null,
    escaped: false,
    previous: null,
    precededBySpace: true,
    scalarStart: true,
    nodeProperty: false,
    nodePropertySeparated: false,
    verbatimTag: false
  };
}

function isYamlQuoteBoundary(state) {
  if (state.nodeProperty) {
    // `&a'b` is a single anchor token whose name may contain a quote, so the
    // property's scalar quote may open only once that token is separated.
    return state.nodePropertySeparated;
  }
  if (state.previous === null
    || state.previous === '['
    || state.previous === '{'
    || state.previous === ',') {
    return true;
  }
  return state.precededBySpace && (state.previous === ':' || state.previous === '?');
}

// The scan state is a value, not scratch space: every helper returns the state
// that follows from the character it was given, and the caller carries that
// value forward. Nothing here writes into the state it received.
function closeYamlScalar(state) {
  return {
    ...state,
    quote: null,
    scalarStart: false,
    nodeProperty: false,
    nodePropertySeparated: false
  };
}

// Advances the state for one character inside a quoted scalar. `skipNext` is
// true when the next character is the second half of a doubled single quote.
function advanceQuotedYamlCharacter(character, nextCharacter, state) {
  if (state.quote === '"') {
    if (state.escaped) {
      return { state: { ...state, escaped: false }, skipNext: false };
    }
    if (character === '\\') {
      return { state: { ...state, escaped: true }, skipNext: false };
    }
    if (character === '"') {
      return { state: closeYamlScalar(state), skipNext: false };
    }
    return { state, skipNext: false };
  }
  if (character === "'" && nextCharacter === "'") {
    return { state, skipNext: true };
  }
  if (character === "'") {
    return { state: closeYamlScalar(state), skipNext: false };
  }
  return { state, skipNext: false };
}

// Advances the state for one unquoted non-space character. `openedQuote` is
// true when the character opened a quoted scalar.
function advanceUnquotedYamlCharacter(character, nextCharacter, state) {
  if ((character === '"' || character === "'") && isYamlQuoteBoundary(state)) {
    return { state: { ...state, quote: character }, openedQuote: true };
  }
  if (character === '!'
    && state.scalarStart
    && nextCharacter === '<'
    && (!state.nodeProperty || state.nodePropertySeparated)) {
    // `!<tag:yaml.org,2002:str> ` is one tag token: the URI may hold commas
    // and brackets, and none of them are flow syntax. `&a!<b` is an anchor
    // name, not a tag, so this only starts where a node property may begin.
    return {
      state: { ...state, verbatimTag: true, nodeProperty: true, nodePropertySeparated: false },
      openedQuote: false
    };
  }
  if (character === '[' || character === '{') {
    return {
      state: { ...state, depth: state.depth + 1, scalarStart: true, nodeProperty: false, nodePropertySeparated: false },
      openedQuote: false
    };
  }
  if (character === ']' || character === '}') {
    return {
      state: { ...state, depth: state.depth - 1, scalarStart: false, nodeProperty: false, nodePropertySeparated: false },
      openedQuote: false
    };
  }
  if (character === ',') {
    return {
      state: { ...state, scalarStart: true, nodeProperty: false, nodePropertySeparated: false },
      openedQuote: false
    };
  }
  if ((character === '!' || character === '&') && state.scalarStart) {
    // `!!str`, `!tag`, `&anchor`: the quoted scalar after it still starts a
    // scalar, but a `!`/`&` inside an existing plain scalar does not.
    return { state: { ...state, nodeProperty: true, nodePropertySeparated: false }, openedQuote: false };
  }
  if (!state.nodeProperty || state.nodePropertySeparated) {
    // The rest of a node property token leaves `nodeProperty` set; any other
    // character belongs to a plain scalar.
    return {
      state: { ...state, scalarStart: false, nodeProperty: false, nodePropertySeparated: false },
      openedQuote: false
    };
  }
  return { state, openedQuote: false };
}

// Walks one line of YAML outside quoted scalars. Returns the state to carry
// into the next line together with the index of an unquoted comment marker
// (-1 when the line has no comment). Depth, quote and node-property state
// carry over between lines through the returned state.
function scanYamlLine(line, state) {
  // A line break separates tokens and ends any escape sequence: a backslash at
  // the end of a line escapes the line break, not the next line's first
  // character.
  let current = {
    ...state,
    precededBySpace: true,
    escaped: false,
    nodePropertySeparated: state.nodeProperty ? true : state.nodePropertySeparated
  };

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (current.quote !== null) {
      const advanced = advanceQuotedYamlCharacter(character, line[index + 1], current);
      current = advanced.state;
      if (advanced.skipNext) {
        index += 1;
      }
      continue;
    }
    if (current.verbatimTag) {
      if (character === '>') {
        current = { ...current, verbatimTag: false, previous: '>' };
      }
      continue;
    }
    if (character === '#' && (index === 0 || /[ \t]/.test(line[index - 1]))) {
      return { state: current, commentIndex: index };
    }
    if (/[ \t]/.test(character)) {
      current = {
        ...current,
        precededBySpace: true,
        nodePropertySeparated: current.nodeProperty ? true : current.nodePropertySeparated
      };
      continue;
    }
    const advanced = advanceUnquotedYamlCharacter(character, line[index + 1], current);
    if (advanced.openedQuote) {
      current = advanced.state;
      continue;
    }
    current = { ...advanced.state, precededBySpace: false, previous: character };
  }

  return { state: current, commentIndex: -1 };
}

function stripUnquotedYamlComment(value) {
  const { commentIndex } = scanYamlLine(value, createYamlScanState());
  return trimYamlSpace(commentIndex >= 0 ? value.slice(0, commentIndex) : value);
}

function unquoteYamlScalar(rawValue) {
  if (
    rawValue.length >= 2
    && ((rawValue.startsWith('"') && rawValue.endsWith('"'))
      || (rawValue.startsWith("'") && rawValue.endsWith("'")))
  ) {
    return rawValue.slice(1, -1);
  }
  return rawValue;
}

function adaptModel(line) {
  const match = line.match(/^model[ \t]*:[ \t]*(.*)$/);
  if (!match) {
    return null;
  }
  const value = unquoteYamlScalar(stripUnquotedYamlComment(match[1]));
  if (value === 'haiku' || value === 'sonnet' || value === 'opus') {
    return { line: 'model: inherit', changed: true };
  }
  return null;
}

function adaptColor(line) {
  const trimmed = trimYamlStart(line);
  const colon = trimmed.indexOf(':');
  if (colon < 0 || trimYamlSpace(trimmed.slice(0, colon)) !== 'color') {
    return null;
  }
  const rawValue = stripUnquotedYamlComment(trimmed.slice(colon + 1));
  if (!rawValue) return null;
  const indent = line.slice(0, line.length - trimmed.length);
  const value = unquoteYamlScalar(rawValue);
  if (VALID_COLORS.has(value)) {
    return { line, changed: false };
  }

  const remapped = COLOR_MAP.get(value);
  if (remapped) {
    return { line: `${indent}color: ${remapped}`, changed: true };
  }

  return { line: null, changed: true };
}

function findToolsBlockEnd(lines, startIndex) {
  const line = lines[startIndex];
  const afterColon = stripUnquotedYamlComment(line.slice(line.indexOf(':') + 1));
  const valuePart = afterColon.replace(/^(?:(?:&|!)[^ \t]+[ \t]*)+/, '');

  if (valuePart.startsWith('[')) {
    let scan = scanYamlLine(valuePart, createYamlScanState());
    let end = startIndex;
    while ((scan.state.depth > 0 || scan.state.quote !== null) && end + 1 < lines.length) {
      end += 1;
      scan = scanYamlLine(lines[end], scan.state);
    }
    return end;
  }

  const allowIndentlessSequence = valuePart === '';
  let lastToolLine = startIndex;
  let lookahead = startIndex;
  while (lookahead + 1 < lines.length) {
    const nextLine = lines[lookahead + 1];
    const isBlankOrComment = /^[ \t]*(?:#|$)/.test(nextLine);
    const isIndentedContent = /^[ \t]+[^# \t]/.test(nextLine);
    const isSequenceItem = allowIndentlessSequence && /^-(?:[ \t]|$)/.test(nextLine);
    if (!isBlankOrComment && !isIndentedContent && !isSequenceItem) {
      break;
    }
    lookahead += 1;
    if (isIndentedContent || isSequenceItem) {
      lastToolLine = lookahead;
    }
  }
  return lastToolLine;
}

function buildAdaptedToolsLine(sourceTools) {
  const adaptedTools = [];
  const seen = new Set();

  for (const tool of sourceTools.map(adaptToolName)) {
    if (!tool || seen.has(tool)) {
      continue;
    }
    seen.add(tool);
    adaptedTools.push(tool);
  }

  return formatToolLine(adaptedTools);
}

function parseSourceTools(rawFrontmatter) {
  const firstMappingLine = rawFrontmatter.split('\n').find(line => {
    const trimmed = trimYamlSpace(line);
    return trimmed && !trimmed.startsWith('#');
  });
  if (firstMappingLine && /^[ \t]/.test(firstMappingLine)) {
    throw new Error('Unsupported indented Qwen agent frontmatter: use unindented root mapping keys');
  }

  const frontmatter = yaml.load(rawFrontmatter);
  const hasTools = Boolean(frontmatter && Object.hasOwn(frontmatter, 'tools'));
  const sourceTools = hasTools ? normalizeAgentTools(frontmatter.tools) : null;
  // Qwen 0.25.0 definition files interpret [] as inherit-all, unlike its
  // internal runtime ToolConfig. Reject rather than broaden source authority.
  // https://github.com/QwenLM/qwen-code/blob/v0.25.0/packages/core/src/subagents/subagent-manager.ts#L1661-L1685
  if (hasTools && sourceTools.length === 0) {
    throw new Error('Unsupported empty tools allowlist: Qwen Code inherits all tools for an empty agent list; omit tools only when inheritance is intended');
  }

  if (hasTools && !/^tools[ \t]*:/m.test(rawFrontmatter)) {
    throw new Error('Unsupported Qwen tools key format: use an unquoted root tools key');
  }

  return { hasTools, sourceTools };
}

// Everything after a tools value: trailing spacing plus any inline comment, so
// a compatible line stays byte for byte and a rewritten block keeps the comment
// on its closing line. The comment marker is located with the scan state
// carried through the whole value, so a `#` inside a quoted tool name is not
// mistaken for one.
function toolsBlockTail(lines, startIndex, endIndex) {
  let state = createYamlScanState();
  let commentIndex = -1;
  for (let index = startIndex; index <= endIndex; index += 1) {
    const scan = scanYamlLine(lines[index], state);
    state = scan.state;
    commentIndex = index === endIndex ? scan.commentIndex : -1;
  }
  const closingLine = lines[endIndex];
  const codePart = commentIndex >= 0 ? closingLine.slice(0, commentIndex) : closingLine;
  return closingLine.slice(codePart.replace(/[ \t]+$/, '').length);
}

function rewriteFrontmatterLines(lines, hasTools, sourceTools) {
  let changed = false;
  const updatedLines = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const model = adaptModel(line);
    if (model) {
      updatedLines.push(model.line);
      changed = true;
      continue;
    }
    const color = line === trimYamlStart(line) ? adaptColor(line) : null;
    if (color) {
      if (color.changed) changed = true;
      if (color.line !== null) updatedLines.push(color.line);
      continue;
    }
    if (/^tools[ \t]*:/.test(line) && hasTools) {
      const endIndex = findToolsBlockEnd(lines, index);
      const singleLine = endIndex === index;
      const tail = toolsBlockTail(lines, index, endIndex);
      if (!singleLine) {
        index = endIndex;
        changed = true;
      }
      const updatedLine = buildAdaptedToolsLine(sourceTools) + tail;
      if (updatedLine !== line) changed = true;
      updatedLines.push(updatedLine);
      continue;
    }
    updatedLines.push(line);
  }

  return { changed, updatedLines };
}

function adaptFrontmatter(text) {
  const match = text.match(/^---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!match) {
    return { text, changed: false };
  }

  const headerEol = match[1];
  const trailingFenceEol = match[3];
  const originalBody = text.slice(match[0].length);
  const rawFrontmatter = match[2].replace(/\r\n/g, '\n');
  const { hasTools, sourceTools } = parseSourceTools(rawFrontmatter);
  const { changed, updatedLines } = rewriteFrontmatterLines(rawFrontmatter.split('\n'), hasTools, sourceTools);

  if (!changed) {
    return { text, changed: false };
  }

  // Aliases or other unsupported forms must fail during preflight, never
  // leave an invalid definition in either a standalone or managed install.
  try {
    yaml.load(updatedLines.join('\n'));
  } catch (_error) {
    throw new Error('Unsupported Qwen frontmatter conversion: transformed YAML is invalid; use a plain tools list');
  }

  const adaptedHeader = `---${headerEol}${updatedLines.join(headerEol)}${headerEol}---${trailingFenceEol}`;

  return {
    text: `${adaptedHeader}${originalBody}`,
    changed: true,
  };
}

function adaptAgents(dirPath) {
  ensureDirectory(dirPath);

  let updated = 0;
  let unchanged = 0;

  const prepared = [];
  // Validate the entire batch before rewriting any installed agent.
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) {
      continue;
    }

    const filePath = path.join(dirPath, entry.name);
    const original = fs.readFileSync(filePath, 'utf8');
    let adapted;
    try {
      adapted = adaptFrontmatter(original);
    } catch (error) {
      throw new Error(`${entry.name}: ${error.message}`);
    }
    prepared.push({ filePath, adapted });
  }

  for (const { filePath, adapted } of prepared) {
    if (adapted.changed) {
      fs.writeFileSync(filePath, adapted.text);
      updated += 1;
    } else {
      unchanged += 1;
    }
  }

  return { updated, unchanged };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const result = adaptAgents(options.agentsDir);
  console.log(`Updated ${result.updated} agent file(s); ${result.unchanged} already compatible`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { adaptFrontmatter, createYamlScanState, scanYamlLine };
