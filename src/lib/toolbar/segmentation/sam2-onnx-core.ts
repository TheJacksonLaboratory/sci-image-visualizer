import type { SamInputGeometry, SamIntensityBounds, SamPrompt } from '../../contracts/sam.contract';

/**
 * DOM-free SAM2 primitives (micro-sam2 / SAM 2.1 Hiera), shared by the SAM Web
 * Worker and the in-process session, like `sam-onnx-core` is for SAM1. Nothing
 * here may import Angular, the DOM or onnxruntime-web: the worker bundles it and
 * the specs run it in jsdom.
 *
 * SAM2 differs from SAM1 in three ways that matter here:
 *  - The image is fitted into a `size`×`size` square, stretched (stock SAM 2.1) or
 *    longest side + padding (micro-sam2), scaled to [0, 1] (micro-sam2: between its
 *    2nd and 98th percentiles) and normalised with the ImageNet mean/std.
 *  - The vision encoder returns three FPN levels (`feats0..2`) and their position
 *    encodings (`pos0..2`). The mask decoder takes all three; the memory graphs take
 *    the top level (`feats2`, 256 channels at 64×64).
 *  - On a frame without memory (a single image, or the prompted frame of a stack),
 *    the model adds a learned `no_memory_embedding` to `feats2` before decoding. That
 *    vector is in no graph; it ships in the model's `bank_constants.json`.
 */

/** ImageNet mean/std, as SAM2's image processor uses them (on [0, 1] pixels). */
export const SAM2_PIXEL_MEAN = [0.485, 0.456, 0.406];
export const SAM2_PIXEL_STD = [0.229, 0.224, 0.225];

/** Point labels of SAM2's prompt encoder: box corners are points labelled 2 and 3. */
export const SAM2_LABEL_BOX_TOP_LEFT = 2;
export const SAM2_LABEL_BOX_BOTTOM_RIGHT = 3;
/** Label of an empty (not-a-point) prompt slot. */
export const SAM2_LABEL_NOT_A_POINT = -1;

/**
 * How an image is fitted into the model's `size`×`size` input:
 *  - `square`: stretched to the square (aspect not kept), as stock SAM 2.1 does;
 *  - `longest`: the longest side resized to `size`, aspect kept, zero-padded at the
 *    bottom/right, as micro-sam2 trains and predicts (`ResizeLongestSideTransforms`).
 */
export type Sam2ResizeMode = 'square' | 'longest';

/** Where an image sits in the model's input square, and how its coordinates map there. */
export type Sam2Geometry = SamInputGeometry;

/** The geometry of a `width`×`height` image in a `size`² input. */
export function sam2Geometry(width: number, height: number, size: number, mode: Sam2ResizeMode): Sam2Geometry {
  if (mode === 'square') {
    return {
      size,
      imageWidth: width,
      imageHeight: height,
      sx: size / width,
      sy: size / height,
      contentWidth: size,
      contentHeight: size,
    };
  }
  // micro-sam's get_preprocess_shape: int(old * scale + 0.5).
  const scale = size / Math.max(width, height);
  return {
    size,
    imageWidth: width,
    imageHeight: height,
    sx: scale,
    sy: scale,
    contentWidth: Math.min(size, Math.floor(width * scale + 0.5)),
    contentHeight: Math.min(size, Math.floor(height * scale + 0.5)),
  };
}

/** A float tensor as the graphs exchange it: data plus dims. */
export interface Tensor32 {
  data: Float32Array;
  dims: number[];
}

/** The vision encoder's output for one image: three FPN levels and their position encodings. */
export interface Sam2Features {
  /** `[feats0, feats1, feats2]`, each `(1, C, H, W)`. */
  feats: Tensor32[];
  /** `[pos0, pos1, pos2]`, each `(1, C, H, W)`. */
  pos: Tensor32[];
  /** Where the image sits in the input square (and its size in pixels). */
  geometry: Sam2Geometry;
}

/** What the mask decoder returns for one object (the best of its multimask output). */
export interface Sam2DecoderOutput {
  /** `(1, 1, S, S)` mask logits at the model's input size (1024²). */
  highResMasks: Tensor32;
  /** IoU estimate of the chosen mask. */
  iou: number;
  /** `(hidden,)` object pointer, for the memory bank. */
  objectPointer: Float32Array;
  /** > 0 when the object is visible on this frame. */
  objectScore: number;
}

