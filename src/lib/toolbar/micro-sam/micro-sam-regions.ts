import type { IVisualizer } from '../../contracts/visualizer.contract';
import { makePolygon } from '../../models/polygon-factory';
import { MultiPolygon, Polygon, Rectangle, Region } from '../../models/region';
import type { ImageRect } from '../segmentation/view-at-scale';
import type { Rings } from './features';
import { FrameMap, OutlineRing, classMapOutlines, labelOutlines, maskOutline } from './micro-sam-contours';

export type { FrameMap } from './micro-sam-contours';

/** `Region.source` of the micro-sam tool's segmentations (automatic, propagated, tracked). */
export const MICRO_SAM_SOURCE = 'micro-sam';
/** `Region.source` of the pixel classifier's class regions. */
export const MICRO_SAM_PIXEL_SOURCE = 'micro-sam-pixel';
/** `properties.microSam` of a region the user labelled for the object classifier. */
export const LABELLED = 'labelled';
/** `properties.microSam` of a region the object classifier labelled. */
export const PREDICTED = 'predicted';

/** What a new region carries. */
export interface RegionStyle {
  label: string;
  color?: string;
  source?: string;
  properties?: Record<string, unknown>;
}

/** An outline (image coordinates) as a region. */
export function outlineRegion(o: OutlineRing, style: RegionStyle): Region {
  const region = new Region();
  region.bounds = makePolygon(o.xs, o.ys, { holes: o.holes });
  region.label = style.label;
  if (style.color) region.color = style.color;
  if (style.source) region.source = style.source;
  if (style.properties) region.properties = { ...style.properties };
  return region;
}

/** The largest piece of a 0/1 frame mask as a region, or null when the mask is empty. */
export function maskRegion(mask: Uint8Array, f: FrameMap, style: RegionStyle): Region | null {
  const o = maskOutline(mask, f);
  return o ? outlineRegion(o, style) : null;
}

/** Every instance of a frame label image as regions (smoothed pixel outlines). */
export function labelRegions(
  labels: Uint32Array,
  f: FrameMap,
  style: (label: number) => RegionStyle,
  minSize = 10,
): Region[] {
  return labelOutlines(labels, 1, f, minSize).outlines.map((o) => outlineRegion(o, style(o.label)));
}

/** The style of class `c`'s regions. */
export function classStyle(c: { name: string; color: string }): RegionStyle {
  return { label: c.name, color: c.color, source: MICRO_SAM_PIXEL_SOURCE };
}

/** A class map (0 = none, k = class k) as one region per connected piece of each class. */
export function classMapRegions(
  classMap: Uint8Array,
  f: FrameMap,
  classes: { name: string; color: string }[],
  minSize = 16,
): Region[] {
  return classMapOutlines(classMap, f, classes.length, minSize).map((o) =>
    outlineRegion(o, classStyle(classes[o.classIndex])),
  );
}

/**
 * Build regions from `items` a slice of time at a time, yielding to the page between
 * slices, so thousands of outlines never hold a frame. Throws an `AbortError` once
 * `signal` is aborted.
 */
export async function buildInSlices<T>(
  items: readonly T[],
  build: (item: T) => void,
  signal?: AbortSignal,
  sliceMs = 8,
): Promise<void> {
  let t0 = performance.now();
  for (const item of items) {
    build(item);
    if (performance.now() - t0 > sliceMs) {
      await new Promise<void>((r) => setTimeout(r, 0));
      signal?.throwIfAborted();
      t0 = performance.now();
    }
  }
}

// ── region geometry → frame pixels ───────────────────────────────────────────

/** A region's polygons as rings in image (data) coordinates; one entry per polygon. */
export function regionRings(r: Region): Rings[] {
  const b = r.bounds;
  if (!b) return [];
  if (b instanceof Rectangle || ('width' in b && 'height' in b && !('xpoints' in b))) {
    const q = b as Rectangle;
    return [
      [
        [
          [q.x, q.y],
          [q.x + q.width, q.y],
          [q.x + q.width, q.y + q.height],
          [q.x, q.y + q.height],
        ],
      ],
    ];
  }
  if (b instanceof MultiPolygon || 'polygons' in b) return (b as MultiPolygon).polygons.flatMap(polyRings);
  return polyRings(b as Polygon);
}

function polyRings(p: Polygon): Rings[] {
  if (!p.xpoints?.length) return [];
  const outer = p.xpoints.map((x, i) => [x, p.ypoints[i]]);
  return [[outer, ...(p.holes ?? [])]];
}

/** Rings in image coordinates → frame pixel coordinates. */
export function toFrameRings(rings: Rings, f: FrameMap): Rings {
  const kx = f.width / f.rect.width;
  const ky = f.height / f.rect.height;
  return rings.map((ring) => ring.map(([x, y]) => [(x - f.rect.x) * kx, (y - f.rect.y) * ky]));
}

/** A region as one set of frame-pixel rings (all its polygons together, even-odd). */
export function regionFrameRings(r: Region, f: FrameMap): Rings {
  return regionRings(r).flatMap((rings) => toFrameRings(rings, f));
}

/** The region's bounding box in image coordinates, or null without geometry. */
export function regionBox(r: Region): ImageRect | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const rings of regionRings(r)) {
    for (const [x, y] of rings[0] ?? []) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  return x1 >= x0 && y1 >= y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

// ── committing across slices ────────────────────────────────────────────────

/** What a commit needs from the visualizer. */
export type SliceTarget = Pick<
  IVisualizer,
  'getRegions' | 'setRegions' | 'isStackMode' | 'getSliceRegions' | 'enterStackMode' | 'getStackSaveLayout'
>;

/**
 * Add regions to slices of the image, and drop the ones `drop` names, against the
 * regions as they are NOW (a run takes a while and the user may edit meanwhile). A
 * change to the slice on screen alone goes through `setRegions`; one that reaches
 * other slices re-enters the per-slice stack session with every slice's regions
 * (starting one, on a stack outside it), keeping the slice on screen.
 */
export function commitSlices(
  viz: SliceTarget,
  current: number,
  added: Map<number, Region[]>,
  drop: (r: Region, z: number) => boolean = () => false,
): void {
  const stack = viz.isStackMode();
  const onlyCurrent = [...added.keys()].every((z) => z === current);
  if (!stack && onlyCurrent) {
    viz.setRegions(
      viz
        .getRegions()
        .filter((r) => !drop(r, current))
        .concat(added.get(current) ?? []),
    );
    return;
  }
  const slices = new Map<number, Region[]>();
  const all = stack ? viz.getSliceRegions() : viz.getRegions().map((r) => Object.assign(r, { z: current }));
  const push = (z: number, r: Region) => {
    r.z = z;
    let list = slices.get(z);
    if (!list) slices.set(z, (list = []));
    list.push(r);
  };
  for (const r of all) {
    const z = r.z ?? 0;
    if (!drop(r, z)) push(z, r);
  }
  for (const [z, regions] of added) for (const r of regions) push(z, r);
  viz.enterStackMode(slices, current, stack ? viz.getStackSaveLayout() : 'combined');
}

/** The regions of slice `z` (the live set when it is on screen or outside stack mode). */
export function sliceRegions(viz: SliceTarget, z: number, current: number): Region[] {
  if (!viz.isStackMode() || z === current) return viz.getRegions();
  return viz.getSliceRegions().filter((r) => (r.z ?? 0) === z);
}
