import { EmbeddingImage } from './features';
import { LoadedForest } from './forest-json';
import { MicroSamComputeClient, ownBuffer } from './micro-sam-compute';
import { resultTransferables, runMicroSamCompute } from './micro-sam-compute-ops';

const FRAME = { rect: { x: 100, y: 50, width: 20, height: 10 }, width: 10, height: 5 };

/** A fake worker that answers from runMicroSamCompute (or holds its replies). */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  terminated = false;
  hold = false;
  readonly posted: unknown[] = [];
  postMessage(msg: { id: number } & Record<string, unknown>): void {
    this.posted.push(msg);
    if (this.hold) return;
    void runMicroSamCompute(msg as never, (fraction) =>
      this.onmessage?.({ data: { id: msg.id, kind: 'progress', fraction } } as MessageEvent),
    ).then(
      (result) => this.onmessage?.({ data: { id: msg.id, kind: 'result', result } } as MessageEvent),
      (err) => this.onmessage?.({ data: { id: msg.id, kind: 'error', error: err.message } } as MessageEvent),
    );
  }
  terminate(): void {
    this.terminated = true;
  }
}

describe('micro-sam compute ops', () => {
  it('classMosaic traces tiles together: a class across their edge is one outline', async () => {
    // Two 2×2-cell tiles side by side: class 1 on the top row of both, class 2 below.
    const proba = Uint8Array.from([255, 0, 255, 0, 0, 255, 0, 255]);
    const tile = (x: number) => ({ proba, gh: 2, gw: 2, nClasses: 2, rect: { x, y: 0, width: 16, height: 16 } });
    const frame = { rect: { x: 0, y: 0, width: 32, height: 16 }, width: 32, height: 16 };
    const outlines = (await runMicroSamCompute({
      op: 'classMosaic',
      tiles: [tile(0), tile(16)],
      nClasses: 2,
      frame,
      minSize: 1,
    })) as { classIndex: number; xs: number[] }[];
    expect(outlines.map((o) => o.classIndex).sort()).toEqual([0, 1]);
    for (const o of outlines) expect(Math.max(...o.xs) - Math.min(...o.xs)).toBeGreaterThan(30);
  });

  it('outlines each slice of a label image in image coordinates, with the largest label', async () => {
    const labels = new Uint32Array(2 * 50);
    for (let y = 1; y < 4; y++) for (let x = 1; x < 4; x++) labels[y * 10 + x] = 3; // slice 0
    for (let y = 1; y < 4; y++) for (let x = 5; x < 9; x++) labels[50 + y * 10 + x] = 7; // slice 1
    const r = (await runMicroSamCompute({ op: 'labelOutlines', labels, depth: 2, frame: FRAME, minSize: 1 })) as {
      outlines: { z: number; label: number; xs: number[]; ys: number[] }[];
      maxLabel: number;
    };
    expect(r.maxLabel).toBe(7);
    expect(r.outlines.map((o) => [o.z, o.label])).toEqual([
      [0, 3],
      [1, 7],
    ]);
    // Frame pixel x ∈ [1, 4) → image x ∈ [102, 108) (2 image px per frame px, origin 100).
    expect(Math.min(...r.outlines[0].xs)).toBeGreaterThanOrEqual(101);
    expect(Math.max(...r.outlines[0].xs)).toBeLessThanOrEqual(109);
    expect(Math.min(...r.outlines[1].ys)).toBeGreaterThanOrEqual(51);
  });

  it('drops the objects larger than the maximum, and simplifies the outlines more with an epsilon', async () => {
    const labels = new Uint32Array(50);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) labels[y * 10 + x] = 1; // 15 px
    for (let y = 1; y < 4; y++) for (let x = 5; x < 8; x++) labels[y * 10 + x] = 2; // 9 px
    const run = (maxSize?: number, epsilon?: number) =>
      runMicroSamCompute({
        op: 'labelOutlines',
        labels,
        depth: 1,
        frame: FRAME,
        minSize: 1,
        maxSize,
        epsilon,
      }) as Promise<{
        outlines: { label: number; xs: number[] }[];
      }>;
    expect((await run()).outlines.map((o) => o.label)).toEqual([1, 2]);
    expect((await run(10)).outlines.map((o) => o.label)).toEqual([2]);
    expect((await run(0)).outlines).toHaveLength(2);
    const fine = (await run()).outlines[0].xs.length;
    expect((await run(undefined, 2)).outlines[0].xs.length).toBeLessThan(fine);
  });

  it('outlines a mask, or gives null for an empty one', async () => {
    const mask = new Uint8Array(50);
    expect(await runMicroSamCompute({ op: 'maskOutline', mask, frame: FRAME })).toBeNull();
    for (let y = 1; y < 4; y++) for (let x = 2; x < 6; x++) mask[y * 10 + x] = 1;
    const o = (await runMicroSamCompute({ op: 'maskOutline', mask, frame: FRAME })) as { xs: number[] };
    expect(o.xs.length).toBeGreaterThanOrEqual(4);
  });

  it('trains on object samples and predicts the classes of other objects', async () => {
    // Two channels on a 2×2 grid: the left half bright in channel 0, the right in channel 1.
    const image: EmbeddingImage = {
      data: Float32Array.from([1, 0, 1, 0, 0, 1, 0, 1]),
      channels: 2,
      gridHeight: 2,
      gridWidth: 2,
      imageWidth: 8,
      imageHeight: 8,
    };
    const sq = (x0: number, y0: number, s: number) => [
      [
        [x0, y0],
        [x0 + s, y0],
        [x0 + s, y0 + s],
        [x0, y0 + s],
      ],
    ];
    const left = [sq(0, 0, 3), sq(0, 4, 3)];
    const right = [sq(5, 0, 3), sq(5, 4, 3)];
    const describeAll = async (objects: number[][][][]) =>
      (await runMicroSamCompute({ op: 'objectFeatures', image, objects, areaScale: 4 })) as {
        features: Float32Array;
        dim: number;
      };
    const { features: X, dim } = await describeAll([...left, ...right]);
    expect(dim).toBe(3);
    expect(X[0]).toBe(36); // 3 × 3 pixels of 4 image pixels each
    const samples = { X, y: Int32Array.from([0, 0, 1, 1]), dim };
    const forest = await runMicroSamCompute({ op: 'train', samples, nClasses: 2 });
    const loaded = {
      task: 'object',
      model: 'm',
      features: { recipe: 'r', embedding: true, classical: [], dim: 3, pca: null },
      classes: [
        { id: 1, name: 'A', color: '#f00' },
        { id: 2, name: 'B', color: '#00f' },
      ],
      forest,
    } as unknown as LoadedForest;
    const p = (await runMicroSamCompute({
      op: 'objectPredict',
      features: (await describeAll([sq(0, 2, 3), sq(5, 2, 3)])).features,
      dim,
      forest: loaded,
    })) as { classIndex: Int32Array; confidence: Float64Array };
    expect(Array.from(p.classIndex)).toEqual([0, 1]);
    expect(p.confidence[0]).toBeGreaterThan(0.5);
  });

  it("lists the typed-array buffers of a result, a forest's included", () => {
    const a = new Float32Array(2);
    const t = new Int32Array(3);
    expect(resultTransferables({ X: a, y: [1, 2], trees: [{ feature: t }] })).toEqual([a.buffer, t.buffer]);
    expect(resultTransferables(null)).toEqual([]);
  });

  it('ownBuffer transfers only an array that covers its whole buffer', () => {
    const a = new Uint32Array(4);
    expect(ownBuffer(a)).toEqual([a.buffer]);
    expect(ownBuffer(a.subarray(1))).toEqual([]);
  });
});

