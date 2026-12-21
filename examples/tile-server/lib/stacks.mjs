// Stacks of PLAIN IMAGE FILES served like the tiled slides: a sub-directory of $STACK_DIR
// holding one PNG / JPEG / TIFF / WebP per slice (sorted by name, numbers numerically) is the
// image `stack-<dir>`. The first request builds it into a z-keyed pyramid under $COG_DIR
// (lib/pyramid.mjs writeStackPyramid), so every tile route serves it slice by slice —
// `/tile?z=`, `/preview?z=` and, the point here, `/zoom/region` with `zIndex`: the per-slice
// region read a viewer uses to work on other slices than the one on screen (JIT serves
// every stack that way; without it the example's file stacks were screen-only).

import sharp from 'sharp';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { writeStackPyramid } from './pyramid.mjs';
import { safeId } from './cog.mjs';

export const STACK_PREFIX = 'stack-';
const IMAGE = /\.(png|jpe?g|tiff?|webp)$/i;

/** The slice files of stack directory `name`, in slice order (empty when it is none). */
export async function stackSlices(stackDir, name) {
  const dir = path.join(path.resolve(stackDir), safeId(name));
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && IMAGE.test(e.name) && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((f) => path.join(dir, f));
}

/** Every stack: `{ id, name, slices, width, height }` (size of the first slice). */
export async function listStacks(stackDir) {
  let entries;
  try {
    entries = await readdir(stackDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      const files = await stackSlices(stackDir, e.name);
      if (files.length < 2) continue; // one file is an image, not a stack
      const meta = await sharp(files[0]).metadata();
      const { width, height } = meta;
      out.push({ id: STACK_PREFIX + e.name, name: e.name, slices: files.length, width, height });
    } catch {
      // A directory whose name or files we cannot serve is left out.
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Build stack image `imageId` (`stack-<dir>`) into `outDir` unless it is built. Every slice is
 * brought to the first one's size. Returns the descriptor, or null for an id that is no stack.
 */
export async function buildStack(stackDir, imageId, outDir) {
  if (!imageId.startsWith(STACK_PREFIX)) return null;
  const files = await stackSlices(stackDir, imageId.slice(STACK_PREFIX.length));
  if (files.length < 2) return null;
  const meta = await sharp(files[0]).metadata();
  const { width, height } = meta;
  const sources = files.map((f) =>
    sharp(f, { limitInputPixels: false })
      .resize(width, height, { fit: 'fill' })
      .flatten({ background: '#000000' })
      .toColourspace('srgb'),
  );
  return writeStackPyramid(outDir, sources, { width, height });
}
