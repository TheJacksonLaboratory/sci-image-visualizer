import { Polygon, Rectangle, Region } from '../../models/region';
import {
  MICRO_SAM_PIXEL_SOURCE,
  SliceTarget,
  classMapRegions,
  commitSlices,
  labelRegions,
  outlineRegion,
  regionBox,
  regionFrameRings,
  sliceRegions,
} from './micro-sam-regions';
import { maskOutline } from './micro-sam-contours';

const frame = { rect: { x: 100, y: 50, width: 20, height: 20 }, width: 10, height: 10 }; // 2 image px per frame px

function square(x0: number, y0: number, x1: number, y1: number, w = 10, h = 10): Uint8Array {
  const m = new Uint8Array(w * h);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * w + x] = 1;
  return m;
}

function target(stack = false) {
  let live: Region[] = [];
  const slices = new Map<number, Region[]>();
  const viz: SliceTarget = {
    getRegions: () => live.slice(),
    setRegions: jest.fn((r: Region[]) => void (live = r.slice())),
    isStackMode: () => stack,
    getSliceRegions: () => [...slices].flatMap(([z, l]) => l.map((r) => Object.assign(r, { z }))),
    enterStackMode: jest.fn((s: Map<number, Region[]>) => {
      stack = true;
      slices.clear();
      s.forEach((l, z) => slices.set(z, l));
    }),
    getStackSaveLayout: () => 'per-slice-file',
  } as unknown as SliceTarget;
  return { viz, slices, setLive: (r: Region[]) => (live = r), live: () => live };
}

describe('micro-sam regions', () => {
  it('a mask outline maps frame pixels to image coordinates, as a region with its style', () => {
    const r = outlineRegion(maskOutline(square(2, 3, 6, 7), frame)!, {
      label: 'A',
      color: '#ff0000',
      source: 's',
      properties: { k: 1 },
    })!;
    const b = regionBox(r)!;
    expect(b).toEqual({ x: 104, y: 56, width: 8, height: 8 });
    expect(r.label).toBe('A');
    expect(r.source).toBe('s');
    expect(r.properties).toEqual({ k: 1 });
    expect(maskOutline(new Uint8Array(100), frame)).toBeNull();
  });

  it('labelRegions keeps each instance label', () => {
    const labels = new Uint32Array(100);
    square(0, 0, 4, 4).forEach((v, i) => v && (labels[i] = 3));
    square(6, 6, 10, 10).forEach((v, i) => v && (labels[i] = 7));
    const out = labelRegions(labels, frame, (l) => ({ label: `L${l}` }), 2);
    expect(out.map((r) => r.label).sort()).toEqual(['L3', 'L7']);
  });

  it('classMapRegions: one region per connected piece of each class', () => {
    const map = new Uint8Array(100);
    square(0, 0, 3, 10).forEach((v, i) => v && (map[i] = 1));
    square(7, 0, 10, 10).forEach((v, i) => v && (map[i] = 1));
    square(4, 0, 6, 10).forEach((v, i) => v && (map[i] = 2));
    const out = classMapRegions(
      map,
      frame,
      [
        { name: 'a', color: '#111111' },
        { name: 'b', color: '#222222' },
      ],
      4,
    );
    expect(out.filter((r) => r.label === 'a')).toHaveLength(2);
    expect(out.filter((r) => r.label === 'b')).toHaveLength(1);
    expect(out.every((r) => r.source === MICRO_SAM_PIXEL_SOURCE)).toBe(true);
  });

  it('regionFrameRings maps rectangles and polygons into frame pixels', () => {
    const r = new Region();
    r.bounds = Object.assign(new Rectangle(), { x: 102, y: 52, width: 4, height: 2 });
    expect(regionFrameRings(r, frame)).toEqual([
      [
        [1, 1],
        [3, 1],
        [3, 2],
        [1, 2],
      ],
    ]);
    const p = new Region();
    p.bounds = Object.assign(new Polygon(), { xpoints: [100, 110, 100], ypoints: [50, 50, 60], npoints: 3 });
    expect(regionFrameRings(p, frame)[0]).toEqual([
      [0, 0],
      [5, 0],
      [0, 5],
    ]);
  });

  it('commitSlices: the slice on screen alone goes through setRegions', () => {
    const t = target();
    const keep = new Region();
    const drop = new Region();
    t.setLive([keep, drop]);
    const added = new Region();
    commitSlices(t.viz, 0, new Map([[0, [added]]]), (r) => r === drop);
    expect(t.viz.setRegions).toHaveBeenCalled();
    expect(t.live()).toEqual([keep, added]);
    expect(t.viz.enterStackMode).not.toHaveBeenCalled();
  });

  it('commitSlices: on a stack, replaces the slices as one undo step where the visualizer can', () => {
    const t = target();
    const setStackRegions = jest.fn();
    Object.assign(t.viz, { isStackMode: () => true, getSliceRegions: () => [], setStackRegions });
    const added = new Region();
    commitSlices(t.viz, 0, new Map([[2, [added]]]));
    expect(setStackRegions).toHaveBeenCalledWith(new Map([[2, [added]]]));
    expect(t.viz.enterStackMode).not.toHaveBeenCalled();
  });

  it('commitSlices: other slices enter stack mode with every slice, keeping the one on screen', () => {
    const t = target();
    const mine = new Region();
    t.setLive([mine]);
    const a = new Region();
    const b = new Region();
    commitSlices(
      t.viz,
      1,
      new Map([
        [0, [a]],
        [2, [b]],
      ]),
    );
    const [slices, z, layout] = (t.viz.enterStackMode as jest.Mock).mock.calls[0];
    expect(z).toBe(1);
    expect(layout).toBe('combined');
    expect(slices.get(1)).toEqual([Object.assign(new Region(), mine, { z: 1 })]);
    expect(mine.z).toBe(0); // the store's undo history holds the region itself
    expect(slices.get(0)).toEqual([a]);
    expect(slices.get(2)[0].z).toBe(2);
    expect(sliceRegions(t.viz, 2, 1)).toEqual([b]);
  });
});
