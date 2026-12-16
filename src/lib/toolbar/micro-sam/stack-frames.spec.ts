import { of } from 'rxjs';

import type { TileAccessPort } from '../../contracts/ports/tile-access.port';
import { boxResize, openStackFrames, stackBounds } from './stack-frames';

function viz(depth: number, w = 4, h = 4) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([i * 10, i * 10, i * 10, 255], i * 4);
  return {
    getDisplayedPixelData: () => ({ data, width: w, height: h, channels: 4 }),
    getDisplayedSourceRect: () => ({ x: 0, y: 0, width: w * 2, height: h * 2 }),
    getTrueImageSize: () => ({ width: w * 2, height: h * 2 }),
    getImageMeta: () => of([{ z: depth }]),
  } as never;
}

describe('stack frames', () => {
  it('a plain image is one frame: the screen pixels over the image area', async () => {
    const f = openStackFrames(viz(1), { current: 0 })!;
    expect(f).toMatchObject({ depth: 1, current: 0, width: 4, height: 4, source: 'screen' });
    expect(f.rect).toEqual({ x: 0, y: 0, width: 8, height: 8 });
    const a = await f.read(0);
    const b = await f.read(0);
    expect(a.data).not.toBe(b.data); // a fresh buffer each read
    expect(a.data[4]).toBe(10);
  });

  it('a stack without tiles or URLs falls back to the slice on screen', () => {
    expect(openStackFrames(viz(5), { current: 2 })).toMatchObject({ depth: 1, current: 0, source: 'screen' });
  });

  it('a stack with tile access reads every slice from the server', async () => {
    const tiles = { zoomOnRegion: jest.fn(() => of(new ArrayBuffer(0))) } as unknown as TileAccessPort;
    const f = openStackFrames(viz(5, 32, 32), { current: 2, tiles })!;
    expect(f).toMatchObject({ depth: 5, current: 2, source: 'tiles' });
    await expect(f.read(3)).rejects.toThrow('slice 4');
    expect(tiles.zoomOnRegion).toHaveBeenCalledWith(expect.anything(), expect.anything(), 3);
  });

  it('boxResize averages when shrinking and repeats when enlarging', () => {
    const src = new Uint8ClampedArray([0, 0, 0, 255, 100, 100, 100, 255, 50, 50, 50, 255, 150, 150, 150, 255]);
    expect(Array.from(boxResize(src, 2, 2, 1, 1))).toEqual([75, 75, 75, 255]);
    expect(Array.from(boxResize(src, 2, 2, 4, 4).subarray(0, 8))).toEqual([0, 0, 0, 255, 0, 0, 0, 255]);
  });

  it('stackBounds samples at most maxSlices slices, evenly, including both ends', async () => {
    const read = jest.fn(async (z: number) => ({
      data: new Uint8ClampedArray(16).fill(z * 10),
      width: 2,
      height: 2,
    }));
    const b = await stackBounds({ depth: 20, read } as never, 4);
    expect(read.mock.calls.map((c) => c[0])).toEqual([0, 6, 13, 19]);
    expect(b.lower.length).toBe(3);
    expect(b.upper[0]).toBeGreaterThanOrEqual(b.lower[0]);
  });
});
