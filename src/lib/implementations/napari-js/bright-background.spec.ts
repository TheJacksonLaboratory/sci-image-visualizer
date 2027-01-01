import { brightBackground, negativeOf } from './bright-background';

/** A 40×30×20 volume: `inside` in a centred box, `outside` around it. */
function volume(outside: (i: number) => number, inside: (i: number) => number) {
  const [width, height, depth] = [40, 30, 20];
  const data = new Uint8Array(width * height * depth);
  for (let i = 0; i < data.length; i++) {
    const x = i % width;
    const y = Math.floor(i / width) % height;
    const z = Math.floor(i / (width * height));
    const within = x > 8 && x < 32 && y > 6 && y < 24 && z > 3 && z < 16;
    data[i] = within ? inside(i) : outside(i);
  }
  return { data, width, height, depth };
}
const flat = (v: number) => () => v;
/** Repeatable noise, 0..n-1. */
const noise = (i: number, n: number) => ((i * 7919) >>> 3) % n;

describe('brightBackground', () => {
  it('gives the darkest background grey for a dark object on a white or a noisy light background', () => {
    expect(brightBackground(volume(flat(255), (i) => 60 + noise(i, 120)))).toBe(239);
    expect(brightBackground(volume((i) => 225 + noise(i, 20), flat(90)))).toBe(218);
  });

  it('finds it when the object reaches some of the faces', () => {
    const vol = volume(flat(255), flat(80));
    // The object cut by the first and the last slice.
    for (const z of [0, vol.depth - 1]) {
      for (let y = 7; y < 24; y++)
        for (let x = 9; x < 32; x++) vol.data[(z * vol.height + y) * vol.width + x] = 80;
    }
    expect(brightBackground(vol)).toBe(239);
  });

  it('is null for a bright object on a dark background', () => {
    expect(brightBackground(volume(flat(0), flat(200)))).toBeNull();
    expect(brightBackground(volume((i) => noise(i, 30), flat(255)))).toBeNull();
  });

  it('is null for a bright object on a lighter grey', () => {
    expect(brightBackground(volume(flat(174), (i) => 170 + noise(i, 80)))).toBeNull();
  });

  it('is null for tissue that fills the frame, and for a volume of one value', () => {
    expect(
      brightBackground(
        volume(
          (i) => noise(i, 256),
          (i) => noise(i, 256),
        ),
      ),
    ).toBeNull();
    expect(brightBackground(volume(flat(255), flat(255)))).toBeNull();
  });
});

it('negativeOf() copies with the background at 0, and leaves the image as it was', () => {
  const data = new Uint8Array([0, 30, 217, 218, 240, 255]);
  expect([...negativeOf(data, 218)]).toEqual([255, 225, 38, 0, 0, 0]);
  expect([...data]).toEqual([0, 30, 217, 218, 240, 255]);
});
