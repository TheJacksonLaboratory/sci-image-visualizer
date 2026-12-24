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
  intersectRect,
  sampleCaptureRect,
} from '../segmentation/view-at-scale';
import type { SliceFileReader } from './slice-files';
import { channelsToRgba } from '../../implementations/tile-server/channel-region';
import { abortError } from '../../implementations/tile-server/transport';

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
   *  backend's loaded slices (`cache`), the tile server's crops (`tiles`) or each slice's own
   *  image file (`files`: every slice, the one on screen too), or chosen channels of a
   *  multichannel image read one by one (`channels`: every slice, see {@link ChannelReader}). */
  source: 'screen' | 'cache' | 'tiles' | 'files' | 'channels';
  /** Read slice `z` (a fresh buffer: it may be transferred to a worker). */
  read(z: number): Promise<FramePixels>;
}

/** What a stack read needs from the visualizer. */
export type StackSource = Pick<
  IVisualizer,
  'getDisplayedPixelData' | 'getDisplayedSourceRect' | 'getTrueImageSize' | 'getImageMeta' | 'cropImageRegion'
>;

/**
 * Chosen channels of a multichannel image: the `rect` area (full-resolution pixels) of slice
 * `z`, each channel as a gray plane of `width × height` bytes (`IVisualizer.readChannelRegion`).
 */
export type ChannelReader = (
  rect: ImageRect,
  width: number,
  height: number,
  z: number,
) => Promise<Uint8ClampedArray[] | null>;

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
 * - a stack whose slices are image files of their own (`files`, a local folder: no tile
 *   server holds it) is read from those files, every slice (the one on screen too), at full
 *   resolution up to {@link MAX_FRAME_PIXELS}: so its slices line up and are read alike.
 *
 * - chosen channels of a multichannel image (`channels`) are read on their own, every slice
 *   (the one on screen too), at the screen's detail up to {@link MAX_FRAME_PIXELS}, and laid
 *   in R, G and B as micro-sam lays an image's channels (see `channelsToRgba`): so the models
 *   see those channels, whatever the display shows.
 *
 * `factor` asks for more detail than the screen shows (zoomed out): the slices then come from the
 * tile server's crop at that scale, up to {@link MAX_FRAME_PIXELS}; without one, from the screen.
 *
 * `image` (its whole extent) lets `area` reach past the view, read at `factor` whatever the zoom:
 * from the channels, the slice files or the server's crop. Null when it has none of them.
 *
 * `area` (image coordinates) is a drawn region: the frames cover its part inside the
 * view. Null when nothing is on screen or the area misses the view.
 */
