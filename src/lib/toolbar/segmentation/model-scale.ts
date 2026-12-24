import type { ImageRect } from './view-at-scale';

/**
 * The scale the segmentation models read the image at, whatever the zoom: Cellpose-SAM with its
 * cells at {@link CELLPOSE_TARGET_DIAMETER_PX}, the SAM models in a field of the size they were
 * trained on ({@link promptField}).
 */

/** The cell diameter, in pixels, cellpose-SAM segments best (its training median). */
export const CELLPOSE_TARGET_DIAMETER_PX = 30;

/**
 * Smallest cell kept, as a fraction of the cell diameter. Cellpose-SAM traces small rings on blank
 * background, in a grid at its patch spacing (about 15 px² each, against ~3000 px² for 30 µm cells
 * at 0.48 µm/px), and they outnumbered the real cells of a sparse view. A cell is not a third of
 * the size it was asked for, so masks narrower than that are dropped.
 */
export const CELLPOSE_MIN_CELL_FRACTION = 1 / 3;

/**
 * The smallest mask kept, in label pixels: a disc {@link CELLPOSE_MIN_CELL_FRACTION} of the cell
 * diameter across. `diameter` is in label pixels; without one, the segmenter assumes
 * {@link CELLPOSE_TARGET_DIAMETER_PX}. Never under 10 px, the tracer's own floor.
 */
export function minCellPixels(diameter: number | null | undefined): number {
  const d = diameter && diameter > 0 ? diameter : CELLPOSE_TARGET_DIAMETER_PX;
  return Math.max(10, Math.round(Math.PI * ((d * CELLPOSE_MIN_CELL_FRACTION) / 2) ** 2));
}

/** Full-resolution view area (36 MP, e.g. 6000²) segmented at full resolution. */
export const CELLPOSE_MAX_VIEW_PIXELS = 36_000_000;

/**
 * Pixels the network sees in one whole-view run, once cells are brought to
 * {@link CELLPOSE_TARGET_DIAMETER_PX} (about 600 of its 256² tiles). A view whose cells
 * would need more is segmented with smaller cells than the network's best size.
 */
export const CELLPOSE_MAX_NETWORK_PIXELS = 40_000_000;

/** Tile side in sample pixels: the largest that cellpose-js may rescale (4096² limit). */
const MAX_TILE_SIDE = 2048;
const MIN_TILE_SIDE = 512;

/** One tile of a whole-view run: the area segmented, and the core whose cells it keeps. */
export interface ViewTile {
  rect: ImageRect;
  core: ImageRect;
  /** The core is the last in its row / column: its far edge is inclusive. */
  lastX: boolean;
  lastY: boolean;
}

/** How a whole-view run reads and splits the view. */
export interface ViewTilePlan {
  /** Image pixels per sample pixel (1 = full resolution). */
  factor: number;
  /** Cell diameter in full-resolution pixels, or null to segment as displayed. */
  diameterPx: number | null;
  /** ≥ 1: the diameter handed to the segmenter is scaled up by this, so its network sees
   *  smaller cells (fewer pixels) when the view's cells would exceed the network budget. */
  shrink: number;
  tiles: ViewTile[];
  /** The view is read below the cells' best scale. */
  coarse: boolean;
}

/**
 * Plan a whole-view run over `rect` (full-resolution image pixels; `screenWidth` screen
 * pixels across). With a diameter: full resolution up to `maxPixels` of area, then
 * coarser; overlapping tiles sized so the segmenter's rescale of each stays within
 * 4096², with a margin of 1.5 cell diameters. Without one: the screen's own scale.
 */
export function planViewTiles(
  rect: ImageRect,
  screenWidth: number,
  diameterPx: number | null,
  maxPixels = CELLPOSE_MAX_VIEW_PIXELS,
): ViewTilePlan {
  const d = diameterPx && diameterPx > 0 ? diameterPx : null;
  const area = rect.width * rect.height;
  let factor: number;
  let shrink = 1;
  let coarse = false;
  if (d) {
    factor = Math.max(1, Math.sqrt(area / maxPixels));
    const network = area * (CELLPOSE_TARGET_DIAMETER_PX / d) ** 2;
    if (network > CELLPOSE_MAX_NETWORK_PIXELS) shrink = Math.sqrt(network / CELLPOSE_MAX_NETWORK_PIXELS);
    // Below the cells' scale when the sample is coarser than the network needs, or the
    // network gets smaller cells than its best size.
    coarse = factor > Math.max(1, d / CELLPOSE_TARGET_DIAMETER_PX) * 1.02 || shrink > 1.02;
  } else {
    factor = rect.width / screenWidth;
  }
  // The diameter the segmenter gets, in sample pixels; it rescales by 30 / that.
  const passed = d ? (d * shrink) / factor : CELLPOSE_TARGET_DIAMETER_PX;
  const side = Math.round(
    Math.min(MAX_TILE_SIDE, Math.max(MIN_TILE_SIDE, 4096 * Math.min(1, passed / CELLPOSE_TARGET_DIAMETER_PX))),
  );
  const margin = Math.ceil(Math.max(32, 1.5 * passed)) * factor;
  const sideImg = side * factor;
  const coreSide = Math.max(sideImg - 2 * margin, sideImg / 2);
  const nx = Math.max(1, Math.ceil(rect.width / coreSide));
  const ny = Math.max(1, Math.ceil(rect.height / coreSide));
  const cw = rect.width / nx;
  const ch = rect.height / ny;
  const tiles: ViewTile[] = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const core = { x: rect.x + i * cw, y: rect.y + j * ch, width: cw, height: ch };
      const x0 = Math.max(rect.x, core.x - margin);
      const y0 = Math.max(rect.y, core.y - margin);
      const x1 = Math.min(rect.x + rect.width, core.x + cw + margin);
      const y1 = Math.min(rect.y + rect.height, core.y + ch + margin);
      tiles.push({
        rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
        core,
        lastX: i === nx - 1,
        lastY: j === ny - 1,
      });
    }
  }
  return { factor, diameterPx: d, shrink, tiles, coarse };
}

