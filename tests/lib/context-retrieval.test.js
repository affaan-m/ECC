'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildRetrievalIndex, searchRetrieval } = require('../../scripts/lib/context-retrieval');
const { loadContextRegistry } = require('../../scripts/lib/context-pack-registry');
const { DEFAULT_REPO_ROOT } = require('../../scripts/lib/context-profile-support');

const entry = (id, name, description, ownerModuleId = 'workflow-quality') => ({ id, name, description, ownerModuleId, packId: ownerModuleId });

test('exact canonical name anchors the cited skill first', () => {
  const index = buildRetrievalIndex([
    entry('skill:feature', 'feature', 'Feature workflow for the win.'),
    entry('skill:other', 'other', ' Mentions feature workflows in prose only.'),
  ]);
  const ranked = searchRetrieval(index, 'Use the feature workflow for this change.');
  assert.equal(ranked[0].id, 'skill:feature');
  assert.equal(ranked[0].exact, true);
});

test('bm25 ranks multi-token description matches over single incidental matches', () => {
  const index = buildRetrievalIndex([
    entry('skill:a', 'a', 'Keyboard navigation and focus management for forms.'),
    entry('skill:b', 'b', 'General project governance and documentation maps.'),
    entry('skill:c', 'c', 'Benchmarking latency and page load speed.'),
  ]);
  const ranked = searchRetrieval(index, 'keyboard navigation in my settings form');
  assert.equal(ranked[0].id, 'skill:a');
});

test('a single incidental query token produces no candidates', () => {
  const index = buildRetrievalIndex([
    entry('skill:finance', 'finance', 'Invoicing, billing cycles, and capital reporting.'),
  ]);
  assert.deepEqual(searchRetrieval(index, 'capital of Japan'), []);
});

test('longer queries carry signal in one strong domain term', () => {
  const index = buildRetrievalIndex([
    entry('skill:rust-patterns', 'rust-patterns', 'Idiomatic Rust patterns for ownership and error handling.'),
    entry('skill:rails-patterns', 'rails-patterns', 'Rails service objects and background job conventions.'),
  ]);
  const ranked = searchRetrieval(index, 'diagnose a memory leak in a rust background worker service');
  assert.ok(ranked.some(candidate => candidate.id === 'skill:rust-patterns'));
});

test('hashed morphology leg connects query and description word forms', () => {
  const { internals } = require('../../scripts/lib/context-retrieval');
  const docVector = internals.denseVector([['keyboard', 'navigation', 'guidance']]);
  const queryVector = internals.denseVector([['keyboard', 'navigate']]);
  const cosine = internals.dot(docVector, queryVector);
  assert.ok(cosine >= internals.DENSE_ADMIT_COSINE,
    `expected morphology cosine >= ${internals.DENSE_ADMIT_COSINE}, got ${cosine}`);
  const index = buildRetrievalIndex([entry('skill:nav', 'nav', 'Keyboard navigation guidance only.')]);
  const ranked = searchRetrieval(index, 'keyboard navigate');
  assert.equal(ranked[0] && ranked[0].id, 'skill:nav');
});

const registry = loadContextRegistry({ repoRoot: DEFAULT_REPO_ROOT });
const registryIndex = buildRetrievalIndex(registry.entries);

const TOP1_PROBES = [
  ['security review this code', 'skill:security-review'],
  ['make keyboard navigation work in our React settings form', 'skill:frontend-a11y'],
  ['add a column to a huge table without downtime', 'skill:database-migrations'],
  ['set up CI/CD and docker deployment with health checks', 'skill:deployment-patterns'],
  ['monitor production URL after deploy for errors', 'skill:canary-watch'],
  ['write failing test first then implement the feature', 'skill:tdd-workflow'],
  ['keep my git history tidy before merging', 'skill:git-workflow'],
];

for (const [query, expected] of TOP1_PROBES) {
  test(`actual registry top-1: ${query}`, () => {
    const ranked = searchRetrieval(registryIndex, query, { limit: 5 });
    assert.equal(ranked[0] && ranked[0].id, expected,
      `expected ${expected}, got ${ranked.slice(0, 3).map(candidate => candidate.id).join(', ')}`);
  });
}

const TOP3_PROBES = [
  ['Review a PostgreSQL migration that adds an indexed nullable column without downtime', 'skill:database-migrations'],
  ['Diagnose a memory leak in a Rust background worker service', 'skill:rust-patterns'],
  ['Use Python patterns for this change.', 'skill:python-patterns'],
  ['speed up my slow web pages', 'skill:benchmark'],
];

for (const [query, expected] of TOP3_PROBES) {
  test(`actual registry top-3: ${query.slice(0, 60)}`, () => {
    const ranked = searchRetrieval(registryIndex, query, { limit: 5 });
    assert.ok(ranked.findIndex(candidate => candidate.id === expected) >= 0,
      `expected ${expected} in top 3, got ${ranked.slice(0, 3).map(candidate => candidate.id).join(', ')}`);
  });
}

test('actual registry: irrelevant factual questions return no candidates', () => {
  assert.deepEqual(searchRetrieval(registryIndex, 'What is the capital of Japan?'), []);
});

test('actual registry: every candidate carries matched terms and a fused score', () => {
  const ranked = searchRetrieval(registryIndex, 'security review this code', { limit: 3 });
  assert.ok(ranked.length > 0);
  for (const candidate of ranked) {
    assert.equal(typeof candidate.score, 'number');
    assert.ok(Array.isArray(candidate.matchedTerms));
    assert.equal(candidate.description, candidate.description.slice(0, 2048));
  }
});

