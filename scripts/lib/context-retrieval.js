'use strict';

// Hybrid skill retrieval for ECC-029 auto selection.
//
// Two deterministic, dependency-free legs fused by reciprocal rank fusion:
//   1. BM25F-style weighted fields (name, description, owning module) over the
//      canonical registry metadata. Captures exact and token-overlap recall.
//   2. A hashed character n-gram vector leg over name + description. Adds
//      morphological tolerance (navigate/navigation, performance/faster is NOT
//      covered — true synonyms need the pinned-embedder upgrade path, which
//      must keep this interface and the registry embedding manifest).
//
// Everything runs in-process with no model weights and no network, so receipts
// and registry digests stay reproducible. Indexing 292 entries costs well
// under a millisecond, keeping the plan's in-process latency target.

const STOP_WORDS = new Set('a an and are for from help i in is it me my of on please the to with'.split(' '));

const K1 = 1.2;
const B = 0.75;
const RRF_K = 60;
const DENSE_DIM = 2048;
const FIELD_WEIGHTS = { name: 3.0, triggers: 2.5, description: 2.0, module: 1.0 };
// A dense-leg hit this strong means morphology matched even without BM25
// tokens; below it, sparse hash collisions are more likely than intent.
const DENSE_ADMIT_COSINE = 0.35;

function tokenize(text) {
  // Split camelCase and snake_case identifiers so code-heavy task prose
  // (buildFindUserQuery, node-postgres) matches skill vocabulary token by token.
  return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ')
    .toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 1 && !STOP_WORDS.has(word));
}

