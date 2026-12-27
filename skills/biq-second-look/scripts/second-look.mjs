// BIQ Second Look: checks a coin's price and on-chain supply against a second, independent source.
// Usage: node second-look.mjs LINK-USD ethereum 0x514910771AF9Ca656af840dff83E8264EcF986CA
// No key, no wallet, read-only. Needs Node 18+.
const PRICE_TOLERANCE = 0.01; // 1%: wider than normal spread, narrower than a wrong asset
const MAX_AGE_S = 300;
const RPC = {
  ethereum: { url: process.env.ETH_RPC_URL || "https://ethereum-rpc.publicnode.com", chainId: 1n },
  base: { url: process.env.BASE_RPC_URL || "https://mainnet.base.org", chainId: 8453n },
};

const [pair, chain, token] = process.argv.slice(2);
if (!/^[A-Z0-9]+-USD$/.test(pair || "") || !RPC[chain] || !/^0x[0-9a-fA-F]{40}$/.test(token || "")) {
  console.error("Usage: node second-look.mjs <SYMBOL-USD> <ethereum|base> <token contract>");
  process.exit(2);
}

async function json(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

/** One JSON-RPC call. Throws on an error or an empty answer: a missing value is never a zero. */
async function rpc(method, params) {
  const r = await json(RPC[chain].url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (r.error || !r.result || r.result === "0x") throw new Error(`${method} failed: ${r.error?.message ?? "empty result"}`);
  return r.result;
}
const call = (selector, block) => rpc("eth_call", [{ to: token, data: selector }, block]);

/** symbol() comes back as an ABI string, or as bytes32 on some old tokens. */
function text(hex) {
  const b = Buffer.from(hex.slice(2), "hex");
  const s = b.length === 32 ? b : b.subarray(64, 64 + Number(BigInt("0x" + b.subarray(32, 64).toString("hex"))));
  return s.toString("utf8").replace(/\0+$/, "");
}

/** Scale an integer by its decimals without floating point. */
function units(raw, decimals) {
  const s = raw.toString().padStart(decimals + 1, "0");
  return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "") : s;
}

/** Source A: Blockchain IQ's free, keyless index. */
async function priceA(symbol) {
  const r = await fetch("https://www.blockchainiq.co/api/mcp/free", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "biq_get_coin_figures", arguments: { coin: symbol } } }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`source A answered ${r.status}`);
  const text = await r.text();
  const body = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5));
  if (body.error || body.result?.isError) throw new Error("source A has no figure for this coin");
  const { coin } = JSON.parse(body.result.content[0].text);
  return { price: Number(coin.price), at: coin.refreshedAt, marketCap: Number(coin.marketCap) };
}

/** Source B: the last trade on one exchange. */
async function priceB(product) {
  const t = await json(`https://api.exchange.coinbase.com/products/${product}/ticker`, { headers: { "user-agent": "biq-second-look" } });
  return { price: Number(t.price), at: t.time };
}

const symbol = pair.split("-")[0];
const [a, b] = await Promise.all([priceA(symbol), priceB(pair)]);

const chainId = BigInt(await rpc("eth_chainId", []));
if (chainId !== RPC[chain].chainId) throw new Error(`the endpoint is on chain ${chainId}, not ${chain}`);
const block = await rpc("eth_blockNumber", []);
const [rawSupply, rawDecimals, rawSymbol] = await Promise.all([call("0x18160ddd", block), call("0x313ce567", block), call("0x95d89b41", block)]);
const decimals = Number(BigInt(rawDecimals));
const onChain = units(BigInt(rawSupply), decimals);
const implied = a.marketCap / a.price; // the supply behind source A's market cap

const age = (t) => (t ? Math.round((Date.now() - Date.parse(t)) / 1000) : null);
const gap = Math.abs(a.price - b.price) / b.price;
const problems = [];
if (!(a.price > 0) || !(b.price > 0)) problems.push("a price is missing");
else if (gap > PRICE_TOLERANCE) problems.push(`prices differ by ${(gap * 100).toFixed(2)}%`);
if (text(rawSymbol).toUpperCase() !== symbol) problems.push(`the contract says it is ${text(rawSymbol)}, not ${symbol}`);
if (!(implied > 0)) problems.push("source A gives no market cap to check the supply with");
else if (implied > Number(onChain) * 1.001) problems.push("source A's market cap needs more coins than exist on this chain");
for (const [n, t] of [["A", a.at], ["B", b.at]]) {
  if (age(t) === null) problems.push(`source ${n} gives no time`);
  else if (age(t) > MAX_AGE_S) problems.push(`source ${n} is ${age(t)} seconds old`);
}
console.log(JSON.stringify({
  verdict: problems.length ? "DO NOT USE" : "AGREES",
  problems,
  price: { sourceA: a.price, sourceB: b.price, gapPct: Number((gap * 100).toFixed(3)), ageSecondsA: age(a.at), ageSecondsB: age(b.at) },
  supply: { onChainTotal: onChain, impliedByMarketCap: Math.round(implied), decimals, chain, block: Number(block), note: "total supply on this chain only, not circulating supply" },
}, null, 2));
process.exit(problems.length ? 1 : 0);
