import type { SamAutoSegmentParams } from '../../contracts/sam.contract';

/**
 * Instance segmentation from the UniSAM2 head's outputs, in plain TypeScript: a
 * port of micro-sam 2.0.2's `flow_instance_segmentation` ("sparse" mode), which
 * follows each foreground pixel's predicted flow to its object's centre, seeds the
 * objects where the particles pile up, and floods them by a marker watershed.
 *
 * DOM-free, so the SAM worker runs it next to the head (and the specs in jsdom).
 * Works on 2-D images (`[H, W]`) and 3-D volumes (`[Z, H, W]`).
 */

/** micro-sam's post-processing parameters (its `DEFAULT_POSTPROCESSING` keys). */
export type AutoSegmentParams = SamAutoSegmentParams;

/** The head's outputs on the image grid: foreground and the directed distances, one array per channel. */
export interface FlowFields {
  /** `[Z, H, W]` (Z = 1 for 2-D). */
  shape: [number, number, number];
  /** Foreground probability (sigmoid applied). */
  foreground: Float32Array;
  /** Directed distances, one array per spatial axis in (z,) y, x order: 2 for 2-D, 3 for 3-D. */
  distances: Float32Array[];
}

/** micro-sam's per-model defaults (ONNX-CONTRACT §5; also in each repo's constants.json). */
export const AUTO_SEGMENT_DEFAULTS: Record<string, { '2d': AutoSegmentParams; '3d': AutoSegmentParams }> = {
  hvit_t_cells: {
    '2d': p(0.5, 30, 50, 0.5, 50, 1.0, 0.9),
    '3d': p(0.5, 80, 500, 0.5, 50, 1.0, 0.9),
  },
  hvit_s_cells: {
    '2d': p(0.6, 20, 25, 0.5, 50, 1.0, 0.75),
    '3d': p(0.5, 100, 200, 0.5, 50, 1.0, 0.65),
  },
  hvit_b_cells: {
    '2d': p(0.4, 60, 50, 0.15, 100, 1.0, 0.65),
    '3d': p(0.5, 80, 200, 0.5, 50, 1.0, 0.9),
  },
  hvit_l_cells: {
    '2d': p(0.5, 40, 25, 0.15, 800, 2.0, 0.9),
    '3d': p(0.5, 80, 500, 0.5, 50, 1.0, 0.9),
  },
  hvit_s_em_mito: {
    '2d': p(0.3, 60, 500, 1.0, 100, 2.0, 0.5),
    '3d': p(0.3, 80, 1000, 0.09, 50, 0.5, 0.0),
  },
  hvit_s_em_nuclei: {
    '2d': p(0.4, 20, 200, 1.0, 50, 1.0, 1.0),
    '3d': p(0.3, 80, 2000, 0.5, 50, 1.0, 0.65),
  },
};

function p(
  foregroundThreshold: number,
  densityThreshold: number,
  minSize: number,
  sigma: number,
  nIter: number,
  dt: number,
  foregroundWeight: number,
): AutoSegmentParams {
  return { foregroundThreshold, densityThreshold, minSize, sigma, nIter, dt, foregroundWeight };
}

/** The defaults of a micro-sam model (hvit_t_cells' when the model has none). */
export function autoSegmentDefaults(microSamId: string | undefined, dims: '2d' | '3d'): AutoSegmentParams {
  const d = AUTO_SEGMENT_DEFAULTS[microSamId ?? ''] ?? AUTO_SEGMENT_DEFAULTS['hvit_t_cells'];
  return { ...d[dims] };
}

/** Instance labels (0 = background, ids not renumbered) from the head's flow fields. */
export function flowInstanceSegmentation(f: FlowFields, params: AutoSegmentParams): Uint32Array {
  return runSteps(flowSteps(f, params));
}

/**
 * {@link flowInstanceSegmentation}, awaiting `checkpoint` between its phases and every
 * {@link STEP_VOXELS} voxels of the flow following: a worker stays responsive to a cancel
 * (the checkpoint throws to stop). Same result.
 */
export async function flowInstanceSegmentationAsync(
  f: FlowFields,
  params: AutoSegmentParams,
  checkpoint: () => Promise<void>,
): Promise<Uint32Array> {
  const steps = flowSteps(f, params);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
    await checkpoint();
  }
}

