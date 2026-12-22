import { labelsToLabelledPolygons, maskToPolygons } from '../../geometry/contour';
import { smoothPixelRing } from '../../geometry/smooth-ring';
import type { Polygon } from '../../models/region';
import { MatrixFrame } from '../tool-kit/matrix-frame';
import { MaskRing, largestMaskRing } from '../segmentation/sam-box-prompts';
import type { ImageRect } from '../segmentation/view-at-scale';

/**
 * Masks and label images → outlines in image coordinates, as plain rings: the part of
 * turning a model's output into regions that takes time (tracing, smoothing), with no
 * `Region` in it, so it runs in the micro-sam compute worker as well as here.
 */

/** Where a frame's pixels sit on the image: frame pixel → image (data) coordinates. */
export interface FrameMap {
  rect: ImageRect;
  width: number;
  height: number;
}

/** One outline in image coordinates: the outer ring and its holes (`[[x, y], …]`). */
export type OutlineRing = MaskRing;

/** An outline of one instance (`label`) on slice `z` of a label image. */
export interface LabelOutline extends OutlineRing {
  z: number;
  label: number;
}

/** An outline of one connected piece of class `classIndex` (0-based) of a class map. */
export interface ClassOutline extends OutlineRing {
  classIndex: number;
}

/** A frame map as the toolbar tools' matrix frame (frame pixels ↔ image coordinates). */
export function matrixFrameOf(f: FrameMap): MatrixFrame {
  return MatrixFrame.from({
    ratios: [f.rect.width / f.width, f.rect.height / f.height],
    originX: f.rect.x,
    originY: f.rect.y,
  });
}

/** A traced outline with the pixel staircase smoothed, then simplified to `epsilon` frame pixels. */
function smoothOutline(poly: Polygon, frame: MatrixFrame, epsilon?: number): OutlineRing {
  const smooth = (xs: number[], ys: number[]) => smoothPixelRing(xs, ys, undefined, epsilon);
  const s = smooth(poly.xpoints, poly.ypoints);
  const holes = poly.holes?.map((h) => {
    const r = smooth(
      h.map((p) => p[0]),
      h.map((p) => p[1]),
    );
    return r.xs.map((x, k) => [x, r.ys[k]]);
  });
  const out: OutlineRing = frame.ringToData(s.xs, s.ys);
  const dataHoles = frame.holesToData(holes);
  if (dataHoles?.length) out.holes = dataHoles;
  return out;
}

/** The largest piece of a 0/1 frame mask, or null when the mask is empty (as the toolbar's SAM tools). */
export function maskOutline(mask: Uint8Array, f: FrameMap): OutlineRing | null {
  return largestMaskRing(mask, f.width, f.height, matrixFrameOf(f));
}

/**
 * Every instance of a label image (`depth` slices of `f.width × f.height`) as smoothed
 * pixel outlines, slice by slice. Pieces under `minSize` pixels are dropped, and with a
 * `maxSize` an object larger than it on a slice (its pixels there); `epsilon` (frame pixels)
 * simplifies the outlines more than the default. `maxLabel`: the largest label in the image
 * (outlined or not), so ids can continue after it.
 */
export function labelOutlines(
  labels: Uint32Array,
  depth: number,
  f: FrameMap,
  minSize = 10,
  maxSize = 0,
  epsilon?: number,
): { outlines: LabelOutline[]; maxLabel: number } {
  const frame = matrixFrameOf(f);
  const plane = f.width * f.height;
  const outlines: LabelOutline[] = [];
  let maxLabel = 0;
  for (const l of labels) if (l > maxLabel) maxLabel = l;
  for (let z = 0; z < depth; z++) {
    const slice = depth === 1 ? labels : labels.subarray(z * plane, (z + 1) * plane);
    const area = maxSize > 0 ? labelAreas(slice) : null;
    for (const { label, polygon } of labelsToLabelledPolygons(slice, f.width, f.height, 0, 0, minSize)) {
      if (area && (area.get(label) ?? 0) > maxSize) continue;
      outlines.push({ z, label, ...smoothOutline(polygon, frame, epsilon) });
    }
  }
  return { outlines, maxLabel };
}

/** Each label's pixel count in a label image (0, the background, left out). */
function labelAreas(labels: Uint32Array): Map<number, number> {
  const area = new Map<number, number>();
  for (const l of labels) if (l) area.set(l, (area.get(l) ?? 0) + 1);
  return area;
}

/** How closely a class outline follows its traced pixels, in frame pixels. */
const CLASS_EPSILON = 0.5;

/** A class map (0 = none, k = class k) as one outline per connected piece of each of `nClasses`. */
export function classMapOutlines(
  classMap: Uint8Array,
  f: FrameMap,
  nClasses: number,
  minSize = 16,
): ClassOutline[] {
  const frame = matrixFrameOf(f);
  const out: ClassOutline[] = [];
  const mask = new Uint8Array(classMap.length);
  for (let k = 0; k < nClasses; k++) {
    for (let i = 0; i < classMap.length; i++) mask[i] = classMap[i] === k + 1 ? 1 : 0;
    for (const poly of maskToPolygons(mask, f.width, f.height, 0, 0, minSize)) {
      // Half a frame pixel: a class boundary holds no finer detail (it is interpolated).
      out.push({ classIndex: k, ...smoothOutline(poly, frame, CLASS_EPSILON) });
    }
  }
  return out;
}
