import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { type ErrorCode, type ExecuteInput, type Execution, Fault, failure, limits, messages, type Step, toolId } from './contracts.js';
import { type Access, dispatch } from './dispatch.js';
import { present } from './results.js';

const message = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('call'), payload: z.string().max(limits.arguments) }),
  z.strictObject({ type: z.literal('result'), payload: z.string().max(limits.guest) }),
  z.strictObject({ type: z.literal('error'), code: z.enum(messagesKeys()) })
]);

function messagesKeys() {
  return Object.keys(messages) as ErrorCode[];
}

const call = z.strictObject({ id: toolId, input: z.unknown() });

class Run {
  readonly #trace: Step[] = [];
  readonly #controller = new AbortController();
  readonly #access: Access;
  readonly #deadline: number;
  #active: string | undefined;

  constructor(access: Omit<Access, 'signal'>, timeoutMs: number) {
    this.#access = { ...access, signal: this.#controller.signal };
    this.#deadline = performance.now() + timeoutMs;
  }

  #fail(code: ErrorCode) {
    const current = this.#active;
    if (!current) return failure(code, this.#trace);
    const step = this.#trace.length + 1;
    const last = code === 'CAPABILITY_DENIED' ? { step, status: code } : { step, tool: current, status: code };
    return failure(code, [...this.#trace, last]);
  }

  async #handle(raw: unknown, worker: Worker): Promise<Execution | undefined> {
    if (this.#controller.signal.aborted) return;
    if (performance.now() >= this.#deadline) return this.#fail('TIMEOUT');
    const parsed = message.safeParse(raw);
    if (!parsed.success || this.#active) return this.#fail('EXECUTION_FAILED');
    const event = parsed.data;
    if (event.type === 'error') return this.#fail(event.code);
    if (event.type === 'result') {
      if (Buffer.byteLength(event.payload) > limits.guest) return this.#fail('RESULT_LIMIT');
      return { ok: true, ...present(JSON.parse(event.payload)), trace: [...this.#trace] };
    }
    if (this.#trace.length >= limits.calls) return this.#fail('CALL_LIMIT');
    if (Buffer.byteLength(event.payload) > limits.arguments) return this.#fail('INVALID_ARGUMENTS');
    const request = call.safeParse(JSON.parse(event.payload));
    if (!request.success) return this.#fail('INVALID_ARGUMENTS');
    const { id, input } = request.data;
    this.#active = id;
    const value = await dispatch(this.#access, id, input);
    if (this.#controller.signal.aborted) return;
    if (performance.now() >= this.#deadline) return this.#fail('TIMEOUT');
    this.#trace.push({ step: this.#trace.length + 1, tool: id, status: 'ok' });
    this.#active = undefined;
    worker.postMessage(JSON.stringify(value));
    return undefined;
  }

  async execute(code: string, signal?: AbortSignal): Promise<Execution> {
    const worker = new Worker(new URL('./sandbox.js', import.meta.url), {
      workerData: { code, timeoutMs: Math.max(1, this.#deadline - performance.now()) },
      env: {}, execArgv: [], stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 }
    });
    try {
      return await new Promise<Execution>(resolve => {
        const finish = (result: Execution) => {
          if (this.#controller.signal.aborted) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          this.#controller.abort();
          resolve(result);
        };
        const fail = (code: ErrorCode) => finish(this.#fail(code));
        const cancel = () => fail('CANCELLED');
        const timer = setTimeout(() => fail('TIMEOUT'), this.#deadline - performance.now());
        signal?.addEventListener('abort', cancel, { once: true });
        worker.once('error', () => fail('EXECUTION_FAILED'));
        worker.once('exit', () => fail('EXECUTION_FAILED'));
        worker.on('message', (raw: unknown) => {
          this.#handle(raw, worker).then(result => {
            if (result) finish(result);
          }).catch(error => fail(error instanceof Fault ? error.code : 'EXECUTION_FAILED'));
        });
      });
    } finally {
      await worker.terminate();
    }
  }
}

export async function run(
  access: Pick<Access, 'registry' | 'grants'>, input: ExecuteInput, signal?: AbortSignal
): Promise<Execution> {
  if (signal?.aborted) return failure('CANCELLED');
  const requested = new Set(input.capabilities);
  if (!input.code.trim() || requested.size !== input.capabilities.length) return failure('INVALID_REQUEST');
  for (const id of requested) {
    if (!access.grants.has(id) || !access.registry.binding(id)) return failure('CAPABILITY_DENIED');
  }
  const job = new Run({ ...access, requested }, input.timeoutMs ?? 2_000);
  try {
    return await job.execute(input.code, signal);
  } catch {
    return failure('EXECUTION_FAILED');
  }
}