/** Voxels of flow following between two checkpoints of the async post-processing. */
export const STEP_VOXELS = 1 << 18;

/** Run a step generator to its end, synchronously. */
function runSteps<T>(steps: Generator<void, T>): T {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** The post-processing as steps: it yields between phases and inside the flow following. */
function* flowSteps(f: FlowFields, params: AutoSegmentParams): Generator<void, Uint32Array> {
  const [Z, H, W] = f.shape;
  const n = Z * H * W;
  const fgMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) fgMask[i] = f.foreground[i] > params.foregroundThreshold ? 1 : 0;

  // 2-D drops the z distance: the flows are in (z,) y, x order.
  const flows = f.distances.slice(f.distances.length - (Z > 1 ? 3 : 2));
  const density = yield* flowDensitySteps(flows, fgMask, f.shape, params.nIter, params.dt);
  yield;
  for (let i = 0; i < n; i++) if (!fgMask[i]) density[i] = 0;
  gaussianSmooth(density, f.shape, params.sigma);
  for (let i = 0; i < n; i++) if (!fgMask[i]) density[i] = 0;
  yield;

  const seedMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) seedMask[i] = density[i] > params.densityThreshold ? 1 : 0;
  const seeds = labelComponents(seedMask, f.shape);
  yield;

  const height = heightMap(f.foreground, flows, n, params.foregroundWeight);
  yield;
  let seg = watershed(height, seeds, fgMask, f.shape);
  if (params.minSize > 0) {
    yield;
    seg = removeSmall(seg, params.minSize);
    yield;
    seg = watershed(height, seg, fgMask, f.shape);
  }
  return seg;
}

// ── flow density ─────────────────────────────────────────────────────────────

/**
 * Follow the flow (−distance) from every foreground pixel and count where the
 * particles stop (bioimage-cpp `compute_flow_density`: RK2, tolerance 0.005,
 * restricted to the mask).
 */
export function flowDensity(
  distances: Float32Array[],
  fgMask: Uint8Array,
  shape: [number, number, number],
  nIter: number,
  dt: number,
): Float32Array {
  return runSteps(flowDensitySteps(distances, fgMask, shape, nIter, dt));
}

/** {@link flowDensity} as steps: it yields every {@link STEP_VOXELS} voxels. */
function* flowDensitySteps(
  distances: Float32Array[],
  fgMask: Uint8Array,
  shape: [number, number, number],
  nIter: number,
  dt: number,
): Generator<void, Float32Array> {
  const [Z, H, W] = shape;
  const is3d = Z > 1;
  const dims = is3d ? [Z, H, W] : [H, W];
  const nd = dims.length;
  const n = Z * H * W;
  const density = new Float32Array(n);
  const p = new Float64Array(nd);
  const q = new Float64Array(nd);
  const v = new Float64Array(nd);
  const mid = new Float64Array(nd);
  const strides = is3d ? [H * W, W, 1] : [W, 1];

  const i0 = new Int32Array(nd);
  const i1 = new Int32Array(nd);
  const fr = new Float64Array(nd);
  const sample = (pos: Float64Array, out: Float64Array): void => {
    // Multilinear interpolation of −distance at `pos` (inside the grid).
    for (let a = 0; a < nd; a++) {
      const f0 = Math.floor(pos[a]);
      i0[a] = Math.min(Math.max(f0, 0), dims[a] - 1);
      i1[a] = Math.min(i0[a] + 1, dims[a] - 1);
      fr[a] = pos[a] - i0[a];
    }
    for (let a = 0; a < nd; a++) out[a] = 0;
    const corners = 1 << nd;
    for (let c = 0; c < corners; c++) {
      let w = 1;
      let idx = 0;
      for (let a = 0; a < nd; a++) {
        const hi = (c >> (nd - 1 - a)) & 1;
        w *= hi ? fr[a] : 1 - fr[a];
        idx += (hi ? i1[a] : i0[a]) * strides[a];
      }
      if (w === 0) continue;
      for (let a = 0; a < nd; a++) out[a] -= w * distances[a][idx];
    }
  };
  const roundIdx = (pos: Float64Array): number => {
    let idx = 0;
    for (let a = 0; a < nd; a++) {
      const c = Math.min(Math.max(pos[a], 0), dims[a] - 1);
      idx += Math.floor(c + 0.5) * strides[a];
    }
    return idx;
  };

  for (let i = 0; i < n; i++) {
    if (i > 0 && i % STEP_VOXELS === 0) yield;
    if (!fgMask[i]) continue;
    // Start at the pixel's integer coordinate.
    let rem = i;
    for (let a = 0; a < nd; a++) {
      p[a] = Math.floor(rem / strides[a]);
      rem -= p[a] * strides[a];
    }
    for (let it = 0; it < nIter; it++) {
      sample(p, v);
      for (let a = 0; a < nd; a++) mid[a] = Math.min(Math.max(p[a] + 0.5 * dt * v[a], 0), dims[a] - 1);
      sample(mid, v);
      let maxStep = 0;
      for (let a = 0; a < nd; a++) maxStep = Math.max(maxStep, Math.abs(dt * v[a]));
      if (maxStep < 0.005) break;
      let inside = true;
      for (let a = 0; a < nd; a++) {
        q[a] = p[a] + dt * v[a];
        if (q[a] < 0 || q[a] > dims[a] - 1) inside = false;
      }
      if (!inside || !fgMask[roundIdx(q)]) break;
      for (let a = 0; a < nd; a++) p[a] = q[a];
    }
    density[roundIdx(p)] += 1;
  }
  return density;
}

