import { NgZone } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { BehaviorSubject, firstValueFrom, of } from 'rxjs';

import { buildLut, Camera3D, framingFor, mapScalar, MultiChannelImageView, Viewer } from 'napari-js';
import type { Colormap } from 'napari-js';
import { saveAs } from 'file-saver';

import { NapariVisualizerService } from './napari-visualizer.service';
import { NapariTileClient, bitmapToLuminance } from './napari-tile-client';
import type { VolumeScene } from './napari-volume-scene';
import type { TileDescriptor } from '../tile-server/tile-protocol';
import { Image2dScene } from './napari-image-2d-scene';
import { NapariToolBridge } from './napari-tool-bridge';
import type { SceneContext } from './napari-scene';
import {
  SPATIAL_MARKER_MIN_SCREEN_PX,
  ContrastWindowCache,
  encodeSpatial3dContinuous,
  encodeSpatialContinuous,
} from './napari-spatial-encoding';
import { Spatial2dScene } from './napari-spatial-2d-scene';
import type { SpatialSession } from './napari-spatial-scene';
import { VisualizerStore } from '../../store/visualizer-store.service';
import { RegionStore } from '../../store/region-store.service';
import { VIZ_CONFIG } from '../../contracts/viz-config';
import { TILE_ACCESS_PORT } from '../../contracts/ports/tile-access.port';
import * as expressionModule from '../../spatial/spatial-expression';
import { PlotType } from '../../contracts/plot-type';
import { ViewerFeature } from '../../contracts/capabilities.contract';
import { IImageInfo } from '../../contracts/image.contract';
import { IChannelState } from '../../contracts/channel-histogram-api.contract';
import { SPATIAL_DATA_PORT } from '../../contracts/ports/spatial-data.port';
import {
  CategoricalColumn,
  ContinuousColumn,
  NO_CATEGORY,
  SpatialDataset,
} from '../../contracts/spatial-dataset.contract';
import { DEFAULT_MUTED_OPACITY } from '../../spatial/spatial-encoding';
import { densityGrid } from '../../spatial/spatial-density';
import * as spatialEncoding from '../../spatial/spatial-encoding';
import { SpatialViewState } from '../../contracts/display-types';
import { SpatialSelectionStore } from '../../store/spatial-selection.service';
import type { CachedImageData } from '../../toolbar/wand/wand-tool.service';
import { isPackedFrame, PackedFrame } from '../../toolbar/tool-kit/frame-pixels';

jest.mock('file-saver', () => ({ saveAs: jest.fn() }));

const imageInfo = (over: Partial<IImageInfo> = {}): IImageInfo =>
  ({ urls: ['u0', 'u1'], isGrayscale: true, isStack: true, ...over }) as unknown as IImageInfo;

/** A spatial dataset with `count` observations on a diagonal, 27.5 px spot radius. */
const spatialDataset = (count = 3): SpatialDataset => ({
  id: 'demo',
  name: 'Demo',
  observations: {
    count,
    x: Float32Array.from({ length: count }, (_, i) => i * 10),
    y: Float32Array.from({ length: count }, (_, i) => i * 20),
    radius: 27.5,
  },
  columns: [
    { kind: 'categorical', name: 'region', categories: ['A', 'B'], colors: ['#ff0000', '#0000ff'] },
    { kind: 'continuous', name: 'total_counts', logScaleHint: true },
  ],
  features: { count: 1, names: ['Ttr'] },
});

/** The same dataset with a z, so it can be drawn as a cloud. */
const spatialDataset3d = (count = 3): SpatialDataset => {
  const base = spatialDataset(count);
  return {
    ...base,
    observations: {
      ...base.observations,
      z: Float32Array.from({ length: count }, (_, i) => i * 30),
    },
  };
};

/**
 * Where the 3D scene draws a dataset's observations: shifted by half its box (the reference
 * volume's, else the density grid's, both measured from the coordinate origin), so the box is
 * centred on the world origin. Interleaved x, y, z of `indices` (every observation by default).
 */
const centredPositions = (dataset: SpatialDataset, indices?: number[]): number[] => {
  const g = densityGrid(dataset)!;
  const half = [0, 1, 2].map((a) => ([g.width, g.height, g.depth][a] * g.voxelSize[a]) / 2);
  const o = dataset.observations;
  return (indices ?? Array.from({ length: o.count }, (_, i) => i)).flatMap((i) => [
    o.x[i] - half[0],
    o.y[i] - half[1],
    o.z![i] - half[2],
  ]);
};

/** The 3D dataset plus a reference volume, for the anatomy-backdrop path. */
const spatialDatasetVolume = (count = 3): SpatialDataset => ({
  ...spatialDataset3d(count),
  volume: { width: 4, height: 6, depth: 10, voxelSize: [100, 200, 400] },
});

const tilesPort = {
  getSelectedInfoB64: () => 'INFO',
  zoomOnRegion: () => of(new ArrayBuffer(0)),
  selectDiagramDisplay: () => undefined,
  getAuthHeaders: () => Promise.resolve<Record<string, string>>({}),
};

