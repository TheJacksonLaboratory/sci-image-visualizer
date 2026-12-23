/**
 * Clip drawn geometry to an axis-aligned rectangle (the image's extent), so a shape drawn past
 * the image's edge stops at it (sci-image-visualizer#148).
 *
 * - A closed ring is intersected with the rectangle. A ring that leaves the rectangle and comes
 *   back gives one piece per part inside, joined along the rectangle's edge where the ring left
 *   and re-entered.
 * - An open line is cut where it leaves the rectangle: one piece per part inside.
 *
 * Points on the edge count as inside. Rings are simple (not self-intersecting) polygons, as drawn.
 */

/** A rectangle, min corner (x0, y0) to max corner (x1, y1). */
export interface ClipRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A ring or a line as parallel coordinate arrays. */
export interface XYs {
  xs: number[];
  ys: number[];
}

/** Where a point is: 0 inside (or on the edge), else outside. */
function inside(r: ClipRect, x: number, y: number): boolean {
  return x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
}

/** Whether every point is inside `r`. */
function allInside(r: ClipRect, xs: number[], ys: number[]): boolean {
  for (let i = 0; i < xs.length; i++) if (!inside(r, xs[i], ys[i])) return false;
  return true;
}

/**
 * The part of segment a→b inside `r` (Liang–Barsky), as parameters [t0, t1] along it, or null
 * when the segment misses the rectangle.
 */
function clipSegment(r: ClipRect, ax: number, ay: number, bx: number, by: number): [number, number] | null {
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const edges: Array<[number, number]> = [
    [-dx, ax - r.x0],
    [dx, r.x1 - ax],
    [-dy, ay - r.y0],
    [dy, r.y1 - ay],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null; // parallel to this edge and outside it
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > t1) return null;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return null;
      if (t < t1) t1 = t;
    }
  }
  return [t0, t1];
}

/** Append (x, y) unless it repeats the last point. */
function push(out: XYs, x: number, y: number): void {
  const n = out.xs.length;
  if (n && out.xs[n - 1] === x && out.ys[n - 1] === y) return;
  out.xs.push(x);
  out.ys.push(y);
}

/** The parts of an open line inside `r`, in order; [] when it misses `r` entirely. */
export function clipPolylineToRect(xs: number[], ys: number[], r: ClipRect): XYs[] {
  if (allInside(r, xs, ys)) return xs.length >= 2 ? [{ xs: [...xs], ys: [...ys] }] : [];
  const pieces: XYs[] = [];
  let cur: XYs | null = null;
  for (let i = 0; i + 1 < xs.length; i++) {
    const ax = xs[i];
    const ay = ys[i];
    const bx = xs[i + 1];
    const by = ys[i + 1];
    const seg = clipSegment(r, ax, ay, bx, by);
    if (!seg) {
      cur = null;
      continue;
    }
    const [t0, t1] = seg;
    const sx = ax + (bx - ax) * t0;
    const sy = ay + (by - ay) * t0;
    const ex = ax + (bx - ax) * t1;
    const ey = ay + (by - ay) * t1;
    // The segment starts inside (t0 = 0) only when it continues the current piece.
    if (!cur || t0 > 0) {
      cur = { xs: [], ys: [] };
      pieces.push(cur);
    }
    push(cur, sx, sy);
    push(cur, ex, ey);
    if (t1 < 1) cur = null; // it leaves the rectangle here
  }
  return pieces.filter((p) => p.xs.length >= 2);
}

/** Twice the signed area of a ring (positive counter-clockwise in a y-up frame). */
function signedArea2(xs: number[], ys: number[]): number {
  let a = 0;
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) a += (xs[j] - xs[i]) * (ys[j] + ys[i]);
  return a;
}

/** Whether (px, py) is inside the ring (even-odd). */
function pointInRing(px: number, py: number, xs: number[], ys: number[]): boolean {
  let hit = false;
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
    if (ys[i] > py !== ys[j] > py && px < ((xs[j] - xs[i]) * (py - ys[i])) / (ys[j] - ys[i]) + xs[i]) hit = !hit;
  }
  return hit;
}

/**
 * A point's position along the rectangle's boundary, walked x0,y0 → x1,y0 → x1,y1 → x0,y1 → back:
 * 0 at (x0, y0), growing to the perimeter.
 */
function perimeterPos(r: ClipRect, x: number, y: number): number {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const eps = 1e-9 * Math.max(1, w, h);
  if (Math.abs(y - r.y0) <= eps) return x - r.x0;
  if (Math.abs(x - r.x1) <= eps) return w + (y - r.y0);
  if (Math.abs(y - r.y1) <= eps) return w + h + (r.x1 - x);
  return 2 * w + h + (r.y1 - y);
}

