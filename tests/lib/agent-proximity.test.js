'use strict';
/**
 * Tests for the agent-space distance metric + collision avoidance (Layer 4 v0).
 */

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { treeDistance, lineRangeOverlap, graphDistance, collisionRisk, advise, closureRate } = require('../../scripts/lib/agent-proximity/distance');
const { buildDependencyGraph, buildDependencyGraphFromSources, extractRelativeSpecifiers } = require('../../scripts/lib/agent-proximity/graph');
const { scanAirspace, embedAgents, fileCoordinate } = require('../../scripts/lib/agent-proximity');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    passed += 1;
  } catch (e) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${e.message}`);
    failed += 1;
  }
}

function euclid(a, b) {
  return Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0));
}

console.log('\n=== Testing agent-proximity ===\n');

// ── tree distance ──
test('treeDistance: identical path is 0', () => {
  assert.strictEqual(treeDistance('a/b/c.js', 'a/b/c.js'), 0);
});
test('treeDistance: siblings are closer than cousins', () => {
  const sib = treeDistance('src/api/users.js', 'src/api/posts.js');
  const cousin = treeDistance('src/api/users.js', 'src/db/schema.js');
  const disjoint = treeDistance('src/api/users.js', 'docs/guide.md');
  assert.ok(sib < cousin, `siblings ${sib} should be < cousins ${cousin}`);
  assert.ok(cousin < disjoint, `cousins ${cousin} should be < disjoint ${disjoint}`);
  assert.ok(sib >= 0 && disjoint <= 1);
});

// ── line overlap ──
test('lineRangeOverlap: full overlap when whole-file (no ranges)', () => {
  assert.strictEqual(lineRangeOverlap([], []), 1);
  for (const wholeFile of [[], undefined, null]) {
    assert.strictEqual(lineRangeOverlap(wholeFile, [[1, 5]]), 1);
    assert.strictEqual(lineRangeOverlap([[1, 5]], wholeFile), 1);
  }
});
test('lineRangeOverlap: partial overlapping ranges (overlap coefficient)', () => {
  const r = lineRangeOverlap([[1, 10]], [[5, 14]]);
  // overlap lines 5..10 = 6; min size = 10 → 6/10
  assert.ok(Math.abs(r - 6 / 10) < 1e-9, `got ${r}`);
});
test('lineRangeOverlap: smaller edit fully inside the larger ⇒ 1', () => {
  // overlap coefficient catches "B's whole edit is inside A's region".
  assert.strictEqual(lineRangeOverlap([[1, 200]], [[40, 60]]), 1);
});
test('lineRangeOverlap: disjoint ranges are 0', () => {
  assert.strictEqual(lineRangeOverlap([[1, 5]], [[20, 25]]), 0);
});
test('lineRangeOverlap: unions unordered, reversed and repeated ranges without changing inputs', () => {
  const a = Object.freeze([
    Object.freeze([10, 8]), Object.freeze([1, 4]), Object.freeze([3, 6]), Object.freeze([1, 4])
  ]);
  const b = Object.freeze([Object.freeze([5, 8]), Object.freeze([8, 9])]);
  // A covers 1..6 and 8..10; B covers 5..9. Shared lines are 5, 6, 8 and 9.
  assert.strictEqual(lineRangeOverlap(a, b), 4 / 5);
  assert.strictEqual(lineRangeOverlap(b, a), 4 / 5);
});
test('lineRangeOverlap: counts inclusive endpoints and adjacent ranges once', () => {
  assert.strictEqual(lineRangeOverlap([[1, 2], [3, 4]], [[4, 7]]), 1 / 4);
  assert.strictEqual(lineRangeOverlap([[4, 4]], [[4, 7]]), 1);
});
test('lineRangeOverlap: agrees with a per-line oracle for small range unions', () => {
  const fixtures = [
    [[1, 1]], [[1, 5]], [[6, 9]], [[5, 9]], [[9, 3], [2, 4]],
    [[1, 3], [2, 5], [1, 3]], [[1, 2], [3, 4]], [[9, 12], [1, 4], [3, 6]]
  ];
  const covered = ranges => new Set(ranges.flatMap(([start, end]) =>
    Array.from({ length: Math.abs(end - start) + 1 }, (_, i) => Math.min(start, end) + i)));
  for (const a of fixtures) {
    for (const b of fixtures) {
      const ca = covered(a);
      const cb = covered(b);
      const intersection = [...ca].filter(line => cb.has(line)).length;
      assert.strictEqual(lineRangeOverlap(a, b), intersection / Math.min(ca.size, cb.size));
    }
  }
});
test('lineRangeOverlap: large line spans fit in a bounded heap', () => {
  const result = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', `
    const { lineRangeOverlap } = require(process.argv[1]);
    process.stdout.write(JSON.stringify([
      lineRangeOverlap([[1, 1000000000]], [[500000001, 1500000000]]),
      lineRangeOverlap([[1, 1000000000]], [[40, 60]]),
      lineRangeOverlap([[1, 1000000000]], [[1000000001, 2000000000]])
    ]));
  `, require.resolve('../../scripts/lib/agent-proximity/distance')], {
    encoding: 'utf8', timeout: 10000, windowsHide: true
  });
  assert.ifError(result.error);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), [0.5, 1, 0]);
});

// ── dependency graph + distance ──
test('builds a dependency graph from require/import sources', () => {
  const g = buildDependencyGraphFromSources({
    'src/a.js': "const b = require('./b');\nimport c from './sub/c.js';",
    'src/b.js': 'module.exports = {};',
    'src/sub/c.js': 'export default 1;'
  });
  assert.deepStrictEqual(new Set(g.adjacency['src/a.js']), new Set(['src/b.js', 'src/sub/c.js']));
  assert.deepStrictEqual(g.adjacency['src/b.js'], []);
});
test('extractRelativeSpecifiers ignores bare (node_modules) specifiers', () => {
  const specs = extractRelativeSpecifiers("require('fs'); require('./local'); import x from 'lodash';");
  assert.deepStrictEqual(specs, ['./local']);
});
test('TypeScript runtime specifiers resolve to source files in both graph builders', () => {
  const sources = {
    'apps/web/page.ts': "import { value } from '../../packages/core/util.js';\nimport View from './view.jsx';",
    'apps/web/view.tsx': 'export default function View() {}',
    'packages/core/util.ts': 'export const value = 1;',
    'packages/core/esm.mts': "export { value } from './util.js';",
    'packages/core/cjs.cts': "const esm = require('./esm.mjs');",
    'apps/web/main.ts': "import esm from '../../packages/core/esm.mjs';\nimport cjs from '../../packages/core/cjs.cjs';",
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-ts-graph-'));
  try {
    for (const [file, source] of Object.entries(sources)) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, source);
    }
    for (const graph of [buildDependencyGraphFromSources(sources), buildDependencyGraph(root, Object.keys(sources))]) {
      assert.deepStrictEqual(graph.adjacency['apps/web/page.ts'], ['packages/core/util.ts', 'apps/web/view.tsx']);
      assert.deepStrictEqual(graph.adjacency['apps/web/main.ts'], ['packages/core/esm.mts', 'packages/core/cjs.cts']);
      assert.deepStrictEqual(graph.adjacency['packages/core/esm.mts'], ['packages/core/util.ts']);
      assert.deepStrictEqual(graph.adjacency['packages/core/cjs.cts'], ['packages/core/esm.mts']);
      assert.ok(collisionRisk(
        { files: [{ path: 'apps/web/page.ts' }] },
        { files: [{ path: 'packages/core/util.ts' }] },
        graph
      ).channels.dependency > 0, 'source edits must retain their dependency risk');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('TypeScript source fallback preserves literal files and unrelated extensions', () => {
  const graph = buildDependencyGraphFromSources({
    'main.ts': "import './ready.js'; import './missing.js'; import './styles.css'; import './types.js';",
    'ready.js': 'export {};',
    'ready.ts': 'export {};',
    'styles.ts': 'export {};',
    'types.d.ts': 'export interface Options {}',
  });
  assert.deepStrictEqual(graph.adjacency['main.ts'], ['ready.js', 'types.d.ts']);
});
test('fix(proximity): retain source bodies when normalizing Windows graph keys', () => {
  const graph = buildDependencyGraphFromSources({
    'src\\main.js': "require('./lib');",
    'src\\lib.js': "require('../config');",
    'config.js': '',
  });
  assert.deepStrictEqual(graph.files, ['src/main.js', 'src/lib.js', 'config.js']);
  assert.strictEqual(graphDistance(graph, 'src/main.js', 'config.js'), 2);
});
test('fix(proximity): resolve dependency edges with the injected filesystem', () => {
  const root = path.resolve('virtual-graph');
  const file = path.join(root, 'lib', 'index.ts');
  const deps = {
    readFileSync: () => "import './lib';",
    existsSync: candidate => candidate === file,
    statSync: candidate => ({ isFile: () => candidate === file }),
  };
  const graph = buildDependencyGraph(root, ['entry.ts'], deps);
  assert.deepStrictEqual(graph.adjacency['entry.ts'], ['lib/index.ts']);
});
test('perf(proximity): reuse shared and missing module resolutions within a graph scan', () => {
  const root = path.resolve('shared-target');
  const shared = path.join(root, 'shared.js');
  const probes = [];
  let available = true;
  const deps = {
    readFileSync: () => "require('../shared'); require('../missing');",
    existsSync(candidate) {
      probes.push(candidate);
      return available && candidate === shared;
    },
    statSync: () => ({ isFile: () => true }),
  };
  const entries = ['a/main.js', 'b/main.js'];
  const graph = buildDependencyGraph(root, entries, deps);
  for (const entry of entries) assert.deepStrictEqual(graph.adjacency[entry], ['shared.js']);
  assert.strictEqual(probes.length, new Set(probes).size);
  available = false;
  assert.deepStrictEqual(buildDependencyGraph(root, entries, deps).adjacency[entries[0]], []);
});
test('fix(proximity): exclude paths outside the repository from dependency scans', () => {
  const root = path.resolve('repo');
  const reads = [];
  const probes = [];
  const graph = buildDependencyGraph(root, ['../other.js', 'src/main.js'], {
    readFileSync(file) {
      reads.push(file);
      return "import '../../outside.js'; import '../inside.js';";
    },
    existsSync(file) {
      probes.push(file);
      return true;
    },
    statSync: () => ({ isFile: () => true }),
  });
  assert.deepStrictEqual(reads, [path.join(root, 'src/main.js')]);
  assert.deepStrictEqual(probes, [path.join(root, 'inside.js')]);
  assert.deepStrictEqual(graph.adjacency['src/main.js'], ['inside.js']);
  const memory = buildDependencyGraphFromSources({
    'src/main.js': "import '../../outside.js';",
    '../outside.js': '',
  });
  assert.deepStrictEqual(memory.files, ['src/main.js']);
  assert.deepStrictEqual(memory.adjacency['src/main.js'], []);
});
test('fix(proximity): capture compact static module imports without crossing statements', () => {
  const graph = buildDependencyGraphFromSources({
    'main.ts': "import{api}from'./api'; import'./setup';",
    'api.ts': "import*as lib from'./lib';",
    'setup.ts': '',
    'lib.ts': '',
  });
  assert.deepStrictEqual(graph.adjacency['main.ts'], ['api.ts', 'setup.ts']);
  assert.strictEqual(graphDistance(graph, 'main.ts', 'lib.ts'), 2);
  assert.deepStrictEqual(extractRelativeSpecifiers("import.meta.url; const from = './skip';"), []);
});
test('fix(proximity): recognize literal dynamic imports with options and spaced calls', () => {
  const specs = extractRelativeSpecifiers([
    "const settings = await import ('./config.json', { with: { type: 'json' } });",
    "const data = require ('./data');",
    "const lazy = import('./lazy',);",
    "const runtime = import('./prefix/' + name);",
    "preload_import('./fake'); customrequire('./fake');",
  ].join('\n'));
  assert.deepStrictEqual(specs, ['./data', './config.json', './lazy']);
});
test('scan skips comment punctuation and distinguishes regex, template and JSX contexts', () => {
  const source = [
    "import/*; ' */{a}/* ; */from/*;*/'./a';",
    "const pattern = /[/*]import '.\\/fake'/;",
    "const n = 10 / 2; import './b';",
    "const t = `import './fake' ${`inner ${import('./c')}`}`;",
    "const node = <div>don't /* import './fake' <b>{import('./d')}</b></div>;",
    "export{e}from'./e';",
  ].join('\n');
  assert.deepStrictEqual(extractRelativeSpecifiers(source), ['./a', './b', './c', './d', './e']);
});
test('TypeScript assertions do not hide subsequent imports', () => {
  assert.deepStrictEqual(extractRelativeSpecifiers("const x = <T>y; import './dep';", 'a.ts'), ['./dep']);
});
test('arrow regexes, bare package boundaries and module.require', () => {
  const source = [
    "const matches = value => /`/.test(value);",
    "import './dep';",
    "import pkg from 'pkg'",
    "const x = from",
    "'./skip'",
    "module.require('./local'); other.require('./skip');",
  ].join('\n');
  assert.deepStrictEqual(extractRelativeSpecifiers(source), ['./local', './dep']);
});
test('type arguments, TSX arrows and line breaks retain module boundaries', () => {
  for (const end of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    assert.deepStrictEqual(extractRelativeSpecifiers("// ignored" + end + "import './dep';"), ['./dep']);
  }
  const source = "const n = value as Scalar<number> / 2; import './dep';";
  assert.deepStrictEqual(extractRelativeSpecifiers(source, 'a.ts'), ['./dep']);
  for (const gap of [' ', ' /* note */ ']) {
    const typed = "const n = value as Scalar" + gap + "<number> / 2; import './dep';";
    assert.deepStrictEqual(extractRelativeSpecifiers(typed, 'a.ts'), ['./dep']);
  }
  const callback = "const f = <T,>(cb: () => void) => import('./b');";
  assert.deepStrictEqual(extractRelativeSpecifiers(callback, 'a.tsx'), ['./b']);
  const identity = "const identity = <T,>(x: T): T => x; import './dep';";
  assert.deepStrictEqual(extractRelativeSpecifiers(identity, 'a.tsx'), ['./dep']);
  const tsx = "const load = <T,>() => import('./dep'); const tag = <b>import './no'</b>;";
  assert.deepStrictEqual(extractRelativeSpecifiers(tsx, 'a.tsx'), ['./dep']);
  const calls = "module.require('./a'); other.module.require('./b');";
  assert.deepStrictEqual(extractRelativeSpecifiers(calls), ['./a']);
});
test('postfix updates retain division and parent directory dependencies', () => {
  for (const op of ['++', '--']) {
    const source = "const half = count" + op + " / 2; const load = import('./dep');";
    assert.deepStrictEqual(extractRelativeSpecifiers(source), ['./dep']);
  }
  for (const source of ["require('..')", "import api from '..'"]) {
    const graph = buildDependencyGraphFromSources({ 'child/a.js': source, 'index.js': '' });
    assert.deepStrictEqual(graph.adjacency['child/a.js'], ['index.js']);
  }
});
test('comparisons allow regex literals while type arguments allow division', () => {
  for (const pattern of ["/'/", "/`/"]) {
    const source = `const ok = value > ${pattern}.test(text); import './dep';`;
    assert.deepStrictEqual(extractRelativeSpecifiers(source, 'a.ts'), ['./dep']);
  }
});
test('TSX arrow comments and JSX boolean attributes keep separate lexical contexts', () => {
  for (const params of ['T /*c*/,', 'T /* c */, U', 'T extends U']) {
    const source = `const f = <${params}>(x: T) => import('./b');`;
    assert.deepStrictEqual(extractRelativeSpecifiers(source, 'a.tsx'), ['./b']);
  }
  const node = "const node = <Box extends model>import './fake'</Box>; import './real';";
  assert.deepStrictEqual(extractRelativeSpecifiers(node, 'a.tsx'), ['./real']);
});
test('control headers allow regex while call and grouping parentheses allow division', () => {
  for (const header of ['if (ok(x))', 'while (x)', 'for (;x;)', 'with (x)']) {
    assert.deepStrictEqual(extractRelativeSpecifiers(header + " /`/.test(s); import('./b');"), ['./b']);
  }
  assert.deepStrictEqual(extractRelativeSpecifiers("f(a) / 2; (a) / 2; import './b';"), ['./b']);
  for (const method of ['if', 'while', 'for', 'with']) {
    assert.deepStrictEqual(extractRelativeSpecifiers(`value.${method}(a) / 2; import './b';`), ['./b']);
  }
});
test('nested generics, regex prefixes, CRLF and external graphs preserve boundaries', () => {
  assert.deepStrictEqual(extractRelativeSpecifiers("const load = <T extends Record<string, unknown>>(x: T) => import('./dep');", 'main.tsx'), ['./dep']);
  for (const source of [
    "if (ok) work(); else /`/.test(s); import './dep';",
    "do /`/.test(s); while (ok); import './dep';",
    "void /`/.test(s); import './dep';",
    "const half = value.default / 2; import './dep';",
    "const half = value.return / 2; import './dep';",
    "const ok = a < b && c > /`/.test(text); import './dep';",
    "const text = 'alpha\\\r\nbeta'; import './dep';",
  ]) {
    assert.deepStrictEqual(extractRelativeSpecifiers(source, 'main.js'), ['./dep'], source);
  }
  const external = { files: ['src/../a.js', 'b.js'], adjacency: { 'src/../a.js': ['b.js'] } };
  assert.strictEqual(graphDistance(external, 'src/../a.js', 'b.js'), 1);
});
test('JSX, lowercase types, loop identifiers and canonical proximity consumers', () => {
  for (const source of [
    "const node = <div>hello</div>; const f = (x) => x; import './dep';",
    "const half = value as Scalar<scalar> / 2; import './dep';",
    "const half = value as Scalar<42> / 2; import './dep';",
    "const half = value as Scalar<bigint> / 2n; import './dep';",
    "const of = 4; const n = of / 2; import './dep';",
    "const f = <T extends '>' | ((a: string) => void)>(x: T) => x; import './dep';",
  ]) {
    assert.deepStrictEqual(extractRelativeSpecifiers(source, 'main.tsx'), ['./dep'], source);
  }
  const graph = buildDependencyGraphFromSources({ 'src/../main.js': "import './lib';", 'lib.js': '' });
  const agents = [
    { agentId: 'a', files: [{ path: 'src/../main.js' }] },
    { agentId: 'b', files: [{ path: 'lib.js' }] },
  ];
  const embedded = embedAgents(agents, graph);
  assert.ok(embedded.fileCoordinates['main.js']);
  assert.notDeepStrictEqual(embedded.fileCoordinates['main.js'], fileCoordinate('main.js'));
});
test('comments, regex defaults, long types and loop contexts preserve imports', () => {
  const longUnion = Array.from({ length: 40 }, () => 'number').join(' | ');
  for (const source of [
    "const half = value as Scalar<number /* don't round */> / 2; import './dep';",
    "const half = value as ns.Scalar<'https://example.com'> / 2; import './dep';",
    `const label = value as 'x';\nfoo < /*${'x'.repeat(300)}*/ limit ? true : count > /\`/.source.length; import './dep';`,
    `as\nfoo < ${'x+'.repeat(140)} > /\`/.test(s); import './dep';`,
    "const half = value as Scalar<number /* ; */> / 2; import './dep';",
    "const f = <T,>(x = /'/) => x; import './dep';",
    `const half = value as Scalar<${longUnion}> / 2; import './dep';`,
    "async function f(){for await (const x of /`/.source) {}} import './dep';",
    "for(let x=obj.of / 2;false;){} import './dep';",
  ]) {
    assert.deepStrictEqual(extractRelativeSpecifiers(source, 'main.tsx'), ['./dep'], source);
  }
  const agents = [
    { agentId: 'a', files: [{ path: 'src/../main.js' }] },
    { agentId: 'b', files: [{ path: 'lib.js' }] },
  ];
  const embedded = embedAgents(agents, { adjacency: { 'src/../main.js': ['lib.js'] } });
  assert.notDeepStrictEqual(embedded.fileCoordinates['main.js'], fileCoordinate('main.js'));
  const weightedAgents = ['main.js', 'b.js', 'c.js'].map((file, index) => ({ agentId: String(index), files: [{ path: file }] }));
  assert.deepStrictEqual(
    embedAgents(weightedAgents, { adjacency: { 'main.js': ['b.js', 'c.js'], 'src/../main.js': ['b.js'] } }),
    embedAgents(weightedAgents, { adjacency: { 'main.js': ['b.js', 'c.js'] } })
  );
  assert.doesNotThrow(() => embedAgents([], buildDependencyGraphFromSources({ constructor: '' })));
});
test('graph distance accepts the same internal dot segments as source keys', () => {
  const graph = buildDependencyGraphFromSources({ 'src/../main.js': "import './lib';", 'lib.js': '' });
  assert.strictEqual(graphDistance(graph, 'src/../main.js', 'lib.js'), 1);
  const raw = { adjacency: { 'src/../a.js': ['b.js'], 'sub/../b.js': ['c.js'] } };
  assert.strictEqual(graphDistance(raw, 'src/../a.js', 'b.js'), 1);
  assert.strictEqual(graphDistance(raw, 'a.js', 'c.js'), 2);
});
test('repeated import prefixes complete within the child process timeout', () => {
  const result = spawnSync(process.execPath, ['-e', `
    const { extractRelativeSpecifiers } = require(process.argv[1]);
    const source = '/*' + 'import '.repeat(20000) + "*/ import './real';";
    console.log(JSON.stringify(extractRelativeSpecifiers(source)));
  `, require.resolve('../../scripts/lib/agent-proximity/graph')], { timeout: 3000, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, String(result.error || result.stderr));
  assert.deepStrictEqual(JSON.parse(result.stdout), ['./real']);
});
test('graphDistance: direct edge is 1, two hops is 2, unreachable is Infinity', () => {
  const g = { adjacency: { 'a.js': ['b.js'], 'b.js': ['c.js'], 'c.js': [], 'z.js': [] } };
  assert.strictEqual(graphDistance(g, 'a.js', 'b.js'), 1);
  assert.strictEqual(graphDistance(g, 'a.js', 'c.js'), 2);
  assert.strictEqual(graphDistance(g, 'a.js', 'z.js'), Infinity);
});

// ── collision risk channels ──
test('collisionRisk: repeated file entries preserve the strongest overlap in either order', () => {
  // The second edit uses an equivalent path but touches unrelated lines.
  const hit = { path: 'src/a.js', lines: [[1, 3]], weight: 0.75 };
  const miss = { path: './src/a.js', lines: [[20, 25]] };
  // Compare a whole sequence of edits to one matching range.
  const single = { files: [{ path: 'src/a.js', lines: [[2, 2]] }] };
  for (const files of [[hit, miss], [miss, hit]]) {
    // Neither argument order nor edit order should change the overlap.
    assert.strictEqual(collisionRisk(single, { files }).channels.overlap, 0.75);
    assert.strictEqual(collisionRisk({ files }, single).channels.overlap, 0.75);
  }
});

test('collisionRisk: two agents editing the SAME file ⇒ high risk', () => {
  // Whole-file edits to the same file (no line info) ⇒ full overlap.
  const a = { agentId: 'a', files: [{ path: 'src/api/users.js' }] };
  const b = { agentId: 'b', files: [{ path: 'src/api/users.js' }] };
  const { risk, channels } = collisionRisk(a, b, {});
  assert.ok(risk > 0.5, `same-file risk ${risk} should be high`);
  assert.ok(channels.overlap > 0);
});
test('collisionRisk: same file but heavily-overlapping lines ⇒ still high', () => {
  const a = { agentId: 'a', files: [{ path: 'src/api/users.js', lines: [[1, 50]] }] };
  const b = { agentId: 'b', files: [{ path: 'src/api/users.js', lines: [[5, 55]] }] };
  assert.ok(collisionRisk(a, b, {}).risk > 0.5);
});
test('collisionRisk: unrelated far-apart files ⇒ low risk', () => {
  const a = { agentId: 'a', files: [{ path: 'src/api/users.js' }] };
  const b = { agentId: 'b', files: [{ path: 'docs/guide.md' }] };
  const { risk } = collisionRisk(a, b, {});
  assert.ok(risk < 0.35, `unrelated risk ${risk} should be low`);
});
test('collisionRisk: dependency edge raises risk even when tree-distant', () => {
  // a edits a deep util that b's distant file imports.
  const graph = { adjacency: { 'apps/web/page.js': ['packages/core/util.js'], 'packages/core/util.js': [] } };
  const a = { agentId: 'a', files: [{ path: 'packages/core/util.js' }] };
  const b = { agentId: 'b', files: [{ path: 'apps/web/page.js' }] };
  const coupled = collisionRisk(a, b, graph).risk;
  const uncoupled = collisionRisk(a, b, {}).risk; // same files, no graph
  assert.ok(coupled > uncoupled, `coupled ${coupled} should exceed uncoupled ${uncoupled}`);
  assert.ok(coupled > 0.3, `dependency-coupled risk ${coupled} should be elevated`);
});

// ── TCAS advisories ──
test('advise: clear when far apart', () => {
  const a = { agentId: 'a', files: [{ path: 'src/api/users.js' }] };
  const b = { agentId: 'b', files: [{ path: 'docs/guide.md' }] };
  assert.strictEqual(advise(a, b, {}).level, 'clear');
});
test('advise: resolution on same-file, lower-priority agent steers', () => {
  // a has more committed work (3 weighted files) ⇒ holds; b steers.
  const a = {
    agentId: 'lead',
    files: [
      { path: 'src/api/users.js', lines: [[1, 80]], weight: 1 },
      { path: 'src/api/posts.js', weight: 1 },
      { path: 'src/api/auth.js', weight: 1 }
    ]
  };
  const b = { agentId: 'worker', files: [{ path: 'src/api/users.js', lines: [[1, 80]], weight: 1 }] };
  const v = advise(a, b, {});
  assert.strictEqual(v.level, 'resolution', `level was ${v.level} (risk ${v.risk})`);
  assert.strictEqual(v.transmit, true);
  assert.strictEqual(v.steer, 'worker', 'lower-priority worker steers');
  assert.strictEqual(v.hold, 'lead', 'higher-priority lead holds');
});
test('advise: deterministic — same inputs give same maneuver', () => {
  const a = { agentId: 'a', files: [{ path: 'x/y.js', lines: [[1, 20]] }] };
  const b = { agentId: 'b', files: [{ path: 'x/y.js', lines: [[1, 20]] }] };
  const v1 = advise(a, b, {});
  const v2 = advise(a, b, {});
  assert.deepStrictEqual({ s: v1.steer, h: v1.hold, l: v1.level }, { s: v2.steer, h: v2.hold, l: v2.level });
});

// ── closure rate ──
test('closureRate: positive when approaching', () => {
  assert.ok(closureRate(0.2, 0.5, 1000) > 0);
  assert.ok(closureRate(0.6, 0.3, 1000) < 0);
});

// ── embedding ──
test('embedAgents: tree-close agents embed closer than far ones', () => {
  const near1 = { agentId: 'n1', files: [{ path: 'src/api/users.js' }] };
  const near2 = { agentId: 'n2', files: [{ path: 'src/api/posts.js' }] };
  const far = { agentId: 'f', files: [{ path: 'docs/guide.md' }] };
  const { positions } = embedAgents([near1, near2, far], {});
  const pos = Object.fromEntries(positions.map(p => [p.agentId, p.position]));
  const dNear = euclid(pos.n1, pos.n2);
  const dFar = euclid(pos.n1, pos.f);
  assert.ok(dNear < dFar, `near pair ${dNear} should embed closer than far ${dFar}`);
});

// ── full scan ──
test('scanAirspace: surfaces only non-clear advisories, sorted by risk', () => {
  const agents = [
    { agentId: 'a', files: [{ path: 'src/api/users.js', lines: [[1, 50]] }] },
    { agentId: 'b', files: [{ path: 'src/api/users.js', lines: [[1, 50]] }] }, // collides with a
    { agentId: 'c', files: [{ path: 'docs/guide.md' }] } // clear of everyone
  ];
  const scan = scanAirspace(agents, {});
  assert.strictEqual(scan.counts.agents, 3);
  assert.ok(scan.advisories.length >= 1, 'a/b should produce an advisory');
  assert.strictEqual(scan.advisories[0].risk, Math.max(...scan.advisories.map(x => x.risk)));
  // c is clear of both ⇒ not in advisories
  assert.ok(!scan.advisories.some(adv => adv.a === 'c' || adv.b === 'c'));
  assert.strictEqual(scan.positions.length, 3);
});

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
