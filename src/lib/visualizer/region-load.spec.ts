import type { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';
import { applyImageRois, RegionLoadTarget } from './region-load';
import { IImageInfo } from '../contracts/image.contract';
import { Region } from '../models/region';

/** The layout table is pinned end-to-end in visualizer.component.spec.ts; these cover the pure function. */
/** Long enough for a GeoJSON source to open (in the main thread, without workers). */
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('applyImageRois', () => {
  const region = (z?: number): Region => Object.assign(new Region(), z === undefined ? {} : { z });
  const fixtures: Record<string, Region[]> = { A: [region()], Z: [region(1), region(0)] };
  let target: jest.Mocked<RegionLoadTarget>;

  beforeEach(() => {
    target = {
      importRegions: jest.fn((json: string) => fixtures[json] ?? []),
      enterStackMode: jest.fn(),
      setRegions: jest.fn(),
      resetUndoHistory: jest.fn(),
    };
  });

  const info = (over: Partial<IImageInfo>): IImageInfo => ({
    fileName: 'f',
    urls: ['/0', '/1'],
    isStack: true,
    showStack: false,
    isGrayscale: true,
    trueImageSize: [1, 1],
    imageMeta: [],
    scaleRatio: true,
    ...over,
  });

  it('a folder stack sizes its slices from the urls, else from roiJsonStrs', () => {
    applyImageRois(
      info({ tiled: false, urls: undefined as unknown as string[], roiJsonStrs: ['A', 'A', 'A'] }),
      target,
      2,
    );
    const [slices, z, layout] = target.enterStackMode.mock.calls[0];
    expect([...slices.keys()]).toEqual([0, 1, 2]);
    expect(z).toBe(2);
    expect(layout).toBe('per-slice-file');
  });

  it('an annotations image attaches its own per-slice sources over every other region field', () => {
    const attachRegionSource = jest.fn();
    const open0 = jest.fn();
    const open1 = jest.fn();
    applyImageRois(
      info({
        tiled: false,
        regionSlices: new Map([
          [0, open0],
          [1, open1],
        ]),
        roiJsonStrs: ['A', 'A'],
        regionSourceUrl: 'http://x/',
      }),
      { ...target, attachRegionSource },
      1,
    );
    expect(target.enterStackMode).toHaveBeenCalledWith(new Map(), 1, 'per-slice-file');
    expect(attachRegionSource.mock.calls).toEqual([
      [open0, { slice: 0 }],
      [open1, { slice: 1 }],
    ]);
    expect(target.importRegions).not.toHaveBeenCalled();
    // Opened lazily, by the store, when their slice is shown.
    expect(open0).not.toHaveBeenCalled();
  });

  it('a single-slice annotations image attaches its one source afresh', () => {
    const attachRegionSource = jest.fn();
    const open0 = jest.fn();
    applyImageRois(
      info({ isStack: false, regionSlices: new Map([[0, open0]]) }),
      { ...target, attachRegionSource },
      0,
    );
    expect(target.setRegions).toHaveBeenCalledWith([]);
    expect(target.resetUndoHistory).toHaveBeenCalled();
    expect(attachRegionSource).toHaveBeenCalledWith(open0, { slice: 0 });
    expect(target.enterStackMode).not.toHaveBeenCalled();
  });

  it('a z-indexed single-file stack is bucketed by slice', () => {
    applyImageRois(info({ roiJsonStr: 'Z' }), target, 0);
    const [slices] = target.enterStackMode.mock.calls[0];
    expect(slices.get(0)).toEqual([fixtures['Z'][1]]);
    expect(slices.get(1)).toEqual([fixtures['Z'][0]]);
    expect(target.resetUndoHistory).not.toHaveBeenCalled();
  });

  it('a single plane sets its regions and starts the undo history fresh', () => {
    applyImageRois(info({ isStack: false, roiJsonStr: 'A' }), target, 0);
    expect(target.setRegions).toHaveBeenCalledWith(fixtures['A']);
    expect(target.resetUndoHistory).toHaveBeenCalled();
    expect(target.enterStackMode).not.toHaveBeenCalled();
  });

  describe('region sources', () => {
    const BIG = JSON.stringify({ type: 'FeatureCollection', features: [] });
    let attach: jest.Mock;
    beforeEach(() => {
      attach = jest.fn();
      target.attachRegionSource = attach;
    });

    it('loads a large single-plane file as a source, starting the image afresh', async () => {
      applyImageRois(info({ isStack: false, roiJsonStr: BIG }), target, 0, 10);
      expect(target.importRegions).not.toHaveBeenCalled();
      expect(target.setRegions).toHaveBeenCalledWith([]);
      const [open, slices] = attach.mock.calls[0];
      expect(slices).toEqual({ slice: 0 });
      expect((await open()).info.featureCount).toBe(0);
      expect(target.resetUndoHistory).toHaveBeenCalled();
    });

    const onPlanes = (...zs: Array<number | undefined>) =>
      JSON.stringify({
        type: 'FeatureCollection',
        features: zs.map((z, i) => ({
          type: 'Feature',
          id: `f${i}`,
          properties: {},
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
            ...(z === undefined ? {} : { plane: { z } }),
          },
        })),
      });

    it('serves a large z-indexed stack file slice by slice from its planes', async () => {
      target.getDisplaySlice = jest.fn(() => 2);
      applyImageRois(info({ roiJsonStr: onPlanes(0, 1) }), target, 1, 10);
      await flush();
      expect(target.enterStackMode).toHaveBeenCalledWith(new Map(), 2, 'combined');
      const [open, slices] = attach.mock.calls[0];
      expect(slices).toBe('planes');
      expect((await open()).info.planes).toEqual([0, 1]);
    });

    describe('on the slice the stack opened on', () => {
      // A store whose slice is still the last image's (0) when a stack arrives on slice 1.
      let slice: number;
      beforeEach(() => {
        slice = 0;
        target.isStackMode = jest.fn(() => false);
        target.setDisplaySlice = jest.fn((z: number) => {
          slice = z;
        });
        target.getDisplaySlice = jest.fn(() => slice);
      });

      it('lays the source out on that slice', async () => {
        applyImageRois(info({ roiJsonStr: onPlanes(0, 1) }), target, 1, 10);
        await flush();
        expect(target.enterStackMode).toHaveBeenCalledWith(new Map(), 1, 'combined');
      });

      it('or on the slice scrubbed to while the source opened, the first one too', async () => {
        applyImageRois(info({ roiJsonStr: onPlanes(0, 1) }), target, 1, 10);
        target.setDisplaySlice!(0);
        await flush();
        expect(target.enterStackMode).toHaveBeenCalledWith(new Map(), 0, 'combined');
      });

      it('leaves a stack already in stack mode on its own slice', async () => {
        target.isStackMode = jest.fn(() => true);
        slice = 1;
        applyImageRois(info({ roiJsonStr: onPlanes(0, 1) }), target, 0, 10);
        await flush();
        expect(target.setDisplaySlice).not.toHaveBeenCalled();
        expect(target.enterStackMode).toHaveBeenCalledWith(new Map(), 1, 'combined');
      });
    });

    it('keeps a large legacy stack file on the default plane global, as its regions would be', async () => {
      applyImageRois(info({ roiJsonStr: onPlanes(undefined, 0) }), target, 1, 10);
      await flush();
      expect(target.enterStackMode).not.toHaveBeenCalled();
      expect(target.setRegions).toHaveBeenCalledWith([]);
      expect(attach.mock.calls[0][1]).toEqual({ slice: 0 });
      expect(target.resetUndoHistory).toHaveBeenCalled();
    });

    it('drops a stack source that opens after another image loaded', async () => {
      applyImageRois(info({ roiJsonStr: onPlanes(0, 1) }), target, 0, 10);
      applyImageRois(info({ isStack: false, roiJsonStr: 'A' }), target, 0, 10);
      await flush();
      expect(attach).not.toHaveBeenCalled();
      expect(target.enterStackMode).not.toHaveBeenCalled();
    });

    it('gives each large slice file of a folder stack its own lazy source', () => {
      applyImageRois(info({ tiled: false, roiJsonStrs: ['A', BIG] }), target, 0, 10);
      const [slices] = target.enterStackMode.mock.calls[0];
      expect(slices.get(0)).toEqual(fixtures['A']);
      expect(slices.get(1)).toEqual([]);
      expect(attach).toHaveBeenCalledTimes(1);
      expect(attach.mock.calls[0][1]).toEqual({ slice: 1 });
    });

    it('keeps small files as regions, and everything as regions without source support', () => {
      applyImageRois(info({ isStack: false, roiJsonStr: 'A' }), target, 0, 10);
      expect(attach).not.toHaveBeenCalled();
      delete target.attachRegionSource;
      applyImageRois(info({ isStack: false, roiJsonStr: BIG }), target, 0, 10);
      expect(target.importRegions).toHaveBeenCalledWith(BIG);
    });

    it("uses the image's server-side source over its file", () => {
      applyImageRois(info({ isStack: false, roiJsonStr: 'A', regionSourceUrl: 'http://x/regions' }), target, 0);
      expect(target.importRegions).not.toHaveBeenCalled();
      expect(attach).toHaveBeenCalledTimes(1);
    });

    it("opens the server-side source through the host's HttpClient", async () => {
      const get = jest.fn(() =>
        of('{"featureCount":0,"bounds":null,"tileSize":512,"levels":1,"planes":[0],"classColors":{}}'),
      );
      const http = { get, post: jest.fn() } as unknown as HttpClient;
      applyImageRois(info({ isStack: false, regionSourceUrl: 'http://x/regions' }), target, 0, undefined, http);
      const open = attach.mock.calls[0][0] as () => Promise<{ info: { featureCount: number } }>;
      expect((await open()).info.featureCount).toBe(0);
      expect(get).toHaveBeenCalledWith('http://x/regions/info', { responseType: 'text' });
    });
  });

  describe('once per image', () => {
    it('a re-plot of the same image (another plot type) keeps the regions drawn since', () => {
      const stack = info({});
      applyImageRois(stack, target, 0);
      expect(target.enterStackMode).toHaveBeenCalledTimes(1);
      // The volume view re-plots it: a copy, as a host or the Plotly stack path re-emits it.
      applyImageRois({ ...stack, showStack: true }, target, 3);
      expect(target.enterStackMode).toHaveBeenCalledTimes(1);
      expect(target.resetUndoHistory).not.toHaveBeenCalled();
    });

    it('applies again for other saved regions, or another image', () => {
      const plane = (over: Partial<IImageInfo>) => info({ isStack: false, ...over });
      applyImageRois(plane({ roiJsonStr: 'A' }), target, 0);
      applyImageRois(plane({ roiJsonStr: 'A' }), target, 0);
      expect(target.importRegions).toHaveBeenCalledTimes(1);
      applyImageRois(plane({ roiJsonStr: 'Z' }), target, 0);
      applyImageRois(plane({ roiJsonStr: 'Z', urls: ['/b0'] }), target, 0);
      expect(target.importRegions).toHaveBeenCalledTimes(3);
    });

    it('compares a folder stack by its slice files, not the array', () => {
      applyImageRois(info({ tiled: false, roiJsonStrs: ['A', null] }), target, 0);
      applyImageRois(info({ tiled: false, roiJsonStrs: ['A', null] }), target, 0);
      expect(target.enterStackMode).toHaveBeenCalledTimes(1);
      applyImageRois(info({ tiled: false, roiJsonStrs: ['A', 'A'] }), target, 0);
      expect(target.enterStackMode).toHaveBeenCalledTimes(2);
    });

    it("goes back to an image after another: the store's regions for it are kept, not the file's", () => {
      const plane = (over: Partial<IImageInfo>) => info({ isStack: false, ...over });
      applyImageRois(plane({ roiJsonStr: 'A' }), target, 0);
      applyImageRois(plane({ roiJsonStr: 'A', urls: ['/b0'] }), target, 0);
      applyImageRois(plane({ roiJsonStr: 'A' }), target, 0);
      expect(target.importRegions).toHaveBeenCalledTimes(2);
      // Saved again elsewhere meanwhile: the new file is loaded.
      applyImageRois(plane({ roiJsonStr: 'Z' }), target, 0);
      expect(target.importRegions).toHaveBeenCalledTimes(3);
    });

    it('back on a stack, the store shows the slice the viewer opens on', () => {
      const setDisplaySlice = jest.fn();
      const stack = { ...target, setDisplaySlice, isStackMode: () => true };
      applyImageRois(info({}), stack, 0);
      applyImageRois(info({ urls: ['/b0', '/b1'] }), stack, 0);
      applyImageRois(info({}), stack, 5);
      expect(target.enterStackMode).toHaveBeenCalledTimes(2);
      expect(setDisplaySlice).toHaveBeenLastCalledWith(5);
    });
  });
});
