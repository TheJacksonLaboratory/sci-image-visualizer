import type { ISamStackSession, SamPrompt, SamTrackMask } from '../../contracts/sam.contract';
import { maskIou, maskPrompt, projectPrompts, propagatePrompts } from './propagation';

/** A fake stack session that logs its calls; object `absentOn(id, frame)` marks absences. */
function fakeSession(absentOn: (id: number, frame: number) => boolean = () => false) {
  const log: string[] = [];
  const mask = (present: boolean): SamTrackMask => ({
    mask: new Uint8Array(4).fill(present ? 1 : 0),
    width: 2,
    height: 2,
    iou: 1,
    present,
  });
  const session = {
    canPropagate: () => true,
    openTrack: jest.fn(async (n: number, bounds?: unknown) => {
      log.push(`open ${n} ${bounds ? 'bounds' : 'none'}`);
      return 7;
    }),
    encodeTrackFrame: jest.fn(async (_t: number, f: number) => void log.push(`enc ${f}`)),
    promptTrack: jest.fn(async (_t: number, id: number, f: number, _p: SamPrompt) => {
      log.push(`prompt ${id}@${f}`);
      return mask(true);
    }),
    stepTrack: jest.fn(async (_t: number, id: number, f: number, rev: boolean) => {
      log.push(`step ${id}@${f}${rev ? 'r' : ''}`);
      return mask(!absentOn(id, f));
    }),
    clearTracked: jest.fn(async () => void log.push('clear')),
    closeTrack: jest.fn(async () => void log.push('close')),
  } as unknown as ISamStackSession;
  return { session, log };
}

const read = async () => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 });
const box: SamPrompt = { box: { x0: 0, y0: 0, x1: 1, y1: 1 } };

describe('propagatePrompts', () => {
  it('z: both directions from the seed, one encode per frame, memory cleared between passes', async () => {
    const { session, log } = fakeSession();
    const progress: number[] = [];
    const res = await propagatePrompts(
      session,
      read,
      [
        { objectId: 1, prompt: box },
        { objectId: 2, prompt: box },
      ],
      {
        mode: 'z',
        seed: 1,
        depth: 3,
        bounds: { lower: [0, 0, 0], upper: [1, 1, 1] },
        onProgress: (d) => progress.push(d),
      },
    );
    expect(log).toEqual([
      'open 3 bounds',
      'enc 1',
      'prompt 1@1',
      'prompt 2@1',
      'enc 2',
      'step 1@2',
      'step 2@2',
      'clear',
      'enc 0',
      'step 1@0r',
      'step 2@0r',
      'close',
    ]);
    expect([...res.keys()].sort()).toEqual([0, 1, 2]);
    expect(res.get(0)!.size).toBe(2);
    expect(progress).toEqual([1, 2, 3]);
  });

  it('onMask takes each present mask as it is computed, and the result keeps none', async () => {
    const { session } = fakeSession((id, f) => id === 2 && f === 2);
    const seen: string[] = [];
    const res = await propagatePrompts(
      session,
      read,
      [
        { objectId: 1, prompt: box },
        { objectId: 2, prompt: box },
      ],
      { mode: 't', seed: 0, depth: 3, onMask: (f, id, m) => seen.push(`${id}@${f}:${m.present}`) },
    );
    expect(seen).toEqual(['1@0:true', '2@0:true', '1@1:true', '2@1:true', '1@2:true']);
    expect(res.size).toBe(0);
  });

  it('t: forward only from the seed', async () => {
    const { session, log } = fakeSession();
    const res = await propagatePrompts(session, read, [{ objectId: 1, prompt: box }], {
      mode: 't',
      seed: 1,
      depth: 3,
    });
    expect(log.filter((l) => l.startsWith('step'))).toEqual(['step 1@2']);
    expect(log).not.toContain('clear');
    expect(res.has(0)).toBe(false);
  });

  it('drops absent frames and stops following an object absent long enough', async () => {
    const { session, log } = fakeSession((id, f) => id === 1 && f >= 1);
    const res = await propagatePrompts(
      session,
      read,
      [
        { objectId: 1, prompt: box },
        { objectId: 2, prompt: box },
      ],
      { mode: 't', seed: 0, depth: 6, stopAfterAbsent: 2 },
    );
    expect(log.filter((l) => l.startsWith('step 1'))).toEqual(['step 1@1', 'step 1@2']);
    expect(res.get(1)!.has(1)).toBe(false);
    expect(res.get(5)!.has(2)).toBe(true);
  });

  it('cancels with an AbortError and still closes the propagation', async () => {
    const { session, log } = fakeSession();
    const ctrl = new AbortController();
    const p = propagatePrompts(session, read, [{ objectId: 1, prompt: box }], {
      mode: 'z',
      seed: 0,
      depth: 5,
      signal: ctrl.signal,
      onProgress: (d) => d === 2 && ctrl.abort(),
    });
    await expect(p).rejects.toThrow('cancelled');
    expect(log[log.length - 1]).toBe('close');
  });

  it('refuses a run without prompts or with the seed outside the stack', async () => {
    const { session } = fakeSession();
    await expect(propagatePrompts(session, read, [], { mode: 'z', seed: 0, depth: 2 })).rejects.toThrow(
      'No prompts',
    );
    await expect(
      propagatePrompts(session, read, [{ objectId: 1, prompt: box }], { mode: 'z', seed: 3, depth: 2 }),
    ).rejects.toThrow('outside');
  });
});

