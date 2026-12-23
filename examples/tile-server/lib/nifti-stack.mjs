// NIfTI volumes served as z-stacks: `$STACK_DIR/<name>.nii` is the image `stack-<name>`, read slice
// by slice from the file at its own bit depth. Nothing is built.
//
// Data above 8 bits is converted per request, as jit-service does it: each slice with its own min
// and max, or, with `stackWindow=true`, every slice with the one range of the stack. The first makes
// one value another grey in every slice; the viewer's "Same scale for all slices" switch picks.

import sharp from 'sharp';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';

import { safeId } from './cog.mjs';
import { readNiftiHeader } from './nifti.mjs';

const PREFIX = 'stack-';
const TILE_SIZE = 512;
/** The stack's range is read from at most this many slices. */
const WINDOW_SLICES = 64;
/** µm per unit of `pixdim`, by NIfTI space unit code; an unknown unit gives no scale. */
const MICRONS = { 1: 1e6, 2: 1e3, 3: 1 };

/** Opened volumes by path: header, descriptor and the stack's range once asked for. */
const volumes = new Map();

/** The volume behind image `imageId` (`stack-<name>`), or null when there is no such file. */
export async function openNiftiStack(stackDir, imageId) {
  if (!imageId.startsWith(PREFIX)) return null;
  const file = path.join(path.resolve(stackDir), `${safeId(imageId.slice(PREFIX.length))}.nii`);
  if (!volumes.has(file)) {
    const opening = readVolume(file);
    volumes.set(file, opening);
    opening.then((v) => v || volumes.delete(file), () => volumes.delete(file));
  }
  return volumes.get(file);
}

async function readVolume(file) {
  let fh;
  try {
    fh = await open(file);
  } catch {
    return null;
  }
  try {
    const head = Buffer.alloc(348);
    await fh.read(head, 0, head.length, 0);
    const h = readNiftiHeader(head);
    if (!h.little && h._dtype.bytes > 1) throw new Error('[nifti] big-endian multi-byte data is not supported');
    const [width, height, z] = h.dims;
    const micron = MICRONS[head[123] & 7];
    const [mppX, mppY, mppZ] = h.pixdim.map((d) => (micron ? Math.abs(d) * micron : 0));
    const bitDepth = h._dtype.bytes * 8;
    const levels = [];
    for (let res = 0; ; res++) {
      const w = Math.max(1, Math.round(width / 2 ** res));
      const l = Math.max(1, Math.round(height / 2 ** res));
      levels.push({ res, width: w, height: l });
      if (w <= TILE_SIZE && l <= TILE_SIZE) break;
    }
    const descriptor = {
      width,
      height,
      tileSize: TILE_SIZE,
      z,
      channels: 1,
      multichannel: false,
      realLevels: levels.length,
      channelInfo: [{ name: 'Channel 1', color: '#808080', bitDepth }],
      levels,
      ...(mppX && mppY && mppZ ? { mppX, mppY, mppZ } : {}),
    };
    return { file, h, bitDepth, descriptor, window: null };
  } finally {
    await fh.close();
  }
}

/** Every NIfTI stack of `stackDir`, as lib/stacks.mjs lists its folders. */
export async function listNiftiStacks(stackDir) {
  const entries = await readdir(stackDir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (e.isDirectory() || !e.name.endsWith('.nii')) continue;
    const name = e.name.slice(0, -4);
    // A file this reader refuses (4D, big-endian…) or cannot name is left out.
    const v = await openNiftiStack(stackDir, PREFIX + name).catch(() => null);
    if (!v || v.descriptor.z < 2) continue;
    const { width, height, z } = v.descriptor;
    out.push({ id: PREFIX + name, name, slices: z, width, height, channels: 1 });
  }
  return out;
}

/** Slice `z`'s voxels, clamped into the stack. */
async function readSlice(v, z) {
  const { width, height, z: depth } = v.descriptor;
  const n = width * height;
  const slice = Math.max(0, Math.min(depth - 1, Number.isInteger(z) ? z : 0));
  const buf = Buffer.from(new ArrayBuffer(n * v.h._dtype.bytes)); // aligned for the typed array
  const fh = await open(v.file);
  try {
    const { bytesRead } = await fh.read(buf, 0, buf.length, v.h.dataOffset + slice * buf.length);
    if (bytesRead < buf.length) throw new Error(`[nifti] slice ${slice} is truncated`);
  } finally {
    await fh.close();
  }
  return v.h._dtype.read(buf, 0, n);
}

function minMax(data) {
  let min = Infinity;
  let max = -Infinity;
  for (const x of data) {
    if (x < min) min = x;
    if (x > max) max = x;
  }
  return [min, max];
}

/** The one range of the whole stack, or null for 8-bit data and a constant stack. */
export function stackWindow(v) {
  v.window ??= computeStackWindow(v);
  return v.window;
}

