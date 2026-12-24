import {
  cropEmbeddingToImage,
  fillRings,
  gridLabels,
  gridToImage,
  probaToImage,
  objectFeatures,
  pixelArea,
  pixelFeatures,
  pixelGrid,
  resizeChannelsLast,
  roundHalfEven,
  type EmbeddingImage,
} from './features';

/** A 2-channel 4×4 embedding: channel 0 = x index, channel 1 = y index. */
function ramp(imageWidth: number, imageHeight: number, g = 4): EmbeddingImage {
  const data = new Float32Array(2 * g * g);
  for (let y = 0; y < g; y++) {
    for (let x = 0; x < g; x++) {
      data[y * g + x] = x;
      data[g * g + y * g + x] = y;
    }
  }
  return { data, channels: 2, gridHeight: g, gridWidth: g, imageWidth, imageHeight };
}

const square = (x0: number, y0: number, x1: number, y1: number) => [
  [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ],
];

describe('micro-sam features', () => {
  it('roundHalfEven is Python’s round', () => {
    expect([0.5, 1.5, 2.5, -0.5, 2.4, 2.6].map(roundHalfEven)).toEqual([0, 2, 2, -0, 2, 3]);
  });

  it('pixelGrid fits the longest side to 256', () => {
    expect(pixelGrid(1000, 500)).toEqual({ gh: 128, gw: 256 });
    expect(pixelGrid(100, 300)).toEqual({ gh: 256, gw: 85 });
    expect(pixelGrid(10, 10000)).toEqual({ gh: 256, gw: 1 });
  });

  it('crops the embedding to the image aspect (padding at the bottom/right)', () => {
    const wide = cropEmbeddingToImage(ramp(200, 100));
    expect([wide.h, wide.w]).toEqual([2, 4]);
    const tall = cropEmbeddingToImage(ramp(100, 200));
    expect([tall.h, tall.w]).toEqual([4, 2]);
    expect(Array.from(tall.data.subarray(0, 8))).toEqual([0, 1, 0, 1, 0, 1, 0, 1]);
  });

  it('resizeChannelsLast is half-pixel bilinear, channels last', () => {
    const out = resizeChannelsLast(Float32Array.from([0, 4]), 1, 1, 2, 1, 4);
    expect(Array.from(out)).toEqual([0, 1, 3, 4]);
    const two = resizeChannelsLast(Float32Array.from([1, 2]), 2, 1, 1, 1, 2);
    expect(Array.from(two)).toEqual([1, 2, 1, 2]);
  });

  it('pixelFeatures: one 256-d (here 2-d) row per grid cell', () => {
    const { features, gh, gw } = pixelFeatures(ramp(512, 512));
    expect([gh, gw]).toEqual([256, 256]);
    expect(features).toHaveLength(256 * 256 * 2);
    // The last cell reads the embedding's last row/column.
    expect(features[(256 * 256 - 1) * 2]).toBeCloseTo(3, 5);
  });

  it('fillRings fills pixel centres inside, even-odd for holes', () => {
    const rows: [number, number, number][] = [];
    fillRings(square(0, 0, 3, 2), 10, 10, (y, a, b) => rows.push([y, a, b]));
    expect(rows).toEqual([
      [0, 0, 3],
      [1, 0, 3],
    ]);
    const ring = [...square(0, 0, 4, 4), ...square(1, 1, 3, 3)];
    expect(pixelArea(ring, 10, 10)).toBe(16 - 4);
    expect(pixelArea(square(-5, -5, 2, 2), 10, 10)).toBe(4); // clipped to the image
  });

  it('gridLabels: majority class per cell, 0 where unlabelled', () => {
    // 8×8 image, 4×4 grid: each cell is 2×2 pixels.
    const labels = gridLabels(
      [
        { rings: square(0, 0, 2, 2), classIndex: 1 },
        // 2 of the first cell's 4 pixels: a tie keeps class 1 (the first maximum).
        { rings: square(1, 0, 2, 2), classIndex: 2 },
        { rings: square(6, 6, 8, 8), classIndex: 2 },
      ],
      8,
      8,
      4,
      4,
      2,
    );
    expect(labels[0]).toBe(1);
    expect(labels[15]).toBe(2);
    expect(labels[5]).toBe(0);
  });

  it('probaToImage keeps each cell class at its centre; the boundary is where the probabilities cross', () => {
    // Two cells in a row: class 1 sure on the left (0.9), class 2 less so on the right (0.7).
    const proba = Float32Array.from([0.9, 0.1, 0.3, 0.7]);
    const map = Array.from(probaToImage(proba, 2, 1, 2, 8, 1));
    // Centres at x = 1.5 and 5.5; p1 − p2 = 0.8 → −0.4 crosses 2/3 of the way: at x ≈ 4.2.
    expect(map).toEqual([1, 1, 1, 1, 1, 2, 2, 2]);
    // gridToImage cuts at the middle (x = 4) instead.
    expect(Array.from(gridToImage([1, 2], 1, 2, 8, 1))).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
    // One class-2 cell of four: its boundary is a curve through the pixels, not the cell's square.
    const n = 32;
    const corner = probaToImage(Float32Array.from([1, 0, 1, 0, 1, 0, 0, 1]), 2, 2, 2, n, n);
    const firstClass2 = Array.from({ length: n }, (_, y) => corner.subarray(y * n, y * n + n).indexOf(2));
    expect(new Set(firstClass2.filter((x) => x >= 0)).size).toBeGreaterThan(4);
  });

  it('gridToImage projects back by nearest neighbour', () => {
    expect(Array.from(gridToImage([1, 2], 1, 2, 4, 1))).toEqual([1, 1, 2, 2]);
  });

  it('objectFeatures: [area, per-channel means] over the r×r grid; tiny objects get none', () => {
    // 4×4 image, embedding 4×4 → r = 4, one cell per pixel.
    const e = ramp(4, 4);
    const { features, valid, dim } = objectFeatures(e, [
      square(0, 0, 2, 4),
      square(3, 0, 4, 1),
      square(1.6, 1.6, 1.9, 1.9),
    ]);
    expect(dim).toBe(3);
    expect(valid).toEqual([true, true, false]);
    expect(features[0]).toBe(8); // area
    expect(features[1]).toBeCloseTo(0.5, 5); // mean x over columns 0-1
    expect(features[2]).toBeCloseTo(1.5, 5); // mean y over rows 0-3
    expect(Array.from(features.subarray(3, 6))).toEqual([1, 3, 0]);
  });

  it('objectFeatures describes each object on its own, whatever overlaps it', () => {
    const e: EmbeddingImage = {
      data: Float32Array.from({ length: 64 }, (_, i) => i),
      channels: 1,
      gridHeight: 8,
      gridWidth: 8,
      imageWidth: 8,
      imageHeight: 8,
    };
    const sq = (x: number, y: number, s: number) => [
      [
        [x, y],
        [x + s, y],
        [x + s, y + s],
        [x, y + s],
      ],
    ];
    const [cell, nucleus] = [sq(1, 1, 6), sq(3, 3, 2)];
    const alone = [cell, nucleus].map((o) => Array.from(objectFeatures(e, [o]).features));
    const together = objectFeatures(e, [cell, nucleus, cell]);
    expect(together.valid).toEqual([true, true, true]);
    expect(Array.from(together.features)).toEqual([...alone[0], ...alone[1], ...alone[0]]);
  });

  it('objectFeatures skips the padding of a non-square image', () => {
    // 4×2 image: S = 4, r = 4; rows 2-3 of the grid are padding.
    const { features, valid } = objectFeatures(ramp(4, 2), [square(0, 0, 4, 4)]);
    expect(valid).toEqual([true]);
    expect(features[0]).toBe(8); // area clipped to the image
    expect(features[2]).toBeCloseTo(0.5, 5); // rows 0-1 only
  });
});