describe('projectPrompts (a SAM model without memory)', () => {
  const W = 8;
  /** A W×W mask with a square of side `n` at (`x`, `y`). */
  const square = (x: number, y: number, n: number) => {
    const m = new Uint8Array(W * W);
    for (let j = y; j < y + n; j++) for (let i = x; i < x + n; i++) m[j * W + i] = 1;
    return m;
  };
  /** A session whose object sits at `at(frame)` (null: gone), whatever the prompt. */
  function session(at: (frame: number) => [number, number, number] | null) {
    const log: string[] = [];
    let frame = -1;
    const s = {
      embed: jest.fn(async (img: { data: Uint8ClampedArray }) => {
        frame = img.data[0];
        log.push(`embed ${frame}`);
        return { data: new Float32Array(0), dims: [], scale: 1, imageWidth: W, imageHeight: W, token: frame };
      }),
      decode: jest.fn(async (_e: unknown, p: SamPrompt) => {
        log.push(`decode ${frame} ${p.box ? 'box' : ''}${p.points?.length ? '+point' : ''}`);
        const sq = at(frame);
        return { mask: sq ? square(...sq) : new Uint8Array(W * W), width: W, height: W, iou: 1 };
      }),
    };
    return { s, log };
  }
  const frameRead = async (z: number) => ({ data: new Uint8ClampedArray(W * W * 4).fill(z), width: W, height: W });

  it('z: from the seed both ways, each next frame prompted by the mask before it', async () => {
    const { s, log } = session(() => [2, 2, 4]);
    const res = await projectPrompts(s, frameRead, [{ objectId: 5, prompt: box }], {
      mode: 'z',
      seed: 1,
      depth: 3,
    });
    expect([...res.keys()].sort()).toEqual([0, 1, 2]);
    expect(res.get(2)!.get(5)!.present).toBe(true);
    expect(log).toEqual([
      'embed 1',
      'decode 1 box',
      'embed 2',
      'decode 2 box+point',
      'embed 0',
      'decode 0 box+point',
    ]);
  });

  it('stops following an object that is gone or changed too much; t runs forward only', async () => {
    // Frame 2: the object moved half away (IoU 1/3 < 0.8 in z, < 0.5 in t); frame 3: gone.
    const at = (f: number): [number, number, number] | null => (f < 2 ? [0, 0, 4] : f === 2 ? [2, 0, 4] : null);
    const z = await projectPrompts(session(at).s, frameRead, [{ objectId: 1, prompt: box }], {
      mode: 'z',
      seed: 0,
      depth: 4,
    });
    expect([...z.keys()]).toEqual([0, 1]);
    const progress: number[] = [];
    const t = await projectPrompts(session(at).s, frameRead, [{ objectId: 1, prompt: box }], {
      mode: 't',
      seed: 1,
      depth: 4,
      onProgress: (d) => progress.push(d),
    });
    expect([...t.keys()]).toEqual([1]);
    expect(progress).toEqual([1, 2, 3]);
  });

  it('cancels with an AbortError', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      projectPrompts(session(() => [0, 0, 2]).s, frameRead, [{ objectId: 1, prompt: box }], {
        mode: 'z',
        seed: 0,
        depth: 2,
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('maskPrompt: the box and a point inside the mask; maskIou', () => {
    // An L shape: its centroid falls outside it, so the point moves onto the mask.
    const m = new Uint8Array(W * W);
    for (let i = 0; i < 6; i++) m[i] = 1; // top row, x 0..5
    for (let j = 0; j < 6; j++) m[j * W] = 1; // left column
    const p = maskPrompt(m, W, W)!;
    expect(p.box).toEqual({ x0: 0, y0: 0, x1: 6, y1: 6 });
    const q = p.points![0];
    expect(m[Math.floor(q.y) * W + Math.floor(q.x)]).toBe(1);
    expect(maskPrompt(new Uint8Array(W * W), W, W)).toBeNull();
    expect(maskIou(square(0, 0, 4), square(2, 0, 4))).toBeCloseTo(8 / 24);
  });
});
