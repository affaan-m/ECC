# ECC Code Mode gateway

This private prototype exposes two MCP tools over stdio. `search` returns a short list of typed signatures. `execute` runs a JavaScript async function body and sends only its final result and a bounded trace back to the client.

The design draws on [Anthropic’s progressive tool discovery](https://www.anthropic.com/engineering/code-execution-with-mcp) and [Cloudflare’s two-tool Code Mode](https://blog.cloudflare.com/code-mode-mcp/). It leaves [ECC’s default connectors](../../docs/MCP-CONNECTOR-POLICY.md) unchanged.

## Run it locally

Use Node.js 22.14 or newer from a checkout of ECC. The package has its own npm lockfile.

```sh
cd packages/codemode-gateway
npm ci --ignore-scripts
npm run build
node dist/src/stdio.js
```

For an MCP client, use `node` as the command and the absolute path to `dist/src/stdio.js` as its only argument. The server reserves stdout for MCP. No credentials or upstream servers are needed.

[The ECC config](../../mcp-configs/mcp-servers.json) lists 38 opt-in servers. It contains launch settings and descriptions, with no upstream tool schema snapshots. [The catalog](src/catalog.ts) supplies **one illustrative contract per server** and checks the exact set of IDs at startup. The index uses curated metadata. A changed server set requires an explicit catalog update.

Only `token-optimizer.deduplicate` has a local implementation and a host grant in the demo. The remaining signatures are examples with `available: false`. The gateway never launches a configured server, reads installed harness settings, or forwards config values.

## Try the two tools

Call `search` with these arguments.

```json
{ "domain": "text", "intent": "deduplicate", "limit": 1 }
```

The first match has the signature `token-optimizer.deduplicate({text: string})` and `available: true`. The optional domain accepts a category or server ID. Search ranks exact IDs first, then matching words with greater weight for IDs, breaking ties by ID. The default limit is 5 and the maximum is 10.

Use that exact ID in both the capability list and the guest call to `execute`.

```json
{
  "code": "return await call(\"token-optimizer.deduplicate\", { text: \"one\\ntwo\\none\" })",
  "capabilities": ["token-optimizer.deduplicate"],
  "timeoutMs": 2000
}
```

The result is available as both MCP structured content and serialized text.

```json
{
  "ok": true,
  "value": { "removed": 1, "text": "one\ntwo" },
  "truncated": false,
  "trace": [{ "step": 1, "tool": "token-optimizer.deduplicate", "status": "ok" }]
}
```

With an empty capability list the same call returns `isError: true` and `error.code: "CAPABILITY_DENIED"`. Pure computation can use `capabilities: []`. Traces omit source code, arguments, outputs, exception text and timing.

## Bind a tool on demand

Trusted host code owns the registry, providers and grants. The model can request a subset of grants. It cannot register handlers or extend that set. Use `new Registry()` for an empty catalog or `createCatalogRegistry()` to start with the examples. The following TypeScript runs from a consumer of the built package.

```ts
import { Gateway, Registry, type Provider } from '@ecc/codemode-gateway';

const registry = new Registry();
const spec = {
  id: 'local.length',
  domain: 'text',
  description: 'Count Unicode code points.',
  input: { text: 'string' }
} as const;

registry.declare(spec);
const provider: Provider<typeof spec.input> = async () => ({
  spec,
  handler: ({ text }) => ({ count: [...text].length })
});
await registry.synthesize(spec.id, provider);
const gateway = new Gateway(registry, [spec.id]);
const result = await gateway.execute({
  code: "return await call('local.length', { text: 'hello' })",
  capabilities: [spec.id]
});
```

Use `registry.register(spec, handler)` for an immediate binding. Pass the gateway to `createServer(gateway)` for MCP. Providers can discover an adapter or assemble one from trusted code. Concurrent loads for one ID share a promise. Failed loads can retry. Validation rejects mismatched IDs, conflicting declarations, duplicate bindings, invalid fields and non-callable handlers before publication.

Contracts use closed objects with up to 16 required scalar arguments of type `string`, `integer` or `boolean`. Handlers receive parsed input and an `AbortSignal`, and return JSON or a promise of JSON. Extend the vocabulary explicitly before binding more complex schemas.

## Execution boundary

An adapter runs only if it is registered, host-granted, requested by exact ID, called with valid arguments and still live. For example, a request naming a registered tool outside the host grants makes zero calls. [The dispatch test](test/dispatch.test.ts) checks all 512 combinations of three two-tool subsets, target, validity and cancellation against the real dispatch function. Sixteen combinations permit a call. This finite check covers the dispatch predicate. It makes no claim about the internals of a host-supplied adapter.

Each execution uses a fresh QuickJS WebAssembly runtime in a disposable Node worker with an empty environment and no inherited Node flags. No module loader, filesystem, network or process API is installed in the guest. A JSON bridge queues adapter calls in submission order, including calls made with `Promise.all`. Await calls before returning. The parent enforces grants, limits, deadline and cancellation independently of guest promises.

| Limit | Value |
| --- | --- |
| JavaScript body | 16,384 UTF-16 code units |
| Deadline including worker startup | 2,000 ms by default, 1–5,000 ms accepted |
| Concurrent executions | 4 per gateway |
| Capability IDs and adapter calls | 8 distinct requested IDs and 8 calls per run |
| QuickJS heap and stack | 8 MiB and 256 KiB |
| Serialized call and filtered adapter result | 16 KiB and 64 KiB |
| Guest result before final filtering | 256 KiB |
| Serialized final `value` | 4,096 UTF-8 bytes |

The host filters sensitive field names recursively before the guest sees adapter data and again on egress. It sorts object keys and preserves array order. An oversized final value becomes a UTF-8-safe prefix of its compact JSON representation, returned as a string with `truncated: true`. The budget includes JSON string escaping. Treat this preview as text. Oversized intermediate values fail with `RESULT_LIMIT`.

**Trust boundary.** Host adapters run in the parent and must enforce their own permissions, avoid sensitive free text, honor cancellation and avoid blocking the event loop. Field-name filtering cannot detect arbitrary sensitive values. Terminating a worker cannot undo adapter side effects. This prototype has no production multi-tenant isolation or live provider bindings.

## Reproduce the token budget

```sh
npm run --silent benchmark
```

[The baseline](bench/baseline.json) records bytes, SHA-256 and `cl100k_base` BPE tokens using pinned `gpt-tokenizer`. Both upfront cases serialize a compact `{"tools":[...]}` result. The gateway array is the same one returned by MCP `tools/list`. The static case uses all 38 illustrative contracts. No provider is queried.

| Payload | UTF-8 bytes | Tokens |
| --- | ---: | ---: |
| Static list of 38 illustrative tools | 8,000 | 1,623 |
| Gateway list of two tools | 1,133 | 288 |
| First search structured result, measured separately | 229 | 53 |
| Reference directory of 38 server names and descriptions | 7,823 | 1,623 |

The modeled upfront difference is **1,335 tokens (82.26%)**. The reference directory and static list have different hashes despite their equal token counts. Only the two tool lists enter the percentage. The first search uses `{"intent":"deduplicate","limit":1}` and counts the structured result alone. Transport framing, client-specific prompts, later calls and duplicate text representations are outside the comparison. Actual provider inventories and end-to-end savings remain unmeasured.

## Verify

```sh
npm run typecheck
npm run lint
npm test
npm run test:coverage
```

The tests include a real MCP stdio client, worker isolation and cancellation, registry transitions, the authorization model and byte-for-byte baseline comparison. Coverage enforces 80% for lines, branches and functions. After an intentional catalog or schema change, review the new payloads and regenerate the baseline with `npm run --silent benchmark > bench/baseline.json`.