function normalizedName(text) { return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

// FNV-1a 32-bit: stable, platform-independent feature hashing.
function hash32(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function addFeature(vector, feature, weight = 1) {
  vector[hash32(feature) % DENSE_DIM] += weight;
}

function denseVector(tokensForFields) {
  const vector = new Float64Array(DENSE_DIM);
  for (const tokens of tokensForFields) {
    // Expand each word only once per field. Map order preserves first
    // feature occurrence when unrelated features hash to the same bucket.
    const counts = new Map();
    for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
    const seen = new Map();
    for (const [token, count] of counts) {
      seen.set(token, count);
      if (token.length < 4) continue;
      for (let n = 3; n <= 4; n += 1) {
        for (let index = 0; index <= token.length - n; index += 1) {
          const gram = `#${n}:${token.slice(index, index + n)}`;
          seen.set(gram, (seen.get(gram) || 0) + count * 0.5);
        }
      }
    }
    for (const [feature, count] of seen) addFeature(vector, feature, 1 + Math.log(count));
  }
  let norm = 0;
  for (let i = 0; i < vector.length; i += 1) norm += vector[i] * vector[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
  return vector;
}

function dot(left, right) {
  let total = 0;
  for (let index = 0, length = left.length; index < length; index += 1) total += left[index] * right[index];
  return total;
}

function fieldTokens(entry, field) {
  if (field === 'name') return tokenize(`${entry.id.slice('skill:'.length)} ${entry.name || ''}`);
  if (field === 'triggers') return tokenize((entry.triggers || []).join(' '));
  if (field === 'description') return tokenize(entry.description || '');
  return tokenize(`${entry.ownerModuleId || ''} ${entry.packId || ''}`);
}

// A precomputed dense leg as sorted [dimension, weight] pairs. JSON preserves
// the doubles exactly, so a stored vector ranks identically to a computed one.
function sparseDense(entry) {
  const vector = denseVector([fieldTokens(entry, 'name'), fieldTokens(entry, 'description')]);
  const pairs = [];
  for (let dimension = 0; dimension < vector.length; dimension += 1) {
    if (vector[dimension] !== 0) pairs.push([dimension, vector[dimension]]);
  }
  return pairs;
}

function expandDense(pairs) {
  const vector = new Float64Array(DENSE_DIM);
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(pair[0]) || pair[0] < 0 || pair[0] >= DENSE_DIM
      || !Number.isFinite(pair[1])) throw new Error('Invalid precomputed dense vector');
    vector[pair[0]] = pair[1];
  }
  return vector;
}

/** Build a reusable retrieval index over registry-shaped entries. Entries may
 * carry a `triggers` array (from the checked-in skill-triggers manifest) that
 * is weighted between name and description, and a `dense` array from
 * sparseDense to skip recomputing the n-gram leg. */
function weightedDocument(entry, wantedTerms) {
  const fields = {};
  let docLength = 0;
  const weighted = new Map();
  for (const field of Object.keys(FIELD_WEIGHTS)) {
    const tokens = fieldTokens(entry, field);
    fields[field] = tokens;
    for (const token of tokens) {
      const contribution = FIELD_WEIGHTS[field];
      docLength += contribution;
      if (!wantedTerms || wantedTerms.has(token)) weighted.set(token, (weighted.get(token) || 0) + contribution);
    }
  }
  return { fields, weighted, docLength };
}

function buildRetrievalIndex(entries) {
  const documents = entries.map(entry => {
    const { fields, weighted, docLength } = weightedDocument(entry);
    return { entry, fields, weighted, docLength,
      dense: entry.dense ? expandDense(entry.dense) : denseVector([fields.name, fields.description]),
      aliases: [...new Set([entry.id.slice('skill:'.length), entry.name].filter(Boolean).map(normalizedName))] };
  });
  const aliasStarts = new Map();
  const postings = new Map();
  const documentFrequency = new Map();
  for (const document of documents) {
    for (const alias of document.aliases) {
      if (!alias) continue;
      const first = alias.split(' ', 1)[0];
      if (!aliasStarts.has(first)) aliasStarts.set(first, []);
      aliasStarts.get(first).push(document);
    }
    for (const term of document.weighted.keys()) {
      if (!postings.has(term)) postings.set(term, []);
      const hits = postings.get(term);
      hits.push(document);
      documentFrequency.set(term, hits.length);
    }
  }
  const averageLength = documents.reduce((total, document) => total + document.docLength, 0) / (documents.length || 1);
  const idf = term => Math.log(1 + (documents.length - documentFrequency.get(term) + 0.5) / (documentFrequency.get(term) + 0.5));
  return { documents, aliasStarts, postings, documentFrequency, averageLength: averageLength || 1, idf, entryCount: documents.length };
}

function scoreIndexed(index, uniqueTerms) {
  const bm25 = new Map();
  const matchedTerms = new Map();
  for (const term of uniqueTerms) {
    const hits = index.postings.get(term);
    if (!hits) continue;
    const idf = index.idf(term);
    for (const document of hits) {
      const tf = document.weighted.get(term);
      const denominator = tf + K1 * (1 - B + B * document.docLength / index.averageLength);
      bm25.set(document, (bm25.get(document) || 0) + idf * (tf * (K1 + 1)) / denominator);
      if (!matchedTerms.has(document)) matchedTerms.set(document, []);
      matchedTerms.get(document).push(term);
    }
  }
  return { bm25, matchedTerms };
}

function exactAnchors(index, normalizedQuery) {
  // Unlike retrieval tokens, names can start with stop words or single letters.
  const candidates = new Set();
  for (const word of normalizedQuery.split(' ')) {
    const documents = index.aliasStarts.get(word);
    if (documents) for (const document of documents) candidates.add(document);
  }
  const anchored = new Map();
  for (const document of candidates) {
    let best = '';
    for (const alias of document.aliases) {
      if (alias.length > best.length && normalizedQuery.includes(` ${alias} `)) best = alias;
    }
    if (!best) continue;
    anchored.set(document, best);
  }
  return anchored;
}

/** Rank entries for a free-text query. Returns candidates sorted by fused score. */
function searchRetrieval(index, query, { limit = 5 } = {}) {
  const queryTokens = tokenize(query || '');
  const normalizedQuery = ` ${normalizedName(query || '')} `;
  if (!queryTokens.length) return [];
  const queryDense = denseVector([queryTokens]);
  const uniqueTerms = new Set(queryTokens);
  const { bm25, matchedTerms } = scoreIndexed(index, uniqueTerms);
  const dense = new Map();
  for (const document of index.documents) {
    const cosine = dot(queryDense, document.dense);
    if (cosine >= DENSE_ADMIT_COSINE) dense.set(document, cosine);
  }
  const bm25Ranked = [...bm25.entries()].sort((a, b) => b[1] - a[1] || (a[0].entry.id < b[0].entry.id ? -1 : 1));
  const denseRanked = [...dense.entries()].sort((a, b) => b[1] - a[1] || (a[0].entry.id < b[0].entry.id ? -1 : 1));
  // Query-coverage floor: a single incidental token (e.g. "capital" of
  // "capital of Japan") is not evidence of relevance. Short queries need two
  // matched terms; longer technical queries carry signal in one strong domain
  // term. Exact names and strong morphology matches anchor regardless.
  const minimumCoverage = Math.min(2, uniqueTerms.size);
  const eligible = new Set();
  for (const [document] of bm25Ranked) {
    const matchedCount = matchedTerms.get(document).length;
    if (matchedCount >= minimumCoverage || (matchedCount >= 1 && uniqueTerms.size >= 4)) eligible.add(document);
  }
  for (const [document, cosine] of denseRanked) if (cosine >= DENSE_ADMIT_COSINE) eligible.add(document);
  const fused = new Map();
  const addRank = (ranked, weight) => ranked.forEach(([document], rank) => {
    if (!eligible.has(document)) return;
    fused.set(document, (fused.get(document) || 0) + weight / (RRF_K + rank + 1));
  });
  addRank(bm25Ranked, 1);
  addRank(denseRanked, 0.8);
  // A complete canonical/native name in the query anchors that skill first,
  // matching the previous contract and how agents cite skills.
  const anchored = exactAnchors(index, normalizedQuery);
  for (const document of anchored.keys()) {
    fused.set(document, (fused.get(document) || 0) + 1);
  }
  if (!fused.size) return [];
  return [...fused.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0].entry.id < b[0].entry.id ? -1 : 1))
    .slice(0, limit)
    .map(([document, score]) => {
      const matched = matchedTerms.get(document) || [];
      const anchorTerms = matched.filter(term => document.fields.name.includes(term) || document.fields.triggers.includes(term));
      const exact = anchored.has(document);
      return { id: document.entry.id, score: Math.round(score * 10000) / 10000, exact,
        exactAlias: exact ? anchored.get(document) : undefined,
        dense: Math.round((dense.get(document) || 0) * 10000) / 10000,
        bm25: Math.round((bm25.get(document) || 0) * 10000) / 10000,
        matchedTerms: matched,
        anchorTerms,
        description: document.entry.description.slice(0, 2048),
        descriptionTruncated: document.entry.description.length > 2048 };
    });
}

