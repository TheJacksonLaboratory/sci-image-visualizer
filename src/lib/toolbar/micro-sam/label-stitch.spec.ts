import { stitchSlices } from './label-stitch';

/** A 4×4 slice with `label` on the cells listed (row-major indices). */
function slice(cells: Record<number, number[]>): Uint32Array {
  const out = new Uint32Array(16);
  for (const [label, idx] of Object.entries(cells)) for (const i of idx) out[i] = Number(label);
  return out;
}

describe('stitchSlices', () => {
  it('gives an object overlapping the slice before its id, and a new one a new id', () => {
    const z0 = slice({ 3: [0, 1, 4, 5], 7: [10, 11, 14, 15] });
    // Label 1 overlaps z0's label 3 (IoU 3/5); label 2 overlaps nothing.
    const z1 = slice({ 1: [1, 4, 5, 6], 2: [3] });
    const v = stitchSlices([z0, z1], 4, 4);
    const a = v[0];
    const b = v[10];
    expect(a).not.toBe(b);
    expect([v[16 + 1], v[16 + 4], v[16 + 5], v[16 + 6]]).toEqual([a, a, a, a]);
    expect(v[16 + 3]).not.toBe(a);
    expect(v[16 + 3]).not.toBe(b);
    expect(v[16 + 3]).toBeGreaterThan(0);
    expect(v[16 + 0]).toBe(0);
  });

  it('does not join below the threshold', () => {
    const z0 = slice({ 1: [0, 1, 2, 3, 4, 5, 6, 7] });
    const z1 = slice({ 1: [7, 8, 9, 10, 11] }); // IoU 1/12
    const v = stitchSlices([z0, z1], 4, 4);
    expect(v[16 + 8]).not.toBe(v[0]);
    expect(stitchSlices([z0, z1], 4, 4, 0.05)[16 + 8]).toBe(v[0]);
  });
});
