import { MultiPolygon, Polygon, Rectangle, Region } from '../models/region';
import { regionPolylines } from '../models/polygon-factory';
import { IImageMetadata } from '../contracts/image.contract';
import type { SliceScale } from '../contracts/region-editor-api.contract';

/** Physical pixel size (µm/pixel); both undefined when the image is unscaled. */
export interface PixelSize {
  mppX?: number;
  mppY?: number;
  /** Spacing between slices (µm), when the stack declares it. */
  mppZ?: number;
}

/**
 * Choose the physical pixel size for area display from the image meta. The
 * calibration may sit on any channel entry, not necessarily [0], so take the
 * first entry with a positive mppX (as PlotlyService.currentMpp does). With
 * only one axis reported, pixels are square (mppY = mppX), so a scaled image
 * shows µm²/mm² rather than px².
 */
export function pickMpp(meta: IImageMetadata[] | undefined): PixelSize {
  const m = Array.isArray(meta) ? (meta.find((e) => e && (e.mppX ?? 0) > 0) ?? meta[0]) : undefined;
  const mx = m && (m.mppX ?? 0) > 0 ? (m.mppX as number) : undefined;
  const my = m && (m.mppY ?? 0) > 0 ? (m.mppY as number) : undefined;
  const mz = m && (m.mppZ ?? 0) > 0 ? (m.mppZ as number) : undefined;
  return { mppX: mx, mppY: my ?? mx, mppZ: mz };
}

/**
 * The pixel size of a volume whose slices are a region set's planes ({@link SliceScale}), not the
 * image's: the planes' spacing in µm is the slice spacing, whatever the image says of its own z, and
 * the set's µm per unit stands in for a pixel size the image does not declare (its coordinates are
 * the image's pixels). The image's own, unchanged, without one.
 */
export function withSliceScale(mpp: PixelSize, scale: SliceScale | null | undefined): PixelSize {
  if (!scale || !(scale.spacing > 0)) return mpp;
  const perUnit = scale.micronsPerUnit && scale.micronsPerUnit > 0 ? scale.micronsPerUnit : undefined;
  const mppX = mpp.mppX ?? perUnit;
  const mppY = mpp.mppY ?? perUnit;
  // z is in the coordinates' units: µm per unit is the set's, else the image's pixel size.
  const zPerUnit = perUnit ?? mppX;
  return { mppX, mppY, mppZ: zPerUnit ? scale.spacing * zPerUnit : undefined };
}

/**
 * The pixel size the image declares ({@link pickMpp}), or else the one its viewer shows
 * (`shownMppX`: the scale bar's, from the tile server's `/tiles/info`, which some images report
 * while their metadata does not — sci-image-visualizer#128). The viewer's scale stands in for x,
 * and for y only when the image declares no y of its own (pixels are square then): a declared
 * y is kept.
 */
export function withShownMpp(mpp: PixelSize, shownMppX: number | null | undefined): PixelSize {
  if ((mpp.mppX ?? 0) > 0 || !(shownMppX && shownMppX > 0)) return mpp;
  return { ...mpp, mppX: shownMppX, mppY: (mpp.mppY ?? 0) > 0 ? mpp.mppY : shownMppX };
}

/**
 * A region's area in px²: width·height for a rectangle, shoelace for a polygon
 * with each interior ring (hole) subtracted (a donut reports the annulus), and
 * the sum of the parts for a multi-polygon (jit-ui#85). 0 for anything else,
 * and for an open line or polyline, which encloses nothing.
 */
export function regionAreaPx(region: Pick<Region, 'bounds'>): number {
  const b = region.bounds;
  if (b instanceof Rectangle) return Math.abs(b.width * b.height);
  if (b instanceof Polygon) return polygonArea(b);
  if (b instanceof MultiPolygon) return b.polygons.reduce((sum, p) => sum + polygonArea(p), 0);
  return 0;
}

/**
 * An area for display: µm² (mm² from 1e6 µm²) when the pixel size is known,
 * otherwise px². Empty for a degenerate (non-positive) area.
 */
export function formatArea(px: number, mpp: PixelSize = {}): string {
  if (!(px > 0)) return '';
  const { mppX, mppY } = mpp;
  if (mppX && mppY && mppX > 0 && mppY > 0) {
    const um2 = px * mppX * mppY;
    return um2 >= 1e6 ? `${fmt(um2 / 1e6)} mm²` : `${fmt(um2)} µm²`;
  }
  return `${fmt(px)} px²`;
}

