import { of } from 'rxjs';

import type { TileAccessPort } from '../../contracts/ports/tile-access.port';
import { openStackFrames, stackBounds } from './stack-frames';

/** A w×h readback over an image twice its size (2 image px per screen px). */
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
  it('a plain image is one frame: the screen readback over the image area', async () => {
    const f = (await openStackFrames(viz(1), { current: 0 }))!;
    expect(f).toMatchObject({ depth: 1, current: 0, width: 4, height: 4, source: 'screen' });
    expect(f.rect).toEqual({ x: 0, y: 0, width: 8, height: 8 });
    const a = await f.read(0);
    const b = await f.read(0);
    expect(a.data).not.toBe(b.data); // a fresh buffer each read
    expect(a.data[4]).toBe(10);
  });

  it('a drawn area is cut from the readback by the crop engine, at the crop origin', async () => {
    const f = (await openStackFrames(viz(1), { current: 0, area: { x: 2, y: 4, width: 4, height: 2 } }))!;
    expect(f.rect).toEqual({ x: 2, y: 4, width: 4, height: 2 });
    expect([f.width, f.height]).toEqual([2, 1]);
    // Screen pixel (1, 2) = index 9 → value 90.
    expect((await f.read(0)).data[0]).toBe(90);
  });

  it('an area outside the view gives no frames', async () => {
    expect(await openStackFrames(viz(1), { current: 0, area: { x: 20, y: 20, width: 4, height: 4 } })).toBeNull();
  });

  it('a stack without tile access has only the slice on screen, still named current', async () => {
    expect(await openStackFrames(viz(5), { current: 2 })).toMatchObject({
      depth: 1,
      current: 2,
      source: 'screen',
    });
  });

  it('a stack with tile access re-crops every slice on the server at the same area and size', async () => {
    const tiles = { zoomOnRegion: jest.fn(() => of(new ArrayBuffer(0))) } as unknown as TileAccessPort;
    const f = (await openStackFrames(viz(5, 32, 32), { current: 2, tiles }))!;
    expect(f).toMatchObject({ depth: 5, current: 2, source: 'tiles', width: 32, height: 32 });
    await expect(f.read(3)).rejects.toThrow('slice 4');
    expect(tiles.zoomOnRegion).toHaveBeenCalledWith(
      { x: 0, y: 0, width: 64, height: 64 },
      { x: 0, y: 0, width: 32, height: 32 },
      3,
    );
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
