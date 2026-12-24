import { of } from 'rxjs';

import {
  SAM_DECODER_SEGMENT_DEFAULTS,
  type ISamDecoderSession,
  type ISamStackSession,
  type SamAutoSegmentParams,
  type SamEmbedding,
  type SamPrompt,
  type SamTrackMask,
} from '../../contracts/sam.contract';
import { Polygon, Rectangle, Region } from '../../models/region';
import { SamSessionService } from '../segmentation/sam-session.service';
import { DEFAULT_SAM2_MODEL_ID } from '../segmentation/sam-model-registry';
import { LABELLED, MICRO_SAM_PIXEL_SOURCE, MICRO_SAM_SOURCE, PREDICTED, regionBox } from './micro-sam-regions';
import {
  CELLPOSE_SAM_ID,
  MicroSamService,
  cellposeDiameterPx,
  withContext,
  MicroSamTarget,
  isObject,
  isScribble,
} from './micro-sam.service';
import type { StackFrames } from './stack-frames';
import type { ImageRect } from '../segmentation/view-at-scale';
import type { TileAccessPort } from '../../contracts/ports/tile-access.port';
import * as viewAtScale from '../segmentation/view-at-scale';

// The frames come from a fake stack: jsdom cannot decode server crops.
let frames: StackFrames | null = null;
const openStackFrames = jest.fn(
  async (_viz: unknown, opts: { area?: ImageRect | null; factor?: number }): Promise<StackFrames | null> =>
    frames && opts.area ? { ...frames, rect: { ...opts.area } } : frames,
);
jest.mock('./stack-frames', () => ({
  openStackFrames: (viz: unknown, opts: never) => openStackFrames(viz, opts),
  stackBounds: async () => ({ lower: [0, 0, 0], upper: [255, 255, 255] }),
}));

const S = 32; // view side, in pixels (= image pixels)
const G = 8; // feature grid side

function stack(depth: number, current = 0): StackFrames {
  return {
    depth,
    current,
    rect: { x: 0, y: 0, width: S, height: S },
    width: S,
    height: S,
    source: depth > 1 ? 'tiles' : 'screen',
    read: async () => ({ data: new Uint8ClampedArray(S * S * 4), width: S, height: S }),
  };
}

/** A square mask of the box prompt (of a point prompt: 6 px around its first included point). */
function boxMask(p: SamPrompt): SamTrackMask {
  const mask = new Uint8Array(S * S);
  const at = p.points?.find((q) => q.label === 1);
  const b =
    p.box ?? (at ? { x0: at.x - 3, y0: at.y - 3, x1: at.x + 3, y1: at.y + 3 } : { x0: 0, y0: 0, x1: 0, y1: 0 });
  for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y++)
    for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x++) mask[y * S + x] = 1;
  return { mask, width: S, height: S, iou: 1, present: true };
}

/** Two square objects: label 1 on the left, label 2 on the right. */
function twoObjects(depth = 1): Uint32Array {
  const labels = new Uint32Array(S * S * depth);
  for (let z = 0; z < depth; z++)
    for (let y = 8; y < 20; y++)
      for (let x = 0; x < S; x++) {
        if (x >= 2 && x < 12) labels[z * S * S + y * S + x] = 1;
        if (x >= 20 && x < 30) labels[z * S * S + y * S + x] = 2;
      }
  return labels;
}

function fakeSession(): ISamStackSession & ISamDecoderSession {
  const prompts = new Map<number, SamPrompt>();
  const embedding: SamEmbedding = {
    data: new Float32Array(1),
    dims: [1, 1, 1, 1],
    scale: 1,
    imageWidth: S,
    imageHeight: S,
  };
  return {
    loadModel: async () => undefined,
    isLoaded: () => true,
    dispose: () => undefined,
    embed: jest.fn(async () => embedding),
    decode: jest.fn(async (_e: SamEmbedding, p: SamPrompt) => boxMask(p)),
    // Feature 0 is 1 on the left half of the image, 0 on the right; feature 1 is constant.
    featureMap: async () => {
      const data = new Float32Array(2 * G * G);
      for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) data[y * G + x] = x < G / 2 ? 1 : 0;
      data.fill(0.5, G * G);
      return { data, dims: [1, 2, G, G], geometry: {} as never };
    },
    canPropagate: () => true,
    openTrack: async () => 1,
    encodeTrackFrame: async () => undefined,
    promptTrack: async (_t, id, _f, p) => {
      prompts.set(id, p);
      return boxMask(p);
    },
    stepTrack: async (_t, id) => boxMask(prompts.get(id)!),
    clearTracked: async () => undefined,
    closeTrack: async () => undefined,
    canSegmentAutomatically: () => true,
    autoSegment: jest.fn(async () => ({ labels: twoObjects(), width: S, height: S, depth: 1 })),
    hasInstanceDecoder: () => true,
    segmentInstances: jest.fn(async () => ({ labels: twoObjects(), width: S, height: S, depth: 1 })),
    autoSegmentVolume: jest.fn(async (depth: number) => ({
      labels: twoObjects(depth),
      width: S,
      height: S,
      depth,
    })),
  };
}

function rect(x: number, y: number, w: number, h: number): Region {
  const r = new Region();
  r.bounds = Object.assign(new Rectangle(), { x, y, width: w, height: h });
  return r;
}

function poly(xs: number[], ys: number[], label?: string): Region {
  const r = new Region();
  const p = new Polygon();
  p.xpoints = xs;
  p.ypoints = ys;
  p.npoints = xs.length;
  r.bounds = p;
  if (label) r.label = label;
  return r;
}

const square = (x: number, y: number, w: number, h: number, label?: string) =>
  poly([x, x + w, x + w, x], [y, y, y + h, y + h], label);

/** A visualizer holding regions, optionally per slice (stack mode). */
function fakeViz(regions: Region[] = [], opts: { selected?: number[] } = {}) {
  let live = regions;
  let stackSlices: Map<number, Region[]> | null = null;
  let shown = 0;
  const viz = {
    getRegions: () => live.slice(),
    setRegions: jest.fn((r: Region[]) => (live = r.slice())),
    isStackMode: () => stackSlices !== null,
    getSliceRegions: () => {
      if (!stackSlices) return live.slice();
      stackSlices.set(shown, live);
      return [...stackSlices].flatMap(([z, list]) => list.map((r) => Object.assign(r, { z })));
    },
    enterStackMode: jest.fn((slices: Map<number, Region[]>, z: number) => {
      stackSlices = new Map(slices);
      shown = z;
      live = (slices.get(z) ?? []).slice();
    }),
    getStackSaveLayout: () => 'combined' as const,
    getDisplayedPixelData: () => null,
    getDisplayedSourceRect: () => null,
    getTrueImageSize: () => ({ width: S, height: S }),
    getImageMeta: () => of([]),
    getSelectedShapeIndices$: () => of(opts.selected ?? []),
    setClassificationColor: jest.fn(),
    getDisplaySlice: () => shown,
  };
  return {
    viz: viz as unknown as MicroSamTarget & typeof viz,
    slices: () => stackSlices,
    live: () => live,
  };
}

function setup() {
  const sam = new SamSessionService();
  const session = fakeSession();
  // The model each session load was for.
  const loads: string[] = [];
  sam.useSessionFactory(async () => ({
    ...session,
    loadModel: async (m: { id: string }) => void loads.push(m.id),
  }));
  const service = new MicroSamService(sam);
  return { sam, service, session, loads };
}

const params: SamAutoSegmentParams = {
  foregroundThreshold: 0.5,
  densityThreshold: 0.2,
  minSize: 5,
  sigma: 1,
  nIter: 10,
  dt: 0.1,
  foregroundWeight: 0.5,
};

