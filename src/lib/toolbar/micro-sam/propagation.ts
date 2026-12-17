import type {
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
  const put = (frame: number, objectId: number, m: SamTrackMask) => {
    if (!m.present) return;
    if (opts.onMask) return opts.onMask(frame, objectId, m);
    let f = result.get(frame);
    if (!f) result.set(frame, (f = new Map()));
    f.set(objectId, m);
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
      // The pass towards slice 0 starts again from the prompts alone.
      await session.clearTracked(track);
      await run(true);
    }
    return result;
  } finally {
    await session.closeTrack(track).catch(() => undefined);
  }
}
