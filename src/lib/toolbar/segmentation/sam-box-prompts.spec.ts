import type { ISamSession, SamEmbedding, SamPrompt } from '../../contracts/sam.contract';
import { MatrixFrame } from '../tool-kit/matrix-frame';
import { boxPromptIn, largestMaskRing, pointPromptIn, segmentBoxPrompts } from './sam-box-prompts';

// 2 data units per pixel, pixel (0, 0) at data (0, 0); a 50 × 50 image.
const frame = MatrixFrame.from({ ratios: [2, 2], originX: 0, originY: 0 });

function square(x0: number, y0: number, x1: number, y1: number, w = 50, h = 50): Uint8Array {
  const m = new Uint8Array(w * h);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * w + x] = 1;
  return m;
}

describe('SAM box prompts', () => {
  it('a rectangle as a box prompt in the frame pixels, clamped to the image; null off it', () => {
    expect(boxPromptIn({ x: 10, y: 20, width: 40, height: 400 }, frame, 50, 50)).toEqual({
      box: { x0: 5, y0: 10, x1: 25, y1: 50 },
    });
    expect(boxPromptIn({ x: 200, y: 0, width: 40, height: 40 }, frame, 50, 50)).toBeNull();
  });

  it('points as a point prompt in the frame pixels, clamped, keeping the labels', () => {
    const shifted = MatrixFrame.from({ ratios: [2, 2], originX: 10, originY: 0 });
    expect(
      pointPromptIn(
        [
          { x: 30, y: 40, label: 1 },
          { x: 0, y: 400, label: 0 },
        ],
        shifted,
        50,
        50,
      ),
    ).toEqual({
      points: [
        { x: 10, y: 20, label: 1 },
        { x: 0, y: 50, label: 0 },
      ],
    });
  });

  it("the largest piece of a mask, in data coordinates; null when it's empty", () => {
    const mask = square(2, 2, 4, 4);
    square(10, 10, 20, 20).forEach((v, i) => v && (mask[i] = 1));
    const ring = largestMaskRing(mask, 50, 50, frame)!;
    expect(Math.min(...ring.xs)).toBe(20);
    expect(Math.max(...ring.xs)).toBe(40);
    expect(largestMaskRing(new Uint8Array(2500), 50, 50, frame)).toBeNull();
  });

  it('decodes each on-image box, index-aligned, null where off the image or with no mask', async () => {
    const prompts: SamPrompt[] = [];
    const session = {
      decode: jest.fn(async (_e: SamEmbedding, p: SamPrompt) => {
        prompts.push(p);
        const b = p.box!;
        const mask = b.x0 > 20 ? new Uint8Array(2500) : square(b.x0, b.y0, b.x1, b.y1);
        return { mask, width: 50, height: 50 };
      }),
    } as unknown as ISamSession;
    const embedding = { imageWidth: 50, imageHeight: 50 } as SamEmbedding;
    const seen: number[] = [];
    const out = await segmentBoxPrompts(
      session,
      embedding,
      [
        { x: 0, y: 0, width: 20, height: 20 },
        { x: 500, y: 0, width: 20, height: 20 },
        { x: 60, y: 0, width: 20, height: 20 },
      ],
      frame,
      { onBox: (i) => seen.push(i) },
    );
    expect(seen).toEqual([0, 1, 2]);
    expect(session.decode).toHaveBeenCalledTimes(2); // the box off the image is not decoded
    expect(prompts[0].box).toEqual({ x0: 0, y0: 0, x1: 10, y1: 10 });
    expect(out[0]).not.toBeNull();
    expect(Math.max(...out[0]!.xs)).toBe(20);
    expect(out[1]).toBeNull();
    expect(out[2]).toBeNull();
  });

  it('stops between boxes once aborted', async () => {
    const abort = new AbortController();
    const session = {
      decode: jest.fn(async () => {
        abort.abort();
        return { mask: square(0, 0, 5, 5), width: 50, height: 50 };
      }),
    } as unknown as ISamSession;
    const run = segmentBoxPrompts(
      session,
      { imageWidth: 50, imageHeight: 50 } as SamEmbedding,
      [
        { x: 0, y: 0, width: 20, height: 20 },
        { x: 30, y: 0, width: 20, height: 20 },
      ],
      frame,
      { signal: abort.signal },
    );
    await expect(run).rejects.toBeDefined();
    expect(session.decode).toHaveBeenCalledTimes(1);
  });
});