/** What the SAM2 engine (`Sam2Engine.load`) needs to build a model's sessions. */
export interface Sam2LoadRequest {
  encoderUrl: string;
  decoderUrl: string;
  memoryAttentionUrl: string;
  memoryEncoderUrl: string;
  bankConstantsUrl: string;
  /** Single-mask decoder (boxes, several points); absent → the multimask decoder. */
  singleDecoderUrl?: string;
  /** The UniSAM2 automatic-segmentation head; absent → no automatic segmentation. */
  autoDecoderUrl?: string;
  constantsUrl: string;
  revision?: string;
  /** Execution providers of the vision encoder. */
  encoderProviders: string[];
  /** Execution providers of the memory attention, memory encoder and multimask decoder;
   *  default the encoder's. (The single-mask decoder always runs on WASM.) */
  graphProviders?: string[];
  /** Defaults from the model entry, used when constants.json has no `preprocess`. */
  resize: Sam2ResizeMode;
  percentileNormalize: boolean;
}

/** Per-channel (RGB) intensity bounds mapped to 0 and 1 before the encoder. */
export type PercentileBounds = SamIntensityBounds;

/**
 * The 2nd/98th (by default) percentiles of each RGB channel of an RGBA image, with
 * numpy's linear interpolation: micro-sam2 maps them to 0 and 1 (`normalize_raw`).
 * Exact for 8-bit data (a histogram, no sort).
 */
export function percentileBounds(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  lowerPercentile = 2,
  upperPercentile = 98,
): PercentileBounds {
  return boundsFromHistograms(channelHistograms(data, width, height), lowerPercentile, upperPercentile);
}

/** Per-channel (RGB) 256-bin histograms of an RGBA image, added into `into` when given. */
export function channelHistograms(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  into?: Float64Array[],
): Float64Array[] {
  const hists = into ?? [new Float64Array(256), new Float64Array(256), new Float64Array(256)];
  const n = width * height;
  for (let i = 0; i < n; i++) {
    hists[0][data[i * 4]]++;
    hists[1][data[i * 4 + 1]]++;
    hists[2][data[i * 4 + 2]]++;
  }
  return hists;
}

/** Percentile bounds from per-channel histograms (several frames' pooled: a volume's bounds). */
export function boundsFromHistograms(
  hists: Float64Array[],
  lowerPercentile = 2,
  upperPercentile = 98,
): PercentileBounds {
  const lower: number[] = [];
  const upper: number[] = [];
  for (const hist of hists) {
    let n = 0;
    for (let v = 0; v < 256; v++) n += hist[v];
    const at = (q: number): number => {
      const pos = (q / 100) * Math.max(0, n - 1);
      const lo = Math.floor(pos);
      const frac = pos - lo;
      const vLo = valueAtRank(hist, lo);
      return frac > 0 ? vLo + (valueAtRank(hist, lo + 1) - vLo) * frac : vLo;
    };
    lower.push(at(lowerPercentile));
    upper.push(at(upperPercentile));
  }
  return { lower, upper };
}

function valueAtRank(hist: Float64Array, rank: number): number {
  let acc = 0;
  for (let v = 0; v < hist.length; v++) {
    acc += hist[v];
    if (acc > rank) return v;
  }
  return hist.length - 1;
}

/**
 * Resample one `sw`×`sh` plane to `dw`×`dh` with an antialiased triangle filter
 * (torch's `interpolate(mode='bilinear', align_corners=False, antialias=True)`):
 * plain bilinear when enlarging, a filter as wide as the scale when shrinking.
 */
export function resamplePlane(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const xs = filterTaps(sw, dw);
  const ys = filterTaps(sh, dh);
  const tmp = new Float32Array(dw * sh);
  for (let y = 0; y < sh; y++) {
    const row = y * sw;
    for (let x = 0; x < dw; x++) {
      const t = xs[x];
      let v = 0;
      for (let k = 0; k < t.w.length; k++) v += src[row + t.start + k] * t.w[k];
      tmp[y * dw + x] = v;
    }
  }
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const t = ys[y];
    for (let x = 0; x < dw; x++) {
      let v = 0;
      for (let k = 0; k < t.w.length; k++) v += tmp[(t.start + k) * dw + x] * t.w[k];
      out[y * dw + x] = v;
    }
  }
  return out;
}

