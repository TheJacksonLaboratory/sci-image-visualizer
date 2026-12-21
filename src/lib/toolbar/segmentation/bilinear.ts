/**
 * One axis of a bilinear resize from `src` to `dst` samples, as torch's
 * `interpolate(mode='bilinear', align_corners=False)` without antialias (half-pixel centres,
 * edge-clamped): for output index `i`, the two source indices `i0[i]`, `i1[i]` and the weight
 * `w[i]` of the second. Shared by every bilinear resize here.
 */
export interface BilinearAxis {
  i0: Int32Array;
  i1: Int32Array;
  w: Float64Array;
}

export function bilinearAxis(src: number, dst: number): BilinearAxis {
  const i0 = new Int32Array(dst);
  const i1 = new Int32Array(dst);
  const w = new Float64Array(dst);
  const f = src / dst;
  for (let i = 0; i < dst; i++) {
    const s = Math.min(src - 1, Math.max(0, (i + 0.5) * f - 0.5));
    i0[i] = Math.floor(s);
    i1[i] = Math.min(src - 1, i0[i] + 1);
    w[i] = s - i0[i];
  }
  return { i0, i1, w };
}

/**
 * The bilinear resize of one `sw`×`sh` plane to `dw`×`dh` (see {@link bilinearAxis}), one
 * output row at a time: `row(y, values)` gets row `y` in a buffer reused for every row, so
 * a caller that keeps the values copies them. Each caller writes the result its own way (a
 * float plane, a thresholded mask) without a full-size float plane in between.
 */
export function bilinearRows(
  src: Float32Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  row: (y: number, values: Float64Array) => void,
): void {
  const ax = bilinearAxis(sw, dw);
  const ay = bilinearAxis(sh, dh);
  const values = new Float64Array(dw);
  for (let y = 0; y < dh; y++) {
    const r0 = ay.i0[y] * sw;
    const r1 = ay.i1[y] * sw;
    const wy = ay.w[y];
    for (let x = 0; x < dw; x++) {
      const x0 = ax.i0[x];
      const x1 = ax.i1[x];
      const wx = ax.w[x];
      const top = src[r0 + x0] + (src[r0 + x1] - src[r0 + x0]) * wx;
      const bot = src[r1 + x0] + (src[r1 + x1] - src[r1 + x0]) * wx;
      values[x] = top + (bot - top) * wy;
    }
    row(y, values);
  }
}

/** Plain bilinear resize of one `sw`×`sh` plane to `dw`×`dh` (see {@link bilinearRows}). */
export function bilinearPlane(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const out = new Float32Array(dw * dh);
  bilinearRows(src, sw, sh, dw, dh, (y, values) => out.set(values, y * dw));
  return out;
}
