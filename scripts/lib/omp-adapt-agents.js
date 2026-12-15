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
  // Normalize CRLF first (same rationale as qwen-adapt-agents): a Windows-saved
  // agent would otherwise be reported as already compatible while its Claude
  // tool names stayed in place. The original ending style is restored below.
  const usesCrlf = text.includes('\r\n');
  const source = usesCrlf ? text.replace(/\r\n/g, '\n') : text;

  const match = source.match(/^---\n([\s\S]*?)\n---(\n[\s\S]*)?$/);
  if (!match) {
    return { text, changed: false };
  }

  const [, frontmatter, rest = ''] = match;
  const lines = frontmatter.split('\n');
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
      if (inlineValue === '' && lines[index + 1] !== undefined && /^\s*-\s/.test(lines[index + 1])) {
        throw new Error(
          'Unsupported block-style omp agent tools list: use an inline comma-separated tools value'
        );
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

  const adaptedText = `---\n${kept.join('\n')}\n---${rest}`;
  const finalText = usesCrlf ? adaptedText.replace(/\n/g, '\r\n') : adaptedText;
  return { text: finalText, changed: finalText !== text };
}

module.exports = { adaptFrontmatter };