/** The rectangle's corners strictly between boundary positions `from` and `to`, walking forward. */
function cornersBetween(r: ClipRect, from: number, to: number): Array<[number, number]> {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const per = 2 * (w + h);
  const corners: Array<[number, number, number]> = [
    [w, r.x1, r.y0],
    [w + h, r.x1, r.y1],
    [2 * w + h, r.x0, r.y1],
    [per, r.x0, r.y0],
  ];
  const span = (((to - from) % per) + per) % per;
  const out: Array<[number, number, number]> = [];
  for (const [pos, x, y] of corners) {
    for (const p of [pos, pos + per]) {
      const d = p - from;
      if (d > 0 && d < span) out.push([d, x, y]);
    }
  }
  return out.sort((a, b) => a[0] - b[0]).map(([, x, y]) => [x, y]);
}

/**
 * The parts of a closed ring inside `r`, each a closed ring (not repeating its first point);
 * [] when the ring and the rectangle do not overlap. A ring wholly inside comes back unchanged;
 * a rectangle wholly inside the ring gives the rectangle.
 */
export function clipRingToRect(xs: number[], ys: number[], r: ClipRect): XYs[] {
  const n = xs.length;
  if (n < 3) return [];
  if (allInside(r, xs, ys)) return [{ xs: [...xs], ys: [...ys] }];

  // Walk the ring counter-clockwise in the boundary walk's own sense (the boundary order of
  // perimeterPos), so that from where the ring leaves, the inside lies ahead along the boundary.
  const rectArea2 = signedArea2([r.x0, r.x1, r.x1, r.x0], [r.y0, r.y0, r.y1, r.y1]);
  const sameSense = Math.sign(signedArea2(xs, ys)) === Math.sign(rectArea2);
  const X = sameSense ? xs : [...xs].reverse();
  const Y = sameSense ? ys : [...ys].reverse();

  // The ring's runs inside the rectangle: each starts where it enters and ends where it leaves.
  type Run = { xs: number[]; ys: number[]; enter: number; exit: number };
  const found: Run[] = [];
  // Start the walk at a vertex outside, so no run wraps around the start.
  const start = X.findIndex((x, i) => !inside(r, x, Y[i]));
  let cur: Run | null = null;
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    const j = (i + 1) % n;
    const seg = clipSegment(r, X[i], Y[i], X[j], Y[j]);
    if (!seg) continue;
    const [t0, t1] = seg;
    const sx = X[i] + (X[j] - X[i]) * t0;
    const sy = Y[i] + (Y[j] - Y[i]) * t0;
    const ex = X[i] + (X[j] - X[i]) * t1;
    const ey = Y[i] + (Y[j] - Y[i]) * t1;
    if (!cur) {
      cur = { xs: [], ys: [], enter: perimeterPos(r, sx, sy), exit: 0 };
    }
    push(cur, sx, sy);
    push(cur, ex, ey);
    if (t1 < 1 || !inside(r, X[j], Y[j])) {
      cur.exit = perimeterPos(r, ex, ey);
      found.push(cur);
      cur = null;
    }
  }

  // A run that is a single point (the ring only touches the rectangle there, e.g. at a corner)
  // encloses nothing: drop it, so a ring that touches the rectangle and also encloses it, or
  // touches it from outside, falls to the containment test below.
  const runs = found.filter((run) => run.xs.some((x, i) => x !== run.xs[0] || run.ys[i] !== run.ys[0]));

  if (!runs.length) {
    // No part of the ring inside: either the rectangle is wholly inside the ring, or they miss.
    const cx = (r.x0 + r.x1) / 2;
    const cy = (r.y0 + r.y1) / 2;
    return pointInRing(cx, cy, xs, ys) ? [{ xs: [r.x0, r.x1, r.x1, r.x0], ys: [r.y0, r.y0, r.y1, r.y1] }] : [];
  }

  // Join the runs into pieces: from a run's exit, follow the boundary forward to the nearest
  // entry, and carry on with that run, until the piece closes on its first run.
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const per = 2 * (w + h);
  const ahead = (from: number, to: number) => (((to - from) % per) + per) % per;
  const used = new Set<number>();
  const pieces: XYs[] = [];
  for (let first = 0; first < runs.length; first++) {
    if (used.has(first)) continue;
    const piece: XYs = { xs: [], ys: [] };
    let at = first;
    while (!used.has(at)) {
      used.add(at);
      const run = runs[at];
      for (let i = 0; i < run.xs.length; i++) push(piece, run.xs[i], run.ys[i]);
      // The next entry along the boundary from this exit (an entry at the exit itself counts).
      let next = -1;
      let best = Infinity;
      for (let q = 0; q < runs.length; q++) {
        const d = ahead(run.exit, runs[q].enter);
        if (d < best) {
          best = d;
          next = q;
        }
      }
      for (const [cx, cy] of cornersBetween(r, run.exit, runs[next].enter)) push(piece, cx, cy);
      at = next;
    }
    // Drop a closing point that repeats the first.
    const m = piece.xs.length;
    if (m > 1 && piece.xs[m - 1] === piece.xs[0] && piece.ys[m - 1] === piece.ys[0]) {
      piece.xs.pop();
      piece.ys.pop();
    }
    if (piece.xs.length >= 3 && Math.abs(signedArea2(piece.xs, piece.ys)) > 0) {
      // Back in the ring's own winding.
      pieces.push(sameSense ? piece : { xs: piece.xs.reverse(), ys: piece.ys.reverse() });
    }
  }
  return pieces;
}
