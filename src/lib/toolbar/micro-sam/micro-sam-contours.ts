import { labelsToLabelledPolygons, maskToPolygons } from '../../geometry/contour';
import { smoothPixelRing } from '../../geometry/smooth-ring';
import type { Polygon } from '../../models/region';
import { MatrixFrame } from '../tool-kit/matrix-frame';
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
export interface OutlineRing {
  xs: number[];
  ys: number[];
  holes?: number[][][];
}

/** An outline of one instance (`label`) on slice `z` of a label image. */
export interface LabelOutline extends OutlineRing {
  z: number;
  label: number;
}

/** An outline of one connected piece of class `classIndex` (0-based) of a class map. */
export interface ClassOutline extends OutlineRing {
  classIndex: number;
}

function frameOf(f: FrameMap): MatrixFrame {
  return MatrixFrame.from({
    ratios: [f.rect.width / f.width, f.rect.height / f.height],
    originX: f.rect.x,
    originY: f.rect.y,
  });
}

/** `smooth`: the pixel staircase smoothed, then simplified to `epsilon` frame pixels. */
function outline(poly: Polygon, frame: MatrixFrame, smooth: boolean, epsilon?: number): OutlineRing {
  let xs = poly.xpoints;
  let ys = poly.ypoints;
  let holes = poly.holes;
  if (smooth) {
    const s = smoothPixelRing(xs, ys, undefined, epsilon);
    xs = s.xs;
    ys = s.ys;
    holes = holes?.map((h) => {
      const r = smoothPixelRing(
        h.map((p) => p[0]),
        h.map((p) => p[1]),
        undefined,
        epsilon,
      );
      return r.xs.map((x, k) => [x, r.ys[k]]);
    });
  }
  const ring = frame.ringToData(xs, ys);
  const out: OutlineRing = { xs: ring.xs, ys: ring.ys };
  const dataHoles = frame.holesToData(holes);
  if (dataHoles?.length) out.holes = dataHoles;
  return out;
}

/** The largest piece of a 0/1 frame mask, or null when the mask is empty. */
export function maskOutline(mask: Uint8Array, f: FrameMap): OutlineRing | null {
  const poly = maskToPolygons(mask, f.width, f.height, 0, 0)[0];
  return poly ? outline(poly, frameOf(f), false) : null;
}

/**
 * Every instance of a label image (`depth` slices of `f.width × f.height`) as smoothed
 * pixel outlines, slice by slice. `maxLabel`: the largest label in the image (outlined
 * or not), so ids can continue after it.
 */
export function labelOutlines(
  labels: Uint32Array,
  depth: number,
  f: FrameMap,
  minSize = 10,
): { outlines: LabelOutline[]; maxLabel: number } {
  const frame = frameOf(f);
  const plane = f.width * f.height;
  const outlines: LabelOutline[] = [];
  let maxLabel = 0;
  for (const l of labels) if (l > maxLabel) maxLabel = l;
  for (let z = 0; z < depth; z++) {
    const slice = depth === 1 ? labels : labels.subarray(z * plane, (z + 1) * plane);
    for (const { label, polygon } of labelsToLabelledPolygons(slice, f.width, f.height, 0, 0, minSize)) {
      outlines.push({ z, label, ...outline(polygon, frame, true) });
    }
  }
  return { outlines, maxLabel };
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
  const frame = frameOf(f);
  const out: ClassOutline[] = [];
  const mask = new Uint8Array(classMap.length);
  for (let k = 0; k < nClasses; k++) {
    for (let i = 0; i < classMap.length; i++) mask[i] = classMap[i] === k + 1 ? 1 : 0;
    for (const poly of maskToPolygons(mask, f.width, f.height, 0, 0, minSize)) {
      // Half a frame pixel: a class boundary holds no finer detail (it is interpolated).
      out.push({ classIndex: k, ...outline(poly, frame, true, CLASS_EPSILON) });
    }
  }
  return out;
}