describe('MicroSamComputeClient', () => {
  it('runs on the main thread where no worker exists', async () => {
    const client = new MicroSamComputeClient();
    expect(await client.run({ op: 'maskOutline', mask: new Uint8Array(50), frame: FRAME })).toBeNull();
  });

  it('runs in the worker, forwarding training progress', async () => {
    const worker = new FakeWorker();
    const client = new MicroSamComputeClient(() => worker as unknown as Worker);
    const progress: number[] = [];
    const forest = await client.run(
      {
        op: 'train',
        samples: { X: Float32Array.from([0, 0, 1, 1]), y: Int32Array.from([0, 0, 1, 1]), dim: 1 },
        nClasses: 2,
      },
      { onProgress: (f) => progress.push(f) },
    );
    expect(forest.trees.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(1);
    expect(worker.posted).toHaveLength(1);
  });

  it('a cancelled call rejects at once and the idle worker is terminated; the next call starts another', async () => {
    const workers: FakeWorker[] = [];
    const client = new MicroSamComputeClient(() => {
      const w = new FakeWorker();
      w.hold = workers.length === 0;
      workers.push(w);
      return w as unknown as Worker;
    });
    const abort = new AbortController();
    const run = client.run(
      { op: 'maskOutline', mask: new Uint8Array(50), frame: FRAME },
      { signal: abort.signal },
    );
    await Promise.resolve();
    await Promise.resolve();
    abort.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers[0].terminated).toBe(true);
    await expect(client.run({ op: 'maskOutline', mask: new Uint8Array(50), frame: FRAME })).resolves.toBeNull();
    expect(workers).toHaveLength(2);
  });

  it('keeps the worker while another call still waits on it', async () => {
    const worker = new FakeWorker();
    worker.hold = true;
    const client = new MicroSamComputeClient(() => worker as unknown as Worker);
    const abort = new AbortController();
    const a = client.run({ op: 'maskOutline', mask: new Uint8Array(50), frame: FRAME }, { signal: abort.signal });
    const b = client.run({ op: 'maskOutline', mask: new Uint8Array(50), frame: FRAME });
    await new Promise((r) => setTimeout(r, 0));
    abort.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.terminated).toBe(false);
    client.dispose();
    await expect(b).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.terminated).toBe(true);
  });

  it('a worker crash fails the waiting calls', async () => {
    const worker = new FakeWorker();
    worker.hold = true;
    const client = new MicroSamComputeClient(() => worker as unknown as Worker);
    const a = client.run({ op: 'maskOutline', mask: new Uint8Array(50), frame: FRAME });
    await new Promise((r) => setTimeout(r, 0));
    worker.onerror?.(new Event('error'));
    await expect(a).rejects.toThrow('compute worker failed');
  });
});
