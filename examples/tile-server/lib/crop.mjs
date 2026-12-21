// The example's slide-crop: what the JIT slide-crop worker does for a crop request, small.
// Cut each region out of a served image (any slice of a stack, at full resolution or a
// coarser pyramid level), report where each cut-out sits (CropOrigin, as the crop's status
// `origins`), and carry the GeoJSON files named in the request to every cut-out in its own
// coordinates (`<cutout-stem>.<source-suffix>`, as the status' `carried`). What a later step
// finds in a cut-out goes back with `placeCutoutGeoJson` → `<stem>.full-image.geojson`.

import sharp from 'sharp';

import { loadDescriptor, levelPath } from './cog.mjs';
import { place, toCutout } from './crop-geojson.mjs';

/** Largest cut-out, in pixels: past it, ask for a coarser `scale`. */
export const MAX_CUTOUT_PIXELS = 8192 * 8192;

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A request's region (or cut-out) name as a file stem; `fallback` when it has none. */
export function cutoutStem(name, fallback) {
  const s = String(name ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  return s && SAFE_NAME.test(s) ? s.replace(/\.(png|tiff?)$/i, '') : fallback;
}

/** The suffix a carried file keeps: `slide.microsam-prompts.geojson` → `microsam-prompts.geojson`. */
export function carriedSuffix(sourceName) {
  const base = String(sourceName ?? '').split('/').pop() || 'carried.geojson';
  const i = base.indexOf('.');
  const suffix = i > 0 ? base.slice(i + 1) : base;
  return cutoutStem(suffix, 'carried.geojson');
}

/**
 * Cut `regions` ({x, y, width, height[, name]}, full-resolution image pixels) out of image
 * `imageId`, slice `zIndex`, from the finest pyramid level no finer than `scale` (1 = full
 * resolution). Each cut-out: `{ stem, png, width, height, origin, carried: [{ suffix, geojson }] }`.
 * `carry`: `[{ name, geojson }]`, GeoJSON in the whole image's coordinates.
 */
export async function cropRegions(cogDir, imageId, { regions, zIndex = 0, scale = 1, carry = [] }) {
  if (!Array.isArray(regions) || regions.length === 0) throw new Error('regions required');
  const desc = await loadDescriptor(cogDir, imageId);
  const full = desc.levels.find((l) => l.res === 0) ?? desc.levels[0];
  const want = Math.max(1, Number(scale) || 1);
  let level = full;
  for (const l of desc.levels) {
    if (full.width / l.width <= want * 1.0001) level = l;
  }
  const fx = full.width / level.width;
  const fy = full.height / level.height;
  const file = levelPath(cogDir, imageId, desc, level.res, zIndex);
  const used = new Set();
  const out = [];
  for (const [i, r] of regions.entries()) {
    if (![r?.x, r?.y, r?.width, r?.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) {
      throw new Error(`region ${i + 1} needs x, y, width and height`);
    }
    const left = clamp(Math.floor(r.x / fx), 0, level.width);
    const top = clamp(Math.floor(r.y / fy), 0, level.height);
    const right = clamp(Math.ceil((r.x + r.width) / fx), 0, level.width);
    const bottom = clamp(Math.ceil((r.y + r.height) / fy), 0, level.height);
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) throw new Error(`region ${i + 1} is outside the image`);
    if (width * height > MAX_CUTOUT_PIXELS) throw new Error(`region ${i + 1} is too large: pass a larger scale`);
    let stem = cutoutStem(r.name, `region_${i + 1}`);
    while (used.has(stem)) stem += `_${i + 1}`;
    used.add(stem);
    const origin = { x: left * fx, y: top * fy, scaleX: fx, scaleY: fy };
    const png = await sharp(file, { limitInputPixels: false })
      .extract({ left, top, width, height })
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer();
    const carried = carry.map((c) => ({
      suffix: carriedSuffix(c?.name),
      geojson: toCutout(onSlice(c?.geojson, zIndex, desc.z), origin, width, height),
    }));
    out.push({ stem, png, width, height, origin, carried });
  }
  return out;
}

/** Results found in a cut-out, placed in the whole image (CropGeoJson.place). */
export function placeCutoutGeoJson(geojson, origin) {
  return place(geojson, origin);
}

/** For a stack, only the features on the cropped slice (a feature with no plane is on every slice). */
function onSlice(geojson, zIndex, depth) {
  if (!geojson || geojson.type !== 'FeatureCollection' || !(Number(depth) > 1)) return geojson;
  return {
    ...geojson,
    features: (geojson.features ?? []).filter((f) => {
      const z = f?.geometry?.plane?.z;
      return z === undefined || z === null || Number(z) === Number(zIndex);
    }),
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}
