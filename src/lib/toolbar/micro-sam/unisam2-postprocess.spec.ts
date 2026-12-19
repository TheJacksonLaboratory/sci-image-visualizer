import {
  AUTO_SEGMENT_DEFAULTS,
  autoSegmentDefaults,
  flowDensity,
  flowInstanceSegmentation,
  flowInstanceSegmentationAsync,
  gaussianSmooth,
  heightMap,
  labelComponents,
  removeSmall,
  watershed,
  type FlowFields,
} from './unisam2-postprocess';

/**
 * Synthetic head output: discs (centre, radius) whose foreground probability falls from 1
 * at the centre to 0.55 at the rim (so touching discs meet on a ridge of the height map,
 * as real predictions do), and directed distances from the centre to each pixel,
 * normalised (micro-sam's flow is −distance; the magnitude grows towards the boundary).
 */
function discs(H: number, W: number, objs: { cy: number; cx: number; r: number }[], Z = 1): FlowFields {
  const n = Z * H * W;
  const fg = new Float32Array(n);
  const dz = new Float32Array(n);
  const dy = new Float32Array(n);
  const dx = new Float32Array(n);
  for (let z = 0; z < Z; z++) {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = z * H * W + y * W + x;
        for (const o of objs) {
          const ry = y - o.cy;
          const rx = x - o.cx;
          const rho2 = (ry * ry + rx * rx) / (o.r * o.r);
          if (rho2 <= 1) {
            fg[i] = 1 - 0.45 * rho2;
            dy[i] = ry / o.r;
            dx[i] = rx / o.r;
          }
        }
      }
    }
  }
  return { shape: [Z, H, W], foreground: fg, distances: Z > 1 ? [dz, dy, dx] : [dz, dy, dx] };
}

const PARAMS = {
  foregroundThreshold: 0.5,
  densityThreshold: 5,
  minSize: 10,
  sigma: 0.5,
  nIter: 50,
  dt: 1,
  foregroundWeight: 0.9,
};

