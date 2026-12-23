import { PlotType } from '../../contracts/plot-type';
import { bt601Luminance } from '../../contracts/intensity';
import { polygonCentroid } from '../region-centroids';

/**
 * Pluggable Plotly trace builders for the plot types added on top of the
 * original HEATMAP / SURFACE / RGB-image renderers.
 *
 * DESIGN / EXTRACTION ALIGNMENT
 * -----------------------------
 * Every function here is **pure** — it takes a `TraceBuildInput` and returns
 * Plotly trace dicts. There is no Angular, no RxJS and no service state, so
 * the builders are unit-testable on plain fixtures.
 *
 * Layouts are built in `plotly-layouts.ts` (from a context of live service
 * state); only TRACE building is pluggable here. To add a new plot type: write
 * a builder, register it in `PLOTLY_PLOT_TYPE_IMPLS`, and add a descriptor in
 * `contracts/plot-type.ts`.
 *
 * The original HEATMAP/SURFACE/RGB types have their own builders at the end of
 * this file ({@link buildHeatmapTraces}, {@link buildSurfaceTraces},
 * {@link buildRgbImageTraces}) — used by the initial render and the high-def
 * zoom re-render alike — but are NOT registered: they take the raw frames and
 * the active colormap, not a {@link TraceBuildInput}.
 */

/** Normalised input for a trace builder. Frames are per-z-plane matrices:
 *  grayscale cells are scalars, RGB cells are `[r, g, b]`. */
export interface TraceBuildInput {
  frames: any[];
  width: number;
  height: number;
  /** [xRatio, yRatio] — data units per pixel. */
  ratios: number[];
  /** [x0, x1, y0, y1] — true image extent in data units. */
  trueImageSize: number[];
  isGrayscale: boolean;
  /** Plotly colorscale value (e.g. from the active colormap). */
  colorscale: any;
  reversescale: boolean;
  /** Region polygons in data coords, for region-sourced plots (SCATTER). */
  regions: { xpoints: number[]; ypoints: number[] }[];
  /** Default marker/line colour for derived (non-image-LUT) traces. */
  shapeColor: string;
  /** ISOSURFACE intensity bounds (0–255): surfaces are drawn for values in
   *  [isoMin, isoMax], mapped straight onto Plotly's isomin/isomax. */
  isoMin: number;
  isoMax: number;
}

export type TraceBuilder = (input: TraceBuildInput) => any[];

export type PlotLayoutKind = '2d-image' | '2d-overlay' | '2d-chart' | '3d-volume';

export interface PlotlyPlotTypeImpl {
  buildTraces: TraceBuilder;
  /** Which layout `PlotlyService` should build for this type. */
  layoutKind: PlotLayoutKind;
  /** True for scene-based (3D) traces — picks the 3D Plotly config. */
  threeD: boolean;
}

// ── helpers ──────────────────────────────────────────────────────────────

/** Scalar value of a frame cell: `[r, g, b]` → BT.601 luminance, scalar as-is. */
function luminance(cell: any): number {
  if (Array.isArray(cell)) {
    return bt601Luminance(cell[0], cell[1], cell[2]);
  }
  return cell as number;
}

/** Project a frame to a scalar matrix (RGB → luminance, grayscale → as-is). */
function toScalarFrame(frame: any[], isGrayscale: boolean): number[][] {
  if (isGrayscale) return frame as number[][];
  return frame.map((row: any[]) => row.map(luminance));
}

/** Even stride that keeps an axis under `maxSamples` sample points. */
function strideFor(length: number, maxSamples: number): number {
  return Math.max(1, Math.ceil(length / maxSamples));
}

// ── builders ─────────────────────────────────────────────────────────────

/** Max cells per axis the contour grid is downsampled to. The heatmap trace can
 *  raster the full preview cheaply, but contour runs CPU marching-squares over
 *  every cell, so a full-resolution preview (~1000²) costs seconds. Contours
 *  interpolate, so a coarser grid looks the same while rendering near-instantly. */
const CONTOUR_MAX_SAMPLES = 400;

/** The weights of a cell's neighbours at distance 0, 1 and 2 (per axis) in {@link contourGrid}. */
const CONTOUR_SMOOTHING = [3, 2, 1];
/** Grids with fewer cells per axis are contoured as they are: too few cells for noise to be slow. */
const CONTOUR_SMOOTHING_MIN_CELLS = 64;

/**
 * Every `sx`-th column / `sy`-th row of a scalar matrix, each the weighted mean of the 5 × 5 cells
 * around it. Without the smoothing every noisy cell gets iso-lines of its own, and Plotly's tracing
 * of thousands of tiny loops blocks the page: 3 s per redraw of a 551 × 551 micro-CT slice, and a
 * redraw per step of a Min / Max drag. Only the sampled cells are computed.
 */
