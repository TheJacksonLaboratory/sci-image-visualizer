import { TestBed } from '@angular/core/testing';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { PlotlyService, PlotType } from './plotly.service';
import { VIZ_PORT_STUBS } from '../../testing/viz-port-stubs';
import { InjectionToken } from '@angular/core';
import { MessageService } from 'primeng/api';
import { IImageInfo } from '../../contracts/image.contract';
import { Region, Rectangle, Polygon } from '../../models/region';
import { Image } from 'image-js';
import * as Plotly from 'plotly.js-dist-min';
import * as path from 'path';
import { VisualizerStore } from '../../store/visualizer-store.service';
import { RegionStore } from '../../store/region-store.service';
import { IChannelState } from '../../contracts/channel-histogram-api.contract';
import { TILE_ACCESS_PORT } from '../../contracts/ports/tile-access.port';
import { IMAGE_STATE_PORT } from '../../contracts/ports/image-state.port';
import { Subject } from 'rxjs';
import { IntensityProfileService } from '../../intensity/intensity-profile.service';
import { PlotUtilities } from '../../plot.utilities';
import { CanvasToolHost } from '../../toolbar/tool-kit/canvas-tool';
import { MatrixFrame } from '../../toolbar/tool-kit/matrix-frame';
import { ImageLayoutContext, chartLayout, overlayLayout, surfaceLayout, volumeLayout } from './plotly-layouts';
import { buildHeatmapTraces, buildRgbImageTraces, buildSurfaceTraces } from './plotly-trace-builders';
import { CONFIG, CONFIG_SURFACE } from '../../plot.utilities';
import { CELL_SEGMENTER, CellSegmentation, ICellSegmenter } from '../../contracts/cell-segmenter.contract';
import { provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';

describe('PlotlyService', () => {
  let service: PlotlyService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  it('a re-plot before anything was plotted stops the spinner instead of throwing', () => {
    // A host's first view can be an image-less spatial dataset: no image size was ever set.
    type State = { setImageLoading(v: boolean): void; setImageInfo(i: unknown): void };
    const state = (service as unknown as { state: State }).state;
    const loading = jest.spyOn(state, 'setImageLoading');
    const info = jest.spyOn(state, 'setImageInfo');
    expect(() => service.reloadAndPlot()).not.toThrow();
    expect(loading).toHaveBeenCalledWith(false);
    expect(info).not.toHaveBeenCalled();
  });
});

describe('PlotlyService load and plot image', () => {
  let service: PlotlyService;
  let urls: string[];
  let imageInfo: IImageInfo;
  let screenHeight: number;

  beforeAll(async () => {
    urls = [path.join(__dirname, 'test_grayscale.png')];
    imageInfo = {} as IImageInfo;
    imageInfo.urls = urls;
    imageInfo.trueImageSize = [1344, 1024];
    imageInfo.scaleRatio = true;
    imageInfo.isGrayscale = true;
    imageInfo.showStack = false;

    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);
    // Bypass HttpClient for local file paths in tests — auth headers not needed here
    jest
      .spyOn((service as any).loader, 'loadImage')
      .mockImplementation((url: unknown) => Image.load(url as string));
    // canvas size
    screenHeight = 811;
    // create DOM element
    document.body.innerHTML = '<div id="plot"></div>';
  });

  it('Should load and plot grayscale image', async () => {
    let imgLoaded!: { data: any[]; ratios: number[]; sizes: any[] };

    // load
    await service.load(imageInfo, 0).then((imageLoaded) => {
      console.log('image loaded:');
      imgLoaded = imageLoaded;
      const imgData = JSON.stringify(imgLoaded.data);
      expect(imgData).toContain(
        '[[[99,105,102,104,102,104,105,102,101,106,104,102,97,105,103,103,106,103,104,106,101,100,109,107,106,106,103,103,105,100,103,104,107,105,108,105,104,105,104,107,103,103,103,105,100,106,106,102,104,105,104,104,107,105,108,103,104,102,102,105,102,102,100,103,102,103,100,101,104,102,105,106,101,100,104,105,109,103,104,100,108,105,103,102,104,109,106,108,107,106,109,107,105,102,104,99,105,106,103,103,105,108,107,109,107,105,106,107,109,103,102,101,105,105,105,105,109,104,100,103,100,99,104,110,107,103,103,101,103,105,102,102,101,103,104,106,106,108,104,105,101,109,106,105,107,106,107,111,109,108,108,107,107,102,102,100,101,104,103,105,106,106,107,110,103,105,104,104',
      );
      expect(imgLoaded.ratios).toStrictEqual([1.3125, 1.3128205128205128]);
      expect(imgLoaded.sizes).toStrictEqual([1024, 780]);
    });
    // plot
    await service.plot('plot', imgLoaded, imageInfo, screenHeight, PlotType.HEATMAP).then((result) => {
      console.log(result);
      expect(result).toBe(true);
    });
  });
});