// ── smoothing ────────────────────────────────────────────────────────────────

/**
 * In-place separable Gaussian (radius max(1, ⌈3σ⌉), taps normalised to 1, scipy
 * "mirror" border: reflected about the edge pixel, which is not repeated). 2-D
 * images are smoothed in-plane only.
 */
export function gaussianSmooth(data: Float32Array, shape: [number, number, number], sigma: number): void {
  if (!(sigma > 0)) return;
  const radius = Math.max(1, Math.ceil(3 * sigma));
  const taps = new Float64Array(2 * radius + 1);
  let total = 0;
  for (let k = -radius; k <= radius; k++) {
    const w = Math.exp((-k * k) / (2 * sigma * sigma));
    taps[k + radius] = w;
    total += w;
  }
  for (let k = 0; k < taps.length; k++) taps[k] /= total;
  const [Z, H, W] = shape;
  const axes: { len: number; stride: number; count: number; base: (j: number) => number }[] = [
    { len: W, stride: 1, count: Z * H, base: (j) => j * W },
    { len: H, stride: W, count: Z * W, base: (j) => Math.floor(j / W) * H * W + (j % W) },
  ];
  if (Z > 1) axes.push({ len: Z, stride: H * W, count: H * W, base: (j) => j });
  const line = new Float64Array(Math.max(W, H, Z));
  for (const ax of axes) {
    if (ax.len < 2) continue;
    for (let j = 0; j < ax.count; j++) {
      const b = ax.base(j);
      for (let i = 0; i < ax.len; i++) line[i] = data[b + i * ax.stride];
      for (let i = 0; i < ax.len; i++) {
        let s = 0;
        for (let k = -radius; k <= radius; k++) s += taps[k + radius] * line[mirror(i + k, ax.len)];
        data[b + i * ax.stride] = s;
      }
    }
  }
}

/** scipy "mirror": … 2 1 | 0 1 2 … n-1 | n-2 n-3 … */
function mirror(i: number, n: number): number {
  if (n === 1) return 0;
  const period = 2 * (n - 1);
  let k = i % period;
  if (k < 0) k += period;
  return k < n ? k : period - k;
}

// ── labelling ────────────────────────────────────────────────────────────────

/**
 * Connected components of a 0/1 mask, ids from 1: full connectivity (8 in 2-D, 26 in 3-D), or
 * with `axis` only the axis-aligned neighbours (4 in 2-D, 6 in 3-D).
 */
