import type { TileAccessPort } from '../../contracts/ports/tile-access.port';
import type { SamIntensityBounds } from '../../contracts/sam.contract';
import type { IVisualizer } from '../../contracts/visualizer.contract';
import { boundsFromHistograms, channelHistograms } from '../segmentation/sam2-onnx-core';
import {
  ImageRect,
  captureView,
  currentSliceCount,
  downsampleRgba,
  fetchCrop,
  sampleCaptureRect,
} from '../segmentation/view-at-scale';

/** RGBA pixels of one frame. */
export interface FramePixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * An area of the image, slice by slice: the view on screen (clipped to the image) or a
 * drawn region inside it, read from every slice of a stack the same way, so the slices
 * of a propagation or a 3-D run line up and are rendered alike. A frame pixel maps to
 * the image as `rect.x + px · rect.width / width` (the crop origin and scale).
 */
export interface StackFrames {
  /** Number of slices: 1 for a plain image, or when only the slice on screen can be read. */
  depth: number;
  /** The slice on screen. */
  current: number;
  /** The image area every frame covers, in full-resolution image pixels. */
  rect: ImageRect;
  /** Frame size in pixels. */
  width: number;
  height: number;
  /** Where the other slices come from: none (`screen`: the slice on screen only), the
   *  backend's loaded slices (`cache`) or the tile server's crops (`tiles`). */
  source: 'screen' | 'cache' | 'tiles';
  /** Read slice `z` (a fresh buffer: it may be transferred to a worker). */
  read(z: number): Promise<FramePixels>;
}

/** What a stack read needs from the visualizer. */
export type StackSource = Pick<
  IVisualizer,
  'getDisplayedPixelData' | 'getDisplayedSourceRect' | 'getTrueImageSize' | 'getImageMeta' | 'cropImageRegion'
>;

/** Most frame pixels: the model reads 1024² anyway, so a larger area is read coarser. */
export const MAX_FRAME_PIXELS = 2048 * 2048;

/**
 * Open an area of the view as a stack of frames, with the library's crop engines only:
 *
 * - the slice on screen is cut with the browser slide-crop, `IVisualizer.cropImageRegion`
 *   (the crop Cellpose-SAM's rectangles use), or, for a backend without one, from the
 *   screen readback (`captureView` + `sampleCaptureRect`);
 * - a stack's other slices come, slice by slice, from the same slide-crop when the
 *   backend holds that slice (Plotly's frames), else from the tile server's crop of the
 *   same area (`fetchCrop`), at the frame size, so every slice lines up. With neither,
 *   the stack has the one slice on screen.
 *
 * `area` (image coordinates) is a drawn region: the frames cover its part inside the
 * view. Null when nothing is on screen or the area misses the view.
 */
export async function openStackFrames(
  viz: StackSource,
  opts: { current: number; tiles?: TileAccessPort | null; area?: ImageRect | null },
): Promise<StackFrames | null> {
  const capture = captureView(viz);
  if (!capture) return null;
  const area = opts.area ? intersect(opts.area, capture.rect) : capture.rect;
  if (!area) return null;
  const box = { x0: area.x, y0: area.y, x1: area.x + area.width, y1: area.y + area.height };
  const depth = Math.max(1, currentSliceCount(viz));

  // The slice on screen: the slide-crop, else the screen readback.
  let first: FramePixels;
  let rect: ImageRect;
  const crop = viz.cropImageRegion ? await viz.cropImageRegion(box, opts.current) : null;
  if (crop) {
    const o = crop.origin;
    rect = { x: o.x, y: o.y, width: crop.width * o.scaleX, height: crop.height * o.scaleY };
    first = capFrame(crop);
  } else {
    const screenFactor = capture.rect.width / capture.width;
    const factor = Math.max(screenFactor, Math.sqrt((area.width * area.height) / MAX_FRAME_PIXELS));
    const sample = await sampleCaptureRect(capture, area, factor);
    rect = sample.rect;
    first = { data: sample.data, width: sample.width, height: sample.height };
  }
  const { width, height } = first;
  const fit = (p: FramePixels): FramePixels =>
    p.width === width && p.height === height
      ? p
      : { data: downsampleRgba(p.data, p.width, p.height, width, height), width, height };
  const copy = async (): Promise<FramePixels> => ({ data: first.data.slice(), width, height });
  const screenOnly: StackFrames = {
    depth: 1,
    current: opts.current,
    rect,
    width,
    height,
    source: 'screen',
    read: copy,
  };
  if (depth < 2) return screenOnly;

  // Other slices, each on its own: the slide-crop when the backend holds that slice,
  // else the tile server's crop of the same area. `source` names what the slice after
  // the one on screen comes from.
  const cropAt = crop && viz.cropImageRegion ? viz.cropImageRegion.bind(viz) : null;
  const tiles = opts.tiles ?? null;
  const other = (opts.current + 1) % depth;
  const cached = cropAt ? await cropAt(box, other) : null;
  if (cached || tiles) {
    return {
      depth,
      current: opts.current,
      rect,
      width,
      height,
      source: cached ? 'cache' : 'tiles',
      read: async (z) => {
        if (z === opts.current) return copy();
        const c = cropAt ? await cropAt(box, z) : null;
        if (c) return fit(c);
        if (!tiles) throw new Error(`Slice ${z + 1} is not loaded.`);
        const t = await fetchCrop(tiles, rect, width, height, z);
        if (!t) throw new Error(`Could not read slice ${z + 1} from the server.`);
        // A server rounds the size: bring it to the frame's, so every slice lines up.
        return fit(t);
      },
    };
  }
  // Only the slice on screen can be read: `current` still names it.
  return screenOnly;
}

/** A cut-out within {@link MAX_FRAME_PIXELS} (area-averaged down when larger). */
function capFrame(p: FramePixels): FramePixels {
  const n = p.width * p.height;
  if (n <= MAX_FRAME_PIXELS) return { data: p.data, width: p.width, height: p.height };
  const k = Math.sqrt(MAX_FRAME_PIXELS / n);
  const width = Math.max(1, Math.floor(p.width * k));
  const height = Math.max(1, Math.floor(p.height * k));
  return { data: downsampleRgba(p.data, p.width, p.height, width, height), width, height };
}

function intersect(a: ImageRect, b: ImageRect): ImageRect | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

/**
 * micro-sam2's volume normalisation: the 2nd/98th percentiles per channel pooled over
 * the stack, sampled on at most `maxSlices` evenly spaced slices (each read once more).
 */
export async function stackBounds(
  frames: StackFrames,
  maxSlices = 8,
  signal?: AbortSignal,
): Promise<SamIntensityBounds> {
  const n = Math.min(frames.depth, maxSlices);
  const picks = new Set<number>();
  for (let k = 0; k < n; k++) picks.add(Math.round((k * (frames.depth - 1)) / Math.max(1, n - 1)));
  let hists: Float64Array[] | undefined;
  for (const z of picks) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const f = await frames.read(z);
    hists = channelHistograms(f.data, f.width, f.height, hists);
  }
  return boundsFromHistograms(hists as Float64Array[]);
}