function contourGrid(matrix: number[][], sx: number, sy: number): number[][] {
  const height = matrix.length;
  const width = matrix[0]?.length ?? 0;
  const reach = Math.min(width, height) < CONTOUR_SMOOTHING_MIN_CELLS ? 0 : CONTOUR_SMOOTHING.length - 1;
  /** The weighted mean of `at(i)` for the i around `centre` that lie in [0, end). */
  const mean = (centre: number, end: number, at: (i: number) => number): number => {
    let sum = 0;
    let weights = 0;
    for (let i = Math.max(0, centre - reach); i <= Math.min(end - 1, centre + reach); i++) {
      const w = CONTOUR_SMOOTHING[Math.abs(i - centre)];
      sum += w * at(i);
      weights += w;
    }
    return sum / weights;
  };
  // Rows first, at the sampled columns; then down the columns, at the sampled rows.
  const rows = matrix.map((row) => {
    const out: number[] = [];
    for (let c = 0; c < width; c += sx) out.push(reach ? mean(c, width, (i) => row[i]) : row[c]);
    return out;
  });
  const grid: number[][] = [];
  for (let r = 0; r < height; r += sy) {
    grid.push(reach ? rows[r].map((_v, c) => mean(r, height, (i) => rows[i][c])) : rows[r]);
  }
  return grid;
}

/** CONTOUR — per-frame iso-contours over a downsampled scalar matrix. Mirrors
 *  the heatmap trace geometry (x0/dx/y0/dy) so it lines up with the image axes;
 *  the stride scales dx/dy so the coarser grid still spans the true extent. */
function buildContourTraces(input: TraceBuildInput): any[] {
  // Sample k is cell k·stride, so the samples keep the cells' centres.
  const x0 = firstCellCentre(input.trueImageSize[0], input.ratios[0]);
  const y0 = firstCellCentre(input.trueImageSize[2], input.ratios[0]);
  return input.frames.map((frame, index) => {
    const scalar = toScalarFrame(frame, input.isGrayscale);
    const height = scalar.length;
    const width = height > 0 ? scalar[0].length : 0;
    const sx = strideFor(width, CONTOUR_MAX_SAMPLES);
    const sy = strideFor(height, CONTOUR_MAX_SAMPLES);
    return {
      x0,
      dx: input.ratios[0] * sx,
      y0,
      dy: input.ratios[0] * sy,
      z: contourGrid(scalar, sx, sy),
      type: 'contour',
      hoverinfo: 'none',
      colorscale: input.colorscale,
      reversescale: input.reversescale,
      contours: { coloring: 'heatmap' },
      // Cap the level count so it doesn't scale with the (now coarser) grid.
      ncontours: 15,
      name: `Slice ${index + 1}`,
      visible: index === 0,
    };
  });
}

/** SCATTER — region centroids as labelled markers (region-sourced). */
function buildScatterTraces(input: TraceBuildInput): any[] {
  const xs: number[] = [];
  const ys: number[] = [];
  const text: string[] = [];
  input.regions.forEach((poly, i) => {
    const c = polygonCentroid(poly.xpoints, poly.ypoints);
    if (!c) return;
    xs.push(c[0]);
    ys.push(c[1]);
    text.push(`R${i + 1}`);
  });
  return [
    {
      x: xs,
      y: ys,
      text,
      type: 'scatter',
      mode: 'markers+text',
      textposition: 'top center',
      marker: { size: 10, color: input.shapeColor, line: { color: '#000', width: 1 } },
      name: 'Region centroids',
    },
  ];
}

/**
 * Collect a downsampled regular grid of voxels across the z-stack.
 * Returns parallel flat arrays suitable for both scatter3d and isosurface.
 * A single-frame image is thickened to two z-planes so 3D traces render.
 */
function sampleVolume(input: TraceBuildInput, maxXY: number, maxZ: number) {
  let frames = input.frames.map((f) => toScalarFrame(f, input.isGrayscale));
  if (frames.length < 2) frames = [frames[0] || [], frames[0] || []];

  const height = frames[0].length;
  const width = height > 0 ? frames[0][0].length : 0;
  const sx = strideFor(width, maxXY);
  const sy = strideFor(height, maxXY);
  const sz = strideFor(frames.length, maxZ);

  const x: number[] = [];
  const y: number[] = [];
  const z: number[] = [];
  const value: number[] = [];
  for (let zi = 0; zi < frames.length; zi += sz) {
    for (let yi = 0; yi < height; yi += sy) {
      const rowArr = frames[zi][yi] || [];
      for (let xi = 0; xi < width; xi += sx) {
        x.push(xi * input.ratios[0]);
        y.push(yi * input.ratios[0]);
        z.push(zi);
        value.push(rowArr[xi]);
      }
    }
  }
  return { x, y, z, value };
}