/** Score registry-shaped entries that are NOT in the index, using the index's
 * own corpus statistics (IDF, average length), field weights and query-coverage
 * floor. Indexed scores are untouched, so each result's bm25 compares directly
 * with an indexed candidate's bm25. Returns eligible entries, strongest first. */
function scoreExternal(index, query, entries) {
  const uniqueTerms = new Set(tokenize(query || ''));
  if (!uniqueTerms.size) return [];
  const minimumCoverage = Math.min(2, uniqueTerms.size);
  const idfs = new Map();
  for (const term of uniqueTerms) {
    const frequency = index.documentFrequency.get(term) || 0;
    idfs.set(term, Math.log(1 + (index.entryCount - frequency + 0.5) / (frequency + 0.5)));
  }
  const scored = [];
  for (const entry of entries) {
    const { weighted, docLength } = weightedDocument(entry, uniqueTerms);
    const matched = [];
    for (const term of uniqueTerms) if (weighted.has(term)) matched.push(term);
    if (!(matched.length >= minimumCoverage || (matched.length >= 1 && uniqueTerms.size >= 4))) continue;
    let score = 0;
    for (const term of matched) {
      const tf = weighted.get(term);
      const idf = idfs.get(term);
      const denominator = tf + K1 * (1 - B + B * docLength / index.averageLength);
      score += idf * (tf * (K1 + 1)) / denominator;
    }
    scored.push({ entry, id: entry.id, bm25: Math.round(score * 10000) / 10000, matchedTerms: matched });
  }
  return scored.sort((a, b) => b.bm25 - a.bm25 || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

module.exports = { buildRetrievalIndex, scoreExternal, searchRetrieval, sparseDense, tokenize,
  internals: { denseVector, dot, DENSE_ADMIT_COSINE, DENSE_DIM } };
