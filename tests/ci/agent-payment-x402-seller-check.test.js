'use strict';

// Run the canonical and translated buyChecked wrapper offline. payOnce, the
// prompt and fetch are stand-ins: this covers the seller verdict, the body
// check and the block on a second purchase. The payment boundary itself is
// covered by agent-payment-x402-doc.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const ROOT = path.resolve(__dirname, '../..');
const DOCS = [
  'skills/agent-payment-x402/SKILL.md',
  'docs/ja-JP/skills/agent-payment-x402/SKILL.md',
  'docs/zh-CN/skills/agent-payment-x402/SKILL.md',
];
const URL_PAID = 'https://api.example.com/data?q=private';

function harness(doc, options = {}) {
  const text = fs.readFileSync(path.join(ROOT, doc), 'utf8');
  const block = [...text.matchAll(/```typescript\n([\s\S]*?)\n```/g)]
    .find(match => match[1].includes('async function buyChecked<'));
  assert.ok(block, 'document must retain the seller check wrapper');
  const code = block[1].slice(0, block[1].indexOf('const data ='));
  const stats = { paid: 0, prompts: 0, checked: [] };
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, Error, Set,
    ALLOWED_NETWORKS: new Set(['eip155:8453']), ALLOWED_PAY_TO: new Set(['0xaa']),
    normalizeAddress: a => a.toLowerCase(),
    requireAllowedOrigin: url => {
      if (new URL(url).origin !== 'https://api.example.com') throw new Error('Resource origin is not authorized');
    },
    confirmWithUser: async () => { stats.prompts++; return options.confirm ?? false; },
    fetch: async url => {
      stats.checked.push(url);
      if (options.checkerDown) throw new Error('checker down');
      return new Response(JSON.stringify({
        recommendation: options.recommendation ?? null,
        verified_pay_to_by_network: [{ network: 'eip155:8453', pay_to: options.payTo ?? '0xAA' }],
      }), { status: options.checkStatus ?? 200 });
    },
    payOnce: async (_url, _init, onSigned) => {
      if (options.unsigned) throw new Error('policy rejected');
      stats.paid++;
      onSigned();
      if (options.lost) throw new Error('connection lost');
      return new Response(options.body ?? '{"temp":21}', { status: options.status ?? 200 });
    },
    module: { exports: {} },
  });
  const compiled = ts.transpileModule(`${code}\nmodule.exports = { buyChecked, checkWithVet402 };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: true,
  });
  assert.equal((compiled.diagnostics || []).length, 0);
  new vm.Script(compiled.outputText, { filename: doc }).runInContext(context);
  const { buyChecked, checkWithVet402 } = context.module.exports;
  const parse = body => {
    const value = JSON.parse(body);
    if (!value.temp) throw new Error('missing field');
    return value;
  };
  return { stats, buy: (url = URL_PAID) => buyChecked(url, { method: 'GET' }, checkWithVet402, parse) };
}

const tests = [];
for (const doc of DOCS) {
  const add = (name, test) => tests.push([`${doc}: ${name}`, test]);
  add('pays on good evidence and keeps the query string private', async () => {
    const h = harness(doc, { recommendation: 'ALLOW' });
    assert.equal((await h.buy()).temp, 21);
    assert.deepEqual([h.stats.paid, h.stats.prompts], [1, 0]);
    assert.ok(!h.stats.checked[0].includes('private'));
  });
  add('a refusal stops before payment', async () => {
    const h = harness(doc, { recommendation: 'BLOCK', confirm: true });
    await assert.rejects(h.buy(), /refused/);
    assert.equal(h.stats.paid, 0);
  });
  for (const [name, options] of [
    ['no record', {}],
    ['a warning', { recommendation: 'WARN' }],
    ['a delivery paid to another recipient', { recommendation: 'ALLOW', payTo: '0xBB' }],
    ['a checker that wants payment', { recommendation: 'ALLOW', checkStatus: 402 }],
    ['a checker that is down', { checkerDown: true }],
  ]) {
    add(`${name} asks a person, and a no means no payment`, async () => {
      const h = harness(doc, options);
      await assert.rejects(h.buy(), /declined/);
      assert.deepEqual([h.stats.paid, h.stats.prompts], [0, 1]);
    });
  }
  add('two calls at once pay once', async () => {
    const h = harness(doc, { recommendation: 'ALLOW' });
    const results = await Promise.allSettled([h.buy(), h.buy()]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(h.stats.paid, 1);
    await h.buy();
    assert.equal(h.stats.paid, 2);
  });
  add('a failure before signing does not block the next call', async () => {
    const h = harness(doc, { recommendation: 'ALLOW', unsigned: true });
    await assert.rejects(h.buy(), /policy rejected/);
    await assert.rejects(h.buy(), /policy rejected/);
  });
  add('an unauthorized origin never reaches the checker', async () => {
    const h = harness(doc, { recommendation: 'ALLOW' });
    await assert.rejects(h.buy('https://evil.example/data'), /origin/);
    assert.equal(h.stats.checked.length, 0);
  });
  for (const [name, options] of [
    ['an empty 200', { body: '' }], ['a wrong 200', { body: '{}' }],
    ['an HTTP 500', { status: 500 }], ['a lost connection', { lost: true }],
  ]) {
    add(`${name} blocks a second purchase`, async () => {
      const h = harness(doc, { recommendation: 'ALLOW', ...options });
      await assert.rejects(h.buy());
      await assert.rejects(h.buy(), /unresolved/);
      assert.equal(h.stats.paid, 1);
    });
  }
}
(async () => {
  let passed = 0;
  for (const [name, test] of tests) {
    try { await test(); passed++; console.log(`PASS ${name}`); }
    catch (error) { console.error(`FAIL ${name}: ${error.message}`); }
  }
  console.log(`Passed: ${passed}\nFailed: ${tests.length - passed}`);
  process.exitCode = passed === tests.length ? 0 : 1;
})();