async function computeStackWindow(v) {
  if (v.bitDepth <= 8) return null;
  const depth = v.descriptor.z;
  const count = Math.min(depth, WINDOW_SLICES);
  const samples = [];
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    const data = await readSlice(v, Math.round((i * (depth - 1)) / Math.max(1, count - 1)));
    const [lo, hi] = minMax(data);
    min = Math.min(min, lo);
    max = Math.max(max, hi);
    const stride = Math.max(1, Math.ceil(data.length / 65536));
    for (let p = 0; p < data.length; p += stride) samples.push(data[p]);
  }
  return robustRange(Float64Array.from(samples), min, max);
}

/**
 * [min, max], an end moved in to the 0.1% (99.9%) quantile when it is a far outlier: further from
 * it than the two quantiles are apart. The same rule as jit-service's TileService.robustRange.
 */
export function robustRange(samples, min, max) {
  if (!(max > min) || !samples.length) return null;
  samples.sort();
  const low = samples[Math.floor(0.001 * (samples.length - 1))];
  const high = samples[Math.ceil(0.999 * (samples.length - 1))];
  const span = high - low;
  if (span <= 0) return [min, max];
  return [low - min > span ? low : min, max - high > span ? high : max];
}

/** Slice `z` as an 8-bit grayscale sharp image. */
async function sliceImage(v, z, shared) {
  const data = await readSlice(v, z);
  const { width, height } = v.descriptor;
  let grey = data;
  if (v.bitDepth > 8) {
    const [min, max] = (shared && (await stackWindow(v))) || minMax(data);
    const scale = max > min ? 255 / (max - min) : 0;
    grey = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      grey[i] = Math.max(0, Math.min(255, Math.round((data[i] - min) * scale)));
    }
  }
  return sharp(grey, { raw: { width, height, channels: 1 } });
}

const png = (img) => img.toColourspace('b-w').png({ compressionLevel: 6 }).toBuffer();

/** One tile, as lib/cog.mjs readTile cuts it. */
export async function readNiftiTile(v, { res, col, row, tileSize, z, shared }) {
  const level = v.descriptor.levels.find((l) => l.res === res);
  const left = col * tileSize;
  const top = row * tileSize;
  if (!level || left < 0 || top < 0 || left >= level.width || top >= level.height) {
    throw new RangeError(`tile ${res}/${col}/${row} out of range`);
  }
  // Sharp resizes before a later extract() of the same pipeline.
  const img = (await sliceImage(v, z, shared)).resize(level.width, level.height, { fit: 'fill' });
  const width = Math.min(tileSize, level.width - left);
  const height = Math.min(tileSize, level.height - top);
  return png(img.extract({ left, top, width, height }));
}

/** A region of slice `z` at about screen size (lib/cog.mjs readRegion). */
export async function readNiftiRegion(v, roi, screen, z) {
  const { width: w, height: h } = v.descriptor;
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, Math.round(x)));
  const left = clamp(roi.x, 0, w - 1);
  const top = clamp(roi.y, 0, h - 1);
  const width = clamp(roi.width, 1, w - left);
  const height = clamp(roi.height, 1, h - top);
  const outW = clamp(Math.min(screen?.width || width, width), 1, 4096);
  const outH = clamp(Math.min(screen?.height || height, height), 1, 4096);
  const img = await sliceImage(v, z, false);
  return png(img.extract({ left, top, width, height }).resize(outW, outH, { fit: 'fill' }));
}

/** The whole slice, small for a thumbnail; the middle one when no slice is named. */
export async function readNiftiPreview(v, tier, z) {
  const side = tier === 'small' ? 128 : 1600;
  const img = await sliceImage(v, z ?? Math.floor(v.descriptor.z / 2), false);
  return png(img.resize(side, side, { fit: 'inside', withoutEnlargement: true }));
}

/** Slice `z`'s histogram at its own bit depth, as jit-service's `GET /histogram` answers. */
export async function niftiHistogram(v, { z, bins, shared }) {
  if (!(bins > 0 && bins <= 65536)) throw new Error('bins must be in 1..65536');
  const data = await readSlice(v, z);
  const [min, max] = minMax(data);
  const binWidth = max > min ? (max - min + 1) / bins : 1;
  const counts = new Array(bins).fill(0);
  for (const x of data) counts[Math.min(bins - 1, Math.floor((x - min) / binWidth))]++;
  const window = shared ? await stackWindow(v) : null;
  return {
    channel: 0,
    bitDepth: v.bitDepth,
    rangeMin: min,
    rangeMax: max,
    observedMin: min,
    observedMax: max,
    binWidth,
    counts,
    windowMin: window?.[0] ?? null,
    windowMax: window?.[1] ?? null,
  };
}
