import { countMask } from '../../spatial/spatial-selection';
import type {
  ISamSession,
  ISamStackSession,
  SamFrameReader,
  SamIntensityBounds,
  SamPrompt,
  SamTrackMask,
} from '../../contracts/sam.contract';

/** One object to follow: its id and its prompt on the seed frame. */
export interface PropagationPrompt {
  objectId: number;
  prompt: SamPrompt;
}

export interface PropagationOptions {
  /**
   * `z`: a volume, propagated from the seed slice in both directions;
   * `t`: a time series, tracked forward from the seed frame (micro-sam's default).
   */
  mode: 'z' | 't';
  /** The prompted frame. */
  seed: number;
  /** Number of frames. */
  depth: number;
  /** The stack's intensity normalisation (micro-sam2: percentiles over the volume). */
  bounds?: SamIntensityBounds | null;
  /** Stop following an object after it is absent on this many consecutive frames
   *  (it left the volume / the field of view). 0 never stops. */
  stopAfterAbsent?: number;
  signal?: AbortSignal;
  /**
   * Take each present mask as soon as it is computed (e.g. to contour it into a
   * region). When set, the masks are not kept: the result is empty, so a long stack
   * does not hold a full-resolution mask per object per frame.
   */
  onMask?: (frame: number, objectId: number, mask: SamTrackMask) => void;
  /** Frames done so far, of `total`. */
  onProgress?: (done: number, total: number) => void;
}

/** Per frame, the mask of each object present on it. */
export type PropagationResult = Map<number, Map<number, SamTrackMask>>;

/**
 * Follow each prompted object through a stack with SAM2's memory: segment it on the
 * seed frame from its prompt, then frame by frame from what the model remembers of
 * the frames before. One encode per frame serves every object. Frames on which an
 * object is absent hold no mask for it. Rejects with an `AbortError` when cancelled;
 * the session's propagation is closed either way.
 */
export async function propagatePrompts(
  session: ISamStackSession,
  read: SamFrameReader,
  prompts: PropagationPrompt[],
  opts: PropagationOptions,
): Promise<PropagationResult> {
  const { seed, depth, mode } = opts;
  if (prompts.length === 0) throw new Error('No prompts to propagate.');
  if (seed < 0 || seed >= depth) throw new Error(`Seed frame ${seed} is outside the stack (0–${depth - 1}).`);
  const stopAfter = opts.stopAfterAbsent ?? 3;
  const total = mode === 'z' ? depth : depth - seed;
  let done = 0;
  const result: PropagationResult = new Map();
  const keep = maskSink(result, opts);
  const put = (frame: number, objectId: number, m: SamTrackMask) => {
    if (m.present) keep(frame, objectId, m);
  };
  const check = () => {
    if (opts.signal?.aborted) throw new DOMException('Propagation cancelled', 'AbortError');
  };
  const encode = async (frame: number) => {
    check();
    await session.encodeTrackFrame(track, frame, await read(frame), call);
  };
  const step = () => opts.onProgress?.(++done, total);
  const call = { signal: opts.signal };

  const track = await session.openTrack(depth, opts.bounds ?? null);
  try {
    await encode(seed);
    for (const p of prompts) {
      check();
      put(seed, p.objectId, await session.promptTrack(track, p.objectId, seed, p.prompt, call));
    }
    step();

    const run = async (reverse: boolean) => {
      const absent = new Map<number, number>();
      const live = new Set(prompts.map((p) => p.objectId));
      for (let f = reverse ? seed - 1 : seed + 1; reverse ? f >= 0 : f < depth; f += reverse ? -1 : 1) {
        if (live.size === 0) {
          // Nothing left to follow: the remaining frames count as done.
          step();
          continue;
        }
        await encode(f);
        for (const id of [...live]) {
          check();
          const m = await session.stepTrack(track, id, f, reverse, call);
          put(f, id, m);
          const a = m.present ? 0 : (absent.get(id) ?? 0) + 1;
          absent.set(id, a);
          if (stopAfter > 0 && a >= stopAfter) live.delete(id);
        }
        step();
      }
    };
    await run(false);
    if (mode === 'z' && seed > 0) {
      // The pass towards slice 0 starts again from the prompts, without the results next to them.
      await session.clearTracked(track);
      await run(true);
    }
    return result;
  } finally {
    await session.closeTrack(track).catch(() => undefined);
  }
}

/** A model without SAM2's memory: its masks are carried from frame to frame as prompts. */
export type ProjectionSession = Pick<ISamSession, 'embed' | 'decode'>;

/**
 * How much a mask may change from one frame to the next before the object counts as lost
 * (intersection over union of the two masks): `z`, micro-sam's `segment_mask_in_volume`
 * default (0.8); `t`, looser, as cells move between the frames of a time series.
 */
export const PROJECTION_IOU = { z: 0.8, t: 0.5 } as const;

