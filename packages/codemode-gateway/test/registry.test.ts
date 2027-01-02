import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createDemoGateway, exampleSpecs, Gateway, Registry } from '../src/index.js';

const sample = {
  id: 'demo.find',
  domain: 'docs',
  description: 'Find documentation',
  input: { query: 'string', limit: 'integer', archived: 'boolean' }
} as const;

test('indexes exactly the checked-in server IDs and discloses only matching signatures', () => {
  const config = JSON.parse(readFileSync(new URL('../../../../mcp-configs/mcp-servers.json', import.meta.url), 'utf8'));
  const ids = Object.keys(config.mcpServers).sort();
  assert.equal(ids.length, 38);
  assert.deepEqual(exampleSpecs.map(spec => spec.id.split('.')[0]).sort(), ids);
  const gateway = createDemoGateway();
  for (const spec of exampleSpecs) {
    const result = gateway.search({ intent: spec.id, limit: 1 });
    assert.ok(result.ok);
    const [hit] = result.matches;
    assert.equal(hit?.id, spec.id);
    assert.deepEqual(Object.keys(hit).sort(), ['available', 'description', 'domain', 'id', 'signature']);
    assert.equal(hit.available, spec.id === 'token-optimizer.deduplicate');
  }
  const result = gateway.search({ domain: 'GitHub', intent: 'search issues' });
  assert.ok(result.ok);
  assert.equal(result.matches.length, 1);
  assert.match(result.matches[0]?.signature ?? '', /query: string/);
  assert.doesNotMatch(JSON.stringify(result), /inputSchema|process\.env|https?:\/\/|headers|command|args/);
});

test('exact matches outrank keywords, ties sort by ID, domains and limits are strict', () => {
  const registry = new Registry();
  for (const id of ['demo.z', 'demo.b', 'demo.a']) registry.declare({ ...sample, id });
  const gateway = new Gateway(registry, []);
  const hits = (intent: string, domain = 'docs') => {
    const result = gateway.search({ domain, intent, limit: 2 });
    assert.ok(result.ok);
    return result.matches.map(hit => hit.id);
  };
  assert.deepEqual(hits('FIND'), ['demo.a', 'demo.b']);
  assert.equal(hits('demo.z')[0], 'demo.z');
  assert.deepEqual(hits('find', 'unrelated'), []);
  assert.deepEqual(hits('nonexistent'), []);
  for (const bad of [{ intent: '  ' }, { intent: 'abc', limit: 0 }, { intent: 'abc', limit: 11 },
    { intent: 'abc', limit: 1.5 }, { intent: 'abc', domain: '' }, { intent: 'x'.repeat(257) }]) {
    assert.equal(gateway.search(bad).ok, false);
  }
});

test('registration validates before publication, preserves immutable inputs and rejects replacements', () => {
  const registry = new Registry();
  for (const bad of [
    { ...sample, id: 'Bad Name' }, { ...sample, id: 'a.b.c' }, { ...sample, description: '' },
    { ...sample, domain: '\n' }, { ...sample, input: { constructor: 'string' } },
    { ...sample, input: JSON.parse('{"__proto__":"string"}') },
    { ...sample, input: { x: 'executable' } }, { ...sample, extra: true }
  ]) {
    assert.throws(() => registry.declare(JSON.parse(JSON.stringify(bad))));
  }
  assert.throws(() => registry.register(sample, JSON.parse('null')));
  assert.deepEqual(new Gateway(registry, []).search({ intent: 'find' }), { ok: true, matches: [] });
  const original = { ...sample, input: { ...sample.input } };
  registry.declare(original);
  Object.assign(original.input, { query: 'boolean' });
  assert.throws(() => registry.declare(sample));
  assert.throws(() => registry.register({ ...sample, input: {} }, () => null));
  registry.register(sample, ({ query, limit, archived }) => archived ? query.repeat(limit) : null);
  assert.throws(() => registry.register(sample, () => null));
  const gateway = new Gateway(registry, [sample.id]);
  const result = gateway.search({ intent: 'find' });
  assert.ok(result.ok);
  assert.match(result.matches[0]?.signature ?? '', /query: string/);
  assert.equal(result.matches[0]?.available, true);
});

test('trusted discovery coalesces concurrent loads, retries failures, and never widens host grants', async () => {
  const registry = new Registry();
  const gateway = new Gateway(registry, []);
  const binding = { spec: sample, handler: () => 1 };
  await assert.rejects(registry.synthesize(sample.id, async () => { throw new Error('offline'); }));
  await assert.rejects(registry.synthesize('other.find', async () => binding));
  await assert.rejects(registry.synthesize(sample.id, async () => ({ ...binding, handler: JSON.parse('1') })));
  assert.deepEqual(gateway.search({ intent: 'find' }), { ok: true, matches: [] });
  let loads = 0;
  const load = async () => {
    loads++;
    return binding;
  };
  await Promise.all([registry.synthesize(sample.id, load), registry.synthesize(sample.id, load)]);
  await registry.synthesize(sample.id, load);
  assert.equal(loads, 1);
  const result = gateway.search({ intent: 'find' });
  assert.ok(result.ok);
  assert.equal(result.matches[0]?.available, false);
  const denied = await gateway.execute({ code: 'return 1', capabilities: [sample.id] });
  assert.ok(!denied.ok);
  assert.equal(denied.error.code, 'CAPABILITY_DENIED');
});

test('rejects inherited fields and changing provider IDs without importing getters', async () => {
  const registry = new Registry();
  const inherited = Object.create(sample);
  assert.throws(() => registry.declare(inherited));
  const input = Object.create({ other: 'string' });
  assert.throws(() => registry.declare({ ...sample, input }));
  let reads = 0;
  const changing = { ...sample, get id() { return reads++ === 0 ? sample.id : 'other.find'; } };
  await assert.rejects(registry.synthesize(sample.id, async () => ({ spec: changing, handler: () => null })));
  assert.equal(reads, 0);
  assert.deepEqual(new Gateway(registry, []).search({ intent: 'find' }), { ok: true, matches: [] });
});

test('synthesized signature becomes callable only with a matching grant and valid input', async () => {
  const registry = new Registry();
  registry.declare(sample);
  const gateway = new Gateway(registry, [sample.id]);
  const request = {
    capabilities: [sample.id],
    code: "return await call('demo.find', {query:'test',limit:1,archived:true})"
  };
  assert.equal((await gateway.execute(request)).ok, false);
  await registry.synthesize(sample.id, async () => ({ spec: sample, handler: input => ({ ...input }) }));
  const result = await gateway.execute(request);
  assert.ok(result.ok);
  assert.deepEqual(result.value, { query: 'test', limit: 1, archived: true });
  const rejected = await gateway.execute({ ...request, code: request.code.replace('true', '1') });
  assert.ok(!rejected.ok);
  assert.equal(rejected.error.code, 'INVALID_ARGUMENTS');
});
