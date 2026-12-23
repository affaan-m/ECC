import { Fault, type Json, limits } from './contracts.js';

// Field-name filtering is defense in depth. An adapter must never return private
// data in free text or depend on this filter as its authorization boundary.
const privateKey = /password|passwd|authorization|token|secret|credential|cookie|api[-_]?key|private[-_]?key|^(__proto__|prototype|constructor)$/i;

export function filterJson(value: unknown, budget: number = limits.guest): Json {
  let remaining = 16_384;
  let textBytes = budget;

  // Count each occurrence before building a JSON string. An adapter may return
  // many references to the same large string, object or array.
  function charge(text: string) {
    if (text.length > textBytes) throw new Fault('RESULT_LIMIT');
    textBytes -= Buffer.byteLength(text);
    if (textBytes < 0) throw new Fault('RESULT_LIMIT');
  }

  function visit(item: unknown, depth: number): Json {
    if (depth > 32 || --remaining < 0) throw new Fault('RESULT_LIMIT');
    if (typeof item === 'string') charge(item);
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (!item || typeof item !== 'object') throw new Fault('INVALID_RESULT');
    if (Array.isArray(item)) {
      if (item.length > remaining) throw new Fault('RESULT_LIMIT');
      return item.map(child => visit(child, depth + 1));
    }
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype) throw new Fault('INVALID_RESULT');
    const keys = Object.keys(item);
    if (keys.length > remaining) throw new Fault('RESULT_LIMIT');
    return Object.fromEntries(keys.sort().filter(key => !privateKey.test(key)).map(key => {
      charge(key);
      const entry = Object.getOwnPropertyDescriptor(item, key);
      if (!entry || !('value' in entry)) throw new Fault('INVALID_RESULT');
      return [key, visit(entry.value, depth + 1)];
    }));
  }
  return visit(value, 0);
}

export function present(value: unknown): { value: Json; truncated: boolean } {
  const filtered = filterJson(value);
  const json = JSON.stringify(filtered);
  if (Buffer.byteLength(json) <= limits.value) return { value: filtered, truncated: false };

  // A clipped value is a prefix of canonical JSON, returned as a JSON string.
  // Count escaping as well as UTF-8 bytes, including the two enclosing quotes.
  let remaining = limits.value - 2;
  let preview = '';
  for (const point of json) {
    remaining -= Buffer.byteLength(JSON.stringify(point)) - 2;
    if (remaining < 0) break;
    preview += point;
  }
  return { value: preview, truncated: true };
}
