import { createCatalogRegistry, localTool } from './catalog.js';
import {
  executeInput, type ExecuteInput, type Execution, type Failure, failure, limits,
  searchInput, type SearchInput, toolId
} from './contracts.js';
import { run } from './execution.js';
import type { Hit, Registry } from './registry.js';

type SearchResult = Failure | { ok: true; matches: Hit[] };

export class Gateway {
  readonly #registry: Registry;
  readonly #grants: ReadonlySet<string>;
  #running = 0;

  constructor(registry: Registry, grants: readonly string[]) {
    this.#registry = registry;
    this.#grants = new Set(grants.map(id => toolId.parse(id)));
  }

  search(input: SearchInput): SearchResult {
    return this.#search(input);
  }

  execute(input: ExecuteInput, signal?: AbortSignal): Promise<Execution> {
    return this.#execute(input, signal);
  }

  async invoke(name: string, input: unknown, signal?: AbortSignal): Promise<SearchResult | Execution> {
    if (name === 'search') return this.#search(input);
    if (name === 'execute') return this.#execute(input, signal);
    return failure('UNKNOWN_TOOL');
  }

  #search(input: unknown): SearchResult {
    const parsed = searchInput.safeParse(input);
    if (!parsed.success) return failure('INVALID_REQUEST');
    return { ok: true, matches: this.#registry.search(parsed.data, this.#grants) };
  }

  async #execute(input: unknown, signal?: AbortSignal): Promise<Execution> {
    const parsed = executeInput.safeParse(input);
    if (!parsed.success) return failure('INVALID_REQUEST');
    if (this.#running >= limits.executions) return failure('BUSY');
    this.#running++;
    try {
      return await run({ registry: this.#registry, grants: this.#grants }, parsed.data, signal);
    } finally {
      this.#running--;
    }
  }
}

export function createDemoGateway() {
  return new Gateway(createCatalogRegistry(), [localTool]);
}
