import type { CropBox, ImageCrop } from '../../contracts/visualizer.contract';
import type { CachedImageData } from '../wand/wand-tool.service';
import { MatrixFrame } from '../tool-kit/matrix-frame';
import { framePixels } from '../tool-kit/frame-pixels';

/** A client-side crop of the loaded image — the browser equivalent of the JIT
 *  server slide-crop, taken from the pixels already in the viewer. */
export interface CroppedImage {
  /** RGBA pixels of the crop, row-major. */
  data: Uint8ClampedArray;
  width: number;
  height: number;
  /** Crop origin in image (matrix) coords — lets masks map back to the frame. */
  matrixX0: number;
  matrixY0: number;
}

/** A box in image *data* coordinates (as stored on a Rectangle region). */
export interface DataBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Browser "slide crop": extract the box region (data coords) from a cached image
 * frame as an RGBA image, clamped to the image bounds. Returns null when the box
 * is empty/outside the image.
 *
 * The output feeds an automatic segmenter (e.g. cellpose-SAM): run it on the
 * crop, then offset the resulting masks by (matrixX0, matrixY0) to place them
 * back on the full frame.
 */
export function cropImageRegion(cached: CachedImageData, frameIndex: number, box: DataBox): CroppedImage | null {
  const frame = MatrixFrame.from(cached);
  // data -> image (matrix) coords, normalized + clamped to the frame.
  const clampX = (v: number) => Math.max(0, Math.min(cached.width, v));
  const clampY = (v: number) => Math.max(0, Math.min(cached.height, v));
  const mx0 = clampX(Math.round(frame.toMatrixX(Math.min(box.x0, box.x1))));
  const my0 = clampY(Math.round(frame.toMatrixY(Math.min(box.y0, box.y1))));
  const mx1 = clampX(Math.round(frame.toMatrixX(Math.max(box.x0, box.x1))));
  const my1 = clampY(Math.round(frame.toMatrixY(Math.max(box.y0, box.y1))));
  const cw = mx1 - mx0;
  const ch = my1 - my0;
  if (cw <= 0 || ch <= 0) return null;
  const data = frameRegionToRgba(cached, frameIndex, mx0, my0, cw, ch);
  return { data, width: cw, height: ch, matrixX0: mx0, matrixY0: my0 };
}

/**
 * {@link cropImageRegion} as the visualizer API serves it (`IVisualizer.cropImageRegion`):
 * the cut-out with its origin in data coordinates (data = origin + pixel · scale), for
 * slice `z` of the cached pixels (default: the active frame, `activeFrame`). Null when the
 * box misses the image, or when slice `z` is not cached: a cache of one frame holds only
 * the active slice.
 */
export function cropCachedRegion(
  cached: CachedImageData | null | undefined,
  activeFrame: number,
  box: CropBox,
  z?: number,
): ImageCrop | null {
  if (!cached || cached.frames.length === 0) return null;
  let frameIndex = activeFrame;
  if (z !== undefined && z !== activeFrame) {
    if (cached.frames.length < 2 || z < 0 || z >= cached.frames.length) return null;
    frameIndex = z;
  }
  const crop = cropImageRegion(cached, frameIndex, box);
  if (!crop) return null;
  const frame = MatrixFrame.from(cached);
  return {
    data: crop.data,
    width: crop.width,
    height: crop.height,
    origin: {
      x: frame.toDataX(crop.matrixX0),
      y: frame.toDataY(crop.matrixY0),
      scaleX: frame.rx,
      scaleY: frame.ry,
    },
  };
}

/**
 * RGBA pixels of the `w`×`h` matrix window at (x0, y0) of a cached frame,
 * nested or packed (see `tool-kit/frame-pixels`). Grayscale frames are
 * replicated across R/G/B; RGB tuples are copied through. Missing pixels become
 * opaque black.
 */
export function frameRegionToRgba(
  cached: CachedImageData,
  frameIndex: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): Uint8ClampedArray {
  const pixels = framePixels(cached.frames[frameIndex] ?? cached.frames[0], cached.isGrayscale);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) pixels.rgbaRow(y0 + y, x0, w, data, y * w * 4);
  return data;
}