describe('MicroSamService', () => {
  afterEach(() => (frames = null));

  it('offers the channels of a multichannel image and reads the chosen ones, per image', async () => {
    const { service } = setup();
    const { viz } = fakeViz();
    expect(service.readableChannels(viz)).toEqual([]); // the backend reads none
    const channels = [
      { index: 0, name: 'DAPI' },
      { index: 1, name: 'GFP' },
      { index: 2, name: 'RFP' },
      { index: 3, name: 'Cy5' },
    ];
    const read = jest.fn(async () => [new Uint8ClampedArray(1)]);
    const multi = Object.assign(viz, { getReadableChannels: () => channels, readChannelRegion: read });
    expect(service.readableChannels(multi)).toEqual(channels);
    service.setImage({ fileName: 'a.ome.tif' } as never);
    const changed = jest.fn();
    service.changed$.subscribe(changed);
    service.setChannels([3, 1, 3, 0, 2]);
    expect(service.getChannels()).toEqual([3, 1, 0]); // at most three, each once, in order
    expect(changed).toHaveBeenCalledTimes(1);
    service.setChannels([3, 1, 0]);
    expect(changed).toHaveBeenCalledTimes(1); // unchanged

    frames = stack(1);
    await service.segmentAutomatically(multi, '2d', params);
    const opts = openStackFrames.mock.calls.at(-1)![1] as unknown as {
      channels: (r: unknown, w: number, h: number, z: number) => Promise<unknown>;
    };
    await opts.channels({ x: 0, y: 0, width: 4, height: 4 }, 4, 4, 2);
    expect(read).toHaveBeenCalledWith({ x: 0, y: 0, width: 4, height: 4 }, 4, 4, 2, [3, 1, 0]);

    service.setImage({ fileName: 'b.ome.tif' } as never);
    expect(service.getChannels()).toEqual([]); // another image: as displayed
    service.setImage({ fileName: 'a.ome.tif' } as never);
    expect(service.getChannels()).toEqual([3, 1, 0]);
  });

  it("runs on the dialog's model without changing the session's selected model", async () => {
    const { sam, service, loads } = setup();
    sam.setModel('microsam-vit-t-lm');
    expect(service.getModelId()).toBe(DEFAULT_SAM2_MODEL_ID);
    frames = stack(1);
    const { viz } = fakeViz();
    await service.segmentAutomatically(viz, '2d', params);
    expect(loads).toEqual([DEFAULT_SAM2_MODEL_ID]);
    // The toolbar's box and point tools still use (and show) their own model …
    expect(sam.getModel().id).toBe('microsam-vit-t-lm');
    // … and an ordinary Segment action after the dialog run loads that model.
    await sam.withSession((acquire) => acquire());
    expect(loads).toEqual([DEFAULT_SAM2_MODEL_ID, 'microsam-vit-t-lm']);
    // The dialog's next run reuses nothing stale: it loads its model again.
    await service.segmentAutomatically(viz, '2d', params);
    expect(loads).toEqual([DEFAULT_SAM2_MODEL_ID, 'microsam-vit-t-lm', DEFAULT_SAM2_MODEL_ID]);
    expect(service.autoDefaults('2d').foregroundThreshold).toBeGreaterThan(0);
  });

  it('when the toolbar already uses the dialog model, the run shares its session', async () => {
    const { sam, service, loads } = setup();
    sam.setModel(DEFAULT_SAM2_MODEL_ID);
    frames = stack(1);
    await service.segmentAutomatically(fakeViz().viz, '2d', params);
    await sam.withSession((acquire) => acquire());
    expect(loads).toEqual([DEFAULT_SAM2_MODEL_ID]);
  });

  it('automatic 2-D: one region per instance, added to the earlier ones', async () => {
    const { service } = setup();
    frames = stack(1);
    const keep = square(1, 1, 3, 3);
    const { viz, live } = fakeViz([keep]);
    expect(await service.segmentAutomatically(viz, '2d', params)).toBe(2);
    expect(live()).toHaveLength(3);
    expect(await service.segmentAutomatically(viz, '2d', params)).toBe(2);
    const auto = live().filter((r) => r.source === MICRO_SAM_SOURCE);
    expect(auto).toHaveLength(4);
    // Object ids stay unique in the image: the second run numbers on from the first.
    expect(auto.map((r) => r.properties?.['objectId']).sort()).toEqual([1, 2, 3, 4]);
    expect(live()).toContain(keep);
  });

  /** A label image of the read area: object 1 centred, object 2 in a corner (only in the context). */
  function centreAndCorner(): Uint32Array {
    const labels = new Uint32Array(S * S);
    for (let y = 0; y < S; y++)
      for (let x = 0; x < S; x++) {
        if (x >= 12 && x < 20 && y >= 12 && y < 20) labels[y * S + x] = 1;
        if (x >= 1 && x < 6 && y >= 1 && y < 6) labels[y * S + x] = 2;
      }
    return labels;
  }

  it('a run that finds nothing changes no region', async () => {
    const { service, session } = setup();
    frames = stack(1);
    const keep = square(1, 1, 3, 3);
    const { viz, live } = fakeViz([keep]);
    expect(await service.segmentAutomatically(viz, '2d', params)).toBe(2);
    (session.autoSegment as jest.Mock).mockResolvedValueOnce({
      labels: new Uint32Array(S * S),
      width: S,
      height: S,
      depth: 1,
    });
    const before = live();
    viz.setRegions.mockClear();
    expect(await service.segmentAutomatically(viz, '2d', params)).toBe(0);
    expect(live()).toEqual(before);
    expect(viz.setRegions).not.toHaveBeenCalled(); // nothing to undo
  });

  it('a 3-D run adds to the outlines of every slice', async () => {
    const { service, session } = setup();
    frames = stack(3, 1);
    const { viz, slices } = fakeViz();
    expect(await service.segmentAutomatically(viz, '3d', params)).toBe(6);
    const labels = twoObjects(3);
    labels.fill(0, S * S, 2 * S * S); // slice 1 empty
    (session.autoSegmentVolume as jest.Mock).mockResolvedValueOnce({ labels, width: S, height: S, depth: 3 });
    expect(await service.segmentAutomatically(viz, '3d', params)).toBe(4);
    const s = slices()!;
    expect(s.get(0)).toHaveLength(4);
    expect(s.get(1)).toHaveLength(2);
    expect(s.get(2)).toHaveLength(4);
  });

  it("the dialog's sizes, in image pixels, reach the model and the outlines in the frame's pixels", async () => {
    const { service, session } = setup();
    frames = stack(1);
    (session.autoSegment as jest.Mock).mockImplementation(async () => ({
      labels: centreAndCorner(),
      width: S,
      height: S,
      depth: 1,
    }));
    // The area is read at 2 image px per frame px: the centred object, 8 × 8 frame px, is 256 image px.
    const box = () => fakeViz([rect(100, 200, 32, 32)]).viz;
    const sizes = (maxArea: number) => ({ minArea: 40, maxArea, tolerance: 0 });
    expect(await service.segmentAutomatically(box(), '2d', params, sizes(200))).toBe(0);
    // micro-sam2's own minimum, in frame pixels: 40 image px = 10.
    expect(session.autoSegment).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ minSize: 10 }),
      expect.anything(),
    );
    expect(await service.segmentAutomatically(box(), '2d', params, sizes(300))).toBe(1);
  });

  it('automatic 2-D in drawn rectangles: each read with context, its objects those centred in it, whole', async () => {
    const { service, session } = setup();
    frames = stack(1);
    (session.autoSegment as jest.Mock).mockImplementation(async () => ({
      labels: centreAndCorner(),
      width: S,
      height: S,
      depth: 1,
    }));
    const box = rect(100, 200, 32, 32);
    const { viz, live } = fakeViz([box]);
    expect(await service.segmentAutomatically(viz, '2d', { ...params, minSize: 4 })).toBe(1);
    // Half the rectangle's side of context all round.
    expect(openStackFrames).toHaveBeenLastCalledWith(
      viz,
      expect.objectContaining({ area: { x: 84, y: 184, width: 64, height: 64 } }),
    );
    expect(live()).not.toContain(box);
    const auto = live().filter((r) => r.source === MICRO_SAM_SOURCE);
    expect(auto).toHaveLength(1);
    // The centred object (frame px 12–20 of the 64-px area read at 2 px per frame px).
    expect(regionBox(auto[0])).toEqual({ x: 108, y: 208, width: 16, height: 16 });
    // Two rectangles: object ids continue from one to the next.
    const { viz: viz2, live: live2 } = fakeViz([rect(0, 0, 32, 32), rect(40, 0, 32, 32)]);
    expect(await service.segmentAutomatically(viz2, '2d', { ...params, minSize: 4 })).toBe(2);
    expect(
      live2()
        .map((r) => r.properties?.['objectId'])
        .sort(),
    ).toEqual([1, 3]);
  });

  it('withContext: half the larger side all round, at most a tenth of the view', () => {
    expect(withContext({ x: 10, y: 20, width: 40, height: 20 }, null)).toEqual({
      x: -10,
      y: 0,
      width: 80,
      height: 60,
    });
    expect(withContext({ x: 0, y: 0, width: 400, height: 400 }, { x: 0, y: 0, width: 1000, height: 500 })).toEqual(
      {
        x: -100,
        y: -100,
        width: 600,
        height: 600,
      },
    );
  });

  it("a rectangle's objects keep its label and colour; an unlabelled one's are named per object", async () => {
    const { service, session } = setup();
    frames = stack(1);
    (session.autoSegment as jest.Mock).mockImplementation(async () => ({
      labels: centreAndCorner(),
      width: S,
      height: S,
      depth: 1,
    }));
    const tumor = Object.assign(rect(0, 0, 32, 32), { label: 'Tumor', color: '#ff8800' });
    const plain = rect(100, 0, 32, 32);
    const { viz, live } = fakeViz([tumor, plain]);
    expect(await service.segmentAutomatically(viz, '2d', { ...params, minSize: 4 })).toBe(2);
    const auto = live().filter((r) => r.source === MICRO_SAM_SOURCE);
    expect(auto.map((r) => [r.label, r.color, r.properties?.['objectId']])).toEqual([
      ['Tumor', '#ff8800', 1],
      ['Object 3', undefined, 3],
    ]);
  });

  it('a rectangle in which nothing is found stays', async () => {
    const { service, session } = setup();
    frames = stack(1);
    (session.autoSegment as jest.Mock).mockResolvedValueOnce({
      labels: new Uint32Array(S * S),
      width: S,
      height: S,
      depth: 1,
    });
    const box = rect(0, 0, 32, 32);
    const { viz, live } = fakeViz([box]);
    expect(await service.segmentAutomatically(viz, '2d', params)).toBe(0);
    expect(live()).toContain(box);
  });

  it('automatic 3-D: each slice gets the instances, with the object id kept across slices', async () => {
    const { service, session } = setup();
    frames = stack(3, 1);
    const { viz, slices } = fakeViz();
    expect(await service.segmentAutomatically(viz, '3d', params)).toBe(6);
    expect(session.autoSegmentVolume).toHaveBeenCalledWith(3, expect.any(Function), params, expect.anything());
    const s = slices()!;
    expect([...s.keys()].sort()).toEqual([0, 1, 2]);
    for (const z of [0, 1, 2])
      expect(
        s
          .get(z)!
          .map((r) => r.properties?.['objectId'])
          .sort(),
      ).toEqual([1, 2]);
  });

  it('propagates boxes through z: outlines on every slice, boxes consumed', async () => {
    const { service } = setup();
    frames = stack(3, 1);
    const box = rect(4, 4, 8, 8);
    const { viz, slices } = fakeViz([box]);
    expect(await service.propagate(viz, 'z')).toBe(3);
    const s = slices()!;
    for (const z of [0, 1, 2]) {
      expect(s.get(z)).toHaveLength(1);
      expect(s.get(z)![0].properties?.['objectId']).toBe(1);
    }
    expect([...s.values()].flat()).not.toContain(box);
  });

  it('tracks boxes forward: each box one track, frames before the seed untouched', async () => {
    const { service } = setup();
    frames = stack(4, 1);
    const { viz, slices } = fakeViz([rect(2, 2, 6, 6), rect(20, 20, 6, 6)]);
    expect(await service.propagate(viz, 't')).toBe(6);
    const s = slices()!;
    expect(s.get(0) ?? []).toHaveLength(0);
    const tracks = s
      .get(3)!
      .map((r) => r.properties?.['trackId'])
      .sort();
    expect(tracks).toEqual([1, 2]);
    expect(s.get(2)![0].properties?.['t']).toBe(2);
  });

  it('refuses to propagate without boxes or on a single plane', async () => {
    const { service } = setup();
    frames = stack(1);
    await expect(service.propagate(fakeViz([rect(1, 1, 4, 4)]).viz, 'z')).rejects.toThrow('stack');
    frames = stack(3);
    await expect(service.propagate(fakeViz().viz, 'z')).rejects.toThrow('rectangle');
  });

  it('a click segments a new object at once; Shift-click leaves a point out of the last one', async () => {
    const { service, session } = setup();
    frames = stack(1);
    const keep = square(28, 28, 2, 2);
    const { viz, live } = fakeViz([keep]);
    const a = service.addObject(viz, 8, 8);
    expect(await service.segmentClick(viz, a)).toBe(true);
    const b = service.addObject(viz, 20, 20);
    expect(b.id).toBe(a.id + 1);
    expect(await service.segmentClick(viz, b)).toBe(true);
    const preview = (id: number) => live().filter((r) => r.properties?.['objectId'] === id);
    expect(preview(1)).toHaveLength(1);
    expect(preview(2)[0].label).toBe('Object 2');
    expect(preview(2)[0].properties?.['microSamRun']).toBe('click');
    // Shift-click refines the last object: its outline is replaced, not added to.
    expect(service.excludePoint(viz, 22, 22)).toBe(b);
    expect(b.points.map((q) => q.label)).toEqual([1, 0]);
    await service.segmentClick(viz, b);
    expect(preview(2)).toHaveLength(1);
    expect(live()).toContain(keep);
    // The view was encoded once for every click.
    expect(session.embed).toHaveBeenCalledTimes(1);
    expect(service.clickObjects(viz)).toEqual([a, b]);
  });

  it('a clicked object counts only while its outline is there; undo brings it back', async () => {
    const { service } = setup();
    frames = stack(1);
    const { viz, live } = fakeViz();
    expect(service.excludePoint(viz, 4, 4)).toBeNull();
    const a = service.addObject(viz, 8, 8);
    await service.segmentClick(viz, a);
    const b = service.addObject(viz, 20, 20);
    await service.segmentClick(viz, b);
    const both = [...live()];
    expect(both).toHaveLength(2);
    // The last one deleted: a Shift-click refines the one left, and propagation leaves it out.
    viz.setRegions([both[0]]);
    expect(service.clickObjects(viz)).toEqual([a]);
    expect(service.excludePoint(viz, 4, 4)).toBe(a);
    // Undone: it counts again.
    viz.setRegions(both);
    expect(service.clickObjects(viz)).toEqual([a, b]);
    // All deleted: nothing to refine or to follow, and a new object takes a new id.
    viz.setRegions([]);
    expect(service.clickObjects(viz)).toEqual([]);
    expect(service.excludePoint(viz, 4, 4)).toBeNull();
    frames = stack(3);
    await expect(service.propagate(viz, 'z')).rejects.toThrow('Click each object');
    expect(service.addObject(viz, 8, 8).id).toBe(b.id + 1);
  });

  it('a click that finds nothing leaves no object to follow', async () => {
    const { service, session } = setup();
    frames = stack(1);
    const { viz, live } = fakeViz();
    (session.decode as jest.Mock).mockResolvedValueOnce({ mask: new Uint8Array(S * S), width: S, height: S });
    expect(await service.segmentClick(viz, service.addObject(viz, 8, 8))).toBe(false);
    expect(live()).toHaveLength(0);
    expect(service.clickObjects(viz)).toEqual([]);
  });

  it('clicks belong to the slice and the image they were made on', async () => {
    const { service } = setup();
    frames = stack(3, 1);
    const { viz } = fakeViz();
    service.setImage({ urls: ['a.tif'] } as never);
    service.addObject(viz, 8, 8);
    expect(service.clickObjects(viz)).toHaveLength(1);
    service.setImage({ urls: ['b.tif'] } as never);
    expect(service.clickObjects(viz)).toHaveLength(0);
    service.setImage({ urls: ['a.tif'] } as never);
    (viz as unknown as { getDisplaySlice: () => number }).getDisplaySlice = () => 2;
    expect(service.clickObjects(viz)).toHaveLength(0);
  });

  it('an embedding the model has let go of is encoded again', async () => {
    const { service, session } = setup();
    frames = stack(1);
    const { viz, live } = fakeViz();
    await service.segmentClick(viz, service.addObject(viz, 8, 8));
    (session.decode as jest.Mock).mockRejectedValueOnce(new Error('SAM embedding expired; re-encode the image.'));
    await service.segmentClick(viz, service.addObject(viz, 20, 20));
    expect(session.embed).toHaveBeenCalledTimes(2);
    expect(live()).toHaveLength(2);
  });

  it('propagates clicked objects through z: the click outlines replaced on every slice', async () => {
    const { service } = setup();
    frames = stack(3, 1);
    const { viz, slices } = fakeViz();
    const a = service.addObject(viz, 8, 8);
    await service.segmentClick(viz, a);
    expect(await service.propagate(viz, 'z')).toBe(3);
    const s = slices()!;
    for (const z of [0, 1, 2]) {
      expect(s.get(z)).toHaveLength(1);
      expect(s.get(z)![0].properties).toMatchObject({ microSamRun: 'propagate', objectId: a.id });
    }
    expect(service.clickObjects(viz)).toEqual([]);
  });

  it('tracks clicked and boxed objects together, each its own track', async () => {
    const { service } = setup();
    frames = stack(3, 0);
    const box = rect(20, 20, 6, 6);
    const { viz, slices } = fakeViz([box]);
    service.addObject(viz, 6, 6);
    expect(await service.propagate(viz, 't')).toBe(6);
    const s = slices()!;
    expect(
      s
        .get(2)!
        .map((r) => r.properties?.['trackId'])
        .sort(),
    ).toEqual([1, 2]);
    expect([...s.values()].flat()).not.toContain(box);
  });

  it('lists micro-sam2, the toolbar SAM models (micro-sam, patho-sam) and Cellpose-SAM', () => {
    const { service } = setup();
    const models = service.models();
    expect(models.filter((m) => m.kind === 'sam2').length).toBeGreaterThan(0);
    expect(models.filter((m) => m.kind === 'sam1').map((m) => m.id)).toEqual(
      expect.arrayContaining(['microsam-vit-t-lm', 'patho-sam-vit-b']),
    );
    expect(models[models.length - 1]).toEqual({ id: CELLPOSE_SAM_ID, label: 'Cellpose-SAM', kind: 'cellpose' });
    service.setModel('patho-sam-vit-b');
    expect(service.modelKind()).toBe('sam1');
    service.setModel(CELLPOSE_SAM_ID);
    expect(service.modelKind()).toBe('cellpose');
    expect(service.modelLabel()).toBe('Cellpose-SAM');
    // The classifiers then use the default micro-sam2 model's features.
    expect(service.getModel().id).toBe(DEFAULT_SAM2_MODEL_ID);
  });

  it('Cellpose-SAM: the diameter is in µm when the image reports its pixel size', async () => {
    const segmentCells = jest.fn(async () => ({ labels: twoObjects(), width: S, height: S, count: 2 }));
    const service = new MicroSamService(new SamSessionService(), null, null, { segmentCells });
    service.setModel(CELLPOSE_SAM_ID);
    frames = { ...stack(1), rect: { x: 0, y: 0, width: 2 * S, height: 2 * S } };
    const { viz } = fakeViz();
    const params = { diameter: 99, diameterUm: 10, cellprobThreshold: 0 };
    await service.segmentCellpose(Object.assign(viz, { getMicronsPerPixel: () => 0.5 }), '2d', params);
    // 10 µm at 0.5 µm per pixel = 20 image px = 10 frame px; the px setting is not used.
    expect((segmentCells.mock.calls[0] as unknown[])[2]).toMatchObject({ diameter: 10 });
    expect(cellposeDiameterPx(params, null)).toBe(99);
    expect(cellposeDiameterPx({ ...params, diameterUm: 0 }, 0.5)).toBe(0);
  });

  it('Cellpose-SAM: the slice, or every slice joined into objects through the stack', async () => {
    const segmentCells = jest.fn(
      async (_img: unknown, _p: unknown, _o: { diameter?: number; cellprobThreshold?: number }) => ({
        labels: twoObjects(),
        width: S,
        height: S,
        count: 2,
      }),
    );
    const sam = new SamSessionService();
    const service = new MicroSamService(sam, null, null, { segmentCells });
    service.setModel(CELLPOSE_SAM_ID);
    frames = { ...stack(3, 0), rect: { x: 0, y: 0, width: 2 * S, height: 2 * S } };
    const { viz, live, slices } = fakeViz();
    expect(await service.segmentCellpose(viz, '2d', { diameter: 20, diameterUm: 0, cellprobThreshold: -1 })).toBe(
      2,
    );
    // The diameter in image pixels, at the frames' scale (half).
    expect(segmentCells.mock.calls[0][2]).toMatchObject({ diameter: 10, cellprobThreshold: -1 });
    expect(live().map((r) => r.properties?.['objectId'])).toEqual([1, 2]);
    expect(await service.segmentCellpose(viz, '3d', { diameter: 0, diameterUm: 0, cellprobThreshold: 0 })).toBe(6);
    expect(segmentCells.mock.calls[1][2]).toMatchObject({ diameter: undefined });
    const ids = (z: number) =>
      slices()!
        .get(z)!
        .map((r) => r.properties?.['objectId'])
        .sort();
    // The same two objects on every slice: their ids follow them through the stack.
    expect(ids(2)).toEqual([3, 4]);
    expect(ids(0)).toEqual([1, 2, 3, 4]); // the first run's outlines stay
  });

  it('a SAM model without memory follows the clicks by carrying each mask on', async () => {
    const { service, session } = setup();
    service.setModel('microsam-vit-b-lm');
    (session as { canPropagate: () => boolean }).canPropagate = () => false;
    frames = stack(3, 1);
    const { viz, slices } = fakeViz();
    service.addObject(viz, 8, 8);
    expect(await service.propagate(viz, 'z')).toBe(3);
    expect([...slices()!.keys()].sort()).toEqual([0, 1, 2]);
    await expect(service.segmentAutomatically(viz, '2d', params)).resolves.toBeGreaterThan(0);
  });

  it('a SAM model with no automatic segmentation segments each rectangle', async () => {
    const { service, session } = setup();
    service.setModel('microsam-vit-t-lm');
    frames = stack(1);
    const tumor = Object.assign(rect(2, 2, 10, 10), { label: 'Tumor', color: '#ff8800' });
    const plain = rect(16, 16, 8, 8);
    const off = rect(100, 100, 8, 8); // off the view: nothing to segment, it stays
    const { viz, live } = fakeViz([tumor, plain, off]);
    expect(await service.segmentRectangles(viz, '2d')).toBe(2);
    // Encoded once; one box prompt per rectangle on the view, in frame pixels.
    expect(session.embed).toHaveBeenCalledTimes(1);
    expect((session.decode as jest.Mock).mock.calls.map((c) => c[1].box)).toEqual([
      { x0: 2, y0: 2, x1: 12, y1: 12 },
      { x0: 16, y0: 16, x1: 24, y1: 24 },
    ]);
    const objects = live().filter((r) => r.source === MICRO_SAM_SOURCE);
    expect(objects.map((r) => [r.label, r.color, r.properties?.['microSamRun']])).toEqual([
      ['Tumor', '#ff8800', 'box'],
      ['Object 2', undefined, 'box'],
    ]);
    // The rectangles that found an object are replaced by it; the other stays.
    expect(live()).not.toContain(tumor);
    expect(live()).not.toContain(plain);
    expect(live()).toContain(off);
    expect(regionBox(objects[0])).toEqual({ x: 2, y: 2, width: 10, height: 10 });
  });

  it('a SAM model with no automatic segmentation: the rectangles on every slice of the stack', async () => {
    const { service, session } = setup();
    service.setModel('microsam-vit-b-lm');
    frames = stack(3, 1);
    const box = Object.assign(rect(4, 4, 8, 8), { label: 'Nucleus' });
    const { viz, slices } = fakeViz([box]);
    expect(await service.segmentRectangles(viz, '3d')).toBe(3);
    expect(session.embed).toHaveBeenCalledTimes(3);
    const s = slices()!;
    expect([...s.keys()].sort()).toEqual([0, 1, 2]);
    for (const z of [0, 1, 2]) {
      const [o] = s.get(z)!.filter((r) => r.source === MICRO_SAM_SOURCE);
      expect([o.label, o.properties?.['objectId'], o.properties?.['z']]).toEqual(['Nucleus', 1, z]);
    }
    expect(s.get(1)).not.toContain(box);
  });

  it('a SAM model with no automatic segmentation asks for rectangles', async () => {
    const { service } = setup();
    service.setModel('microsam-vit-t-lm');
    frames = stack(1);
    await expect(service.segmentRectangles(fakeViz().viz, '2d')).rejects.toThrow(/draw rectangles/);
  });

  it("patho-sam segments automatically with micro-sam's instance decoder: a slice, a stack joined", async () => {
    const { service, session } = setup();
    service.setModel('patho-sam-vit-b');
    expect(service.hasInstanceDecoder()).toBe(true);
    const decoder = { ...SAM_DECODER_SEGMENT_DEFAULTS, minSize: 3 };
    frames = stack(1);
    const { viz, live } = fakeViz();
    expect(await service.segmentWithDecoder(viz, '2d', decoder)).toBe(2);
    expect(session.segmentInstances).toHaveBeenCalledWith(expect.anything(), decoder, expect.anything());
    expect(live().map((r) => [r.label, r.properties?.['microSamRun']])).toEqual([
      ['Object 1', 'auto'],
      ['Object 2', 'auto'],
    ]);
    // Through a stack: each slice segmented, the slices' objects joined (one id each).
    frames = stack(3, 1);
    const stackViz = fakeViz();
    expect(await service.segmentWithDecoder(stackViz.viz, '3d', decoder)).toBe(6);
    expect(session.segmentInstances).toHaveBeenCalledTimes(4);
    const ids = [...stackViz.slices()!.values()].flat().map((r) => r.properties?.['objectId']);
    expect(new Set(ids).size).toBe(2);
    // Without an instance decoder, it says so.
    service.setModel('microsam-vit-t-lm');
    expect(service.hasInstanceDecoder()).toBe(false);
  });

  it('pixel classification: scribbles of two classes train a forest that splits the view', async () => {
    const { service } = setup();
    frames = stack(1);
    const [a, b] = service.getClasses('pixel');
    const { viz, live } = fakeViz([square(2, 2, 6, 20, a.name), square(22, 2, 6, 20, b.name)]);
    const n = await service.trainPixels(viz);
    expect(n).toBeGreaterThanOrEqual(2);
    const classRegions = live().filter((r) => r.source === MICRO_SAM_PIXEL_SOURCE);
    expect(new Set(classRegions.map((r) => r.label))).toEqual(new Set([a.name, b.name]));
    expect(service.hasClassifier('pixel')).toBe(true);
    // Classifying again replaces the class regions.
    await service.predictPixels(viz);
    expect(live().filter((r) => r.source === MICRO_SAM_PIXEL_SOURCE)).toHaveLength(classRegions.length);
  });

  it('extends the pixel classification to the view, in tiles at the scale it classified at', async () => {
    const { service, session } = setup();
    // The encoder takes the pixels' buffer (the worker session transfers it): gone afterwards,
    // here overwritten.
    const embed = session.embed as jest.Mock;
    const fake = embed.getMockImplementation()!;
    embed.mockImplementation(async (img: { data: Uint8ClampedArray }, opts: unknown) => {
      const out = await fake(img, opts);
      img.data.fill(255);
      return out;
    });
    frames = stack(1);
    const [a, b] = service.getClasses('pixel');
    const { viz, live } = fakeViz([square(2, 2, 6, 20, a.name), square(22, 2, 6, 20, b.name)]);
    await service.trainPixels(viz); // the view 0..32 × 0..32
    // Zoomed out: the screen shows 0..64 × 0..64 at half the detail.
    const W = 2 * S;
    Object.assign(viz, {
      getTrueImageSize: () => ({ width: W, height: W }),
      getDisplayedSourceRect: () => ({ x: 0, y: 0, width: W, height: W }),
      getDisplayedPixelData: () => ({ data: new Uint8ClampedArray(S * S * 4), width: S, height: S, channels: 4 }),
    });
    const embeds = (session.embed as jest.Mock).mock.calls.length;
    const classRegions = () => live().filter((k) => k.source === MICRO_SAM_PIXEL_SOURCE);
    // The tiles (S × S) the class regions cover.
    const tiles = () => {
      const out = new Set<string>();
      for (const r of classRegions()) {
        const xs = (r.bounds as Polygon).xpoints;
        const ys = (r.bounds as Polygon).ypoints;
        for (let ty = Math.floor(Math.min(...ys) / S); ty * S < Math.max(...ys) - 1; ty++)
          for (let tx = Math.floor(Math.min(...xs) / S); tx * S < Math.max(...xs) - 1; tx++)
            out.add(`${tx},${ty}`);
      }
      return out;
    };
    const tallest = () =>
      Math.max(
        ...classRegions().map(
          (r) => Math.max(...(r.bounds as Polygon).ypoints) - Math.min(...(r.bounds as Polygon).ypoints),
        ),
      );
    expect(tiles()).toEqual(new Set(['0,0']));
    expect(await service.extendPixelsToView(viz)).toBeGreaterThan(0);
    // The three tiles new to the view, each read on its own: here from the screen, at its detail
    // (no tile server to read them at the scale trained at).
    expect((session.embed as jest.Mock).mock.calls.length - embeds).toBe(3);
    for (const [img, opts] of (session.embed as jest.Mock).mock.calls.slice(embeds)) {
      expect(img.width).toBe(S / 2);
      // Normalised as the view classified was, not each tile on its own.
      // (the view's own: its frames are black, read before the encoder took them)
      expect(opts.bounds).toEqual({ lower: [0, 0, 0], upper: [0, 0, 0] });
    }
    expect(tiles()).toEqual(new Set(['0,0', '1,0', '0,1', '1,1']));
    // Traced together: a class across the tiles' edge is one region, not one per tile.
    expect(tallest()).toBeGreaterThan(1.5 * S);
    expect(service.extendLeft).toBe(0);
    // Done: nothing more until the view shows more, or the option is off.
    expect(await service.extendPixelsToView(viz)).toBeUndefined();
    Object.assign(viz, { getTrueImageSize: () => ({ width: 3 * S, height: W }) });
    Object.assign(viz, { getDisplayedSourceRect: () => ({ x: S, y: 0, width: W, height: W }) });
    service.followView = false;
    expect(await service.extendPixelsToView(viz)).toBeUndefined();
    service.followView = true;
    expect(await service.extendPixelsToView(viz)).toBeGreaterThan(0);
    expect(tiles()).toEqual(new Set(['0,0', '1,0', '0,1', '1,1', '2,0', '2,1']));
  });

  it('reads the tiles of the extended view from the tile server, at the scale trained at', async () => {
    const sam = new SamSessionService();
    const session = fakeSession();
    sam.useSessionFactory(async () => session);
    const service = new MicroSamService(sam, {} as TileAccessPort);
    const crop = jest.spyOn(viewAtScale, 'fetchCrop').mockImplementation(async (_t, _r, w, h) => ({
      data: new Uint8ClampedArray(w * h * 4),
      width: w,
      height: h,
    }));
    frames = stack(1);
    const [a, b] = service.getClasses('pixel');
    const { viz } = fakeViz([square(2, 2, 6, 20, a.name), square(22, 2, 6, 20, b.name)]);
    await service.trainPixels(viz);
    Object.assign(viz, {
      getTrueImageSize: () => ({ width: 2 * S, height: S }),
      getDisplayedSourceRect: () => ({ x: 0, y: 0, width: 2 * S, height: S }),
      getDisplayedPixelData: () => ({
        data: new Uint8ClampedArray(S * 8 * 4),
        width: S,
        height: S / 2,
        channels: 4,
      }),
    });
    expect(await service.extendPixelsToView(viz)).toBeGreaterThan(0);
    // The new tile, and the view classified by hand read again from the server as its neighbour is.
    expect(crop.mock.calls.map((c) => c.slice(1))).toEqual(
      expect.arrayContaining([
        [{ x: S, y: 0, width: S, height: S }, S, S, 0],
        [{ x: 0, y: 0, width: S, height: S }, S, S, 0],
      ]),
    );
    // Nothing more to read until the view shows more.
    expect(await service.extendPixelsToView(viz)).toBeUndefined();
    expect(crop).toHaveBeenCalledTimes(2);
    crop.mockRestore();
  });

  it('pixel classification needs scribbles of two classes', async () => {
    const { service } = setup();
    frames = stack(1);
    const [a] = service.getClasses('pixel');
    await expect(service.trainPixels(fakeViz([square(2, 2, 6, 6, a.name)]).viz)).rejects.toThrow('two classes');
  });

  it('object classification: label, train, predict, correct, retrain', async () => {
    const { service } = setup();
    frames = stack(1);
    const objs = [square(1, 4, 6, 6), square(25, 4, 6, 6), square(1, 20, 6, 6), square(25, 20, 6, 6)];
    const { viz, live } = fakeViz(objs, { selected: [0] });
    const [a, b] = service.getClasses('object');
    expect(service.labelSelected(viz, a.id)).toBe(1);
    // Select the second object and label it b.
    (viz as unknown as { getSelectedShapeIndices$: () => unknown }).getSelectedShapeIndices$ = () => of([1]);
    expect(service.labelSelected(viz, b.id)).toBe(1);
    expect(live()[0].properties?.['microSam']).toBe(LABELLED);
    expect(await service.trainObjects(viz)).toBe(2);
    const [, , left, right] = live();
    expect(left.label).toBe(a.name);
    expect(right.label).toBe(b.name);
    expect(left.properties?.['microSam']).toBe(PREDICTED);
    expect(typeof left.properties?.['confidence']).toBe('number');
    // Correct a prediction: it becomes a label and keeps no confidence.
    (viz as unknown as { getSelectedShapeIndices$: () => unknown }).getSelectedShapeIndices$ = () => of([3]);
    service.labelSelected(viz, a.id);
    expect(live()[3].properties?.['microSam']).toBe(LABELLED);
    expect(live()[3].properties?.['confidence']).toBeUndefined();
    expect(await service.trainObjects(viz)).toBe(1);
  });

  it('clears the classification: class regions, or predicted objects back to what they were', async () => {
    const { service } = setup();
    frames = stack(1);
    const [pa, pb] = service.getClasses('pixel');
    const scribbles = [square(2, 2, 6, 20, pa.name), square(22, 2, 6, 20, pb.name)];
    const objs = [
      square(1, 4, 6, 6, 'Object 1'),
      square(25, 4, 6, 6),
      square(1, 20, 6, 6, 'Object 3'),
      square(25, 20, 6, 6),
    ];
    const { viz, live } = fakeViz([...scribbles, ...objs]);
    await service.trainPixels(viz);
    const pixel = () => live().filter((r) => r.source === MICRO_SAM_PIXEL_SOURCE).length;
    const n = pixel();
    expect(n).toBeGreaterThan(0);
    expect(service.clearClassification(viz, 'pixel')).toBe(n);
    expect(pixel()).toBe(0);
    expect(live().filter((r) => isScribble(r, service.getClasses('pixel')))).toHaveLength(2); // annotations stay
    expect(service.hasClassifier('pixel')).toBe(true);
    // The class map no longer follows the view until classified again.
    expect(await service.extendPixelsToView(viz)).toBeUndefined();

    const [a, b] = service.getClasses('object');
    const object = (k: number) => live()[2 + k];
    service.labelObjectAt(viz, 3, 6, a.id);
    service.labelObjectAt(viz, 27, 6, b.id);
    await service.trainObjects(viz);
    expect(object(2).label).toBe(a.name);
    expect(object(2).properties?.['microSam']).toBe(PREDICTED);
    expect(service.clearClassification(viz, 'object')).toBe(2);
    expect(object(2).label).toBe('Object 3');
    expect(object(3).label).toBe('');
    expect(object(2).properties?.['microSam']).toBeUndefined();
    expect(object(2).properties?.['confidence']).toBeUndefined();
    // The labels stay.
    expect(object(0).properties?.['microSam']).toBe(LABELLED);
    expect(service.clearClassification(viz, 'object')).toBe(0);
  });

  it('labels objects by a click (one dot each), classifies without retraining, and clears the labels', async () => {
    const { service } = setup();
    frames = stack(1);
    const objs = [square(1, 4, 6, 6, 'Object 1'), square(25, 4, 6, 6), square(1, 20, 6, 6), square(25, 20, 6, 6)];
    const { viz, live } = fakeViz(objs);
    const [a, b] = service.getClasses('object');
    expect(service.labelObjectAt(viz, 16, 16, a.id)).toBeNull(); // between the objects
    expect(service.labelObjectAt(viz, 3, 6, a.id)).toBe(live()[0]);
    expect(service.labelObjectAt(viz, 27, 6, b.id)!.label).toBe(b.name);
    // A second click on an object relabels it: one dot per object.
    service.labelObjectAt(viz, 4, 8, b.id);
    service.labelObjectAt(viz, 3, 6, a.id);
    expect(service.labelDots(viz).map((d) => [d.x, d.y, d.color])).toEqual([
      [27, 6, b.color],
      [3, 6, a.color],
    ]);
    await service.trainObjects(viz);
    expect(live()[2].properties?.['microSam']).toBe(PREDICTED);
    live()[2].label = 'edited';
    expect(await service.classifyObjects(viz)).toBe(2); // the unlabelled two
    expect(live()[2].label).toBe(a.name);
    // Clear: the labelled objects get back what they were, and their dots go; the classifier stays.
    expect(service.clearAnnotations(viz, 'object')).toBe(2);
    expect(live()[0].label).toBe('Object 1');
    expect(live()[0].properties?.['microSam']).toBeUndefined();
    expect(service.labelDots(viz)).toEqual([]);
    expect(service.hasClassifier('object')).toBe(true);
  });

  it.each(['cell last', 'nucleus last'])('labels a nucleus inside its cell, segmented %s', (order) => {
    const { service } = setup();
    frames = stack(1);
    const cell = square(1, 1, 20, 20, 'Object 1');
    const nucleus = square(8, 8, 6, 6, 'Object 2');
    const { viz, live } = fakeViz(order === 'cell last' ? [nucleus, cell] : [cell, nucleus]);
    const [a, b] = service.getClasses('object');
    const labels = () => live().map((r) => r.label).sort(); // prettier-ignore
    expect(service.labelObjectAt(viz, 10, 10, a.id)?.bounds).toBe(nucleus.bounds);
    expect(labels()).toEqual([a.name, 'Object 1'].sort());
    expect(service.labelObjectAt(viz, 3, 3, b.id)?.bounds).toBe(cell.bounds);
    expect(labels()).toEqual([a.name, b.name].sort());
    // Each keeps its dot: the cell's label does not take the nucleus's.
    const dots = () => service.labelDots(viz).map((d) => [d.x, d.y, d.color]);
    expect(dots()).toEqual([
      [10, 10, a.color],
      [3, 3, b.color],
    ]);
    // An undo puts the unlabelled region back (labelling left it as it was): its dot goes.
    expect(nucleus.label).toBe('Object 2');
    viz.setRegions(live().map((r) => (r.bounds === nucleus.bounds ? nucleus : r)));
    expect(dots()).toEqual([[3, 3, b.color]]);
  });

  it("clears the slice's scribbles; classifies the pixels of every slice", async () => {
    const { service } = setup();
    frames = stack(3, 0);
    const [a, b] = service.getClasses('pixel');
    const { viz, live, slices } = fakeViz([
      square(2, 2, 6, 20, a.name),
      square(22, 2, 6, 20, b.name),
      square(9, 9, 2, 2),
    ]);
    await service.trainPixels(viz);
    expect(await service.predictPixelsEverySlice(viz)).toBeGreaterThanOrEqual(6);
    expect([...slices()!.keys()].sort()).toEqual([0, 1, 2]);
    for (const z of [1, 2]) {
      expect(
        new Set(
          slices()!
            .get(z)!
            .map((r) => r.label),
        ),
      ).toEqual(new Set([a.name, b.name]));
    }
    expect(service.clearAnnotations(viz, 'pixel')).toBe(2);
    expect(live().filter((r) => r.label === a.name && !r.source)).toEqual([]);
    expect(live().some((r) => !r.source && !r.label)).toBe(true); // other regions stay
  });

  it('classifies each new view once, when asked and a classifier is kept, segmenting first for objects', async () => {
    const { service } = setup();
    frames = stack(1);
    const { viz, live } = fakeViz([square(1, 4, 6, 6), square(25, 4, 6, 6)]);
    const [a, b] = service.getClasses('object');
    service.labelObjectAt(viz, 3, 6, a.id);
    service.labelObjectAt(viz, 27, 6, b.id);
    await service.trainObjects(viz);
    expect(await service.classifyNewView(viz, 'object')).toBeUndefined(); // not asked
    service.autoClassify.object = true;
    expect(await service.classifyNewView(viz, 'object')).toBeUndefined(); // already classified
    // The next image: no objects yet, so they are segmented first.
    service.setImage({ fileName: 'next.tif' } as never);
    viz.setRegions([]);
    const segment = jest.fn(async () => viz.setRegions([square(2, 4, 6, 6), square(24, 4, 6, 6)]));
    expect(await service.classifyNewView(viz, 'object', segment)).toBe(2);
    expect(segment).toHaveBeenCalled();
    expect(live().map((r) => r.label)).toEqual([a.name, b.name]);
    expect(await service.classifyNewView(viz, 'object', segment)).toBeUndefined(); // once
  });

  it('applies the object classifier to every slice of a stack', async () => {
    const { service } = setup();
    frames = stack(2, 0);
    const { viz, slices } = fakeViz([square(1, 4, 6, 6), square(25, 4, 6, 6)], { selected: [0] });
    const [a, b] = service.getClasses('object');
    service.labelSelected(viz, a.id);
    (viz as unknown as { getSelectedShapeIndices$: () => unknown }).getSelectedShapeIndices$ = () => of([1]);
    service.labelSelected(viz, b.id);
    await service.trainObjects(viz);
    // Slice 1 holds two unlabelled objects.
    viz.enterStackMode(
      new Map([
        [0, viz.getRegions()],
        [1, [square(2, 4, 6, 6), square(24, 4, 6, 6)]],
      ]),
      0,
    );
    expect(await service.applyObjectsToAll(viz)).toBe(2);
    const s1 = slices()!.get(1)!;
    expect(s1.map((r) => r.label)).toEqual([a.name, b.name]);
  });

  it('exports and re-imports a classifier; refuses one for another model', async () => {
    const { service } = setup();
    frames = stack(1);
    const [a, b] = service.getClasses('pixel');
    await service.trainPixels(fakeViz([square(2, 2, 6, 20, a.name), square(22, 2, 6, 20, b.name)]).viz);
    const text = service.exportForest('pixel');
    const json = JSON.parse(text);
    expect(json.format).toBe('jit-forest');
    expect(json.model).toBe('hvit_t_cells');
    expect(json.features.recipe).toBe('micro-sam-2.0.2/pixel');
    expect('scaler' in json.features).toBe(false);

    const other = setup().service;
    other.updateClass('pixel', 1, { name: 'renamed' });
    const loaded = other.importForest('pixel', text);
    expect(loaded.forest.trees.length).toBe(json.trees.length);
    expect(other.getClasses('pixel').map((c) => c.name)).toEqual([a.name, b.name]);
    expect(other.hasClassifier('pixel')).toBe(true);

    expect(() => other.importForest('object', text)).toThrow('pixel classifier');
    expect(() => other.importForest('pixel', JSON.stringify({ ...json, model: 'vit_b_lm' }))).toThrow('vit_b_lm');
    expect(() => other.importForest('pixel', '{')).toThrow('not JSON');
  });

  it('a model switch drops the classifiers; classes can be added and removed (two stay)', async () => {
    const { service } = setup();
    frames = stack(1);
    const [a, b] = service.getClasses('pixel');
    await service.trainPixels(fakeViz([square(2, 2, 6, 20, a.name), square(22, 2, 6, 20, b.name)]).viz);
    service.setModel('microsam2-hvit-s-cells');
    expect(service.hasClassifier('pixel')).toBe(false);
    const c = service.addClass('pixel', 'Third');
    expect(service.getClasses('pixel').map((k) => k.name)).toContain('Third');
    service.removeClass('pixel', c.id);
    service.removeClass('pixel', a.id);
    expect(service.getClasses('pixel')).toHaveLength(1 + 1);
    service.removeClass('pixel', b.id);
    expect(service.getClasses('pixel')).toHaveLength(2);
  });

  it('a 2-D run cancelled while the decoder runs changes no region (the drawn rectangle stays)', async () => {
    const { service, session } = setup();
    frames = stack(1);
    let finish!: (v: unknown) => void;
    (session.autoSegment as jest.Mock).mockImplementationOnce(() => new Promise((res) => (finish = res)));
    const box = rect(0, 0, 32, 32);
    const { viz, live } = fakeViz([box]);
    const run = service.segmentAutomatically(viz, '2d', params);
    while (!finish) await new Promise((r) => setTimeout(r, 0));
    service.cancel();
    finish({ labels: twoObjects(), width: S, height: S, depth: 1 });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(viz.setRegions).not.toHaveBeenCalled();
    expect(viz.enterStackMode).not.toHaveBeenCalled();
    expect(live()).toEqual([box]);
  });

  it('a run going on when the image changes writes nothing, even once its image is back (A → B → A)', async () => {
    const { service, session } = setup();
    frames = stack(1);
    service.setImage({ urls: ['a.tif'] } as never);
    service.setImage({ urls: ['a.tif'] } as never); // the same image again does not stop it
    let finish!: (v: unknown) => void;
    (session.autoSegment as jest.Mock).mockImplementationOnce(() => new Promise((res) => (finish = res)));
    const { viz, live } = fakeViz();
    const run = service.segmentAutomatically(viz, '2d', params);
    while (!finish) await new Promise((r) => setTimeout(r, 0));
    service.setImage({ urls: ['b.tif'] } as never);
    service.setImage({ urls: ['a.tif'] } as never);
    // An edit made on A after it came back.
    const edit = square(1, 1, 3, 3);
    viz.setRegions([edit]);
    viz.setRegions.mockClear();
    finish({ labels: twoObjects(), width: S, height: S, depth: 1 });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(viz.setRegions).not.toHaveBeenCalled();
    expect(viz.enterStackMode).not.toHaveBeenCalled();
    expect(live()).toEqual([edit]);
    // The next run works.
    expect(await service.segmentAutomatically(viz, '2d', params)).toBe(2);
  });

  it('a propagation cancelled on its last frame changes no region', async () => {
    const { service, session } = setup();
    frames = stack(2, 0);
    const step = session.stepTrack;
    let finish!: () => void;
    session.stepTrack = (...a) =>
      new Promise((res) => (finish = () => res(step(...a)))) as ReturnType<typeof step>;
    const box = rect(4, 4, 8, 8);
    const { viz, live } = fakeViz([box]);
    const run = service.propagate(viz, 'z');
    while (!finish) await new Promise((r) => setTimeout(r, 0));
    service.cancel();
    finish();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(viz.enterStackMode).not.toHaveBeenCalled();
    expect(live()).toEqual([box]);
  });

  it('classifying every slice, cancelled midway, leaves every region as it was', async () => {
    const { service, session } = setup();
    frames = stack(3, 0);
    const objs = [square(1, 4, 6, 6), square(25, 4, 6, 6)];
    const { viz } = fakeViz(objs, { selected: [0] });
    const [a, b] = service.getClasses('object');
    service.labelSelected(viz, a.id);
    (viz as unknown as { getSelectedShapeIndices$: () => unknown }).getSelectedShapeIndices$ = () => of([1]);
    service.labelSelected(viz, b.id);
    await service.trainObjects(viz);
    const s1 = [square(2, 4, 6, 6), square(24, 4, 6, 6)];
    const s2 = [square(2, 4, 6, 6)];
    viz.enterStackMode(
      new Map([
        [0, viz.getRegions()],
        [1, s1],
        [2, s2],
      ]),
      0,
    );
    (viz.enterStackMode as jest.Mock).mockClear();
    // Slice 1 is classified, then the run is cancelled while slice 2 is encoded.
    const embed = session.embed as jest.Mock;
    const real = embed.getMockImplementation()!;
    let finish!: () => void;
    embed
      .mockImplementationOnce(real)
      .mockImplementationOnce((...a: unknown[]) => new Promise((res) => (finish = () => res(real(...a)))));
    const run = service.applyObjectsToAll(viz);
    while (!finish) await new Promise((r) => setTimeout(r, 0));
    service.cancel();
    finish();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    for (const r of [...s1, ...s2]) {
      expect(r.label).toBeUndefined();
      expect(r.properties?.['microSam']).toBeUndefined();
    }
    expect(viz.enterStackMode).not.toHaveBeenCalled();
  });

  it('says what the run going on does, for its Cancel', async () => {
    const { service } = setup();
    frames = stack(3, 1);
    const seen: string[] = [];
    service.running$.subscribe((t) => seen.push(t));
    await service.propagate(fakeViz([rect(4, 4, 8, 8)]).viz, 't');
    await service.segmentAutomatically(fakeViz().viz, '3d', params);
    expect(seen).toEqual(['', 'tracking forward', '', 'segmenting the stack in 3-D', '']);
  });

  it('cancel rejects the run with an AbortError', async () => {
    const { service, session } = setup();
    frames = stack(3, 0);
    (session.autoSegmentVolume as jest.Mock).mockImplementation(
      (_d: number, _r: unknown, _p: unknown, o: { signal: AbortSignal }) =>
        new Promise((_res, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason))),
    );
    const run = service.segmentAutomatically(fakeViz().viz, '3d', params);
    await new Promise((r) => setTimeout(r, 0));
    service.cancel();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(service.status.busy).toBe(false);
  });
});

