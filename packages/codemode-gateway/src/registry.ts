import { z } from 'zod';
import { Fault, type Json, type SearchInput, toolId } from './contracts.js';

const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/)
  .refine(name => !Object.hasOwn(Object.prototype, name) && name !== 'prototype');
const schema = z.strictObject({
  id: toolId,
  domain: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  description: z.string().trim().min(1).max(180),
  input: z.record(field, z.enum(['string', 'integer', 'boolean']))
    .refine(input => Object.keys(input).length <= 16)
});

type ParsedSpec = z.infer<typeof schema>;
type Fields = Readonly<ParsedSpec['input']>;
export type ToolSpec = Readonly<Omit<ParsedSpec, 'input'> & { input: Fields }>;
type Types = { string: string; integer: number; boolean: boolean };
type Args<F extends Fields> = { readonly [K in keyof F]: Types[F[K]] };
export type Handler<F extends Fields = Fields> = (input: Args<F>, signal: AbortSignal) => Json | Promise<Json>;
export type Provider<F extends Fields = Fields> = (id: string) => Promise<{
  spec: ToolSpec & { input: F };
  handler: Handler<F>;
}>;
export type Hit = Readonly<Pick<ToolSpec, 'id' | 'domain' | 'description'> & {
  signature: string;
  available: boolean;
}>;

const types = { string: z.string(), integer: z.int(), boolean: z.boolean() };

function plainRecord(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('Expected a plain object');
  }
  // Reject accessors, hidden keys and keys that record parsers may silently drop.
  for (const key of Reflect.ownKeys(value)) {
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || key === '__proto__' || !entry?.enumerable || !('value' in entry)) {
      throw new TypeError('Invalid field');
    }
  }
}

function validateSpec(candidate: unknown): ToolSpec {
  plainRecord(candidate);
  plainRecord(candidate.input);
  const spec = schema.parse(candidate);
  const fields = Object.entries(spec.input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return Object.freeze({ ...spec, input: Object.freeze(Object.fromEntries(fields)) });
}

function bind<F extends Fields>(spec: ToolSpec, handler: Handler<F>) {
  if (typeof handler !== 'function') throw new TypeError('Expected a callable adapter');
  const shape = Object.fromEntries(Object.entries(spec.input).map(([k, type]) => [k, types[type]]));
  const args = z.strictObject(shape);
  return (input: unknown, signal: AbortSignal) => {
    const parsed = args.safeParse(input);
    if (!parsed.success) throw new Fault('INVALID_ARGUMENTS');
    // The exact keys and scalar types for F were checked above, including extra keys.
    return handler(parsed.data as Args<F>, signal);
  };
}

function words(text: string): string[] {
  return [...new Set(text.toLowerCase().match(/[a-z0-9]+/g))];
}

function signature(spec: ToolSpec) {
  const fields = Object.entries(spec.input).map(([key, type]) => `${key}: ${type}`);
  return `${spec.id}({${fields.join(', ')}})`;
}

export class Registry {
  readonly #specs = new Map<string, ToolSpec>();
  readonly #bindings = new Map<string, ReturnType<typeof bind>>();
  readonly #index = new Map<string, Set<string>>();
  readonly #pending = new Map<string, Promise<void>>();

  #indexSpec(spec: ToolSpec) {
    this.#specs.set(spec.id, spec);
    for (const term of words([spec.id, spec.domain, spec.description].join(' '))) {
      const ids = this.#index.get(term) ?? new Set<string>();
      ids.add(spec.id);
      this.#index.set(term, ids);
    }
  }

  declare(candidate: ToolSpec) {
    const spec = validateSpec(candidate);
    if (this.#specs.has(spec.id)) throw new Error('Duplicate tool');
    this.#indexSpec(spec);
  }

  register<const F extends Fields>(candidate: ToolSpec & { input: F }, handler: Handler<F>) {
    this.#publish(validateSpec(candidate), handler);
  }

  #publish<F extends Fields>(spec: ToolSpec, handler: Handler<F>) {
    const binding = bind(spec, handler);
    const known = this.#specs.get(spec.id);
    if (this.#bindings.has(spec.id) || (known && JSON.stringify(known) !== JSON.stringify(spec))) {
      throw new Error('Duplicate tool or conflicting declaration');
    }
    if (!known) this.#indexSpec(spec);
    this.#bindings.set(spec.id, binding);
  }

  // Only trusted host code supplies providers. A failed load leaves no partial registration.
  async synthesize<const F extends Fields>(id: string, provider: Provider<F>): Promise<void> {
    toolId.parse(id);
    if (this.#bindings.has(id)) return;
    const pending = this.#pending.get(id);
    if (pending) return pending;
    const load = Promise.resolve().then(() => provider(id)).then(({ spec, handler }) => {
      const snapshot = validateSpec(spec);
      if (snapshot.id !== id) throw new Error('Unexpected tool ID');
      this.#publish(snapshot, handler);
    }).finally(() => this.#pending.delete(id));
    this.#pending.set(id, load);
    return load;
  }

  binding(id: string) {
    return this.#bindings.get(id);
  }

  search({ domain, intent, limit = 5 }: SearchInput, grants: ReadonlySet<string>): Hit[] {
    const scores = new Map<string, number>();
    const scope = domain?.toLowerCase();
    const query = intent.toLowerCase();
    for (const term of words(query)) {
      for (const id of this.#index.get(term) ?? []) {
        const weight = words(id).includes(term) ? 3 : 1;
        scores.set(id, (scores.get(id) ?? 0) + weight);
      }
    }
    if (this.#specs.has(query)) scores.set(query, Number.MAX_SAFE_INTEGER);
    return [...scores].filter(([id]) => !scope || this.#specs.get(id)?.domain === scope || id.startsWith(`${scope}.`))
      .sort(([a, left], [b, right]) => right - left || (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, limit).map(([id]) => {
        const spec = this.#specs.get(id);
        if (!spec) throw new Error('Catalog index out of sync');
        return {
          id, domain: spec.domain, description: spec.description, signature: signature(spec),
          available: grants.has(id) && this.#bindings.has(id)
        };
      });
  }
}
