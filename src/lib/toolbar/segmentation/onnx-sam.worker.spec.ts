/**
 * The SAM worker's call queue: calls run one at a time, and `{type: 'cancel', target}`
 * stops the target (running: at its next checkpoint; queued: before it starts) with an
 * AbortError reply, leaving the worker serving the next call.
 */
jest.mock('onnxruntime-web', () => ({ env: { wasm: {} }, InferenceSession: { create: jest.fn() } }));
jest.mock('./sam2-engine', () => ({ Sam2Engine: { load: jest.fn() } }));

import { Sam2Engine } from './sam2-engine';

type Reply = { id: number; type: string; name?: string; error?: string };

describe('onnx-sam.worker queue', () => {
  const replies: Reply[] = [];
  let steps = 0;
  const engine = {
    params: {},
    hasAutoHead: true,
    embed: jest.fn(async () => ({ token: 1, geometry: { sx: 1 } })),
    // A long call: runs until cancelled, one checkpoint per step.
    autoSegment2d: jest.fn(async (_token: number, _params: unknown, checkpoint: () => Promise<void>) => {
      for (;;) {
        steps++;
        await checkpoint();
      }
    }),
  };
  const send = (msg: Record<string, unknown>) =>
    (self.onmessage as (ev: MessageEvent) => void)({ data: msg } as MessageEvent);
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const replyTo = (id: number) => replies.find((r) => r.id === id && r.type !== 'progress');

  beforeAll(async () => {
    (Sam2Engine.load as jest.Mock).mockResolvedValue(engine);
    (self as unknown as { postMessage: (m: Reply) => void }).postMessage = (m) => replies.push(m);
    await import('./onnx-sam.worker');
    send({ id: 1, type: 'load', sam2: {}, wasmPaths: '/' });
    await settle();
    expect(replyTo(1)?.type).toBe('loaded');
  });

  it('stops a running call at its next checkpoint and goes on with the queued one', async () => {
    send({ id: 2, type: 'auto-2d', token: 1, params: {} });
    send({ id: 3, type: 'embed', width: 1, height: 1, buffer: new ArrayBuffer(4) });
    await settle();
    expect(steps).toBeGreaterThan(0);
    expect(replyTo(3)).toBeUndefined(); // queued behind the running call
    send({ type: 'cancel', target: 2 });
    await settle();
    expect(replyTo(2)).toMatchObject({ type: 'error', name: 'AbortError' });
    expect(replyTo(3)).toMatchObject({ type: 'embedded', token: 1 });
  });

  it('skips a queued call cancelled before it starts', async () => {
    engine.embed.mockClear();
    send({ id: 4, type: 'auto-2d', token: 1, params: {} });
    send({ id: 5, type: 'embed', width: 1, height: 1, buffer: new ArrayBuffer(4) });
    send({ type: 'cancel', target: 5 });
    send({ type: 'cancel', target: 4 });
    await settle();
    expect(replyTo(4)).toMatchObject({ name: 'AbortError' });
    expect(replyTo(5)).toMatchObject({ name: 'AbortError' });
    expect(engine.embed).not.toHaveBeenCalled();
  });
});
