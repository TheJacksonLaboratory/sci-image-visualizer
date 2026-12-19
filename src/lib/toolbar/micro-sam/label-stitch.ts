/** Cellpose's default `stitch_threshold` for a stack segmented slice by slice. */
export const STITCH_THRESHOLD = 0.25;

/**
 * Join label images segmented slice by slice into one label volume (`depth × height ×
 * width`), as Cellpose's `stitch3D` does: a label takes the id of a label on the slice before
 * that it overlaps (intersection over union) by at least `threshold`, so one object keeps its id
 * through the slices; otherwise it gets a new id. A label on the slice before passes its id to
 * one label only, the one it overlaps most, so two objects that both touch it stay two (on an
 * exact tie, the lower label; Cellpose gives it to both).
 */
export function stitchSlices(
  slices: readonly Uint32Array[],
  width: number,
  height: number,
  threshold = STITCH_THRESHOLD,
): Uint32Array {
  const n = width * height;
  const out = new Uint32Array(n * slices.length);
  const next = { id: 1 };
  for (const [z, labels] of slices.entries()) {
    const ids = z > 0 ? matchToPrevious(labels, out.subarray((z - 1) * n, z * n), threshold) : new Map();
    relabel(labels, ids, out.subarray(z * n, (z + 1) * n), next);
  }
  return out;
}

/** A label of the slice (`a`) and one of the slice before (`b`) that it overlaps by `iou`. */
interface Match {
  a: number;
  b: number;
  iou: number;
}

/** The better of two matches: the higher IoU, then the lower label `key` picks. */
function better(m: Match, than: Match | undefined, key: 'a' | 'b'): boolean {
  return !than || m.iou > than.iou || (m.iou === than.iou && m[key] < than[key]);
}

/**
 * For each label of `labels`, the id of the label of `prev` it continues, when it has one:
 * Cellpose's `stitch3D` (overlaps under `threshold` dropped, each label of `prev` kept for its
 * best match only, then each label's best remaining match).
 */
function matchToPrevious(labels: Uint32Array, prev: Uint32Array, threshold: number): Map<number, number> {
  const owner = new Map<number, Match>();
  for (const m of overlaps(labels, prev)) {
    if (m.iou >= threshold && better(m, owner.get(m.b), 'a')) owner.set(m.b, m);
  }
  const best = new Map<number, Match>();
  for (const m of owner.values()) if (better(m, best.get(m.a), 'b')) best.set(m.a, m);
  return new Map([...best].map(([a, m]) => [a, m.b]));
}

/** Every pair of overlapping labels of two slices, with their intersection over union. */
function overlaps(labels: Uint32Array, prev: Uint32Array): Match[] {
  const area = new Map<number, number>();
  const prevArea = new Map<number, number>();
  const inter = new Map<number, Map<number, number>>();
  const add = (m: Map<number, number>, k: number) => m.set(k, (m.get(k) ?? 0) + 1);
  for (let i = 0; i < labels.length; i++) {
    const a = labels[i];
    const b = prev[i];
    if (a) add(area, a);
    if (b) add(prevArea, b);
    if (a && b) add(inter.get(a) ?? inter.set(a, new Map()).get(a)!, b);
  }
  return [...inter].flatMap(([a, row]) =>
    [...row].map(([b, count]) => ({ a, b, iou: count / ((area.get(a) ?? 0) + (prevArea.get(b) ?? 0) - count) })),
  );
}

/** Write `labels` into `out` under their ids: those `ids` gives, else new ones from `next`. */
function relabel(labels: Uint32Array, ids: Map<number, number>, out: Uint32Array, next: { id: number }): void {
  for (let i = 0; i < labels.length; i++) {
    const a = labels[i];
    if (!a) continue;
    let id = ids.get(a);
    if (id === undefined) ids.set(a, (id = next.id++));
    out[i] = id;
  }
}