export async function openStackFrames(
  viz: StackSource,
  opts: {
    current: number;
    tiles?: TileAccessPort | null;
    area?: ImageRect | null;
    files?: SliceFileReader | null;
    channels?: ChannelReader | null;
    /** Image pixels per frame pixel wanted (1: full resolution), when the screen is coarser. */
    factor?: number;
    /** The server's crop of the slice on screen, for `factor`: absent or null while the screen
     *  shows other pixels than the server's (adjusted channels). */
    screenTiles?: TileAccessPort | null;
    image?: ImageRect | null;
  },
): Promise<StackFrames | null> {
  if (opts.image) return framesPastView(viz, opts, opts.image);
  const capture = captureView(viz);
  if (!capture) return null;
  const area = opts.area ? intersectRect(opts.area, capture.rect) : capture.rect;
  if (!area) return null;
  const box = { x0: area.x, y0: area.y, x1: area.x + area.width, y1: area.y + area.height };
  const depth = Math.max(1, currentSliceCount(viz));
  const onScreen = capture.rect.width / capture.width;
  const finest = Math.min(onScreen, opts.factor && opts.factor > 0 ? opts.factor : onScreen);
  if (opts.channels) {
    const factor = Math.max(finest, Math.sqrt((area.width * area.height) / MAX_FRAME_PIXELS));
    return channelFrames(opts.channels, area, factor, depth, opts.current);
  }
  if (opts.files && depth > 1) return fileFrames(opts.files, area, depth, opts.current);

  const served = opts.screenTiles
    ? await servedFrames(opts.screenTiles, area, finest, onScreen, depth, opts.current)
    : null;
  if (served) return served;

  // The slice on screen: the slide-crop, else the screen readback.
  let first: FramePixels;
  let rect: ImageRect;
  const crop = viz.cropImageRegion ? await viz.cropImageRegion(box, opts.current) : null;
  if (crop) {
    const o = crop.origin;
    rect = { x: o.x, y: o.y, width: crop.width * o.scaleX, height: crop.height * o.scaleY };
    first = capFrame(crop);
  } else {
    const factor = Math.max(onScreen, Math.sqrt((area.width * area.height) / MAX_FRAME_PIXELS));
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

/** {@link openStackFrames} with an `image`: `area` wherever it is, never from the screen. */
async function framesPastView(
  viz: StackSource,
  opts: Parameters<typeof openStackFrames>[1],
  image: ImageRect,
): Promise<StackFrames | null> {
  const area = opts.area ? intersectRect(opts.area, image) : image;
  if (!area) return null;
  const depth = Math.max(1, currentSliceCount(viz));
  const factor = Math.max(opts.factor ?? 1, Math.sqrt((area.width * area.height) / MAX_FRAME_PIXELS));
  if (opts.channels) return channelFrames(opts.channels, area, factor, depth, opts.current);
  if (opts.files && depth > 1) return fileFrames(opts.files, area, depth, opts.current);
  return opts.screenTiles ? servedFrames(opts.screenTiles, area, factor, Infinity, depth, opts.current) : null;
}

/** Every slice, the one on screen too, from the tile server's crop at `finest` image pixels per
 *  frame pixel; null when that is no finer than the screen, or the server has no crop. */
async function servedFrames(
  tiles: TileAccessPort,
  area: ImageRect,
  finest: number,
  onScreen: number,
  depth: number,
  current: number,
): Promise<StackFrames | null> {
  // Whole pixels, as the server crops them.
  const x = Math.round(area.x);
  const y = Math.round(area.y);
  const rect = {
    x,
    y,
    width: Math.max(1, Math.round(area.x + area.width) - x),
    height: Math.max(1, Math.round(area.y + area.height) - y),
  };
  const factor = Math.max(finest, Math.sqrt((rect.width * rect.height) / MAX_FRAME_PIXELS));
  if (factor >= onScreen * 0.98) return null;
  const width = Math.max(1, Math.round(rect.width / factor));
  const height = Math.max(1, Math.round(rect.height / factor));
  const first = await fetchCrop(tiles, rect, width, height, current);
  if (!first) return null;
  const read = async (z: number): Promise<FramePixels> => {
    if (z === current) return { ...first, data: first.data.slice() };
    const t = await fetchCrop(tiles, rect, first.width, first.height, z);
    if (!t) throw new Error(`Could not read slice ${z + 1} from the server.`);
    return t.width === first.width && t.height === first.height
      ? t
      : {
          data: downsampleRgba(t.data, t.width, t.height, first.width, first.height),
          width: first.width,
          height: first.height,
        };
  };
  return { depth, current, rect, width: first.width, height: first.height, source: 'tiles', read };
}

/** Every slice from its own file: the area on whole pixels, within {@link MAX_FRAME_PIXELS}. */
function fileFrames(files: SliceFileReader, area: ImageRect, depth: number, current: number): StackFrames {
  const x = Math.floor(area.x);
  const y = Math.floor(area.y);
  const rect = { x, y, width: Math.ceil(area.x + area.width) - x, height: Math.ceil(area.y + area.height) - y };
  const k = Math.min(1, Math.sqrt(MAX_FRAME_PIXELS / (rect.width * rect.height)));
  const width = Math.max(1, Math.floor(rect.width * k));
  const height = Math.max(1, Math.floor(rect.height * k));
  return { depth, current, rect, width, height, source: 'files', read: (z) => files(z, rect, width, height) };
}

/** Chosen channels of every slice, `factor` image pixels per frame pixel. */
function channelFrames(
  channels: ChannelReader,
  rect: ImageRect,
  factor: number,
  depth: number,
  current: number,
): StackFrames {
  const width = Math.max(1, Math.round(rect.width / factor));
  const height = Math.max(1, Math.round(rect.height / factor));
  return {
    depth,
    current,
    rect,
    width,
    height,
    source: 'channels',
    read: async (z) => {
      const planes = await channels(rect, width, height, z);
      if (!planes?.length) throw new Error(`Could not read the channels of slice ${z + 1}.`);
      return { data: channelsToRgba(planes, width, height), width, height };
    },
  };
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
    if (signal?.aborted) throw abortError();
    const f = await frames.read(z);
    hists = channelHistograms(f.data, f.width, f.height, hists);
  }
  return boundsFromHistograms(hists as Float64Array[]);
}
