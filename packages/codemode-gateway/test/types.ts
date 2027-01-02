// Compile-only assertions. The build must reject bad consumers under strict TS.
import type { Gateway, Provider, Registry } from '../src/index.js';

export function checkTypes(registry: Registry, gateway: Gateway) {
  const spec = {
    id: 'test.lookup', domain: 'docs', description: 'Look up a page',
    input: { page: 'integer', query: 'string' }
  } as const;

  registry.register(spec, ({ page, query }) => ({ page: page + 1, text: query.toLowerCase() }));
  const provider: Provider<typeof spec.input> = async () => ({
    spec, handler: ({ page, query }) => query.repeat(page)
  });
  void registry.synthesize(spec.id, provider);
  void gateway.execute({ capabilities: [spec.id] as const, code: 'return 1' });
  // @ts-expect-error capability lists cannot be omitted
  void gateway.execute({ code: 'return 1' });
  // @ts-expect-error only scalar fields in the declared vocabulary are supported
  registry.declare({ ...spec, input: { page: 'function' } });
  // @ts-expect-error a declared integer is a number
  registry.register(spec, ({ page }) => page.toUpperCase());
  // @ts-expect-error adapters must return JSON data
  registry.register(spec, () => new Map());
}