/**
 * A volume in px² × slices for display: mm³ (three significant digits) from 0.001 mm³, µm³ below,
 * when the pixel size and the slice spacing are known; otherwise voxels (one pixel by one slice).
 * Empty for a non-positive volume.
 */
export function formatVolume(pxSlices: number, mpp: PixelSize = {}): string {
  if (!(pxSlices > 0)) return '';
  const { mppX, mppY, mppZ } = mpp;
  if (mppX && mppY && mppZ && mppX > 0 && mppY > 0 && mppZ > 0) {
    const um3 = pxSlices * mppX * mppY * mppZ;
    return um3 >= 1e6
      ? `${Number((um3 / 1e9).toPrecision(3)).toLocaleString(undefined, { maximumFractionDigits: 6 })} mm³`
      : `${fmt(um3)} µm³`;
  }
  return `${fmt(pxSlices)} voxels`;
}

/**
 * A line or polyline region's length in px (its open parts, a bézier one along its curve); 0 for a
 * region with no open part. With a pixel size, each axis is scaled first, so an anisotropic pixel
 * measures true: see {@link formatLength}.
 */
export function regionLengthPx(region: Pick<Region, 'bounds'>, sx = 1, sy = 1): number {
  return polylinesLength(regionPolylines(region as Region), sx, sy);
}

/** The summed length of open lines, each a flat `[x0, y0, x1, y1, …]`, scaled per axis. */
function polylinesLength(lines: readonly ArrayLike<number>[], sx = 1, sy = 1): number {
  let len = 0;
  for (const line of lines) {
    for (let i = 2; i + 1 < line.length; i += 2) {
      len += Math.hypot((line[i] - line[i - 2]) * sx, (line[i + 1] - line[i - 1]) * sy);
    }
  }
  return len;
}

/** Whether the table measures `region` by its length: an open line or polyline, with no area. */
export function isLineRegion(region: Pick<Region, 'bounds'>): boolean {
  return regionPolylines(region as Region).length > 0 && !(regionAreaPx(region) > 0);
}

/**
 * A line's length for display: µm (mm from 1000 µm) when the pixel size is known, otherwise px.
 * Empty for a zero length.
 */
export function formatLength(region: Pick<Region, 'bounds'>, mpp: PixelSize = {}): string {
  return formatLinesLength(regionPolylines(region as Region), mpp);
}

function formatLinesLength(lines: readonly ArrayLike<number>[], mpp: PixelSize): string {
  const { mppX, mppY } = mpp;
  if (mppX && mppY && mppX > 0 && mppY > 0) {
    const um = polylinesLength(lines, mppX, mppY);
    if (!(um > 0)) return '';
    return um >= 1000 ? `${fmt(um / 1000)} mm` : `${fmt(um)} µm`;
  }
  const px = polylinesLength(lines);
  return px > 0 ? `${fmt(px)} px` : '';
}

/**
 * A region's measure for the table, its geometry walked once: the length of an open line or
 * polyline ({@link isLineRegion}, `line` true), else its area ({@link formatArea}).
 */
export function measureRegion(
  region: Pick<Region, 'bounds'>,
  mpp: PixelSize = {},
): { line: boolean; text: string } {
  const area = regionAreaPx(region);
  if (!(area > 0)) {
    const lines = regionPolylines(region as Region);
    if (lines.length) return { line: true, text: formatLinesLength(lines, mpp) };
  }
  return { line: false, text: formatArea(area, mpp) };
}

/** Exterior shoelace minus each hole, never negative; 0 for an open polyline. */
function polygonArea(p: Polygon): number {
  if (p.closed === false || (p.xpoints?.length ?? 0) < 3) return 0;
  let a = ringArea(p.xpoints, p.ypoints);
  if (p.holes) {
    for (const ring of p.holes)
      a -= ringArea(
        ring.map((pt) => pt[0]),
        ring.map((pt) => pt[1]),
      );
  }
  return Math.max(0, a);
}

/** Absolute shoelace area of one ring. */
function ringArea(xs: number[], ys: number[]): number {
  const n = xs?.length ?? 0;
  if (n < 3) return 0;
  let a = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) a += (xs[j] + xs[i]) * (ys[j] - ys[i]);
  return Math.abs(a / 2);
}

function fmt(n: number): string {
  return (n >= 1000 ? Math.round(n) : Math.round(n * 100) / 100).toLocaleString();
}