export function labelComponents(
  mask: Uint8Array,
  shape: [number, number, number],
  connectivity: 'full' | 'axis' = 'full',
): Uint32Array {
  const axisOnly = connectivity === 'axis';
  const [Z, H, W] = shape;
  const n = Z * H * W;
  const out = new Uint32Array(n);
  const queue = new Int32Array(n);
  let next = 0;
  for (let s = 0; s < n; s++) {
    if (!mask[s] || out[s]) continue;
    const id = ++next;
    let head = 0;
    let tail = 0;
    queue[tail++] = s;
    out[s] = id;
    while (head < tail) {
      const i = queue[head++];
      const z = Math.floor(i / (H * W));
      const y = Math.floor((i % (H * W)) / W);
      const x = i % W;
      for (let dz = -1; dz <= 1; dz++) {
        const zz = z + dz;
        if (zz < 0 || zz >= Z) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= W) continue;
            if (axisOnly && Math.abs(dx) + Math.abs(dy) + Math.abs(dz) > 1) continue;
            const j = zz * H * W + yy * W + xx;
            if (mask[j] && !out[j]) {
              out[j] = id;
              queue[tail++] = j;
            }
          }
        }
      }
    }
  }
  return out;
}

/** Set ids with fewer than `minSize` pixels to 0. */
export function removeSmall(labels: Uint32Array, minSize: number): Uint32Array {
  const counts = new Map<number, number>();
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i];
    if (l) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  const out = new Uint32Array(labels.length);
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i];
    out[i] = l && (counts.get(l) as number) >= minSize ? l : 0;
  }
  return out;
}

// ── watershed ────────────────────────────────────────────────────────────────

/** `h = fw·(1 − clip(fg, 0, 1)) + (1 − fw)·normalised inverted distance magnitude`. */
export function heightMap(
  foreground: Float32Array,
  distances: Float32Array[],
  n: number,
  fw: number,
): Float32Array {
  const d = new Float32Array(n);
  let max = -Infinity;
  let min = Infinity;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const ch of distances) s += ch[i] * ch[i];
    const v = Math.sqrt(s);
    d[i] = v;
    if (v > max) max = v;
    if (v < min) min = v;
  }
  const span = max - min + 1e-9; // = max(max(d) − d) + 1e-9
  const h = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const fg = Math.min(1, Math.max(0, foreground[i]));
    h[i] = fw * (1 - fg) + (1 - fw) * ((max - d[i]) / span);
  }
  return h;
}

/**
 * Marker watershed restricted to `mask`, 4-connectivity (6 in 3-D): heights
 * quantised to 65536 levels over their range, flooded lowest first, oldest first
 * within a level; a pixel takes its label when first reached. Pixels no marker
 * reaches stay 0.
 */
export function watershed(
  height: Float32Array,
  markers: Uint32Array,
  mask: Uint8Array,
  shape: [number, number, number],
): Uint32Array {
  const [Z, H, W] = shape;
  const n = Z * H * W;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = height[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const levels = 65536;
  const scale = max > min ? (levels - 1) / (max - min) : 0;
  const level = (i: number) => Math.round((height[i] - min) * scale);

  const out = new Uint32Array(n);
  // Bucket queue: per level, a FIFO of pixel indices (linked through `nextInBucket`).
  const headOf = new Int32Array(levels).fill(-1);
  const tailOf = new Int32Array(levels).fill(-1);
  const nextInBucket = new Int32Array(n).fill(-1);
  let lowest = levels;
  const push = (i: number) => {
    const l = level(i);
    if (tailOf[l] < 0) headOf[l] = i;
    else nextInBucket[tailOf[l]] = i;
    tailOf[l] = i;
    nextInBucket[i] = -1;
    if (l < lowest) lowest = l;
  };
  for (let i = 0; i < n; i++) {
    if (markers[i] && mask[i]) {
      out[i] = markers[i];
      push(i);
    }
  }
  const HW = H * W;
  while (lowest < levels) {
    const i = headOf[lowest];
    if (i < 0) {
      lowest++;
      continue;
    }
    headOf[lowest] = nextInBucket[i];
    if (headOf[lowest] < 0) tailOf[lowest] = -1;
    const label = out[i];
    const z = Math.floor(i / HW);
    const y = Math.floor((i % HW) / W);
    const x = i % W;
    const visit = (j: number) => {
      if (mask[j] && !out[j]) {
        out[j] = label;
        push(j);
      }
    };
    if (x > 0) visit(i - 1);
    if (x < W - 1) visit(i + 1);
    if (y > 0) visit(i - W);
    if (y < H - 1) visit(i + W);
    if (z > 0) visit(i - HW);
    if (z < Z - 1) visit(i + HW);
  }
  return out;
}
