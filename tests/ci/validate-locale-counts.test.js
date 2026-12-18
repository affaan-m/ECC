/**
 * Coverage for scripts/ci/validate-locale-counts.js.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { categoryOfWord, checkLocaleCounts, findClaims, main, rewriteFile } = require('../../scripts/ci/validate-locale-counts');

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    return true;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function fixture(readmes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-locale-counts-'));
  for (const [category, count] of [['agents', 3], ['commands', 2]]) {
    fs.mkdirSync(path.join(root, category));
    for (let i = 0; i < count; i += 1) fs.writeFileSync(path.join(root, category, `${category}-${i}.md`), '# x\n');
  }
  for (let i = 0; i < 4; i += 1) {
    fs.mkdirSync(path.join(root, 'skills', `s${i}`), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills', `s${i}`, 'SKILL.md'), '# s\n');
  }
  for (const [file, content] of Object.entries(readmes)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
}

function runTests() {
  console.log('\n=== Testing CI validate-locale-counts.js ===\n');
  let passed = 0;
  let failed = 0;

  if (test('maps localized category words to catalog categories', () => {
    assert.strictEqual(categoryOfWord('агентам'), 'agents');
    assert.strictEqual(categoryOfWord('навичок'), 'skills');
    assert.strictEqual(categoryOfWord('comandos'), 'commands');
    assert.strictEqual(categoryOfWord('스킬'), 'skills');
    assert.strictEqual(categoryOfWord('hooks'), null);
  })) passed++; else failed++;

  if (test('finds tree, table and quick-start sentence claims', () => {
    const claims = findClaims([
      '**Listo!** Ahora tienes acceso a 63 agentes, 249 skills y 79 shims de comandos legados.',
      '|-- agents/           # 63 subagentes especializados',
      '| Agentes | 63 agentes | 12 agentes | **Claude Code lidera** |',
    ].join('\n'));
    assert.deepStrictEqual(claims.map(c => `${c.kind}:${c.category}:${c.value}`), [
      'sentence:agents:63', 'sentence:skills:249', 'sentence:commands:79', 'tree:agents:63', 'table:agents:63',
    ]);
  })) passed++; else failed++;

  if (test('ignores release-note bullets, OpenCode lines and third-party table rows', () => {
    const claims = findClaims([
      '- **Superficie sincronizada** — 63 agentes, 249 skills y 79 shims de comandos legados.',
      'OpenCode integration: 12 agents, 16 skills and 24 commands.',
      '| [trading-skills](https://example.invalid) | 68 skills de trading |',
    ].join('\n'));
    assert.strictEqual(claims.length, 0);
  })) passed++; else failed++;

  if (test('bare counts are claims only in the Claude Code column of a comparison table', () => {
    const claims = findClaims([
      '| Feature | Claude Code | Cursor IDE | Codex CLI |',
      '|---------|-------------|------------|-----------|',
      '| **Agents** | 63 | Shared (AGENTS.md) | 12 |',
      '| **Skills** | 249 | Shared | 37 |',
      '',
      '| Category | Count | Details |',
      '|----------|-------|---------|',
      '| Agents | 48 | `.cursor/agents/ecc-*.md` when installed |',
      '| Skills | 32 | `.agents/skills/` per skill |',
    ].join('\n'));
    assert.deepStrictEqual(claims.map(c => `${c.kind}:${c.category}:${c.value}:${c.line}`), ['table:agents:63:3', 'table:skills:249:4']);
  })) passed++; else failed++;

  if (test('worded counts in other harness columns are preserved by checking and rewriting', () => {
    const content = [
      '| Feature | Cursor IDE | Claude Code |',
      '|---------|------------|-------------|',
      '| Agents | 48 agents | 3 agents |',
      '| Skills | 32 skills | 4 skills |',
      '',
      '| Feature | Codex CLI |',
      '|---------|-----------|',
      '| Skills | 32 skills |',
      '',
      '| Included | Count |',
      '|----------|-------|',
      '| Agents | 9 agents |',
    ].join('\n');
    const root = fixture({ 'README.yy.md': content });
    try {
      const report = checkLocaleCounts({ root });
      assert.deepStrictEqual(report.drift.map(item => [item.line, item.category]), [[12, 'agents']]);
      assert.strictEqual(main(['--write'], { root, log: () => {}, error: () => {} }), 0);
      assert.strictEqual(fs.readFileSync(path.join(root, 'README.yy.md'), 'utf8'),
        content.replace('| Agents | 9 agents |', '| Agents | 3 agents |'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('checks and rewrites bold bare counts without consuming the closing emphasis', () => {
    const content = '| Feature | Claude Code | Cursor IDE |\n|---|---|---|\n| Agents | **9** | **9** |\n| Skills | **9+** | **9+** |';
    const root = fixture({ 'README.yy.md': content });
    try {
      assert.deepStrictEqual(checkLocaleCounts({ root }).drift.map(item => [item.category, item.value]), [['agents', 9], ['skills', 9]]);
      assert.strictEqual(main(['--write'], { root, log: () => {}, error: () => {} }), 0);
      assert.strictEqual(fs.readFileSync(path.join(root, 'README.yy.md'), 'utf8'),
        '| Feature | Claude Code | Cursor IDE |\n|---|---|---|\n| Agents | **3** | **9** |\n| Skills | **4** | **9+** |');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  })) passed++; else failed++;

  if (test('checks and rewrites a later Claude Code column using exact cell offsets', () => {
    const content = '| Feature | Cursor IDE | Claude Code | Codex CLI |\n|---|---|---|---|\n| Agents | 9 agents | **9** | 9 agents |\n| Skills | **9** | 9 skills | 9 skills |';
    const root = fixture({ 'README.yy.md': content });
    try {
      assert.deepStrictEqual(checkLocaleCounts({ root }).drift.map(item => [item.category, item.value]), [['agents', 9], ['skills', 9]]);
      assert.strictEqual(main(['--write'], { root, log: () => {}, error: () => {} }), 0);
      assert.strictEqual(fs.readFileSync(path.join(root, 'README.yy.md'), 'utf8'),
        '| Feature | Cursor IDE | Claude Code | Codex CLI |\n|---|---|---|---|\n| Agents | 9 agents | **3** | 9 agents |\n| Skills | **9** | 4 skills | 9 skills |');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  })) passed++; else failed++;

  if (test('checks and rewrites the final Claude Code cell with or without a trailing pipe', () => {
    for (const trailingPipe of [false, true]) {
      for (const label of ['Feature', 'Feature\\|metric']) {
        const suffix = trailingPipe ? ' |' : '';
        const content = `| ${label} | Claude Code |${suffix}\n|---|---|${suffix}\n| Agents | 9 agents${suffix}`;
        const root = fixture({ 'README.yy.md': content });
        try {
          assert.deepStrictEqual(checkLocaleCounts({ root }).drift.map(item => [item.category, item.value]), [['agents', 9]]);
          assert.strictEqual(main(['--write'], { root, log: () => {}, error: () => {} }), 0);
          assert.strictEqual(fs.readFileSync(path.join(root, 'README.yy.md'), 'utf8'), content.replace('9 agents', '3 agents'));
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
      }
    }
  })) passed++; else failed++;

  if (test('escaped pipes keep earlier harness counts and source offsets intact', () => {
    for (const label of ['Feature', 'Feature\\|metric']) {
      const content = `| ${label} | Cursor IDE | Claude Code |\n|---|---|---|\n| Agents | Cursor\\|9 agents | **3 agents** |\n| Skills | 9 skills | **9** |`;
      const root = fixture({ 'README.yy.md': content });
      try {
        assert.deepStrictEqual(checkLocaleCounts({ root }).drift.map(item => [item.category, item.value]), [['skills', 9]]);
        assert.strictEqual(main(['--write'], { root, log: () => {}, error: () => {} }), 0);
        assert.strictEqual(fs.readFileSync(path.join(root, 'README.yy.md'), 'utf8'),
          content.replace('| Skills | 9 skills | **9** |', '| Skills | 9 skills | **4** |'));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  })) passed++; else failed++;

  if (test('--write --json keeps stdout parseable and reports progress on stderr', () => {
    const root = fixture({ 'README.yy.md': 'Now you have 9 agents, 4 skills and 2 commands.\n' });
    try {
      const out = [];
      const err = [];
      assert.strictEqual(main(['--write', '--json'], { root, log: m => out.push(m), error: m => err.push(m) }), 0);
      assert.strictEqual(JSON.parse(out.join('\n')).ok, true);
      assert.deepStrictEqual(err, ['Rewrote 1 drifted locale count(s).']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('reports drift, rejects "N+" approximations, and --write fixes only the numbers', () => {
    const root = fixture({
      'docs/xx/README.md': '完成！您現在使用 15+ 代理程式、30+ 技能和 20+ 指令。\n|-- skills/   # 4 reusable\n',
      'README.yy.md': 'Now you have 3 agents, 4 skills and 2 commands.\n',
    });
    try {
      const report = checkLocaleCounts({ root });
      assert.strictEqual(report.ok, false);
      assert.deepStrictEqual(report.drift.map(d => `${d.file}:${d.category}`),
        ['docs/xx/README.md:agents', 'docs/xx/README.md:skills', 'docs/xx/README.md:commands']);
      const logs = [];
      assert.strictEqual(main(['--write'], { root, log: m => logs.push(m), error: m => logs.push(m) }), 0);
      assert.strictEqual(fs.readFileSync(path.join(root, 'docs/xx/README.md'), 'utf8'),
        '完成！您現在使用 3 代理程式、4 技能和 2 指令。\n|-- skills/   # 4 reusable\n');
      assert.strictEqual(checkLocaleCounts({ root }).ok, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('matches complete long count tokens in sentences, trees and table cells', () => {
    const content = [
      'Now you have 10000 agents, 4 skills and 2 commands.',
      '|-- agents/ # 10000 specialized agents',
      '| Feature | Claude Code |',
      '|---|---|',
      '| Agents | 10000 agents |',
    ].join('\n');
    assert.deepStrictEqual(findClaims(content).map(claim => claim.value), [10000, 4, 2, 10000, 10000]);
    assert.deepStrictEqual(findClaims('Now x10000 agents, 4 skills and 2 commands.'), []);
    const root = fixture({ 'README.yy.md': content });
    try {
      assert.strictEqual(main(['--write'], { root, log: () => {}, error: () => {} }), 0);
      assert.strictEqual(checkLocaleCounts({ root }).ok, true);
      assert.ok(!fs.readFileSync(path.join(root, 'README.yy.md'), 'utf8').includes('1000 agents'));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  })) passed++; else failed++;

  if (test('parses large table cells with escaped pipes in linear time', () => {
    const content = `| Feature\\|metric | Claude Code |\n|---|---|\n| Agents | ${' '.repeat(20000)}10000 agents${' '.repeat(20000)} |`;
    const started = Date.now();
    const claims = findClaims(content);
    assert.strictEqual(claims[0].value, 10000);
    assert.ok(Date.now() - started < 2000, 'table parsing took too long');
  })) passed++; else failed++;

  if (test('rejects locale symlinks whose targets escape the root', () => {
    const root = fixture({});
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-locale-outside-'));
    const outside = path.join(outsideDir, 'README.md');
    fs.writeFileSync(outside, 'Now you have 10000 agents, 4 skills and 2 commands.\n');
    fs.symlinkSync(outside, path.join(root, 'README.yy.md'));
    try {
      assert.throws(() => checkLocaleCounts({ root }), /outside.*root/i);
      assert.throws(() => rewriteFile(root, 'README.yy.md', { agents: 3 }), /outside.*root/i);
      assert.strictEqual(main(['--write'], { root, log: () => {}, error: () => {} }), 1);
      assert.match(fs.readFileSync(outside, 'utf8'), /10000 agents/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('the shipped repository has no locale count drift', () => {
    const report = checkLocaleCounts();
    assert.ok(report.files.length >= 15, `expected the locale READMEs, saw ${report.files.length}`);
    assert.deepStrictEqual(report.drift, []);
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
