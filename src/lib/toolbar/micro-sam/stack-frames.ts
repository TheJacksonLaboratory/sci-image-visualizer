import type { IImageInfo } from '../../contracts/image.contract';
import type { TileAccessPort } from '../../contracts/ports/tile-access.port';
import type { SamIntensityBounds } from '../../contracts/sam.contract';
import type { IVisualizer } from '../../contracts/visualizer.contract';
import { boundsFromHistograms, channelHistograms } from '../segmentation/sam2-onnx-core';
import { ImageRect, ViewCapture, captureView, currentSliceCount, fetchCrop } from '../segmentation/view-at-scale';

/** RGBA pixels of one frame. */
export interface FramePixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * The view on screen, slice by slice: the area the user sees (clipped to the image),
 * at the size it is displayed, read from every slice of a stack the same way, so the
 * slices of a propagation or a 3-D run line up and are rendered alike.
 */
export interface StackFrames {
  /** Number of slices (1 for a plain image). */
  depth: number;
  /** The slice on screen. */
  current: number;
  /** The image area every frame covers, in full-resolution image pixels. */
  rect: ImageRect;
  /** Frame size in pixels. */
  width: number;
  height: number;
  /** Where the slices other than the one on screen come from (`screen`: only the one on screen). */
  source: 'screen' | 'tiles' | 'urls';
  /** Read slice `z` (a fresh buffer: it may be transferred to a worker). */
  read(z: number): Promise<FramePixels>;
}

/** What a stack read needs from the visualizer. */
export type StackSource = Pick<
  IVisualizer,
  'getDisplayedPixelData' | 'getDisplayedSourceRect' | 'getTrueImageSize' | 'getImageMeta'
>;

/** Most frame pixels: the model reads 1024² anyway, so a larger screen is shrunk to this. */
export const MAX_FRAME_PIXELS = 2048 * 2048;

/**
 * Open the view as a stack of frames. Slices other than the one on screen are read
 * through the host's tile access (a server-side crop of the same area) or, for an
 * image without a tile server, from the slice's own image URL; when there is neither,
 * the stack has the one slice on screen. With a stack source, every slice — the one
 * on screen too — comes from it, so they all have the same rendering.
 */
export function openStackFrames(
  viz: StackSource,
  opts: { current: number; imageInfo?: IImageInfo | null; tiles?: TileAccessPort | null },
): StackFrames | null {
  const capture = captureView(viz);
  if (!capture) return null;
  const depth = Math.max(1, currentSliceCount(viz));
  const { width, height } = frameSize(capture);
  const rect = capture.rect;
  const urls = opts.imageInfo?.urls ?? [];
  const screen = (): FramePixels => ({ ...shrink(capture, width, height) });
  if (depth === 1) {
    return { depth, current: 0, rect, width, height, source: 'screen', read: async () => screen() };
  }
  if (opts.tiles) {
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
        return fitTo(crop, width, height);
      },
    };
  }
  if (urls.length >= depth) {
    const decoded = new UrlImageCache(2);
    const trueSize = viz.getTrueImageSize?.() ?? null;
    return {
      depth,
      current: opts.current,
      rect,
      width,
      height,
      source: 'urls',
      read: async (z) => decoded.crop(urls[z], rect, width, height, trueSize),
    };
  }
  return { depth: 1, current: 0, rect, width, height, source: 'screen', read: async () => screen() };
}

/** The frame size: the capture's, shrunk to {@link MAX_FRAME_PIXELS}. */
function frameSize(capture: ViewCapture): { width: number; height: number } {
  const n = capture.width * capture.height;
  if (n <= MAX_FRAME_PIXELS) return { width: capture.width, height: capture.height };
  const k = Math.sqrt(MAX_FRAME_PIXELS / n);
  return {
    width: Math.max(1, Math.floor(capture.width * k)),
    height: Math.max(1, Math.floor(capture.height * k)),
  };
}

/** The capture's pixels at `width × height` (box-averaged when smaller; a copy). */
function shrink(capture: ViewCapture, width: number, height: number): FramePixels {
  if (width === capture.width && height === capture.height) {
    return { data: capture.screen.slice(), width, height };
  }
  return { data: boxResize(capture.screen, capture.width, capture.height, width, height), width, height };
}

/** A crop that came back at another size (a server rounds) brought to `width × height`. */
function fitTo(p: FramePixels, width: number, height: number): FramePixels {
  if (p.width === width && p.height === height) return p;
  return { data: boxResize(p.data, p.width, p.height, width, height), width, height };
}

/** Area-average (shrinking) / nearest (enlarging) RGBA resize. */
export function boxResize(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(dw * dh * 4);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * fy);
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * fy)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * fx);
      const x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * fx)));
      const acc = [0, 0, 0, 0];
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * sw + xx) * 4;
          acc[0] += src[i];
          acc[1] += src[i + 1];
          acc[2] += src[i + 2];
          acc[3] += src[i + 3];
          n++;
        }
      }
      const o = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) out[o + c] = acc[c] / n;
    }
  }
  return out;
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

/** Decoded slice images by URL (a couple at a time), cropped to the view on demand. */
class UrlImageCache {
  private readonly cache = new Map<string, Promise<ImageBitmap>>();
  constructor(private readonly size: number) {}

  async crop(
    url: string,
    rect: ImageRect,
    width: number,
    height: number,
    trueSize: { width: number; height: number } | null,
  ): Promise<FramePixels> {
    const bitmap = await this.get(url);
    // The URL may be a downsample of the full-resolution image.
    const sx = trueSize ? bitmap.width / trueSize.width : 1;
    const sy = trueSize ? bitmap.height / trueSize.height : 1;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2-D canvas to read the slice with.');
    ctx.drawImage(bitmap, rect.x * sx, rect.y * sy, rect.width * sx, rect.height * sy, 0, 0, width, height);
    return { data: ctx.getImageData(0, 0, width, height).data, width, height };
  }

  private get(url: string): Promise<ImageBitmap> {
    let p = this.cache.get(url);
    if (p) {
      this.cache.delete(url);
      this.cache.set(url, p);
      return p;
    }
    p = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`Could not read ${url}: HTTP ${r.status}`);
        return r.blob();
      })
      .then((b) => createImageBitmap(b));
    this.cache.set(url, p);
    p.catch(() => this.cache.delete(url));
    while (this.cache.size > this.size) {
      const oldest = this.cache.keys().next().value as string;
      this.cache
        .get(oldest)
        ?.then((b) => b.close?.())
        .catch(() => undefined);
      this.cache.delete(oldest);
    }
    return p;
  }
}