/**
 * Follow each prompted object through a stack with a SAM model that has no memory (micro-sam
 * v1, patho-sam), as micro-sam's 3-D and tracking annotators do with them: segment it on the
 * seed frame from its prompt, then on each next frame from its mask on the frame before,
 * projected as a prompt (its box and an inner point). An object is no longer followed once
 * its mask is empty or changes more than {@link PROJECTION_IOU} allows. One encode per frame
 * serves every object. Same options and result as {@link propagatePrompts}.
 */
export async function projectPrompts(
  session: ProjectionSession,
  read: SamFrameReader,
  prompts: PropagationPrompt[],
  opts: PropagationOptions,
): Promise<PropagationResult> {
  const { seed, depth, mode } = opts;
  if (prompts.length === 0) throw new Error('No prompts to propagate.');
  if (seed < 0 || seed >= depth) throw new Error(`Seed frame ${seed} is outside the stack (0–${depth - 1}).`);
  const minIou = PROJECTION_IOU[mode];
  const total = mode === 'z' ? depth : depth - seed;
  let done = 0;
  const result: PropagationResult = new Map();
  const put = maskSink(result, opts);
  const check = () => {
    if (opts.signal?.aborted) throw new DOMException('Propagation cancelled', 'AbortError');
  };
  const embed = async (frame: number) => {
    check();
    return session.embed(await read(frame), { signal: opts.signal });
  };
  const step = () => opts.onProgress?.(++done, total);

  // The seed frame, from the prompts. A mask handed to `put` may be transferred away (to
  // the worker that outlines it), so the next frame's prompt is taken from it first.
  const seedMasks = new Map<number, SamPrompt>();
  const seedEmbedding = await embed(seed);
  const seeds = new Map<number, Uint8Array>();
  for (const p of prompts) {
    check();
    const m = await session.decode(seedEmbedding, p.prompt);
    if (!countMask(m.mask)) continue;
    const next = maskPrompt(m.mask, m.width, m.height);
    if (next) seedMasks.set(p.objectId, next);
    seeds.set(p.objectId, m.mask.slice());
    put(seed, p.objectId, { ...m, present: true });
  }
  step();

  const run = async (reverse: boolean) => {
    const live = new Map<number, { prompt: SamPrompt; mask: Uint8Array }>();
    for (const [id, prompt] of seedMasks) live.set(id, { prompt, mask: seeds.get(id) as Uint8Array });
    for (let f = reverse ? seed - 1 : seed + 1; reverse ? f >= 0 : f < depth; f += reverse ? -1 : 1) {
      if (live.size === 0) {
        step(); // nothing left to follow: the remaining frames count as done
        continue;
      }
      const embedding = await embed(f);
      for (const [id, prev] of [...live]) {
        check();
        const m = await session.decode(embedding, prev.prompt);
        const next = countMask(m.mask) ? maskPrompt(m.mask, m.width, m.height) : null;
        if (!next || maskIou(prev.mask, m.mask) < minIou) {
          live.delete(id);
          continue;
        }
        live.set(id, { prompt: next, mask: m.mask.slice() });
        put(f, id, { ...m, present: true });
      }
      step();
    }
  };
  await run(false);
  if (mode === 'z' && seed > 0) await run(true);
  return result;
}

/** Intersection over union of two 0/1 masks of one size. */
export function maskIou(a: Uint8Array, b: Uint8Array): number {
  let inter = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] !== 0;
    const y = b[i] !== 0;
    if (x && y) inter++;
    if (x || y) union++;
  }
  return union ? inter / union : 0;
}

/**
 * A mask as the prompt for the next frame: its bounding box, and a positive point on the
 * mask pixel nearest its centroid (inside it, even for a curved object). Null for an empty mask.
 */
export function maskPrompt(mask: Uint8Array, width: number, height: number): SamPrompt | null {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  let sx = 0;
  let sy = 0;
  let n = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      sx += x;
      sy += y;
      n++;
    }
  }
  if (!n) return null;
  const cx = sx / n;
  const cy = sy / n;
  let px = Math.round(cx);
  let py = Math.round(cy);
  if (!mask[py * width + px]) {
    let best = Infinity;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (!mask[y * width + x]) continue;
        const d = (x - cx) ** 2 + (y - cy) ** 2;
        if (d < best) {
          best = d;
          px = x;
          py = y;
        }
      }
    }
  }
  return {
    box: { x0, y0, x1: x1 + 1, y1: y1 + 1 },
    points: [{ x: px + 0.5, y: py + 0.5, label: 1 }],
  };
}

/** Where a propagation's masks go: to `opts.onMask` when given, else into `result`. */
function maskSink(
  result: PropagationResult,
  opts: PropagationOptions,
): (frame: number, objectId: number, m: SamTrackMask) => void {
  return (frame, objectId, m) => {
    if (opts.onMask) return opts.onMask(frame, objectId, m);
    let f = result.get(frame);
    if (!f) result.set(frame, (f = new Map()));
    f.set(objectId, m);
  };
}
