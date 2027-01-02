import { z } from 'zod';

export const limits = {
  code: 16_384, tools: 8, calls: 8, executions: 4, timeoutMs: 5_000,
  arguments: 16_384, adapter: 65_536, guest: 262_144, value: 4_096
} as const;

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export const messages = {
  INVALID_REQUEST: 'Check required fields, bounds and capability IDs.',
  UNKNOWN_TOOL: 'Only search and execute are available.',
  CAPABILITY_DENIED: 'A call requires an available tool and its exact capability ID.',
  INVALID_ARGUMENTS: 'Arguments must match the discovered signature.',
  TOOL_FAILED: 'The adapter failed.',
  INVALID_CODE: 'Expected a JavaScript async function body.',
  EXECUTION_FAILED: 'Guest execution failed.',
  INVALID_RESULT: 'Return a JSON value.',
  RESULT_LIMIT: 'Intermediate result exceeds the gateway budget.',
  CALL_LIMIT: 'Too many calls in this execution.',
  UNAWAITED_CALL: 'Await all tool calls before returning.',
  STALLED: 'The program is waiting with no pending work.',
  TIMEOUT: 'Execution exceeded its deadline.',
  CANCELLED: 'Execution was cancelled.',
  BUSY: 'The gateway is at its execution limit.'
} as const;

export type ErrorCode = keyof typeof messages;
export type Step = Readonly<{ step: number; tool?: string; status: 'ok' | ErrorCode }>;
export type Failure = {
  ok: false;
  error: { code: ErrorCode; message: string };
  trace: readonly Step[];
};
export type Execution = Failure | {
  ok: true;
  value: Json;
  truncated: boolean;
  trace: readonly Step[];
};

export class Fault extends Error {
  constructor(readonly code: ErrorCode) {
    super(messages[code]);
  }
}

export function failure(code: ErrorCode, trace: readonly Step[] = []): Failure {
  return { ok: false, error: { code, message: messages[code] }, trace: [...trace] };
}

export const toolId = z.string().regex(/^[a-z][a-z0-9_-]{0,47}\.[a-z][a-z0-9_-]{0,47}$/);
export const searchInput = z.strictObject({
  domain: z.string().trim().min(1).max(48).optional(),
  intent: z.string().trim().min(1).max(256),
  limit: z.int().min(1).max(10).optional()
});
export const executeInput = z.strictObject({
  code: z.string().min(1).max(limits.code),
  capabilities: z.array(toolId).max(limits.tools),
  timeoutMs: z.int().min(1).max(limits.timeoutMs).optional()
});
export type SearchInput = z.infer<typeof searchInput>;
export type ExecuteInput = Readonly<Omit<z.infer<typeof executeInput>, 'capabilities'> & {
  capabilities: readonly string[];
}>;
