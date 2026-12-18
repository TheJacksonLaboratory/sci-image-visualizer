/**
 * The features the micro-sam classifiers train on, computed from a SAM image
 * embedding exactly as micro-sam 2.0.2 does without AnyUp and without classical
 * features (ONNX-CONTRACT §6), so a classifier trained here applies on the server
 * worker and one trained there applies here (recipes `micro-sam-2.0.2/pixel` and
 * `micro-sam-2.0.2/object` in `*.forest.json`).
 *
 * The embedding is `(C, 64, 64)` over the model's padded 1024² input (C = 256);
 * the image is `W × H` pixels (the pixels that were encoded). DOM-free.
 */

export const PIXEL_RECIPE = 'micro-sam-2.0.2/pixel';
export const OBJECT_RECIPE = 'micro-sam-2.0.2/object';

/** micro-sam's untiled pixel-classification grid side. */
export const PIXEL_GRID_SIZE = 256;

/** An image embedding and the image it covers. */
export interface EmbeddingImage {
  /** `(C, gh, gw)` row-major (gh = gw = 64), covering the padded square input. */
  data: Float32Array;
  channels: number;
  gridHeight: number;
  gridWidth: number;
  /** Size of the encoded image, in its own pixels. */
  imageWidth: number;
  imageHeight: number;
}

/** A polygon with holes, as rings of `[x, y]` in image pixel coordinates (even-odd fill). */
export type Rings = number[][][];

