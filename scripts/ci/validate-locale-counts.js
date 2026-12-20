#!/usr/bin/env node
/**
 * Locale catalog-count guard.
 *
 * catalog.js pins the English and zh-CN surfaces exactly. Every other README
 * variant (docs/<locale>/README.md, README.<locale>.md) was unguarded and had
 * drifted to stale or contradictory counts. This guard checks the three shapes
 * of *current-offer* claim those files share with the English README:
 *
 *   1. root project-tree lines   `|-- agents/   # 72 ...`
 *   2. comparison-table rows     `| Agents | 72 agents |`
 *   3. the quick-start sentence  `... 72 agents, 328 skills and 99 commands ...`
 *
 * List bullets are skipped on purpose: in every locale they carry release notes
 * ("What's new in vX"), whose counts are historical facts, not current claims.
 * Lines about a single harness integration (OpenCode) are skipped for the same
 * reason. Counts come from catalog.js buildCatalog, never from a second source.
 *
 *   node scripts/ci/validate-locale-counts.js          # check, exit 1 on drift
 *   node scripts/ci/validate-locale-counts.js --write  # rewrite drifted numbers
 *   node scripts/ci/validate-locale-counts.js --json   # machine-readable report
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { buildCatalog } = require('./catalog');

const ROOT = path.join(__dirname, '../..');
const CATEGORIES = ['agents', 'skills', 'commands'];

// Category stems across the shipped locales. Matching is case-insensitive and
// prefix-based, so "agentes", "агентам", "навичок" resolve to their category.
const STEMS = Object.freeze({
  agents: ['agent', 'subagent', 'エージェント', '에이전트', 'агент', 'субагент', '代理', '智能体', '智能體',
    'ajan', 'এজেন্ট', 'ایجنٹ', 'وكيل', 'وكلاء', 'เอเจนต์', 'tác tử', 'agentów', 'agenten'],
  skills: ['skill', 'スキル', '스킬', 'навык', 'навич', '技能', 'স্কিল', 'habilidad', 'competenc', 'beceri',
    'umiejętn', 'ทักษะ', 'kỹ năng', 'مہارت', 'مهار', 'fähigkeit'],
  commands: ['command', 'comando', 'comandi', 'befehl', 'コマンド', '커맨드', '명령', 'команд', '命令', '指令',
    'komut', 'কমান্ড', 'polecen', 'คำสั่ง', 'lệnh', 'کمانڈ', 'أمر', 'أوامر', 'shim'],
});

function escapeRegex(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
const stemGroup = category => `(?:${STEMS[category].map(escapeRegex).join('|')})`;

function categoryOfWord(word) {
  const lower = String(word || '').toLowerCase();
  for (const category of CATEGORIES) {
    if (STEMS[category].some(stem => lower.startsWith(stem.toLowerCase()))) return category;
  }
  return null;
}

const NUMBER = '(?<![A-Za-z0-9])(\\d+)(\\+?)(?![A-Za-z0-9])';
const TREE_RE = /^(?:\|--|├──|└──)\s*(agents|skills|commands)\/\s+#[^\d\n]*?(\d+)(\+?)(?![A-Za-z0-9])/;
// Parse the selected value cell separately so closing bold markers cannot
// become a category word. Other harness columns retain their own inventories.
const TABLE_NUMBER_RE = /^(\d+)(\+?)(?![A-Za-z0-9])/;
const TABLE_WORD_RE = /^([^\s|\d*][^\s|*]*)/;
const HARNESS_HEADER_RE = /\b(?:claude\s+code|cursor(?:\s+ide)?|codex(?:\s+cli)?|opencode|gemini|copilot|antigravity|qwen|zed|kimi)\b/i;
const SEPARATOR_RE = /^\|\s*:?-{3,}/;
// Markdown escapes keep a pipe inside its cell. Keep source positions so a
// repair changes only the selected harness column, including after escapes.
function tableCellsWithOffsets(line) {
  const cells = [];
  let start = 0;
  let backslashes = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '|' && backslashes % 2 === 0) {
      if (start > 0) cells.push({ text: line.slice(start, index), start });
      start = index + 1;
    }
    backslashes = line[index] === '\\' ? backslashes + 1 : 0;
  }
  if (start > 0 && start < line.length) cells.push({ text: line.slice(start), start });
  return cells;
}
const tableCells = line => tableCellsWithOffsets(line).map(cell => cell.text.trim());
const SENTENCE_RE = new RegExp(
  `${NUMBER}[^\\d\\n]{0,12}?${stemGroup('agents')}[^\\d\\n]{0,30}?${NUMBER}[^\\d\\n]{0,12}?${stemGroup('skills')}`
  + `[^\\d\\n]{0,30}?${NUMBER}[^\\d\\n]{0,45}?${stemGroup('commands')}`, 'iu');

function parseTableCell(text) {
  let cursor = 0;
  const skipSpace = () => { while (/\s/.test(text[cursor] || '')) cursor += 1; };
  const skipToken = token => {
    if (!text.startsWith(token, cursor)) return false;
    cursor += token.length;
    skipSpace();
    return true;
  };
  skipSpace();
  skipToken('**');
  if (text.startsWith('PASS:', cursor)) {
    cursor += 5;
    skipSpace();
  } else {
    skipToken('\u2705');
  }
  const count = text.slice(cursor).match(TABLE_NUMBER_RE);
  if (!count) return null;
  cursor += count[0].length;
  skipSpace();
  skipToken('**');
  skipSpace();
  let word = null;
  if (cursor < text.length) {
    const label = text.slice(cursor).match(TABLE_WORD_RE);
    if (!label) return null;
    word = label[1];
  }
  return { value: count[1], plus: count[2], word };
}

function isSkippedLine(line) {
  const trimmed = line.trimStart();
  return /^[-*+]\s/.test(trimmed) || /^\d+\.\s/.test(trimmed) || /opencode/i.test(line);
}

function labelled(label, category) {
  const text = label.trim();
  return Boolean(category) && /^[\p{L}\s]+$/u.test(text) && categoryOfWord(text) === category;
}

/** Select the Claude Code column by its header, retaining exact cell offsets. */
function tableClaim(line, lineNumber, header) {
  const claudeColumn = header ? header.findIndex(cell => /claude\s+code/i.test(cell)) : -1;
  if (header && header.slice(1).some(cell => HARNESS_HEADER_RE.test(cell)) && claudeColumn < 1) return null;
  const column = claudeColumn > 0 ? claudeColumn : 1;
  const cells = tableCellsWithOffsets(line);
  if (!cells[column]) return null;
  const label = cells[0].text.trim().replace(/^\*\*|\*\*$/g, '');
  const cell = cells[column];
  const count = parseTableCell(cell.text);
  if (!count) return null;
  const category = count.word ? categoryOfWord(count.word) : categoryOfWord(label);
  if (!labelled(label, category) || (!count.word && claudeColumn < 1)) return null;
  const literal = count.value + count.plus;
  const start = cell.start + cell.text.indexOf(literal);
  return { line: lineNumber, kind: 'table', category, value: Number(count.value), plus: count.plus === '+',
    spans: [{ start, end: start + literal.length }] };
}