test('precomputed dense vectors rank identically to computed ones', () => {
  const { sparseDense } = require('../../scripts/lib/context-retrieval');
  const { entries } = loadContextRegistry({ repoRoot: DEFAULT_REPO_ROOT });
  const computed = buildRetrievalIndex(entries);
  const stored = buildRetrievalIndex(JSON.parse(JSON.stringify(entries.map(entry => ({ ...entry, dense: sparseDense(entry) })))));
  for (const query of ['review a postgres migration that adds an indexed column', 'navigate faster', 'two services own one record']) {
    assert.deepEqual(searchRetrieval(stored, query, { limit: 15 }), searchRetrieval(computed, query, { limit: 15 }));
  }
  assert.throws(() => buildRetrievalIndex([{ ...entries[0], dense: [[2048, 1]] }]), /dense vector/);
});

test('stored vectors serialize only occupied dimensions, in ascending order', () => {
  const { sparseDense } = require('../../scripts/lib/context-retrieval');
  const reference = entry('skill:go', 'Go', 'Go go gopher testing');
  const [{ dense }] = buildRetrievalIndex([reference]).documents;
  const expected = Array.from(dense.entries()).filter(([, weight]) => weight !== 0);
  assert.deepEqual(sparseDense(reference), expected);
  assert.deepEqual(sparseDense(entry('skill:a', 'a', 'in the')), []);
});

test('computed and restored vectors use independent full precision buffers', () => {
  const { sparseDense, internals } = require('../../scripts/lib/context-retrieval');
  const source = entry('skill:node', 'Node', 'Build node services');
  const [computed, restored] = buildRetrievalIndex([source, { ...source, dense: sparseDense(source) }]).documents;
  assert.ok(computed.dense instanceof Float64Array);
  assert.equal(computed.dense.length, internals.DENSE_DIM);
  assert.deepEqual(restored.dense, computed.dense);
  assert.notEqual(computed.dense.buffer, restored.dense.buffer);
  assert.ok(Math.abs(internals.dot(computed.dense, restored.dense) - 1) < 1e-12);
});

test('repeated words retain field-local log weighting for shared n-grams', () => {
  const { denseVector } = require('../../scripts/lib/context-retrieval').internals;
  // abcd and abce share the abc trigram; the other four grams are unique.
  const dense = denseVector([['abcd', 'abce', 'abcd', 'abce'], ['abcd']]);
  const word = 1 + Math.log(2);
  const gram = 1 + Math.log(0.5);
  const weights = [word + 1, word, word + gram, 1 + gram, 1 + gram, 1, 1];
  const norm = Math.hypot(...weights);
  const actual = Array.from(dense).filter(Boolean).sort((a, b) => a - b);
  assert.equal(actual.length, weights.length);
  weights.sort((a, b) => a - b).forEach((weight, i) => assert.ok(Math.abs(actual[i] - weight / norm) < 1e-12));
});

test('BM25 visits only indexed hits and scores each distinct term using one IDF lookup', () => {
  const index = buildRetrievalIndex([
    entry('skill:one', 'one', 'keyboard navigation'),
    entry('skill:two', 'two', 'keyboard focus navigation'),
    entry('skill:three', 'three', 'migration'),
  ]);
  index.documents[2].weighted.get = () => assert.fail('read unrelated document');
  const lookups = [];
  const idf = index.idf;
  index.idf = term => { lookups.push(term); return idf(term); };
  const results = searchRetrieval(index, 'navigation keyboard navigation');
  assert.deepEqual(lookups, ['navigation', 'keyboard']);
  assert.deepEqual(results.map(result => result.id), ['skill:one', 'skill:two']);
  for (const result of results) assert.deepEqual(result.matchedTerms, ['navigation', 'keyboard']);
});

test('exact matching checks candidate names including stop words and keeps the longest alias', () => {
  const index = buildRetrievalIndex([
    entry('skill:go', 'The Go Guide', 'Install tooling'),
    entry('skill:other', 'Other', 'Setup'),
  ]);
  Object.defineProperty(index.documents[1], 'aliases', { get() { throw new Error('read unrelated alias'); } });
  const [long] = searchRetrieval(index, 'use theGoGuide to go');
  assert.equal(long.exactAlias, 'the go guide');
  const [short] = searchRetrieval(index, 'go guide');
  assert.equal(short.exactAlias, 'go');
  assert.equal(searchRetrieval(index, 'gopher').some(result => result.exact), false);
});

test('external scoring shares query statistics and still penalizes nonmatching document length', () => {
  const { scoreExternal } = require('../../scripts/lib/context-retrieval');
  const index = buildRetrievalIndex([entry('skill:one', 'one', 'navigation')]);
  const lookups = [];
  const frequencies = index.documentFrequency;
  index.documentFrequency = { get(term) { lookups.push(term); return frequencies.get(term); } };
  const external = [entry('skill:long', 'long', 'keyboard navigation extra words'),
    entry('skill:brief', 'brief', 'keyboard navigation')];
  const results = scoreExternal(index, 'keyboard navigation keyboard', external);
  assert.deepEqual(lookups, ['keyboard', 'navigation']);
  assert.deepEqual(results.map(result => result.id), ['skill:brief', 'skill:long']);
  assert.ok(results[0].bm25 > results[1].bm25);
  assert.deepEqual(results[0].matchedTerms, ['keyboard', 'navigation']);
});