/** SCATTER3D — downsampled voxels as intensity-coloured 3D markers. */
function buildScatter3dTraces(input: TraceBuildInput): any[] {
  const { x, y, z, value } = sampleVolume(input, 48, 40);
  return [
    {
      type: 'scatter3d',
      mode: 'markers',
      x,
      y,
      z,
      marker: {
        size: 2,
        color: value,
        colorscale: input.colorscale,
        reversescale: input.reversescale,
        opacity: 0.8,
      },
      name: 'Voxels',
    },
  ];
}

/** ISOSURFACE — iso-intensity surfaces over the downsampled volume grid.
 *  isomin/isomax come straight from the toolbar range slider (0–255). */
function buildIsosurfaceTraces(input: TraceBuildInput): any[] {
  const { x, y, z, value } = sampleVolume(input, 40, 40);
  // The caller (PlotlyService) maps the 0–255 slider onto the volume's real
  // intensity range before this runs, so the band always sits inside the data.
  // We only guard ordering here.
  const isoMin = Math.min(input.isoMin, input.isoMax);
  const isoMax = Math.max(input.isoMin, input.isoMax);
  return [
    {
      type: 'isosurface',
      x,
      y,
      z,
      value,
      isomin: isoMin,
      isomax: isoMax,
      // A few nested levels (not just the two band extremes): even if an extreme
      // grazes the data edge and draws nothing, an interior level still renders,
      // so the volume is never silently empty.
      surface: { count: 3 },
      colorscale: input.colorscale,
      reversescale: input.reversescale,
      opacity: 0.6,
      caps: { x: { show: false }, y: { show: false }, z: { show: false } },
      name: 'Isosurface',
    },
  ];
}

/** Registry of the pluggable (non-original) plot types. */
export const PLOTLY_PLOT_TYPE_IMPLS: Partial<Record<PlotType, PlotlyPlotTypeImpl>> = {
  [PlotType.CONTOUR]: { buildTraces: buildContourTraces, layoutKind: '2d-image', threeD: false },
  [PlotType.SCATTER]: { buildTraces: buildScatterTraces, layoutKind: '2d-overlay', threeD: false },
  [PlotType.SCATTER3D]: { buildTraces: buildScatter3dTraces, layoutKind: '3d-volume', threeD: true },
  [PlotType.ISOSURFACE]: { buildTraces: buildIsosurfaceTraces, layoutKind: '3d-volume', threeD: true },
};

// ── HEATMAP / SURFACE / RGB image (the original renderers) ─────────────────

/**
 * Plotly centres cell i on `x0 + i·dx`. Image pixel i covers `[i, i + 1)` on every backend (OSD
 * and napari draw it there, and the tools, regions and GeoJSON use that frame), so the first cell
 * is centred half a cell in from the image's (or the zoom crop's) corner.
 */
function firstCellCentre(corner: number, step: number): number {
  return corner + step / 2;
}

/**
 * One grayscale heatmap trace per z-plane, only the first visible (the layout's
 * slider switches them). `trueImgSize` is [x0, x1, y0, y1]; `ratios` the data
 * units per pixel. No per-cell hover text: building it for every pixel is too slow.
 */
export function buildHeatmapTraces(
  frames: any[],
  trueImgSize: number[],
  ratios: number[],
  colorscale: unknown,
  reversescale: boolean,
): any[] {
  return frames.map((z, index) => ({
    x0: firstCellCentre(trueImgSize[0], ratios[0]),
    dx: ratios[0],
    y0: firstCellCentre(trueImgSize[2], ratios[0]),
    dy: ratios[0],
    z,
    type: 'heatmap',
    hoverinfo: 'none',
    colorscale,
    reversescale,
    name: `Slice ${index + 1}`,
    visible: index === 0,
  }));
}

/** One grayscale surface trace per frame, coloured by the active colormap. */
export function buildSurfaceTraces(frames: any[], colorscale: unknown, reversescale: boolean): any[] {
  return frames.map((z) => ({ z, type: 'surface', colorscale, reversescale }));
}

/** One RGB `image` trace per z-plane (width × height pixels), only the first visible. With
 *  `sources`, each plane draws its PNG data URI instead of its `z` cells (the browser draws it;
 *  Plotly paints `z` one rectangle per pixel). */
export function buildRgbImageTraces(
  frames: any[],
  trueImgSize: number[],
  ratios: number[],
  width: number,
  height: number,
  sources?: string[],
): any[] {
  return frames.map((z, index) => ({
    x0: firstCellCentre(trueImgSize[0], ratios[0]),
    dx: ratios[0],
    y0: firstCellCentre(trueImgSize[2], ratios[0]),
    dy: ratios[0],
    x: Array.from(Array(width).keys()),
    y: Array.from(Array(height).keys()),
    ...(sources ? { source: sources[index] } : { z }),
    hoverinfo: 'none', // no per-cell hover text: too slow for every pixel
    type: 'image',
    name: `Slice ${index + 1}`,
    visible: index === 0,
  }));
}