/** The source taps and normalised weights of each output index (torch's aa kernel). */
function filterTaps(inSize: number, outSize: number): { start: number; w: Float32Array }[] {
  const scale = inSize / outSize;
  const support = scale >= 1 ? scale : 1;
  const taps: { start: number; w: Float32Array }[] = [];
  for (let i = 0; i < outSize; i++) {
    const center = scale * (i + 0.5);
    const start = Math.max(0, Math.floor(center - support + 0.5));
    const end = Math.min(inSize, Math.floor(center + support + 0.5));
    const w = new Float32Array(Math.max(1, end - start));
    let total = 0;
    for (let j = start; j < end; j++) {
      const v = Math.max(0, 1 - Math.abs((j - center + 0.5) / support));
      w[j - start] = v;
      total += v;
    }
    if (total > 0) for (let k = 0; k < w.length; k++) w[k] /= total;
    else w[0] = 1;
    taps.push({ start: Math.min(start, inSize - 1), w });
  }
  return taps;
}

/**
 * An RGBA image → the SAM2 vision encoder's `pixel_values` (CHW float32, `size`²):
 * optional per-channel percentile normalisation to [0, 1] (micro-sam2; 2-D images
 * also truncated to 8 bits), else /255;
 * fitted per `geometry` (stretched, or longest side + zero padding); then the
 * ImageNet mean/std.
 */
export function preprocessSam2(
  data: Uint8ClampedArray,
  geometry: Sam2Geometry,
  bounds: PercentileBounds | null = null,
  /** Truncate the normalised values to 8 bits first, as micro-sam does for 2-D images
   *  (`percentile_2_98_per_channel_uint8_v2`); volumes stay float. */
  quantize = false,
): Float32Array {
  const { imageWidth: w, imageHeight: h, size, contentWidth: cw, contentHeight: ch } = geometry;
  const plane = size * size;
  const chw = new Float32Array(3 * plane);
  const src = new Float32Array(w * h);
  for (let c = 0; c < 3; c++) {
    const lo = bounds ? bounds.lower[c] : 0;
    const span = bounds ? Math.max(bounds.upper[c] - lo, 0) + 1e-7 : 255;
    for (let i = 0; i < w * h; i++) {
      const v = (data[i * 4 + c] - lo) / span;
      const clipped = v < 0 ? 0 : v > 1 ? 1 : v;
      src[i] = quantize ? Math.floor(clipped * 255) / 255 : clipped;
    }
    const fitted = cw === w && ch === h ? src : resamplePlane(src, w, h, cw, ch);
    const mean = SAM2_PIXEL_MEAN[c];
    const std = SAM2_PIXEL_STD[c];
    const off = c * plane;
    // Padding is 0 in image space, before the mean/std (as micro-sam pads).
    chw.fill(-mean / std, off, off + plane);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) chw[off + y * size + x] = (fitted[y * cw + x] - mean) / std;
    }
  }
  return chw;
}

/**
 * The mask decoder's `input_points` / `input_labels` for one prompt, in the model's
 * input frame. The box (corners labelled 2 and 3) goes first, as SAM2's own
 * predictor orders it, then the points (1 = include, 0 = exclude). No prompt at all
 * (a propagated frame) is one not-a-point slot.
 */
export function buildSam2Prompt(
  prompt: SamPrompt | null,
  geometry: Pick<Sam2Geometry, 'sx' | 'sy'>,
): { points: Float32Array; labels: Int32Array; numPoints: number } {
  const { sx, sy } = geometry;
  const coords: number[] = [];
  const labels: number[] = [];
  if (prompt?.box) {
    const b = prompt.box;
    coords.push(Math.min(b.x0, b.x1) * sx, Math.min(b.y0, b.y1) * sy);
    labels.push(SAM2_LABEL_BOX_TOP_LEFT);
    coords.push(Math.max(b.x0, b.x1) * sx, Math.max(b.y0, b.y1) * sy);
    labels.push(SAM2_LABEL_BOX_BOTTOM_RIGHT);
  }
  for (const p of prompt?.points ?? []) {
    coords.push(p.x * sx, p.y * sy);
    labels.push(p.label);
  }
  if (labels.length === 0) {
    coords.push(0, 0);
    labels.push(SAM2_LABEL_NOT_A_POINT);
  }
  return { points: Float32Array.from(coords), labels: Int32Array.from(labels), numPoints: labels.length };
}

/**
 * `size`² mask logits → a 0/1 mask on the image's own pixel grid: the padding cropped
 * off (longest-side fit), then a bilinear resize and `> threshold`.
 */