describe('PlotlyService relayout handler', () => {
  let service: PlotlyService;
  let relayoutSpy: jest.SpyInstance;
  let triggerZoomSpy: jest.SpyInstance;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);

    // Set up internal state needed by the relayout handler
    (service as unknown as { plotDiv: string }).plotDiv = 'plot';
    (service as any).shapeProjection.shapes = [];
    (service as any).imageInfo = { showStack: false, isGrayscale: true } as IImageInfo;
    (service as any).trueImgSize = [0, 1344, 0, 1024];
    (service as any).zoom.isRealZoom = true;

    document.body.innerHTML = '<div id="plot"></div>';

    relayoutSpy = jest.spyOn(Plotly, 'relayout').mockResolvedValue({} as any);
    triggerZoomSpy = jest.spyOn((service as any).zoom, 'triggerZoom').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('re-binding the relayout handler on an in-place render does not stack it (OSD-PLOTLY-7)', () => {
    // Plotly's gd.on() registers on its own EventEmitter (removeListener), not
    // the DOM — removeEventListener never unbound the previous handler.
    const listeners: Record<string, Array<(e: unknown) => void>> = {};
    const plot = document.getElementById('plot') as any;
    plot.on = (name: string, fn: (e: unknown) => void) => {
      (listeners[name] ??= []).push(fn);
    };
    plot.removeListener = (name: string, fn: (e: unknown) => void) => {
      listeners[name] = (listeners[name] ?? []).filter((f) => f !== fn);
    };
    const handler = jest.spyOn(service as any, 'relayoutEventHandler').mockImplementation(() => undefined);
    (service as any).setEvents('plot', true, 600);
    (service as any).setEvents('plot', true, 600); // the in-place (large) pass
    listeners['plotly_relayout'].forEach((fn) => fn({ 'xaxis.range[0]': 1 }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('should not process zoom-to-box shapes in relayout handler', () => {
    service.setZoomToBoxMode(true);
    relayoutSpy.mockClear();

    // Simulate a shape event while in zoom-to-box mode — should be treated
    // as a regular shape, not a zoom action (zoom is handled by the canvas overlay)
    const event = { shapes: [{ x0: 100, x1: 500, y0: 200, y1: 800, type: 'rect' }] };
    (service as any).relayoutEventHandler(event, {} as any, service, {} as any);

    // Should NOT call triggerZoom — zoom-to-box is handled by the overlay, not relayout
    expect(triggerZoomSpy).not.toHaveBeenCalled();

    // Clean up
    service.setZoomToBoxMode(false);
  });

  it('should NOT trigger zoom-to-box logic when zoomToBoxMode is off', () => {
    service.setZoomToBoxMode(false);
    relayoutSpy.mockClear();

    // Existing shape plus a new one — simulates drawing a region
    (service as any).shapeProjection.shapes = [{ x0: 0, x1: 50, y0: 0, y1: 50, name: 'shape0', type: 'rect' }];
    const event = {
      shapes: [
        { x0: 0, x1: 50, y0: 0, y1: 50, name: 'shape0', type: 'rect' },
        { x0: 100, x1: 500, y0: 200, y1: 800, type: 'rect' },
      ],
    };
    (service as any).relayoutEventHandler(event, {} as any, service, {} as any);

    // Should NOT call triggerZoom — shape is treated as a region, not a zoom box
    expect(triggerZoomSpy).not.toHaveBeenCalled();
    // Shapes should be updated with the new shape
    expect((service as any).shapeProjection.shapes.length).toBe(2);
  });

  it('should update zoomCoordinates on drag zoom in stack mode without triggering real zoom', () => {
    (service as any).imageInfo.showStack = true;

    const event = {
      'xaxis.range[0]': 100,
      'xaxis.range[1]': 500,
      'yaxis.range[0]': 800,
      'yaxis.range[1]': 200,
    };
    (service as any).relayoutEventHandler(event, {} as any, service, {} as any);

    expect((service as any).zoom.zoomCoordinates).toEqual([100, 500, 800, 200]);
    expect(triggerZoomSpy).not.toHaveBeenCalled();
  });

  it('should update zoomCoordinates and trigger real zoom on drag zoom when not in stack mode', () => {
    (service as any).imageInfo.showStack = false;

    const event = {
      'xaxis.range[0]': 100,
      'xaxis.range[1]': 500,
      'yaxis.range[0]': 800,
      'yaxis.range[1]': 200,
    };
    (service as any).relayoutEventHandler(event, {} as any, service, {} as any);

    expect((service as any).zoom.zoomCoordinates).toEqual([100, 500, 800, 200]);
    expect(triggerZoomSpy).toHaveBeenCalledWith([100, 500, 800, 200]);
  });

  it('should update zoomCoordinates on zoomIn', () => {
    const gd = document.getElementById('plot') as any;
    gd._fullLayout = {
      xaxis: { range: [0, 1000] },
      yaxis: { range: [0, 800] },
    };
    relayoutSpy.mockClear();

    service.zoomIn();

    const coords = (service as any).zoom.zoomCoordinates;
    expect(coords.length).toBe(4);
    // Zoomed range should be smaller than original
    expect(coords[1] - coords[0]).toBeLessThan(1000);
    expect(coords[3] - coords[2]).toBeLessThan(800);
  });

  it('should update zoomCoordinates on zoomOut', () => {
    const gd = document.getElementById('plot') as any;
    gd._fullLayout = {
      xaxis: { range: [200, 800] },
      yaxis: { range: [200, 600] },
    };
    relayoutSpy.mockClear();

    service.zoomOut();

    const coords = (service as any).zoom.zoomCoordinates;
    expect(coords.length).toBe(4);
    // Zoomed-out range should be larger than original
    expect(coords[1] - coords[0]).toBeGreaterThan(600);
    expect(coords[3] - coords[2]).toBeGreaterThan(400);
  });

  // Regression: switching between napari-js plot types (e.g. volume ↔ isosurface) routed the
  // region-overlay's setMode('none') → PlotlyService.setDragMode while Plotly wasn't the active
  // renderer. The div id was still set but had no Plotly graph, so Plotly.relayout threw
  // ("_guiEditing of undefined"), aborting the plot-type switch and wedging the view.
  it('setDragMode does NOT relayout when the div is not a live Plotly graph', () => {
    relayoutSpy.mockClear();
    // `#plot` exists but was never plotted → no `_fullLayout`.
    service.setDragMode(false);
    expect(relayoutSpy).not.toHaveBeenCalled();
  });

  it('setDragMode relayouts a live Plotly graph', () => {
    const gd = document.getElementById('plot') as any;
    gd._fullLayout = { xaxis: { range: [0, 1] }, yaxis: { range: [0, 1] } };
    relayoutSpy.mockClear();
    service.setDragMode('drawrect');
    expect(relayoutSpy).toHaveBeenCalledWith('plot', { dragmode: 'drawrect' });
  });
});

/**
 * Plotly-specific region glue. The region *state* (per-image cache, selection,
 * CRUD, vertex edits, key derivation) is the shared RegionStore's job and is
 * unit-tested in region-store.service.spec.ts. Here we only cover behaviour that
 * is specific to the Plotly backend: adopting shapes the user drew natively on
 * the Plotly canvas, and deleting the shape Plotly tracks as "active".
 */
describe('PlotlyService region glue (Plotly-specific)', () => {
  let service: PlotlyService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);

    (service as unknown as { plotDiv: string }).plotDiv = 'plot';
    (service as any).shapeProjection.shapes = [];
    (service as any).imageInfo = { showStack: false, isGrayscale: true } as IImageInfo;
    (service as any).fileName = '';

    document.body.innerHTML = '<div id="plot"></div>';
    jest.spyOn(Plotly, 'relayout').mockResolvedValue({} as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeImageInfo(url: string, basename: string): IImageInfo {
    const info = {} as IImageInfo;
    info.urls = [url];
    info.fileName = basename;
    info.trueImageSize = [100, 100];
    info.isGrayscale = true;
    info.isStack = false;
    info.showStack = false;
    info.scaleRatio = true;
    return info;
  }

  function makeRect(name: string): Region {
    const r = new Region();
    r.name = name;
    const rect = new Rectangle();
    rect.x = 0;
    rect.y = 0;
    rect.width = 10;
    rect.height = 10;
    r.bounds = rect;
    return r;
  }

  it('adopts a shape drawn natively on the Plotly canvas into the region store', () => {
    const a = makeImageInfo('s3://bkt/img.tif', 'img.tif');
    service.setActiveImage(a);
    (service as any).imageInfo = a;

    // Plotly emits the new shape via plotly_relayout (single `shapes` key).
    const newShape = { x0: 0, x1: 50, y0: 0, y1: 50, type: 'rect' };
    (service as any).relayoutEventHandler({ shapes: [newShape] }, {} as any, service, {} as any);

    // The drawn shape is now a region in the shared store (and projected to
    // Plotly's working-set), with a minted id.
    expect(service.getRegions().length).toBe(1);
    expect(service.getRegions()[0].id).toBeDefined();
  });

  it("gives a shape drawn on the canvas the class Region, not Plotly's legend id", () => {
    const a = makeImageInfo('s3://bkt/img.tif', 'img.tif');
    service.setActiveImage(a);
    (service as any).imageInfo = a;
    // Plotly fills a shape it draws with its own `legend: 'legend'`, where the class rides.
    const drawn = { x0: 0, x1: 50, y0: 0, y1: 50, type: 'rect', legend: 'legend' };
    (service as any).relayoutEventHandler({ shapes: [drawn] }, {} as any, service, {} as any);
    expect(service.getRegions()[0].label).toBe('Region');
  });

  describe('a shape drawn past the image edge stops at it (#148)', () => {
    const draw = (shape: Record<string, unknown>) => {
      const a = makeImageInfo('s3://bkt/img.tif', 'img.tif');
      service.setActiveImage(a);
      (service as any).imageInfo = a;
      TestBed.inject(RegionStore).setDrawExtent({ x0: 0, y0: 0, x1: 100, y1: 80 });
      (service as any).relayoutEventHandler({ shapes: [shape] }, {} as any, service, {} as any);
      return service.getRegions();
    };

    it('a rectangle', () => {
      const [r] = draw({ x0: 60, x1: 150, y0: 50, y1: 120, type: 'rect' });
      const b = r.bounds as Rectangle;
      expect([b.x, b.y, b.width, b.height]).toEqual([60, 50, 40, 30]);
    });

    it('a line', () => {
      const [r] = draw({ x0: 50, x1: 150, y0: 40, y1: 40, type: 'line' });
      expect((r.bounds as Polygon).xpoints).toEqual([50, 100]);
    });

    it('a closed path', () => {
      const [r] = draw({ type: 'path', path: 'M50,10L150,10L150,30L50,30Z' });
      const p = r.bounds as Polygon;
      expect(Math.max(...p.xpoints)).toBe(100);
      expect(p.closed).toBe(true);
    });

    it('nothing for a shape wholly off the image', () => {
      expect(draw({ x0: 120, x1: 150, y0: 10, y1: 20, type: 'rect' })).toEqual([]);
    });
  });

  // ── Plotly follows the store (IVisualizer split (d)): it is not on the write path ──

  /** Make `#plot` look like a live Plotly graph (what liveGd() checks). */
  type LiveGd = HTMLElement & { _fullLayout: { _activeShapeIndex: number } };
  type ShapeDict = { name?: string; x0?: number; y0?: number };
  /** The private members these specs drive. */
  const internals = () =>
    service as unknown as {
      shapeProjection: { shapes: ShapeDict[]; syncSelectionFromPlot(): void };
      relayoutEventHandler(event: Record<string, unknown>): void;
    };
  function liveGraph(activeShapeIndex = -1): LiveGd {
    const gd = document.getElementById('plot') as LiveGd;
    gd._fullLayout = { _activeShapeIndex: activeShapeIndex };
    return gd;
  }
  const lastRelayout = (): { shapes: ShapeDict[] } =>
    (Plotly.relayout as unknown as jest.Mock).mock.calls.at(-1)?.[1];
  const drawnNames = (): Array<string | undefined> => lastRelayout().shapes.map((d) => d.name);

  it('a shape clicked on the plot is selected in the store, so a store delete removes it and redraws', () => {
    const a = makeImageInfo('s3://bkt/img.tif', 'img.tif');
    service.setActiveImage(a);
    const regionStore = TestBed.inject(RegionStore);
    regionStore.setRegions([makeRect('s0'), makeRect('s1')]);
    liveGraph(1); // Plotly made shape 1 active on a click
    internals().shapeProjection.syncSelectionFromPlot(); // the mousedown handler's sample
    expect(regionStore.getSelectedShapeIndices()).toEqual([1]);

    regionStore.deleteActiveShape();

    expect(service.getRegions().map((r) => r.name)).toEqual(['s0']);
    expect(drawnNames()).toEqual(['s0']);
    expect(document.getElementById('plot')).toHaveProperty('_fullLayout._activeShapeIndex', -1);
  });

  it('redraws the shapes on a store undo/redo (heatmap undo)', () => {
    const regionStore = TestBed.inject(RegionStore);
    service.setActiveImage(makeImageInfo('s3://bkt/img.tif', 'img.tif'));
    liveGraph();
    regionStore.setRegions([makeRect('s0')]);
    regionStore.beginGesture(); // its own undo step (not folded into the first write)
    regionStore.setRegions([...regionStore.getRegions(), makeRect('s1')]);
    regionStore.endGesture();
    expect(drawnNames()).toEqual(['s0', 's1']);

    regionStore.undo();
    expect(drawnNames()).toEqual(['s0']);
    regionStore.redo();
    expect(drawnNames()).toEqual(['s0', 's1']);
  });

  it('redraws a Region Editor edit made straight on the store', () => {
    const regionStore = TestBed.inject(RegionStore);
    service.setActiveImage(makeImageInfo('s3://bkt/img.tif', 'img.tif'));
    liveGraph();
    regionStore.setRegions([makeRect('s0')]);
    regionStore.moveRegion(regionStore.getRegions()[0].id, 5, 7);
    expect(lastRelayout().shapes[0]).toMatchObject({ x0: 5, y0: 7 });
  });

  it('moves the edit handles to the store selection, and leaves a plot that already shows it alone', () => {
    const regionStore = TestBed.inject(RegionStore);
    service.setActiveImage(makeImageInfo('s3://bkt/img.tif', 'img.tif'));
    regionStore.setRegions([makeRect('s0'), makeRect('s1')]);
    const gd = liveGraph();
    const redraw = jest.spyOn(Plotly, 'redraw').mockResolvedValue(gd as unknown as Plotly.PlotlyHTMLElement);

    regionStore.selectRegion(regionStore.getRegions()[0]);
    expect(gd._fullLayout._activeShapeIndex).toBe(0);
    expect(redraw).toHaveBeenCalledTimes(1);

    gd._fullLayout._activeShapeIndex = 1; // a click on the plot…
    internals().shapeProjection.syncSelectionFromPlot(); // …synced into the store
    expect(regionStore.getSelectedShapeIndices()).toEqual([1]);
    expect(redraw).toHaveBeenCalledTimes(1); // no redraw for a change the plot made
  });

  it('commits a shape edited on the canvas without relayouting it back', () => {
    const regionStore = TestBed.inject(RegionStore);
    service.setActiveImage(makeImageInfo('s3://bkt/img.tif', 'img.tif'));
    liveGraph();
    regionStore.setRegions([makeRect('s0')]);
    (Plotly.relayout as unknown as jest.Mock).mockClear();

    internals().relayoutEventHandler({ 'shapes[0].x0': 3.4 });

    expect((regionStore.getRegions()[0].bounds as Rectangle).x).toBe(3);
    expect(Plotly.relayout).not.toHaveBeenCalled();
  });

  it('draws a transient region set without touching the stored one', () => {
    const regionStore = TestBed.inject(RegionStore);
    service.setActiveImage(makeImageInfo('s3://bkt/img.tif', 'img.tif'));
    liveGraph();
    regionStore.setRegions([makeRect('s0')]);

    regionStore.setRegions([makeRect('t0'), makeRect('t1')], false, false);

    expect(drawnNames()).toEqual(['t0', 't1']);
    expect(service.getRegions().map((r) => r.name)).toEqual(['s0']);
    expect(internals().shapeProjection.shapes.map((d) => d.name)).toEqual(['s0']);
  });

  it('does not redraw an image switch onto the outgoing plot, nor anything without a live graph', () => {
    const regionStore = TestBed.inject(RegionStore);
    service.setActiveImage(makeImageInfo('s3://bkt/a.tif', 'a.tif'));
    regionStore.setRegions([makeRect('s0')]); // no live graph: nothing to relayout
    expect(Plotly.relayout).not.toHaveBeenCalled();

    liveGraph();
    service.setActiveImage(makeImageInfo('s3://bkt/b.tif', 'b.tif'));
    expect(Plotly.relayout).not.toHaveBeenCalled();
    expect(internals().shapeProjection.shapes).toEqual([]); // b's (empty) set, for the next plot
  });

  it('draws a new profile line from the store event (no direct relayout in addProfileLine)', () => {
    const intensity = TestBed.inject(IntensityProfileService);
    const line = makeRect('line');
    jest.spyOn(intensity, 'addProfileLine').mockImplementation(() => {
      TestBed.inject(RegionStore).setRegions([line]);
      return line;
    });
    service.setActiveImage(makeImageInfo('s3://bkt/img.tif', 'img.tif'));
    liveGraph();
    expect(service.addProfileLine()).toBe(line);
    expect(drawnNames()).toEqual(['line']);
  });
});

describe('PlotlyService viewport + stack-state methods', () => {
  let service: PlotlyService;
  let relayout: jest.SpyInstance;
  let restyle: jest.SpyInstance;
  let purge: jest.SpyInstance;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);
    (service as unknown as { plotDiv: string }).plotDiv = 'plot';
    (service as any).imageInfo = { showStack: true, isGrayscale: true } as IImageInfo;
    document.body.innerHTML = '<div id="plot"></div>';
    relayout = jest.spyOn(Plotly, 'relayout').mockResolvedValue({} as any);
    restyle = jest.spyOn(Plotly as any, 'restyle').mockResolvedValue({} as any);
    purge = jest.spyOn(Plotly, 'purge').mockImplementation(() => undefined as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('setDragMode relayouts the drag mode', () => {
    // setDragMode only relayouts a LIVE Plotly graph (guards on `_fullLayout` so it no-ops when
    // another backend owns the div — see the relayout-handler suite's regression test).
    (document.getElementById('plot') as any)._fullLayout = {};
    service.setDragMode('pan');
    expect(relayout).toHaveBeenCalledWith('plot', { dragmode: 'pan' });
  });

  it('autoscale relayouts to autorange and clears the zoom box', () => {
    (service as any).zoom.zoomCoordinates = [1, 2, 3, 4];
    service.autoscale();
    expect((service as any).zoom.zoomCoordinates).toEqual([]);
    expect(relayout).toHaveBeenCalledWith('plot', expect.objectContaining({ 'xaxis.autorange': true }));
  });

  it('Fit to view over a high-definition zoom crop plots the whole image again, then autoscales', async () => {
    const loaded = { data: [[[0]]], sizes: [1, 1], ratios: [1, 1] };
    const info = { fileName: 'a.tif', trueImageSize: [1000, 500] };
    Object.assign(service as any, { fullImage: { loaded, info }, zoomCropShown: true, screenHeight: 600 });
    (service as any).plotType = PlotType.HEATMAP;
    const plot = jest.spyOn(service, 'plot').mockResolvedValue(true);
    service.autoscale();
    expect(plot).toHaveBeenCalledWith('plot', loaded, info, 600, PlotType.HEATMAP, true);
    await plot.mock.results[0].value;
    expect(relayout).toHaveBeenCalledWith('plot', expect.objectContaining({ 'xaxis.autorange': true }));
  });

  it('getVisibleImageRect reads the axis ranges of a live 2D image plot, clamped to the image', () => {
    Object.assign(service as any, { trueImgSize: [0, 1000, 0, 500], plottedType: PlotType.HEATMAP });
    const gd = document.getElementById('plot') as any;
    gd._fullLayout = { xaxis: { range: [-50, 300] }, yaxis: { range: [400, 200] } };
    expect(service.getVisibleImageRect()).toEqual({ x: 0, y: 200, width: 300, height: 200 });
    (service as any).plottedType = PlotType.SURFACE; // a 3D view has no image area
    expect(service.getVisibleImageRect()).toBeNull();
    (service as any).plottedType = PlotType.HEATMAP;
    delete gd._fullLayout; // another backend owns the div
    expect(service.getVisibleImageRect()).toBeNull();
  });

  it('showImageRect zooms to the area like a box zoom', () => {
    Object.assign(service as any, { trueImgSize: [0, 1000, 0, 500], plotType: PlotType.HEATMAP });
    const box = jest.spyOn((service as any).zoom, 'applyZoomToBox').mockImplementation(() => undefined);
    service.showImageRect({ x: 100, y: 50, width: 200, height: 100 });
    expect(box).toHaveBeenCalledWith([100, 300, 150, 50]);
  });

  it('purgePlot purges the plot div', () => {
    service.purgePlot();
    expect(purge).toHaveBeenCalledWith(document.getElementById('plot'));
  });

  it('reset and purgePlot leave a plot div that is no longer on the page alone', () => {
    // A root singleton outlives the visualizer it last plotted into: jit-ui re-creating the
    // viewer left the old viewer's id here, and Plotly threw "No DOM element with id
    // 'viz-plot-0' exists on the page" from the next image's reset.
    const newPlot = jest.spyOn(Plotly, 'newPlot').mockResolvedValue({} as any);
    (service as unknown as { plotDiv: string }).plotDiv = 'viz-plot-0';
    expect(() => service.reset()).not.toThrow();
    expect(() => service.purgePlot()).not.toThrow();
    expect(newPlot).not.toHaveBeenCalled();
    expect(purge).not.toHaveBeenCalled();
  });

  it('reset blanks the plot div while it is on the page', () => {
    const newPlot = jest.spyOn(Plotly, 'newPlot').mockResolvedValue({} as any);
    service.reset();
    expect(newPlot).toHaveBeenCalledWith(
      document.getElementById('plot'),
      [],
      expect.anything(),
      expect.anything(),
    );
  });

  it('setColormap restyles the colorscale of a live Plotly graph and writes the store', () => {
    const gd = document.getElementById('plot') as any;
    gd._fullLayout = {};
    service.setColormap({ data: { value: 'Viridis' } } as any);
    expect(restyle).toHaveBeenCalledWith(gd, { colorscale: ['Viridis'] });
  });

  it('setReverseScale restyles reversescale of a live Plotly graph', () => {
    const gd = document.getElementById('plot') as any;
    gd._fullLayout = {};
    service.setReverseScale(true);
    expect(restyle).toHaveBeenCalledWith(gd, { reversescale: true });
  });

  it('display/shape restyles skip a div another backend owns (OSD-PLOTLY-26)', () => {
    // No _fullLayout: the div was purged and handed to OSD/napari.
    service.setColormap({ data: { value: 'Viridis' } } as any);
    service.setReverseScale(true);
    expect(relayout).not.toHaveBeenCalled();
    expect(restyle).not.toHaveBeenCalled();
  });

  it('setShowStack(false) resets the slice index and relayouts', () => {
    const gd = document.getElementById('plot') as any;
    gd._fullLayout = {};
    service.setShowStack(false);
    expect((service as any).imageInfo.showStack).toBe(false);
    expect(relayout).toHaveBeenCalledWith(gd, { showstack: false });
  });

  it('setShowStack does not relayout a div with no live Plotly graph', () => {
    service.setShowStack(false);
    expect((service as any).imageInfo.showStack).toBe(false);
    expect(relayout).not.toHaveBeenCalled();
  });

  it('stack-loading flags round-trip through their subjects', () => {
    const vals: boolean[] = [];
    service.isStackLoading$().subscribe((v) => vals.push(v));
    service.setStackLoading(true);
    expect(vals[vals.length - 1]).toBe(true);
  });

  it('exposes the stack-progress and autoscale event streams', () => {
    expect(service.getStackLoadingProgress$()).toBeDefined();
    expect(service.getAutoscaleEvent()).toBeDefined();
  });

  it('has no OSD view options, volume resolution or viewport signal (capability-gated)', () => {
    expect(service.getOsdViewOptions()).toBeNull();
    expect(service.getVolumeResolution()).toBeNull();
    expect(service.getIntensitySampling()).toBeNull();
  });
});

describe('PlotlyService service-lifetime subscriptions (review CORE-1)', () => {
  let service: PlotlyService;
  let imageInfo: IImageInfo;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);
    jest
      .spyOn((service as unknown as { loader: { loadImage(u: string): Promise<Image> } }).loader, 'loadImage')
      .mockImplementation((url: string) => Image.load(url));
    imageInfo = {
      urls: [path.join(__dirname, 'test_grayscale.png')],
      trueImageSize: [1344, 1024],
      scaleRatio: true,
      isGrayscale: true,
      showStack: false,
    } as IImageInfo;
    document.body.innerHTML = '<div id="plot"></div>';
  });

  afterEach(() => jest.restoreAllMocks());

  const channel = (min: number, max: number): IChannelState => ({
    index: 0,
    name: 'Intensity',
    color: '#ffffff',
    min,
    max,
    gamma: 1,
    visible: true,
  });

  it('re-arms the channel and region subscriptions on the next plot after unsubscribe()', async () => {
    const store = TestBed.inject(VisualizerStore);
    const regionStore = TestBed.inject(RegionStore);
    // A destroyed VisualizerComponent tears the root singleton's subscriptions down...
    service.unsubscribe();
    // ...and a recreated one loads and plots the next image.
    const loaded = await service.load(imageInfo, 0);
    await service.plot('plot', loaded, imageInfo, 811, PlotType.HEATMAP);

    const restyle = jest.spyOn(Plotly, 'restyle').mockResolvedValue(document.createElement('div') as never);
    const emitProfiles = jest.spyOn(TestBed.inject(IntensityProfileService), 'emitProfiles');
    store.setChannelStates([channel(10, 20)]);
    expect(restyle).toHaveBeenCalledWith(
      document.getElementById('plot'),
      expect.objectContaining({ zmin: 10, zmax: 20 }),
    );

    const r = new Region();
    r.bounds = Object.assign(new Rectangle(), { x: 1, y: 1, width: 5, height: 5 });
    regionStore.setRegions([r]);
    expect(emitProfiles).toHaveBeenCalled();
  });

  it('redraws the contours of a window drag once per frame, with the latest window', async () => {
    const store = TestBed.inject(VisualizerStore);
    const loaded = await service.load(imageInfo, 0);
    await service.plot('plot', loaded, imageInfo, 811, PlotType.CONTOUR);
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((f) => frames.push(f));
    const restyle = jest.spyOn(Plotly, 'restyle').mockResolvedValue(document.createElement('div') as never);
    for (const max of [200, 150, 100]) store.setChannelStates([channel(10, max)]);
    expect(restyle).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    frames[0](0);
    expect(restyle).toHaveBeenCalledTimes(1);
    expect(restyle.mock.calls[0][1]).toMatchObject({ zmin: 10, zmax: 100 });
  });

  it('does not double-subscribe when plot runs without a prior unsubscribe()', async () => {
    const store = TestBed.inject(VisualizerStore);
    const loaded = await service.load(imageInfo, 0);
    await service.plot('plot', loaded, imageInfo, 811, PlotType.HEATMAP);
    await service.plot('plot', loaded, imageInfo, 811, PlotType.HEATMAP);

    const apply = jest
      .spyOn(service as unknown as { applyChannelDisplay(): void }, 'applyChannelDisplay')
      .mockImplementation(() => undefined);
    store.setChannelStates([channel(1, 2)]);
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

/**
 * Async results must not land after the user moved on (review OSD-PLOTLY-8):
 * an intensity-sampling fetch for the previous image, or a high-def zoom crop
 * that arrives after the div was handed to another backend.
 */
describe('PlotlyService async supersession (review OSD-PLOTLY-8)', () => {
  let service: PlotlyService;
  let zoom$: Subject<ArrayBuffer>;

  beforeEach(() => {
    zoom$ = new Subject<ArrayBuffer>();
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    TestBed.overrideProvider(TILE_ACCESS_PORT, {
      useValue: {
        getSelectedInfoB64: () => null,
        getAuthHeaders: () => Promise.resolve({}),
        zoomOnRegion: () => zoom$,
        selectDiagramDisplay: () => undefined,
      },
    });
    service = TestBed.inject(PlotlyService);
    document.body.innerHTML = '<div id="plot"></div>';
  });

  afterEach(() => jest.restoreAllMocks());

  it('drops an intensity-sampling load that a newer one superseded', async () => {
    const intensity = TestBed.inject(IntensityProfileService);
    const releases: Array<() => void> = [];
    type Loader = { loadSlice(info: IImageInfo): Promise<{ frame: unknown[]; ratios: number[] }> };
    jest
      .spyOn(intensity as unknown as Loader, 'loadSlice')
      .mockImplementation(
        (info: IImageInfo) =>
          new Promise((resolve) => releases.push(() => resolve({ frame: [[info.fileName!]], ratios: [1, 1] }))),
      );
    const info = (name: string) =>
      ({ fileName: name, urls: [name], trueImageSize: [1, 1] }) as unknown as IImageInfo;
    // The router samples through the IntensityProfileService (IVisualizer split, intensity routing).
    const a = intensity.ensureIntensitySampling(info('A'), 0);
    const b = intensity.ensureIntensitySampling(info('B'), 0);
    releases[1](); // B first
    await b;
    releases[0](); // then the slow A
    await a;
    expect((intensity as unknown as { frames: { frames: unknown } }).frames.frames).toEqual([[['B']]]);
    // ...and the Plotly pixel tools' frames are not the profiles' (OSD-PLOTLY-2).
    expect((service as any).cachedImageFrames).toBeUndefined();
  });

  it('drops a high-def zoom crop that arrives after the plot was purged for another backend', async () => {
    const s = service as any;
    s.plotDiv = 'plot';
    s.trueImgSize = [0, 1000, 0, 800];
    s.imageInfo = { isGrayscale: true, fileName: 'f.tif' } as IImageInfo;
    s.fileName = 'f.tif';
    jest.spyOn(Plotly, 'purge').mockImplementation(() => undefined as never);
    const image = { width: 2, height: 2, grey: () => ({ data: [1, 2, 3, 4] }) };
    jest.spyOn(Image, 'load').mockResolvedValue(image as never);
    const heatmap = jest.spyOn(s, 'plotHeatmap').mockResolvedValue(undefined);
    const registry = jest.spyOn(s, 'plotViaRegistry').mockResolvedValue(undefined);
    s.zoom.triggerZoom([100, 200, 300, 400]);
    service.purgePlot(); // same file, user switched to the OSD image view
    zoom$.next(new ArrayBuffer(4));
    await new Promise((r) => setTimeout(r, 0));
    expect(heatmap).not.toHaveBeenCalled();
    expect(registry).not.toHaveBeenCalled();
  });

  /** A Heatmap plot with a live layout, a crop decoder that resolves when told, and spies. */
  const liveCrop = () => {
    const s = service as any;
    s.plotDiv = 'plot';
    s.trueImgSize = [0, 1000, 0, 800];
    s.imageInfo = { isGrayscale: true, fileName: 'f.tif' } as IImageInfo;
    s.fileName = 'f.tif';
    (document.getElementById('plot') as any)._fullLayout = { xaxis: {}, yaxis: {} };
    const relayout = jest.spyOn(Plotly, 'relayout').mockResolvedValue(undefined as never);
    let decode!: () => void;
    const image = { width: 2, height: 2, grey: () => ({ data: [1, 2, 3, 4] }) };
    jest
      .spyOn(Image, 'load')
      .mockImplementation(() => new Promise((resolve) => (decode = () => resolve(image as never))) as never);
    const render = jest.spyOn(s, 'renderZoomCrop');
    jest.spyOn(s, 'plotHeatmap').mockResolvedValue(undefined);
    jest.spyOn(s, 'plotViaRegistry').mockResolvedValue(undefined);
    const loading = jest.spyOn(TestBed.inject(IMAGE_STATE_PORT), 'setImageLoading');
    const flush = () => new Promise((r) => setTimeout(r, 0));
    return { s, relayout, render, loading, flush, decode: () => decode() };
  };

  it('Fit to view before the crop arrives: the late crop is dropped and loading cleared', async () => {
    const { s, render, loading, flush } = liveCrop();
    s.zoom.triggerZoom([100, 200, 300, 400]);
    expect(s.zoom.cropPending).toBe(true);
    service.autoscale(); // Fit to view while the crop is requested
    expect(loading).toHaveBeenLastCalledWith(false);
    expect(s.zoom.cropPending).toBe(false);
    zoom$.next(new ArrayBuffer(4)); // the late response (its request was unsubscribed)
    await flush();
    expect(render).not.toHaveBeenCalled();
  });

  it('Fit to view while the crop decodes: the decoded crop is not drawn', async () => {
    const { s, render, loading, flush, decode } = liveCrop();
    s.zoom.triggerZoom([100, 200, 300, 400]);
    zoom$.next(new ArrayBuffer(4)); // arrived, now decoding
    service.autoscale();
    decode();
    await flush();
    expect(render).not.toHaveBeenCalled();
    expect(loading).toHaveBeenLastCalledWith(false);
  });

  it("Plotly's own autoscale (double-click) drops a crop in flight too", async () => {
    const { s, render, flush } = liveCrop();
    s.zoom.triggerZoom([100, 200, 300, 400]);
    s.zoom.onRelayout({ 'xaxis.autorange': true, 'yaxis.autorange': false });
    zoom$.next(new ArrayBuffer(4)); // unsubscribed: never decoded
    await flush();
    expect(Image.load).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(s.zoom.cropPending).toBe(false);
  });

  /** A crop decoded and rendering, its render held open until `finish()`. */
  const renderingCrop = async () => {
    const c = liveCrop();
    let finish!: () => void;
    c.render.mockImplementation(() => ({ rendered: new Promise<void>((r) => (finish = r)), reapplyRange: false }));
    c.s.zoom.triggerZoom([100, 200, 300, 400]);
    zoom$.next(new ArrayBuffer(4));
    c.decode();
    await c.flush();
    expect(c.render).toHaveBeenCalledTimes(1);
    return { ...c, finish: () => finish() };
  };

  it('Fit to view while the crop renders clears loading, and the old render leaves it alone', async () => {
    const { loading, flush, finish } = await renderingCrop();
    expect(loading).toHaveBeenLastCalledWith(true);
    service.autoscale();
    expect(loading).toHaveBeenLastCalledWith(false);
    loading.mockClear();
    finish();
    await flush();
    expect(loading).not.toHaveBeenCalled();
  });

  it('the old render settling does not clear the loading of a newer crop', async () => {
    const { s, loading, flush, finish } = await renderingCrop();
    s.zoom.triggerZoom([150, 250, 300, 400]); // a newer crop, still requested
    expect(loading).toHaveBeenLastCalledWith(true);
    finish(); // the superseded render settles
    await flush();
    expect(loading).toHaveBeenLastCalledWith(true);
    expect(s.zoom.cropPending).toBe(true);
  });

  it('a crop that is not cancelled is still drawn', async () => {
    const { s, render, flush, decode } = liveCrop();
    s.zoom.triggerZoom([100, 200, 300, 400]);
    zoom$.next(new ArrayBuffer(4));
    decode();
    await flush();
    expect(render).toHaveBeenCalledTimes(1);
    expect(s.zoom.cropPending).toBe(false);
  });

  it('sizes the zoom crop request from its own plot div, not a host element id (CORE-24)', () => {
    const s = service as any;
    s.plotDiv = 'plot';
    s.trueImgSize = [0, 1000, 0, 800];
    s.imageInfo = { isGrayscale: true, fileName: 'f.tif' } as IImageInfo;
    const measure = jest.spyOn(PlotUtilities.prototype, 'getDomRectangle');
    s.zoom.triggerZoom([100, 200, 300, 400]);
    // (The profiles' crop is sized from the same div: the router points the
    // IntensityProfileService at it — routing-visualizer.service.spec.ts.)
    expect(measure.mock.calls).toEqual([['plot']]);
  });

  it("loads a stack's slices in parallel, keeping slice order (OSD-PLOTLY-31)", async () => {
    const s = (service as any).loader;
    s.stackLoading$.next(true);
    const pending: Array<{ url: string; resolve: (img: unknown) => void }> = [];
    const img = (v: number) => ({ width: 1, height: 1, grey: () => ({ data: [v] }) });
    const loadImage = jest
      .spyOn(s, 'loadImage')
      .mockImplementation(
        (url: unknown) => new Promise((resolve) => pending.push({ url: url as string, resolve })),
      );
    loadImage.mockImplementationOnce(() => Promise.resolve(img(-1))); // the displayed-slice probe
    const info = {
      fileName: 'stack',
      isStack: true,
      showStack: true,
      isGrayscale: true,
      urls: ['s0', 's1', 's2', 's3', 's4'],
      trueImageSize: [1, 1],
    } as unknown as IImageInfo;
    const run = service.load(info, 0);
    await new Promise((r) => setTimeout(r, 0));
    expect(pending.map((p) => p.url)).toEqual(['s0', 's1', 's2', 's3']); // 4 in flight
    // Resolve out of order.
    while (pending.length) {
      const p = pending.pop()!;
      p.resolve(img(Number(p.url.slice(1))));
      await new Promise((r) => setTimeout(r, 0));
    }
    const loaded = await run;
    expect(loaded.data.map((m: number[][]) => m[0][0])).toEqual([0, 1, 2, 3, 4]);
  });

  // ── IDataRenderer.load(info, z, signal) (review CORE-11) ──────────────
  it('cancels the image request and rejects with an AbortError when the load is aborted', async () => {
    const http = TestBed.inject(HttpTestingController);
    const ctl = new AbortController();
    const info = { fileName: 'a.png', urls: ['a.png'], trueImageSize: [1, 1] } as unknown as IImageInfo;
    const run = service.load(info, 0, ctl.signal);
    const req = http.expectOne('a.png');
    ctl.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(req.cancelled).toBe(true);
  });

  it('rejects an already-aborted load without requesting anything', async () => {
    const http = TestBed.inject(HttpTestingController);
    const ctl = new AbortController();
    ctl.abort();
    const info = { fileName: 'a.png', urls: ['a.png'], trueImageSize: [1, 1] } as unknown as IImageInfo;
    await expect(service.load(info, 0, ctl.signal)).rejects.toMatchObject({ name: 'AbortError' });
    http.expectNone('a.png');
  });

  it('stops a stack load when aborted: no further slices are requested', async () => {
    const s = (
      service as unknown as {
        loader: {
          stackLoading$: Subject<boolean>;
          stackLoadingProgress$: { value: number };
          loadImage(url: string, signal?: AbortSignal): Promise<unknown>;
        };
      }
    ).loader;
    s.stackLoading$.next(true);
    const img = { width: 1, height: 1, grey: () => ({ data: [0] }) };
    const requested: string[] = [];
    jest.spyOn(s, 'loadImage').mockImplementation((url: unknown, signal: unknown) => {
      requested.push(url as string);
      if (url === 's0' && requested.length === 1) return Promise.resolve(img); // the displayed-slice probe
      return new Promise((resolve, reject) => {
        (signal as AbortSignal).addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    });
    const ctl = new AbortController();
    const info = {
      fileName: 'stack',
      isStack: true,
      showStack: true,
      isGrayscale: true,
      urls: ['s0', 's1', 's2', 's3', 's4', 's5'],
      trueImageSize: [1, 1],
    } as unknown as IImageInfo;
    const run = service.load(info, 0, ctl.signal);
    await new Promise((r) => setTimeout(r, 0));
    expect(requested).toEqual(['s0', 's0', 's1', 's2', 's3']); // probe + 4 in flight
    ctl.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((r) => setTimeout(r, 0));
    expect(requested).toHaveLength(5); // s4, s5 never requested
    expect(s.stackLoadingProgress$.value).toBe(0);
  });
});

describe('PlotlyService canvas tools (setActiveTool)', () => {
  let service: PlotlyService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);
    document.body.innerHTML = '<div id="plot"></div>';
    (service as unknown as { plotDiv: string }).plotDiv = 'plot';
  });

  afterEach(() => service.setActiveTool(null));

  const overlays = () => document.querySelectorAll('#plot > canvas').length;

  it('arms one tool at a time over the plot div', () => {
    service.setActiveTool('wand', { sensitivity: 2 });
    expect(overlays()).toBe(1);
    service.setActiveTool('brush', { size: 8 });
    expect(overlays()).toBe(1);
    service.setActiveTool('drawrect'); // a region mode arms no canvas tool
    expect(overlays()).toBe(0);
  });

  it("hands the tools a frame whose whole pixels are a heatmap cell's edges", () => {
    // The traces draw cell (i, j) over origin + [i, i + 1)·ratio, as OSD and napari draw their
    // pixels, so the tools' frame starts at the cached origin.
    service.setSamplingFrames([[[1, 2]]], [2, 4], [100, 50]);
    const cached = (service as unknown as { toolHost: CanvasToolHost }).toolHost.getCachedImageData()!;
    expect([cached.originX, cached.originY]).toEqual([100, 50]);
    const frame = MatrixFrame.from(cached);
    // Cell 0 covers [100, 102) × [50, 54); its right edge (102) starts pixel 1.
    expect([Math.floor(frame.toMatrixX(101.9)), Math.floor(frame.toMatrixY(53.9))]).toEqual([0, 0]);
    expect(Math.floor(frame.toMatrixX(102))).toBe(1);
  });

  it('a deprecated setter disarms only its own tool', () => {
    service.setBrushMode(true, { size: 8 });
    service.setWandMode(false);
    expect(overlays()).toBe(1);
    service.setBrushMode(false);
    expect(overlays()).toBe(0);
  });
});

/**
 * Characterization ahead of the PlotlyService split (review §6, proposal B):
 * the layouts the renderers hand Plotly, and the isosurface band mapping.
 */
describe('PlotlyService layouts and isosurface band (characterization)', () => {
  let service: PlotlyService;
  type Internals = {
    screenHeight: number;
    scaleratio: boolean;
    dragMode: string;
    imageLength: number;
    plotType: PlotType;
    getHeatmapLayout(x: number[], y: number[]): Record<string, unknown>;
    layoutContext(): ImageLayoutContext;
    buildTraceInput(info: IImageInfo, loaded: unknown, size: number[]): { isoMin: number; isoMax: number };
  };
  const internals = () => service as unknown as Internals;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);
    Object.assign(service, { screenHeight: 600, scaleratio: true, dragMode: 'pan', imageLength: 2 });
  });

  afterEach(() => jest.restoreAllMocks());

  it('builds the heatmap layout: image-aligned axes, the z-plane slider and the region shapes', () => {
    const layout = internals().getHeatmapLayout([0, 100], [80, 0]);
    expect(layout).toEqual({
      xaxis: { constrain: 'range', constraintoward: 'center', side: 'top', ticks: '', range: [0, 100] },
      yaxis: {
        constrain: 'range',
        constraintoward: 'center',
        range: [80, 0],
        ticks: '',
        ticksuffix: '  ',
        autorange: false,
        scaleanchor: 'x',
      },
      margin: { t: 30, b: 5, l: 55, r: 5 },
      height: 600,
      sliders: [
        {
          pad: { t: 50 },
          currentvalue: { visible: true, prefix: 'Z-plane:', xanchor: 'right' },
          steps: [
            { label: 1, method: 'restyle', args: ['visible', [true, false]] },
            { label: 2, method: 'restyle', args: ['visible', [false, true]] },
          ],
        },
      ],
      autosize: true,
      shapes: [],
      activeshape: { fillcolor: service.getFillColor() },
      dragmode: 'pan',
      newshape: { line: { color: service.getShapeColor(), width: 3 } },
    });
  });

  it('drops the aspect lock and the drag mode when they are off', () => {
    Object.assign(service, { scaleratio: false, dragMode: '' });
    type Layout = { yaxis: { scaleanchor: unknown }; dragmode: unknown };
    const layout = internals().getHeatmapLayout([0, 1], [1, 0]) as Layout;
    expect(layout.yaxis.scaleanchor).toBe(false);
    expect(layout.dragmode).toBe(false);
  });

  it('builds the overlay, chart, volume and surface layouts', () => {
    expect(overlayLayout(internals().layoutContext(), [0, 10], [10, 0])).toMatchObject({
      xaxis: { range: [0, 10], side: 'top' },
      yaxis: { range: [10, 0], scaleanchor: 'x', autorange: false },
      height: 600,
      shapes: [],
      dragmode: 'pan',
    });
    expect(chartLayout(600)).toEqual({
      margin: { t: 30, b: 45, l: 60, r: 20 },
      height: 600,
      autosize: true,
      xaxis: { title: 'Position (px)' },
      yaxis: { title: 'Intensity' },
      dragmode: false,
    });
    expect(volumeLayout(600)).toMatchObject({
      height: 600,
      scene: { zaxis: { title: 'Z-plane' }, aspectmode: 'cube' },
    });
    expect(surfaceLayout(0.4)).toMatchObject({
      scene: { aspectratio: { x: 1, y: 1, z: 0.4 }, aspectmode: 'manual' },
    });
  });

  it('maps the 0–255 iso slider onto the measured volume range, inset 3% from its edges', () => {
    internals().plotType = PlotType.ISOSURFACE;
    const info = { isGrayscale: true } as IImageInfo;
    const loaded = {
      data: [
        [
          [10, 20],
          [30, 50],
        ],
      ],
      sizes: [2, 2],
      ratios: [1, 1],
    };
    const input = internals().buildTraceInput(info, loaded, [0, 2, 0, 2]);
    // range [10, 50]: pad 1.2, usable 37.6
    expect(input.isoMin).toBeCloseTo(11.2);
    expect(input.isoMax).toBeCloseTo(48.8);

    // A live isosurface is restyled in place, through the same mapping.
    document.body.innerHTML = '<div id="plot"></div>';
    const gd = document.getElementById('plot') as unknown as { _fullLayout: object };
    gd._fullLayout = {};
    (service as unknown as { plotDiv: string }).plotDiv = 'plot';
    const restyle = jest
      .spyOn(Plotly as unknown as { restyle(): Promise<unknown> }, 'restyle')
      .mockResolvedValue(undefined);
    service.getIsosurfaceControls()!.setIsoRange(255, 0); // reversed: normalised
    expect(restyle).toHaveBeenCalledWith(gd, { isomin: [expect.closeTo(11.2)], isomax: [expect.closeTo(48.8)] });
  });

  it('uses the slider values as-is before a volume has been measured', () => {
    internals().plotType = PlotType.HEATMAP;
    const input = internals().buildTraceInput(
      { isGrayscale: true } as IImageInfo,
      { data: [[[1]]], sizes: [1, 1], ratios: [1, 1] },
      [0, 1, 0, 1],
    );
    expect([input.isoMin, input.isoMax]).toEqual([0, 255]);
  });
});

