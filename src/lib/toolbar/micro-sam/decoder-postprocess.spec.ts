import { SAM_DECODER_SEGMENT_DEFAULTS } from '../../contracts/sam.contract';
import { decoderInstanceSegmentation, type DecoderMaps } from './decoder-postprocess';
import { labelComponents } from './unisam2-postprocess';

/**
 * The decoder's predictions for discs of radius `r` at `centres` on a `w × h` image, as micro-sam
 * trains them: foreground 1 inside, the distance to the disc's centre and the inverted distance
 * to its boundary, both normalised to 0–1 (small at the centre, large at the edge).
 */
function discs(w: number, h: number, r: number, centres: [number, number][]): DecoderMaps {
  const n = w * h;
  const maps: DecoderMaps = {
    foreground: new Float32Array(n),
    centerDistances: new Float32Array(n).fill(1),
    boundaryDistances: new Float32Array(n).fill(1),
    width: w,
    height: h,
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      for (const [cx, cy] of centres) {
        const d = Math.hypot(x - cx, y - cy);
        if (d > r) continue;
        maps.foreground[i] = 1;
        maps.centerDistances[i] = Math.min(maps.centerDistances[i], d / r);
        maps.boundaryDistances[i] = Math.min(maps.boundaryDistances[i], d / r);
      }
    }
  }
  return maps;
}

const ids = (labels: Uint32Array) => new Set(Array.from(labels).filter((l) => l > 0));

describe('micro-sam instance-decoder post-processing', () => {
  it('splits two touching objects along where they meet', () => {
    const maps = discs(60, 30, 10, [
      [19, 15],
      [38, 15],
    ]);
    const labels = decoderInstanceSegmentation(maps, SAM_DECODER_SEGMENT_DEFAULTS);
    expect(ids(labels).size).toBe(2);
    const left = labels[15 * 60 + 19];
    const right = labels[15 * 60 + 38];
    expect(left).toBeGreaterThan(0);
    expect(right).toBeGreaterThan(0);
    expect(left).not.toBe(right);
    // The background stays 0, and every foreground pixel a seed reaches is labelled.
    expect(labels[0]).toBe(0);
    expect(labels[15 * 60 + 28]).toBeGreaterThan(0);
  });

  it('drops objects smaller than the minimum size; the threshold sets the foreground', () => {
    const maps = discs(60, 30, 10, [
      [15, 15],
      [45, 15],
    ]);
    // A small blob with a seed of its own.
    for (const [x, y] of [
      [30, 2],
      [31, 2],
      [30, 3],
      [31, 3],
    ]) {
      const i = y * 60 + x;
      maps.foreground[i] = 1;
      maps.centerDistances[i] = 0;
      maps.boundaryDistances[i] = 0;
    }
    const none = { ...SAM_DECODER_SEGMENT_DEFAULTS, foregroundSmoothing: 0, distanceSmoothing: 0 };
    expect(ids(decoderInstanceSegmentation(maps, none)).size).toBe(3);
    expect(ids(decoderInstanceSegmentation(maps, { ...none, minSize: 20 })).size).toBe(2);
    expect(ids(decoderInstanceSegmentation(maps, { ...none, foregroundThreshold: 1 })).size).toBe(0);
  });

  it('labels seeds with axis-aligned neighbours (diagonal pixels stay apart), as torch_em does', () => {
    const mask = Uint8Array.from([1, 0, 0, 1]);
    expect(Array.from(labelComponents(mask, [1, 2, 2], 'axis'))).toEqual([1, 0, 0, 2]);
    expect(Array.from(labelComponents(mask, [1, 2, 2]))).toEqual([1, 0, 0, 1]);
  });
});