describe('unisam2-postprocess', () => {
  it('ships micro-sam’s per-model defaults for the six models, 2-D and 3-D', () => {
    expect(Object.keys(AUTO_SEGMENT_DEFAULTS)).toHaveLength(6);
    expect(autoSegmentDefaults('hvit_l_cells', '2d')).toEqual({
      foregroundThreshold: 0.5,
      densityThreshold: 40,
      minSize: 25,
      sigma: 0.15,
      nIter: 800,
      dt: 2,
      foregroundWeight: 0.9,
    });
    expect(autoSegmentDefaults('hvit_s_em_mito', '3d').minSize).toBe(1000);
    // Unknown model: hvit_t_cells' defaults (a copy).
    const d = autoSegmentDefaults(undefined, '2d');
    d.minSize = 1;
    expect(autoSegmentDefaults(undefined, '2d').minSize).toBe(50);
  });

  it('flowDensity piles each disc’s particles up at its centre', () => {
    const f = discs(21, 21, [{ cy: 10, cx: 10, r: 6 }]);
    const mask = new Uint8Array(f.foreground.length).map((_, i) => (f.foreground[i] > 0.5 ? 1 : 0));
    const d = flowDensity([f.distances[1], f.distances[2]], mask, f.shape, 50, 1);
    let total = 0;
    for (const v of d) total += v;
    expect(total).toBe(mask.reduce((a, b) => a + b, 0)); // one count per particle
    // Most of them end within a pixel of the centre.
    let near = 0;
    for (let y = 9; y <= 11; y++) for (let x = 9; x <= 11; x++) near += d[y * 21 + x];
    expect(near / total).toBeGreaterThan(0.8);
  });

  it('segments two touching discs as two objects', () => {
    const f = discs(30, 50, [
      { cy: 15, cx: 15, r: 10 },
      { cy: 15, cx: 34, r: 10 },
    ]);
    const seg = flowInstanceSegmentation(f, PARAMS);
    const ids = new Set(Array.from(seg).filter((v) => v > 0));
    expect(ids.size).toBe(2);
    expect(seg[15 * 50 + 15]).not.toBe(seg[15 * 50 + 34]);
    expect(seg[0]).toBe(0);
    // Every foreground pixel is labelled.
    for (let i = 0; i < seg.length; i++) if (f.foreground[i] > 0.5) expect(seg[i]).toBeGreaterThan(0);
  });

  it('drops objects under minSize and floods them from their neighbours', () => {
    const f = discs(30, 50, [
      { cy: 15, cx: 15, r: 10 },
      { cy: 15, cx: 40, r: 2 },
    ]);
    const seg = flowInstanceSegmentation(f, { ...PARAMS, minSize: 30, densityThreshold: 3 });
    expect(new Set(Array.from(seg).filter((v) => v > 0)).size).toBe(1);
    expect(seg[15 * 50 + 40]).toBe(0); // isolated: nothing floods it
  });

  it('segments a 3-D volume (two stacked columns)', () => {
    const f = discs(
      20,
      40,
      [
        { cy: 10, cx: 10, r: 7 },
        { cy: 10, cx: 29, r: 7 },
      ],
      3,
    );
    const seg = flowInstanceSegmentation(f, { ...PARAMS, densityThreshold: 3, minSize: 20 });
    const ids = new Set(Array.from(seg).filter((v) => v > 0));
    expect(ids.size).toBe(2);
    // The same object across slices.
    expect(seg[0 * 800 + 10 * 40 + 10]).toBe(seg[2 * 800 + 10 * 40 + 10]);
  });

  it('the async version gives the same labels and stops at a checkpoint once cancelled', async () => {
    const f = discs(30, 50, [
      { cy: 15, cx: 15, r: 10 },
      { cy: 15, cx: 38, r: 9 },
    ]);
    const params = { ...PARAMS, densityThreshold: 3 };
    let steps = 0;
    const seg = await flowInstanceSegmentationAsync(f, params, async () => {
      steps++;
    });
    expect(Array.from(seg)).toEqual(Array.from(flowInstanceSegmentation(f, params)));
    expect(steps).toBeGreaterThan(3);
    let n = 0;
    const cancelled = flowInstanceSegmentationAsync(f, params, async () => {
      if (++n === 2) throw new DOMException('Cancelled', 'AbortError');
    });
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('gaussianSmooth preserves the sum away from the borders and mirrors at them', () => {
    const d = new Float32Array(11);
    d[5] = 1;
    gaussianSmooth(d, [1, 1, 11], 1);
    expect(d.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    expect(d[4]).toBeCloseTo(d[6], 6);
    const e = new Float32Array(5).fill(2);
    gaussianSmooth(e, [1, 1, 5], 2);
    for (const v of e) expect(v).toBeCloseTo(2, 5);
  });

  it('labelComponents uses full connectivity', () => {
    // A diagonal is one component (8-connectivity).
    const m = Uint8Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(Array.from(labelComponents(m, [1, 3, 3]))).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const two = Uint8Array.from([1, 0, 1]);
    expect(Array.from(labelComponents(two, [1, 1, 3]))).toEqual([1, 0, 2]);
  });

  it('watershed floods the lower basin first and stops at the mask', () => {
    // Heights: two basins separated by a ridge at x = 2.
    const h = Float32Array.from([0, 1, 5, 1, 0]);
    const markers = Uint32Array.from([1, 0, 0, 0, 2]);
    const mask = Uint8Array.from([1, 1, 1, 1, 1]);
    const out = watershed(h, markers, mask, [1, 1, 5]);
    expect(out[1]).toBe(1);
    expect(out[3]).toBe(2);
    expect(out[2]).toBeGreaterThan(0);
    const masked = watershed(h, markers, Uint8Array.from([1, 1, 0, 1, 1]), [1, 1, 5]);
    expect(masked[2]).toBe(0);
  });

  it('removeSmall and heightMap', () => {
    expect(Array.from(removeSmall(Uint32Array.from([1, 1, 2, 0]), 2))).toEqual([1, 1, 0, 0]);
    const h = heightMap(Float32Array.from([1, 0]), [Float32Array.from([0, 1])], 2, 0.5);
    // fg = 1, d = 0 → 0.5·0 + 0.5·1; fg = 0, d = max → 0.5·1 + 0.5·0.
    expect(h[0]).toBeCloseTo(0.5, 5);
    expect(h[1]).toBeCloseTo(0.5, 5);
  });
});
