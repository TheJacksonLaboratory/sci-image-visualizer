import type { ISamStackSession, SamPrompt, SamTrackMask } from '../../contracts/sam.contract';
import { propagatePrompts } from './propagation';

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