/**
 * The cell diameter in full-resolution image pixels: from µm when the image has a
 * pixel size (`mpp`, µm per pixel), else the pixel setting. Null means "as displayed".
 */
export function cellDiameterPx(params: Record<string, unknown>, mpp: number | null): number | null {
  const um = Number(params['cellDiameterUm'] ?? 0);
  const px = Number(params['cellDiameterPx'] ?? 0);
  const d = mpp && mpp > 0 ? um / mpp : px;
  return Number.isFinite(d) && d > 0 ? d : null;
}

/** The part of a tile whose objects it keeps, so one on a seam is kept once. */
export type TileCore = Pick<ViewTile, 'core' | 'lastX' | 'lastY'>;

/** Whether (`cx`, `cy`) lies in a tile's core (half-open, closed on the plan's far edges). */
export function inCore(cx: number, cy: number, { core, lastX, lastY }: TileCore): boolean {
  const x1 = core.x + core.width;
  const y1 = core.y + core.height;
  return cx >= core.x && cy >= core.y && (lastX ? cx <= x1 : cx < x1) && (lastY ? cy <= y1 : cy < y1);
}

/**
 * The side, in full-resolution image pixels, of the area a SAM model reads around a prompt.
 * Every input is resized to 1024 px, and micro-sam reads an image over 768 px in tiles of 512
 * px (the models' training patch) with 128 px around them: 768 px of the image at a time.
 */
export const SAM_FIELD_PX = 768;

/** How far inside its field a prompt is kept (micro-sam's halo), unless the view ends there. */
export const SAM_FIELD_HALO_PX = 128;

/**
 * The area to read for a prompt over `prompt` (a box, or a point of no size) in a view of `view`:
 * a square of `side` image pixels, or twice the prompt when that is larger, centred on the prompt
 * and moved inside the view. The whole view when it is no larger than that.
 */
export function promptField(prompt: ImageRect, view: ImageRect, side = SAM_FIELD_PX): ImageRect {
  const s = Math.max(side, 2 * Math.max(prompt.width, prompt.height));
  const axis = (p: number, size: number, v: number, extent: number): [number, number] => {
    if (extent <= s) return [v, extent];
    return [Math.min(Math.max(p + size / 2 - s / 2, v), v + extent - s), s];
  };
  const [x, width] = axis(prompt.x, prompt.width, view.x, view.width);
  const [y, height] = axis(prompt.y, prompt.height, view.y, view.height);
  return { x, y, width, height };
}

/** Whether `prompt` lies in `field` with the halo to spare on every side the view goes on. */
export function wellInside(prompt: ImageRect, field: ImageRect, view: ImageRect): boolean {
  const eps = 1;
  const low = (p: number, f: number, v: number) => p >= f + (f <= v + eps ? 0 : SAM_FIELD_HALO_PX);
  const high = (p: number, f: number, v: number) => p <= f - (f >= v - eps ? 0 : SAM_FIELD_HALO_PX);
  return (
    low(prompt.x, field.x, view.x) &&
    low(prompt.y, field.y, view.y) &&
    high(prompt.x + prompt.width, field.x + field.width, view.x + view.width) &&
    high(prompt.y + prompt.height, field.y + field.height, view.y + view.height)
  );
}

/** Whether `box` reaches an edge of `field` inside `view`: the object may go on past it. */
export function cutByField(box: ImageRect, field: ImageRect, view: ImageRect, margin: number): boolean {
  return (
    (box.x <= field.x + margin && field.x > view.x + margin) ||
    (box.y <= field.y + margin && field.y > view.y + margin) ||
    (box.x + box.width >= field.x + field.width - margin &&
      field.x + field.width < view.x + view.width - margin) ||
    (box.y + box.height >= field.y + field.height - margin &&
      field.y + field.height < view.y + view.height - margin)
  );
}

/**
 * The areas of `image` to read for objects with these bounding boxes: {@link SAM_FIELD_PX} fields
 * on a grid fixed to the image (micro-sam's tiles: 512 px and 128 px around them), so an object is
 * read alike whatever is on screen. An object belongs to the tile its centre is in; one reaching
 * past that tile's field gets one of its own, twice its size. `members` index `boxes`.
 */
export function objectFields(
  boxes: readonly ImageRect[],
  image: ImageRect,
): { field: ImageRect; members: number[] }[] {
  const tile = SAM_FIELD_PX - 2 * SAM_FIELD_HALO_PX;
  const shared = new Map<string, { field: ImageRect; members: number[] }>();
  const own: { field: ImageRect; members: number[] }[] = [];
  boxes.forEach((b, k) => {
    const middle = (p: number, size: number, start: number) =>
      (Math.floor((p + size / 2 - start) / tile) + 0.5) * tile + start;
    const at = { x: middle(b.x, b.width, image.x), y: middle(b.y, b.height, image.y), width: 0, height: 0 };
    const field = promptField(at, image);
    const whole = !cutByField(b, field, image, 0);
    const key = `${field.x}|${field.y}`;
    const f = whole ? shared.get(key) : undefined;
    if (f) f.members.push(k);
    else if (whole) shared.set(key, { field, members: [k] });
    else own.push({ field: promptField(b, image), members: [k] });
  });
  return [...shared.values(), ...own];
}
