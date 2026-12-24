import { of } from 'rxjs';

import type { TileAccessPort } from '../../contracts/ports/tile-access.port';
import * as viewAtScale from '../segmentation/view-at-scale';
import { MAX_FRAME_PIXELS, openStackFrames, stackBounds } from './stack-frames';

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

  it('chosen channels are read on their own, every slice, at the screen detail, in R, G and B', async () => {
    const reader = jest.fn(async (_r: unknown, w: number, h: number, z: number) => [
      new Uint8ClampedArray(w * h).fill(10 + z),
      new Uint8ClampedArray(w * h).fill(20 + z),
    ]);
    const tiles = { zoomOnRegion: jest.fn() } as unknown as TileAccessPort;
    const f = (await openStackFrames(viz(5), { current: 2, tiles, channels: reader }))!;
    expect(f).toMatchObject({ depth: 5, current: 2, source: 'channels', width: 4, height: 4 });
    expect(f.rect).toEqual({ x: 0, y: 0, width: 8, height: 8 });
    const px = await f.read(3);
    expect(Array.from(px.data.subarray(0, 4))).toEqual([13, 23, 0, 255]);
    expect(reader).toHaveBeenCalledWith({ x: 0, y: 0, width: 8, height: 8 }, 4, 4, 3);
    expect(tiles.zoomOnRegion).not.toHaveBeenCalled();
    reader.mockResolvedValueOnce([]);
    await expect(f.read(0)).rejects.toThrow('channels of slice 1');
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

  it('a stack of slice files reads every slice from its file, on whole pixels, before the tile server', async () => {
    const files = jest.fn(async (z: number, _r: unknown, width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4).fill(z),
      width,
      height,
    }));
    const tiles = { zoomOnRegion: jest.fn(() => of(new ArrayBuffer(0))) } as unknown as TileAccessPort;
    const area = { x: 1.5, y: 2.2, width: 4, height: 3 };
    const f = (await openStackFrames(viz(5), { current: 2, tiles, files, area }))!;
    expect(f).toMatchObject({ depth: 5, current: 2, source: 'files', width: 5, height: 4 });
    expect(f.rect).toEqual({ x: 1, y: 2, width: 5, height: 4 });
    // The slice on screen too, so every slice is read alike.
    expect((await f.read(2)).data[0]).toBe(2);
    expect((await f.read(4)).data[0]).toBe(4);
    expect(files).toHaveBeenCalledWith(4, f.rect, 5, 4);
    expect(tiles.zoomOnRegion).not.toHaveBeenCalled();
  });

  it('a large area of slice files is read coarser, within the frame budget', async () => {
    const files = jest.fn();
    const big = { x: 0, y: 0, width: 8, height: 8 };
    const huge = viz(3);
    (huge as { getTrueImageSize: () => unknown }).getTrueImageSize = () => ({ width: 8, height: 8 });
    const f = (await openStackFrames(huge, { current: 0, files, area: big }))!;
    expect(f.width * f.height).toBeLessThanOrEqual(MAX_FRAME_PIXELS);
    expect([f.width, f.height]).toEqual([8, 8]);
  });

  it('with the `image`, an area past the view is read from the server at full resolution, or not at all', async () => {
    const crop = jest.spyOn(viewAtScale, 'fetchCrop').mockImplementation(async (_t, _r, w, h) => ({
      data: new Uint8ClampedArray(w * h * 4),
      width: w,
      height: h,
    }));
    const tiles = {} as TileAccessPort;
    const image = { x: 0, y: 0, width: 200, height: 200 };
    const area = { x: 100, y: 150, width: 80, height: 80 }; // off the 64 px view, past the image's edge
    const f = (await openStackFrames(viz(5, 32, 32), { current: 3, area, image, factor: 1, screenTiles: tiles }))!;
    expect(f).toMatchObject({ rect: { x: 100, y: 150, width: 80, height: 50 }, width: 80, height: 50 });
    expect(crop).toHaveBeenCalledWith(tiles, f.rect, 80, 50, 3);
    // Zoomed in past full resolution, still full resolution.
    const near = { x: 0, y: 0, width: 32, height: 32 };
    const zoomedIn = { current: 0, area: near, image, factor: 1, screenTiles: tiles };
    expect(await openStackFrames(viz(1, 256, 256), zoomedIn)).toMatchObject({ width: 32 });
    expect(await openStackFrames(viz(1), { current: 0, area: near, image, factor: 1 })).toBeNull();
    crop.mockRestore();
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

  it('with the visualizer slide-crop: the cut-out and its origin, other slices from the cache', async () => {
    const crops: number[] = [];
    const v = {
      ...(viz(3, 32, 32) as object),
      cropImageRegion: jest.fn(async (box: { x0: number; y0: number }, z?: number) => {
        crops.push(z ?? -1);
        if (z === 9) return null;
        return {
          data: new Uint8ClampedArray(10 * 5 * 4).fill((z ?? 0) * 10),
          width: 10,
          height: 5,
          origin: { x: box.x0, y: box.y0, scaleX: 2, scaleY: 2 },
        };
      }),
    };
    const f = (await openStackFrames(v as never, { current: 1, area: { x: 4, y: 6, width: 20, height: 10 } }))!;
    expect(f).toMatchObject({ depth: 3, current: 1, source: 'cache', width: 10, height: 5 });
    expect(f.rect).toEqual({ x: 4, y: 6, width: 20, height: 10 });
    expect((await f.read(2)).data[0]).toBe(20);
    expect((await f.read(1)).data[0]).toBe(10);
    expect(v.cropImageRegion).toHaveBeenCalledWith({ x0: 4, y0: 6, x1: 24, y1: 16 }, 1);
  });

  it('a slice missing from the cache falls back to the tile server, slice by slice', async () => {
    const tiles = { zoomOnRegion: jest.fn(() => of(new ArrayBuffer(0))) } as unknown as TileAccessPort;
    const v = {
      ...(viz(4, 32, 32) as object),
      // Slices 0–2 are held by the backend; slice 3 is not.
      cropImageRegion: jest.fn(async (box: { x0: number; y0: number }, z?: number) =>
        z === 3
          ? null
          : {
              data: new Uint8ClampedArray(20 * 20 * 4).fill((z ?? 0) * 10),
              width: 20,
              height: 20,
              origin: { x: box.x0, y: box.y0, scaleX: 2, scaleY: 2 },
            },
      ),
    };
    const f = (await openStackFrames(v as never, { current: 1, tiles }))!;
    expect(f).toMatchObject({ depth: 4, source: 'cache' });
    expect((await f.read(2)).data[0]).toBe(20);
    expect(tiles.zoomOnRegion).not.toHaveBeenCalled();
    // jsdom cannot decode the server's image, so the read fails, but only after asking the server.
    await expect(f.read(3)).rejects.toThrow('from the server');
    expect(tiles.zoomOnRegion).toHaveBeenCalledWith(expect.anything(), { x: 0, y: 0, width: 20, height: 20 }, 3);
    // Without tile access, a missing slice is reported as not loaded.
    const g = (await openStackFrames(v as never, { current: 1 }))!;
    await expect(g.read(3)).rejects.toThrow('not loaded');
  });

  it('slices the backend does not hold come from the tile server, at the cut-out size', async () => {
    const tiles = { zoomOnRegion: jest.fn(() => of(new ArrayBuffer(0))) } as unknown as TileAccessPort;
    const v = {
      ...(viz(3, 32, 32) as object),
      cropImageRegion: jest.fn(async (_box: unknown, z?: number) =>
        z === 0
          ? {
              data: new Uint8ClampedArray(20 * 20 * 4),
              width: 20,
              height: 20,
              origin: { x: 0, y: 0, scaleX: 3, scaleY: 3 },
            }
          : null,
      ),
    };
    const f = (await openStackFrames(v as never, { current: 0, tiles }))!;
    expect(f).toMatchObject({ depth: 3, source: 'tiles', width: 20, height: 20 });
    expect(f.rect).toEqual({ x: 0, y: 0, width: 60, height: 60 });
    await expect(f.read(1)).rejects.toThrow('slice 2');
    expect(tiles.zoomOnRegion).toHaveBeenCalledWith(
      { x: 0, y: 0, width: 60, height: 60 },
      { x: 0, y: 0, width: 20, height: 20 },
      1,
    );
  });

  it('zoomed out, `factor` reads every slice from the server at that scale; else the screen', async () => {
    const crop = jest.spyOn(viewAtScale, 'fetchCrop').mockImplementation(async (_t, _r, w, h, z) => ({
      data: new Uint8ClampedArray(w * h * 4).fill(z),
      width: w,
      height: h,
    }));
    const tiles = {} as TileAccessPort;
    const area = { x: 10.4, y: 20, width: 40, height: 40 };
    const opts = { current: 1, tiles, area, factor: 1 };
    // 2 image px per screen px; full resolution asked, on whole pixels.
    const f = (await openStackFrames(viz(3, 64, 64), { ...opts, screenTiles: tiles }))!;
    expect(f).toMatchObject({ depth: 3, source: 'tiles', width: 40, height: 40 });
    expect(f.rect).toEqual({ x: 10, y: 20, width: 40, height: 40 });
    expect((await f.read(1)).data[0]).toBe(1);
    expect((await f.read(2)).data[0]).toBe(2);
    // The server's pixels are not the screen's (adjusted channels): the slice comes from the screen.
    const screen = (await openStackFrames(viz(3, 64, 64), { ...opts, screenTiles: null }))!;
    expect(screen.width).toBeLessThan(25);
    // No crop for this image: the same.
    crop.mockResolvedValue(null);
    expect((await openStackFrames(viz(1, 64, 64), { ...opts, screenTiles: tiles }))!.source).toBe('screen');
    crop.mockRestore();
  });
});