describe('PlotlyService dedicated renderers (characterization)', () => {
  let service: PlotlyService;
  /** Every Plotly draw: [function, div, traces, layout, config]. */
  let draws: unknown[][];
  let purge: jest.SpyInstance;
  let setEvents: jest.SpyInstance;
  type Internals = {
    plotDiv: string;
    imageLength: number;
    urls: string[];
    screenHeight: number;
    recolor: { plot: () => Promise<string[] | null> };
    getHeatmapLayout(x: number[], y: number[]): unknown;
    renderZoomCrop(
      frame: unknown,
      ratios: number[],
      size: [number, number],
      imageSize: number[],
    ): { rendered: Promise<unknown>; reapplyRange: boolean };
  };
  const internals = () => service as unknown as Internals;
  const frames = [
    [
      [1, 2],
      [3, 4],
    ],
    [
      [5, 6],
      [7, 8],
    ],
  ];
  const loaded = { data: frames, ratios: [2, 3], sizes: [2, 2], filename: 'f.png' };
  const info = (isGrayscale: boolean) =>
    ({ fileName: 'f.png', urls: ['a.png', 'b.png'], trueImageSize: [4, 6], isGrayscale }) as unknown as IImageInfo;
  const extent = [0, 4, 0, 6];

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PlotlyService);
    document.body.innerHTML = '<div id="plot"></div>';
    draws = [];
    const record =
      (name: string) =>
      (...args: unknown[]) => {
        draws.push([name, ...args]);
        return Promise.resolve(document.getElementById('plot'));
      };
    jest.spyOn(Plotly, 'newPlot').mockImplementation(record('newPlot') as never);
    jest.spyOn(Plotly, 'react').mockImplementation(record('react') as never);
    purge = jest.spyOn(Plotly, 'purge').mockImplementation(() => undefined as never);
    setEvents = jest
      .spyOn(service as unknown as { setEvents(...args: unknown[]): void }, 'setEvents')
      .mockImplementation(() => undefined);
    // A colour image draws its raw frames (the channel display is PlotlyImageRecolor's spec).
    internals().recolor.plot = () => Promise.resolve(null);
  });

  afterEach(() => jest.restoreAllMocks());

  /** The per-plot state a render leaves behind. */
  const state = () => {
    const s = internals();
    return [s.plotDiv, s.imageLength, s.urls, s.screenHeight];
  };
  const store = () => TestBed.inject(VisualizerStore);
  const colorscale = () => store().currentColormap().data.value;

  it('draws a grayscale heatmap: one trace per frame, the heatmap layout and the 2D config', async () => {
    await expect(service.plot('plot', loaded, info(true), 600, PlotType.HEATMAP)).resolves.toBe(true);
    expect(purge).toHaveBeenCalledWith('plot');
    expect(draws).toEqual([
      [
        'newPlot',
        'plot',
        buildHeatmapTraces(frames, extent, [2, 3], colorscale(), store().currentReverseScale()),
        internals().getHeatmapLayout([0, 4], [6, 0]),
        CONFIG,
      ],
    ]);
    expect(state()).toEqual(['plot', 2, ['a.png', 'b.png'], 600]);
    expect(setEvents).toHaveBeenCalledWith('plot', true, 600);
  });

  it('draws a grayscale surface with the surface layout and the 3D config', async () => {
    await service.plot('plot', loaded, info(true), 600, PlotType.SURFACE);
    expect(draws).toEqual([
      [
        'newPlot',
        'plot',
        buildSurfaceTraces(frames, colorscale(), store().currentReverseScale()),
        surfaceLayout(0.4),
        CONFIG_SURFACE,
      ],
    ]);
    expect(state()).toEqual(['plot', 2, ['a.png', 'b.png'], 600]);
    expect(setEvents).toHaveBeenCalledWith('plot', true, 600);
  });

  it('draws a colour image as RGB image traces of its size', async () => {
    await service.plot('plot', loaded, info(false), 600, PlotType.HEATMAP);
    expect(draws).toEqual([
      [
        'newPlot',
        'plot',
        buildRgbImageTraces(frames, extent, [2, 3], 2, 2, undefined),
        internals().getHeatmapLayout([0, 4], [6, 0]),
        CONFIG,
      ],
    ]);
    expect(state()).toEqual(['plot', 2, ['a.png', 'b.png'], 600]);
    expect(setEvents).toHaveBeenCalledWith('plot', false, 600);
  });

  it.each([
    [PlotType.HEATMAP, true],
    [PlotType.SURFACE, true],
    [PlotType.HEATMAP, false],
  ])('updates a %s (grayscale %s) in place with Plotly.react', async (type, gray) => {
    await service.plot('plot', loaded, info(gray), 600, type, true);
    expect(purge).not.toHaveBeenCalled();
    expect(draws.map((d) => d[0])).toEqual(['react']);
  });

  it.each([true, false])("re-renders a high-def zoom crop (grayscale %s) at the crop's size", async (gray) => {
    await service.plot('plot', loaded, info(gray), 600, PlotType.HEATMAP);
    draws = [];
    const crop = [
      [
        [9, 9, 9],
        [9, 9, 9],
      ],
    ];
    const { rendered, reapplyRange } = internals().renderZoomCrop(crop, [0.5, 0.25], [3, 2], [1, 4, 2, 4]);
    await rendered;
    const traces = gray
      ? buildHeatmapTraces([crop], [1, 4, 2, 4], [0.5, 0.25], colorscale(), store().currentReverseScale())
      : buildRgbImageTraces([crop], [1, 4, 2, 4], [0.5, 0.25], 3, 2, undefined);
    expect(draws).toEqual([['newPlot', 'plot', traces, internals().getHeatmapLayout([1, 4], [4, 2]), CONFIG]]);
    expect(reapplyRange).toBe(true);
    expect(state()).toEqual(['plot', 1, ['a.png', 'b.png'], 600]);
  });
});

