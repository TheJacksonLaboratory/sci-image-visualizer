import { channelsToRgba, cropChannelPlanes, readTiledChannelRegion } from './channel-region';
import type { TileDescriptor } from './tile-protocol';

/** A 2-D context that records what is drawn, and reads back `value` everywhere. */
function fakeCanvas(value: () => number) {
  const draws: unknown[][] = [];
  const g = {
    fillStyle: '',
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
    fillRect: jest.fn(),
    putImageData: jest.fn(),
    drawImage: jest.fn((...args: unknown[]) => void draws.push(args)),
    getImageData: jest.fn((_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4).fill(value()),
    })),
  };
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(g as never);
  return { g, draws };
}

describe('channel region', () => {
  afterEach(() => jest.restoreAllMocks());

  it('lays one channel as gray, two in R and G, three in R, G and B', () => {
    const a = new Uint8ClampedArray([1]);
    const b = new Uint8ClampedArray([2]);
    const c = new Uint8ClampedArray([3]);
    expect(Array.from(channelsToRgba([a], 1, 1))).toEqual([1, 1, 1, 255]);
    expect(Array.from(channelsToRgba([a, b], 1, 1))).toEqual([1, 2, 0, 255]);
    expect(Array.from(channelsToRgba([a, b, c], 1, 1))).toEqual([1, 2, 3, 255]);
  });

  it('reads each channel from the coarsest real level that holds the detail, only the tiles it touches', async () => {
    let v = 0;
    fakeCanvas(() => v);
    const descriptor = {
      width: 4096,
      height: 4096,
      tileSize: 512,
      z: 1,
      channels: 4,
      multichannel: true,
      realLevels: 2,
      levels: [
        { res: 0, width: 4096, height: 4096 },
        { res: 1, width: 2048, height: 2048 },
        { res: 2, width: 1024, height: 1024 }, // synthetic: no per-channel tiles
      ],
    } as TileDescriptor;
    const urls: string[] = [];
    const bitmap = { close: jest.fn() } as unknown as ImageBitmap;
    const planes = await readTiledChannelRegion(
      {
        descriptor,
        realLevels: 2,
        tileUrl: (c) => `${c.res}/${c.col}/${c.row}/${c.z}/${c.channel}`,
        fetchBitmap: async (url) => {
          urls.push(url);
          v = Number(url.split('/').pop()) * 10;
          return bitmap;
        },
      },
      // 1024 image px at 256 frame px: level 1 holds 512 px of it, the coarsest real one.
      { x: 1000, y: 0, width: 1024, height: 256 },
      256,
      64,
      3,
      [2, 0],
    );
    expect(urls).toEqual(['1/0/0/3/2', '1/1/0/3/2', '1/0/0/3/0', '1/1/0/3/0']);
    expect(planes.map((p) => [p.length, p[0]])).toEqual([
      [256 * 64, 20],
      [256 * 64, 0],
    ]);
  });

  it('crops a serverless channel plane stored smaller than the full resolution', () => {
    const { draws } = fakeCanvas(() => 7);
    const plane = { data: new Uint8ClampedArray(50 * 50 * 4), width: 50, height: 50 };
    const [p, empty] = cropChannelPlanes(
      [plane, { data: new Uint8ClampedArray(0), width: 0, height: 0 }],
      100,
      100,
      { x: 20, y: 40, width: 40, height: 20 },
      8,
      4,
    );
    expect(draws[0].slice(1)).toEqual([10, 20, 20, 10, 0, 0, 8, 4]);
    expect(p[0]).toBe(7);
    expect(empty.length).toBe(32);
  });
});
