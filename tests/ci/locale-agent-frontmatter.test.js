#!/usr/bin/env node
/**
 * The translated agent docs under docs/<locale>/agents/ must not contradict the
 * agent that actually ships in agents/.
 *
 * scripts/ci/validate-agents.js only reads agents/, so the locale copies were
 * unvalidated and drifted: 39 of them named a costlier model tier than
 * canonical, and 15 listed a different tool set — including every locale copy
 * of security-reviewer and database-reviewer, which advertised Write and Edit
 * for agents that ship read-only.
 *
 * Only the machine-readable frontmatter is compared. Prose is translated and
 * the list style differs per locale on purpose, so `tools` is compared as a
 * SET, not as a string.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const AGENTS_DIR = path.join(REPO_ROOT, 'agents');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/;

function frontmatter(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):[ \t]*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return fields;
}

function findMalformedFrontmatterLines(rawFrontmatter) {
  const issues = [];
  const lines = rawFrontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNumber = i + 2;
    if (!line.trim()) {
      issues.push(`line ${lineNumber}: blank line inside frontmatter`);
      continue;
    }
    if (/^\s*#/.test(line)) continue;
    if (/^\s/.test(line)) {
      issues.push(`line ${lineNumber}: indented continuation (expected single-line scalar)`);
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line);
    if (!kv) {
      issues.push(`line ${lineNumber}: not a plain 'key: value' entry`);
      continue;
    }
    const valueWithoutProps = kv[2]
      .trim()
      .replace(/^(?:(?:&[^\s[\]{},]+|!(?:<[^>]*>|[^\s[\]{},]*))[ \t]+)+/, '');
    if (/^[|>](?:[+-]\d*|\d*[+-]?)(?:[ \t]+#.*)?$/.test(valueWithoutProps)) {
      issues.push(`line ${lineNumber}: block scalar indicator for '${kv[1]}' (expected single-line scalar)`);
    }
  }
  return issues;
}

function toolSet(raw) {
  if (raw === undefined) return null;
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  return new Set(
    inner
      .split(',')
      .map(entry => entry.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
  );
}

function sameSet(a, b) {
  if (a === null || b === null) return a === b;
  return a.size === b.size && [...a].every(item => b.has(item));
}

function localeAgentDirs() {
  if (!fs.existsSync(DOCS_DIR)) return [];
  return fs
    .readdirSync(DOCS_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(DOCS_DIR, entry.name, 'agents'))
    .filter(dir => fs.existsSync(dir));
}

function runTest(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.error(`    ${error.message}`);
    return false;
  }
}

function main() {
  console.log('\n=== Testing locale agent frontmatter against canonical ===\n');

  const canonical = new Map(
    fs
      .readdirSync(AGENTS_DIR)
      .filter(file => file.endsWith('.md'))
      .map(file => [file, frontmatter(path.join(AGENTS_DIR, file))])
      .filter(([, fields]) => fields !== null)
  );

  const rel = filePath => path.relative(REPO_ROOT, filePath).split(path.sep).join('/');

  const localeEntries = localeAgentDirs().flatMap(dir =>
    fs
      .readdirSync(dir)
      .filter(file => file.endsWith('.md'))
      .map(file => ({ file, filePath: path.join(dir, file) }))
  );
  const localeFiles = localeEntries.filter(({ file }) => canonical.has(file));
  const orphans = localeEntries
    .filter(({ file }) => !canonical.has(file))
    .map(({ filePath }) => rel(filePath));

  const tests = [
    ['there are locale agent docs to check', () => {
      assert.ok(canonical.size > 0, 'no canonical agents found');
      assert.ok(localeFiles.length > 0, 'no locale agent docs found');
    }],

    ['no locale agent doc outlives the agent it documents', () => {
      // Without this, retiring an agent leaves its translations behind and every
      // other case here silently skips them — they have nothing to compare to.
      assert.deepStrictEqual(
        orphans,
        [],
        `locale docs with no agent in agents/:\n  ${orphans.join('\n  ')}`
      );
    }],

    ['every locale agent doc has parseable frontmatter', () => {
      const bad = localeFiles
        .filter(({ filePath }) => frontmatter(filePath) === null)
        .map(({ filePath }) => rel(filePath));
      assert.deepStrictEqual(bad, [], `missing frontmatter:\n  ${bad.join('\n  ')}`);
    }],

    ['a suffixed closing fence cannot hide malformed YAML', () => {
      assert.strictEqual(FRONTMATTER_RE.exec('---\nname: [broken\n---garbage\n'), null);
      const match = FRONTMATTER_RE.exec('---\nname: [broken\n---\n');
      assert.ok(match);
      assert.throws(() => require('js-yaml').load(match[1]));
    }],

    ['every locale agent doc frontmatter parses as valid YAML', () => {
      const yaml = require('js-yaml');
      const bad = [];
      for (const { filePath } of localeFiles) {
        const text = fs.readFileSync(filePath, 'utf8');
        const match = FRONTMATTER_RE.exec(text);
        if (!match) continue;
        try {
          yaml.load(match[1]);
        } catch (err) {
          bad.push(`${rel(filePath)}: ${err.message}`);
        }
      }
      assert.deepStrictEqual(bad, [], `malformed YAML frontmatter:\n  ${bad.join('\n  ')}`);
    }],

    ['a blank-line-split description is rejected by the strict frontmatter check', () => {
      const broken = [
        'name: go-reviewer',
        'description: First part of description',
        '',
        'Second part after blank line.',
        'tools: ["Read", "Grep"]',
        'model: sonnet',
      ].join('\n');
      const issues = findMalformedFrontmatterLines(broken);
      assert.ok(issues.some(msg => msg.includes('blank line')), `expected blank line error, got: ${issues}`);
      assert.ok(issues.some(msg => msg.includes("not a plain 'key: value' entry")), `expected bare line error, got: ${issues}`);

      for (const header of ['>', '|', '>-', '|2-', '|-2', '> # note', '|2- # note', '&desc >', '!!str |', '&desc !!str >-']) {
        const blockIssues = findMalformedFrontmatterLines(`description: ${header}`);
        assert.ok(
          blockIssues.some(msg => msg.includes('block scalar indicator')),
          `expected block scalar error for '${header}', got: ${blockIssues}`
        );
      }
    }],

    ['every canonical and locale agent frontmatter uses single-line key: value entries', () => {
      const canonicalFiles = fs
        .readdirSync(AGENTS_DIR)
        .filter(file => file.endsWith('.md'))
        .map(file => path.join(AGENTS_DIR, file));
      const allFiles = [...canonicalFiles, ...localeFiles.map(({ filePath }) => filePath)];
      const bad = [];
      for (const filePath of allFiles) {
        const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
        const match = FRONTMATTER_RE.exec(text);
        if (!match) continue;
        for (const issue of findMalformedFrontmatterLines(match[1])) {
          bad.push(`${rel(filePath)}: ${issue}`);
        }
      }
      assert.deepStrictEqual(bad, [], `non-single-line frontmatter entries:\n  ${bad.join('\n  ')}`);
    }],

    ['locale agent docs name the same agent as canonical', () => {
      const drift = [];
      for (const { file, filePath } of localeFiles) {
        const fields = frontmatter(filePath);
        if (!fields) continue;
        if (fields.name !== canonical.get(file).name) {
          drift.push(`${rel(filePath)}: ${fields.name} != ${canonical.get(file).name}`);
        }
      }
      assert.deepStrictEqual(drift, [], `name drift:\n  ${drift.join('\n  ')}`);
    }],

    ['locale agent docs declare the canonical model tier', () => {
      const drift = [];
      for (const { file, filePath } of localeFiles) {
        const fields = frontmatter(filePath);
        if (!fields) continue;
        const want = canonical.get(file).model;
        if (want !== undefined && fields.model !== want) {
          drift.push(`${rel(filePath)}: ${fields.model} != ${want}`);
        }
      }
      assert.deepStrictEqual(
        drift,
        [],
        `model drift (locale doc promises a different tier than ships):\n  ${drift.join('\n  ')}`
      );
    }],

    ['locale agent docs declare the canonical tool set', () => {
      const drift = [];
      for (const { file, filePath } of localeFiles) {
        const fields = frontmatter(filePath);
        if (!fields) continue;
        const want = toolSet(canonical.get(file).tools);
        const have = toolSet(fields.tools);
        if (want === null) continue;
        if (!sameSet(want, have)) {
          drift.push(`${rel(filePath)}: ${have === null ? '<missing>' : `[${[...have]}]`} != [${[...want]}]`);
        }
      }
      assert.deepStrictEqual(
        drift,
        [],
        `tool drift (locale doc grants tools the agent does not have):\n  ${drift.join('\n  ')}`
      );
    }],

    ['a read-only reviewer is never documented with Write or Edit', () => {
      // The specific failure this file was written for: every locale copy of
      // security-reviewer and database-reviewer advertised Write and Edit.
      const offenders = [];
      for (const { file, filePath } of localeFiles) {
        const want = toolSet(canonical.get(file).tools);
        if (want === null || want.has('Write') || want.has('Edit')) continue;
        const fields = frontmatter(filePath);
        const have = toolSet(fields && fields.tools);
        if (have && (have.has('Write') || have.has('Edit'))) {
          offenders.push(rel(filePath));
        }
      }
      assert.deepStrictEqual(offenders, [], `read-only agents documented as writable:\n  ${offenders.join('\n  ')}`);
    }],
  ];

  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    if (runTest(name, fn)) passed += 1;
    else failed += 1;
  }

  console.log(`\n  Checked ${localeFiles.length} locale docs against ${canonical.size} agents`);
  console.log(`  Passed: ${passed}`);
  console.log(`  Failed: ${failed}`);
  // exitCode, not exit(1): stdout is async when it is a pipe, which is how
  // tests/run-all.js runs this, and process.exit() does not wait for pending
  // writes — it could drop the two lines above, which the aggregator totals.
  if (failed > 0) process.exitCode = 1;
}

main();
