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
  /** Where the slices come from: the screen (the slice on screen only) or server crops. */
  source: 'screen' | 'tiles';
  /** Read slice `z` (a fresh buffer: it may be transferred to a worker). */
  read(z: number): Promise<FramePixels>;
}

/** What a stack read needs from the visualizer. */
export type StackSource = Pick<
  IVisualizer,
  'getDisplayedPixelData' | 'getDisplayedSourceRect' | 'getTrueImageSize' | 'getImageMeta'
>;

/** Most frame pixels: the model reads 1024² anyway, so a larger area is read coarser. */
export const MAX_FRAME_PIXELS = 2048 * 2048;

/**
 * Open an area of the view as a stack of frames, with the library's crop engines: the
 * slice on screen is cut from the screen readback (`captureView` + `sampleCaptureRect`,
 * as Cellpose-SAM's whole-view run reads it), and a stack's slices are re-cropped on the
 * server at the same area and size (`fetchCrop`, the tile server's crop). Without tile
 * access a stack has the one slice on screen. `area` (image coordinates) is a drawn
 * region: the frames cover its part inside the view. Null when nothing is on screen
 * or the area misses the view.
 */
export async function openStackFrames(
  viz: StackSource,
  opts: { current: number; tiles?: TileAccessPort | null; area?: ImageRect | null },
): Promise<StackFrames | null> {
  const capture = captureView(viz);
  if (!capture) return null;
  const area = opts.area ? intersect(opts.area, capture.rect) : capture.rect;
  if (!area) return null;
  // The screen's own scale, or coarser to stay within MAX_FRAME_PIXELS.
  const screenFactor = capture.rect.width / capture.width;
  const factor = Math.max(screenFactor, Math.sqrt((area.width * area.height) / MAX_FRAME_PIXELS));
  // No tile access here: the slice on screen is read as displayed.
  const screen = await sampleCaptureRect(capture, area, factor);
  const { rect, width, height } = screen;
  const depth = Math.max(1, currentSliceCount(viz));
  const copy = async (): Promise<FramePixels> => ({ data: screen.data.slice(), width, height });
  if (depth > 1 && opts.tiles) {
    const tiles = opts.tiles;
    return {
      depth,
      current: opts.current,
      rect,
      width,
      height,
      source: 'tiles',
      read: async (z) => {
        const crop = await fetchCrop(tiles, rect, width, height, z);
        if (!crop) throw new Error(`Could not read slice ${z + 1} from the server.`);
        if (crop.width === width && crop.height === height) return crop;
        // A server rounds the size: bring it to the frame's, so every slice lines up.
        return { data: downsampleRgba(crop.data, crop.width, crop.height, width, height), width, height };
      },
    };
  }
  // Only the slice on screen can be read: `current` still names it.
  return { depth: 1, current: opts.current, rect, width, height, source: 'screen', read: copy };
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