describe('NapariVisualizerService', () => {
  let service: NapariVisualizerService;
  let http: HttpTestingController;
  let regionStore: RegionStore;
  let store: VisualizerStore;
  let dataset$: BehaviorSubject<SpatialDataset | null>;
  let spatialPort: {
    getDataset$: () => typeof dataset$;
    getColumn: jest.Mock;
    getFeatureVector: jest.Mock;
    getVolume: jest.Mock;
  };

  beforeEach(() => {
    dataset$ = new BehaviorSubject<SpatialDataset | null>(null);
    spatialPort = {
      getDataset$: () => dataset$,
      getColumn: jest.fn(),
      getFeatureVector: jest.fn(),
      // Rejects by default: a dataset with no volume must never be waiting on one.
      getVolume: jest.fn().mockRejectedValue(new Error('no volume')),
    };
    // The render path polls /tiles/info (descriptor JSON) then fetches /tile blobs, both via the
    // global fetch (no WebGPU). A single-level 64×48 pyramid keeps the stitch on the single-tile
    // path. createImageBitmap is stubbed since jsdom can't decode.
    (globalThis as { fetch: unknown }).fetch = jest.fn().mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 1,
              channels: 1,
              realLevels: 1,
              levels: [{ res: 0, width: 64, height: 48 }],
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });
    (globalThis as { createImageBitmap: unknown }).createImageBitmap = jest
      .fn()
      .mockResolvedValue({ width: 64, height: 48, close: () => undefined });

    // jsdom has no canvas 2d context — the channel readback (drawImage + getImageData) needs one.
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          drawImage: () => undefined,
          clearRect: () => undefined,
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4),
          }),
          createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: () => undefined,
        }) as unknown as CanvasRenderingContext2D,
    );

    TestBed.configureTestingModule({
      imports: [],
      providers: [
        NapariVisualizerService,
        VisualizerStore,
        RegionStore,
        { provide: TILE_ACCESS_PORT, useValue: tilesPort },
        { provide: VIZ_CONFIG, useValue: { slideCropServer: 'http://srv/' } },
        { provide: SPATIAL_DATA_PORT, useValue: spatialPort },
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(NapariVisualizerService);
    http = TestBed.inject(HttpTestingController);
    regionStore = TestBed.inject(RegionStore);
    store = TestBed.inject(VisualizerStore);
  });

  afterEach(() => http.verify());
  // Restore prototype spies (addSurface/addVolume/addAxes/…) between tests so a spy from one test
  // doesn't leak its accumulated `.mock.results` into another (beforeEach re-establishes the base
  // fetch/canvas mocks).
  afterEach(() => jest.restoreAllMocks());

  it('advertises image + 3D capabilities and the napari plot types', () => {
    expect(service).toBeTruthy();
    expect(service.capabilities.has(ViewerFeature.ImageDisplay)).toBe(true);
    expect(service.capabilities.has(ViewerFeature.Surface3D)).toBe(true);
    expect(service.capabilities.has(ViewerFeature.Isosurface)).toBe(true);
    expect(service.getPlotTypeDescriptors().map((d) => d.type)).toEqual([
      PlotType.NAPARI_IMAGE,
      PlotType.NAPARI_SCATTER,
      PlotType.NAPARI_SURFACE,
      PlotType.NAPARI_SCATTER3D,
      PlotType.NAPARI_VOLUME,
      PlotType.NAPARI_ISOSURFACE,
      // Advertised unconditionally; the SELECTOR hides it until a dataset is
      // published (`requiresSpatialData`), so a host with no spatial data never
      // sees it even though the backend can render it.
      PlotType.SPATIAL_OMICS,
      // plot() mounts it too; it was missing from the list (NAPARI-SVC-27).
      PlotType.SPATIAL_OMICS_3D,
    ]);
  });

  it('load() returns an opaque handle without fetching', async () => {
    const loaded = await service.load(imageInfo(), 1);
    expect(loaded.z).toBe(1);
    expect(loaded.imageInfo.urls.length).toBe(2);
  });

  it('delegates region operations to the shared RegionStore', () => {
    const set = jest.spyOn(regionStore, 'setRegions');
    service.setRegions([], true, false, '#fff', false);
    expect(set).toHaveBeenCalled();
    expect(Array.isArray(service.getRegions())).toBe(true);
    expect(() => {
      service.undo();
      service.redo();
      service.resetUndoHistory();
    }).not.toThrow();
    expect(typeof service.canUndo()).toBe('boolean');
  });

  it('delegates display options to the shared VisualizerStore', async () => {
    const setCm = jest.spyOn(store, 'setColormap');
    service.setColormap({ label: 'gray' } as never);
    expect(setCm).toHaveBeenCalled();
    service.setReverseScale(true);
    service.setImageMeta([]);
    expect(await firstValueFrom(service.getReverseScale())).toBe(true);
  });

  describe('setActiveTool', () => {
    type Internals = {
      viewer: unknown;
      canvasTools: { activeId: string | null };
      tools: {
        coordTransform: unknown;
        pixelsStale: boolean;
        pixelTools: Set<string>;
        armReadback(delay?: number): void;
      };
    };
    const internals = () => service as unknown as Internals;

    it('arms nothing before a plot, but still records the pixel tool', () => {
      service.setActiveTool('wand', { sensitivity: 2 });
      expect(internals().canvasTools.activeId).toBeNull();
      expect([...internals().tools.pixelTools]).toEqual(['wand']);
    });

    it('disables the camera, refreshes the readback and arms the tool', () => {
      const setControlsEnabled = jest.fn();
      internals().viewer = { setControlsEnabled };
      internals().tools.coordTransform = {};
      const arm = jest.spyOn(internals().tools, 'armReadback').mockImplementation(() => undefined);

      service.setActiveTool('brush', { size: 8 });
      expect(setControlsEnabled).toHaveBeenLastCalledWith(false);
      expect(arm).toHaveBeenCalledWith(0);
      expect(internals().canvasTools.activeId).toBe('brush');

      // The eraser re-reads only a stale readback; zoom-to-box never reads pixels.
      arm.mockClear();
      internals().tools.pixelsStale = false;
      service.setActiveTool('eraseVertex', { radius: 4 });
      service.setActiveTool('zoomToBox');
      expect(arm).not.toHaveBeenCalled();
      expect(internals().tools.pixelTools.size).toBe(0);

      service.setActiveTool('drawrect'); // a region mode: disarm only
      expect(internals().canvasTools.activeId).toBeNull();
      internals().viewer = null;
    });
  });

  it('tool controls are safe no-ops before a plot is mounted', () => {
    expect(() => {
      service.setWandMode(true);
      service.setBrushMode(false);
      service.setVertexEraserMode(true);
      service.setZoomToBoxMode(false);
    }).not.toThrow();
  });

  it.each([PlotType.NAPARI_VOLUME, PlotType.NAPARI_ISOSURFACE, PlotType.NAPARI_SCATTER3D])(
    'opens the right way up, as the 2D slices are (%s)',
    async (type) => {
      const div = document.createElement('div');
      div.id = 'upright-host';
      document.body.appendChild(div);
      const loaded = await service.load(imageInfo(), 0);
      await service.plot('upright-host', loaded, imageInfo(), 600, type);

      const { camera3d } = (service as unknown as { viewer: Viewer }).viewer;
      const [tx, ty, tz] = camera3d.target;
      let m = camera3d.viewProjection(800, 600);
      /** Where a point beside the centre is on the screen (right, up) and how far from the eye. */
      const seen = (x: number, y: number, z: number) => {
        const p = [tx + x, ty + y, tz + z, 1];
        const row = (r: number) => p.reduce((sum, v, c) => sum + v * m[c * 4 + r], 0);
        const w = row(3);
        return { right: row(0) / w, up: row(1) / w, far: w };
      };
      const d = camera3d.distance / 20;
      expect(seen(0, -d, 0).up).toBeGreaterThan(seen(0, d, 0).up); // the first rows on top
      expect(seen(d, 0, 0).right).toBeGreaterThan(seen(-d, 0, 0).right); // columns to the right
      expect(seen(0, 0, -d).far).toBeLessThan(seen(0, 0, d).far); // the first slice in front

      // Orbital, a small drag, back to Turntable: levelled the right way up, from the same eye.
      const controls = service.getSurface3dControls();
      controls?.setSurfaceDragMode('orbit');
      camera3d.orbitFree(0.01, 0);
      const eye = camera3d.eye();
      controls?.setSurfaceDragMode('turntable');
      expect(camera3d.roll).toBe(0);
      camera3d.eye().forEach((v, i) => expect(v).toBeCloseTo(eye[i], 6));
      m = camera3d.viewProjection(800, 600);
      expect(seen(0, -d, 0).up).toBeGreaterThan(seen(0, d, 0).up);
      expect(seen(d, 0, 0).right).toBeGreaterThan(seen(-d, 0, 0).right);

      service.unsubscribe();
      document.body.removeChild(div);
    },
  );

  it('exposes no 3D controls until a volume is mounted', () => {
    expect(service.getSurface3dControls()).toBeNull();
    expect(service.getIsosurfaceControls()).toBeNull();
    expect(service.getIntensityControls()).toBeNull();
    expect(service.getRegionOverlay()).toBeNull();
    expect(service.getHistogram(0, 256)).toBeNull();
  });

  it('renders a 2D image from urls[z] on plot()', async () => {
    const div = document.createElement('div');
    div.id = 'plot-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('plot-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
    expect(ok).toBe(true);
    expect(service.getTrueImageSize()).toEqual({ width: 64, height: 48 });
    service.zoomIn();
    service.zoomOut();
    expect(service.getDisplayedSourceRect()).not.toBeNull();
    // A region overlay is mounted for the 2D image and accepts a draw mode without throwing.
    const overlay = service.getRegionOverlay();
    expect(overlay).not.toBeNull();
    overlay?.setMode('drawrect');
    overlay?.setMode('none');
    service.unsubscribe();
    document.body.removeChild(div);
  });

  /**
   * A numbered image series (jit-ui folder-stack feature) assembles its stack
   * from N separate files' own preview URLs, not one server-tiled file with
   * an internal z dimension — tiled:false signals this. Regression: without
   * it, every slice fetch hit /tile?info=<whichever file was last "selected">
   * &z=<scrub index>, which 400s for any z beyond that ONE file's own extent
   * (each series file is a single frame). tiled:false must bypass the
   * /tiles/info descriptor poll entirely and fetch urls[z] directly.
   */
  it('renders a tiled:false multi-file stack from urls[z] directly, bypassing /tiles/info', async () => {
    const info = imageInfo({
      tiled: false,
      urls: ['https://x/a.png', 'https://x/b.png', 'https://x/c.png'],
    });
    // Fetched via SimpleSliceAccessService (HttpClient), not the raw
    // globalThis.fetch this beforeEach mocks for the tiled-path tests —
    // spy on HttpClient.get directly so the response resolves synchronously.
    const getSpy = jest.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(of(new Blob()));

    const div = document.createElement('div');
    div.id = 'plot-host-tiled-false';
    document.body.appendChild(div);

    // zIndex 1 — the middle file, the case that broke: a fixed single-file
    // tile scheme would request z=1 against whichever file was "selected"
    // (usually z=0/one frame only) and 400.
    const loaded = await service.load(info, 1);
    const ok = await service.plot('plot-host-tiled-false', loaded, info, 600, PlotType.NAPARI_IMAGE);

    expect(ok).toBe(true);
    // Fetched slice 1's own URL directly — no /tiles/info poll, no /tile?...&z= construction.
    expect(getSpy).toHaveBeenCalledWith('https://x/b.png', { responseType: 'blob' });
    service.unsubscribe();
    document.body.removeChild(div);
    getSpy.mockRestore();
  });

  it("never reads a previous image's descriptor for a stack that has none", async () => {
    // Regression (NAPARI-SVC-2): the descriptor cache survived an image switch, so a
    // tiled:false stack opened after a tiled 16-bit image got that image's µm/pixel (a
    // scale bar it does not have) and its bit depth (a /histogram fetch for the wrong file).
    const fetchMock = globalThis.fetch as jest.Mock;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 1,
              channels: 1,
              realLevels: 1,
              mppX: 0.5,
              channelInfo: [{ bitDepth: 16 }],
              levels: [{ res: 0, width: 64, height: 48 }],
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });
    const scaleBar = () => (service as unknown as { scene: { scaleBar: unknown } | null }).scene?.scaleBar ?? null;
    const div = document.createElement('div');
    div.id = 'stale-desc-host';
    document.body.appendChild(div);

    const tiled = await service.load(imageInfo(), 0);
    await service.plot('stale-desc-host', tiled, imageInfo(), 600, PlotType.NAPARI_IMAGE);
    expect(scaleBar()).not.toBeNull();
    // Cellpose's µm diameter reads the scale bar's pixel size (#128).
    expect(service.getMicronsPerPixel()).toBe(0.5);

    const getSpy = jest.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(of(new Blob()));
    const stack = imageInfo({ tiled: false, urls: ['https://x/a.png', 'https://x/b.png'] });
    const loaded = await service.load(stack, 0);
    await service.plot('stale-desc-host', loaded, stack, 600, PlotType.NAPARI_IMAGE);
    expect(scaleBar()).toBeNull();
    expect(service.getMicronsPerPixel()).toBeNull();

    fetchMock.mockClear();
    await firstValueFrom(service.getHistogram$(0, 256));
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('histogram'))).toBe(false);

    getSpy.mockRestore();
    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('decodes a colour plane to BT.601 luminance, not to its red channel', () => {
    // Regression (NAPARI-SVC-4): an RGB composite (an H&E surface, or the composite overview a
    // channel falls back to) became the RED channel's relief, while the volume path used
    // luminance. A grey pixel must still decode to itself exactly.
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          drawImage: () => undefined,
          getImageData: () => ({
            data: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 100, 100, 100, 255, 255, 255, 255, 255]),
          }),
        }) as unknown as CanvasRenderingContext2D,
    );
    const decode = bitmapToLuminance({ width: 4, height: 1, close: () => undefined } as unknown as ImageBitmap);
    expect(Array.from(decode.data)).toEqual([76, 29, 100, 255]);
  });

  describe('the /tiles/info poll', () => {
    type Internals = { tileClient: { ensureDescriptor(info?: unknown): Promise<unknown> } };
    const ensure = () => (service as unknown as Internals).tileClient.ensureDescriptor();
    const PENDING = Symbol('pending');
    /** The poll's result if it settles within a few ticks, else PENDING. */
    const settled = (p: Promise<unknown>) =>
      Promise.race([p, new Promise((r) => setTimeout(() => r(PENDING), 50))]);
    const infoCalls = () =>
      (globalThis.fetch as jest.Mock).mock.calls.filter((c) => String(c[0]).includes('tiles/info'));
    const answer = (status: number, body?: unknown) =>
      Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve(body) });

    it('gives up at once on a status that is not "still caching"', async () => {
      // Regression (NAPARI-SVC-3): a 404 from a server without /tiles/info was polled like a
      // 202 for two minutes — and every serial caller then waited its own two minutes.
      (globalThis.fetch as jest.Mock).mockImplementation(() => answer(404));
      expect(await settled(ensure())).toBeNull();
      // Remembered for the scene: the next caller does not ask again.
      expect(await settled(ensure())).toBeNull();
      expect(infoCalls()).toHaveLength(1);
    });

    it('shares one poll between concurrent callers', async () => {
      let release!: () => void;
      (globalThis.fetch as jest.Mock).mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                ok: true,
                status: 200,
                json: () =>
                  Promise.resolve({
                    width: 8,
                    height: 8,
                    tileSize: 512,
                    levels: [{ res: 0, width: 8, height: 8 }],
                  }),
              });
          }),
      );
      const a = ensure();
      const b = ensure();
      await new Promise((r) => setTimeout(r, 0));
      expect(infoCalls()).toHaveLength(1);
      release();
      expect(await a).toEqual(await b);
      expect(await a).not.toBeNull();
    });

    it('stops polling when the scene is reset', async () => {
      // 202 forever: a cold source. A reset must end the poll rather than leave it running
      // (and its eventual answer landing) under the next scene.
      (globalThis.fetch as jest.Mock).mockImplementation(() => answer(202));
      const poll = ensure();
      await new Promise((r) => setTimeout(r, 0));
      service.reset();
      expect(await settled(poll)).toBeNull();
    });
  });

  it('computes a spatial contrast window once per (vector, lo, hi, log) (SPATIAL-12)', () => {
    const sort = jest.spyOn(spatialEncoding, 'contrastWindow');
    // The 2D markers' and the 3D cloud's encoders share the spatial session's window cache.
    const windows = (service as unknown as { spatial: { contrastWindows: ContrastWindowCache } }).spatial
      .contrastWindows;
    const lut: [number, number, number][] = [
      [0, 0, 0],
      [255, 255, 255],
    ];
    const s = {
      encodeSpatialContinuous: (v: Float32Array, view: SpatialViewState) =>
        encodeSpatialContinuous(v, view, lut, windows),
    };
    const encode3d = (v: Float32Array, view: SpatialViewState) => encodeSpatial3dContinuous(v, view, lut, windows);
    const vector = new Float32Array([1, 5, 2, 8, 3]);
    const view = { opacity: 1 } as SpatialViewState;
    s.encodeSpatialContinuous(vector, view);
    s.encodeSpatialContinuous(vector, { ...view, opacity: 0.5 }); // an opacity change: same window
    expect(sort).toHaveBeenCalledTimes(1);
    s.encodeSpatialContinuous(vector, { ...view, percentileClip: [0.05, 0.95] }); // a new clip
    s.encodeSpatialContinuous(new Float32Array(vector), view); // a new vector
    expect(sort).toHaveBeenCalledTimes(3);
    encode3d(vector, { ...view, logScale: true }); // log: a window of its own
    encode3d(vector, { ...view, logScale: true });
    expect(sort).toHaveBeenCalledTimes(4);
    sort.mockRestore();
  });

  it('rejects an aborted load with an AbortError and keeps the recorded image (CORE-11)', async () => {
    const first = await service.load(imageInfo(), 0);
    const ctl = new AbortController();
    ctl.abort();
    await expect(service.load({ ...imageInfo(), fileName: 'other.tif' }, 0, ctl.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect((service as unknown as { loaded: unknown }).loaded).toBe(first);
  });

  it('cache-busts the native /histogram request like the OSD backend (OSD-PLOTLY-15)', async () => {
    // Regression: napari's /histogram URL lacked the per-app-load `_=` token, so after a
    // reload the server's 24 h-cached answer was shown instead of the live one.
    (globalThis.fetch as jest.Mock).mockImplementation(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            bitDepth: 16,
            rangeMin: 0,
            rangeMax: 2,
            observedMin: 0,
            observedMax: 2,
            binWidth: 1,
            counts: [1, 2, 3],
          }),
      }),
    );
    type Internals = {
      tileClient: { fetchNativeHistogram(ch: number, bins: number, z: number, key: string): Promise<unknown> };
    };
    const h = await (service as unknown as Internals).tileClient.fetchNativeHistogram(1, 3, 0, 'k');
    expect(h).toMatchObject({ bins: [0, 1, 2], max: 3, bitDepth: 16 });
    const url = String((globalThis.fetch as jest.Mock).mock.calls.at(-1)[0]);
    expect(url).toContain('histogram?info=INFO&channel=1&z=0&bins=3');
    expect(url).toMatch(/&_=\d+$/);
  });

  it('reports the unclamped rect of the readback as the displayed source rect (#105 review)', () => {
    // A zoomed-out canvas over image coords -50..150: the readback includes the margins, so
    // the rect must too, or a consumer maps margin pixels onto the image.
    type Internals = { viewer: unknown; tools: { lastPixelsRect: unknown } };
    const internals = service as unknown as Internals;
    internals.viewer = { visibleWorldRect: () => ({ x: 0, y: 0, width: 1, height: 1 }) };
    internals.tools.lastPixelsRect = { x: -50, y: -50, width: 200, height: 200 };
    expect(service.getDisplayedSourceRect()).toEqual({ x: -50, y: -50, width: 200, height: 200 });
  });

  it('hands the pixel tools the readback as a packed frame, without per-pixel arrays (NAPARI-SVC-23)', () => {
    // A 2560×1440 readback: the old path built 3.7 M [r,g,b] arrays from it.
    const px = { width: 2560, height: 1440, channels: 4, data: new Uint8ClampedArray(2560 * 1440 * 4) };
    type Internals = {
      viewer: unknown;
      tools: { lastPixels: unknown; lastPixelsRect: unknown; cachedImageData(): CachedImageData | null };
    };
    const internals = service as unknown as Internals;
    internals.viewer = {};
    internals.tools.lastPixels = px;
    internals.tools.lastPixelsRect = { x: 10, y: 20, width: 1280, height: 2880 };
    const cached = internals.tools.cachedImageData()!;
    expect(isPackedFrame(cached.frames[0])).toBe(true);
    expect((cached.frames[0] as PackedFrame).data).toBe(px.data); // the readback itself, not a copy
    expect(cached).toMatchObject({ width: 2560, height: 1440, ratios: [0.5, 2], originX: 10, originY: 20 });
    expect(internals.tools.cachedImageData()).toBe(cached); // cached until the readback changes
  });

  it('reads the canvas back after a pan only while a pixel tool needs it', async () => {
    // Regression (NAPARI-SVC-26): every 2D camera change armed a full-canvas GPU readback,
    // pixel tool or not; the only always-needed output, viewportChange$, needs just the rect.
    const div = document.createElement('div');
    div.id = 'lazy-readback-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('lazy-readback-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
    const { camera } = (service as unknown as { viewer: Viewer }).viewer;
    const pan = () => {
      camera.center = [camera.center[0] + 1, camera.center[1]];
    };
    const settle = () => new Promise((r) => setTimeout(r, 300));
    await settle();
    const readback = jest.spyOn(Viewer.prototype, 'readDisplayedPixels');
    const viewports: unknown[] = [];
    const sub = service
      .getIntensitySampling()
      .getViewportChange$()
      .subscribe((r) => viewports.push(r));

    pan();
    await settle();
    expect(readback).not.toHaveBeenCalled();
    expect(viewports).toHaveLength(1);

    service.setWandMode(true);
    await settle();
    readback.mockClear();
    pan();
    await settle();
    expect(readback).toHaveBeenCalledTimes(1);

    service.setWandMode(false);
    readback.mockClear();
    pan();
    await settle();
    expect(readback).not.toHaveBeenCalled();

    sub.unsubscribe();
    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('keeps the per-pointermove work outside the Angular zone, and its output inside', async () => {
    // Regression (NAPARI-SVC-25): napari-js's render loop, every pointermove over the plot and
    // every readback timer ran inside the zone, so each one triggered app-wide change detection.
    // (Native async/await drops the zone across awaits under Jest, so what is checked here is
    // WHERE the service asks to run things, not the ambient zone.)
    const zone = TestBed.inject(NgZone);
    let outsideDepth = 0;
    const outside = jest.spyOn(zone, 'runOutsideAngular').mockImplementation((fn) => {
      outsideDepth++;
      try {
        return fn();
      } finally {
        outsideDepth--;
      }
    });
    const registeredOutside: Record<string, boolean> = {};
    const add = HTMLElement.prototype.addEventListener;
    jest.spyOn(HTMLElement.prototype, 'addEventListener').mockImplementation(function (
      this: HTMLElement,
      type: string,
      ...rest: unknown[]
    ) {
      if (this.id === 'zone-host') registeredOutside[type] = outsideDepth > 0;
      return (add as (...a: unknown[]) => void).call(this, type, ...rest);
    });
    const div = document.createElement('div');
    div.id = 'zone-host';
    document.body.appendChild(div);
    dataset$.next(spatialDataset());
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('zone-host', loaded, imageInfo(), 600, PlotType.SPATIAL_OMICS);
    // The viewer (so its rAF loop and canvas listeners) and the hover listeners: outside.
    expect(outside.mock.results.some((r) => r.value instanceof Viewer)).toBe(true);
    expect(registeredOutside['pointermove']).toBe(true);
    await new Promise((r) => setTimeout(r, 300));

    // A pan reported from outside the zone still reaches subscribers inside it.
    const listeners: Array<() => void> = [];
    const internals = service as unknown as {
      viewer: { camera: { changed: { connect(l: () => void): () => void } } };
      tools: { install2dInteraction(v: unknown, h: HTMLElement): void };
    };
    internals.viewer.camera.changed.connect = (l) => {
      listeners.push(l);
      return () => undefined;
    };
    internals.tools.install2dInteraction(internals.viewer, div);
    const emittedInZone: boolean[] = [];
    const sub = service
      .getIntensitySampling()
      .getViewportChange$()
      .subscribe(() => emittedInZone.push(NgZone.isInAngularZone()));
    listeners.forEach((l) => l());
    await new Promise((r) => setTimeout(r, 300));
    expect(emittedInZone).toEqual([true]);

    sub.unsubscribe();
    service.unsubscribe();
    document.body.removeChild(div);
  });

  describe('PNG export', () => {
    async function mounted() {
      const div = document.createElement('div');
      div.id = 'png-host';
      document.body.appendChild(div);
      const loaded = await service.load(imageInfo(), 0);
      await service.plot('png-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
      return () => {
        service.unsubscribe();
        document.body.removeChild(div);
      };
    }
    const settle = () => new Promise((r) => setTimeout(r, 0));

    it('saves the screenshot through file-saver', async () => {
      // Regression (NAPARI-SVC-30): the object URL was revoked synchronously after a.click(),
      // which some browsers treat as cancelling the download.
      const done = await mounted();
      (saveAs as unknown as jest.Mock).mockClear();
      service.downloadImage();
      await settle();
      expect(saveAs).toHaveBeenCalledWith(expect.any(Blob), 'napari-js.png');
      done();
    });

    it('reports a failed screenshot instead of leaving an unhandled rejection', async () => {
      const done = await mounted();
      jest.spyOn(Viewer.prototype, 'screenshot').mockRejectedValue(new Error('device lost'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      service.downloadImage();
      await settle();
      expect(warn).toHaveBeenCalledWith('[napari-js] PNG export failed', expect.any(Error));
      done();
    });
  });

  it('plot() returns false when the target element is missing', async () => {
    const loaded = await service.load(imageInfo(), 0);
    expect(await service.plot('nope', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE)).toBe(false);
  });

  describe('image tiles on the loading badge', () => {
    type Internals = {
      badge: { attach(host: HTMLElement): void; readonly text: string; begin(source: 'Image'): () => void };
      lifetime: AbortController;
      tileClient: {
        tiledSource(
          desc: unknown,
          channel: number | undefined,
          channels: 1 | 4,
          scene: AbortSignal,
          onTile: () => () => void,
        ): { fetchTile(key: { level: number; col: number; row: number; z: number }): Promise<unknown> };
      };
    };
    /** The image layer's source as a render builds it: its tiles count on the badge. */
    const tiledSource = (scene: AbortSignal) =>
      internals.tileClient.tiledSource(desc, undefined, 4, scene, () => internals.badge.begin('Image'));
    const desc = { width: 64, height: 48, tileSize: 512, levels: [{ res: 0, width: 64, height: 48 }] };
    const key = { level: 0, col: 0, row: 0, z: 0 };
    let release: () => void;
    let internals: Internals;

    beforeEach(() => {
      internals = service as unknown as Internals;
      internals.badge.attach(document.createElement('div'));
      // Hold the tile's response until the test releases it.
      (globalThis.fetch as jest.Mock).mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
          }),
      );
    });

    it('says the image is reloading while a tile is in flight, and stops once it lands', async () => {
      const tile = tiledSource(internals.lifetime.signal).fetchTile(key);
      await Promise.resolve();
      expect(internals.badge.text).toBe('Image reloading…');
      release();
      await tile;
      expect(internals.badge.text).toBe('');
    });

    it("a tile that lands after a reset leaves the new scene's count alone", async () => {
      const stale = tiledSource(internals.lifetime.signal).fetchTile(key);
      await Promise.resolve();
      const releaseStale = release;
      service.reset();
      internals.badge.attach(document.createElement('div'));
      const fresh = tiledSource(internals.lifetime.signal).fetchTile(key);
      await Promise.resolve();
      releaseStale();
      await stale;
      expect(internals.badge.text).toBe('Image reloading…');
      release();
      await fresh;
      expect(internals.badge.text).toBe('');
    });

    it("a disposed source's request after a reset never counts toward the new scene", async () => {
      const disposed = tiledSource(internals.lifetime.signal);
      service.reset();
      internals.badge.attach(document.createElement('div'));
      const late = disposed.fetchTile(key);
      await Promise.resolve();
      expect(internals.badge.text).toBe('');
      release();
      await late;
      const fresh = tiledSource(internals.lifetime.signal).fetchTile(key);
      await Promise.resolve();
      expect(internals.badge.text).toBe('Image reloading…');
      release();
      await fresh;
      expect(internals.badge.text).toBe('');
    });

    it('a plot superseded while its descriptor is in flight builds no source for the new scene', async () => {
      const div = document.createElement('div');
      div.id = 'superseded-host';
      document.body.appendChild(div);
      // The first /tiles/info is held; the newer plot's answers at once.
      let releaseInfo!: () => void;
      let infoCalls = 0;
      const descriptor = { ...desc, z: 1, channels: 1, realLevels: 1 };
      (globalThis.fetch as jest.Mock).mockImplementation((url: string) => {
        if (url.includes('tiles/info')) {
          const answer = { ok: true, status: 200, json: () => Promise.resolve(descriptor) };
          if (infoCalls++ === 0)
            return new Promise((resolve) => {
              releaseInfo = () => resolve(answer);
            });
          return Promise.resolve(answer);
        }
        return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
      });
      const built = jest.spyOn(internals.tileClient, 'tiledSource');

      const loaded = await service.load(imageInfo(), 0);
      const old = service.plot('superseded-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
      while (infoCalls === 0) await new Promise((r) => setTimeout(r, 0));
      expect(await service.plot('superseded-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE)).toBe(true);
      const scene = internals.lifetime.signal;
      // The view's sources are built with the render's scene; whole-slice reads (the navigator
      // overview, the histogram samples) build their own without one.
      const viewSources = () => built.mock.calls.filter((c) => c[3] !== undefined);
      const builtByNew = viewSources().length;
      expect(builtByNew).toBeGreaterThan(0);
      expect(viewSources().every((c) => c[3] === scene)).toBe(true);

      releaseInfo();
      await old;
      expect(viewSources().length).toBe(builtByNew);
      expect(internals.badge.text).toBe('');
      service.unsubscribe();
      document.body.removeChild(div);
    });
  });

  it('volume display state drives the layer contrast window + gamma from the store', async () => {
    // Capture the volume layer the Viewer hands back so we can assert what the
    // display-state subscription writes onto it (regression: min/max/gamma must reach the volume).
    const addVolume = jest.spyOn(
      Viewer.prototype as unknown as { addVolume: (...a: unknown[]) => unknown },
      'addVolume',
    );

    const div = document.createElement('div');
    div.id = 'vol-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('vol-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    expect(ok).toBe(true);
    expect(service.getSurface3dControls()).not.toBeNull();

    const volLayer = addVolume.mock.results[0].value as {
      contrastLimits: [number, number];
      gamma: number;
      invert: boolean;
      colormap: Colormap;
    };

    // The histogram pane's window (min/max) + gamma now reach the 3D volume layer.
    store.setChannelStates([
      { index: 0, name: 'v', color: '#00ff00', min: 20, max: 200, gamma: 2, visible: true } as IChannelState,
    ]);
    expect(volLayer.contrastLimits).toEqual([20, 200]);
    // The store's gamma is the ImageJ exponent (t^(1/γ), as OSD draws it); napari-js applies
    // t^γ, so the layer gets the reciprocal (NAPARI-BOUNDARY-2).
    expect(volLayer.gamma).toBe(0.5);
    // Channel colour tints the volume (no explicit colormap selected) — regression.
    expect(volLayer.colormap.name).toContain('00ff00');

    // Invert is the layer's own `invert`, applied before gamma as on the 2D image — not a
    // reversed colormap, which applies it after gamma and so draws a different ramp once γ ≠ 1
    // (NAPARI-SVC-18).
    store.setInvert(true);
    expect(volLayer.invert).toBe(true);
    expect(volLayer.colormap.name).not.toContain('reversed');
    const drawn = (v: number) =>
      mapScalar(v, {
        climLo: 20,
        climHi: 200,
        gamma: volLayer.gamma,
        invert: volLayer.invert,
        colormap: volLayer.colormap,
      });
    // A quarter into the window: inverted to 0.75, then γ (0.5) → √0.75 of the tint's green.
    expect(drawn(65)[1]).toBeCloseTo(Math.sqrt(0.75), 5);
    store.setInvert(false);
    expect(volLayer.invert).toBe(false);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('mounts a napari-js height-field surface; min/max reshapes it, colour edits update it', async () => {
    const addSurface = jest.spyOn(
      Viewer.prototype as unknown as { addSurface: (...a: unknown[]) => unknown },
      'addSurface',
    );
    const latest = () =>
      addSurface.mock.results[addSurface.mock.results.length - 1].value as {
        contrastLimits: [number, number];
        gamma: number;
        invert: boolean;
        colormap: { name: string };
      };

    const div = document.createElement('div');
    div.id = 'surf-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('surf-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);
    expect(ok).toBe(true);
    expect(addSurface).toHaveBeenCalled();
    // addSurface(vertices, faces, values, opts) with real typed-array mesh geometry (heightField).
    const [vertices, faces, values] = addSurface.mock.calls[0] as [Float32Array, Uint32Array, Float32Array];
    expect(vertices).toBeInstanceOf(Float32Array);
    expect(faces).toBeInstanceOf(Uint32Array);
    expect(values).toBeInstanceOf(Float32Array);
    expect(service.getSurface3dControls()).not.toBeNull();

    // Changing min/max REBUILDS the mesh (a pixel's height = its intensity within [min,max]); the
    // new layer carries the window + gamma + channel-colour colormap.
    const beforeWindow = addSurface.mock.calls.length;
    store.setChannelStates([
      { index: 0, name: 's', color: '#00ff00', min: 30, max: 210, gamma: 1.5, visible: true } as IChannelState,
    ]);
    expect(addSurface.mock.calls.length).toBeGreaterThan(beforeWindow); // geometry rebuilt
    expect(latest().contrastLimits).toEqual([30, 210]);
    expect(latest().gamma).toBeCloseTo(1 / 1.5, 10); // ImageJ γ → napari-js γ
    expect(latest().colormap.name).toContain('00ff00');

    // A colour-only edit (invert) updates the existing layer's colormap in place — NO rebuild.
    const beforeInvert = addSurface.mock.calls.length;
    store.setInvert(true);
    expect(addSurface.mock.calls.length).toBe(beforeInvert);
    // The layer's own invert (before gamma), not a reversed colormap (NAPARI-SVC-18).
    expect(latest().invert).toBe(true);
    expect(latest().colormap.name).not.toContain('reversed');

    // The stack slider re-slices: picking another z rebuilds the surface (from the pre-loaded cache).
    service.setZIndex(1);
    await Promise.resolve();
    expect(addSurface.mock.calls.length).toBeGreaterThan(beforeInvert);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('keeps the orbit pose across a surface rebuild (fit3d: once frames only the first)', async () => {
    const addSurface = jest.spyOn(Viewer.prototype, 'addSurface');
    const div = document.createElement('div');
    div.id = 'surf-pose-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('surf-pose-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);
    const viewer = (service as unknown as { viewer: Viewer }).viewer;
    const cam = viewer.camera3d;
    // The first build framed: napari-js fits the orbit camera to the mesh bounds.
    const [vw, vh] = viewer.viewportSize();
    const framed = framingFor(addSurface.mock.results[0].value.bounds(), { fov: cam.fov, aspect: vw / vh });
    expect(cam.target).toEqual(framed.target);
    expect(cam.distance).toBeCloseTo(framed.distance, 10);

    cam.target = [7, 8, 9];
    cam.distance = 42;
    store.setChannelStates([
      { index: 0, name: 's', color: '#00ff00', min: 30, max: 210, gamma: 1, visible: true } as IChannelState,
    ]);
    service.setZIndex(1);
    await Promise.resolve();
    expect(cam.target).toEqual([7, 8, 9]);
    expect(cam.distance).toBe(42);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('gives each 3D rotation tool its own drag mode, kept by a re-plot and reset with the plot type', async () => {
    const div = document.createElement('div');
    div.id = 'drag-mode-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    const plot = () => service.plot('drag-mode-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    const mode = () => (service as unknown as { viewer: Viewer }).viewer.camera3d.dragMode;
    await plot();
    expect(mode()).toBe('rotate');
    for (const [tool, expected] of [
      ['pan', 'pan'],
      ['zoom', 'zoom'],
      ['turntable', 'rotate'],
      ['orbit', 'orbit'],
    ]) {
      service.getSurface3dControls()?.setSurfaceDragMode(tool);
      expect(mode()).toBe(expected);
    }
    await plot(); // another resolution: a new viewer, the same tool selected
    expect(mode()).toBe('orbit');
    service.setPlotType(PlotType.NAPARI_VOLUME); // the toolbar goes back to the turntable
    await plot();
    expect(mode()).toBe('rotate');
    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('re-frames the 3D camera on every 3D layer through napari-js', async () => {
    const fit = jest.spyOn(Viewer.prototype, 'fitToLayers');
    const div = document.createElement('div');
    div.id = 'reset-cam-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    for (const type of [PlotType.NAPARI_SURFACE, PlotType.NAPARI_VOLUME, PlotType.NAPARI_SCATTER3D]) {
      await service.plot('reset-cam-host', loaded, imageInfo(), 600, type);
      fit.mockClear();
      service.getSurface3dControls()?.resetSurfaceCamera();
      expect(fit).toHaveBeenCalledTimes(1);
    }
    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('a superseded surface preload neither caches its planes nor ends the progress bar', async () => {
    // Regression (NAPARI-SVC-8): a channel switch starts a second preload while the first is
    // in flight. The first one's late planes (the OLD band) landed in the cache the second had
    // just cleared, and whichever finished first hid the progress bar.
    type Plane = { data: Uint8Array; width: number; height: number };
    type Scene = {
      planes: Map<number, Plane>;
      preloadPlanes(): Promise<void>;
      fetchPlane(z: number, maxGrid: number): Promise<Plane>;
    };
    const scene = () => (service as unknown as { scene: Scene }).scene;
    const div = document.createElement('div');
    div.id = 'surf-preload-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('surf-preload-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);

    const held: Array<(p: Plane) => void> = [];
    const internals = scene();
    jest
      .spyOn(internals, 'fetchPlane')
      .mockImplementation(() => new Promise<Plane>((resolve) => held.push(resolve)));
    const plane = (v: number): Plane => ({ data: new Uint8Array([v]), width: 1, height: 1 });
    const loading = jest.fn();
    const sub = service.isStackLoading().subscribe(loading);

    const old = internals.preloadPlanes();
    await Promise.resolve();
    const oldFetches = held.splice(0);
    const fresh = internals.preloadPlanes();
    await Promise.resolve();
    const freshFetches = held.splice(0);

    oldFetches.forEach((r) => r(plane(1)));
    await old;
    expect([...internals.planes.values()].some((p) => p.data[0] === 1)).toBe(false);
    expect(loading).toHaveBeenLastCalledWith(true);

    freshFetches.forEach((r) => r(plane(2)));
    await fresh;
    expect([...internals.planes.values()].map((p) => p.data[0])).toEqual([2, 2]);
    expect(loading).toHaveBeenLastCalledWith(false);

    sub.unsubscribe();
    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('mounts a 3D axes gizmo for the napari surface and toggles it via Surface-3D controls', async () => {
    const addAxes = jest.spyOn(
      Viewer.prototype as unknown as { addAxes: (...a: unknown[]) => unknown },
      'addAxes',
    );
    const div = document.createElement('div');
    div.id = 'surf-axes-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    await service.plot('surf-axes-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);
    expect(addAxes).toHaveBeenCalled();
    const axes = addAxes.mock.results[0].value as { visible: boolean };

    // The X/Y/Z text (napari-js's AxesLabelsOverlay) is drawn in the plot host and follows the toggle.
    const labels = (): HTMLElement[] =>
      Array.from(div.querySelectorAll('span')).filter((el) => /^[XYZ] · /.test(el.textContent ?? ''));
    expect(labels()).toHaveLength(3);
    expect(labels().some((el) => el.style.display !== 'none')).toBe(true);

    const ctrls = service.getSurface3dControls();
    expect(ctrls?.axesVisible?.()).toBe(true);
    ctrls?.setAxesVisible?.(false);
    expect(axes.visible).toBe(false);
    expect(labels().every((el) => el.style.display === 'none')).toBe(true);

    service.unsubscribe();
    expect(labels()).toHaveLength(0);
    document.body.removeChild(div);
  });

  it('toggles the surface wireframe via Surface-3D controls', async () => {
    const addSurface = jest.spyOn(
      Viewer.prototype as unknown as { addSurface: (...a: unknown[]) => unknown },
      'addSurface',
    );
    const div = document.createElement('div');
    div.id = 'surf-wire-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    await service.plot('surf-wire-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);
    const layer = addSurface.mock.results[addSurface.mock.results.length - 1].value as {
      wireframe: boolean;
    };

    const ctrls = service.getSurface3dControls();
    expect(ctrls?.wireframe?.()).toBe(false);
    ctrls?.setWireframe?.(true);
    expect(layer.wireframe).toBe(true); // live layer property, no rebuild
    expect(ctrls?.wireframe?.()).toBe(true);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('sources the surface by stitching the whole slice from the pyramid (resolution scales)', async () => {
    const div = document.createElement('div');
    div.id = 'surf-src-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    await service.plot('surf-src-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);

    // With a /tiles/info descriptor, the surface stitches the slice from the pyramid (/tile) at a
    // budget driven by the decimate factor — so its resolution can scale (unlike a fixed thumbnail),
    // and it covers the whole slice rather than a corner.
    const fetchMock = globalThis.fetch as jest.Mock;
    const fetchedUrls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(fetchedUrls.some((u) => u.includes('tiles/info'))).toBe(true);
    expect(fetchedUrls.some((u) => u.includes('/tile?'))).toBe(true);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('mounts a 2D scatter of region centroids via addPoints', async () => {
    jest
      .spyOn(regionStore, 'getRegions')
      .mockReturnValue([{ bounds: { x: 10, y: 20, width: 4, height: 6 } }] as never);
    const addPoints = jest.spyOn(
      Viewer.prototype as unknown as { addPoints: (...a: unknown[]) => unknown },
      'addPoints',
    );
    const div = document.createElement('div');
    div.id = 'scatter2d-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('scatter2d-host', loaded, imageInfo(), 600, PlotType.NAPARI_SCATTER);
    expect(ok).toBe(true);
    expect(addPoints).toHaveBeenCalled();
    // The rectangle centroid (10+2, 20+3) is scattered as a point.
    expect(Array.from(addPoints.mock.calls[0][0] as Float32Array)).toEqual([12, 23]);

    // REGRESSION: this mode plots REGION centroids, so without the region overlay
    // there is no way to produce a point at all. The toolbar gates its region
    // buttons on 2D-vs-3D, not on plot type, so they showed and did nothing.
    const overlay = service.getRegionOverlay();
    expect(overlay).not.toBeNull();
    expect(() => overlay?.setMode('drawrect')).not.toThrow();

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('keeps the region-centroid points after a slice change on the stitched path', async () => {
    // Regression (NAPARI-SVC-7): without a descriptor a slice change re-renders the image, and
    // the render clears the layer list — the points went with it and nothing re-added them.
    jest
      .spyOn(regionStore, 'getRegions')
      .mockReturnValue([{ bounds: { x: 10, y: 20, width: 4, height: 6 } }] as never);
    // No /tiles/info on this server → the stitched (single-level) path.
    (globalThis.fetch as jest.Mock).mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('tiles/info')
          ? { ok: false, status: 404 }
          : { ok: true, status: 200, blob: () => Promise.resolve(new Blob()) },
      ),
    );
    const div = document.createElement('div');
    div.id = 'scatter2d-stitch-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('scatter2d-stitch-host', loaded, imageInfo(), 600, PlotType.NAPARI_SCATTER);
    const points = () =>
      (
        service as unknown as {
          viewer: { layers: { items: readonly { faceColor?: unknown }[] } };
        }
      ).viewer.layers.items.filter((l) => l.faceColor !== undefined);
    expect(points()).toHaveLength(1);

    service.setZIndex(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(points()).toHaveLength(1);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it("hands napari-js the reciprocal of the store's (ImageJ) gamma on the 2D image", async () => {
    // Regression (NAPARI-BOUNDARY-2): OSD draws t^(1/γ) and napari-js t^γ, and the same slider
    // value went to both — so γ = 2 brightened the image under OSD and darkened it here.
    const render = jest.spyOn(MultiChannelImageView.prototype, 'render');
    const update = jest.spyOn(MultiChannelImageView.prototype, 'updateChannel');
    store.setChannelStates([
      { index: 0, name: 'g', color: '#ffffff', min: 0, max: 255, gamma: 2, visible: true },
    ] as IChannelState[]);
    const div = document.createElement('div');
    div.id = 'gamma-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('gamma-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
    expect((render.mock.calls.at(-1)![1] as unknown as { gamma: number }[])[0].gamma).toBe(0.5);

    store.setChannelStates([
      { index: 0, name: 'g', color: '#ffffff', min: 0, max: 255, gamma: 4, visible: true },
    ] as IChannelState[]);
    expect((update.mock.calls.at(-1) as unknown as [number, { gamma: number }])[1].gamma).toBe(0.25);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it("composites the navigator thumbnail in the user's channel tints and visibility", async () => {
    // Regression (NAPARI-SVC-12): the thumbnail used the server's default channel colours, so a
    // recoloured or hidden channel still showed in its default colour.
    (globalThis.fetch as jest.Mock).mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('tiles/info')
          ? {
              ok: true,
              status: 200,
              json: () =>
                Promise.resolve({
                  width: 64,
                  height: 48,
                  tileSize: 512,
                  z: 1,
                  channels: 2,
                  multichannel: true,
                  realLevels: 1,
                  channelInfo: [{ color: '#ff0000' }, { color: '#00ff00' }],
                  levels: [{ res: 0, width: 64, height: 48 }],
                }),
            }
          : { ok: true, status: 200, blob: () => Promise.resolve(new Blob()) },
      ),
    );
    // Record what the composite tints each channel with.
    const fills: string[] = [];
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          drawImage: () => undefined,
          clearRect: () => undefined,
          fillRect: () => undefined,
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4),
          }),
          createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: () => undefined,
          set fillStyle(v: string) {
            fills.push(v);
          },
          globalCompositeOperation: 'source-over',
        }) as unknown as CanvasRenderingContext2D,
    );
    store.setChannelStates([
      { index: 0, name: 'a', color: '#0000ff', min: 0, max: 255, gamma: 1, visible: true },
      { index: 1, name: 'b', color: '#00ff00', min: 0, max: 255, gamma: 1, visible: false },
    ] as IChannelState[]);
    const div = document.createElement('div');
    div.id = 'nav-tint-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('nav-tint-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
    await new Promise((r) => setTimeout(r, 0));
    expect(fills.filter((f) => f !== '#000')).toEqual(['#0000ff']);

    // A recolour reaches the thumbnail without a re-plot (and without re-fetching).
    fills.length = 0;
    const fetches = (globalThis.fetch as jest.Mock).mock.calls.length;
    store.setChannelStates([
      { index: 0, name: 'a', color: '#ff00ff', min: 0, max: 255, gamma: 1, visible: true },
      { index: 1, name: 'b', color: '#00ff00', min: 0, max: 255, gamma: 1, visible: true },
    ] as IChannelState[]);
    expect(fills.filter((f) => f !== '#000')).toEqual(['#ff00ff', '#00ff00']);
    expect((globalThis.fetch as jest.Mock).mock.calls.length).toBe(fetches);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('puts the overview navigator in the plot host, shown and hidden by the view option', async () => {
    const div = document.createElement('div');
    div.id = 'nav-host';
    Object.defineProperty(div, 'clientWidth', { value: 1000 }); // the box is sized from the host
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('nav-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
    const box = div.querySelector('.napari-navigator') as HTMLElement;
    expect(box.style.display).toBe('block');
    service.getOsdViewOptions()!.setNavigatorVisible(false);
    expect(box.style.display).toBe('none');
    service.getOsdViewOptions()!.setNavigatorVisible(true);
    expect(box.style.display).toBe('block');

    service.unsubscribe();
    expect(div.querySelector('.napari-navigator')).toBeNull();
    document.body.removeChild(div);
  });

  it('drives the orbit camera from the zoom buttons in a 3D scene', async () => {
    // Regression (NAPARI-SVC-13): zoomIn/zoomOut only ever set the 2D camera's zoom, which
    // changes nothing visible at ndisplay 3 — yet +/- and the buttons are bound for every type.
    const div = document.createElement('div');
    div.id = 'zoom-3d-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('zoom-3d-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    const viewer = (service as unknown as { viewer: Viewer }).viewer;
    expect(viewer.dims.ndisplay).toBe(3); // addVolume switched the viewer to 3D
    const zoomBy = jest.spyOn(viewer.camera3d, 'zoomBy');

    service.zoomIn();
    service.zoomOut();
    // zoomBy scales the orbit DISTANCE, so zooming in shrinks it.
    expect(zoomBy.mock.calls.map((c) => c[0])).toEqual([1 / 1.3, 1.3]);
    expect(viewer.camera.zoom).toBe(1);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it("keeps the newest slice's histogram sample when an older fetch lands late", async () => {
    // Regression (NAPARI-SVC-10): every tiled slice change fired a sample refresh with no
    // token, so a slower request for an older slice overwrote the newer one's samples.
    type Plane = { data: Uint8Array; width: number; height: number };
    const tileClient = (
      service as unknown as {
        tileClient: { fetchChannelData(info: unknown, z: number, ch?: number, budget?: number): Promise<Plane> };
      }
    ).tileClient;
    // The image scene reads only the tile client and the image from its context here.
    const internals = new Image2dScene({ tiles: tileClient, info: () => undefined } as unknown as SceneContext);
    internals.imageMode = 'multichannel';
    const held = new Map<number, Array<(p: Plane) => void>>();
    jest.spyOn(tileClient, 'fetchChannelData').mockImplementation(
      (_info, z) =>
        new Promise<Plane>((resolve) => {
          held.set(z, [...(held.get(z) ?? []), resolve]);
        }),
    );
    const plane = (v: number): Plane => ({ data: new Uint8Array([v]), width: 1, height: 1 });
    const desc = { channels: 2 };

    const older = internals.refreshHistogramSamples(0, desc);
    const newer = internals.refreshHistogramSamples(1, desc);
    await Promise.resolve();
    // Both channels of a slice are fetched together, not one after the other.
    expect(held.get(1)).toHaveLength(2);
    held.get(1)!.forEach((r) => r(plane(1)));
    await newer;
    held.get(0)?.forEach((r) => r(plane(0)));
    await older;
    expect([...internals.histSamples.values()].map((d) => d[0])).toEqual([1, 1]);
  });

  it('a slice change in a 3D scene never renders the 2D image into it', async () => {
    // Regression (NAPARI-SVC-9): setZIndex chose its branch by whichever layer handle was
    // non-null, so a 3D scatter, or a surface whose mesh was not built yet, fell through to
    // the 2D render — tiles fetched and 2D layers built into the 3D viewer.
    const render = jest.spyOn(Image2dScene.prototype, 'render');
    const div = document.createElement('div');
    div.id = 'z-3d-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);

    await service.plot('z-3d-host', loaded, imageInfo(), 600, PlotType.NAPARI_SCATTER3D);
    service.setZIndex(1);
    await Promise.resolve();
    expect(render).not.toHaveBeenCalled();

    await service.plot('z-3d-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);
    // As during the preload, or after a first build that failed.
    (service as unknown as { scene: { layer: unknown } }).scene.layer = null;
    service.setZIndex(0);
    await Promise.resolve();
    expect(render).not.toHaveBeenCalled();
    expect(loaded.z).toBe(0);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  describe('a volume on a bright background', () => {
    /** Plot `type` with every assembled volume replaced by a box of `inside` in `outside`. */
    const plotBox = async (type: PlotType, outside: number | ((i: number) => number), inside: number) => {
      const [width, height, depth] = [12, 12, 12];
      const data = new Uint8Array(width * height * depth).map((_, i) =>
        typeof outside === 'number' ? outside : outside(i),
      );
      for (let z = 3; z < 9; z++) {
        for (let y = 3; y < 9; y++) for (let x = 3; x < 9; x++) data[(z * height + y) * width + x] = inside;
      }
      const tiles = (service as unknown as { tileClient: NapariTileClient }).tileClient;
      jest.spyOn(tiles, 'assembleVolume').mockResolvedValue({ data, width, height, depth });
      const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
      addVolume.mockClear();
      const div = document.createElement('div');
      div.id = 'bright-host';
      document.body.appendChild(div);
      const loaded = await service.load(imageInfo(), 0);
      await service.plot('bright-host', loaded, imageInfo(), 600, type);
      return { data, drawn: addVolume.mock.calls[0][0] as Uint8Array, layer: addVolume.mock.results[0].value };
    };
    const centre = (6 * 12 + 6) * 12 + 6;
    const channel = (min: number, max: number) =>
      ({ index: 0, name: 'v', color: '#ffffff', min, max, gamma: 1, visible: true }) as IChannelState;

    afterEach(() => {
      service.unsubscribe();
      document.getElementById('bright-host')?.remove();
    });

    it.each([PlotType.NAPARI_VOLUME, PlotType.NAPARI_ISOSURFACE])(
      'is drawn from its negative, so the background is empty (%s)',
      async (type) => {
        const { data, drawn } = await plotBox(type, 255, 60);
        expect([drawn[0], drawn[centre]]).toEqual([0, 195]);
        expect([data[0], data[centre]]).toEqual([255, 60]);
      },
    );

    it.each<[string, (i: number) => number]>([
      ['light grey', () => 225],
      ['noisy', (i) => 225 + (((i * 7919) >>> 3) % 20)],
    ])('a %s background is empty too: rays through it alone are at 0', async (_, outside) => {
      const { data, drawn, layer } = await plotBox(PlotType.NAPARI_VOLUME, outside, 90);
      store.setChannelStates([channel(0, 255)]);
      expect(layer.contrastLimits).toEqual([0, 255]);
      // The brightest voxel along z, as the MIP picks it: the shader drops a ray only at 0.
      const mip = (x: number, y: number) =>
        Math.max(...Array.from({ length: 12 }, (_v, z) => drawn[(z * 12 + y) * 12 + x]));
      for (let y = 0; y < 12; y++) {
        for (let x = 0; x < 12; x++) {
          expect(mip(x, y)).toBe(x >= 3 && x < 9 && y >= 3 && y < 9 ? 165 : 0);
        }
      }
      // The histogram and the sections still read the image, noise included.
      const scene = (service as unknown as { scene: VolumeScene }).scene;
      expect(scene.volumeVoxels()!.channels.get(0)).toBe(data);
      expect(data[0]).toBe(outside(0));
    });

    it("keeps the window, the iso range, the histogram and the sections in the image's values", async () => {
      const { data, layer } = await plotBox(PlotType.NAPARI_VOLUME, 255, 60);
      store.setChannelStates([channel(20, 240)]);
      expect(layer.contrastLimits).toEqual([15, 235]);
      const scene = (service as unknown as { scene: VolumeScene }).scene;
      expect(scene.volumeVoxels()!.channels.get(0)).toBe(data);
      const counts = scene.histogram(0, 256)!.counts;
      expect([counts[60], counts[195], counts[255]]).toEqual([216, 0, 12 ** 3 - 216]);
      service.getIsosurfaceControls()!.setIsoRange(50, 200);
      expect(layer.contrastLimits).toEqual([55, 205]);
      // The user's setting is left alone.
      expect(store.currentInvert()).toBe(false);
    });

    it('a dark background is drawn as it is', async () => {
      const { data, drawn, layer } = await plotBox(PlotType.NAPARI_VOLUME, 0, 200);
      expect(drawn).toBe(data);
      store.setChannelStates([channel(20, 240)]);
      expect(layer.contrastLimits).toEqual([20, 240]);
    });
  });

  it('mounts a 3D scatter voxel cloud via addPoints3D', async () => {
    const addPoints3d = jest.spyOn(
      Viewer.prototype as unknown as { addPoints3D: (...a: unknown[]) => unknown },
      'addPoints3D',
    );
    const div = document.createElement('div');
    div.id = 'scatter3d-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('scatter3d-host', loaded, imageInfo(), 600, PlotType.NAPARI_SCATTER3D);
    expect(ok).toBe(true);
    expect(addPoints3d).toHaveBeenCalled();
    // addPoints3D(positions, values) with N×3 positions and N values.
    const [pos, val] = addPoints3d.mock.calls[0] as [Float32Array, Float32Array];
    expect(pos).toBeInstanceOf(Float32Array);
    expect(val).toBeInstanceOf(Float32Array);
    expect(pos.length).toBe(val.length * 3);
    // A 3D scatter exposes the Surface-3D orbit/reset controls.
    expect(service.getSurface3dControls()).not.toBeNull();
    // Invert reaches the cloud as the layer's own invert, not as a reversed colormap.
    const cloud = addPoints3d.mock.results[0].value as { invert: boolean; colormap: { name: string } };
    store.setInvert(true);
    expect(cloud.invert).toBe(true);
    expect(cloud.colormap.name).not.toContain('reversed');

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('decimates the surface mesh by the resolution scale', async () => {
    // A large source so the grid caps (¼ = 220, ⅛ = 110) actually downscale it and differ.
    (globalThis.fetch as jest.Mock).mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('tiles/info')
          ? {
              ok: true,
              status: 200,
              json: () =>
                Promise.resolve({
                  width: 1024,
                  height: 768,
                  tileSize: 1024,
                  z: 1,
                  channels: 1,
                  realLevels: 1,
                  levels: [{ res: 0, width: 1024, height: 768 }],
                }),
            }
          : { ok: true, status: 200, blob: () => Promise.resolve(new Blob()) },
      ),
    );
    (globalThis as { createImageBitmap: unknown }).createImageBitmap = jest
      .fn()
      .mockResolvedValue({ width: 1024, height: 768, close: () => undefined });
    const addSurface = jest.spyOn(
      Viewer.prototype as unknown as { addSurface: (...a: unknown[]) => unknown },
      'addSurface',
    );
    const div = document.createElement('div');
    div.id = 'surf-decimate-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);

    // Default load is ¼; a coarser factor → fewer polygons.
    expect(service.getResolutionScale()).toBe(4);
    await service.plot('surf-decimate-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);
    const defaultVerts = (addSurface.mock.calls[0][0] as Float32Array).length;

    service.setResolutionScale(8);
    expect(service.getResolutionScale()).toBe(8);
    await service.plot('surf-decimate-host', loaded, imageInfo(), 600, PlotType.NAPARI_SURFACE);
    const coarseVerts = (addSurface.mock.calls[addSurface.mock.calls.length - 1][0] as Float32Array).length;
    expect(coarseVerts).toBeLessThan(defaultVerts);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  /** Slice 0 of band `channel` as a luminance plane, through the tile client's whole-slice read. */
  const readPlane = (channel: number, opts: { maxTiles: number; compositeFallback?: boolean }) =>
    (
      service as unknown as {
        tileClient: { readPlane: (info: unknown, z: number, c: number, o: typeof opts) => Promise<unknown> };
      }
    ).tileClient.readPlane(undefined, 0, channel, opts);

  it('a surface plane falls back to the composite overview when a channel has no in-budget level', async () => {
    // Multichannel whole-slide: per-channel tiles exist ONLY at the huge real level (res 0); the
    // small overviews are composite-only. Stitching res 0 for a channel is ~1000s of tiles → server
    // 504s (the reported bug). With the fallback opted-in (surface path), the plane is read from
    // the small composite overview instead.
    const tileUrls: string[] = [];
    (globalThis as { fetch: unknown }).fetch = jest.fn().mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 16000,
              height: 19000,
              tileSize: 512,
              z: 1,
              channels: 3,
              multichannel: true,
              realLevels: 1, // only res 0 is per-channel; the rest are composite overviews
              levels: [
                { res: 0, width: 16000, height: 19000 }, // huge real level (~1178 tiles)
                { res: 4, width: 1000, height: 1187 },
                { res: 6, width: 250, height: 297 }, // small overview that fits a tiny budget
              ],
            }),
        });
      }
      tileUrls.push(url);
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });
    (globalThis as { createImageBitmap: unknown }).createImageBitmap = jest
      .fn()
      .mockResolvedValue({ width: 250, height: 297, close: () => undefined });

    // channel 1 at a small (surface ¼) tile budget, WITH composite fallback allowed.
    await readPlane(1, { maxTiles: 3, compositeFallback: true });

    expect(tileUrls.length).toBeGreaterThan(0);
    // Dropped to the composite (no &channel=) rather than stitching the huge per-channel level…
    expect(tileUrls.every((u) => !u.includes('channel='))).toBe(true);
    // …at a small overview (never the huge res 0)…
    expect(tileUrls.every((u) => !u.includes('res=0'))).toBe(true);
    // …and a handful of tiles, not ~1000.
    expect(tileUrls.length).toBeLessThanOrEqual(9);
  });

  it('a plane read keeps each channel distinct (no composite fallback) by default — for volumes', async () => {
    // Regression: a multichannel VOLUME assembles each channel band by band. If a channel with no
    // in-budget level silently fell back to the composite, every channel would fetch identical data
    // and the channels would collapse into one washed-out grayscale. Volume assembly leaves the
    // fallback OFF (the default), so the per-channel band is preserved even when it exceeds budget.
    const tileUrls: string[] = [];
    (globalThis as { fetch: unknown }).fetch = jest.fn().mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 2000,
              height: 2000,
              tileSize: 512,
              z: 1,
              channels: 3,
              multichannel: true,
              realLevels: 1, // per-channel only at res 0 (16 tiles > budget); small composite exists
              levels: [
                { res: 0, width: 2000, height: 2000 },
                { res: 3, width: 250, height: 250 }, // composite overview that WOULD fit the budget
              ],
            }),
        });
      }
      tileUrls.push(url);
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });
    (globalThis as { createImageBitmap: unknown }).createImageBitmap = jest
      .fn()
      .mockResolvedValue({ width: 250, height: 250, close: () => undefined });

    // Default call (compositeFallback omitted → false): the volume path.
    await readPlane(1, { maxTiles: 3 });

    // Stayed on the requested channel (never dropped to the composite), so channels stay distinct.
    expect(tileUrls.length).toBeGreaterThan(0);
    expect(tileUrls.every((u) => u.includes('channel=1'))).toBe(true);
  });

  it('a surface plane keeps the channel when a real level fits the tile budget', async () => {
    // Small multichannel image: the real level fits, so the surface stays channel-specific.
    const tileUrls: string[] = [];
    (globalThis as { fetch: unknown }).fetch = jest.fn().mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 1,
              channels: 3,
              multichannel: true,
              realLevels: 1,
              levels: [{ res: 0, width: 64, height: 48 }],
            }),
        });
      }
      tileUrls.push(url);
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });

    await readPlane(1, { maxTiles: 3, compositeFallback: true });

    expect(tileUrls.some((u) => u.includes('channel=1'))).toBe(true);
  });

  it('mounts a 3D axes gizmo for volumes and toggles it via Surface-3D controls', async () => {
    const addAxes = jest.spyOn(
      Viewer.prototype as unknown as { addAxes: (...a: unknown[]) => unknown },
      'addAxes',
    );
    const div = document.createElement('div');
    div.id = 'axes-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    await service.plot('axes-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    const axes = addAxes.mock.results[0].value as { visible: boolean };
    expect(axes.visible).toBe(true);

    const ctrls = service.getSurface3dControls();
    expect(ctrls?.axesVisible?.()).toBe(true);
    ctrls?.setAxesVisible?.(false);
    expect(axes.visible).toBe(false);
    expect(ctrls?.axesVisible?.()).toBe(false);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('builds one volume layer per channel for a multichannel volume', async () => {
    // 3-channel multichannel descriptor → one additive tinted volume per channel.
    (globalThis.fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 2,
              channels: 3,
              multichannel: true,
              realLevels: 1,
              channelInfo: [{ color: '#ff0000' }, { color: '#00ff00' }, { color: '#0000ff' }],
              levels: [{ res: 0, width: 64, height: 48 }],
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });
    const addVolume = jest.spyOn(
      Viewer.prototype as unknown as { addVolume: (...a: unknown[]) => unknown },
      'addVolume',
    );
    addVolume.mockClear(); // the prototype spy persists across tests; count only this plot
    const div = document.createElement('div');
    div.id = 'mcvol-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('mcvol-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    expect(ok).toBe(true);
    expect(addVolume).toHaveBeenCalledTimes(3); // one volume layer per channel
    // Per-channel volume histogram resolves from that channel's assembled data.
    expect(service.getHistogram(2, 256)).not.toBeNull();

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('reads each volume slice at the coarsest pyramid level that covers the target size', async () => {
    // A 4096² pyramid (512 px tiles) at the default ¼ volume (256 px in-plane). The slices were
    // read at the finest level within a 4-tile budget (1024², 2×2 tiles, scaled down 4×); the
    // 256² overview already holds every pixel the volume keeps, in one tile.
    const tileUrls: string[] = [];
    (globalThis.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 4096,
              height: 4096,
              tileSize: 512,
              z: 2,
              channels: 1,
              realLevels: 5,
              levels: [4096, 2048, 1024, 512, 256].map((w, res) => ({ res, width: w, height: w })),
            }),
        });
      }
      tileUrls.push(url);
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });
    (globalThis as { createImageBitmap: unknown }).createImageBitmap = jest
      .fn()
      .mockResolvedValue({ width: 256, height: 256, close: () => undefined });
    const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
    addVolume.mockClear();
    const div = document.createElement('div');
    div.id = 'vol-level-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    tileUrls.length = 0; // count the volume's reads, not the load's
    expect(await service.plot('vol-level-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME)).toBe(true);

    expect(tileUrls).toHaveLength(2); // one tile per slice
    expect(tileUrls.every((u) => u.includes('res=4'))).toBe(true);
    const layer = addVolume.mock.results.at(-1)?.value as { width: number; height: number; depth: number };
    expect([layer.width, layer.height, layer.depth]).toEqual([256, 256, 2]);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('a Cancel during volume assembly aborts the tile requests in flight and draws nothing', async () => {
    const signals: AbortSignal[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    (globalThis.fetch as jest.Mock).mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 3,
              channels: 1,
              realLevels: 1,
              levels: [{ res: 0, width: 64, height: 48 }],
            }),
        });
      }
      if (init?.signal) signals.push(init.signal);
      return held.then(() => ({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) }));
    });
    const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
    addVolume.mockClear();
    const div = document.createElement('div');
    div.id = 'vol-cancel-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const plotted = service.plot('vol-cancel-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    for (let i = 0; i < 50 && signals.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(signals.length).toBeGreaterThan(0); // the slice reads hand fetch a signal…
    service.cancelLoading();
    expect(signals.every((sig) => sig.aborted)).toBe(true); // …which the Cancel aborts
    release();
    await plotted;
    expect(addVolume).not.toHaveBeenCalled();

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('a Cancel during a multichannel volume fetches no further channel', async () => {
    // Regression: each channel took the loading signal afresh, and a Cancel replaces it, so the
    // next channel was fetched in full (and drawn nowhere) after the Cancel.
    let afterCancel = 0;
    let cancelled = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let tileFetches = 0;
    (globalThis.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 3,
              channels: 2,
              multichannel: true,
              realLevels: 1,
              levels: [{ res: 0, width: 64, height: 48 }],
            }),
        });
      }
      tileFetches++;
      if (cancelled) afterCancel++;
      return held.then(() => ({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) }));
    });
    const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
    addVolume.mockClear();
    const div = document.createElement('div');
    div.id = 'vol-mc-cancel-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const plotted = service.plot('vol-mc-cancel-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    for (let i = 0; i < 50 && tileFetches === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(tileFetches).toBeGreaterThan(0); // channel 0 is loading
    service.cancelLoading();
    cancelled = true;
    release();
    await plotted;
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(afterCancel).toBe(0);
    expect(addVolume).not.toHaveBeenCalled();

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('renders the volume at a decimate factor (subsampled), histogram still resolves', async () => {
    const div = document.createElement('div');
    div.id = 'vol-decimate-host';
    document.body.appendChild(div);

    service.setResolutionScale(4); // ¼ resolution
    expect(service.getResolutionScale()).toBe(4);
    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('vol-decimate-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
    expect(ok).toBe(true);
    expect(service.getSurface3dControls()).not.toBeNull();
    // The volume histogram still resolves from the assembled (subsampled) volume.
    expect(service.getHistogram(0, 256)).not.toBeNull();

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('keeps the volume world box (and Z) constant across resolution changes', async () => {
    // Regression: the volume box used to be sized by the sampled voxel counts, so a higher in-plane
    // resolution grew X/Y while Z (the slice count) stayed put — Z appeared to shrink. The box must
    // be resolution-invariant: dims × voxelSize is the same at ¼ and Full.
    (globalThis.fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 1024,
              height: 768,
              tileSize: 2048,
              z: 2,
              channels: 1,
              realLevels: 1,
              levels: [{ res: 0, width: 1024, height: 768 }], // one big tile → dims track maxSlice
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });
    (globalThis as { createImageBitmap: unknown }).createImageBitmap = jest
      .fn()
      .mockResolvedValue({ width: 1024, height: 768, close: () => undefined });
    const addVolume = jest.spyOn(
      Viewer.prototype as unknown as { addVolume: (...a: unknown[]) => unknown },
      'addVolume',
    );
    const div = document.createElement('div');
    div.id = 'vol-invariant-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);

    // World box (dims × voxelSize) captured at a given resolution scale.
    const worldBoxAt = async (scale: number): Promise<[number, number, number]> => {
      service.setResolutionScale(scale);
      addVolume.mockClear();
      await service.plot('vol-invariant-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);
      const [, w, h, d, opts] = addVolume.mock.calls[0] as [
        unknown,
        number,
        number,
        number,
        { voxelSize: [number, number, number] },
      ];
      const vs = opts.voxelSize;
      return [w * vs[0], h * vs[1], d * vs[2]];
    };

    const quarter = await worldBoxAt(4); // ¼ (dims ≈ 256×192)
    const full = await worldBoxAt(1); //    Full (dims ≈ 1024×768)
    // Same world box at both resolutions — in particular the Z extent doesn't change.
    expect(full[0]).toBeCloseTo(quarter[0], 3);
    expect(full[1]).toBeCloseTo(quarter[1], 3);
    expect(full[2]).toBeCloseTo(quarter[2], 3);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('a slice change leaves a volume alone: the whole stack is on screen', async () => {
    // VolumeScene.setZ wrote `viewer.dims.z`, which napari-js reads only for tiled 2D images (a
    // volume raymarches every slice), then scheduled a readback of an unchanged frame.
    const readback = jest.spyOn(NapariToolBridge.prototype, 'scheduleReadback');
    const div = document.createElement('div');
    div.id = 'vol-z-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    for (const type of [PlotType.NAPARI_VOLUME, PlotType.NAPARI_ISOSURFACE]) {
      expect(await service.plot('vol-z-host', loaded, imageInfo(), 600, type)).toBe(true);
      const viewer = (service as unknown as { viewer: Viewer }).viewer;
      const layers = [...viewer.layers.items];
      const z = viewer.dims.z;
      readback.mockClear();
      service.setZIndex(1);
      expect(viewer.dims.z).toBe(z);
      expect(viewer.layers.items).toEqual(layers);
      expect(readback).not.toHaveBeenCalled();
    }
    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('restretches the volume Z (voxelSize.z + axes depth) via the Z-height handle', async () => {
    const div = document.createElement('div');
    div.id = 'vol-zscale-host';
    document.body.appendChild(div);
    const loaded = await service.load(imageInfo(), 0);
    await service.plot('vol-zscale-host', loaded, imageInfo(), 600, PlotType.NAPARI_VOLUME);

    const svc = (
      service as unknown as {
        scene: {
          view: { layers: { voxelSize: readonly [number, number, number] }[] };
          gizmo: { layer: { depth: number } };
          setZScale: (f: number) => void;
        };
      }
    ).scene;
    const baseVsZ = svc.view.layers[0].voxelSize[2];
    const baseDepth = svc.gizmo.layer.depth;

    svc.setZScale(2); // taller
    expect(svc.view.layers[0].voxelSize[2]).toBeCloseTo(baseVsZ * 2, 5);
    expect(svc.gizmo.layer.depth).toBeCloseTo(baseDepth * 2, 5);
    // XY voxel scale is untouched by a Z-height change.
    expect(svc.view.layers[0].voxelSize[0]).toBeGreaterThan(0);

    svc.setZScale(0.5); // flatter (relative to base, not the previous 2×)
    expect(svc.view.layers[0].voxelSize[2]).toBeCloseTo(baseVsZ * 0.5, 5);
    expect(svc.gizmo.layer.depth).toBeCloseTo(baseDepth * 0.5, 5);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  it('composites multiple channels and serves per-channel histograms (multichannel)', async () => {
    // A 3-channel multichannel descriptor → one additive tinted layer per channel.
    (globalThis.fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('tiles/info')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 1,
              channels: 3,
              multichannel: true,
              realLevels: 1,
              channelInfo: [{ color: '#ff0000' }, { color: '#00ff00' }, { color: '#0000ff' }],
              levels: [{ res: 0, width: 64, height: 48 }],
            }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
    });

    const div = document.createElement('div');
    div.id = 'mc-host';
    document.body.appendChild(div);

    const loaded = await service.load(imageInfo(), 0);
    const ok = await service.plot('mc-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
    expect(ok).toBe(true);
    // Per-channel native histogram now resolves from the in-memory scalar layers.
    const hist = service.getHistogram(1, 256);
    expect(hist).not.toBeNull();
    expect(hist?.counts.length).toBe(256);

    service.unsubscribe();
    document.body.removeChild(div);
  });

  describe('SPATIAL_OMICS_3D mode', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    let addPoints3D: jest.SpyInstance;

    /** Mount the 3D cloud with `dataset` published; returns every layer built. */
    async function mount3d(dataset: SpatialDataset | null = spatialDataset3d()) {
      // Replace any host from an earlier mount: overlays and the scale bar attach
      // to it, and a leftover would be visible to the next test's DOM assertions.
      document.getElementById('spatial3d-host')?.remove();
      const div = document.createElement('div');
      div.id = 'spatial3d-host';
      document.body.appendChild(div);
      dataset$.next(dataset);
      const loaded = await service.load(imageInfo(), 0);
      await service.plot('spatial3d-host', loaded, imageInfo(), 600, PlotType.SPATIAL_OMICS_3D);
      await flush();
      return addPoints3D.mock.results.map((r) => r.value);
    }

    const last = (layers: any[]) => layers.at(-1);
    const named = (layers: any[], name: string) => layers.filter((l) => l.name === name).at(-1);

    beforeEach(() => {
      addPoints3D = jest.spyOn(Viewer.prototype, 'addPoints3D');
    });

    describe('hover tooltip', () => {
      const host = () => document.getElementById('spatial3d-host')!;
      const tip = () => host().querySelector('div[style*="z-index: 6"]') as HTMLElement | null;

      async function hover(clientX: number, clientY: number) {
        host().dispatchEvent(new MouseEvent('pointermove', { clientX, clientY, bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      }

      /** Where the 3D camera puts observation `i` on the canvas. */
      const screenOf = (i: number) => {
        const p = (
          service as unknown as {
            getSpatialScreenProjection(o: unknown): Float32Array;
          }
        ).getSpatialScreenProjection(spatialDataset3d(3).observations);
        return [p[i * 2], p[i * 2 + 1]] as [number, number];
      };

      it('names the class under the cursor in the cloud', async () => {
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        await mount3d();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();

        const [x, y] = screenOf(1);
        await hover(x, y);
        expect(tip()?.style.display).toBe('block');
        expect(tip()?.textContent).toContain('Thalamus');
      });

      it('stops naming a cell once its section is hidden', async () => {
        // The cached positions have to be invalidated when the DRAWN set changes,
        // or the tooltip keeps reporting a cell that is no longer on screen.
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        await mount3d();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        const [x, y] = screenOf(1);
        await hover(x, y);
        expect(tip()?.textContent).toContain('Thalamus');

        // Isolate section 0; observation 1 is on another section.
        store.setSpatialView({ pointSection: 0 });
        await flush();
        await hover(x, y);
        expect(tip()?.style.display).toBe('none');
      });

      it('selects the class the tooltip names when markers overlap on screen', async () => {
        // Regression (NAPARI-SVC-5): the tooltip picked the FRONT-most marker, the click the
        // one nearest the cursor's centre ignoring depth — so in a dense cloud a click selected
        // an occluded cell's class while the tooltip named the one drawn over it.
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Front', 'Back'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1]),
        });
        // The front marker comes FIRST: a depth-blind "later point wins" tie rule picks the
        // one behind it.
        const stacked: SpatialDataset = {
          ...spatialDataset3d(2),
          observations: {
            count: 2,
            x: new Float32Array([0, 0]),
            y: new Float32Array([0, 0]),
            z: new Float32Array([5, 50]),
            radius: 27.5,
          },
        };
        await mount3d(stacked);
        // A projection with depth: w = z + 100, so both markers land on the canvas centre and
        // observation 0 (z = 5, drawn at -20 in its centred box) is in front of observation 1
        // (z = 50, drawn at 25).
        (
          service as unknown as { viewer: { camera3d: { viewProjection: () => number[] } } }
        ).viewer.camera3d.viewProjection = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 100, 100];
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();

        const [x, y] = screenOf(0);
        await hover(x, y);
        expect(tip()?.textContent).toContain('Front');

        host().dispatchEvent(new MouseEvent('pointerdown', { clientX: x, clientY: y, bubbles: true }));
        host().dispatchEvent(new MouseEvent('pointerup', { clientX: x, clientY: y, bubbles: true }));
        expect(Array.from(TestBed.inject(SpatialSelectionStore).current().mask)).toEqual([1, 0]);
      });
    });

    describe('screen projection', () => {
      const projected = () =>
        (
          service as unknown as {
            getSpatialScreenProjection(o: unknown): Float32Array | null;
          }
        ).getSpatialScreenProjection(spatialDataset3d(3).observations);

      it('is indexed by OBSERVATION, not by draw order', async () => {
        // The ROI selection reads this array as `[x0, y0, x1, y1, …]` per
        // observation. Isolating a section shrinks the drawn geometry, so a
        // projection walked in draw order attributes each point to the wrong cell
        // — selecting a region would then pick cells that are not in it.
        await mount3d();
        const all = projected()!;
        expect(all).toHaveLength(3 * 2);
        expect(Number.isNaN(all[0])).toBe(false);
        expect(Number.isNaN(all[4])).toBe(false);

        // z = 0, 30, 60 -> three sections; isolate the LAST one.
        store.setSpatialView({ pointSection: 2 });
        await flush();
        const one = projected()!;
        expect(one).toHaveLength(3 * 2);
        // Observation 2 is the one on screen, and it keeps its own slot…
        expect(Number.isNaN(one[4])).toBe(false);
        expect(one[4]).toBeCloseTo(all[4], 3);
        expect(one[5]).toBeCloseTo(all[5], 3);
        // …while the hidden ones are NaN, which every consumer skips, rather than
        // holding some other observation's coordinates.
        expect(Number.isNaN(one[0])).toBe(true);
        expect(Number.isNaN(one[2])).toBe(true);
      });
    });

    describe('camera', () => {
      /** The pose a user would have set by orbiting and dollying the canvas. */
      const POSE = { azimuth: 1.1, elevation: 0.4, distance: 4242, target: [7, 8, 9] };
      const cam = () =>
        (
          service as unknown as {
            viewer: {
              camera3d: { azimuth: number; elevation: number; distance: number; target: [number, number, number] };
            };
          }
        ).viewer.camera3d;
      const setPose = () => {
        const c = cam();
        c.azimuth = POSE.azimuth;
        c.elevation = POSE.elevation;
        c.distance = POSE.distance;
        c.target = [...POSE.target] as [number, number, number];
      };
      const pose = () => {
        const c = cam();
        return {
          azimuth: c.azimuth,
          elevation: c.elevation,
          distance: c.distance,
          target: [...c.target],
        };
      };

      /** A volume-backed dataset with a categorical column and cells on 3 planes. */
      const clustered3d = (): SpatialDataset => {
        const base = spatialDatasetVolume(6);
        return {
          ...base,
          observations: {
            ...base.observations,
            count: 6,
            x: Float32Array.from({ length: 6 }, () => 150),
            y: Float32Array.from({ length: 6 }, () => 500),
            z: new Float32Array([400, 400, 1200, 1200, 2000, 2000]),
          },
        } as SpatialDataset;
      };

      it('frames once when the scene first appears', async () => {
        // The opening view has to come from somewhere, and the reference volume's
        // box is the framing worth having — the brain, not a stray segmentation.
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        await mount3d(spatialDatasetVolume(3));
        // 4x6x10 voxels of 100x200x400 -> a 400 x 1200 x 4000 world box about the origin,
        // framed to fit the canvas. Suppressing every framing would leave Camera3D's
        // initial distance of 3 and an unusable opening view.
        const bounds = addVolume.mock.results[0].value.bounds();
        expect(bounds.max).toEqual([200, 600, 2000]);
        const viewer = (service as unknown as { viewer: Viewer }).viewer;
        const [vw, vh] = viewer.viewportSize();
        const framed = framingFor(bounds, { fov: viewer.camera3d.fov, aspect: vw / vh });
        expect(pose().distance).toBeCloseTo(framed.distance, 5);
        expect(pose().target).toEqual([0, 0, 0]);
      });

      it('keeps the camera when the colour column changes', async () => {
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['A', 'B'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 0, 0, 1, 1, 1]),
        });
        await mount3d(clustered3d());
        setPose();

        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });
      });

      it('keeps the camera when a gene is picked, and when its map is drawn', async () => {
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(clustered3d());
        setPose();

        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });

        // The gene map adds a VOLUME, which is the add that calls frame().
        store.setSpatialView({ geneMap: true });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });

        store.setSpatialView({ geneMapVolume: true });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });
      });

      it('keeps the camera when a section is isolated', async () => {
        // The worst case: napari would pivot and dolly onto ONE section's bounds,
        // so the view would lurch to a different place for every section.
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered3d());
        setPose();

        store.setSpatialView({ pointSection: 1 });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });

        store.setSpatialView({ pointSection: 2 });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });

        store.setSpatialView({ pointSection: null });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });
      });

      it('keeps the camera when a selection is highlighted, and when volumes appear', async () => {
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['A', 'B'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 0, 0, 1, 1, 1]),
        });
        await mount3d(clustered3d());
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        setPose();

        TestBed.inject(SpatialSelectionStore).set({
          mask: new Uint8Array([1, 0, 1, 0, 1, 0]),
          count: 3,
        });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });

        store.setSpatialView({ densityVolume: true });
        await flush();
        expect(pose()).toEqual({ ...POSE, target: [...POSE.target] });
      });
    });

    describe('scene visibility', () => {
      const cloud = (layers: any[]) => named(layers, 'observations');

      it('hides the cloud without discarding it, so it comes straight back', async () => {
        const layers = await mount3d();
        expect(cloud(layers).visible).toBe(true);
        const built = addPoints3D.mock.calls.length;

        store.setSpatialView({ showPoints: false });
        await flush();
        // The SAME layer, hidden — not a rebuild, and not removed from the scene.
        expect(cloud(addPoints3D.mock.results.map((r) => r.value)).visible).toBe(false);
        expect(addPoints3D.mock.calls.length).toBe(built);
        const inScene = (
          service as unknown as {
            viewer: { layers: { items: readonly { name?: string }[] } };
          }
        ).viewer.layers.items.filter((l) => l.name === 'observations');
        expect(inScene).toHaveLength(1);

        store.setSpatialView({ showPoints: true });
        await flush();
        expect(cloud(addPoints3D.mock.results.map((r) => r.value)).visible).toBe(true);
        expect(addPoints3D.mock.calls.length).toBe(built);
      });

      it('hides the reference volume without re-fetching it', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        const getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getVolume = getVolume;
        await mount3d(spatialDatasetVolume(3));
        const volume = addVolume.mock.results.map((r) => r.value).at(-1);
        expect(volume.visible).toBe(true);
        expect(getVolume).toHaveBeenCalledTimes(1);

        store.setSpatialView({ showVolume: false });
        await flush();
        // A 100 MB template must not be re-fetched to un-hide a checkbox, so the
        // toggle is visibility and nothing else.
        expect(volume.visible).toBe(false);
        expect(getVolume).toHaveBeenCalledTimes(1);
        expect(addVolume.mock.calls.length).toBe(1);

        store.setSpatialView({ showVolume: true });
        await flush();
        expect(volume.visible).toBe(true);
        expect(getVolume).toHaveBeenCalledTimes(1);
      });

      it('adds the reference volume once though the view changes while it downloads, and hides it', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        addVolume.mockClear();
        let release: (v: Uint8Array) => void = () => undefined;
        spatialPort.getVolume = jest.fn(() => new Promise<Uint8Array>((r) => (release = r)));
        const mounting = mount3d(spatialDatasetVolume(3));
        await flush();
        // Another rebuild while the template is still on its way (a default chosen, a set attached).
        store.setSpatialView({ pointScale: 2 });
        await flush();
        release(new Uint8Array(4 * 6 * 10));
        await mounting;
        await flush();
        const volumes = addVolume.mock.results
          .map((r) => r.value)
          .filter((l: any) => l.name === 'reference volume');
        expect(volumes).toHaveLength(1);
        expect(spatialPort.getVolume).toHaveBeenCalledTimes(1);

        store.setSpatialView({ showVolume: false });
        await flush();
        expect(volumes[0].visible).toBe(false);
      });

      it('applies the reference volume opacity, at build and on a change', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        store.setSpatialView({ volumeOpacity: 0.2 });
        await mount3d(spatialDatasetVolume(3));

        // Built at the requested opacity, so the first painted frame is right
        // rather than flashing the default and settling.
        const volume = addVolume.mock.results.map((r) => r.value).at(-1);
        expect(addVolume.mock.calls.at(-1)![4]!.opacity).toBe(0.2);
        expect(volume.opacity).toBe(0.2);

        store.setSpatialView({ volumeOpacity: 0.9 });
        await flush();
        expect(volume.opacity).toBe(0.9);
        // The backdrop's opacity is its own — the cloud keeps the markers' value.
        expect(
          named(
            addPoints3D.mock.results.map((r) => r.value),
            'observations',
          ).opacity,
        ).toBe(1);
        expect(addVolume.mock.calls.length).toBe(1); // a property, not a rebuild
      });

      it('draws one imaged section at a time, cells and scalars together', async () => {
        // z = 0, 30, 60 — three sections, one observation each.
        spatialPort.getColumn.mockResolvedValue({
          meta: { kind: 'continuous', name: 'total_counts' },
          values: new Float32Array([10, 20, 30]),
        });
        await mount3d();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'total_counts' } });
        await flush();
        expect(cloud(addPoints3D.mock.results.map((r) => r.value)).positions).toHaveLength(9);

        store.setSpatialView({ pointSection: 1 });
        await flush();
        const one = cloud(addPoints3D.mock.results.map((r) => r.value));
        // The middle section's single cell: x=10, y=20, z=30 (centred in the box).
        const expected = centredPositions(spatialDataset3d(), [1]);
        Array.from(one.positions).forEach((v, i) => expect(v).toBeCloseTo(expected[i], 4));
        // …and ITS scalar, not the first observation's — a per-observation vector
        // against one section's positions would colour each cell by a stranger.
        expect(one.values).toHaveLength(1);

        store.setSpatialView({ pointSection: null });
        await flush();
        expect(cloud(addPoints3D.mock.results.map((r) => r.value)).positions).toHaveLength(9);
      });

      it('clamps a section index the dataset no longer has', async () => {
        // The view state outlives the dataset, so a stale index must not blank
        // the cloud or read past the section list.
        await mount3d();
        store.setSpatialView({ pointSection: 99 });
        await flush();
        const layer = cloud(addPoints3D.mock.results.map((r) => r.value));
        // The last section, drawn — not an empty layer.
        const expected = centredPositions(spatialDataset3d(), [2]);
        expect(layer.positions).toHaveLength(3);
        Array.from(layer.positions).forEach((v, i) => expect(v).toBeCloseTo(expected[i], 4));
      });

      it('restricts the selection highlight to the section on screen', async () => {
        await mount3d();
        // Select the first and last observations, then show only the middle one.
        TestBed.inject(SpatialSelectionStore).set({ mask: new Uint8Array([1, 0, 1]), count: 2 });
        await flush();
        const whole = cloud(addPoints3D.mock.results.map((r) => r.value));
        expect(whole.alphas![0]).toBe(1);
        expect(whole.alphas![1]).toBeCloseTo(DEFAULT_MUTED_OPACITY, 6);
        expect(whole.alphas![2]).toBe(1);

        store.setSpatialView({ pointSection: 1 });
        await flush();
        // The alphas follow the DRAWN subset, not the observation list: one point on
        // screen, and it is not one of the selected ones. Indexing the full mask here
        // would highlight whichever cell happened to sit at that position.
        const section = cloud(addPoints3D.mock.results.map((r) => r.value));
        expect(section.positions!.length).toBe(3);
        expect(section.alphas!.length).toBe(1);
        expect(section.alphas![0]).toBeCloseTo(DEFAULT_MUTED_OPACITY, 6);
      });
    });

    describe('the observation gene filter', () => {
      /** Points in the cloud's newest layer (3 coordinates each). */
      const drawnPoints = () => (addPoints3D.mock.calls.at(-1)?.[0] as Float32Array).length / 3;

      it('keeps the cloud as drawn, and says so, when a filter gene cannot be read', async () => {
        // Review (PR #65): a failed read drew every observation while the panel still
        // claimed only the expressing ones were drawn.
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([0, 1, 0]));
        await mount3d();
        store.setSpatialView({ observationGenes: ['G'], observationGenesColorBy: false });
        await flush();
        expect(drawnPoints()).toBe(1);
        const layers = addPoints3D.mock.calls.length;

        spatialPort.getFeatureVector.mockRejectedValue(new Error('503'));
        store.setSpatialView({ observationGenes: ['H'] });
        await flush();
        expect(addPoints3D.mock.calls.length).toBe(layers); // no new, unfiltered cloud
        expect(drawnPoints()).toBe(1);
        expect(service.geneFilterFailed$.value).toBe(true);

        // Readable again: the filter applies and the notice goes.
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 1, 0]));
        store.setSpatialView({ observationGenes: ['H'] });
        await flush();
        expect(drawnPoints()).toBe(2);
        expect(service.geneFilterFailed$.value).toBe(false);
      });

      it('keeps a valid filter when only the colouring by gene fails', async () => {
        await mount3d();
        // The filter's read succeeds; the colouring's read of the same gene fails.
        spatialPort.getFeatureVector
          .mockResolvedValueOnce(new Float32Array([0, 1, 0]))
          .mockRejectedValueOnce(new Error('503'));
        store.setSpatialView({ observationGenes: ['G2'], observationGenesColorBy: true });
        await flush();
        expect(drawnPoints()).toBe(1);
        expect(service.geneFilterFailed$.value).toBe(false);
      });
    });

    describe('gene map in 3D', () => {
      /**
       * A volume-backed dataset whose sections have GAPS between them: the 400-unit
       * z voxel puts the cells on planes 1, 3 and 5, leaving 2 and 4 unimaged. The
       * gap is the whole point — it is what separates the measured sheets from the
       * interpolated volume, and a fixture with adjacent sections cannot tell them
       * apart.
       */
      const sectioned = (): SpatialDataset => {
        const base = spatialDatasetVolume(6);
        return {
          ...base,
          observations: {
            ...base.observations,
            count: 6,
            x: Float32Array.from({ length: 6 }, () => 150),
            y: Float32Array.from({ length: 6 }, () => 500),
            z: new Float32Array([400, 400, 1200, 1200, 2000, 2000]),
          },
        } as SpatialDataset;
      };
      const mapLayers = (addVolume: jest.SpyInstance) =>
        addVolume.mock.results
          .map((r) => r.value)
          .filter((l) => typeof l?.name === 'string' && l.name.startsWith('gene map'));

      it('draws nothing until the option is on AND a gene is the colour source', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());

        store.setSpatialView({ geneMap: true, colorBy: { kind: 'column', name: 'region' } });
        await flush();
        expect(mapLayers(addVolume)).toHaveLength(0);

        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        expect(mapLayers(addVolume)).toHaveLength(1);
      });

      it('draws the map again after a re-plot with the same view state', async () => {
        // Regression (NAPARI-SVC-1): the key outlived reset(), so the new viewer's
        // ensureGeneMapVolume saw "already built" and never added the layer.
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();

        await mount3d(sectioned());
        const inScene = (
          service as unknown as {
            viewer: { layers: { items: readonly { name?: string }[] } };
          }
        ).viewer.layers.items.filter((l) => l.name?.startsWith('gene map'));
        expect(inScene).toHaveLength(1);
      });

      it('draws the sheets additively on the reference volume’s own lattice', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();

        const call = addVolume.mock.calls.find((c) => /gene map/.test(String(c[4]?.name)))!;
        const [, w, h, d, opts] = call;
        // Coarsened in-plane (the 4x6 template becomes 2x3) but the depth is the
        // volume's own, so there is still one plane per imaged section.
        expect([w, h, d]).toEqual([2, 3, 10]);
        // The physical extent is unchanged, so the box still coincides with the
        // reference volume's — a VolumeLayer has no translate to correct with.
        expect(opts!.voxelSize).toEqual([200, 400, 400]);
        expect([w * 200, h * 400, d * 400]).toEqual([4 * 100, 6 * 200, 10 * 400]);
        // Additive, so the sheets read through each other and through the tissue.
        expect(opts!.blending).toBe('additive');
        // The encoding already applied the window; a second one would re-window it.
        expect(opts!.contrastLimits).toEqual([0, 255]);
        expect(opts!.name).toBe('gene map · Ttr');
      });

      it('fills only the imaged planes as sheets, and bridges them as a volume', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();

        const plane = 2 * 3; // the coarsened lattice's in-plane size
        const filled = (data: Uint8Array, k: number) =>
          Array.from(data.slice(k * plane, (k + 1) * plane)).some((v) => v > 0);
        const sheets = addVolume.mock.calls.find((c) => /gene map/.test(String(c[4]?.name)))![0];
        // The imaged planes carry the measurement…
        expect(filled(sheets, 1)).toBe(true);
        expect(filled(sheets, 3)).toBe(true);
        expect(filled(sheets, 5)).toBe(true);
        // …and the gap between two sections stays EMPTY, which is what makes these
        // sheets rather than a volume. Empty means invisible, since the raymarch
        // takes alpha from the value.
        expect(filled(sheets, 2)).toBe(false);
        expect(filled(sheets, 4)).toBe(false);
        expect(filled(sheets, 0)).toBe(false);

        store.setSpatialView({ geneMapVolume: true });
        await flush();
        const vol = addVolume.mock.calls.filter((c) => /gene map/.test(String(c[4]?.name))).at(-1)!;
        expect(String(vol[4]!.name)).toContain('volume');
        const volData = vol[0] as Uint8Array;
        // Now the gaps carry an interpolated estimate…
        expect(filled(volData, 2)).toBe(true);
        expect(filled(volData, 4)).toBe(true);
        // …but nothing appears beyond the outermost imaged section.
        expect(filled(volData, 0)).toBe(false);
      });

      it('ignores the section restriction while interpolating', async () => {
        // A volume built from ONE section would smear that slide through the whole
        // depth and present it as an estimate of the specimen.
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({
          geneMap: true,
          colorBy: { kind: 'feature', name: 'Ttr' },
          geneMapVolume: true,
          geneMapSection: 0,
        });
        await flush();

        const plane = 2 * 3; // the coarsened lattice's in-plane size
        const filled = (data: Uint8Array, k: number) =>
          Array.from(data.slice(k * plane, (k + 1) * plane)).some((v) => v > 0);
        const data = addVolume.mock.calls
          .filter((c) => /gene map/.test(String(c[4]?.name)))
          .at(-1)![0] as Uint8Array;
        // Every imaged plane contributed, not just section 0: plane 5 is the last
        // section, and with section 0 alone it would fall outside the sampled
        // range and be zeroed.
        expect(filled(data, 5)).toBe(true);
        expect(filled(data, 3)).toBe(true);
      });

      it('draws one sheet when a section is picked, and clamps a stale index', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({
          geneMap: true,
          colorBy: { kind: 'feature', name: 'Ttr' },
          geneMapSection: 0,
        });
        await flush();

        const plane = 2 * 3; // the coarsened lattice's in-plane size
        const filled = (data: Uint8Array, k: number) =>
          Array.from(data.slice(k * plane, (k + 1) * plane)).some((v) => v > 0);
        const one = addVolume.mock.calls
          .filter((c) => /gene map/.test(String(c[4]?.name)))
          .at(-1)![0] as Uint8Array;
        // Section 0 is z = 400 -> plane 1, and no other section is drawn.
        expect(filled(one, 1)).toBe(true);
        expect(filled(one, 3)).toBe(false);
        expect(filled(one, 5)).toBe(false);

        store.setSpatialView({ geneMapSection: 99 });
        await flush();
        const clamped = addVolume.mock.calls
          .filter((c) => /gene map/.test(String(c[4]?.name)))
          .at(-1)![0] as Uint8Array;
        // The LAST section, drawn — not an empty volume.
        expect(filled(clamped, 5)).toBe(true);
        expect(filled(clamped, 1)).toBe(false);
      });

      it('does not re-estimate the field for a recolour, only for a new gene', async () => {
        const estimate = jest.spyOn(expressionModule, 'expressionVolume');
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        expect(estimate).toHaveBeenCalledTimes(1);

        // A window change recolours the cached field — re-estimating would be a
        // full pass over the lattice for colours that come out of a LUT.
        store.setSpatialView({ percentileClip: [0.05, 0.95] });
        await flush();
        expect(estimate).toHaveBeenCalledTimes(1);

        store.setSpatialView({ geneMapOpacity: 0.4 });
        await flush();
        expect(estimate).toHaveBeenCalledTimes(1);

        // Interpolating is a different field, and so is a different gene.
        store.setSpatialView({ geneMapVolume: true });
        await flush();
        expect(estimate).toHaveBeenCalledTimes(2);
        estimate.mockRestore();
      });

      it('honours the chosen colormap, and follows the image’s live without one', async () => {
        // 3D mounts no display-state subscription of its own, so the spatial
        // subscription is the ONLY thing that keeps the colour scale current here.
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        const first = mapLayers(addVolume).at(-1)!.colormap;

        store.setSpatialView({ continuousColormap: 'Reds' });
        await flush();
        const chosen = mapLayers(addVolume).at(-1)!.colormap;
        expect(chosen).not.toEqual(first);

        // Back to following the image, then change the image's colormap.
        store.setSpatialView({ continuousColormap: null });
        await flush();
        const following = mapLayers(addVolume).at(-1)!.colormap;
        store.setColormap({ label: 'Reds', data: { value: 'Reds' } } as never);
        await flush();
        expect(mapLayers(addVolume).at(-1)!.colormap).not.toEqual(following);
      });

      it('removes the layer when the option is switched off', async () => {
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3, 4, 5, 6]));
        await mount3d(sectioned());
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        const inScene = () =>
          (
            service as unknown as { viewer: { layers: { items: readonly { name?: string }[] } } }
          ).viewer.layers.items.filter((l) => l.name?.startsWith('gene map')).length;
        expect(inScene()).toBe(1);

        store.setSpatialView({ geneMap: false });
        await flush();
        expect(inScene()).toBe(0);
      });
    });

    describe('cluster density volumes', () => {
      /** A dataset with a volume, a categorical column, and cells on 3 planes. */
      const clustered = (): SpatialDataset => {
        const base = spatialDatasetVolume(6);
        return {
          ...base,
          observations: {
            ...base.observations,
            count: 6,
            x: Float32Array.from({ length: 6 }, () => 150),
            y: Float32Array.from({ length: 6 }, () => 500),
            z: new Float32Array([400, 400, 800, 800, 1200, 1200]),
          },
        } as SpatialDataset;
      };

      /** Three categories: A x3, B x2, C x1 — so the ranking is observable. */
      const column = {
        meta: {
          kind: 'categorical',
          name: 'region',
          categories: ['A', 'B', 'C'],
          colors: ['#ff0000', '#00ff00', '#0000ff'],
        },
        codes: new Uint16Array([0, 0, 0, 1, 1, 2]),
      };

      const densityLayers = (addVolume: jest.SpyInstance) =>
        addVolume.mock.results
          .map((r) => r.value)
          .filter((l) => typeof l?.name === 'string' && l.name.startsWith('density · '));

      it('draws nothing extra until the option is switched on', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered());

        expect(densityLayers(addVolume)).toHaveLength(0); // the reference volume only
      });

      it('draws one additive, tinted volume per cluster, biggest first', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getColumn.mockResolvedValue(column);
        await mount3d(clustered());

        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' }, densityVolume: true });
        await flush();

        const layers = densityLayers(addVolume);
        // One per category, ranked by cell count — A (3), B (2), C (1).
        expect(layers.map((l) => l.name)).toEqual(['density · A', 'density · B', 'density · C']);
        // Additive so overlapping territories both read; translucent so the
        // interior is visible rather than only the brightest shell.
        expect(layers[0].blending).toBe('additive');
        expect(layers[0].rendering).toBe('translucent');
        // On the volume's grid, coarsened — same physical box, fewer voxels.
        expect(layers[0].width * layers[0].voxelSize[0]).toBeCloseTo(4 * 100, 6);
        expect(layers[0].depth * layers[0].voxelSize[2]).toBeCloseTo(10 * 400, 6);
        expect(layers[0].width).toBeLessThan(4 * 100);
      });

      it('follows the invert setting, live, whatever the previous scene left behind', async () => {
        // Regression: the volumes read `invert` from the display state, which only the image,
        // volume and surface scenes keep current. Opened straight into the cloud, they took the
        // stale default (or whatever the previous scene left), and a toggle never reached them.
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getColumn.mockResolvedValue(column);
        store.setInvert(true);
        await mount3d(clustered());
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' }, densityVolume: true });
        await flush();

        const layers = densityLayers(addVolume);
        expect(layers).toHaveLength(3);
        expect(layers.map((l) => l.invert)).toEqual([true, true, true]);

        store.setInvert(false);
        expect(layers.map((l) => l.invert)).toEqual([false, false, false]);
        expect(densityLayers(addVolume)).toHaveLength(3); // restyled, not rebuilt
      });

      it('divides the opacity budget across the clusters so overlap does not blow out', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        spatialPort.getColumn.mockResolvedValue(column);
        await mount3d(clustered());

        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' }, densityVolume: true });
        await flush();
        const many = densityLayers(addVolume);
        expect(many).toHaveLength(3);
        // Additive blending sums: three broad fields at full opacity saturate to
        // white, so the budget is split.
        expect(many.every((l) => l.opacity < 0.55)).toBe(true);
        expect(many[0].opacity * many.length).toBeLessThanOrEqual(1.2);

        // One cluster has nothing to blow out against, so it keeps the full value.
        store.setSpatialView({ colorBy: null });
        await flush();
        expect(densityLayers(addVolume).at(-1).opacity).toBeCloseTo(0.55, 6);
      });

      it('rasterises total density when the colouring is not categorical', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered());

        store.setSpatialView({ colorBy: null, densityVolume: true });
        await flush();

        expect(densityLayers(addVolume).map((l) => l.name)).toEqual(['density · all cells']);
      });

      it('removes the volumes when the option is switched off', async () => {
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered());
        store.setSpatialView({ densityVolume: true });
        await flush();
        const inScene = () =>
          (
            service as unknown as { viewer: { layers: { items: readonly { name?: string }[] } } }
          ).viewer.layers.items.filter((l) => l.name?.startsWith('density · ')).length;
        expect(inScene()).toBe(1);

        store.setSpatialView({ densityVolume: false });
        await flush();
        expect(inScene()).toBe(0);
      });

      it('draws the volumes again after a re-plot with the same view state', async () => {
        // Regression (NAPARI-SVC-1): densityKey outlived reset(), so on the new viewer
        // ensureDensityVolumes returned early and the clouds were gone until a toggle.
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered());
        store.setSpatialView({ densityVolume: true });
        await flush();

        await mount3d(clustered());
        const inScene = (
          service as unknown as {
            viewer: { layers: { items: readonly { name?: string }[] } };
          }
        ).viewer.layers.items.filter((l) => l.name?.startsWith('density · '));
        expect(inScene).toHaveLength(1);
      });

      it("rasterises off the main thread's critical path, latest key wins (SPATIAL-19)", async () => {
        // The rasterisation is async now (a worker past the threshold). Two changes in one
        // tick: the superseded field must not land on screen beside the newer one…
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered());
        const inScene = () =>
          (
            service as unknown as { viewer: { layers: { items: readonly { name?: string }[] } } }
          ).viewer.layers.items.filter((l) => l.name?.startsWith('density · ')).length;
        store.setSpatialView({ densityVolume: true });
        store.setSpatialView({ densitySmoothing: 3 });
        await flush();
        expect(inScene()).toBe(1);

        // …and a rebuild that leaves the field's key alone while it is computing must not
        // strand it (the key is already taken, so nothing would ever draw it again).
        store.setSpatialView({ densitySmoothing: 2 });
        store.setSpatialView({ pointScale: 2 });
        await flush();
        expect(inScene()).toBe(1);
      });

      it('re-rasterises for a different selection of the same size', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered());
        store.setSpatialView({ densityVolume: true });
        await flush();
        const built = densityLayers(addVolume).length;

        // Two DIFFERENT selections, same count: keyed on the count alone this
        // looks unchanged, and the previous ROI's fields stay on screen.
        TestBed.inject(SpatialSelectionStore).set({ mask: Uint8Array.from([1, 1, 0, 0, 0, 0]), count: 2 });
        await flush();
        const afterFirst = densityLayers(addVolume).length;
        expect(afterFirst).toBeGreaterThan(built);

        TestBed.inject(SpatialSelectionStore).set({ mask: Uint8Array.from([0, 0, 0, 0, 1, 1]), count: 2 });
        await flush();
        expect(densityLayers(addVolume).length).toBeGreaterThan(afterFirst);
      });

      it('does not re-rasterise for a change that cannot alter the field', async () => {
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(clustered());
        store.setSpatialView({ densityVolume: true });
        await flush();
        const built = densityLayers(addVolume).length;

        // Point size is a cloud knob: rasterising again would cost seconds for a
        // field that cannot have changed.
        store.setSpatialView({ pointScale: 3 });
        await flush();
        expect(densityLayers(addVolume).length).toBe(built);

        // Bandwidth does change it.
        store.setSpatialView({ densitySmoothing: 3 });
        await flush();
        expect(densityLayers(addVolume).length).toBeGreaterThan(built);
      });
    });

    it('draws the cloud with x, y and z interleaved', async () => {
      const layers = await mount3d();
      expect(addPoints3D).toHaveBeenCalled();
      // x = i*10, y = i*20, z = i*30, laid out x-fastest, centred in their box.
      const positions = Array.from(named(layers, 'observations').positions);
      const expected = centredPositions(spatialDataset3d());
      expect(positions).toHaveLength(9);
      positions.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 4));
    });

    it('draws nothing when the observations have no z', async () => {
      // The plot type is gated on `requiresSpatial3d`, but a host can set the
      // type directly, and a 2D dataset must not be silently flattened onto z=0.
      const layers = await mount3d(spatialDataset());
      expect(layers).toHaveLength(0);
    });

    it('scales the marker size by pointScale', async () => {
      const layers = await mount3d();
      // Screen pixels here, not data units: the 3D layer sizes billboards in
      // screen space, so the data-unit radius does not carry over.
      expect(named(layers, 'observations').size).toBe(3);

      store.setSpatialView({ pointScale: 2 });
      await flush();
      expect(last(addPoints3D.mock.results.map((r) => r.value)).size).toBe(6);
    });

    it('gives each observation its own category colour, per point', async () => {
      // napari-js 0.15 takes per-point RGBA on the 3D layer (`colors`), so the palette goes in as
      // is; it used to be smuggled through the scalar channel as a stepped LUT.
      const column: CategoricalColumn = {
        meta: {
          kind: 'categorical',
          name: 'region',
          categories: ['A', 'B'],
          colors: ['#ff0000', '#0000ff'],
        },
        codes: new Uint16Array([0, 1, NO_CATEGORY]),
      };
      spatialPort.getColumn.mockResolvedValue(column);

      await mount3d();
      store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
      await flush();

      const layer = last(addPoints3D.mock.results.map((r) => r.value));
      expect(layer.colors).toBeInstanceOf(Float32Array);
      // What the shader draws, through napari-js's own CPU reference.
      expect(layer.colorAt(0)).toEqual([1, 0, 0, 1]); // category A
      expect(layer.colorAt(1)).toEqual([0, 0, 1, 1]); // category B
      // No category: the missing grey, and still opaque — the cloud dims by selection only.
      const [r, g, b, a] = layer.colorAt(2);
      expect([r, g, b].map((c: number) => Math.round(c * 255))).toEqual([150, 150, 150]);
      expect(a).toBe(1);

      // Back to a continuous colour source: the per-point colours give way to the colormap.
      spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([0, 5, 10]));
      store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
      await flush();
      expect(layer.colors).toBeNull();
    });

    it('colours a column with more categories than a 256-entry LUT could hold apart', async () => {
      // The stepped LUT kept at most 95 categories apart, and above that the cloud drew flat.
      // Per-point colours have no ceiling: 200 categories keep 200 colours (SPATIAL-11).
      const categories = Array.from({ length: 200 }, (_, i) => `c${i}`);
      const hex = (i: number) => `#${i.toString(16).padStart(2, '0')}0000`;
      const column: CategoricalColumn = {
        meta: { kind: 'categorical', name: 'many', categories, colors: categories.map((_c, i) => hex(i)) },
        codes: new Uint16Array([0, 198, 199]),
      };
      spatialPort.getColumn.mockResolvedValue(column);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await mount3d();
      store.setSpatialView({ colorBy: { kind: 'column', name: 'many' } });
      await flush();

      const layer = last(addPoints3D.mock.results.map((r) => r.value));
      const red = (i: number) => Math.round(layer.colorAt(i)[0] * 255);
      expect([red(0), red(1), red(2)]).toEqual([0, 198, 199]);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('windows a continuous column through the colormap', async () => {
      const column: ContinuousColumn = {
        meta: { kind: 'continuous', name: 'score' },
        values: Float32Array.from([0, 5, 10]),
      };
      spatialPort.getColumn.mockResolvedValue(column);

      await mount3d();
      store.setSpatialView({ colorBy: { kind: 'column', name: 'score' }, percentileClip: [0, 1] });
      await flush();

      const layer = last(addPoints3D.mock.results.map((r) => r.value));
      expect(Array.from(layer.values)).toEqual([0, 5, 10]);
      expect(layer.contrastLimits).toEqual([0, 10]);
    });

    it('never hands the shader a degenerate window', async () => {
      // Every value identical: a zero-width window would divide by zero when the
      // shader normalises, so it has to be widened.
      const column: ContinuousColumn = {
        meta: { kind: 'continuous', name: 'flat' },
        values: Float32Array.from([7, 7, 7]),
      };
      spatialPort.getColumn.mockResolvedValue(column);

      await mount3d();
      store.setSpatialView({ colorBy: { kind: 'column', name: 'flat' }, percentileClip: [0, 1] });
      await flush();

      const [lo, hi] = last(addPoints3D.mock.results.map((r) => r.value)).contrastLimits;
      expect(hi).toBeGreaterThan(lo);
    });

    it('mounts the region overlay so the ROI tools work in 3D', async () => {
      // REGRESSION: the 3D mount is deliberately thinner than the 2D one (no
      // image, no scale bar, no readback), and an earlier revision dropped region
      // drawing along with all that. The tools then showed in the toolbar and did
      // nothing — exactly the failure the 2D spatial mode shipped with once.
      await mount3d();
      const overlay = service.getRegionOverlay();
      expect(overlay).not.toBeNull();
      expect(() => overlay?.setMode('drawrect')).not.toThrow();
      expect(() => overlay?.setMode('none')).not.toThrow();
    });

    it('maps the pointer from client pixels into the canvas, wherever the canvas sits', async () => {
      // Regression (NAPARI-BOUNDARY-6): with the canvas anywhere but the page origin the 3D lasso
      // was drawn offset from the cursor. "World" is canvas-local px, which the overlay draws in
      // as they are (the svg shares the canvas's origin).
      await mount3d();
      const internals = service as unknown as {
        canvas: HTMLCanvasElement;
        viewer: unknown;
        tools: {
          screenSpaceViewer(v: unknown): {
            canvasToWorld(x: number, y: number): [number, number];
            canvasTransform(): readonly number[];
          };
        };
      };
      jest
        .spyOn(internals.canvas, 'getBoundingClientRect')
        .mockReturnValue({ left: 100, top: 50, width: 300, height: 150 } as DOMRect);
      const screen = internals.tools.screenSpaceViewer(internals.viewer);
      expect(screen.canvasToWorld(130, 70)).toEqual([30, 20]);
      expect(screen.canvasTransform()).toEqual([1, 0, 0, 1, 0, 0]);
    });

    /** A lasso drawn in the 3D view: committed through its overlay, as the drawing tools do. */
    const lasso = (x: number, y: number) =>
      (
        service.getRegionOverlay() as unknown as {
          commitRectangle(x: number, y: number, w: number, h: number): void;
        }
      ).commitRectangle(x, y, 5, 5);

    it('an orbit clears only the regions drawn in 3D, not the ones it found or was given', async () => {
      // Regression (NAPARI-SVC-11): every camera change with any region present emptied the
      // app-wide RegionStore — including the image's own regions, which have nothing to do
      // with a screen-space lasso. And regions put in the store after the view mounted (the
      // structures a tree click takes from an imported atlas) are image-space too: an orbit
      // deleting them lost them for good.
      regionStore.setRegions([{ bounds: { x: 1, y: 2, width: 3, height: 4 } }] as never, true, true);
      const [found] = regionStore.getRegions();
      await mount3d();
      lasso(10, 10);
      regionStore.addRegion({ bounds: { x: 40, y: 40, width: 5, height: 5 } } as never);
      const given = regionStore.getRegions().at(-1)!;
      expect(regionStore.getRegions()).toHaveLength(3);

      const { camera3d } = (service as unknown as { viewer: Viewer }).viewer;
      camera3d.orbit(0.1, 0);
      expect(regionStore.getRegions().map((r) => r.id)).toEqual([found.id, given.id]);
    });

    it("a replot takes the old view's lassos down with it, and nothing else", async () => {
      // Review of #59: the overlay's record of its lassos went with it on a replot (even of the same
      // image, in place), leaving them in the store unowned - hidden by the new overlay, beyond an
      // orbit's reach, and still feeding "Select from ROIs" with a gone camera's coordinates.
      regionStore.setRegions([{ bounds: { x: 1, y: 2, width: 3, height: 4 } }] as never, true, true);
      const [found] = regionStore.getRegions();
      await mount3d();
      lasso(10, 10);
      regionStore.addRegion({ bounds: { x: 40, y: 40, width: 5, height: 5 } } as never);
      const given = regionStore.getRegions().at(-1)!;
      expect(regionStore.getRegions()).toHaveLength(3);

      const loaded = await service.load(imageInfo(), 0);
      await service.plot('spatial3d-host', loaded, imageInfo(), 600, PlotType.SPATIAL_OMICS_3D, true);
      await flush();
      // What ROI selection reads: the image's own region and the one given, no stale lasso.
      expect(regionStore.getRegions().map((r) => r.id)).toEqual([found.id, given.id]);
      // And the new view draws none of them (they are image-space).
      const overlay = service.getRegionOverlay() as unknown as { redraw(): void; svg: SVGSVGElement };
      overlay.redraw();
      expect(overlay.svg.querySelectorAll('rect[vector-effect="non-scaling-stroke"]').length).toBe(0);
    });

    it('draws only its own lassos over the cloud, not image-space regions flat at canvas pixels', async () => {
      // Regression: an atlas imported onto the volume, its structures taken into the store by a
      // tree click, was drawn flat in the corner of the 3D view at its image coordinates.
      regionStore.setRegions([{ bounds: { x: 1, y: 2, width: 3, height: 4 } }] as never, true, true);
      await mount3d();
      regionStore.addRegion({ bounds: { x: 40, y: 40, width: 5, height: 5 } } as never);
      lasso(10, 10);
      const overlay = service.getRegionOverlay() as unknown as { redraw(): void; svg: SVGSVGElement };
      overlay.redraw();
      const drawn = Array.from(overlay.svg.querySelectorAll('rect[vector-effect="non-scaling-stroke"]'));
      expect(drawn.map((r) => r.getAttribute('x'))).toEqual(['10']);
    });

    it('projects observations to canvas pixels through the 3D camera', async () => {
      const layers = await mount3d();
      const projected = service.getSpatialScreenProjection(spatialDataset3d().observations);
      expect(projected).not.toBeNull();
      expect(projected!.length).toBe(3 * 2);
      // Each cloud position through the camera's view-projection (column-major) and the
      // perspective divide, then NDC -> canvas: x = (nx/2 + 0.5)*w, y = (1 - (ny/2 + 0.5))*h.
      // The y flip is the part worth pinning: NDC points up, canvas points down, and getting
      // it backwards would silently mirror every selection.
      const viewer = (service as unknown as { viewer: Viewer }).viewer;
      const w = 300;
      const h = 150;
      expect(viewer.viewportSize()).toEqual([w, h]);
      const m = viewer.camera3d.viewProjection(w, h);
      const positions = last(layers).positions as Float32Array;
      for (let i = 0; i < 3; i++) {
        const [x, y, z] = positions.subarray(i * 3, i * 3 + 3);
        const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
        const nx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / cw;
        const ny = (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw;
        expect(projected![i * 2]).toBeCloseTo((nx * 0.5 + 0.5) * w, 3);
        expect(projected![i * 2 + 1]).toBeCloseTo((1 - (ny * 0.5 + 0.5)) * h, 3);
      }
    });

    describe('reference volume', () => {
      it('adds the volume with the declared dimensions and voxel size', async () => {
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;

        await mount3d(spatialDatasetVolume());

        expect(addVolume).toHaveBeenCalled();
        const layer = addVolume.mock.results.at(-1)?.value;
        expect([layer.width, layer.height, layer.depth]).toEqual([4, 6, 10]);
        expect(layer.voxelSize).toEqual([100, 200, 400]);
        // Translucent, not MIP: a maximum-intensity projection of an averaged
        // template is a flat shell that hides the very points it is backing.
        expect(layer.rendering).toBe('translucent');
        expect(layer.opacity).toBeLessThan(1);
      });

      it('offsets the cloud by HALF THE BOX so it sits inside the volume', async () => {
        // The load-bearing bit. napari-js centres a volume's box on the world
        // origin, while observations are in the volume's frame with its near
        // corner AT the origin — so the points have to move by half the box or
        // the cloud floats outside the anatomy by half a brain.
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        const layers = await mount3d(spatialDatasetVolume());

        const half = [(4 * 100) / 2, (6 * 200) / 2, (10 * 400) / 2];
        const obs = spatialDataset3d().observations;
        const z = obs.z!;
        const positions = named(layers, 'observations').positions;
        for (let i = 0; i < obs.count; i++) {
          expect(positions[i * 3]).toBeCloseTo(obs.x[i] - half[0], 3);
          expect(positions[i * 3 + 1]).toBeCloseTo(obs.y[i] - half[1], 3);
          expect(positions[i * 3 + 2]).toBeCloseTo(z[i] - half[2], 3);
        }
      });

      it('centres the cloud in its density box when there is no volume', async () => {
        // The box the axes are drawn on, and the Z stretch works about: measured from the
        // coordinate origin, as a volume's is, so a density volume lines up with it too.
        const layers = await mount3d(spatialDataset3d());
        const expected = centredPositions(spatialDataset3d());
        const positions = named(layers, 'observations').positions;
        expect(positions[3]).toBeCloseTo(expected[3], 3);
        expect(positions[3]).not.toBeCloseTo(spatialDataset3d().observations.x[1], 1);
      });

      it('draws the cloud anyway when the volume fails to load', async () => {
        // A backdrop is a nicety; losing it must not cost the data.
        spatialPort.getVolume = jest.fn().mockRejectedValue(new Error('503'));
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

        const layers = await mount3d(spatialDatasetVolume());

        expect(named(layers, 'observations')).toBeDefined();
        // ...in the volume's box all the same: it is the dataset's frame, loaded or not.
        expect(named(layers, 'observations').positions[3]).toBeCloseTo(
          spatialDataset3d().observations.x[1] - 200,
          3,
        );
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
      });

      it('keeps the highlight on the offset geometry, not beside it', async () => {
        // When the highlight was its own layer, it had to be offset into the volume's
        // centred box independently — and if only one of the two was, a selection appeared
        // half a brain away from the points it selected. A per-point alpha cannot drift:
        // it indexes the same positions the cloud is drawn from.
        spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
        await mount3d(spatialDatasetVolume());
        TestBed.inject(SpatialSelectionStore).set({
          mask: Uint8Array.from([0, 1, 0]),
          count: 1,
        });
        await flush();

        const cloud = named(
          addPoints3D.mock.results.map((r) => r.value),
          'observations',
        );
        const obs = spatialDataset3d().observations;
        // The highlighted point is entry 1 of the SAME position array.
        expect(cloud.alphas![1]).toBe(1);
        expect(Array.from(cloud.positions!.slice(3, 6))).toEqual([
          obs.x[1] - (4 * 100) / 2,
          obs.y[1] - (6 * 200) / 2,
          obs.z![1] - (10 * 400) / 2,
        ]);
      });
    });

    it('shows a scale bar when the dataset declares its unit', async () => {
      // Measured at the orbit pivot through the camera's own scale, not a re-derived formula
      // (NAPARI-BOUNDARY-26).
      const worldPerPixel = jest.spyOn(Camera3D.prototype, 'worldPerPixel');
      const layers = await mount3d({ ...spatialDataset3d(), micronsPerUnit: 1 });
      expect(layers.length).toBeGreaterThan(0);
      // Rendered into the plot host, so its presence is observable from the DOM
      // rather than through a private field.
      expect(document.getElementById('spatial3d-host')?.textContent).toMatch(/µm|nm|mm|cm/);
      expect(worldPerPixel).toHaveBeenCalled();
    });

    it('shows NO scale bar when the coordinate unit is unknown', async () => {
      // A bar labelled in microns over unknown units reads as a measurement, and
      // is worse than no bar at all.
      await mount3d(spatialDataset3d());
      expect(document.getElementById('spatial3d-host')?.textContent ?? '').not.toMatch(/µm|nm|mm|cm/);
    });

    it('highlights a selection with a per-point alpha, in the one layer', async () => {
      // This used to be two layers — the selected subset drawn again on top at full
      // opacity while the parent dropped to the muted level — because napari-js had one
      // opacity for the whole cloud. napari-js >= 0.14 has per-point alpha and size, so
      // the same reading comes out of a single layer and a single draw.
      const layers = await mount3d();
      const cloud = named(layers, 'observations');
      expect(cloud.opacity).toBe(1);
      expect(cloud.alphas).toBeNull(); // nothing selected: uniformly opaque

      TestBed.inject(SpatialSelectionStore).set({
        mask: Uint8Array.from([0, 1, 0]),
        count: 1,
      });
      await flush();

      const all = addPoints3D.mock.results.map((r) => r.value);
      expect(named(all, 'selected')).toBeUndefined(); // no second layer any more
      const after = named(all, 'observations');
      // The layer-wide opacity stays the view's; the muting is per point.
      expect(after.opacity).toBe(1);
      // toBeCloseTo per element: the alphas live in a Float32Array, and the muted
      // constant is not f32-exact.
      expect(after.alphas![0]).toBeCloseTo(DEFAULT_MUTED_OPACITY, 6);
      expect(after.alphas![1]).toBe(1);
      expect(after.alphas![2]).toBeCloseTo(DEFAULT_MUTED_OPACITY, 6);
      // ...and the selected marker is drawn larger, so a small selection is findable
      // inside a large cloud rather than merely brighter.
      expect(after.sizes![1]).toBeGreaterThan(after.sizes![0]);
    });
  });

  describe('Volume / Isosurface world box', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    /** Mount the volume view over `info` and return the volume layer built.
     *  A `tiled: false` stack fetches each slice through SimpleSliceAccessService
     *  (HttpClient), not the raw `globalThis.fetch` this suite mocks — so stub it
     *  here, or the assembly awaits responses that never come. */
    async function mountVolume(info: IImageInfo) {
      jest.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(of(new Blob()));
      const addVolume = jest.spyOn(Viewer.prototype, 'addVolume') as jest.SpiedFunction<Viewer['addVolume']>;
      const div = document.createElement('div');
      div.id = 'vol-box-host';
      document.body.appendChild(div);
      const loaded = await service.load(info, 0);
      await service.plot('vol-box-host', loaded, info, 600, PlotType.NAPARI_VOLUME);
      await flush();
      const layer = addVolume.mock.results.at(-1)?.value;
      document.body.removeChild(div);
      return layer;
    }

    it('takes its voxels from the IMAGE STACK, not from a spatial dataset', async () => {
      // These modes raymarch the stack and nothing else. A 3D omics dataset reaches
      // them because its registered volume is published AS a grayscale z-stack
      // image — not through a second voxel source behind the same modes.
      spatialPort.getVolume = jest.fn().mockResolvedValue(new Uint8Array(4 * 6 * 10));
      dataset$.next(spatialDatasetVolume());

      await mountVolume(imageInfo());

      expect(spatialPort.getVolume).not.toHaveBeenCalled();
    });

    it('gives a stack that declares mppX/Y/Z its true physical proportions', async () => {
      // 40 x 40 x 200 µm voxels: the box has to come out 11 x 11 x 15.2 mm, or the
      // anatomy renders as a cube-aspect brick.
      const layer = await mountVolume(
        imageInfo({
          // `tiled: false` is the shape a published volume image has: complete
          // per-slice images, no server pyramid to describe.
          tiled: false,
          urls: Array.from({ length: 76 }, (_, z) => `u${z}`),
          imageMeta: [{ channelCount: 1, rgbChannels: 1, x: 275, y: 275, z: 76, mppX: 40, mppY: 40, mppZ: 200 }],
        }),
      );

      // voxelSize maps the SAMPLED grid onto the world box, so the box itself is
      // voxelSize x sampled dims — the assertion that survives any decimate factor.
      const [vx, vy, vz] = layer.voxelSize;
      expect(vx * layer.width).toBeCloseTo(275 * 40, 3);
      expect(vy * layer.height).toBeCloseTo(275 * 40, 3);
      expect(vz * layer.depth).toBeCloseTo(76 * 200, 3);
      // Anisotropic, and in the right direction: z voxels are the long ones.
      expect(vz / vx).toBeGreaterThan(1);
    });

    it("takes a stack's slice spacing from the server's tile descriptor", async () => {
      // jit-service reports a NRRD volume's voxel spacing in /tiles/info, not in the image metadata.
      jest.spyOn(NapariTileClient.prototype, 'currentDescriptor').mockReturnValue({
        width: 275,
        height: 275,
        tileSize: 512,
        levels: [{ res: 0, width: 275, height: 275 }],
        mppX: 40,
        mppY: 40,
        mppZ: 200,
      } as TileDescriptor);
      const layer = await mountVolume(
        imageInfo({
          tiled: false,
          urls: Array.from({ length: 76 }, (_, z) => `u${z}`),
          imageMeta: [{ channelCount: 1, rgbChannels: 1, x: 275, y: 275, z: 76 }],
        }),
      );

      const [vx, , vz] = layer.voxelSize;
      expect(vx * layer.width).toBeCloseTo(275 * 40, 3);
      expect(vz * layer.depth).toBeCloseTo(76 * 200, 3);
      const labels = (
        service as unknown as {
          scene: { axesLabels: (v: { width: number; height: number; depth: number }) => { text: string }[] };
        }
      ).scene
        .axesLabels({ width: 1, height: 1, depth: 1 })
        .map((l) => l.text);
      expect(labels[2]).toBe('Z · 1.5 cm');
    });

    it('labels the axes from the physical extent, once — not the world box', async () => {
      // Regression: the label maths read a pixel count off the world box and
      // multiplied by mpp. Once the box is physical (µm) that scaled it twice —
      // 11 mm of mouse brain came out as "44.0 cm" — and Z, never physical at all,
      // read "76 px" for a volume that knows it is 15.2 mm deep.
      await mountVolume(
        imageInfo({
          tiled: false,
          urls: Array.from({ length: 76 }, (_, z) => `u${z}`),
          imageMeta: [{ channelCount: 1, rgbChannels: 1, x: 275, y: 275, z: 76, mppX: 40, mppY: 40, mppZ: 200 }],
        }),
      );

      const labels = (
        service as unknown as {
          scene: { axesLabels: (v: { width: number; height: number; depth: number }) => { text: string }[] };
        }
      ).scene
        .axesLabels({ width: 1, height: 1, depth: 1 })
        .map((l) => l.text);

      // 275 x 40 µm = 11 000 µm and 76 x 200 µm = 15 200 µm, formatted in cm at
      // this scale — a mouse brain, not the 44.0 cm the double-scaled label gave.
      expect(labels[0]).toBe('X · 1.1 cm');
      expect(labels[1]).toBe('Y · 1.1 cm');
      expect(labels[2]).toBe('Z · 1.5 cm');
    });

    it('prints an axis length that rounds to a whole number without a trailing .0, as the scale bar', async () => {
      // 275 x 14.6 µm = 4015 µm reads "4 mm" (it read "4.0 mm", where a 2000 µm axis read "2 mm").
      await mountVolume(
        imageInfo({
          tiled: false,
          urls: Array.from({ length: 8 }, (_, z) => `u${z}`),
          imageMeta: [{ channelCount: 1, rgbChannels: 1, x: 275, y: 100, z: 8, mppX: 14.6, mppY: 20 }],
        }),
      );

      const labels = (
        service as unknown as {
          scene: { axesLabels: (v: { width: number; height: number; depth: number }) => { text: string }[] };
        }
      ).scene
        .axesLabels({ width: 1, height: 1, depth: 1 })
        .map((l) => l.text);

      expect(labels[0]).toBe('X · 4 mm');
      expect(labels[1]).toBe('Y · 2 mm');
    });

    it('labels Z in slices when the stack declares no slice spacing', async () => {
      await mountVolume(
        imageInfo({
          tiled: false,
          urls: Array.from({ length: 8 }, (_, z) => `u${z}`),
          imageMeta: [{ channelCount: 1, rgbChannels: 1, x: 275, y: 275, z: 8, mppX: 40, mppY: 40 }],
        }),
      );

      const labels = (
        service as unknown as {
          scene: { axesLabels: (v: { width: number; height: number; depth: number }) => { text: string }[] };
        }
      ).scene
        .axesLabels({ width: 1, height: 1, depth: 1 })
        .map((l) => l.text);

      expect(labels[0]).toBe('X · 1.1 cm');
      expect(labels[2]).toBe('Z · 8 px'); // unknown thickness — say so, don't invent one
    });

    it('falls back to the shape-only reference box when no slice spacing is declared', async () => {
      // Most stacks (a WSI z-series) have no mppZ to offer. The box is then chosen
      // to be independent of the decimate factor rather than physically true.
      const layer = await mountVolume(
        imageInfo({
          tiled: false,
          urls: Array.from({ length: 8 }, (_, z) => `u${z}`),
          imageMeta: [{ channelCount: 1, rgbChannels: 1, x: 275, y: 275, z: 8, mppX: 40, mppY: 40 }],
        }),
      );

      const [vx, , vz] = layer.voxelSize;
      // Depth spans the slice count, not a physical extent.
      expect(vz * layer.depth).toBeCloseTo(8, 3);
      expect(vx * layer.width).not.toBeCloseTo(275 * 40, 3);
    });
  });

  describe('SPATIAL_OMICS mode', () => {
    /** Let the async colour resolution settle (a gene fetch is a round-trip). */
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    let addPoints: jest.SpyInstance;

    /** Mount the spatial mode with `dataset` published, and return the layer built. */
    async function mount(dataset: SpatialDataset | null = spatialDataset()) {
      return mountSpatial(dataset);
    }
    async function mountSpatial(dataset: SpatialDataset | null) {
      // Replace any host from an earlier mount, as the 3D helper does: overlays
      // attach to it, and `getElementById` would keep returning the FIRST stale
      // one — so a test would assert against a previous test's overlay.
      document.getElementById('spatial-host')?.remove();
      const div = document.createElement('div');
      div.id = 'spatial-host';
      document.body.appendChild(div);
      dataset$.next(dataset);
      const loaded = await service.load(imageInfo(), 0);
      await service.plot('spatial-host', loaded, imageInfo(), 600, PlotType.SPATIAL_OMICS);
      await flush();
      return addPoints.mock.results.at(-1)?.value;
    }

    beforeEach(() => {
      addPoints = jest.spyOn(Viewer.prototype, 'addPoints');
    });

    /** Layers currently in the viewer's scene. */
    const viewerLayers = () =>
      ((service as unknown as { viewer: { layers: { items: readonly unknown[] } } }).viewer?.layers.items ??
        []) as readonly unknown[];

    /** Mount with the stack opened on slice `z`, as a volume-backed dataset does. */
    async function mountAt(dataset: SpatialDataset, z: number) {
      const div = document.createElement('div');
      div.id = 'spatial-slice-host';
      document.body.appendChild(div);
      dataset$.next(dataset);
      const loaded = await service.load(imageInfo(), z);
      await service.plot('spatial-slice-host', loaded, imageInfo(), 600, PlotType.SPATIAL_OMICS);
      await flush();
      return addPoints.mock.results.at(-1)?.value;
    }

    it('draws no markers while the cells are drawn: the observations are one or the other', async () => {
      const cells = {
        ...spatialDataset(),
        polygonTiles: { bounds: [0, 0, 1, 1], levels: [], sets: [{ name: 'cell', label: 'Cells' }] },
      } as unknown as SpatialDataset;
      const layer = await mount(cells);
      // Cells drawn automatically for data that has them: no markers.
      expect(layer.visible).toBe(false);
      store.setSpatialView({ showCells: false });
      await flush();
      expect((addPoints.mock.results.at(-1)?.value ?? layer).visible).toBe(true);
      store.setSpatialView({ showCells: true });
      await flush();
      expect((addPoints.mock.results.at(-1)?.value ?? layer).visible).toBe(false);
    });

    it('draws the markers at every zoom: never under the screen floor, nor dropped as outlines come and go', async () => {
      const layer = await mount();
      expect(layer.minScreenSize).toBe(SPATIAL_MARKER_MIN_SCREEN_PX);
      expect(layer.visible).toBe(true);
      // Outlines coming on screen (zoomed in past the outline threshold) leave the markers drawn.
      const scene = (
        service as unknown as { scene: { session: { tiles: unknown }; polygonsShownChanged(): void } }
      ).scene;
      const tiles = scene.session.tiles as { cells: { polygonsShown: boolean } } | null;
      expect(tiles).not.toBeNull();
      tiles!.cells.polygonsShown = true;
      expect((tiles as unknown as { outlinesShown: boolean }).outlinesShown).toBe(true);
      scene.polygonsShownChanged();
      expect(layer.visible).toBe(true);
      // The Observations switch hides them.
      store.setSpatialView({ showPoints: false });
      await flush();
      expect((addPoints.mock.results.at(-1)?.value ?? layer).visible).toBe(false);
    });

    describe('a dataset that brings no image', () => {
      /**
       * Exercised directly against a viewer of its own rather than through a mount: this
       * suite's image fixture carries no urls, so no image layer is ever built and an
       * assertion over "the image layers" would pass on an empty list — which is how the
       * first version of these tests passed while proving nothing.
       */
      const scene = () => {
        const viewer = new Viewer({ canvas: document.createElement('canvas') });
        const pixel = () =>
          ({ kind: 'typed', width: 1, height: 1, channels: 1, dtype: 'uint8', data: new Uint8Array(1) }) as const;
        const layers = [viewer.addImage(pixel()), viewer.addPoints([[0, 0]]), viewer.addImage(pixel())];
        return { layers, viewer };
      };
      /** The spatial scene, unmounted: hiding reads only its session and its own gene map. */
      let spatialScene: Spatial2dScene;
      const session = () => (service as unknown as { spatial: SpatialSession }).spatial;
      beforeEach(() => {
        spatialScene = new Spatial2dScene({} as SceneContext, session());
      });
      const hide = (viewer: unknown, hasPixels: boolean) =>
        spatialScene.hideForeignImage(viewer as never, hasPixels);

      it('hides every image layer for a dataset that brings none', () => {
        // The host's viewer keeps whatever was last loaded, and for a dataset that
        // registers onto no image that picture is unrelated. Being in image PIXELS
        // against coordinates in the dataset's own units it is magnified about a
        // hundredfold, so it hides in its own corner at the fitted zoom and turns up
        // only when you zoom out.
        const { layers, viewer } = scene();
        hide(viewer, false);
        expect(layers.filter((l) => l.kind === 'image').map((l) => l.visible)).toEqual([false, false]);
      });

      it('leaves the observations alone', () => {
        const { layers, viewer } = scene();
        hide(viewer, false);
        expect(layers.find((l) => l.kind === 'points')!.visible).toBe(true);
      });

      it("leaves the tile layers' density raster alone when the tissue is hidden", () => {
        // The density map is an image layer as well, but it is data: the Images toggle
        // must not take it down with the slide.
        const { layers, viewer } = scene();
        const density = layers[2];
        const owned = { owns: (l: unknown) => l === density };
        (session() as unknown as { tileLayers: unknown }).tileLayers = owned;
        hide(viewer, false);
        expect(layers[0].visible).toBe(false);
        expect(density.visible).toBe(true);
        (session() as unknown as { tileLayers: unknown }).tileLayers = null;
      });

      it('leaves the gene map alone when the tissue is hidden', () => {
        // Regression (NAPARI-SVC-6): the gene map is an ImageLayer too, so the Images toggle
        // took it down with the slide — though, like the density raster, it is data.
        const { layers, viewer } = scene();
        const geneMap = layers[2];
        spatialScene.geneMapLayer = geneMap as never;
        hide(viewer, false);
        expect(layers[0].visible).toBe(false);
        expect(geneMap.visible).toBe(true);
      });

      it('shows the image for a dataset that owns one', () => {
        // The observations belong ON that tissue; hiding it would remove the point of
        // the mode. Hidden rather than removed, so this can restore it when a
        // registered dataset follows an unregistered one.
        const { layers, viewer } = scene();
        hide(viewer, false);
        hide(viewer, true);
        expect(layers.filter((l) => l.kind === 'image').map((l) => l.visible)).toEqual([true, true]);
      });

      it("hands the shown tissue's layers back to its channel states", () => {
        // Showing every image layer of a multichannel image also showed the channels switched
        // off: a 22-channel plate opened with all 22 drawn (and fetched) although four were on.
        const reapply = jest
          .spyOn(Image2dScene.prototype, 'reapplyDisplayState')
          .mockImplementation(() => undefined);
        const { viewer } = scene();
        hide(viewer, true);
        expect(reapply).toHaveBeenCalledTimes(1);
        reapply.mockClear();
        hide(viewer, false);
        expect(reapply).not.toHaveBeenCalled();
        reapply.mockRestore();
      });

      it('is actually invoked when the observations are drawn', async () => {
        // The tests above exercise the method directly, because this suite's image
        // fixture has no urls and so builds no image layer to assert over. That leaves
        // the WIRING uncovered — deleting the call kept them all green — so pin it.
        const spy = jest.spyOn(Spatial2dScene.prototype, 'hideForeignImage');
        await mount();
        expect(spy).toHaveBeenCalled();
        // …and told that this dataset brings no pixels of its own.
        expect(spy.mock.calls.at(-1)?.[1]).toBe(false);

        spy.mockClear();
        await mount({
          ...spatialDataset(),
          imageRef: { imageId: 'demo-brain-tissue', scale: [1, 1], translate: [0, 0] },
        });
        expect(spy.mock.calls.at(-1)?.[1]).toBe(true);
        spy.mockRestore();
      });

      it('draws the observations with no image loaded at all, never asking for one', async () => {
        // A host's first view can be an image-less dataset (jit-ui opening a Xenium zip): the
        // visualizer then plots with no loaded image, and there is nothing to render under it.
        const render = jest.spyOn(Image2dScene.prototype, 'render');
        const scaleBar = jest.spyOn(Image2dScene.prototype, 'installScaleBar');
        document.getElementById('spatial-host')?.remove();
        const div = document.createElement('div');
        div.id = 'spatial-host';
        document.body.appendChild(div);
        dataset$.next(spatialDataset());
        await service.plot('spatial-host', null, imageInfo(), 600, PlotType.SPATIAL_OMICS);
        await flush();
        expect(render).not.toHaveBeenCalled();
        // No image, so no scale: the last image's would describe something else.
        expect(scaleBar).not.toHaveBeenCalled();
        expect(addPoints).toHaveBeenCalled();
        render.mockRestore();
        scaleBar.mockRestore();
      });

      it('asks for a redraw, or the change would not be on screen until something else did', () => {
        const { viewer } = scene();
        const requestRender = jest.spyOn(viewer, 'requestRender');
        hide(viewer, false);
        expect(requestRender).toHaveBeenCalled();
      });
    });

    describe('the observation gene filter', () => {
      /** The markers' alpha per observation. */
      const alphas = (layer: { faceColor: Float32Array }) =>
        Array.from({ length: layer.faceColor.length / 4 }, (_, i) => layer.faceColor[4 * i + 3] > 0);

      it('keeps the markers as drawn, and says so, when a filter gene cannot be read', async () => {
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([0, 1, 0]));
        const layer = await mount();
        store.setSpatialView({ observationGenes: ['G'], observationGenesColorBy: false });
        await flush();
        expect(alphas(layer)).toEqual([false, true, false]);

        spatialPort.getFeatureVector.mockRejectedValue(new Error('503'));
        store.setSpatialView({ observationGenes: ['H'] });
        await flush();
        // Not the flat, unfiltered fallback a colour gets: the filter is not dropped.
        expect(alphas(layer)).toEqual([false, true, false]);
        expect(service.geneFilterFailed$.value).toBe(true);
      });

      it('keeps a valid filter when only the colouring by gene fails', async () => {
        const layer = await mount();
        spatialPort.getFeatureVector
          .mockResolvedValueOnce(new Float32Array([1, 0, 1]))
          .mockRejectedValueOnce(new Error('503'));
        store.setSpatialView({ observationGenes: ['G2'], observationGenesColorBy: true });
        await flush();
        expect(alphas(layer)).toEqual([true, false, true]);
        expect(service.geneFilterFailed$.value).toBe(false);
      });
    });

    describe('over a volume-backed 3D dataset', () => {
      /** Observations at x/y (0,0), (10,20), (20,40) with z 0, 500, 900 — which on
       *  400-deep planes is slice 0, 1 and 2. */
      const sliced = (): SpatialDataset => {
        const base = spatialDatasetVolume(3);
        return {
          ...base,
          observations: { ...base.observations, z: new Float32Array([0, 500, 900]) },
        };
      };

      it("draws only the displayed plane's observations, in the slice pixel grid", async () => {
        const layer = await mountAt(sliced(), 1);

        // Just observation 1 — the other two are other sections, and drawing them
        // would pile the specimen's whole depth onto one plane.
        expect(Array.from(layer.positions)).toEqual([10, 20]);
        // Coordinates stay data-space; the volume's affine puts them in the
        // slice's pixels (voxels are 100 x 200 wide, near corner at the origin).
        expect(layer.scale).toEqual([1 / 100, 1 / 200]);
        expect(layer.translate).toEqual([0, 0]);
      });

      it('names the observation a marker on the plane stands for', async () => {
        // The layer holds the plane's observations only, in its own packing: the pick's index is
        // a DRAWN index, and naming it without the mapping would name observation 0.
        jest
          .spyOn(Viewer.prototype, 'canvasToWorld')
          .mockImplementation((cx: number, cy: number) => [cx, cy] as [number, number]);
        spatialPort.getColumn.mockResolvedValue({
          meta: { kind: 'categorical', name: 'region', categories: ['Cortex', 'Thalamus', 'Striatum'] },
          codes: new Uint16Array([0, 1, 2]),
        });
        document.getElementById('spatial-slice-host')?.remove();
        await mountAt(sliced(), 1);
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();

        // Observation 1, at data (10, 20), is world (0.1, 0.1) in the slice's pixel grid.
        const host = document.getElementById('spatial-slice-host')!;
        host.dispatchEvent(new MouseEvent('pointermove', { clientX: 0.1, clientY: 0.1, bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
        expect(host.querySelector('div[style*="z-index: 6"]')?.textContent).toContain('Thalamus');
      });

      it('follows a scrub to the new plane', async () => {
        await mountAt(sliced(), 1);
        service.setZIndex(2);
        await flush();

        expect(Array.from(addPoints.mock.results.at(-1)?.value.positions)).toEqual([20, 40]);
      });

      it('re-adds a marker layer the image render cleared out of the scene', async () => {
        const layer = await mountAt(sliced(), 1);
        expect(viewerLayers()).toContain(layer);

        // What napari's image view does on EVERY render: empty the layer list. The
        // service's cached handle is now detached, and mutating it draws nothing.
        (service as unknown as { viewer: { layers: { clear(): void } } }).viewer.layers.clear();
        expect(viewerLayers()).toHaveLength(0);

        // A display-only change, so nothing about the marker key changed — the
        // fast path would mutate the detached layer and leave the plane empty.
        store.setSpatialView({ pointScale: 3 });
        await flush();

        const next = addPoints.mock.results.at(-1)?.value;
        expect(next).not.toBe(layer);
        expect(viewerLayers()).toContain(next);
        expect(Array.from(next.positions)).toEqual([10, 20]);
      });

      it('redraws the markers only AFTER the image render that clears them', async () => {
        await mountAt(sliced(), 1);
        // The stitched branch, which is what a volume-backed dataset takes: its
        // slices are blob images, not a server pyramid. (The tiled branch only
        // moves `dims.z` — no render, so nothing clears the markers there.)
        const scene = (service as unknown as { scene: Spatial2dScene }).scene;
        const image = scene.image;
        image.tiled = false;
        const order: string[] = [];
        jest.spyOn(image, 'render').mockImplementation(async () => {
          order.push('image');
        });
        jest
          .spyOn(scene as unknown as { rebuild: (...a: unknown[]) => Promise<void> }, 'rebuild')
          .mockImplementation(async () => {
            order.push('markers');
          });

        service.setZIndex(2);
        await flush();

        // Markers first would put them under the clear the render performs, which
        // is exactly how a scrubbed plane ended up with no observations on it.
        expect(order).toEqual(['image', 'markers']);
      });

      it('floors the marker diameter so a sub-pixel cell still shows', async () => {
        const ds = sliced();
        // 2-unit radius on a 100-unit voxel grid: drawn to scale that is 1/25 of a
        // pixel, and the section would come up empty.
        const layer = await mountAt({ ...ds, observations: { ...ds.observations, radius: 2 } }, 1);
        expect(Array.from(layer.size as Float32Array)).toEqual([1.5 * 100]);
      });

      it('gathers per-point colours down to the drawn subset', async () => {
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['A', 'B', 'C'],
            colors: ['#ff0000', '#00ff00', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 2]),
        });
        await mountAt(sliced(), 1);
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();

        const layer = addPoints.mock.results.at(-1)?.value;
        // One colour, and it is observation 1's — a colour array still indexed by
        // the whole dataset would paint this point red.
        expect(layer.faceColor).toBeInstanceOf(Float32Array);
        expect(layer.faceColor).toHaveLength(4);
        expect(Array.from(layer.faceColor.slice(0, 3))).toEqual([0, 1, 0]);
      });

      it('keeps one broadcast colour for the drawn plane when nothing colours the cells', async () => {
        // A single RGBA tuple is an array too: "gathering" it down to the plane's observations
        // indexed into its four NUMBERS and handed napari a one-number colour.
        const layer = await mountAt(sliced(), 1);
        expect(Array.isArray(layer.faceColor)).toBe(true);
        expect(layer.faceColor).toHaveLength(4);
        expect(typeof layer.faceColor[0]).toBe('number');
      });

      it('leaves a dataset with a real imageRef drawing every observation', async () => {
        const ds = sliced();
        const layer = await mountAt({ ...ds, imageRef: { imageId: 'tissue', scale: [2, 2] } }, 1);
        // Its coordinates are already the image's pixels and there is one section:
        // nothing to filter, and the dataset's own affine still wins.
        expect(Array.from(layer.positions)).toEqual([0, 0, 10, 20, 20, 40]);
        expect(layer.scale).toEqual([2, 2]);
      });

      it("draws the region set's plane shown over a real imageRef, as the slider moves", async () => {
        const ds = { ...sliced(), imageRef: { imageId: 'tissue', scale: [2, 2] } } as SpatialDataset;
        // The planes are the region set's (its sliceZ); the image keeps its one slice.
        service.setRegionPlanes([0, 450, 900]);
        service.setRegionPlane(1);
        let layer = await mountAt(ds, 0);
        expect(Array.from(layer.positions)).toEqual([10, 20]);
        expect(layer.scale).toEqual([2, 2]);

        service.setRegionPlane(2);
        await flush();
        layer = addPoints.mock.results.at(-1)?.value;
        expect(Array.from(layer.positions)).toEqual([20, 40]);

        // No planes: every observation again.
        service.setRegionPlanes(null);
        await flush();
        layer = addPoints.mock.results.at(-1)?.value;
        expect(Array.from(layer.positions)).toEqual([0, 0, 10, 20, 20, 40]);
      });
    });

    describe('gene map', () => {
      const geneMapLayers = (addImage: jest.SpyInstance) =>
        addImage.mock.calls.filter((c) => /gene map/.test(String((c[1] as { name?: string })?.name)));
      /** The map is estimated on the displayed image's grid, so its dataset registers onto one. */
      const registered = (): SpatialDataset => ({
        ...spatialDataset(),
        imageRef: { imageId: 'tissue', scale: [1, 1], translate: [0, 0] },
      });
      const mount = () => mountSpatial(registered());

      it('draws no map for a dataset that registers onto no image', async () => {
        // Regression (NAPARI-SVC-6): the raster was sized from imageW/H, which still hold the
        // LAST image's size for a dataset that brings none — a map over the wrong extent.
        const addImage = jest.spyOn(Viewer.prototype, 'addImage');
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mountSpatial(spatialDataset());
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        expect(geneMapLayers(addImage)).toHaveLength(0);
      });

      it('draws nothing until the option is on AND a gene is the colour source', async () => {
        const addImage = jest.spyOn(Viewer.prototype, 'addImage');
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();

        // On, but coloured by a column: there is no gene to map.
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'column', name: 'region' } });
        await flush();
        expect(geneMapLayers(addImage)).toHaveLength(0);

        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        expect(geneMapLayers(addImage)).toHaveLength(1);
      });

      it('hands napari an RGBA raster on the image grid, blended under the cells', async () => {
        const addImage = jest.spyOn(Viewer.prototype, 'addImage');
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();
        const layers = () =>
          (service as unknown as { viewer: Viewer }).viewer.layers.items as readonly { name?: string }[];
        const markers = layers().find((l) => l.name === 'observations');
        const removed: unknown[] = [];
        (service as unknown as { viewer: Viewer }).viewer.layers.removed.connect((l) => removed.push(l));
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();

        const [source, opts] = geneMapLayers(addImage).at(-1)!;
        const src = source as { kind: string; channels: number; dtype: string; data: Uint8Array };
        expect(src.kind).toBe('typed');
        // RGBA, so the layer can be transparent where nothing was measured.
        expect(src.channels).toBe(4);
        expect(src.dtype).toBe('uint8');
        expect((opts as { blending?: string }).blending).toBe('translucent');
        // The map goes in just under the markers, so the cells stay on top of the field — moved
        // there, not by re-adding the markers over it (that re-uploaded every marker).
        const names = layers().map((l) => l.name ?? '');
        expect(names.findIndex((n) => n.startsWith('gene map'))).toBe(names.indexOf('observations') - 1);
        expect(markers).toBeDefined();
        expect(layers()).toContain(markers);
        expect(removed).not.toContain(markers);
      });

      it('keeps the cells over a map that lands after an overlapping redraw (SPATIAL-19)', async () => {
        // The field is estimated asynchronously now (a worker past the threshold). A display-only
        // change while it is pending redraws the cells first; the map landing afterwards must not
        // end up on top of them.
        const vector = new Float32Array([1, 5, 9]);
        let holdOnce = false;
        let release: () => void = () => undefined;
        spatialPort.getFeatureVector.mockImplementation(() => {
          if (!holdOnce) return Promise.resolve(vector);
          holdOnce = false;
          return new Promise<Float32Array>((resolve) => {
            release = () => resolve(vector);
          });
        });
        await mount();
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        // The colouring's fetch is already out; hold the next one — the map's own.
        holdOnce = true;
        await flush();
        store.setSpatialView({ pointScale: 2 }); // same map key: this redraw draws the cells
        await flush();
        release();
        await flush();
        await flush();
        const names = (
          service as unknown as { viewer: { layers: { items: readonly { name?: string }[] } } }
        ).viewer.layers.items.map((l) => l.name ?? '');
        const map = names.findIndex((n) => n.startsWith('gene map'));
        expect(map).toBeGreaterThanOrEqual(0);
        expect(names.lastIndexOf('observations')).toBeGreaterThan(map);
        expect(names.filter((n) => n === 'observations')).toHaveLength(1);
      });

      it('does not re-estimate the field for a recolour, only for a new gene', async () => {
        // Counted on the estimator itself, not on the fetch: the points path fetches
        // the same vector to colour the markers, so a fetch count says nothing about
        // whether the FIELD was rebuilt.
        const estimate = jest.spyOn(expressionModule, 'expressionField');
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        expect(estimate).toHaveBeenCalledTimes(1);

        // A window change recolours the cached field — re-estimating would be a full
        // pass over the raster for colours that come out of a LUT.
        store.setSpatialView({ percentileClip: [0.05, 0.95] });
        await flush();
        expect(estimate).toHaveBeenCalledTimes(1);

        // A different gene is a different field.
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([9, 5, 1]));
        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Mbp' } });
        await flush();
        expect(estimate).toHaveBeenCalledTimes(2);
        estimate.mockRestore();
      });

      it('colours the field with the chosen colormap, not the image’s', async () => {
        // The display colormap belongs to the tissue image; the gene map's own
        // choice has to override it, or picking a gradient does nothing.
        const addImage = jest.spyOn(Viewer.prototype, 'addImage');
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();
        store.setSpatialView({
          geneMap: true,
          colorBy: { kind: 'feature', name: 'Ttr' },
          continuousColormap: 'Reds',
        });
        await flush();
        const reds = geneMapLayers(addImage).at(-1)![0] as { data: Uint8Array };

        store.setSpatialView({ continuousColormap: 'Blues' });
        await flush();
        const blues = geneMapLayers(addImage).at(-1)![0] as { data: Uint8Array };
        expect(Array.from(blues.data)).not.toEqual(Array.from(reds.data));

        // Reds really is red-dominant and Blues blue-dominant, so this is the
        // colormap reaching the pixels and not merely some byte changing.
        const channelSums = (d: Uint8Array) => {
          let r = 0;
          let b = 0;
          for (let i = 0; i < d.length; i += 4) {
            r += d[i];
            b += d[i + 2];
          }
          return { r, b };
        };
        expect(channelSums(reds.data).r).toBeGreaterThan(channelSums(reds.data).b);
        expect(channelSums(blues.data).b).toBeGreaterThan(channelSums(blues.data).r);
      });

      it('follows the image’s colormap live while none is chosen', async () => {
        // "Match the image" is the default, and a setting that only takes effect
        // at the next unrelated rebuild is not a setting.
        const addImage = jest.spyOn(Viewer.prototype, 'addImage');
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        const before = geneMapLayers(addImage).at(-1)![0] as { data: Uint8Array };

        store.setColormap({ label: 'Reds', data: { value: 'Reds' } } as never);
        await flush();
        const after = geneMapLayers(addImage).at(-1)![0] as { data: Uint8Array };
        expect(Array.from(after.data)).not.toEqual(Array.from(before.data));
      });

      it('removes the layer when the option is switched off', async () => {
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        const inScene = () =>
          (
            service as unknown as { viewer: { layers: { items: readonly { name?: string }[] } } }
          ).viewer.layers.items.filter((l) => l.name?.startsWith('gene map')).length;
        expect(inScene()).toBe(1);

        store.setSpatialView({ geneMap: false });
        await flush();
        expect(inScene()).toBe(0);
      });

      it('draws the map again after a stitched slice re-render clears the layers', async () => {
        // Regression: the stitched slice path re-renders the image, and the render empties the
        // layer list. The markers are re-added after it, but the map's key had not changed (its
        // field does not depend on the slice of a registered image), so the map was not.
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        const viewer = (service as unknown as { viewer: Viewer }).viewer;
        const maps = () => viewer.layers.items.filter((l) => l.name?.startsWith('gene map'));
        expect(maps()).toHaveLength(1);

        const image = (service as unknown as { scene: Spatial2dScene }).scene.image;
        image.tiled = false;
        // What the stitched render does to whatever was on the canvas.
        jest.spyOn(image, 'render').mockImplementation(async () => viewer.layers.clear());
        service.setZIndex(1);
        await flush();
        await flush();

        expect(maps()).toHaveLength(1);
        const names = viewer.layers.items.map((l) => l.name ?? '');
        expect(names.findIndex((n) => n.startsWith('gene map'))).toBeLessThan(names.indexOf('observations'));
      });

      it('re-plans the tile overlays after a stitched slice re-render clears them', async () => {
        // The cells, transcripts and density went with the same clear; they used to come back
        // only at the next camera move.
        await mount();
        const scene = (service as unknown as { scene: Spatial2dScene }).scene;
        const refresh = jest.spyOn(scene['session'].tiles!, 'refresh');
        scene.image.tiled = false;
        jest.spyOn(scene.image, 'render').mockResolvedValue(undefined);
        service.setZIndex(1);
        await flush();
        expect(refresh).toHaveBeenCalled();
      });

      it('draws the map again after a re-plot with the same view state', async () => {
        // Regression (NAPARI-SVC-1): geneMapKey outlived reset(), so the new viewer
        // never got the layer back.
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 5, 9]));
        await mount();
        store.setSpatialView({ geneMap: true, colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();

        await mount();
        const inScene = (
          service as unknown as {
            viewer: { layers: { items: readonly { name?: string }[] } };
          }
        ).viewer.layers.items.filter((l) => l.name?.startsWith('gene map'));
        expect(inScene).toHaveLength(1);
      });
    });

    describe('hover tooltip', () => {
      const host = () => document.getElementById('spatial-host')!;
      const tip = () => host().querySelector('div[style*="z-index: 6"]') as HTMLElement | null;

      /**
       * Move the pointer and let the rAF-throttled hit-test run.
       *
       * jsdom has no PointerEvent, so — as the region-overlay spec does — the
       * gesture is a MouseEvent typed `pointermove`, which the same listener sees.
       */
      async function hover(clientX: number, clientY: number) {
        host().dispatchEvent(
          new MouseEvent('pointermove', {
            clientX,
            clientY,
            bubbles: true,
          }),
        );
        // The handler defers to requestAnimationFrame; jsdom runs it on a timer.
        await new Promise((r) => setTimeout(r, 20));
      }

      beforeEach(() => {
        // jsdom gives every element a zero rect, so the canvas origin is (0,0) and
        // client coordinates are canvas coordinates.
        jest
          .spyOn(Viewer.prototype, 'canvasToWorld')
          .mockImplementation((cx: number, cy: number) => [cx, cy] as [number, number]);
      });

      it('names the class under the cursor, over the column it came from', async () => {
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        await mount();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();

        // Observations sit at (0,0), (10,20), (20,40) in data space, and this
        // dataset has no imageRef, so world == data.
        await hover(10, 20);
        expect(tip()?.style.display).toBe('block');
        expect(tip()?.textContent).toContain('Thalamus');
        expect(tip()?.textContent).toContain('region');

        await hover(0, 0);
        expect(tip()?.textContent).toContain('Cortex');
      });

      it('names a large marker anywhere on its disc, not only near its centre', async () => {
        // The fixture's spots are 27.5 units in radius, at zoom 1 far wider than the 10 px
        // slack: the edge of a spot is still that spot.
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        await mount();
        (service as unknown as { viewer: Viewer }).viewer.camera.set([0, 0], 1);
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();

        // 20 units right of observation 1 (10, 20); observation 2 (20, 40) is 22 away.
        await hover(30, 20);
        expect(tip()?.style.display).toBe('block');
        expect(tip()?.textContent).toContain('Thalamus');
      });

      it('says nothing over empty tissue', async () => {
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        await mount();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();

        await hover(10, 20);
        expect(tip()?.style.display).toBe('block');
        // Far from every marker: the tooltip must not trail the cursor around.
        await hover(500, 500);
        expect(tip()?.style.display).toBe('none');
      });

      it('reports a gene value, with the dataset’s unit', async () => {
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1.5, 4.25, 9]));
        await mount();
        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();

        await hover(10, 20);
        expect(tip()?.textContent).toContain('4.25');
        expect(tip()?.textContent).toContain('Ttr');
      });

      it('stays silent when nothing is being said about the cells', async () => {
        // No colour source: there is no cluster to name, so a tooltip would be
        // inventing something to say.
        await mount();
        await hover(10, 20);
        expect(tip()?.style.display).toBe('none');
      });

      it('hides when the pointer leaves the plot', async () => {
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        await mount();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        await hover(10, 20);
        expect(tip()?.style.display).toBe('block');

        host().dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }));
        expect(tip()?.style.display).toBe('none');
      });

      /** Press and release at one place: a click, not a drag. */
      function click(clientX: number, clientY: number, moveTo?: [number, number]) {
        host().dispatchEvent(new MouseEvent('pointerdown', { clientX, clientY, bubbles: true }));
        const [ux, uy] = moveTo ?? [clientX, clientY];
        host().dispatchEvent(
          new MouseEvent('pointerup', {
            clientX: ux,
            clientY: uy,
            bubbles: true,
          }),
        );
      }

      const selection = () => TestBed.inject(SpatialSelectionStore).current();

      async function mountColouredByRegion() {
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          // Observation 0 and 2 are Cortex, 1 is Thalamus.
          codes: new Uint16Array([0, 1, 0]),
        });
        await mount();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
      }

      it('leaves click-to-zoom alone outside the spatial modes', async () => {
        // It is a navigation affordance the rest of the library relies on; only
        // the spatial modes give a click a different job.
        document.getElementById('plain-host')?.remove();
        const div = document.createElement('div');
        div.id = 'plain-host';
        document.body.appendChild(div);
        const loaded = await service.load(imageInfo(), 0);
        await service.plot('plain-host', loaded, imageInfo(), 600, PlotType.NAPARI_IMAGE);
        await flush();
        const viewer = (
          service as unknown as {
            viewer: { options: { clickZoomFactor?: number } };
          }
        ).viewer;
        expect(viewer.options.clickZoomFactor).toBeUndefined();
      });

      it('turns off napari’s click-to-zoom, so one click does not do two things', async () => {
        // napari's 2D controls zoom 2x about the cursor on a plain click (OSD
        // style). Left on, a selection click would also zoom — and the zoom would
        // halve the world radius the NEXT click hit-tests with, so clicking cells
        // would get steadily harder.
        await mountColouredByRegion();
        const viewer = (
          service as unknown as {
            viewer: { options: { clickZoomFactor?: number } };
          }
        ).viewer;
        expect(viewer.options.clickZoomFactor).toBe(0);
      });

      it('selects the whole class of the marker clicked, like the legend does', async () => {
        await mountColouredByRegion();
        // Observation 1 is the only Thalamus cell.
        click(10, 20);
        expect(selection().count).toBe(1);
        expect(Array.from(selection().mask)).toEqual([0, 1, 0]);

        // Observation 0 is Cortex, which has two cells — the CLASS is selected,
        // not the one cell under the cursor.
        click(0, 0);
        expect(selection().count).toBe(2);
        expect(Array.from(selection().mask)).toEqual([1, 0, 1]);
      });

      it('clicking the same class again clears, so a click is reversible', async () => {
        await mountColouredByRegion();
        click(10, 20);
        expect(selection().count).toBe(1);
        click(10, 20);
        expect(selection().count).toBe(0);
      });

      it('leaves the selection alone for a drag, or a click on empty tissue', async () => {
        await mountColouredByRegion();
        // A drag is how the camera is panned and orbited. It ENDS on a marker
        // here on purpose: a release position alone cannot tell a drag from a
        // click, so this only passes if the travelled distance is what decides.
        click(500, 500, [10, 20]);
        expect(selection().count).toBe(0);
        // …and the same release position as a real click does select.
        click(10, 20);
        expect(selection().count).toBe(1);

        TestBed.inject(SpatialSelectionStore).clear();
        // Nothing is under the cursor out here.
        click(500, 500);
        expect(selection().count).toBe(0);
      });

      it('does not select while a region tool owns the pointer', async () => {
        // Placing a polygon vertex is also a click that does not move, and it must
        // not change the selection behind the shape being drawn.
        await mountColouredByRegion();
        service.getRegionOverlay()?.setMode('drawpolygon');
        click(10, 20);
        expect(selection().count).toBe(0);

        service.getRegionOverlay()?.setMode('none');
        click(10, 20);
        expect(selection().count).toBe(1);
      });

      it('does not select when the colour source is continuous', async () => {
        // A gene has no set of cells that "is" a value, so there is no class to
        // select — the tooltip still reports the value.
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1.5, 4.25, 9]));
        await mount();
        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        click(10, 20);
        expect(selection().count).toBe(0);
      });

      it('recovers when a slower resolution loses the race', async () => {
        // The label is fetched asynchronously. If a superseded fetch were allowed
        // to commit its cache key, the key would claim a source that was never
        // stored — and since every later emission carries the same key, the
        // tooltip would stay silent for the rest of the session.
        const slow = {
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        };
        // Typed through a holder so TypeScript does not narrow it to `never` from
        // the assignment inside the executor.
        const gate: { release: () => void } = { release: () => undefined };
        spatialPort.getColumn.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              gate.release = () => resolve(slow);
            }),
        );
        spatialPort.getColumn.mockResolvedValue(slow);

        await mount();
        // First request hangs…
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        // …a second lands and supersedes it…
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1, 2, 3]));
        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        // …then the first finally returns. It lost the race, so it must not
        // overwrite the newer source: the tooltip would otherwise name a class
        // while the cloud is coloured by a gene.
        gate.release();
        await flush();
        await hover(10, 20);
        expect(tip()?.textContent).toContain('2'); // the gene's value
        expect(tip()?.textContent).toContain('Ttr');
        expect(tip()?.textContent).not.toContain('Thalamus');

        // And going back to the column still resolves rather than short-circuiting
        // on a key some abandoned fetch left behind.
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        await hover(10, 20);
        expect(tip()?.textContent).toContain('Thalamus');
      });

      it('retries after a failed fetch instead of going permanently silent', async () => {
        spatialPort.getColumn.mockRejectedValueOnce(new Error('offline'));
        await mount();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        await hover(10, 20);
        expect(tip()?.style.display).toBe('none');

        // The same colour source again: a failure must leave the key clear so this
        // resolves rather than inheriting the earlier silence.
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        store.setSpatialView({ pointScale: 2 });
        await flush();
        await hover(10, 20);
        expect(tip()?.textContent).toContain('Thalamus');
      });

      it('follows the colour source when it changes', async () => {
        spatialPort.getColumn.mockResolvedValue({
          meta: {
            kind: 'categorical',
            name: 'region',
            categories: ['Cortex', 'Thalamus'],
            colors: ['#ff0000', '#0000ff'],
          },
          codes: new Uint16Array([0, 1, 0]),
        });
        spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([1.5, 4.25, 9]));
        await mount();
        store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
        await flush();
        await hover(10, 20);
        expect(tip()?.textContent).toContain('Thalamus');

        // Recolouring by a gene has to change what the tooltip reports, or it and
        // the legend would disagree.
        store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
        await flush();
        await hover(10, 20);
        expect(tip()?.textContent).toContain('4.25');
        expect(tip()?.textContent).not.toContain('Thalamus');
      });
    });

    it('draws one marker per observation at its coordinates', async () => {
      const layer = await mount();
      expect(addPoints).toHaveBeenCalled();
      expect(Array.from(layer.positions)).toEqual([0, 0, 10, 20, 20, 40]);
    });

    it('sizes markers by DIAMETER from the radius, scaled by pointScale', async () => {
      const layer = await mount();
      expect(layer.size).toBe(55); // 27.5 px radius -> 55 px diameter

      store.setSpatialView({ pointScale: 2 });
      await flush();
      expect(addPoints.mock.results.at(-1)?.value.size).toBe(110);
    });

    it('uses one flat colour when nothing is selected to colour by', async () => {
      const layer = await mount();
      // A single RGBA tuple, broadcast — not a per-point array.
      expect(Array.isArray(layer.faceColor)).toBe(true);
      expect(layer.faceColor).toHaveLength(4);
      expect(typeof layer.faceColor[0]).toBe('number');
    });

    it("colours by a categorical column using the column's own palette", async () => {
      const column: CategoricalColumn = {
        meta: {
          kind: 'categorical',
          name: 'region',
          categories: ['A', 'B'],
          colors: ['#ff0000', '#0000ff'],
        },
        codes: new Uint16Array([0, 1, 0]),
      };
      spatialPort.getColumn.mockResolvedValue(column);

      await mount();
      store.setSpatialView({ colorBy: { kind: 'column', name: 'region' } });
      await flush();

      const layer = addPoints.mock.results.at(-1)?.value;
      expect(spatialPort.getColumn).toHaveBeenCalledWith('region');
      // Packed RGBA, four floats per observation, handed to napari-js as is (no tuples).
      expect(layer.faceColor).toBeInstanceOf(Float32Array);
      expect(layer.faceColor).toHaveLength(12);
      expect(Array.from(layer.faceColor.slice(0, 3))).toEqual([1, 0, 0]);
      expect(Array.from(layer.faceColor.slice(4, 7))).toEqual([0, 0, 1]);
    });

    it('colours by a gene vector through the active colormap', async () => {
      spatialPort.getFeatureVector.mockResolvedValue(new Float32Array([0, 5, 10]));

      await mount();
      store.setSpatialView({ colorBy: { kind: 'feature', name: 'Ttr' } });
      await flush();

      const layer = addPoints.mock.results.at(-1)?.value;
      expect(spatialPort.getFeatureVector).toHaveBeenCalledWith('Ttr');
      expect(layer.faceColor).toHaveLength(12);
      // Distinct values must map to distinct colours — a flat result would mean
      // the contrast window collapsed.
      expect(Array.from(layer.faceColor.slice(0, 4))).not.toEqual(Array.from(layer.faceColor.slice(8, 12)));
    });

    it('falls back to a flat colour when a gene fetch fails, rather than blanking the view', async () => {
      spatialPort.getFeatureVector.mockRejectedValue(new Error('404'));
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await mount();
      store.setSpatialView({ colorBy: { kind: 'feature', name: 'Missing' } });
      await flush();

      const layer = addPoints.mock.results.at(-1)?.value;
      expect(Array.isArray(layer.faceColor)).toBe(true); // the broadcast tuple, so points still render
      expect(layer.faceColor).toHaveLength(4);
    });

    it('ignores a superseded colour fetch that resolves late', async () => {
      await mount();
      // 'slow' resolves AFTER 'fast', but 'fast' was requested second.
      let releaseSlow: (v: Float32Array) => void = () => undefined;
      spatialPort.getFeatureVector.mockImplementationOnce(
        () =>
          new Promise<Float32Array>((resolve) => {
            releaseSlow = resolve;
          }),
      );
      spatialPort.getFeatureVector.mockResolvedValueOnce(new Float32Array([9, 9, 9]));

      store.setSpatialView({ colorBy: { kind: 'feature', name: 'slow' } });
      store.setSpatialView({ colorBy: { kind: 'feature', name: 'fast' } });
      await flush();
      const afterFast = addPoints.mock.calls.length;

      releaseSlow(new Float32Array([0, 0, 0]));
      await flush();
      // The stale response must not add another layer.
      expect(addPoints.mock.calls.length).toBe(afterFast);
    });

    // REGRESSION: the mode's selection is driven by drawn ROIs, so mounting it
    // without the region overlay left the region tools inert — the toolbar
    // buttons showed (they gate on 2D, not on plot type) but did nothing.
    it('mounts the region overlay, so the ROI tools work as they do on the image view', async () => {
      await mount();
      const overlay = service.getRegionOverlay();
      expect(overlay).not.toBeNull();
      expect(() => {
        overlay?.setMode('drawrect');
        overlay?.setMode('drawpolygon');
        overlay?.setMode('none');
      }).not.toThrow();
    });

    it('arms the pixel tools, so wand/brush work over the spots too', async () => {
      await mount();
      expect(() => {
        service.setWandMode(true);
        service.setBrushMode(true);
        service.setZoomToBoxMode(true);
        service.setVertexEraserMode(true);
      }).not.toThrow();
    });

    // REGRESSION: the Opacity slider did nothing in the DEFAULT state. With no
    // colour source and no selection the flat colour was a constant tuple, so
    // `view.opacity` was dropped on the floor — and that is the state anyone
    // lands in before picking a column or a gene.
    it('honours opacity with no colour source selected', async () => {
      const layer = await mount();
      // Uniform at opacity 1: one broadcast tuple, so a flat 84k view does not
      // allocate 84k of them.
      expect(Array.isArray(layer.faceColor)).toBe(true);
      expect(layer.faceColor).toHaveLength(4);

      store.setSpatialView({ opacity: 0.3 });
      await flush();
      // No longer uniform, so it becomes per-point and the alpha carries it.
      expect(layer.faceColor).toBeInstanceOf(Float32Array);
      expect(layer.faceColor).toHaveLength(12);
      expect(layer.faceColor[3]).toBeCloseTo(0.3, 2);
    });

    it('updates size and colour IN PLACE, without rebuilding the layer', async () => {
      await mount();
      const calls = addPoints.mock.calls.length;
      const layer = addPoints.mock.results.at(-1)?.value;

      store.setSpatialView({ pointScale: 3 });
      await flush();
      // A display-only change must not re-add the layer: at 84k observations
      // that would rebuild every position to change one number.
      expect(addPoints.mock.calls.length).toBe(calls);
      expect(layer.size).toBe(165); // 27.5 radius -> 55 diameter x 3
    });

    it('rebuilds the layer when the DATASET changes', async () => {
      await mount();
      const calls = addPoints.mock.calls.length;
      dataset$.next({ ...spatialDataset(2), id: 'other' });
      await flush();
      expect(addPoints.mock.calls.length).toBe(calls + 1);
    });

    it("applies the dataset's data->world affine so spots land on the image", async () => {
      const layer = await mount({
        ...spatialDataset(),
        imageRef: { scale: [0.5, 0.5], translate: [10, -4], mppX: 1 },
      });
      expect(layer.scale).toEqual([0.5, 0.5]);
      expect(layer.translate).toEqual([10, -4]);
    });

    it('defaults the affine to identity when the dataset declares none', async () => {
      const layer = await mount();
      expect(layer.scale).toEqual([1, 1]);
      expect(layer.translate).toEqual([0, 0]);
    });

    it('renders nothing extra for an empty dataset', async () => {
      const layer = await mount({
        ...spatialDataset(0),
        observations: {
          count: 0,
          x: new Float32Array(0),
          y: new Float32Array(0),
        },
      });
      expect(layer).toBeUndefined();
    });

    it('stops tracking the dataset on reset', async () => {
      await mount();
      expect(dataset$.observed).toBe(true);
      service.reset();
      expect(dataset$.observed).toBe(false);
    });
  });

  // ── Characterization specs for the NapariVisualizerService split (review Appendix B, 0 (a)–(g)) ──
  // Pinned against the public surface (plus the few internals the cases name), before any code
  // moves, so every extraction step has to keep them green as-is.
  describe('characterization (god-class split)', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    let hostIds = 0;

    /** Plot `type` into a fresh host; returns the host's remover. */
    async function plotInto(type: PlotType, info: IImageInfo = imageInfo(), z = 0) {
      const div = document.createElement('div');
      div.id = `characterize-${hostIds++}`;
      document.body.appendChild(div);
      const loaded = await service.load(info, z);
      expect(await service.plot(div.id, loaded, info, 600, type)).toBe(true);
      await flush();
      return () => {
        service.unsubscribe();
        div.remove();
      };
    }
    const viewer = () => (service as unknown as { viewer: Viewer }).viewer;
    const fetchedUrls = () => (globalThis.fetch as jest.Mock).mock.calls.map((c) => String(c[0]));

    describe('(b) setZIndex per scene', () => {
      /** Serve a two-plane stack: napari-js clamps `dims.z` to the tiled image's depth, and
       *  the suite's descriptor has one plane. */
      function twoPlanes() {
        const fetch = globalThis.fetch as jest.Mock;
        const serve = fetch.getMockImplementation()!;
        fetch.mockImplementation(async (url: string) => {
          const res = await serve(url);
          if (!url.includes('tiles/info')) return res;
          const desc = await res.json();
          return { ...res, json: () => Promise.resolve({ ...desc, z: 2 }) };
        });
      }

      it("keeps a volume's layers on a slice change, with no re-render", async () => {
        // The volume draws every plane, so a slice change has nothing to rebuild
        // (napari-js's `dims.z` slices only a tiled image).
        const done = await plotInto(PlotType.NAPARI_VOLUME);
        const layers = [...viewer().layers.items];
        const render = jest.spyOn(MultiChannelImageView.prototype, 'render');
        service.setZIndex(1);
        await flush();
        expect(viewer().layers.items).toHaveLength(layers.length);
        layers.forEach((layer, i) => expect(viewer().layers.items[i]).toBe(layer));
        expect(render).not.toHaveBeenCalled();
        done();
      });

      it("moves a tiled image's dims plane and refreshes the histogram sample, without a re-render", async () => {
        twoPlanes();
        const done = await plotInto(PlotType.NAPARI_IMAGE);
        const render = jest.spyOn(MultiChannelImageView.prototype, 'render');
        (globalThis.fetch as jest.Mock).mockClear();
        service.setZIndex(1);
        await flush();
        expect(viewer().dims.z).toBe(1);
        expect(render).not.toHaveBeenCalled();
        // The coarse sample of the NEW slice (budget 1 → one tile at z=1).
        expect(fetchedUrls().some((u) => u.includes('/tile?') && u.includes('&z=1&'))).toBe(true);
        done();
      });

      it('re-renders a stitched image for the new slice', async () => {
        (globalThis.fetch as jest.Mock).mockImplementation((url: string) =>
          Promise.resolve(
            url.includes('tiles/info')
              ? { ok: false, status: 404 }
              : { ok: true, status: 200, blob: () => Promise.resolve(new Blob()) },
          ),
        );
        const done = await plotInto(PlotType.NAPARI_IMAGE);
        const render = jest.spyOn(MultiChannelImageView.prototype, 'render');
        (globalThis.fetch as jest.Mock).mockClear();
        service.setZIndex(1);
        await flush();
        expect(render).toHaveBeenCalledTimes(1);
        expect(fetchedUrls().some((u) => u.includes('&z=1&'))).toBe(true);
        done();
      });
    });

    describe('(d) the descriptor poll', () => {
      type Internals = { tileClient: { ensureDescriptor(info?: unknown): Promise<unknown> } };
      const ensure = () => (service as unknown as Internals).tileClient.ensureDescriptor();
      const infoCalls = () => fetchedUrls().filter((u) => u.includes('tiles/info'));
      const answer = (status: number, body?: unknown) =>
        Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve(body) });
      const desc = { width: 8, height: 8, tileSize: 512, levels: [{ res: 0, width: 8, height: 8 }] };

      afterEach(() => jest.useRealTimers());

      it('re-polls a 202 until the 200 arrives', async () => {
        jest.useFakeTimers();
        let calls = 0;
        (globalThis.fetch as jest.Mock).mockImplementation(() =>
          calls++ === 0 ? answer(202) : answer(200, desc),
        );
        const poll = ensure();
        await jest.advanceTimersByTimeAsync(1300);
        expect(await poll).toEqual(desc);
        expect(infoCalls()).toHaveLength(2);
      });

      it('gives up (null) once a 202 outlasts the deadline', async () => {
        jest.useFakeTimers();
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        (globalThis.fetch as jest.Mock).mockImplementation(() => answer(202));
        const poll = ensure();
        await jest.advanceTimersByTimeAsync(125_000);
        expect(await poll).toBeNull();
      });

      it('serves a described source from its cache', async () => {
        (globalThis.fetch as jest.Mock).mockImplementation(() => answer(200, desc));
        expect(await ensure()).toEqual(desc);
        expect(await ensure()).toEqual(desc);
        expect(infoCalls()).toHaveLength(1);
      });
    });

    describe('(e) the >8-bit histogram', () => {
      it('fetches the native histogram once per (z, channel) — the bin count is not in the key', async () => {
        (globalThis.fetch as jest.Mock).mockImplementation((url: string) => {
          if (url.includes('tiles/info')) {
            return answerJson({
              width: 64,
              height: 48,
              tileSize: 512,
              z: 2,
              channels: 1,
              realLevels: 1,
              channelInfo: [{ bitDepth: 16 }],
              levels: [{ res: 0, width: 64, height: 48 }],
            });
          }
          if (url.includes('histogram?')) {
            return answerJson({
              bitDepth: 16,
              rangeMin: 0,
              rangeMax: 2,
              observedMin: 0,
              observedMax: 2,
              binWidth: 1,
              counts: [1, 2, 3],
            });
          }
          return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
        });
        const done = await plotInto(PlotType.NAPARI_IMAGE);
        const histogramCalls = () => fetchedUrls().filter((u) => u.includes('histogram?'));

        const first = await firstValueFrom(service.getHistogram$(0, 3));
        expect(first).toMatchObject({ bitDepth: 16, counts: [1, 2, 3] });
        expect(histogramCalls()).toHaveLength(1);
        expect(histogramCalls()[0]).toContain('channel=0&z=0&bins=3');
        // Same (z, channel), other bin count: the cached answer.
        expect(await firstValueFrom(service.getHistogram$(0, 64))).toBe(first);
        expect(histogramCalls()).toHaveLength(1);
        // Another slice is another key.
        service.setZIndex(1);
        await firstValueFrom(service.getHistogram$(0, 3));
        expect(histogramCalls()).toHaveLength(2);
        expect(histogramCalls()[1]).toContain('z=1');
        done();
      });

      it("asks for one scale over a 16-bit stack's volume, and shows its range as the histogram's", async () => {
        (globalThis.fetch as jest.Mock).mockImplementation((u: string) => {
          const url = String(u);
          if (url.includes('tiles/info')) {
            const levels = [{ res: 0, width: 64, height: 48 }];
            const channelInfo = [{ bitDepth: 16 }];
            return answerJson({ width: 64, height: 48, tileSize: 512, z: 2, channels: 1, channelInfo, levels });
          }
          if (url.includes('histogram?')) {
            return answerJson({
              ...{ bitDepth: 16, rangeMin: 0, rangeMax: 2, observedMin: -8000, observedMax: 2, binWidth: 1 },
              ...{ counts: [1, 2, 3], windowMin: -330, windowMax: 3015 },
            });
          }
          return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
        });
        const tiles = () => fetchedUrls().filter((u) => u.includes('/tile?') || u.includes('tile?info'));

        const done2d = await plotInto(PlotType.NAPARI_IMAGE);
        expect(service.getStackWindow()).toBe(false);
        expect(tiles().some((u) => u.includes('stackWindow'))).toBe(false);
        done2d();

        (globalThis.fetch as jest.Mock).mockClear();
        const done = await plotInto(PlotType.NAPARI_VOLUME);
        expect(service.getStackWindow()).toBe(true);
        const asked = tiles();
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.every((u) => u.includes('stackWindow=true'))).toBe(true);
        const h = await firstValueFrom(service.getHistogram$(0, 256));
        expect(h).toMatchObject({ volume: true, windowMin: -330, windowMax: 3015, bitDepth: 16 });
        expect(h!.bins[0]).toBe(-330);
        done();
      });

      it('corrects for a volume background only once the server confirms the shared scale', async () => {
        let answer!: (window: object) => void;
        (globalThis.fetch as jest.Mock).mockImplementation((u: string) => {
          const url = String(u);
          if (url.includes('tiles/info')) {
            const levels = [{ res: 0, width: 64, height: 48 }];
            const channelInfo = [{ bitDepth: 16 }];
            return answerJson({ width: 64, height: 48, tileSize: 512, z: 2, channels: 1, channelInfo, levels });
          }
          if (url.includes('histogram?')) {
            const body = { bitDepth: 16, rangeMin: 0, rangeMax: 2, observedMin: 0, observedMax: 2, binWidth: 1 };
            return new Promise((resolve) => {
              answer = (window) => resolve(answerJson({ ...body, counts: [1, 2, 3], ...window }));
            });
          }
          return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) });
        });
        const settle = () => new Promise((r) => setTimeout(r));

        const done = await plotInto(PlotType.NAPARI_VOLUME);
        expect(service.getHistogram(0, 256)).toBeNull(); // not known yet: Auto asks again
        answer({ windowMin: -330, windowMax: 3015 });
        await settle();
        expect(service.getHistogram(0, 256)).toMatchObject({ volume: true });
        done();

        // Another image, whose stack has no range to share.
        const undone = await plotInto(PlotType.NAPARI_VOLUME, {
          ...imageInfo(),
          fileName: 'other.nii',
        } as IImageInfo);
        answer({ windowMin: null, windowMax: null });
        await settle();
        expect(service.getHistogram(0, 256)).not.toBeNull();
        expect(service.getHistogram(0, 256)!.volume).toBeUndefined();
        const h = await firstValueFrom(service.getHistogram$(0, 256));
        expect(h!.windowUnavailable).toBe(true);
        expect(h!.volume).toBeUndefined();
        undone();
      });

      function answerJson(body: unknown) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      }
    });

    describe('(f) the TIFF export', () => {
      const exportCalls = () => fetchedUrls().filter((u) => u.includes('export/tiff'));

      it('asks for the visible channels only when some are hidden', async () => {
        await service.load({ ...imageInfo(), fileName: 'scan.ndpi' } as IImageInfo, 3);
        store.setChannelStates([
          { index: 0, name: 'a', color: '#f00', min: 0, max: 255, gamma: 1, visible: true },
          { index: 1, name: 'b', color: '#0f0', min: 0, max: 255, gamma: 1, visible: false },
          { index: 2, name: 'c', color: '#00f', min: 0, max: 255, gamma: 1, visible: true },
        ] as IChannelState[]);
        (saveAs as unknown as jest.Mock).mockClear();
        await service.exportData();
        expect(exportCalls()).toEqual(['http://srv/export/tiff?info=INFO&z=3&channels=0,2']);
        expect(saveAs).toHaveBeenCalledWith(expect.any(Blob), 'scan_16bit.ome.tif');

        store.setChannelStates([
          { index: 0, name: 'a', color: '#f00', min: 0, max: 255, gamma: 1, visible: true },
          { index: 1, name: 'b', color: '#0f0', min: 0, max: 255, gamma: 1, visible: true },
        ] as IChannelState[]);
        await service.exportData();
        expect(exportCalls()[1]).toBe('http://srv/export/tiff?info=INFO&z=3');
      });
    });

    describe('(g) the layers each plot type mounts', () => {
      /** Each added layer, tagged with the Viewer method that made it. */
      function tagLayers(): WeakMap<object, string> {
        const kinds = new WeakMap<object, string>();
        const proto = Viewer.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
        for (const method of ['addImage', 'addVolume', 'addAxes', 'addSurface', 'addPoints', 'addPoints3D']) {
          const original = proto[method];
          jest.spyOn(proto, method).mockImplementation(function (this: unknown, ...args: unknown[]) {
            const layer = original.apply(this, args) as object;
            kinds.set(layer, method);
            return layer;
          });
        }
        return kinds;
      }
      /** [the method that made it, the name SIV gave it — null when it kept napari-js's
       *  default, the layer id] per layer, bottom to top. */
      const shape = (kinds: WeakMap<object, string>) =>
        viewer().layers.items.map((l) => [kinds.get(l), l.name === l.id ? null : l.name]);

      it.each([
        [PlotType.NAPARI_IMAGE, [['addImage', null]]],
        [
          PlotType.NAPARI_SCATTER,
          [
            ['addImage', null],
            ['addPoints', null],
          ],
        ],
        [
          PlotType.NAPARI_SURFACE,
          [
            ['addSurface', null],
            ['addAxes', null],
          ],
        ],
        [PlotType.NAPARI_SCATTER3D, [['addPoints3D', null]]],
        [
          PlotType.NAPARI_VOLUME,
          [
            ['addVolume', null],
            ['addAxes', null],
          ],
        ],
        [
          PlotType.NAPARI_ISOSURFACE,
          [
            ['addVolume', null],
            ['addAxes', null],
          ],
        ],
        [
          PlotType.SPATIAL_OMICS,
          [
            ['addImage', null],
            ['addPoints', 'observations'],
          ],
        ],
        [
          PlotType.SPATIAL_OMICS_3D,
          [
            ['addAxes', null],
            ['addPoints3D', 'observations'],
          ],
        ],
      ])('%s', async (type, expected) => {
        jest
          .spyOn(regionStore, 'getRegions')
          .mockReturnValue([{ bounds: { x: 10, y: 20, width: 4, height: 6 } }] as never);
        dataset$.next(type === PlotType.SPATIAL_OMICS_3D ? spatialDataset3d() : spatialDataset());
        const kinds = tagLayers();
        const done = await plotInto(type);
        expect(shape(kinds)).toEqual(expected);
        done();
      });
    });
  });
});
