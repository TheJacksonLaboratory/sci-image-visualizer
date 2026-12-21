import type { ChannelRect } from '../../contracts/visualizer.contract';
import type { TileCoords, TileDescriptor } from './tile-protocol';

/** Where the per-channel tiles of a tile-server image come from. */
export interface ChannelTileSource {
  descriptor: TileDescriptor;
  /** Levels at the front of `descriptor.levels` that have per-channel tiles (the real ones). */
  realLevels: number;
  tileUrl(c: TileCoords): string;
  /** Fetch and decode a tile (the caller closes it). */
  fetchBitmap(url: string): Promise<ImageBitmap>;
}

/**
 * Channels `channels` of the `rect` area of slice `z`, each read at `width × height` as a
 * gray plane (one byte per pixel), from the tile server's per-channel tiles (`/tile?channel=c`,
 * 8-bit, the server's own windowing). Read from the coarsest real level that still holds
 * the frame's detail, only the tiles the area touches.
 */
export async function readTiledChannelRegion(
  src: ChannelTileSource,
  rect: ChannelRect,
  width: number,
  height: number,
  z: number,
  channels: readonly number[],
): Promise<Uint8ClampedArray[]> {
  const d = src.descriptor;
  const levels = d.levels.slice(0, Math.max(1, src.realLevels || 1));
  // The coarsest level whose pixels over the area still number at least the frame's.
  let li = 0;
  for (let i = levels.length - 1; i >= 0; i--) {
    if ((rect.width * levels[i].width) / d.width >= width) {
      li = i;
      break;
    }
  }
  const level = levels[li];
  const sx = level.width / d.width;
  const sy = level.height / d.height;
  const lx0 = Math.max(0, Math.floor(rect.x * sx));
  const ly0 = Math.max(0, Math.floor(rect.y * sy));
  const lx1 = Math.min(level.width, Math.max(lx0 + 1, Math.ceil((rect.x + rect.width) * sx)));
  const ly1 = Math.min(level.height, Math.max(ly0 + 1, Math.ceil((rect.y + rect.height) * sy)));
  const t = d.tileSize;
  const canvas = scratch(lx1 - lx0, ly1 - ly0);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) throw new Error('No 2-D canvas to read the channels on.');
  const out: Uint8ClampedArray[] = [];
  for (const channel of channels) {
    g.fillStyle = '#000';
    g.fillRect(0, 0, canvas.width, canvas.height);
    const jobs: Promise<void>[] = [];
    for (let row = Math.floor(ly0 / t); row <= Math.floor((ly1 - 1) / t); row++) {
      for (let col = Math.floor(lx0 / t); col <= Math.floor((lx1 - 1) / t); col++) {
        const url = src.tileUrl({ res: level.res ?? li, col, row, z, tileSize: t, channel });
        jobs.push(
          src.fetchBitmap(url).then((bmp) => {
            g.drawImage(bmp, col * t - lx0, row * t - ly0);
            bmp.close?.();
          }),
        );
      }
    }
    await Promise.all(jobs);
    out.push(grayPlane(canvas, 0, 0, canvas.width, canvas.height, width, height));
  }
  return out;
}

/** A decoded single-band image of one channel (R = G = B), at its own size. */
export interface ChannelPlaneImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * The `rect` area (full-resolution pixels of an image `fullWidth × fullHeight`) of decoded
 * single-band channel images (a serverless multichannel slice's planes, which may be
 * stored smaller than the full resolution), each read at `width × height` as a gray plane.
 */
export function cropChannelPlanes(
  planes: readonly ChannelPlaneImage[],
  fullWidth: number,
  fullHeight: number,
  rect: ChannelRect,
  width: number,
  height: number,
): Uint8ClampedArray[] {
  return planes.map((p) => {
    if (!p.width || !p.height) return new Uint8ClampedArray(width * height);
    const canvas = scratch(p.width, p.height);
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (!g) throw new Error('No 2-D canvas to read the channels on.');
    g.putImageData(new ImageData(new Uint8ClampedArray(p.data), p.width, p.height), 0, 0);
    const sx = p.width / fullWidth;
    const sy = p.height / fullHeight;
    return grayPlane(canvas, rect.x * sx, rect.y * sy, rect.width * sx, rect.height * sy, width, height);
  });
}

/**
 * Gray planes as one RGBA frame, as micro-sam maps an image's channels to the three its
 * models read: one channel is repeated in R, G and B; two go to R and G (B black); three to
 * R, G and B.
 */
export function channelsToRgba(
  planes: readonly Uint8ClampedArray[],
  width: number,
  height: number,
): Uint8ClampedArray {
  const n = width * height;
  const out = new Uint8ClampedArray(n * 4);
  const [r, g = planes.length === 1 ? r : undefined, b = planes.length === 1 ? r : undefined] = planes;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    out[j] = r ? r[i] : 0;
    out[j + 1] = g ? g[i] : 0;
    out[j + 2] = b ? b[i] : 0;
    out[j + 3] = 255;
  }
  return out;
}

function scratch(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(width));
  c.height = Math.max(1, Math.round(height));
  return c;
}

/** The (sx, sy, sw, sh) area of `src` drawn at `width × height`, its red band as bytes. */
function grayPlane(
  src: HTMLCanvasElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  width: number,
  height: number,
): Uint8ClampedArray {
  const dst = scratch(width, height);
  const g = dst.getContext('2d', { willReadFrequently: true });
  if (!g) throw new Error('No 2-D canvas to read the channels on.');
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, sx, sy, sw, sh, 0, 0, width, height);
  const rgba = g.getImageData(0, 0, width, height).data;
  const plane = new Uint8ClampedArray(width * height);
  for (let i = 0, j = 0; i < plane.length; i++, j += 4) plane[i] = rgba[j];
  return plane;
}
