import {
  CELLPOSE_MAX_NETWORK_PIXELS,
  SAM_FIELD_PX,
  cutByField,
  inCore,
  minCellPixels,
  planViewTiles,
  promptField,
  wellInside,
  objectFields,
} from './model-scale';

describe('planViewTiles', () => {
  it('reads a small view at full resolution in one tile', () => {
    const plan = planViewTiles({ x: 0, y: 0, width: 1000, height: 800 }, 500, 40);
    expect(plan).toMatchObject({ factor: 1, shrink: 1, coarse: false });
    expect(plan.tiles).toHaveLength(1);
    expect(plan.tiles[0].rect).toEqual({ x: 0, y: 0, width: 1000, height: 800 });
  });

  it('splits a large view into overlapping tiles whose cores cover it exactly', () => {
    const view = { x: 100, y: 200, width: 6000, height: 3000 };
    const plan = planViewTiles(view, 1500, 40);
    expect(plan.factor).toBe(1);
    expect(plan.tiles.length).toBeGreaterThan(4);
    const coreArea = plan.tiles.reduce((a, t) => a + t.core.width * t.core.height, 0);
    expect(coreArea).toBeCloseTo(view.width * view.height);
    for (const t of plan.tiles) {
      // Each tile reaches past its core (inside the view), and fits the rescale limit.
      expect(t.rect.x).toBeLessThanOrEqual(t.core.x);
      expect(t.rect.x + t.rect.width).toBeGreaterThanOrEqual(t.core.x + t.core.width);
      expect(t.rect.x).toBeGreaterThanOrEqual(view.x);
      expect(Math.max(t.rect.width, t.rect.height)).toBeLessThanOrEqual(2048);
    }
  });

  it('reads a view past the area budget coarser, and says so', () => {
    const plan = planViewTiles({ x: 0, y: 0, width: 12000, height: 12000 }, 1500, 40);
    expect(plan.factor).toBeCloseTo(2);
    expect(plan.coarse).toBe(true);
  });

  it('gives the network smaller cells past its budget', () => {
    // 6000² of 10-px cells: the network would need 9× the area.
    const plan = planViewTiles({ x: 0, y: 0, width: 6000, height: 6000 }, 1500, 10);
    expect(plan.shrink).toBeCloseTo(Math.sqrt((36e6 * 9) / CELLPOSE_MAX_NETWORK_PIXELS));
    expect(plan.coarse).toBe(true);
  });

  it('keeps the screen scale without a diameter', () => {
    const plan = planViewTiles({ x: 0, y: 0, width: 4000, height: 2000 }, 1000, null);
    expect(plan).toMatchObject({ factor: 4, diameterPx: null, coarse: false });
    expect(plan.tiles).toHaveLength(1);
  });
});

describe('cells at the scale Cellpose-SAM segments', () => {
  it('minCellPixels is a disc a third of the diameter across, never under 10 px', () => {
    expect(minCellPixels(30)).toBe(79); // π·5²
    expect(minCellPixels(null)).toBe(79); // the segmenter's own 30 px
    expect(minCellPixels(62.5)).toBe(341); // 30 µm at 0.48 µm/px: the rings (~15 px) go
    expect(minCellPixels(3)).toBe(10);
  });

  it('every point of the view is in exactly one core, seams and far edges included', () => {
    const { tiles } = planViewTiles({ x: 10, y: 20, width: 5000, height: 3000 }, 1500, 30);
    expect(tiles.length).toBeGreaterThan(1);
    const xs = [10, 5010, ...tiles.map((t) => t.core.x)];
    const ys = [20, 3020, ...tiles.map((t) => t.core.y)];
    for (const x of xs) for (const y of ys) expect(tiles.filter((t) => inCore(x, y, t))).toHaveLength(1);
  });
});

describe('the field a SAM model reads around a prompt', () => {
  const view = { x: 0, y: 0, width: 10000, height: 8000 };
  const at = (x: number, y: number, width = 0, height = 0) => ({ x, y, width, height });

  it('is the trained field centred on the prompt, moved inside the view', () => {
    const f = promptField(at(5000, 4000), view);
    expect(f).toEqual({ x: 5000 - SAM_FIELD_PX / 2, y: 4000 - SAM_FIELD_PX / 2, width: 768, height: 768 });
    expect(promptField(at(10, 7990), view)).toEqual({ x: 0, y: 8000 - 768, width: 768, height: 768 });
  });

  it('grows to twice a large prompt, and is the whole view when that is smaller', () => {
    expect(promptField(at(4000, 3000, 1000, 400), view)).toMatchObject({ width: 2000, height: 2000 });
    const small = { x: 5, y: 6, width: 300, height: 9000 };
    expect(promptField(at(100, 100), small)).toEqual({ x: 5, y: 6, width: 300, height: 768 });
  });

  it('a prompt is well inside with the halo around it, except where the view ends', () => {
    const f = promptField(at(5000, 4000), view);
    expect(wellInside(at(5000, 4000, 20, 20), f, view)).toBe(true);
    expect(wellInside(at(f.x + 50, 4000), f, view)).toBe(false);
    const corner = promptField(at(0, 0), view);
    expect(wellInside(at(5, 5), corner, view)).toBe(true);
    expect(wellInside(at(700, 5), corner, view)).toBe(false);
  });

  it('a mask is cut where it meets an edge the view goes on past', () => {
    const f = promptField(at(5000, 4000), view);
    expect(cutByField(at(5000, 4000, 50, 50), f, view, 1)).toBe(false);
    expect(cutByField(at(f.x, 4000, 50, 50), f, view, 1)).toBe(true);
    expect(cutByField(at(5000, f.y + 700, 50, 68), f, view, 1)).toBe(true);
    const corner = promptField(at(0, 0), view);
    expect(cutByField(at(0, 0, 50, 50), corner, view, 1)).toBe(false);
  });
});

describe('objectFields', () => {
  const image = { x: 0, y: 0, width: 4000, height: 3000 };
  const box = (x: number, y: number, s: number) => ({ x, y, width: s, height: s });

  it('groups objects by a grid fixed to the image, each whole in its field', () => {
    const boxes = [box(600, 600, 40), box(1000, 1000, 60), box(1030, 1010, 40), box(3980, 2980, 20)];
    const fields = objectFields(boxes, image);
    expect(fields.map((f) => f.members)).toEqual([[0], [1, 2], [3]]);
    expect(fields[0].field).toEqual({ x: 384, y: 384, width: 768, height: 768 });
    expect(fields[2].field).toEqual({ x: 3232, y: 2232, width: 768, height: 768 });
    // Alone, an object gets the same field as among others.
    expect(objectFields([boxes[2]], image)[0].field).toEqual(fields.find((f) => f.members.includes(2))!.field);
  });

  it('gives an object its tile would cut a field twice its size; a small image is one field', () => {
    expect(objectFields([box(400, 400, 900)], image)).toEqual([
      { field: { x: 0, y: 0, width: 1800, height: 1800 }, members: [0] },
    ]);
    const small = { x: 0, y: 0, width: 600, height: 500 };
    expect(objectFields([box(0, 0, 9), box(560, 450, 9)], small)).toEqual([{ field: small, members: [0, 1] }]);
  });
});
