import { MultiPolygon, Polygon, Rectangle, Region } from './region';
import { bezierCurveFromHandles, resolveHandles } from './bezier';
import { ClipRect, clipPolylineToRect, clipRingToRect } from '../geometry/clip-to-rect';

/**
 * Polygon / Region construction and cloning in one place, so callers stop
 * hand-filling `npoints`, `xpoints`, `ypoints`, `coordinates` and `closed`
 * (three redundant views of one ring that every mutator must keep in sync).
 */

/** Options for {@link makePolygon}. */
export interface MakePolygonOptions {
  /** false for an open polyline; default true. */
  closed?: boolean;
  /** Interior rings; omitted when absent or empty. */
  holes?: number[][][];
  bezier?: boolean;
}

/** A Polygon over the given vertex arrays (taken by reference). */
export function makePolygon(xs: number[], ys: number[], opts: MakePolygonOptions = {}): Polygon {
  const poly = new Polygon();
  poly.npoints = xs.length;
  poly.xpoints = xs;
  poly.ypoints = ys;
  poly.coordinates = xs.map((x, i) => [x, ys[i]]);
  poly.closed = opts.closed ?? true;
  if (opts.bezier) poly.bezier = true;
  if (opts.holes && opts.holes.length) poly.holes = opts.holes;
  return poly;
}

/** The four corners of a rectangle as a closed ring (clockwise from top-left). */
export function rectToRing(r: Pick<Rectangle, 'x' | 'y' | 'width' | 'height'>): { xs: number[]; ys: number[] } {
  return {
    xs: [r.x, r.x + r.width, r.x + r.width, r.x],
    ys: [r.y, r.y, r.y + r.height, r.y + r.height],
  };
}

/** A deep copy of a polygon: vertices, holes and every bézier handle. */
export function clonePolygon(p: Polygon): Polygon {
  const poly = new Polygon();
  poly.npoints = p.npoints;
  poly.xpoints = p.xpoints.slice();
  poly.ypoints = p.ypoints.slice();
  poly.coordinates = p.coordinates.map((c) => c.slice());
  poly.closed = p.closed;
  poly.bezier = p.bezier;
  if (p.handlesIn) poly.handlesIn = p.handlesIn.map((o) => o.slice());
  if (p.handlesOut) poly.handlesOut = p.handlesOut.map((o) => o.slice());
  if (p.holes) poly.holes = p.holes.map((ring) => ring.map((pt) => pt.slice()));
  if (p.holeHandlesIn) poly.holeHandlesIn = p.holeHandlesIn.map((r) => r.map((o) => o.slice()));
  if (p.holeHandlesOut) poly.holeHandlesOut = p.holeHandlesOut.map((r) => r.map((o) => o.slice()));
  return poly;
}

/** A deep copy of any region geometry. */
export function cloneBounds(bounds: Rectangle | Polygon | MultiPolygon): Rectangle | Polygon | MultiPolygon {
  if (bounds instanceof Rectangle) {
    const rect = new Rectangle();
    rect.x = bounds.x;
    rect.y = bounds.y;
    rect.width = bounds.width;
    rect.height = bounds.height;
    return rect;
  }
  if (bounds instanceof MultiPolygon) {
    const mp = new MultiPolygon();
    mp.polygons = bounds.polygons.map((p) => clonePolygon(p));
    return mp;
  }
  return clonePolygon(bounds);
}

/**
 * A copy of `existing` (id, name, label, colour, colour override, source,
 * file name, kind, z, …) with new geometry and optional extra fields. Use it
 * whenever a tool edits a region's shape, so the edit never drops metadata and
 * never mutates the store's instance.
 */
export function replaceBounds(existing: Region, bounds: Region['bounds'], patch: Partial<Region> = {}): Region {
  return Object.assign(new Region(), existing, patch, { bounds });
}

/** A closed ring rounded to whole pixels, as image-processing consumers expect. */
function roundedPolygon(xs: number[], ys: number[], holes?: number[][][]): Polygon {
  return makePolygon(xs.map(Math.round), ys.map(Math.round), {
    holes: holes?.map((ring) => ring.map(([x, y]) => [Math.round(x), Math.round(y)])),
  });
}

/** A polygon's exterior and holes, with a bézier region flattened to its curve. */
function flattenPolygon(p: Polygon): Polygon {
  if (!p.bezier) return roundedPolygon(p.xpoints, p.ypoints, p.holes);
  const closed = p.closed !== false;
  const curve = bezierCurveFromHandles(
    p.xpoints,
    p.ypoints,
    resolveHandles(p.xpoints, p.ypoints, closed, p.handlesIn, p.handlesOut),
    closed,
  );
  const holes = p.holes?.map((ring, h) => {
    const hx = ring.map((pt) => pt[0]);
    const hy = ring.map((pt) => pt[1]);
    const c = bezierCurveFromHandles(
      hx,
      hy,
      resolveHandles(hx, hy, true, p.holeHandlesIn?.[h], p.holeHandlesOut?.[h]),
      true,
    );
    return dropClosingPoint(c.xs, c.ys).xs.map((x, i) => [x, c.ys[i]]);
  });
  const ring = dropClosingPoint(curve.xs, curve.ys);
  return roundedPolygon(ring.xs, ring.ys, holes);
}

