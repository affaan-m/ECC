// BIQ Second Look: checks a coin's price and on-chain supply against a second, independent source.
// Usage: node second-look.mjs LINK-USD ethereum 0x514910771AF9Ca656af840dff83E8264EcF986CA
// No key, no wallet, read-only. Needs Node 18+.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PRICE_TOLERANCE = 0.01; // 1%: wider than normal spread, narrower than a wrong asset
const MAX_AGE_S = 300;
const CLOCK_SKEW_S = 60; // a source's clock may run slightly ahead of ours
const EXCHANGE = "https://api.exchange.coinbase.com";
const CHAINS = new Map([
  ["ethereum", { url: process.env.ETH_RPC_URL || "https://ethereum-rpc.publicnode.com", chainId: 1n }],
  ["base", { url: process.env.BASE_RPC_URL || "https://mainnet.base.org", chainId: 8453n }],
]);
const USAGE = "Usage: node second-look.mjs <SYMBOL-USD> <ethereum|base> <token contract>";

/** The arguments, or null when they are not usable. */
export function parseArgs([pair, chain, token] = []) {
  const ok = /^[A-Z0-9]+-USD$/.test(pair ?? "") && CHAINS.has(chain) && /^0x[0-9a-fA-F]{40}$/.test(token ?? "");
  return ok ? { pair, chain, token } : null;
}

async function request(fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return (await res.text()).trim();
}

/** Source A: Blockchain IQ's free, keyless index. The answer is JSON or a one-message event stream. */
async function sourceA(fetchImpl, symbol) {
  const raw = await request(fetchImpl, "https://www.blockchainiq.co/api/mcp/free", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "biq_get_coin_figures", arguments: { coin: symbol } } }),
  });
  const data = raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))?.slice(5);
  if (!data) throw new Error("source A sent an answer in an unknown format");
  const body = JSON.parse(data);
  if (body.error || body.result?.isError) throw new Error("source A has no figure for this coin");
  const { coin } = JSON.parse(body.result.content[0].text);
  return { price: Number(coin.price), at: coin.refreshedAt, marketCap: Number(coin.marketCap) };
}

/** Source B: the last trade on one exchange, and the contract that exchange lists for the coin on this chain. */
async function sourceB(fetchImpl, pair, symbol, chain) {
  const [ticker, currency] = await Promise.all(
    [`${EXCHANGE}/products/${pair}/ticker`, `${EXCHANGE}/currencies/${symbol}`].map(async (url) =>
      JSON.parse(await request(fetchImpl, url, { headers: { "user-agent": "biq-second-look" } })),
    ),
  );
  const contract = currency.supported_networks?.find((n) => n.id === chain)?.contract_address || null;
  return { price: Number(ticker.price), at: ticker.time, contract };
}

/** Decimals and total supply, read from the contract at one block. A missing value throws: it is never a zero. */
async function readToken(fetchImpl, chain, token) {
  const { url, chainId } = CHAINS.get(chain);
  const rpc = async (method, params) => {
    const r = JSON.parse(
      await request(fetchImpl, url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    if (r.error || !r.result || r.result === "0x") throw new Error(`${method} failed: ${r.error?.message ?? "empty result"}`);
    return r.result;
  };
  const actual = BigInt(await rpc("eth_chainId", []));
  if (actual !== chainId) throw new Error(`the endpoint is on chain ${actual}, not ${chain}`);
  // A few blocks back: public endpoints share load, and the next node asked may not have the newest block yet.
  const latest = BigInt(await rpc("eth_blockNumber", []));
  const block = `0x${(latest > 5n ? latest - 5n : latest).toString(16)}`;
  const [supply, decimals] = await Promise.all(
    ["0x18160ddd", "0x313ce567"].map((data) => rpc("eth_call", [{ to: token, data }, block])),
  );
  return { decimals: Number(BigInt(decimals)), supply: BigInt(supply), block: Number(block) };
}

/** Scale an integer by its decimals without floating point. */
export function units(raw, decimals) {
  if (!decimals) return raw.toString();
  const s = raw.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "");
}

const positive = (n) => Number.isFinite(n) && n > 0;

function ageProblem(name, at, now) {
  const age = Math.round((now - Date.parse(at ?? "")) / 1000);
  if (!Number.isFinite(age)) return `source ${name} gives no usable time`;
  if (age < -CLOCK_SKEW_S) return `source ${name} gives a time in the future`;
  return age > MAX_AGE_S ? `source ${name} is ${age} seconds old` : null;
}

function contractProblem(listed, token, chain) {
  if (!listed) return `source B does not list a contract on ${chain}, so the token cannot be confirmed`;
  return listed.toLowerCase() === token.toLowerCase() ? null : `source B prices a different contract on ${chain}: ${listed}`;
}

/** Compares the figures. Returns the report; `problems` is empty only when every check passed. */
export async function secondLook({ pair, chain, token }, { fetchImpl = fetch, now = Date.now } = {}) {
  const symbol = pair.split("-")[0];
  const [a, b, t] = await Promise.all([
    sourceA(fetchImpl, symbol),
    sourceB(fetchImpl, pair, symbol, chain),
    readToken(fetchImpl, chain, token),
  ]);
  const at = now();
  const pricesOk = positive(a.price) && positive(b.price);
  const gap = pricesOk ? Math.abs(a.price - b.price) / b.price : null;
  const ratio = positive(a.marketCap) && positive(a.price) ? a.marketCap / a.price : null; // supply behind source A's market cap
  const implied = positive(ratio) ? ratio : null; // a tiny cap can round to 0, which proves nothing
  const total = units(t.supply, t.decimals);
  const problems = [
    pricesOk ? null : "a price is missing or not a number",
    gap !== null && gap > PRICE_TOLERANCE ? `prices differ by ${(gap * 100).toFixed(2)}%` : null,
    contractProblem(b.contract, token, chain),
    implied === null ? "source A gives no usable market cap to check the supply with" : null,
    implied !== null && implied > Number(total) * 1.001 ? "source A's market cap needs more coins than exist on this chain" : null,
    ageProblem("A", a.at, at),
    ageProblem("B", b.at, at),
  ].filter(Boolean);
  return {
    verdict: problems.length ? "DO NOT USE" : "AGREES",
    problems,
    price: { sourceA: a.price, sourceB: b.price, gapPct: gap === null ? null : Number((gap * 100).toFixed(3)), timeA: a.at ?? null, timeB: b.at ?? null },
    supply: {
      onChainTotal: total,
      impliedByMarketCap: implied === null ? null : Math.round(implied),
      decimals: t.decimals,
      chain,
      block: t.block,
      note: "total supply on this chain only, not circulating supply; the market cap is checked for plausibility, not against a second market cap",
    },
  };
}

/** Runs the check and returns the exit code. A failed source is reported as a refusal, in the same JSON shape. */
export async function main(argv, { log = console.log, warn = console.error, ...deps } = {}) {
  const args = parseArgs(argv);
  if (!args) {
    warn(USAGE);
    return 2;
  }
  try {
    const report = await secondLook(args, deps);
    log(JSON.stringify(report, null, 2));
    return report.problems.length ? 1 : 0;
  } catch (error) {
    log(JSON.stringify({ verdict: "DO NOT USE", problems: [`a source failed: ${error.message}`], price: null, supply: null }, null, 2));
    return 1;
  }
}

/** True when this file was started from the command line, also through a linked skill folder. */
function startedDirectly(entry) {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false; // the entry is not a file, so something else imported this module
  }
}

if (startedDirectly(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