describe('the scale the models read at, whatever the zoom', () => {
  // A 4096² view shown at an eighth of its resolution; every area is read at the scale asked.
  const VIEW = 4096;
  const SHOWN = 512;
  type Asked = { area?: ImageRect | null; factor?: number };
  const asked: Asked[] = [];
  const wide = () => {
    const f = fakeViz();
    Object.assign(f.viz, {
      getDisplayedPixelData: () => ({
        data: new Uint8ClampedArray(SHOWN * SHOWN * 4),
        width: SHOWN,
        height: SHOWN,
        channels: 4,
      }),
      getDisplayedSourceRect: () => ({ x: 0, y: 0, width: VIEW, height: VIEW }),
      getTrueImageSize: () => ({ width: VIEW, height: VIEW }),
    });
    return f;
  };
  /** Frames of `S` × `S` pixels over the area asked for (its scale is all these tests look at). */
  const served = (o: Asked): StackFrames => ({
    ...stack(1),
    rect: o.area ? { ...o.area } : { x: 0, y: 0, width: VIEW, height: VIEW },
    width: Math.round((o.area?.width ?? VIEW) / (o.factor ?? VIEW / SHOWN)),
    height: Math.round((o.area?.height ?? VIEW) / (o.factor ?? VIEW / SHOWN)),
  });

  beforeEach(() => {
    asked.length = 0;
    openStackFrames.mockImplementation(async (_v: unknown, o: Asked) => {
      asked.push({ area: o.area, factor: o.factor });
      return served(o);
    });
  });
  afterEach(() =>
    openStackFrames.mockImplementation(async (_v: unknown, o: Asked) =>
      frames && o.area ? { ...frames, rect: { ...o.area } } : frames,
    ),
  );

  it('a click reads the trained field around it, once for the clicks well inside it', async () => {
    const { service, session } = setup();
    const { viz, live } = wide();
    expect(await service.segmentClick(viz, service.addObject(viz, 2000, 2000))).toBe(true);
    expect(asked[0].area).toEqual({ x: 2000 - 384, y: 2000 - 384, width: 768, height: 768 });
    expect(asked[0].factor).toBeLessThanOrEqual(1);
    await service.segmentClick(viz, service.addObject(viz, 2100, 1950));
    expect(session.embed).toHaveBeenCalledTimes(1);
    // Far off: its own field.
    await service.segmentClick(viz, service.addObject(viz, 3500, 500));
    expect(session.embed).toHaveBeenCalledTimes(2);
    expect(live()).toHaveLength(3);
  });

  it('reads twice the field when the mask is cut by it', async () => {
    const { service, session } = setup();
    const { viz } = wide();
    const full = { mask: new Uint8Array(S * S).fill(1), width: S, height: S, iou: 1 };
    (session.decode as jest.Mock).mockResolvedValueOnce(full);
    await service.segmentClick(viz, service.addObject(viz, 2000, 2000));
    expect(session.decode).toHaveBeenCalledTimes(2);
    expect(asked[asked.length - 1].area).toMatchObject({ width: 1536, height: 1536 });
  });

  it('rectangles far apart are read each in its own field, near ones together', async () => {
    const { service, session } = setup();
    const { viz } = wide();
    viz.setRegions([rect(1000, 1000, 40, 40), rect(1060, 1000, 40, 40), rect(3000, 3000, 40, 40)]);
    await service.segmentRectangles(viz, '2d');
    expect(session.embed).toHaveBeenCalledTimes(2);
    expect(asked.every((a) => a.area?.width === 768)).toBe(true);
  });

  describe('object classification', () => {
    /** Cells of `side` px on a 4096² image, A left and B right of the middle; the first of each labelled. */
    const cells = (service: MicroSamService, side = 40) => {
      const [a, b] = service.getClasses('object');
      const at = [
        [300, 300],
        [2650, 300],
        [310, 420],
        [2600, 420],
        [300, 3000],
        [3900, 3900],
      ];
      const regions = at.map(([x, y]) => square(x, y, side, side));
      [a, b].forEach((c, i) => {
        regions[i].label = c.name;
        regions[i].properties = { microSam: LABELLED };
      });
      return { a, b, regions };
    };
    /** With a tile server, whose pixels are those shown unless `display.adjusted`. */
    const withServer = () => {
      const { sam, session } = setup();
      const f = wide();
      const display = { adjusted: false };
      Object.assign(f.viz, { serverPixelsMatchDisplay: () => !display.adjusted });
      return { ...f, session, display, service: new MicroSamService(sam, {} as TileAccessPort) };
    };
    /** Feature 0 of the area last read: 1 left of the image's middle, else 0. */
    const sided = (session: ReturnType<typeof fakeSession>) => {
      session.featureMap = async () => {
        const area = asked[asked.length - 1]?.area; // none: the view
        const left = !!area && area.x + area.width / 2 < VIEW / 2;
        return { data: new Float32Array(2 * G * G).fill(left ? 1 : 0), dims: [1, 2, G, G], geometry: {} as never };
      };
    };
    /** The view on screen: `side` image pixels from (`x`, `y`). */
    const look = (viz: object, x: number, y: number, side: number) =>
      Object.assign(viz, { getDisplayedSourceRect: () => ({ x, y, width: side, height: side }) });

    it('reads fields fixed to the image, whatever the view, each object once', async () => {
      const { service, session, viz, live } = withServer();
      sided(session);
      const { a, b, regions } = cells(service);
      viz.setRegions(regions);
      expect(await service.trainObjects(viz)).toBe(4);
      expect(live().map((r) => r.label)).toEqual([a, b, a, b, a, b].map((c) => c.name));
      const [whole, ...fields] = asked.filter((q) => q.area);
      expect(whole).toEqual({ area: { x: 0, y: 0, width: VIEW, height: VIEW }, factor: 4 }); // the intensities
      expect(fields.every((q) => q.area!.width === 768 && q.area!.height === 768 && q.factor === 1)).toBe(true);
      expect(fields).toHaveLength(4); // cells near each other share theirs
      const embed = session.embed as jest.Mock;
      expect(embed).toHaveBeenCalledTimes(4);
      expect(new Set(embed.mock.calls.map((c) => c[1].bounds)).size).toBe(1);

      // Zoomed in on one cell: the same description, not read again.
      look(viz, 280, 400, 100);
      expect(await service.classifyObjects(viz)).toBe(1);
      expect(await service.trainObjects(viz)).toBe(1);
      expect(embed).toHaveBeenCalledTimes(4);
      // A cell never read, seen zoomed in: the field a zoomed-out view reads it in.
      asked.length = 0;
      viz.setRegions([...live(), square(1000, 1000, 40, 40)]);
      look(viz, 980, 980, 100);
      expect(await service.classifyObjects(viz)).toBe(1);
      expect(asked[asked.length - 1]).toEqual({ area: { x: 384, y: 384, width: 768, height: 768 }, factor: 1 });
      expect(embed).toHaveBeenCalledTimes(5);
    });

    it('trains on every label of the slice as it is now, on screen or not', async () => {
      const { service, session, viz, live } = withServer();
      sided(session);
      const { a, b, regions } = cells(service);
      viz.setRegions(regions);
      look(viz, 200, 200, 400); // B's label is off screen
      expect(await service.trainObjects(viz)).toBe(1);
      // Both labels swapped: the earlier samples of the slice are not kept beside the new ones.
      viz.setRegions(
        live().map((r, i) => (i < 2 ? Object.assign(new Region(), r, { label: [b, a][i].name }) : r)),
      );
      await service.trainObjects(viz);
      expect(live()[2].label).toBe(b.name);
    });

    it('says two classes are needed before reading anything', async () => {
      const { service, session, viz } = withServer();

      viz.setRegions(cells(service).regions.slice(2));
      await expect(service.trainObjects(viz)).rejects.toThrow('at least two classes');
      expect(session.embed).not.toHaveBeenCalled();
    });

    it('reads the screen again once the display is adjusted, and the image again once it is not', async () => {
      const { service, session, display, viz } = withServer();
      sided(session);
      viz.setRegions(cells(service, 300).regions); // large enough to describe from the whole view
      const embed = session.embed as jest.Mock;
      await service.trainObjects(viz);
      const fields = embed.mock.calls.length;

      // Contrast changed, the same outlines and view: what was read no longer is what is shown.
      display.adjusted = true;
      asked.length = 0;
      expect(await service.classifyObjects(viz)).toBe(4);
      expect(embed).toHaveBeenCalledTimes(fields + 1); // the view, once
      expect(asked.every((q) => !q.area)).toBe(true);
      // Training on the screen's pixels leaves out the samples of the image's.
      const samples = (service as unknown as { samples: { object: Map<string, unknown> } }).samples.object;
      await service.trainObjects(viz);
      expect([...samples.keys()].filter((key) => key.endsWith('|objects'))).toEqual([]);
      expect(samples.size).toBe(1);

      // Back as it was: the image's pixels again, kept from before.
      display.adjusted = false;
      const n = embed.mock.calls.length;
      expect(await service.classifyObjects(viz)).toBe(4);
      expect(embed).toHaveBeenCalledTimes(n);
    });

    it('keeps to the pixels it began with when the display is adjusted during a run', async () => {
      const { service, session, display, viz } = withServer();
      sided(session);
      viz.setRegions(cells(service).regions);
      const embed = session.embed as jest.Mock;
      const real = embed.getMockImplementation()!;
      embed.mockImplementationOnce((...a: unknown[]) => {
        display.adjusted = true;
        return real(...a);
      });
      expect(await service.trainObjects(viz)).toBe(4);
      expect(embed).toHaveBeenCalledTimes(4);
    });
  });

  it('Cellpose-SAM reads the view at full resolution in tiles, an object on a seam kept once', async () => {
    // One 40 px cell centred on every multiple of 256 image px, wherever the tile lies.
    const segmentCells = jest.fn(async (img: { width: number; height: number }) => {
      const at = asked[asked.length - 1].area!;
      const labels = new Uint32Array(img.width * img.height);
      let count = 0;
      for (let cy = Math.ceil(at.y / 256) * 256; cy < at.y + at.height; cy += 256)
        for (let cx = Math.ceil(at.x / 256) * 256; cx < at.x + at.width; cx += 256) {
          count++;
          for (let y = Math.max(0, cy - 20 - at.y); y < Math.min(img.height, cy + 20 - at.y); y++)
            for (let x = Math.max(0, cx - 20 - at.x); x < Math.min(img.width, cx + 20 - at.x); x++)
              labels[Math.floor(y) * img.width + Math.floor(x)] = count;
        }
      return { labels, width: img.width, height: img.height, count };
    });
    openStackFrames.mockImplementation(async (_v: unknown, o: Asked) => {
      asked.push(o);
      const f = served(o);
      const px = { data: new Uint8ClampedArray(4), width: f.width, height: f.height };
      return { ...f, read: async () => px };
    });
    const service = new MicroSamService(new SamSessionService(), null, null, { segmentCells } as never);
    service.setModel(CELLPOSE_SAM_ID);
    const { viz, live } = wide();
    const n = await service.segmentCellpose(viz, '2d', { diameter: 40, diameterUm: 0, cellprobThreshold: 0 });
    expect(segmentCells.mock.calls.length).toBeGreaterThan(1);
    expect(asked.every((a) => a.factor === 1)).toBe(true);
    expect(service.coarse).toBe(false);
    const centres = live().map((r) => {
      const b = regionBox(r)!;
      return `${Math.round((b.x + b.width / 2) / 256)},${Math.round((b.y + b.height / 2) / 256)}`;
    });
    expect(new Set(centres).size).toBe(centres.length);
    // Every whole cell of the view (15 × 15), and the halves its edges cut.
    expect(new Set(centres).size).toBeGreaterThanOrEqual(15 * 15);
    expect(n).toBe(centres.length);
  });
});

describe('micro-sam helpers', () => {
  it('tells scribbles from objects', () => {
    const classes = [{ id: 1, name: 'Tumor', color: '#f00' }];
    const scribble = square(0, 0, 2, 2, 'Tumor');
    const object = square(0, 0, 2, 2, 'Cell');
    const classRegion = Object.assign(square(0, 0, 2, 2, 'Tumor'), { source: MICRO_SAM_PIXEL_SOURCE });
    expect(isScribble(scribble, classes)).toBe(true);
    expect(isObject(scribble, classes)).toBe(false);
    expect(isObject(object, classes)).toBe(true);
    expect(isObject(classRegion, classes)).toBe(false);
    expect(isObject(rect(0, 0, 2, 2), classes)).toBe(false);
  });
});