/** A sampled closed curve repeats its first point at the end; rings don't. */
function dropClosingPoint(xs: number[], ys: number[]): { xs: number[]; ys: number[] } {
  const n = xs.length;
  if (n > 1 && xs[0] === xs[n - 1] && ys[0] === ys[n - 1]) return { xs: xs.slice(0, -1), ys: ys.slice(0, -1) };
  return { xs, ys };
}

/**
 * The closed polygons a region covers, for image-processing consumers (crop,
 * segmentation requests): a rectangle's four corners, a closed polygon with its
 * holes (a bézier region as its flattened curve), one polygon per part of a
 * multi-polygon. Open polylines cover no area and yield nothing. Coordinates
 * are rounded to whole pixels.
 */
export function regionPolygons(region: Region): Polygon[] {
  const b = region.bounds;
  if (b instanceof Rectangle) {
    // Bottom-left first, as the previous Plotly-shape projection produced.
    return [roundedPolygon([b.x, b.x + b.width, b.x + b.width, b.x], [b.y + b.height, b.y + b.height, b.y, b.y])];
  }
  if (b instanceof Polygon) return b.closed === false ? [] : [flattenPolygon(b)];
  if (b instanceof MultiPolygon) return b.polygons.filter((p) => p.closed !== false).map(flattenPolygon);
  return [];
}

/**
 * The open polylines a region traces (a polyline, or a multi-polygon's open parts), as interleaved
 * `x, y` image px; a bézier polyline as its flattened curve. Closed shapes yield nothing.
 */
export function regionPolylines(region: Region): Float64Array[] {
  const b = region.bounds;
  const parts = b instanceof Polygon ? [b] : b instanceof MultiPolygon ? b.polygons : [];
  return parts
    .filter((p) => p.closed === false && p.xpoints.length >= 2)
    .map((p) => {
      const { xs, ys } = p.bezier
        ? bezierCurveFromHandles(
            p.xpoints,
            p.ypoints,
            resolveHandles(p.xpoints, p.ypoints, false, p.handlesIn, p.handlesOut),
            false,
          )
        : { xs: p.xpoints, ys: p.ypoints };
      return Float64Array.from(xs.flatMap((x, i) => [x, ys[i]]));
    });
}

/**
 * A drawn shape clipped to `rect` (the image's extent, sci-image-visualizer#148): the parts of
 * it inside, as new shapes, or `[bounds]` itself when it is wholly inside; [] when it is wholly
 * outside. A rectangle is intersected with `rect`; a closed polygon gives one polygon per part
 * inside; an open line or polyline is cut at the edge, one line per part inside. Other shapes
 * (multi-polygons, bezier curves, polygons with holes, which no drawing tool makes) are kept.
 */
export function clipBoundsToRect(bounds: Region['bounds'], rect: ClipRect): Array<Region['bounds']> {
  if (bounds instanceof Rectangle) {
    const x0 = Math.max(rect.x0, Math.min(bounds.x, bounds.x + bounds.width));
    const x1 = Math.min(rect.x1, Math.max(bounds.x, bounds.x + bounds.width));
    const y0 = Math.max(rect.y0, Math.min(bounds.y, bounds.y + bounds.height));
    const y1 = Math.min(rect.y1, Math.max(bounds.y, bounds.y + bounds.height));
    if (!(x1 > x0) || !(y1 > y0)) return [];
    if (x0 === bounds.x && y0 === bounds.y && x1 - x0 === bounds.width && y1 - y0 === bounds.height)
      return [bounds];
    return [Object.assign(new Rectangle(), { x: x0, y: y0, width: x1 - x0, height: y1 - y0 })];
  }
  if (!(bounds instanceof Polygon) || bounds.bezier || bounds.holes?.length) return [bounds];
  const xs = bounds.xpoints ?? [];
  const ys = bounds.ypoints ?? [];
  const closed = bounds.closed !== false;
  const pieces = closed ? clipRingToRect(xs, ys, rect) : clipPolylineToRect(xs, ys, rect);
  if (pieces.length === 1 && pieces[0].xs.length === xs.length && pieces[0].xs.every((x, i) => x === xs[i])) {
    if (pieces[0].ys.every((y, i) => y === ys[i])) return [bounds];
  }
  return pieces.map((p) => makePolygon(p.xs, p.ys, { closed }));
}
