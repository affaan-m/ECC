'use strict';

// omp (oh-my-pi) discovers agents from ~/.omp/agent/agents/*.md. ECC agents are
// written in the Claude Code dialect: `model:` selects a Claude model and
// `tools:` lists Claude tool names. omp has no per-agent model selection and a
// different built-in tool surface, so the omp-home install target projects the
// frontmatter at install time with the `omp-agent-frontmatter` content transform.

const { normalizeAgentTools } = require('./agent-tools');

const TOOL_NAME_MAP = new Map([
  ['read', 'read'],
  ['write', 'write'],
  ['edit', 'edit'],
  ['multiedit', 'edit'],
  ['grep', 'grep'],
  ['glob', 'glob'],
  ['bash', 'bash'],
  ['websearch', 'web_search'],
  ['webfetch', 'read'],
  ['todowrite', 'todo'],
  ['task', 'task'],
  ['agent', 'task'],
  ['askuserquestion', 'ask'],
]);

function adaptToolName(toolName) {
  const mapped = TOOL_NAME_MAP.get(String(toolName).trim().toLowerCase());
  // MCP-only names (mcp__*) and unmapped Claude tools are dropped: no MCP
  // servers are configured for the omp install, and an unmapped tool name in
  // the omp agent contract is a violation rather than a no-op.
  return mapped || null;
}

function adaptTools(rawValue) {
  const adapted = [];
  for (const name of normalizeAgentTools(rawValue)) {
    const mapped = adaptToolName(name);
    if (mapped && !adapted.includes(mapped)) {
      adapted.push(mapped);
    }
  }
  return adapted;
}

function adaptFrontmatter(text) {
  // Project only the frontmatter block; the body is carried through verbatim so
  // mixed line endings (CRLF header, LF body) survive the round trip.
  const block = text.match(/^---\r?\n[\s\S]*?\r?\n---/);
  if (!block) {
    return { text, changed: false };
  }
  const headerText = block[0];
  const body = text.slice(headerText.length);

  // A Windows-saved agent would otherwise be reported as already compatible
  // while its Claude tool names stayed in place. Normalize for parsing, then
  // restore the header's original ending style.
  const usesCrlf = headerText.includes('\r\n');
  const source = usesCrlf ? headerText.replace(/\r\n/g, '\n') : headerText;
  const inner = source.match(/^---\n([\s\S]*)\n---$/);
  if (!inner) {
    return { text, changed: false };
  }

  const lines = inner[1].split('\n');
  const kept = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (/^model\s*:/.test(line)) {
      // omp subagents inherit the invoking model; there is no omp model field
      // to map, so the Claude-only key is dropped.
      continue;
    }

    const tools = line.match(/^tools\s*:\s*(.*)$/);
    if (tools) {
      const inlineValue = tools[1].trim();
      if (inlineValue === '') {
        // Look past comments and blank lines: a YAML list under `tools:` is
        // block style regardless of what sits between the key and the items.
        let lookahead = index + 1;
        while (lookahead < lines.length && /^\s*(#.*)?$/.test(lines[lookahead])) {
          lookahead += 1;
        }
        if (lookahead < lines.length && /^\s*-\s/.test(lines[lookahead])) {
          throw new Error(
            'Unsupported block-style omp agent tools list: use an inline comma-separated tools value'
          );
        }
      }
      const adapted = adaptTools(inlineValue);
      if (adapted.length > 0) {
        kept.push(`tools: ${adapted.join(', ')}`);
      }
      // An empty result (e.g. MCP-only tools) drops the key so omp applies its
      // default tool inheritance instead of an empty deny-all contract.
      continue;
    }

    kept.push(line);
  }

  let adaptedHeader = `---\n${kept.join('\n')}\n---`;
  if (usesCrlf) {
    adaptedHeader = adaptedHeader.replace(/\n/g, '\r\n');
  }
  const finalText = adaptedHeader + body;
  return { text: finalText, changed: finalText !== text };
}

module.exports = { adaptFrontmatter };