/** Python's `round` (half to even). */
export function roundHalfEven(v: number): number {
  const r = Math.round(v);
  return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// ── pixel recipe ─────────────────────────────────────────────────────────────

/** The pixel-classification grid of a `W × H` image: the longest side → 256. */
export function pixelGrid(width: number, height: number, g = PIXEL_GRID_SIZE): { gh: number; gw: number } {
  const scale = g / Math.max(width, height);
  return { gh: Math.max(1, roundHalfEven(height * scale)), gw: Math.max(1, roundHalfEven(width * scale)) };
}

/** The embedding cropped to the image's aspect (the padded square's bottom/right dropped). */
export function cropEmbeddingToImage(e: EmbeddingImage): { data: Float32Array; h: number; w: number } {
  const { imageWidth: W, imageHeight: H, gridHeight: gh, gridWidth: gw, channels: C } = e;
  let h = gh;
  let w = gw;
  if (H > W) w = Math.max(1, roundHalfEven((W / H) * gw));
  else if (W > H) h = Math.max(1, roundHalfEven((H / W) * gh));
  if (h === gh && w === gw) return { data: e.data, h, w };
  const out = new Float32Array(C * h * w);
  for (let c = 0; c < C; c++) {
    for (let y = 0; y < h; y++) {
      out.set(e.data.subarray(c * gh * gw + y * gw, c * gh * gw + y * gw + w), c * h * w + y * w);
    }
  }
  return { data: out, h, w };
}

/**
 * Bilinear resize of a `(C, h, w)` map to `oh × ow`, channels LAST: half-pixel
 * centres, edge-clamped (skimage `resize(order=1)` / torch `align_corners=False`
 * when enlarging, which is the usual case here).
 */
export function resizeChannelsLast(
  src: Float32Array,
  c: number,
  h: number,
  w: number,
  oh: number,
  ow: number,
): Float32Array {
  const out = new Float32Array(oh * ow * c);
  const fy = h / oh;
  const fx = w / ow;
  const plane = h * w;
  for (let y = 0; y < oh; y++) {
    const sy = Math.min(h - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(h - 1, y0 + 1);
    const wy = sy - y0;
    for (let x = 0; x < ow; x++) {
      const sx = Math.min(w - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(w - 1, x0 + 1);
      const wx = sx - x0;
      const o = (y * ow + x) * c;
      const a = y0 * w + x0;
      const b = y0 * w + x1;
      const d = y1 * w + x0;
      const e = y1 * w + x1;
      for (let k = 0; k < c; k++) {
        const base = k * plane;
        const top = src[base + a] + (src[base + b] - src[base + a]) * wx;
        const bot = src[base + d] + (src[base + e] - src[base + d]) * wx;
        out[o + k] = top + (bot - top) * wy;
      }
    }
  }
  return out;
}

/** Per-pixel features on the classification grid: `[gh·gw, C]` row-major. */
export function pixelFeatures(e: EmbeddingImage): { features: Float32Array; gh: number; gw: number } {
  const { gh, gw } = pixelGrid(e.imageWidth, e.imageHeight);
  const crop = cropEmbeddingToImage(e);
  return { features: resizeChannelsLast(crop.data, e.channels, crop.h, crop.w, gh, gw), gh, gw };
}

/**
 * Training labels on the grid from scribbles: each cell takes the majority class of
 * the annotated pixels that fall in it (`(y·gh // H, x·gw // W)`); 0 = unlabelled.
 * `classIndex` is 1-based. Scribbles are filled at pixel centres.
 */
export function gridLabels(
  scribbles: { rings: Rings; classIndex: number }[],
  width: number,
  height: number,
  gh: number,
  gw: number,
  nClasses: number,
): Int32Array {
  const counts = new Uint32Array(gh * gw * (nClasses + 1));
  // Rasterize each scribble at pixel resolution (within its bbox); later scribbles win a pixel.
  const owner = new Map<number, number>();
  for (const s of scribbles) {
    if (s.classIndex < 1 || s.classIndex > nClasses) continue;
    fillRings(s.rings, height, width, (y, x0, x1) => {
      for (let x = x0; x < x1; x++) owner.set(y * width + x, s.classIndex);
    });
  }
  for (const [i, cls] of owner) {
    const y = Math.floor(i / width);
    const x = i % width;
    const cell = Math.floor((y * gh) / height) * gw + Math.floor((x * gw) / width);
    counts[cell * (nClasses + 1) + cls]++;
  }
  const labels = new Int32Array(gh * gw);
  for (let cell = 0; cell < gh * gw; cell++) {
    let best = 0;
    let bestN = 0;
    for (let k = 1; k <= nClasses; k++) {
      const n = counts[cell * (nClasses + 1) + k];
      if (n > bestN) {
        best = k;
        bestN = n;
      }
    }
    labels[cell] = best;
  }
  return labels;
}

/** Project a grid map back to the image, nearest neighbour (skimage `resize(order=0)`). */
export function gridToImage(
  grid: ArrayLike<number>,
  gh: number,
  gw: number,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(width * height);
  const cols = new Int32Array(width);
  for (let x = 0; x < width; x++) cols[x] = nearestIndex(x, width, gw);
  for (let y = 0; y < height; y++) {
    const gy = nearestIndex(y, height, gh);
    for (let x = 0; x < width; x++) out[y * width + x] = grid[gy * gw + cols[x]];
  }
  return out;
}

/**
 * A grid of class probabilities (`gh × gw` cells, `nClasses` each, cell-major) as a class map
 * (1-based) of `width × height`: the probabilities interpolated bilinearly between the cell
 * centres, then the most probable class per pixel. At a cell's centre this is the cell's own
 * class ({@link gridToImage}'s); between centres the class boundary runs where the
 * interpolated probabilities cross, so it follows the classifier's own transition instead of
 * the cells' square edges (the staircase of a nearest-neighbour upsampling).
 */
export function probaToImage(
  proba: ArrayLike<number>,
  nClasses: number,
  gh: number,
  gw: number,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(width * height);
  // Per output column: the two grid columns and the weight of the second (the same for rows).
  const axis = (outSize: number, inSize: number) => {
    const i0 = new Int32Array(outSize);
    const i1 = new Int32Array(outSize);
    const t = new Float32Array(outSize);
    for (let i = 0; i < outSize; i++) {
      const s = Math.min(inSize - 1, Math.max(0, ((i + 0.5) * inSize) / outSize - 0.5));
      const f = Math.floor(s);
      i0[i] = f;
      i1[i] = Math.min(inSize - 1, f + 1);
      t[i] = s - f;
    }
    return { i0, i1, t };
  };
  const cx = axis(width, gw);
  const cy = axis(height, gh);
  const C = nClasses;
  const row = new Float32Array(gw * C); // the grid row interpolated at the output row
  for (let y = 0; y < height; y++) {
    const a = cy.i0[y] * gw * C;
    const b = cy.i1[y] * gw * C;
    const ty = cy.t[y];
    for (let k = 0; k < gw * C; k++) row[k] = proba[a + k] + (proba[b + k] - proba[a + k]) * ty;
    for (let x = 0; x < width; x++) {
      const l = cx.i0[x] * C;
      const r = cx.i1[x] * C;
      const tx = cx.t[x];
      let best = 0;
      let bestP = -Infinity;
      for (let c = 0; c < C; c++) {
        const v = row[l + c] + (row[r + c] - row[l + c]) * tx;
        if (v > bestP) {
          bestP = v;
          best = c;
        }
      }
      out[y * width + x] = best + 1;
    }
  }
  return out;
}

/** skimage order-0 sampling: output index `i` of `outSize` reads source index round((i+0.5)·in/out − 0.5). */
function nearestIndex(i: number, outSize: number, inSize: number): number {
  return Math.min(inSize - 1, Math.max(0, Math.round(((i + 0.5) * inSize) / outSize - 0.5)));
}

// ── object recipe ────────────────────────────────────────────────────────────

/**
 * Per-object features: `[area, mean_0 … mean_{C−1}]` (dim C + 1). The embedding is
 * resized to r×r (r = min(256, S), S = max(W, H)) over the padded S×S square, the
 * objects are sampled onto that grid by nearest neighbour, and each channel is
 * averaged over an object's cells. `area` is its pixel count at full resolution.
 * An object too small to cover a grid cell gets no feature (`valid` false), as in
 * micro-sam.
 */
export function objectFeatures(
  e: EmbeddingImage,
  objects: Rings[],
): { features: Float32Array; valid: boolean[]; dim: number } {
  const W = e.imageWidth;
  const H = e.imageHeight;
  const C = e.channels;
  const S = Math.max(W, H);
  const r = Math.min(256, S);
  const emb = resizeChannelsLast(e.data, C, e.gridHeight, e.gridWidth, r, r);
  // Grid cell i samples source pixel round((i + 0.5)·S/r − 0.5); its centre is that + 0.5.
  const centres = new Float64Array(r);
  for (let i = 0; i < r; i++) centres[i] = nearestIndex(i, r, S) + 0.5;
  const labels = new Int32Array(r * r); // 0 = background, k + 1 = object k (later objects win)
  objects.forEach((rings, k) => {
    fillRingsSampled(rings, centres, centres, (gy, gx0, gx1) => {
      for (let gx = gx0; gx < gx1; gx++) {
        // Only cells whose source pixel is inside the image (not the padding).
        if (centres[gx] < W && centres[gy] < H) labels[gy * r + gx] = k + 1;
      }
    });
  });
  const dim = C + 1;
  const n = objects.length;
  const sums = new Float64Array(n * C);
  const cells = new Uint32Array(n);
  for (let i = 0; i < r * r; i++) {
    const l = labels[i];
    if (!l) continue;
    const k = l - 1;
    cells[k]++;
    const src = i * C;
    for (let c = 0; c < C; c++) sums[k * C + c] += emb[src + c];
  }
  const features = new Float32Array(n * dim);
  const valid: boolean[] = [];
  for (let k = 0; k < n; k++) {
    valid.push(cells[k] > 0);
    features[k * dim] = pixelArea(objects[k], W, H);
    if (cells[k] > 0) for (let c = 0; c < C; c++) features[k * dim + 1 + c] = sums[k * C + c] / cells[k];
  }
  return { features, valid, dim };
}

/** Number of image pixels whose centre is inside the rings (clipped to the image). */
export function pixelArea(rings: Rings, width: number, height: number): number {
  let n = 0;
  fillRings(rings, height, width, (_y, x0, x1) => {
    n += x1 - x0;
  });
  return n;
}

// ── rasterization ────────────────────────────────────────────────────────────

/**
 * Even-odd scanline fill at pixel centres: calls `span(y, x0, x1)` for the pixels
 * `[x0, x1)` of row `y` whose centres are inside, clipped to `width × height`.
 */
export function fillRings(
  rings: Rings,
  height: number,
  width: number,
  span: (y: number, x0: number, x1: number) => void,
): void {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const ring of rings)
    for (const [, y] of ring) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  const y0 = Math.max(0, Math.ceil(minY - 0.5));
  const y1 = Math.min(height - 1, Math.floor(maxY - 0.5));
  const xs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    crossings(rings, y + 0.5, xs);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // Pixels whose centre x + 0.5 lies in [xa, xb).
      const a = Math.max(0, Math.ceil(xs[k] - 0.5));
      const b = Math.min(width, Math.ceil(xs[k + 1] - 0.5));
      if (b > a) span(y, a, b);
    }
  }
}

/** {@link fillRings} on a non-uniform grid: row `gy` samples y = `rowY[gy]`,
 *  column `gx` x = `colX[gx]` (ascending). */
function fillRingsSampled(
  rings: Rings,
  rowY: Float64Array,
  colX: Float64Array,
  span: (gy: number, gx0: number, gx1: number) => void,
): void {
  const xs: number[] = [];
  for (let gy = 0; gy < rowY.length; gy++) {
    crossings(rings, rowY[gy], xs);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = lowerBound(colX, xs[k]);
      const b = lowerBound(colX, xs[k + 1]);
      if (b > a) span(gy, a, b);
    }
  }
}

/** Sorted x positions where the horizontal line at `y` crosses the rings' edges. */
function crossings(rings: Rings, y: number, out: number[]): void {
  out.length = 0;
  for (const ring of rings) {
    const n = ring.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y) out.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
    }
  }
  out.sort((a, b) => a - b);
}

/** First index with `arr[i] >= v`. */
function lowerBound(arr: Float64Array, v: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
