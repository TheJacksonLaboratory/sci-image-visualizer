import {
  MicroSamComputeReply,
  MicroSamComputeRequest,
  MicroSamComputeResults,
  runMicroSamCompute,
} from './micro-sam-compute-ops';

/** Makes the worker; may be async, as the default one is (it imports the factory on demand). */
export type MicroSamComputeWorkerFactory = () => Worker | Promise<Worker>;

/** Per-call options of {@link MicroSamComputeClient.run}. */
export interface MicroSamComputeCallOptions {
  /** Cancels the call: it rejects with an `AbortError` at once. */
  signal?: AbortSignal;
  /** Training progress, 0..1. */
  onProgress?: (fraction: number) => void;
  /** Buffers of the request to hand over instead of copying (the caller is done with them). */
  transfer?: ArrayBuffer[];
}

interface Pending {
  request: MicroSamComputeRequest;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onProgress?: (fraction: number) => void;
  detach: () => void;
}

function abortError(): DOMException {
  return new DOMException('Cancelled', 'AbortError');
}

/**
 * Runs the micro-sam tool's CPU work ({@link runMicroSamCompute}) in
 * `micro-sam-compute.worker`, so outlining hundreds of objects or training a forest
 * never holds the page. Where no worker can start (jsdom, a failed start) the work runs
 * here, yielding only between training trees.
 *
 * A cancelled call rejects at once. The worker runs the calls one at a time and cannot
 * be interrupted, so once no call is left waiting it is terminated, stopping the
 * abandoned work; the next call starts a fresh one.
 */
export class MicroSamComputeClient {
  private worker: Worker | null = null;
  private starting: Promise<Worker | null> | null = null;
  private unavailable = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  /** `factory`: without one, the real worker (or none where `Worker` does not exist). */
  constructor(private readonly factory?: MicroSamComputeWorkerFactory) {}

  async run<R extends MicroSamComputeRequest>(
    request: R,
    opts: MicroSamComputeCallOptions = {},
  ): Promise<MicroSamComputeResults[R['op']]> {
    const { signal } = opts;
    signal?.throwIfAborted();
    const worker = await this.ensureWorker();
    signal?.throwIfAborted();
    if (!worker) return this.runHere(request, opts) as Promise<MicroSamComputeResults[R['op']]>;
    return this.post(worker, request, opts) as Promise<MicroSamComputeResults[R['op']]>;
  }

  /** Terminate the worker; calls still waiting reject with an `AbortError`. */
  dispose(): void {
    const calls = [...this.pending.values()];
    this.pending.clear();
    this.stopWorker();
    for (const c of calls) {
      c.detach();
      c.reject(abortError());
    }
  }

  private async runHere(request: MicroSamComputeRequest, opts: MicroSamComputeCallOptions): Promise<unknown> {
    const result = await runMicroSamCompute(request, async (f) => {
      opts.onProgress?.(f);
      await new Promise<void>((r) => setTimeout(r, 0));
      opts.signal?.throwIfAborted();
    });
    opts.signal?.throwIfAborted();
    return result;
  }

  private post(
    worker: Worker,
    request: MicroSamComputeRequest,
    opts: MicroSamComputeCallOptions,
  ): Promise<unknown> {
    const id = this.nextId++;
    const { signal } = opts;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        reject(abortError());
        if (this.pending.size === 0) this.stopWorker();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        request,
        resolve,
        reject,
        onProgress: opts.onProgress,
        detach: () => signal?.removeEventListener('abort', onAbort),
      });
      worker.postMessage({ ...request, id }, opts.transfer ?? []);
    });
  }

  private ensureWorker(): Promise<Worker | null> {
    if (this.worker) return Promise.resolve(this.worker);
    if (this.unavailable || (!this.factory && typeof Worker === 'undefined')) return Promise.resolve(null);
    if (!this.starting) {
      const starting = this.startWorker();
      this.starting = starting;
      void starting.then(() => {
        if (this.starting === starting) this.starting = null;
      });
    }
    return this.starting;
  }

  private async startWorker(): Promise<Worker | null> {
    try {
      const made = this.factory
        ? this.factory()
        : import('./micro-sam-compute-worker').then((m) => m.createMicroSamComputeWorker());
      const worker = made instanceof Promise ? await made : made;
      worker.onmessage = (event: MessageEvent<MicroSamComputeReply>) => this.onReply(event.data);
      worker.onerror = (event: Event) => {
        event.preventDefault?.();
        this.onCrash(worker);
      };
      this.worker = worker;
      return worker;
    } catch (err) {
      console.warn('[micro-sam] compute worker unavailable; computing on the main thread', err);
      this.unavailable = true;
      return null;
    }
  }

  private onReply(reply: MicroSamComputeReply): void {
    const call = this.pending.get(reply.id);
    if (!call) return; // cancelled while it ran
    if (reply.kind === 'progress') {
      call.onProgress?.(reply.fraction);
      return;
    }
    this.pending.delete(reply.id);
    call.detach();
    if (reply.kind === 'result') call.resolve(reply.result);
    else call.reject(new Error(reply.error));
  }

  /** The worker died: the calls waiting on it fail, and the next call starts another. */
  private onCrash(worker: Worker): void {
    if (worker !== this.worker) return;
    this.stopWorker();
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const c of calls) {
      c.detach();
      c.reject(new Error('The micro-sam compute worker failed.'));
    }
  }

  private stopWorker(): void {
    this.worker?.terminate();
    this.worker = null;
  }
}

/** The buffer of `a` when `a` covers all of it (so it can be transferred), else none. */
export function ownBuffer(a: ArrayBufferView): ArrayBuffer[] {
  return a.buffer instanceof ArrayBuffer && a.byteOffset === 0 && a.byteLength === a.buffer.byteLength
    ? [a.buffer]
    : [];
}
