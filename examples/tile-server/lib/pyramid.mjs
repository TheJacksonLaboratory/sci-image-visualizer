// Write a tiled-TIFF pyramid + descriptor in the format lib/cog.mjs serves —
// the same layout scripts/make-cog.mjs produces from a whole-slide image, but
// from any image sharp can open and with no `vips` dependency.
//
// Used by scripts/make-pyramid.mjs (a PNG/TIFF on disk) and by
// scripts/make-spatial-demo.mjs (a synthetic raw buffer).

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_TILE_SIZE = 512;

/**
 * Write `L{res}.tif` for each pyramid level plus `descriptor.json`.
 *
 * `source` is a sharp instance; it is cloned per level, so the caller keeps
 * ownership. Levels halve until one fits in a single tile — the library has no
 * use for anything coarser.
 *
 * Returns the descriptor that was written.
 */
export async function writePyramid(outDir, source, opts) {
  const { width, height, mppX = null, mppY = null } = opts;
  await mkdir(outDir, { recursive: true });
  const levels = await writeLevels(outDir, source, opts, (res) => `L${res}.tif`);
  const tileSize = opts.tileSize ?? DEFAULT_TILE_SIZE;
  return writeDescriptor(outDir, { width, height, tileSize, z: 1, levels, mppX, mppY });
}

/**
 * A z-stack: `L{res}_z{z}.tif` for each slice (`sources[z]`, sharp instances, all
 * `width × height`) and one descriptor with `z` = the slice count — the layout
 * lib/cog.mjs serves per slice (`/tile?z=`, `/zoom/region` `zIndex`, `/preview?z=`).
 */
export async function writeStackPyramid(outDir, sources, opts) {
  const { width, height, mppX = null, mppY = null } = opts;
  await mkdir(outDir, { recursive: true });
  let levels = [];
  for (const [z, source] of sources.entries()) {
    levels = await writeLevels(outDir, source, opts, (res) => `L${res}_z${z}.tif`);
  }
  return writeDescriptor(outDir, {
    width,
    height,
    tileSize: opts.tileSize ?? DEFAULT_TILE_SIZE,
    z: sources.length,
    levels,
    mppX,
    mppY,
  });
}

async function writeLevels(outDir, source, opts, name) {
  const { width, height, tileSize = DEFAULT_TILE_SIZE, quality = 85, onLevel } = opts;
  const levels = [];
  for (let res = 0; res <= 20; res++) {
    const f = 2 ** res;
    const w = Math.round(width / f);
    const h = Math.round(height / f);
    if (w < 1 || h < 1) break;
    // A level smaller than a tile is stored in one tile of its own size (a multiple of 16, as
    // TIFF tiles must be): libvips cannot read back a tile larger than the image.
    const fileTile = Math.min(tileSize, Math.max(16, Math.ceil(Math.max(w, h) / 16) * 16));
    await source
      .clone()
      .resize(w, h, { fit: 'fill' })
      // JPEG-in-TIFF matches make-cog's brightfield output: these are 8-bit RGB
      // and the client never reads raw values back from them.
      .tiff({ tile: true, tileWidth: fileTile, tileHeight: fileTile, compression: 'jpeg', quality })
      .toFile(path.join(outDir, name(res)));
    levels.push({ res, width: w, height: h });
    onLevel?.(res, w, h);
    if (w <= tileSize && h <= tileSize) break;
  }
  return levels;
}

async function writeDescriptor(outDir, { width, height, tileSize, z, levels, mppX, mppY }) {
  const descriptor = {
    width, height, tileSize,
    z,
    channels: 3,
    multichannel: false,
    realLevels: levels.length,
    channelInfo: null,
    levels,
    ...(mppX ? { mppX } : {}),
    ...(mppY ? { mppY } : {}),
  };
  await writeFile(path.join(outDir, 'descriptor.json'), JSON.stringify(descriptor, null, 2));
  return descriptor;
}