function sentenceClaims(line, lineNumber) {
  const sentence = line.match(SENTENCE_RE);
  if (!sentence) return [];
  const claims = [];
  let cursor = sentence.index;
  for (const [group, category] of [[1, 'agents'], [3, 'skills'], [5, 'commands']]) {
    const literal = sentence[group] + sentence[group + 1];
    const start = line.indexOf(literal, cursor);
    cursor = start + literal.length;
    claims.push({ line: lineNumber, kind: 'sentence', category, value: Number(sentence[group]),
      plus: sentence[group + 1] === '+', spans: [{ start, end: start + literal.length }] });
  }
  return claims;
}

/** Return every current-offer count claim in a Markdown document. */
function findClaims(content) {
  const claims = [];
  const lines = content.split('\n');
  let header = null;
  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    if (SEPARATOR_RE.test(line)) header = index > 0 ? tableCells(lines[index - 1]) : null;
    else if (!line.startsWith('|')) header = null;
    const tree = line.match(TREE_RE);
    if (tree) {
      const start = tree.index + tree[0].length - tree[2].length - tree[3].length;
      claims.push({ line: lineNumber, kind: 'tree', category: tree[1], value: Number(tree[2]), plus: tree[3] === '+',
        spans: [{ start, end: start + tree[2].length + tree[3].length }] });
      return;
    }
    if (isSkippedLine(line)) return;
    if (line.startsWith('|')) {
      const claim = tableClaim(line, lineNumber, header);
      if (claim) claims.push(claim);
      return;
    }
    claims.push(...sentenceClaims(line, lineNumber));
  });
  return claims;
}

