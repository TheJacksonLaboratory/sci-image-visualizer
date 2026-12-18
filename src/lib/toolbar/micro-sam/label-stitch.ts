/** Cellpose's default `stitch_threshold` for a stack segmented slice by slice. */
export const STITCH_THRESHOLD = 0.25;

/**
 * Join label images segmented slice by slice into one label volume (`depth × height ×
 * width`), as Cellpose's `stitch3D` does: a label takes the id of the label on the slice
 * before that it overlaps most (intersection over union), when that overlap reaches
 * `threshold`; otherwise it gets a new id. So one object keeps its id through the slices.
 */
export function stitchSlices(
  slices: readonly Uint32Array[],
  width: number,
  height: number,
  threshold = STITCH_THRESHOLD,
): Uint32Array {
  const n = width * height;
  const out = new Uint32Array(n * slices.length);
  let nextId = 1;
  for (const [z, labels] of slices.entries()) {
    const ids = new Map<number, number>();
    if (z > 0) {
      const prev = out.subarray((z - 1) * n, z * n);
      const area = new Map<number, number>();
      const prevArea = new Map<number, number>();
      const overlap = new Map<number, Map<number, number>>();
      for (let i = 0; i < n; i++) {
        const a = labels[i];
        const b = prev[i];
        if (a) area.set(a, (area.get(a) ?? 0) + 1);
        if (b) prevArea.set(b, (prevArea.get(b) ?? 0) + 1);
        if (a && b) {
          let o = overlap.get(a);
          if (!o) overlap.set(a, (o = new Map()));
          o.set(b, (o.get(b) ?? 0) + 1);
        }
      }
      for (const [a, o] of overlap) {
        let best = 0;
        let bestId = 0;
        for (const [b, inter] of o) {
          const iou = inter / ((area.get(a) ?? 0) + (prevArea.get(b) ?? 0) - inter);
          if (iou > best) {
            best = iou;
            bestId = b;
          }
        }
        if (best >= threshold) ids.set(a, bestId);
      }
    }
    const base = z * n;
    for (let i = 0; i < n; i++) {
      const a = labels[i];
      if (!a) continue;
      let id = ids.get(a);
      if (id === undefined) ids.set(a, (id = nextId++));
      out[base + i] = id;
    }
  }
  return out;
}