export function logitsToImageMask(logits: Float32Array, geometry: Sam2Geometry, threshold = 0): Uint8Array {
  const { size, contentWidth: cw, contentHeight: ch } = geometry;
  let content = logits;
  if (cw !== size || ch !== size) {
    content = new Float32Array(cw * ch);
    for (let y = 0; y < ch; y++) content.set(logits.subarray(y * size, y * size + cw), y * cw);
  }
  return resizeLogitsToMask(content, cw, ch, geometry.imageWidth, geometry.imageHeight, threshold);
}

/** `feats2 + no_memory_embedding`, channel-wise, on a `(1, C, H, W)` tensor (a copy). */
export function addChannelVector(t: Tensor32, v: ArrayLike<number>): Tensor32 {
  const [, c, h, w] = t.dims;
  if (v.length !== c) throw new Error(`channel vector has ${v.length} entries, features have ${c} channels`);
  const hw = h * w;
  const out = new Float32Array(t.data.length);
  for (let ch = 0; ch < c; ch++) {
    const add = v[ch];
    const off = ch * hw;
    for (let i = 0; i < hw; i++) out[off + i] = t.data[off + i] + add;
  }
  return { data: out, dims: t.dims.slice() };
}

/** `(1, C, H, W)` → token-major `(H·W, 1, C)`, the layout of the memory graphs. */
export function chwToTokens(t: Tensor32): Tensor32 {
  const [, c, h, w] = t.dims;
  const hw = h * w;
  const out = new Float32Array(hw * c);
  for (let ch = 0; ch < c; ch++) {
    const off = ch * hw;
    for (let i = 0; i < hw; i++) out[i * c + ch] = t.data[off + i];
  }
  return { data: out, dims: [hw, 1, c] };
}

/**
 * Token-major features (`(H·W, 1, C)`, `(1, H·W, C)` or `(1, 1, H·W, C)`: whatever
 * the memory attention emits, as long as the channels come last) → `(1, C, H, W)`.
 */
export function tokensToChw(data: Float32Array, channels: number, h: number, w: number): Tensor32 {
  const hw = h * w;
  if (data.length !== hw * channels) {
    throw new Error(`expected ${hw}×${channels} values, got ${data.length}`);
  }
  const out = new Float32Array(hw * channels);
  for (let i = 0; i < hw; i++) {
    const src = i * channels;
    for (let ch = 0; ch < channels; ch++) out[ch * hw + i] = data[src + ch];
  }
  return { data: out, dims: [1, channels, h, w] };
}

/**
 * Bilinear-resize `sw`×`sh` mask logits to `dw`×`dh` and binarize (`> threshold`):
 * the model's square mask back onto the image's own pixel grid.
 */
export function resizeLogitsToMask(
  logits: Float32Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  threshold = 0,
): Uint8Array {
  const out = new Uint8Array(dw * dh);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = sx - x0;
      const top = logits[y0 * sw + x0] + (logits[y0 * sw + x1] - logits[y0 * sw + x0]) * wx;
      const bot = logits[y1 * sw + x0] + (logits[y1 * sw + x1] - logits[y1 * sw + x0]) * wx;
      out[y * dw + x] = top + (bot - top) * wy > threshold ? 1 : 0;
    }
  }
  return out;
}

/** Plain bilinear resize of one plane (half-pixel centres, edge-clamped; torch
 *  `interpolate(mode='bilinear', align_corners=False)` without antialias). */
export function bilinearPlane(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const out = new Float32Array(dw * dh);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = sx - x0;
      const top = src[y0 * sw + x0] + (src[y0 * sw + x1] - src[y0 * sw + x0]) * wx;
      const bot = src[y1 * sw + x0] + (src[y1 * sw + x1] - src[y1 * sw + x0]) * wx;
      out[y * dw + x] = top + (bot - top) * wy;
    }
  }
  return out;
}

/** A `size`² plane cropped to the image's content and resized to the image (bilinear). */
export function planeToImage(plane: Float32Array, geometry: Sam2Geometry): Float32Array {
  const { size, contentWidth: cw, contentHeight: ch } = geometry;
  let content = plane;
  if (cw !== size || ch !== size) {
    content = new Float32Array(cw * ch);
    for (let y = 0; y < ch; y++) content.set(plane.subarray(y * size, y * size + cw), y * cw);
  }
  return bilinearPlane(content, cw, ch, geometry.imageWidth, geometry.imageHeight);
}

/** Number of foreground pixels of a 0/1 mask. */
export function maskArea(mask: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i];
  return n;
}