/** README variants other than the English and zh-CN files pinned by catalog.js. */
function listLocaleReadmes(root = ROOT) {
  const files = [];
  for (const entry of fs.readdirSync(root)) {
    if (/^README\.[A-Za-z-]+\.md$/.test(entry)) files.push(entry);
  }
  const docs = path.join(root, 'docs');
  if (fs.existsSync(docs)) {
    for (const entry of fs.readdirSync(docs, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(docs, entry.name, 'README.md'))) {
        files.push(path.posix.join('docs', entry.name, 'README.md'));
      }
    }
  }
  return files.sort();
}

function containedRealPath(root, file) {
  const rootPath = fs.realpathSync(root);
  const filePath = fs.realpathSync(path.resolve(root, file));
  if (filePath !== rootPath && !filePath.startsWith(rootPath + path.sep)) {
    throw new Error(`Locale README resolves outside root: ${file}`);
  }
  return filePath;
}

function checkLocaleCounts({ root = ROOT, files } = {}) {
  const catalog = buildCatalog(root);
  const expected = Object.fromEntries(CATEGORIES.map(category => [category, catalog[category].count]));
  const results = [];
  for (const file of files || listLocaleReadmes(root)) {
    const content = fs.readFileSync(containedRealPath(root, file), 'utf8');
    for (const claim of findClaims(content)) {
      const ok = claim.value === expected[claim.category] && !claim.plus;
      results.push({ file, ...claim, expected: expected[claim.category], ok });
    }
  }
  const drift = results.filter(result => !result.ok);
  return { expected, files: files || listLocaleReadmes(root), claims: results.length, drift, ok: drift.length === 0 };
}

function rewriteFile(root, file, expected) {
  const filePath = containedRealPath(root, file);
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  let changed = 0;
  const claims = findClaims(lines.join('\n'));
  const byLine = new Map();
  for (const claim of claims) {
    if (claim.value === expected[claim.category] && !claim.plus) continue;
    if (!byLine.has(claim.line)) byLine.set(claim.line, []);
    byLine.get(claim.line).push(claim);
  }
  for (const [lineNumber, lineClaims] of byLine) {
    let line = lines[lineNumber - 1];
    // Right-to-left so earlier offsets stay valid.
    for (const claim of lineClaims.sort((a, b) => b.spans[0].start - a.spans[0].start)) {
      const { start, end } = claim.spans[0];
      line = `${line.slice(0, start)}${expected[claim.category]}${line.slice(end)}`;
      changed += 1;
    }
    lines[lineNumber - 1] = line;
  }
  if (changed) fs.writeFileSync(filePath, lines.join('\n'));
  return changed;
}

function main(args = process.argv.slice(2), { root = ROOT, log = console.log, error = console.error } = {}) {
  const write = args.includes('--write');
  const json = args.includes('--json');
  const unknown = args.filter(arg => !['--write', '--json'].includes(arg));
  if (unknown.length) { error(`Unknown argument: ${unknown[0]}`); return 2; }
  try {
    let report = checkLocaleCounts({ root });
    if (write && !report.ok) {
      let total = 0;
      for (const file of [...new Set(report.drift.map(item => item.file))]) total += rewriteFile(root, file, report.expected);
      // Progress goes to stderr in --json mode so stdout stays parseable.
      (json ? error : log)(`Rewrote ${total} drifted locale count(s).`);
      report = checkLocaleCounts({ root });
    }
    if (json) log(JSON.stringify(report, null, 2));
    else if (report.ok) log(`Locale counts match the catalog across ${report.files.length} README variant(s) (${report.claims} claims).`);
    else {
      error(`Locale count drift: ${report.drift.length} claim(s) disagree with the catalog `
        + `(agents ${report.expected.agents}, skills ${report.expected.skills}, commands ${report.expected.commands}).`);
      for (const item of report.drift) {
        error(`  ${item.file}:${item.line} [${item.kind}] ${item.category} = ${item.value}${item.plus ? '+' : ''}, expected ${item.expected}`);
      }
      error('Run: node scripts/ci/validate-locale-counts.js --write');
    }
    return report.ok ? 0 : 1;
  } catch (cause) {
    error(`Locale count validation failed: ${cause.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { STEMS, categoryOfWord, checkLocaleCounts, findClaims, listLocaleReadmes, main, rewriteFile };
