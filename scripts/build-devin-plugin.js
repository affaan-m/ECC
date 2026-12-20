#!/usr/bin/env node
'use strict';

// Builds the isolated Devin plugin bundle at plugins/devin/.
//
// Devin treats the directory it installs as the plugin root and loads every
// surface it recognizes there: hooks/hooks.json, rules/*.md, agents/, skills/,
// AGENTS.md and .mcp.json. The ECC repository root carries Claude Code hooks
// and Claude-style rules, and the manifest has no field to switch those off, so
// the Devin adapter lives in its own directory that contains only the surfaces
// we intend Devin to load:
//
//   .devin-plugin/plugin.json  manifest (name ecc, version from package.json)
//   AGENTS.md                  always-on rule, copied from the repository root
//   .mcp.json                  copied from the repository root
//   skills/<name>/             the curated cross-harness set listed in .agents/skills
//   agents/<name>.md           canonical agents with Devin tool ids
//
// Devin rejects manifest paths that leave the plugin directory, so the bundle
// holds generated copies. Run with --check in CI to fail on drift.
//
// Install: devin plugins install affaan-m/ECC#plugins/devin

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { normalizeAgentTools } = require('./lib/agent-tools');
const { rewriteRepositoryDocLinks } = require('./lib/repository-doc-links');

const REPO_ROOT = path.resolve(__dirname, '..');
const BUNDLE_REL = path.join('plugins', 'devin');

// A subagent `allowed-tools` (alias `tools`) list is a real restriction in
// Devin. Checked against Devin CLI 3000.14: it resolves Read, Grep, Glob, Edit
// and Write case-insensitively (Glob surfaces as find_file_by_name), but it
// silently drops `Bash`, so an unconverted reviewer loses its shell. Emit
// Devin's own ids instead of relying on that.
const TOOL_NAME_MAP = new Map([
  ['Read', 'read'],
  ['NotebookRead', 'read'],
  ['Grep', 'grep'],
  ['Glob', 'glob'],
  ['Bash', 'exec'],
  ['PowerShell', 'exec'],
  ['Edit', 'edit'],
  ['MultiEdit', 'edit'],
  ['NotebookEdit', 'edit'],
  ['Write', 'write'],
]);

// No documented Devin allowlist id. Dropping narrows the agent, never widens it.
const DROPPED_TOOLS = new Set(['WebSearch', 'WebFetch', 'TodoWrite', 'Task', 'Agent']);

const CLAUDE_MODEL_ALIASES = new Set(['haiku', 'sonnet', 'opus', 'inherit']);

function usage() {
  return [
    'Build the isolated Devin plugin bundle at plugins/devin/.',
    '',
    'Usage:',
    '  node scripts/build-devin-plugin.js          write the bundle',
    '  node scripts/build-devin-plugin.js --check  exit 1 if the bundle is out of date',
  ].join('\n');
}

function parseArgs(argv) {
  const options = { check: false, help: false, root: REPO_ROOT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--root') {
      index += 1;
      if (!argv[index]) throw new Error('--root needs a directory');
      options.root = path.resolve(argv[index]);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function adaptToolName(tool) {
  if (TOOL_NAME_MAP.has(tool)) return TOOL_NAME_MAP.get(tool);
  if (DROPPED_TOOLS.has(tool)) return null;
  // Devin uses the same mcp__server__tool form as Claude Code.
  if (tool.startsWith('mcp__')) return tool;
  throw new Error(`No Devin mapping for agent tool "${tool}". Add it to TOOL_NAME_MAP or DROPPED_TOOLS.`);
}

function adaptAgent(text, fileName) {
  const source = text.replace(/\r\n/g, '\n');
  const match = source.match(/^---\n([\s\S]*?)\n---(\n|$)/);
  if (!match) throw new Error(`${fileName}: missing frontmatter`);

  const frontmatter = yaml.load(match[1]) || {};
  const hasTools = Object.hasOwn(frontmatter, 'tools');
  let tools = null;
  if (hasTools) {
    const seen = new Set();
    tools = [];
    for (const tool of normalizeAgentTools(frontmatter.tools).map(adaptToolName)) {
      if (tool && !seen.has(tool)) {
        seen.add(tool);
        tools.push(tool);
      }
    }
    // An empty list could read as "no restriction"; refuse rather than widen.
    if (tools.length === 0) {
      throw new Error(`${fileName}: no Devin tools left after mapping ${JSON.stringify(frontmatter.tools)}`);
    }
  }

  const lines = match[1].split('\n');
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^model\s*:/.test(line)) {
      const value = String(frontmatter.model || '').trim();
      // Claude tier aliases are not Devin model ids; use Devin's default subagent model.
      if (CLAUDE_MODEL_ALIASES.has(value)) continue;
      out.push(line);
      continue;
    }
    if (/^tools\s*:/.test(line) && hasTools) {
      while (index + 1 < lines.length && /^(?:\s|-(?:\s|$))/.test(lines[index + 1])) index += 1;
      out.push(`allowed-tools: ${tools.join(', ')}`);
      continue;
    }
    out.push(line);
  }

  return `---\n${out.join('\n')}\n---${match[2]}${source.slice(match[0].length)}`;
}

function listFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

// Returns Map<relative posix path inside the bundle, Buffer>.
function buildBundle(root) {
  const files = new Map();
  const put = (rel, content) => files.set(rel.split(path.sep).join('/'), Buffer.from(content));

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const manifest = {
    name: 'ecc',
    version: pkg.version,
    description: 'ECC for Devin: curated cross-harness skills, specialist subagents with Devin tool allowlists, and the shared AGENTS.md guidance. Generated by scripts/build-devin-plugin.js.',
    author: { name: 'Affaan Mustafa' },
    homepage: 'https://ecc.tools',
    repository: 'https://github.com/affaan-m/ECC',
    license: 'MIT',
    keywords: ['devin', 'agents', 'skills', 'tdd', 'code-review', 'security', 'workflow'],
    platforms: ['cloud', 'local'],
  };
  put('.devin-plugin/plugin.json', `${JSON.stringify(manifest, null, 2)}\n`);

  put('AGENTS.md', fs.readFileSync(path.join(root, 'AGENTS.md')));
  put('.mcp.json', fs.readFileSync(path.join(root, '.mcp.json')));

  // Skill selection follows the curated cross-harness list in .agents/skills.
  // Content comes from the canonical skills/ copy when it exists.
  const curated = fs.readdirSync(path.join(root, '.agents', 'skills'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  for (const name of curated) {
    const canonical = path.join(root, 'skills', name);
    const sourceDir = fs.existsSync(path.join(canonical, 'SKILL.md'))
      ? canonical
      : path.join(root, '.agents', 'skills', name);
    for (const file of listFiles(sourceDir)) {
      const relative = path.relative(sourceDir, file);
      const destination = path.join(root, BUNDLE_REL, 'skills', name, relative);
      const content = name === 'mcp-server-patterns' && relative === 'SKILL.md'
        ? rewriteRepositoryDocLinks(fs.readFileSync(file, 'utf8'), file, destination, root)
        : fs.readFileSync(file);
      put(path.join('skills', name, relative), content);
    }
  }

  const agentsDir = path.join(root, 'agents');
  for (const name of fs.readdirSync(agentsDir).filter(file => file.endsWith('.md')).sort()) {
    put(path.join('agents', name), adaptAgent(fs.readFileSync(path.join(agentsDir, name), 'utf8'), name));
  }

  put('README.md', [
    '# ECC Devin plugin (generated)',
    '',
    'Do not edit files here by hand. Regenerate with `node scripts/build-devin-plugin.js`.',
    '',
    'Install: `devin plugins install affaan-m/ECC#plugins/devin`',
    '',
    'See docs/DEVIN-GUIDE.md for what this bundle loads and why it is isolated from the repository root.',
    '',
  ].join('\n'));

  return files;
}

function diffBundle(expected, bundleDir) {
  const problems = [];
  const actual = fs.existsSync(bundleDir) ? listFiles(bundleDir) : [];
  const actualRel = new Set(actual.map(file => path.relative(bundleDir, file).split(path.sep).join('/')));
  for (const [rel, content] of expected) {
    if (!actualRel.has(rel)) problems.push(`missing: ${rel}`);
    else if (!fs.readFileSync(path.join(bundleDir, rel)).equals(content)) problems.push(`stale: ${rel}`);
  }
  for (const rel of actualRel) {
    if (!expected.has(rel)) problems.push(`unexpected: ${rel}`);
  }
  return problems;
}

function writeBundle(expected, bundleDir) {
  fs.rmSync(bundleDir, { recursive: true, force: true });
  for (const [rel, content] of expected) {
    const target = path.join(bundleDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const bundleDir = path.join(options.root, BUNDLE_REL);
  const expected = buildBundle(options.root);
  if (options.check) {
    const problems = diffBundle(expected, bundleDir);
    if (problems.length) {
      console.error(`plugins/devin is out of date (${problems.length} file(s)). Run: node scripts/build-devin-plugin.js`);
      for (const problem of problems.slice(0, 20)) console.error(`  ${problem}`);
      process.exit(1);
    }
    console.log(`plugins/devin is up to date (${expected.size} files).`);
    return;
  }
  writeBundle(expected, bundleDir);
  console.log(`Wrote ${expected.size} files to ${BUNDLE_REL}.`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { adaptAgent, adaptToolName, buildBundle, diffBundle, TOOL_NAME_MAP, DROPPED_TOOLS };
