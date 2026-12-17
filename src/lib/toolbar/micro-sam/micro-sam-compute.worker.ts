/// <reference lib="webworker" />
import {
  MicroSamComputeMessage,
  MicroSamComputeReply,
  resultTransferables,
  runMicroSamCompute,
} from './micro-sam-compute-ops';

/**
 * The micro-sam tool's CPU work off the main thread: outlining masks and label images,
 * and the classifiers' features, training and prediction (see `micro-sam-compute-ops`).
 * Stateless: the client terminates it to cancel a call, and starts another.
 *
 * Protocol: `{ id, op, ...args }` → `{ id, kind: 'progress', fraction }`* then
 * `{ id, kind: 'result', result }` | `{ id, kind: 'error', error }`. Calls run in order.
 */

const post = (reply: MicroSamComputeReply, transfer: ArrayBuffer[] = []) =>
  (self as unknown as Worker).postMessage(reply, transfer);

let queue: Promise<void> = Promise.resolve();

self.onmessage = (event: MessageEvent<MicroSamComputeMessage>) => {
  const msg = event.data;
  queue = queue.then(async () => {
    try {
      const result = await runMicroSamCompute(msg, (fraction) => post({ id: msg.id, kind: 'progress', fraction }));
      post({ id: msg.id, kind: 'result', result }, resultTransferables(result));
    } catch (err) {
      post({ id: msg.id, kind: 'error', error: (err as Error)?.message ?? String(err) });
    }
  });
};