describe('PlotlyService — Cellpose run on a stack slice loaded alone (#105 re-review)', () => {
  // With showStack off the cache holds one frame, so activeFrameIndex() is 0 on every slice:
  // the run's image|slice key must come from zIndex, or a slice switch goes unnoticed.
  const setup = (onSegment: (s: PlotlyService) => void) => {
    const ref: { service?: PlotlyService } = {};
    const segmenter: ICellSegmenter = {
      segmentCells: async (img): Promise<CellSegmentation> => {
        onSegment(ref.service!);
        const labels = new Uint32Array(img.width * img.height);
        for (let y = 2; y < img.height - 2; y++)
          for (let x = 2; x < img.width - 2; x++) labels[y * img.width + x] = 1;
        return { labels, width: img.width, height: img.height, count: 1 };
      },
    };
    TestBed.configureTestingModule({
      imports: [],
      providers: [
        PlotlyService,
        ...VIZ_PORT_STUBS,
        MessageService,
        { provide: CELL_SEGMENTER, useValue: segmenter },
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    const service = TestBed.inject(PlotlyService);
    ref.service = service;
    const s = service as any;
    s.fileName = 'stack.tif';
    s.cachedImageFrames = [Array.from({ length: 40 }, () => new Array(40).fill(120))]; // one slice
    const data = new Uint8ClampedArray(40 * 40 * 4).fill(120);
    jest
      .spyOn(service, 'getDisplayedPixelData')
      .mockReturnValue({ width: 40, height: 40, channels: 4, data } as any);
    jest.spyOn(service, 'getDisplayedSourceRect').mockReturnValue({ x: 0, y: 0, width: 40, height: 40 });
    jest.spyOn(service, 'getTrueImageSize').mockReturnValue({ width: 40, height: 40 } as any);
    let regions: Region[] = [];
    jest.spyOn(service, 'getRegions').mockImplementation(() => regions);
    jest.spyOn(service, 'setRegions').mockImplementation((r: Region[]) => {
      regions = r;
    });
    return { service, regions: () => regions };
  };

  afterEach(() => jest.restoreAllMocks());

  it('discards the result when the user moves to another slice during the run', async () => {
    const { service, regions } = setup((s) => s.setZIndex(1));
    expect(await service.segmentViewCellpose()).toBe(0);
    expect(regions()).toEqual([]);
  });

  it('commits the result when the slice stays the same', async () => {
    const { service, regions } = setup(() => undefined);
    service.setZIndex(1);
    expect(await service.segmentViewCellpose()).toBe(1);
    expect(regions().length).toBe(1);
  });
  it('reads the server crop only when it looks like the view (not for a multichannel display)', async () => {
    const { service } = setup(() => undefined);
    const s = service as any;
    expect(s.tiles).toBeTruthy();
    const run = jest.spyOn(s.cellSegmentTool, 'segmentView').mockResolvedValue(0);
    await service.segmentViewCellpose();
    expect((run.mock.calls[0][2] as { tileAccess?: unknown }).tileAccess).toBe(s.tiles);
    // Four bands, e.g. Nucleus shown alone: the server's crop is not what the screen shows.
    TestBed.inject(VisualizerStore).setChannelStates(
      Array.from({ length: 4 }, (_, i) => ({
        index: i,
        name: `c${i}`,
        color: '#ffffff',
        min: 0,
        max: 255,
        gamma: 1,
        visible: i === 2,
      })),
    );
    await service.segmentViewCellpose();
    expect((run.mock.calls[1][2] as { tileAccess?: unknown }).tileAccess).toBeNull();
  });
});
