import type { ISamSession, SamEmbedding, SamPrompt } from '../../contracts/sam.contract';
import { maskToPolygons } from '../../geometry/contour';
import { MatrixFrame } from '../tool-kit/matrix-frame';

/**
 * The SAM prompts' shared steps, data coordinates ↔ the encoded image's pixels: the toolbar's
 * Segment (box prompts) and point prompts, and the Cell Segmentation dialog, which segments
 * rectangles the same way on the slice on screen or on every slice of a stack.
 */

/** A rectangle in data (image) coordinates. */
export interface BoxArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A prompt point in data coordinates; `label` 1 includes, 0 leaves out. */
export interface PromptPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

/** An outline in data coordinates: the outer ring and its holes (`[[x, y], …]`). */
export interface MaskRing {
  xs: number[];
  ys: number[];
  holes?: number[][][];
}

const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));

/**
 * A rectangle as a box prompt in the pixels of `frame`, an image of `width × height`: clamped
 * to the image, so only its part on the image is segmented. Null when nothing of it is on the
 * image.
 */
export function boxPromptIn(b: BoxArea, frame: MatrixFrame, width: number, height: number): SamPrompt | null {
  const box = {
    x0: clamp(frame.toMatrixX(b.x), width),
    y0: clamp(frame.toMatrixY(b.y), height),
    x1: clamp(frame.toMatrixX(b.x + b.width), width),
    y1: clamp(frame.toMatrixY(b.y + b.height), height),
  };
  return box.x1 - box.x0 >= 1 && box.y1 - box.y0 >= 1 ? { box } : null;
}

/** Points as a point prompt in the pixels of `frame` (`width × height`), clamped to the image. */
export function pointPromptIn(
  points: readonly PromptPoint[],
  frame: MatrixFrame,
  width: number,
  height: number,
): SamPrompt {
  return {
    points: points.map((p) => ({
      x: clamp(frame.toMatrixX(p.x), width),
      y: clamp(frame.toMatrixY(p.y), height),
      label: p.label,
    })),
  };
}

/** The largest connected piece of a 0/1 mask of `width × height` pixels of `frame`, in data
 *  coordinates; null when the mask is empty. */
export function largestMaskRing(
  mask: Uint8Array,
  width: number,
  height: number,
  frame: MatrixFrame,
): MaskRing | null {
  const poly = maskToPolygons(mask, width, height, 0, 0)[0];
  if (!poly) return null;
  const ring: MaskRing = frame.ringToData(poly.xpoints, poly.ypoints);
  const holes = frame.holesToData(poly.holes);
  if (holes?.length) ring.holes = holes;
  return ring;
}

/**
 * The toolbar's Segment: each rectangle a box prompt on `embedding` (the encoded image, mapped
 * to data coordinates by `frame`), its mask's largest piece kept. Index-aligned with `boxes`:
 * null for a rectangle off the image or with no mask. `onBox` reports each box before it runs;
 * `signal` stops between boxes.
 */
export async function segmentBoxPrompts(
  session: ISamSession,
  embedding: SamEmbedding,
  boxes: readonly BoxArea[],
  frame: MatrixFrame,
  opts: { onBox?: (index: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<(MaskRing | null)[]> {
  const out: (MaskRing | null)[] = [];
  for (const [i, b] of boxes.entries()) {
    opts.signal?.throwIfAborted();
    opts.onBox?.(i, boxes.length);
    const prompt = boxPromptIn(b, frame, embedding.imageWidth, embedding.imageHeight);
    if (!prompt) {
      out.push(null);
      continue;
    }
    const res = await session.decode(embedding, prompt);
    out.push(largestMaskRing(res.mask, res.width, res.height, frame));
  }
  return out;
}
