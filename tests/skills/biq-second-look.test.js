/**
 * Tests for skills/biq-second-look/scripts/second-look.mjs. Every source is mocked: no network.
 */

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const SCRIPT = path.join(__dirname, '..', '..', 'skills', 'biq-second-look', 'scripts', 'second-look.mjs');
const TOKEN = '0x514910771AF9Ca656af840dff83E8264EcF986CA';
const OTHER = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const NOW = Date.parse('2026-12-27T18:00:00Z');
const FRESH = '2026-12-27T17:59:30Z';
const ARGS = ['LINK-USD', 'ethereum', TOKEN];

function sources(overrides = {}) {
  const o = {
    priceA: 7.91, timeA: FRESH, marketCap: 6_000_000_000, rawA: null, statusA: 200,
    priceB: '7.90', timeB: FRESH, contract: TOKEN.toLowerCase(),
    chainId: '0x1', supply: 10n ** 27n, decimals: 18, rpcError: null, ...overrides,
  };
  const reply = (value, status = 200) => ({ ok: status < 400, status, text: async () => (typeof value === 'string' ? value : JSON.stringify(value)) });
  const hex = n => `0x${BigInt(n).toString(16)}`;
  return async (url, init = {}) => {
    if (url.includes('blockchainiq.co')) {
      const coin = { price: o.priceA, refreshedAt: o.timeA, marketCap: o.marketCap };
      const body = JSON.stringify({ result: { content: [{ text: JSON.stringify({ coin }) }] } });
      return reply(o.rawA ? o.rawA(body) : body, o.statusA);
    }
    if (url.endsWith('/ticker')) return reply({ price: o.priceB, time: o.timeB });
    if (url.includes('/currencies/')) return reply({ supported_networks: [{ id: 'ethereum', contract_address: o.contract }] });
    const { method, params } = JSON.parse(init.body);
    if (o.rpcError) return reply({ error: { message: o.rpcError } });
    if (method === 'eth_chainId') return reply({ result: o.chainId });
    if (method === 'eth_blockNumber') return reply({ result: '0x10' });
    assert.strictEqual(method, 'eth_call');
    const [{ to, data }, block] = params;
    assert.strictEqual(to, TOKEN);
    assert.strictEqual(block, '0xb', 'both reads use one block, five behind the latest');
    const values = new Map([['0x18160ddd', o.supply], ['0x313ce567', o.decimals]]);
    assert.ok(values.has(data), `unexpected selector ${data}`);
    return reply({ result: hex(values.get(data)) });
  };
}

async function run() {
  const { main, units } = await import(pathToFileURL(SCRIPT).href);
  let passed = 0;
  let failed = 0;

  async function check(name, overrides, code, problem, argv = ARGS) {
    let out = [];
    try {
      const actual = await main(argv, { fetchImpl: sources(overrides), now: () => NOW, log: line => { out = [...out, line]; }, warn: () => {} });
      assert.strictEqual(actual, code);
      if (code !== 2) {
        const report = JSON.parse(out.join('\n'));
        assert.strictEqual(report.verdict, code === 0 ? 'AGREES' : 'DO NOT USE');
        if (problem) assert.ok(report.problems.some(p => problem.test(p)), `problems were: ${report.problems.join('; ')}`);
        else assert.deepStrictEqual(report.problems, []);
      } else {
        assert.deepStrictEqual(out, []);
      }
      console.log(`  ✓ ${name}`);
      passed += 1;
    } catch (error) {
      console.log(`  ✗ ${name}\n    ${error.message}`);
      failed += 1;
    }
  }

  console.log('\n=== Testing biq-second-look ===\n');
  await check('agrees when every figure matches', {}, 0);
  await check('accepts JSON with leading whitespace', { rawA: body => `\n  ${body}` }, 0);
  await check('accepts an event stream', { rawA: body => `event: message\ndata: ${body}\n\n` }, 0);
  await check('refuses an unknown answer format', { rawA: () => 'hello' }, 1, /unknown format/);
  await check('refuses prices that differ', { priceB: '8.42' }, 1, /prices differ by/);
  await check('refuses an infinite price', { priceB: 'Infinity' }, 1, /missing or not a number/);
  await check('refuses a missing price', { priceA: null }, 1, /missing or not a number/);
  await check('refuses a stale source', { timeA: '2026-12-27T17:00:00Z' }, 1, /source A is 3600 seconds old/);
  await check('refuses an invalid time', { timeB: 'not-a-date' }, 1, /source B gives no usable time/);
  await check('refuses a missing time', { timeA: undefined }, 1, /source A gives no usable time/);
  await check('refuses a time in the future', { timeA: '2099-01-01T00:00:00Z' }, 1, /in the future/);
  await check('refuses another contract with the same ticker', { contract: OTHER }, 1, /different contract/);
  await check('refuses when the exchange lists no contract', { contract: '' }, 1, /cannot be confirmed/);
  await check('refuses an impossible market cap', { supply: 10n ** 24n }, 1, /more coins than exist/);
  await check('refuses a missing market cap', { marketCap: null }, 1, /no usable market cap/);
  await check('refuses a market cap too small to divide', { priceA: 10, priceB: '10', marketCap: 5e-324 }, 1, /no usable market cap/);
  await check('reports a failed source as JSON', { statusA: 503 }, 1, /a source failed: .*503/);
  await check('reports a failed contract read as JSON', { rpcError: 'execution reverted' }, 1, /execution reverted/);
  await check('refuses an endpoint on another chain', { chainId: '0x2105' }, 1, /is on chain 8453/);
  await check('rejects an unsupported chain', {}, 2, null, ['LINK-USD', 'solana', TOKEN]);
  await check('rejects an inherited property name as a chain', {}, 2, null, ['LINK-USD', 'constructor', TOKEN]);
  await check('rejects a malformed contract', {}, 2, null, ['LINK-USD', 'ethereum', '0x123']);

  for (const [raw, decimals, expected] of [[1000000n, 6, '1'], [1n, 6, '0.000001'], [1000n, 0, '1000'], [1500000n, 6, '1.5']]) {
    try {
      assert.strictEqual(units(raw, decimals), expected);
      passed += 1;
    } catch (error) {
      console.log(`  ✗ units(${raw}, ${decimals}): ${error.message}`);
      failed += 1;
    }
  }

  // A linked skill folder must still run the check. Bad arguments give exit 2 without any network call.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biq-second-look-'));
  const link = path.join(temp, 'skill');
  try {
    fs.symlinkSync(path.dirname(path.dirname(SCRIPT)), link, 'junction');
    const result = spawnSync(process.execPath, [path.join(link, 'scripts', 'second-look.mjs')], { encoding: 'utf8', timeout: 30_000 });
    assert.strictEqual(result.status, 2, `exit code was ${result.status}`);
    assert.match(result.stderr, /Usage:/);
    console.log('  ✓ runs through a linked skill folder');
    passed += 1;
  } catch (error) {
    console.log(`  ✗ runs through a linked skill folder\n    ${error.message}`);
    failed += 1;
  } finally {
    if (fs.existsSync(link)) fs.unlinkSync(link);
    fs.rmdirSync(temp);
  }

  console.log(`\nPassed: ${passed}`);
  console.log(`Failed: ${failed}`);
  process.exit(failed ? 1 : 0);
}

run().catch(error => {
  console.error(error);
  process.exit(1);
});
