import { once } from 'node:events';
import { type MessagePort, parentPort, workerData } from 'node:worker_threads';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle
} from 'quickjs-emscripten-core';
import { Fault, limits } from './contracts.js';

type Pending = { payload: string; reply: QuickJSDeferredPromise };
type Channel = { queue: Pending[]; fault?: Fault };

// Both the bootstrap and the async function constructor below run inside QuickJS.
// Guest code cannot access the host bridge directly, only the JSON call wrapper.
function program(code: string) {
  const body = JSON.stringify(`"use strict";\n${code}`);
  return `((run, parse, stringify, finite) => async bridge => {
    const call = async (id, input) => parse(await bridge(stringify({ id, input })));
    const result = await run(call);
    try {
      return stringify(result, (_, value) => {
        const type = typeof value;
        if (type === 'undefined' || type === 'function' || type === 'symbol' ||
            (type === 'number' && !finite(value))) throw new TypeError();
        return value;
      });
    } catch {
      return undefined;
    }
  })((async function() {}).constructor("call", ${body}), JSON.parse, JSON.stringify, Number.isFinite)`;
}

function makeBridge(vm: QuickJSContext, channel: Channel) {
  return vm.newFunction('bridge', payload => {
    // Keep violations outside the guest's promise chain. Catching a rejected
    // guest promise cannot restore authority or allow a partial batch to run.
    if (channel.fault) return vm.undefined;
    if (channel.queue.length >= limits.calls) {
      channel.fault = new Fault('CALL_LIMIT');
      return vm.undefined;
    }
    const text = payload && vm.typeof(payload) === 'string' ? vm.getString(payload) : '';
    if (!text || Buffer.byteLength(text) > limits.arguments) {
      channel.fault = new Fault('INVALID_ARGUMENTS');
      return vm.undefined;
    }
    const reply = vm.newPromise();
    channel.queue.push({ payload: text, reply });
    return reply.handle;
  });
}

function start(vm: QuickJSContext, code: string, channel: Channel) {
  const compiled = vm.evalCode(program(code), 'guest.js', { type: 'global' });
  if (compiled.error) {
    compiled.error.dispose();
    throw new Fault('INVALID_CODE');
  }
  const bridge = makeBridge(vm, channel);
  try {
    const task = vm.callFunction(compiled.value, vm.undefined, bridge);
    if (!task.error) return task.value;
    task.error.dispose();
    throw new Fault('EXECUTION_FAILED');
  } finally {
    bridge.dispose();
    compiled.value.dispose();
  }
}

function settled(vm: QuickJSContext, task: QuickJSHandle, pending: number): string | undefined {
  const state = vm.getPromiseState(task);
  if (state.type === 'pending') return undefined;
  if (state.type === 'rejected') {
    state.error.dispose();
    throw new Fault('EXECUTION_FAILED');
  }
  return state.value.consume(value => {
    if (pending) throw new Fault('UNAWAITED_CALL');
    if (vm.typeof(value) !== 'string') throw new Fault('INVALID_RESULT');
    const result = vm.getString(value);
    if (Buffer.byteLength(result) > limits.guest) throw new Fault('RESULT_LIMIT');
    return result;
  });
}

async function pump(vm: QuickJSContext, port: MessagePort, task: QuickJSHandle, channel: Channel) {
  for (;;) {
    const jobs = vm.runtime.executePendingJobs(64);
    if (jobs.error) {
      jobs.error.dispose();
      throw new Fault('EXECUTION_FAILED');
    }
    if (channel.fault) throw channel.fault;
    if (vm.runtime.hasPendingJob()) continue;
    const result = settled(vm, task, channel.queue.length);
    if (result !== undefined) return result;
    const next = channel.queue[0];
    if (!next) throw new Fault('STALLED');
    port.postMessage({ type: 'call', payload: next.payload });
    const [response] = await once(port, 'message');
    if (typeof response !== 'string') throw new Fault('TOOL_FAILED');
    vm.newString(response).consume(value => next.reply.resolve(value));
    channel.queue.shift();
  }
}

async function run(port: MessagePort, code: string, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  const quickjs = await newQuickJSWASMModuleFromVariant(import('@jitl/quickjs-wasmfile-release-sync'));
  const runtime = quickjs.newRuntime({
    memoryLimitBytes: 8 * 1024 * 1024,
    maxStackSizeBytes: 256 * 1024,
    interruptHandler: () => performance.now() >= deadline
  });
  const vm = runtime.newContext();
  const channel: Channel = { queue: [] };
  let task: QuickJSHandle | undefined;
  try {
    task = start(vm, code, channel);
    return await pump(vm, port, task, channel);
  } finally {
    task?.dispose();
    for (const { reply } of channel.queue) reply.dispose();
    vm.dispose();
    runtime.dispose();
  }
}

export async function serve(port: MessagePort, input: { code: string; timeoutMs: number }) {
  try {
    const payload = await run(port, input.code, input.timeoutMs);
    port.postMessage({ type: 'result', payload });
  } catch (error) {
    port.postMessage({ type: 'error', code: error instanceof Fault ? error.code : 'EXECUTION_FAILED' });
  }
}

if (parentPort) await serve(parentPort, workerData);
