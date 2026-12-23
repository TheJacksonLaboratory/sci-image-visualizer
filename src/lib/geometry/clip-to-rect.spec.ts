import { clipPolylineToRect, clipRingToRect, ClipRect, XYs } from './clip-to-rect';

const R: ClipRect = { x0: 0, y0: 0, x1: 100, y1: 100 };

/** Absolute area of a ring. */
const area = ({ xs, ys }: XYs) => {
  let a = 0;
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) a += (xs[j] + xs[i]) * (ys[j] - ys[i]);
  return Math.abs(a / 2);
};
const ring = (pts: Array<[number, number]>) => ({ xs: pts.map((p) => p[0]), ys: pts.map((p) => p[1]) });
const within = (p: XYs, r = R) =>
  p.xs.every((x, i) => x >= r.x0 && x <= r.x1 && p.ys[i] >= r.y0 && p.ys[i] <= r.y1);

describe('clipRingToRect', () => {
  it('keeps a ring wholly inside, unchanged', () => {
    const sq = ring([
      [10, 10],
      [20, 10],
      [20, 20],
      [10, 20],
    ]);
    expect(clipRingToRect(sq.xs, sq.ys, R)).toEqual([sq]);
  });

  it('drops a ring wholly outside', () => {
    const sq = ring([
      [110, 10],
      [120, 10],
      [120, 20],
    ]);
    expect(clipRingToRect(sq.xs, sq.ys, R)).toEqual([]);
  });

  it('cuts a ring crossing one edge at that edge', () => {
    const sq = ring([
      [80, 10],
      [130, 10],
      [130, 30],
      [80, 30],
    ]);
    const [p, ...rest] = clipRingToRect(sq.xs, sq.ys, R);
    expect(rest).toEqual([]);
    expect(within(p)).toBe(true);
    expect(area(p)).toBeCloseTo(20 * 20);
  });

  it('gives the rectangle for a ring around it', () => {
    const big = ring([
      [-10, -10],
      [110, -10],
      [110, 110],
      [-10, 110],
    ]);
    const [p] = clipRingToRect(big.xs, big.ys, R);
    expect(area(p)).toBeCloseTo(100 * 100);
  });

  describe.each([
    ['as drawn', (pts: Array<[number, number]>) => pts],
    ['reversed', (pts: Array<[number, number]>) => [...pts].reverse()],
  ])('a ring that only touches the rectangle at a point (%s)', (_, wind) => {
    const T: ClipRect = { x0: 0, y0: 0, x1: 10, y1: 10 };

    it('gives the rectangle when the ring also encloses it', () => {
      const diamond = ring(
        wind([
          [-10, 10],
          [10, -10],
          [30, 10],
          [10, 30],
        ]),
      ); // touches the top-left corner (0, 0)
      const pieces = clipRingToRect(diamond.xs, diamond.ys, T);
      expect(pieces).toHaveLength(1);
      expect(area(pieces[0])).toBeCloseTo(10 * 10);
    });

    it('gives nothing when the ring touches a corner from outside', () => {
      const tri = ring(
        wind([
          [0, 0],
          [-10, -5],
          [-5, -10],
        ]),
      ); // only its vertex is on the corner (0, 0)
      expect(clipRingToRect(tri.xs, tri.ys, T)).toEqual([]);
    });
  });

  it('clips a ring over a corner, the corner included', () => {
    const sq = ring([
      [90, 90],
      [120, 90],
      [120, 120],
      [90, 120],
    ]);
    const [p] = clipRingToRect(sq.xs, sq.ys, R);
    expect(area(p)).toBeCloseTo(100);
    expect(p.xs.map((x, i) => `${x},${p.ys[i]}`)).toContain('100,100');
  });

  it.each([false, true])('splits a U that leaves and comes back into its two parts (reversed: %s)', (rev) => {
    // A U whose two arms poke out past y = 100; reversed walks the same ring the other way.
    const u = ring([
      [10, 50],
      [90, 50],
      [90, 150],
      [70, 150],
      [70, 70],
      [30, 70],
      [30, 150],
      [10, 150],
    ]);
    const xs = rev ? [...u.xs].reverse() : u.xs;
    const ys = rev ? [...u.ys].reverse() : u.ys;
    const pieces = clipRingToRect(xs, ys, R);
    expect(pieces).toHaveLength(1); // the base joins the two arms inside: one piece
    expect(area(pieces[0])).toBeCloseTo(80 * 20 + 2 * 20 * 30);
    expect(within(pieces[0])).toBe(true);
  });

  it('gives one piece per part inside when the parts are apart', () => {
    // An upside-down U whose base is outside (y > 100): its two arms come in separately.
    const u = ring([
      [10, 150],
      [10, 50],
      [30, 50],
      [30, 130],
      [70, 130],
      [70, 50],
      [90, 50],
      [90, 150],
    ]);
    const pieces = clipRingToRect(u.xs, u.ys, R);
    expect(pieces).toHaveLength(2);
    for (const p of pieces) {
      expect(area(p)).toBeCloseTo(20 * 50);
      expect(within(p)).toBe(true);
    }
  });

  it('keeps the ring winding', () => {
    const cw = ring([
      [80, 10],
      [80, 30],
      [130, 30],
      [130, 10],
    ]);
    const [p] = clipRingToRect(cw.xs, cw.ys, R);
    const s = (q: XYs) => {
      let a = 0;
      for (let i = 0, j = q.xs.length - 1; i < q.xs.length; j = i++)
        a += (q.xs[j] - q.xs[i]) * (q.ys[j] + q.ys[i]);
      return Math.sign(a);
    };
    expect(s(p)).toBe(s(cw));
  });
});

describe('clipPolylineToRect', () => {
  it('keeps a line wholly inside', () => {
    expect(clipPolylineToRect([10, 20], [10, 20], R)).toEqual([{ xs: [10, 20], ys: [10, 20] }]);
  });

  it('cuts a line at the edge it crosses', () => {
    expect(clipPolylineToRect([50, 150], [50, 50], R)).toEqual([{ xs: [50, 100], ys: [50, 50] }]);
  });

  it('keeps the part of a line crossing the whole image', () => {
    expect(clipPolylineToRect([-50, 150], [50, 50], R)).toEqual([{ xs: [0, 100], ys: [50, 50] }]);
  });

  it('drops a line wholly outside', () => {
    expect(clipPolylineToRect([110, 150], [10, 50], R)).toEqual([]);
  });

  it('splits a polyline that leaves and comes back', () => {
    const pieces = clipPolylineToRect([10, 50, 150, 50, 10], [10, 10, 50, 90, 90], R);
    expect(pieces).toHaveLength(2);
    expect(pieces[0].xs[0]).toBe(10);
    expect(pieces[0].xs[pieces[0].xs.length - 1]).toBe(100);
    expect(pieces[1].xs[0]).toBe(100);
    expect(pieces[1].xs[pieces[1].xs.length - 1]).toBe(10);
    for (const p of pieces) expect(within(p)).toBe(true);
  });
});
