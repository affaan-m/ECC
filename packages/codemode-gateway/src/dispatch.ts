import { Fault, type Json, limits } from './contracts.js';
import type { Registry } from './registry.js';
import { filterJson } from './results.js';

export type Access = Readonly<{
  registry: Registry;
  grants: ReadonlySet<string>;
  requested: ReadonlySet<string>;
  signal: AbortSignal;
}>;

// Check the intersection at the point of use, even after request preflight.
// A catalog entry or a model-supplied capability alone gives no authority.
export async function dispatch(access: Access, id: string, args: unknown): Promise<Json> {
  const { signal, registry, grants, requested } = access;
  if (signal.aborted) throw new Fault('CANCELLED');
  const invoke = registry.binding(id);
  if (!invoke || !grants.has(id) || !requested.has(id)) throw new Fault('CAPABILITY_DENIED');
  try {
    const output = await invoke(args, signal);
    if (signal.aborted) throw new Fault('CANCELLED');
    const result = filterJson(output, limits.adapter);
    if (Buffer.byteLength(JSON.stringify(result)) > limits.adapter) throw new Fault('RESULT_LIMIT');
    return result;
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault('TOOL_FAILED');
  }
}
