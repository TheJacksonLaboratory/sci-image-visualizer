import { OsdRegionOverlay } from './osd-region-overlay';
import { RegionStore } from '../../store/region-store.service';
import { VisualizerStore } from '../../store/visualizer-store.service';
import { Region, Rectangle, Polygon, MultiPolygon } from '../../models/region';
import { fakeOsdViewer } from '../../testing/fake-osd-viewer';
import { RegionSourceWorkerClient, openGeoJsonRegionSource } from '../../region-source/worker-region-source';

/**
 * Mock OpenSeadragon with an *identity* viewport (image coords == element
 * coords) and a MouseTracker that records its handler options so the tests can
 * drive press/drag/release/click directly. The last-created tracker's options
 * are stashed on `global.__trackerOpts`.
 */
jest.mock('openseadragon', () => ({
  __esModule: true,
  MouseTracker: class {
    constructor(opts: any) {
      (global as any).__trackerOpts = opts;
    }
    setTracking() {
      /* noop */
    }
    destroy() {
      /* noop */
    }
  },
  Point: class {
    constructor(
      public x: number,
      public y: number,
    ) {}
  },
}));

/** The captured MouseTracker handlers (press/drag/release/click/move). */
function handlers(): any {
  return (global as any).__trackerOpts;
}

function triRegion(): Region {
  const r = new Region();
  const p = new Polygon();
  p.npoints = 3;
  p.xpoints = [0, 10, 5];
  p.ypoints = [0, 0, 10];
  p.coordinates = [
    [0, 0],
    [10, 0],
    [5, 10],
  ];
  p.closed = true;
  r.bounds = p;
  return r;
}

function rectRegion(): Region {
  const r = new Region();
  const rect = new Rectangle();
  rect.x = 0;
  rect.y = 0;
  rect.width = 10;
  rect.height = 10;
  r.bounds = rect;
  return r;
}

function rectRegionAt(x: number, y: number, w: number, h: number): Region {
  const r = new Region();
  const rect = new Rectangle();
  rect.x = x;
  rect.y = y;
  rect.width = w;
  rect.height = h;
  r.bounds = rect;
  return r;
}

describe('OsdRegionOverlay — vertex tools', () => {
  let store: RegionStore;
  let overlay: OsdRegionOverlay;

  beforeEach(() => {
    store = new RegionStore(new VisualizerStore());
    overlay = new OsdRegionOverlay(fakeOsdViewer(), store);
  });

  afterEach(() => overlay.destroy());

  it('drawpolygon: clicks place vertices and clicking the first vertex closes it', () => {
    overlay.setMode('drawpolygon');
    const h = handlers();
    h.clickHandler({ position: { x: 0, y: 0 } }); // start
    h.clickHandler({ position: { x: 10, y: 0 } }); // vertex 2
    h.clickHandler({ position: { x: 5, y: 10 } }); // vertex 3
    h.clickHandler({ position: { x: 0, y: 0 } }); // click first -> close

    const regions = store.getRegions();
    expect(regions.length).toBe(1);
    const poly = regions[0].bounds as Polygon;
    expect(poly.closed).toBe(true);
    expect(poly.xpoints).toEqual([0, 10, 5]);
  });

  it('drawpolygon: a double-click closes it on the vertex it placed', () => {
    overlay.setMode('drawpolygon');
    const h = handlers();
    const at = (x: number, y: number, t: number) =>
      h.clickHandler({ position: { x, y }, originalEvent: { timeStamp: t } });
    at(0, 0, 0);
    at(40, 0, 1000);
    at(40, 40, 2000);
    at(0, 40, 3000);
    at(0, 40, 3200); // second click of the double-click
    const regions = store.getRegions();
    expect(regions.length).toBe(1);
    const poly = regions[0].bounds as Polygon;
    expect(poly.closed).toBe(true);
    expect(poly.xpoints).toEqual([0, 40, 40, 0]);
  });

  it('drawpolygon: two slow clicks on one spot are not a double-click', () => {
    overlay.setMode('drawpolygon');
    const h = handlers();
    const at = (x: number, y: number, t: number) =>
      h.clickHandler({ position: { x, y }, originalEvent: { timeStamp: t } });
    at(0, 0, 0);
    at(40, 0, 1000);
    at(40, 40, 2000);
    at(40, 40, 3000);
    expect(store.getRegions().length).toBe(0);
  });

  it('drawline: the first vertex is the press, the second the release, whatever lies between', () => {
    overlay.setMode('drawline');
    const h = handlers();
    h.pressHandler({ position: { x: 2, y: 3 } });
    h.dragHandler({ position: { x: 40, y: 5 } });
    h.dragHandler({ position: { x: 12, y: 30 } });
    h.releaseHandler({ position: { x: 20, y: 25 } });
    const regions = store.getRegions();
    expect(regions.length).toBe(1);
    const p = regions[0].bounds as Polygon;
    expect(p.closed).toBe(false);
    expect(p.xpoints).toEqual([2, 20]);
    expect(p.ypoints).toEqual([3, 25]);
  });

  it('a shape drawn past the image edge stops at it (#148)', () => {
    store.setDrawExtent({ x0: 0, y0: 0, x1: 30, y1: 30 });
    overlay.setMode('drawline');
    const h = handlers();
    h.pressHandler({ position: { x: 10, y: 10 } });
    h.releaseHandler({ position: { x: 50, y: 10 } });
    overlay.setMode('drawpolygon');
    for (const [x, y] of [
      [20, 20],
      [60, 20],
      [60, 25],
      [20, 25],
      [20, 20],
    ])
      h.clickHandler({ position: { x, y } });
    const [line, poly] = store.getRegions().map((r) => r.bounds as Polygon);
    expect(line.xpoints).toEqual([10, 30]);
    expect(Math.max(...poly.xpoints)).toBe(30);
    expect(poly.closed).toBe(true);
  });

  it('drawline: a click without a drag draws nothing', () => {
    overlay.setMode('drawline');
    const h = handlers();
    h.pressHandler({ position: { x: 5, y: 5 } });
    h.releaseHandler({ position: { x: 6, y: 5 } });
    expect(store.getRegions().length).toBe(0);
  });

  it('a selected open polyline is outlined, never filled', () => {
    overlay.setMode('drawopenpath');
    const h = handlers();
    h.pressHandler({ position: { x: 0, y: 0 } });
    h.dragHandler({ position: { x: 20, y: 0 } });
    h.dragHandler({ position: { x: 20, y: 20 } });
    h.releaseHandler({ position: { x: 20, y: 20 } }); // selected once drawn
    for (const fillOpacity of [0, 0.7]) {
      store.setRegionStyle({ fillOpacity });
      overlay.redraw();
      const line = ((overlay as any).svg as SVGSVGElement).querySelector('polyline')!;
      expect(line.getAttribute('fill')).toBe('none');
      expect(line.getAttribute('fill-opacity')).toBe('0');
    }
  });

  it('select: dragging a vertex moves just that vertex', () => {
    const id = store.addRegion(triRegion()); // addRegion selects it
    overlay.setMode('select');
    const h = handlers();
    h.pressHandler({ position: { x: 0, y: 0 } }); // grab vertex 0
    h.dragHandler({ position: { x: 3, y: 4 } });
    h.releaseHandler({ position: { x: 3, y: 4 } });

    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(poly.xpoints[0]).toBe(3);
    expect(poly.ypoints[0]).toBe(4);
    expect(poly.xpoints[1]).toBe(10); // others untouched
  });

  it('addpoint: clicking an edge inserts a vertex after that segment', () => {
    const id = store.addRegion(triRegion());
    overlay.setMode('addpoint');
    handlers().clickHandler({ position: { x: 5, y: 0 } }); // midpoint of edge 0

    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(poly.xpoints).toEqual([0, 5, 10, 5]);
    expect(poly.npoints).toBe(4);
  });

  it('deletepoint: clicking a vertex removes it', () => {
    const r = triRegion();
    (r.bounds as Polygon).xpoints = [0, 10, 10, 0];
    (r.bounds as Polygon).ypoints = [0, 0, 10, 10];
    (r.bounds as Polygon).npoints = 4;
    const id = store.addRegion(r);
    overlay.setMode('deletepoint');
    handlers().clickHandler({ position: { x: 10, y: 0 } }); // vertex 1

    const poly = store.getRegions().find((r2) => r2.id === id)!.bounds as Polygon;
    expect(poly.xpoints.length).toBe(3);
    expect(poly.xpoints).toEqual([0, 10, 0]);
  });

  it('move: dragging the body translates the whole region', () => {
    const id = store.addRegion(rectRegion());
    overlay.setMode('move');
    const h = handlers();
    h.pressHandler({ position: { x: 5, y: 5 } }); // inside the rect
    h.dragHandler({ position: { x: 8, y: 9 } }); // delta (3, 4)
    h.releaseHandler({ position: { x: 8, y: 9 } });

    const b = store.getRegions().find((r) => r.id === id)!.bounds as Rectangle;
    expect(b.x).toBe(3);
    expect(b.y).toBe(4);
    expect(b.width).toBe(10);
    expect(b.height).toBe(10);
  });

  // A move drag opens a RegionStore batch that only the release closes. A
  // viewer teardown or a cancelled pointer mid-drag must close it too, or every
  // later region-update emission is swallowed app-wide (OSD-PLOTLY-10).
  function startMoveDrag(): void {
    store.addRegion(rectRegion());
    overlay.setMode('move');
    const h = handlers();
    h.pressHandler({ position: { x: 5, y: 5 } });
    h.dragHandler({ position: { x: 8, y: 9 } });
  }
  function regionUpdatesFlow(): boolean {
    let emitted = false;
    const sub = store.getRegionUpdateEvent().subscribe(() => {
      emitted = true;
    });
    emitted = false; // ignore a replayed value, if any
    store.addRegion(rectRegionAt(50, 50, 5, 5));
    sub.unsubscribe();
    return emitted;
  }

  it('rebuilds the SVG once per animated frame, on update-viewport only (OSD-PLOTLY-11)', () => {
    // OSD raises both 'animation' and 'update-viewport' on every animated frame;
    // redrawing on both rebuilt every region twice per frame.
    const viewer = fakeOsdViewer();
    const events: string[] = [];
    viewer.addHandler = (name) => events.push(name);
    const o = new OsdRegionOverlay(viewer, store);
    expect(events).toContain('update-viewport');
    expect(events).not.toContain('animation');
    o.destroy();
  });

  it('follows a camera move by rewriting one transform, not rebuilding the regions (OSD-PLOTLY-11)', () => {
    const viewer = fakeOsdViewer();
    const handlersByName: Record<string, () => void> = {};
    viewer.addHandler = (name, h) => {
      handlersByName[name] = h;
    };
    let scale = 1;
    viewer.viewport.imageToViewerElementCoordinates = (p) => ({ x: p.x * scale, y: p.y * scale });
    const o = new OsdRegionOverlay(viewer, store);
    store.addRegion(rectRegion()); // drawn, and selected: its corner handles show
    const svg = viewer.canvas.querySelector('svg')!;
    const shape = svg.querySelector('polygon')!;
    const redraw = jest.spyOn(o, 'redraw');
    const observer = new MutationObserver(() => undefined);
    observer.observe(svg, { subtree: true, childList: true, attributes: true });

    handlersByName['update-viewport'](); // a tile-only frame: the projection did not move
    expect(observer.takeRecords()).toEqual([]);

    scale = 2; // zoomed
    handlersByName['update-viewport']();
    const records = observer.takeRecords();
    observer.disconnect();
    expect(redraw).not.toHaveBeenCalled();
    expect(records.filter((r) => r.type === 'childList')).toEqual([]); // nothing created or removed
    expect(svg.querySelector('polygon')).toBe(shape); // the same region node…
    expect(shape.getAttribute('points')).toBe('0,0 10,0 10,10 0,10'); // …still in image coordinates
    expect(shape.parentElement!.getAttribute('transform')).toBe('matrix(2 0 0 2 0 0)');
    // The screen-sized corner handles were re-positioned in place.
    expect(Array.from(svg.querySelectorAll('circle')).map((c) => c.getAttribute('cx'))).toEqual([
      '0',
      '20',
      '20',
      '0',
    ]);
    o.destroy();
  });

  it('labels and marquee-selects a polygon with more vertices than a call can take arguments (OSD-PLOTLY-34)', () => {
    const n = 200_000;
    const r = new Region();
    const p = new Polygon();
    p.xpoints = Array.from({ length: n }, (_, i) => 20 + 10 * Math.cos((2 * Math.PI * i) / n));
    p.ypoints = Array.from({ length: n }, (_, i) => 20 + 10 * Math.sin((2 * Math.PI * i) / n));
    p.npoints = n;
    p.closed = true;
    r.bounds = p;
    r.label = 'big';
    jest.spyOn(store, 'getShowShapeLabel').mockReturnValue(true);
    expect(() => store.addRegion(r)).not.toThrow();
    overlay.setMode('select');
    const h = handlers();
    h.pressHandler({ position: { x: 0, y: 0 } });
    h.dragHandler({ position: { x: 40, y: 40 } });
    expect(() => h.releaseHandler({ position: { x: 40, y: 40 } })).not.toThrow();
    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });

  it('destroy() mid-drag closes the store batch', () => {
    startMoveDrag();
    overlay.destroy();
    expect(regionUpdatesFlow()).toBe(true);
  });

  it('a cancelled pointer mid-drag closes the store batch', () => {
    startMoveDrag();
    ((overlay as any).viewer.canvas as HTMLElement).dispatchEvent(new Event('pointercancel'));
    expect(regionUpdatesFlow()).toBe(true);
  });

  it("draws the selected region's vertex handles in its own colour", () => {
    const r = triRegion();
    r.color = '#ff8800';
    store.addRegion(r); // selects it
    overlay.setMode('select'); // vertex-edit mode → handles drawn
    const svg = (overlay as any).svg as SVGSVGElement;
    const markers = Array.from(svg.querySelectorAll('circle')).filter(
      (c) => c.getAttribute('stroke') === '#ff8800',
    );
    expect(markers.length).toBeGreaterThanOrEqual(3); // the three anchor handles
  });

  it("shows the selected polygon's vertices in none (display) mode too", () => {
    const r = triRegion();
    r.color = '#00bcd4';
    store.addRegion(r); // selects it
    overlay.setMode('none'); // no tool active — selection should still reveal vertices
    const svg = (overlay as any).svg as SVGSVGElement;
    const markers = Array.from(svg.querySelectorAll('circle')).filter(
      (c) => c.getAttribute('stroke') === '#00bcd4',
    );
    expect(markers.length).toBeGreaterThanOrEqual(3);
  });

  it("shows a selected rectangle's four corner handles", () => {
    const r = rectRegion();
    r.color = '#00bcd4';
    store.addRegion(r); // selects it
    overlay.setMode('none');
    const svg = (overlay as any).svg as SVGSVGElement;
    const markers = Array.from(svg.querySelectorAll('circle')).filter(
      (c) => c.getAttribute('stroke') === '#00bcd4',
    );
    expect(markers.length).toBe(4);
  });

  it('hides vertices while drawing a brand-new shape', () => {
    const r = triRegion();
    r.color = '#00bcd4';
    store.addRegion(r);
    overlay.setMode('drawrect'); // mid-draw → no stray handles
    const svg = (overlay as any).svg as SVGSVGElement;
    const markers = Array.from(svg.querySelectorAll('circle')).filter(
      (c) => c.getAttribute('stroke') === '#00bcd4',
    );
    expect(markers.length).toBe(0);
  });

  it('plain click selects a single region (replacing the selection)', () => {
    store.addRegion(rectRegionAt(0, 0, 10, 10)); // index 0
    store.addRegion(rectRegionAt(100, 100, 10, 10)); // index 1 (selected)
    overlay.setMode('select');
    handlers().clickHandler({ position: { x: 5, y: 5 } }); // click region 0, no modifier
    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });

  it('shift-click adds another region to the selection (multi-select)', () => {
    store.addRegion(rectRegionAt(0, 0, 10, 10)); // index 0
    store.addRegion(rectRegionAt(100, 100, 10, 10)); // index 1 (selected)
    overlay.setMode('select');
    handlers().clickHandler({ position: { x: 5, y: 5 }, originalEvent: { shiftKey: true } });
    expect(store.getSelectedShapeIndices().slice().sort()).toEqual([0, 1]);
  });

  it('shift-click again toggles a region back out of the selection', () => {
    store.addRegion(rectRegionAt(0, 0, 10, 10)); // index 0 (selected)
    overlay.setMode('select');
    const h = handlers();
    h.clickHandler({ position: { x: 105, y: 105 }, originalEvent: { shiftKey: true } }); // empty → no-op
    h.clickHandler({ position: { x: 5, y: 5 }, originalEvent: { shiftKey: true } }); // toggle 0 off
    expect(store.getSelectedShapeIndices()).toEqual([]);
  });

  it('rubber-band drag selects every region it intersects', () => {
    store.addRegion(rectRegionAt(0, 0, 10, 10)); // index 0
    store.addRegion(rectRegionAt(100, 100, 10, 10)); // index 1 (selected)
    overlay.setMode('select');
    const h = handlers();
    h.pressHandler({ position: { x: 50, y: 50 } }); // press empty space
    h.dragHandler({ position: { x: -1, y: -1 } }); // drag a band over region 0 only
    h.releaseHandler({ position: { x: -1, y: -1 } });
    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });

  it('setSelectedBezier toggles the bezier flag on the selected region', () => {
    const id = store.addRegion(triRegion()); // addRegion selects it
    overlay.setSelectedBezier(true);
    expect((store.getRegions().find((r) => r.id === id)!.bounds as Polygon).bezier).toBe(true);
    overlay.setSelectedBezier(false);
    expect((store.getRegions().find((r) => r.id === id)!.bounds as Polygon).bezier).toBe(false);
  });

  it('lets a bezier control handle be dragged', () => {
    const id = store.addRegion(triRegion()); // anchor 0 is (0,0)
    overlay.setSelectedBezier(true); // seeds smooth handles
    overlay.setMode('select');
    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    const outAbs = { x: poly.xpoints[0] + poly.handlesOut![0][0], y: poly.ypoints[0] + poly.handlesOut![0][1] };
    const h = handlers();
    h.pressHandler({ position: outAbs }); // grab vertex 0's out-handle
    h.dragHandler({ position: { x: 20, y: 5 } });
    h.releaseHandler({ position: { x: 20, y: 5 } });
    const after = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(after.handlesOut![0]).toEqual([20, 5]); // offset = handle - anchor(0,0)
  });

  it('edit gestures coalesce into a single store emit on release', () => {
    const id = store.addRegion(triRegion());
    overlay.setMode('select');
    let emits = 0;
    store.getRegionUpdateEvent().subscribe(() => emits++);
    const h = handlers();
    h.pressHandler({ position: { x: 0, y: 0 } });
    h.dragHandler({ position: { x: 1, y: 1 } });
    h.dragHandler({ position: { x: 2, y: 2 } });
    h.dragHandler({ position: { x: 3, y: 3 } });
    expect(emits).toBe(0); // batched while dragging
    h.releaseHandler({ position: { x: 3, y: 3 } });
    expect(emits).toBe(1); // one emit on release

    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(poly.xpoints[0]).toBe(3); // last drag position wins
  });

  // ── Holes / donuts (jit-ui#85) ────────────────────────────────────────

  /** A 0–20 square exterior with a 7–13 square hole — a donut. */
  function donutRegion(): Region {
    const r = new Region();
    const p = new Polygon();
    p.xpoints = [0, 20, 20, 0];
    p.ypoints = [0, 0, 20, 20];
    p.npoints = 4;
    p.coordinates = p.xpoints.map((x, i) => [x, p.ypoints[i]]);
    p.closed = true;
    p.holes = [
      [
        [7, 7],
        [13, 7],
        [13, 13],
        [7, 13],
      ],
    ];
    r.bounds = p;
    return r;
  }

  it('move mode translates the hole with the exterior (no donut fill)', () => {
    const id = store.addRegion(donutRegion()); // addRegion selects it
    overlay.setMode('move');
    const h = handlers();
    h.pressHandler({ position: { x: 2, y: 2 } }); // press in the solid ring
    h.dragHandler({ position: { x: 102, y: 2 } }); // +100 in x
    h.releaseHandler({ position: { x: 102, y: 2 } });

    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(poly.holes?.length).toBe(1);
    expect(poly.holes![0]).toEqual([
      [107, 7],
      [113, 7],
      [113, 13],
      [107, 13],
    ]);
  });

  /** Two disjoint 10×10 squares: part A at x0–10, part B at x20–30. */
  function multiRegion(): Region {
    const part = (x0: number) => {
      const p = new Polygon();
      p.xpoints = [x0, x0 + 10, x0 + 10, x0];
      p.ypoints = [0, 0, 10, 10];
      p.npoints = 4;
      p.coordinates = p.xpoints.map((x, i) => [x, p.ypoints[i]]);
      p.closed = true;
      return p;
    };
    const r = new Region();
    const mp = new MultiPolygon();
    mp.polygons = [part(0), part(20)];
    r.bounds = mp;
    return r;
  }

  it('renders a multi-part region as one even-odd path with a subpath per part', () => {
    const viewer = fakeOsdViewer();
    const o = new OsdRegionOverlay(viewer, store);
    try {
      store.addRegion(multiRegion());
      const paths = viewer.canvas.querySelectorAll('path');
      expect(paths.length).toBe(1);
      expect(paths[0].getAttribute('fill-rule')).toBe('evenodd');
      expect((paths[0].getAttribute('d')!.match(/M/g) || []).length).toBe(2); // one per part
    } finally {
      o.destroy();
    }
  });

  it('selects either part of a multi-part region but not the gap between them', () => {
    store.addRegion(multiRegion());
    store.setSelectedShapeIndices([]);
    overlay.setMode('select');
    const h = handlers();
    h.clickHandler({ position: { x: 5, y: 5 } }); // inside part A
    expect(store.getSelectedShapeIndices()).toEqual([0]);
    store.setSelectedShapeIndices([]);
    h.clickHandler({ position: { x: 15, y: 5 } }); // in the gap → nothing
    expect(store.getSelectedShapeIndices()).toEqual([]);
    h.clickHandler({ position: { x: 25, y: 5 } }); // inside part B
    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });

  it('shows the hole vertices (not just the exterior) when a donut is selected', () => {
    const viewer = fakeOsdViewer();
    const o = new OsdRegionOverlay(viewer, store);
    try {
      o.setMode('select');
      store.addRegion(donutRegion()); // addRegion selects it
      // 4 exterior vertices + 4 hole vertices = 8 markers.
      const circles = viewer.canvas.querySelectorAll('circle');
      expect(circles.length).toBe(8);
    } finally {
      o.destroy();
    }
  });

  it('select: dragging a hole vertex moves just that vertex', () => {
    const id = store.addRegion(donutRegion()); // hole [[7,7],[13,7],[13,13],[7,13]]
    overlay.setMode('select');
    const h = handlers();
    h.pressHandler({ position: { x: 7, y: 7 } }); // grab hole vertex 0
    h.dragHandler({ position: { x: 9, y: 8 } });
    h.releaseHandler({ position: { x: 9, y: 8 } });

    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(poly.holes![0][0]).toEqual([9, 8]);
    expect(poly.holes![0][1]).toEqual([13, 7]); // sibling hole vertex untouched
    expect(poly.xpoints).toEqual([0, 20, 20, 0]); // exterior untouched
  });

  it('addpoint: clicking a hole edge inserts a vertex on that ring', () => {
    const id = store.addRegion(donutRegion()); // hole [[7,7],[13,7],[13,13],[7,13]]
    overlay.setMode('addpoint');
    handlers().clickHandler({ position: { x: 10, y: 7 } }); // midpoint of hole edge 0

    const ring = (store.getRegions().find((r) => r.id === id)!.bounds as Polygon).holes![0];
    expect(ring.length).toBe(5);
    expect(ring[1]).toEqual([10, 7]);
    // Exterior unchanged.
    expect((store.getRegions().find((r) => r.id === id)!.bounds as Polygon).xpoints.length).toBe(4);
  });

  it('deletepoint: clicking a hole vertex removes it from that ring', () => {
    const r = donutRegion();
    (r.bounds as Polygon).holes = [
      [
        [7, 7],
        [13, 7],
        [13, 13],
        [7, 13],
        [9, 9],
      ],
    ]; // 5-vertex hole
    const id = store.addRegion(r);
    overlay.setMode('deletepoint');
    handlers().clickHandler({ position: { x: 7, y: 7 } }); // hole vertex 0

    const ring = (store.getRegions().find((r2) => r2.id === id)!.bounds as Polygon).holes![0];
    expect(ring.length).toBe(4);
    expect(ring[0]).toEqual([13, 7]);
  });

  it("drags a bezier donut's default hole handle when none is stored (as napari)", () => {
    const r = donutRegion();
    (r.bounds as Polygon).bezier = true; // e.g. a GeoJSON import: no stored hole handles
    const id = store.addRegion(r);
    overlay.setMode('select');
    const h = handlers();
    // Hole vertex 0 is (7,7); its Catmull-Rom out-handle is (8,6), inside the vertex's grab radius.
    h.pressHandler({ position: { x: 8, y: 6 } });
    h.dragHandler({ position: { x: 5, y: 6 } });
    h.releaseHandler({ position: { x: 5, y: 6 } });
    const poly = store.getRegions().find((r2) => r2.id === id)!.bounds as Polygon;
    expect(poly.holes![0][0]).toEqual([7, 7]); // the vertex stayed put
    expect(poly.holeHandlesOut![0][0]).toEqual([-2, -1]); // the handle moved
  });

  it('clicking inside the hole does not select the donut; the solid ring does', () => {
    store.addRegion(donutRegion());
    store.setSelectedShapeIndices([]); // start unselected
    overlay.setMode('select');
    const h = handlers();
    h.clickHandler({ position: { x: 10, y: 10 } }); // dead centre = in the hole
    expect(store.getSelectedShapeIndices()).toEqual([]);
    h.clickHandler({ position: { x: 2, y: 2 } }); // solid ring
    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });
});

/**
 * jit-ui#124 — the reported symptom: regions handed over as JSON (a server FIND
 * response) drew in Plotly's Heatmap mode and nowhere in OSD's Image mode,
 * because this overlay discriminates `bounds` with `instanceof` while Plotly
 * duck-types it. The store now normalizes on the way in, so both agree.
 */
describe('OsdRegionOverlay — regions arriving as JSON (jit-ui#124)', () => {
  let store: RegionStore;
  let overlay: OsdRegionOverlay;
  let svg: SVGSVGElement;

  /** A region shaped exactly as JIT's Java API serializes one: right fields,
   *  no prototype. */
  const jsonRegion = (bounds: any): Region => Object.assign(new Region(), { bounds });

  beforeEach(() => {
    store = new RegionStore(new VisualizerStore());
    overlay = new OsdRegionOverlay(fakeOsdViewer(), store);
    svg = (overlay as any).svg as SVGSVGElement;
  });

  afterEach(() => overlay.destroy());

  it('draws a JSON rectangle', () => {
    store.setRegions([jsonRegion({ x: 0, y: 0, width: 10, height: 10 })]);

    const shapes = svg.querySelectorAll('polygon');
    expect(shapes.length).toBe(1);
    // Identity viewport, so element coords == image coords.
    expect(shapes[0].getAttribute('points')).toBe('0,0 10,0 10,10 0,10');
  });

  it('draws a JSON polygon', () => {
    store.setRegions([jsonRegion({ npoints: 3, xpoints: [0, 10, 5], ypoints: [0, 0, 10] })]);

    const shapes = svg.querySelectorAll('polygon');
    expect(shapes.length).toBe(1);
    expect(shapes[0].getAttribute('points')).toBe('0,0 10,0 5,10');
  });

  it('draws a JSON multi-polygon as one even-odd path', () => {
    store.setRegions([
      jsonRegion({
        polygons: [
          { npoints: 3, xpoints: [0, 10, 5], ypoints: [0, 0, 10] },
          { npoints: 3, xpoints: [20, 30, 25], ypoints: [20, 20, 30] },
        ],
      }),
    ]);

    const paths = svg.querySelectorAll('path');
    expect(paths.length).toBe(1);
    expect(paths[0].getAttribute('fill-rule')).toBe('evenodd');
  });

  it('selects a JSON region by click, like any other', () => {
    store.setRegions([jsonRegion({ x: 0, y: 0, width: 10, height: 10 })]);
    store.setSelectedShapeIndices([]);
    overlay.setMode('select');

    handlers().clickHandler({ position: { x: 5, y: 5 } });

    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });
});

describe('OsdRegionOverlay — region source', () => {
  const square = (x: number, y: number, s: number) => [
    [x, y],
    [x + s, y + 1],
    [x + s, y + s],
    [x, y + s],
    [x, y],
  ];
  const collection = JSON.stringify({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'a',
        properties: { classification: 'A' },
        geometry: { type: 'Polygon', coordinates: [square(0, 0, 50)] },
      },
      {
        type: 'Feature',
        id: 'b',
        properties: { classification: 'B' },
        geometry: { type: 'Polygon', coordinates: [square(100, 0, 50)] },
      },
    ],
  });
  let store: RegionStore;
  let overlay: OsdRegionOverlay;

  beforeEach(async () => {
    store = new RegionStore(new VisualizerStore());
    store.setActiveImage({ urls: ['x.tif'] } as any);
    overlay = new OsdRegionOverlay(fakeOsdViewer(), store);
    const svg = (overlay as any).svg as SVGSVGElement;
    Object.defineProperty(svg, 'clientWidth', { value: 400 });
    Object.defineProperty(svg, 'clientHeight', { value: 300 });
    store.attachRegionSource(await openGeoJsonRegionSource(collection, new RegionSourceWorkerClient()));
    await new Promise((r) => setTimeout(r, 50));
  });

  afterEach(() => overlay.destroy());

  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('draws the source under the regions', () => {
    const svg = (overlay as any).svg as SVGSVGElement;
    expect(svg.firstElementChild?.getAttribute('data-layer')).toBe('region-source');
    expect(svg.querySelectorAll('[data-layer="region-source"] path')).toHaveLength(2);
  });

  it('a click on a source feature takes it into the regions and selects it', async () => {
    overlay.setMode('select');
    handlers().clickHandler({ position: { x: 120, y: 20 } });
    await settle();
    const regions = store.getRegions();
    expect(regions.map((r) => r.sourceId)).toEqual(['b']);
    expect(store.getSelectedShapeIndices()).toEqual([0]);
    // It is no longer drawn by the source.
    expect(svg().querySelectorAll('[data-layer="region-source"] path')).toHaveLength(1);
  });

  it('a rubber band takes every source feature it meets, with the regions it meets', async () => {
    store.addRegion(rectRegionAt(300, 0, 10, 10));
    overlay.setMode('select');
    const h = handlers();
    h.pressHandler({ position: { x: 40, y: 200 } });
    h.dragHandler({ position: { x: 320, y: 5 } });
    h.releaseHandler({ position: { x: 320, y: 5 } });
    await settle();
    expect(store.getRegions().map((r) => r.sourceId ?? 'drawn')).toEqual(['drawn', 'a', 'b']);
    expect(store.getSelectedShapeIndices()).toEqual([0, 1, 2]);
  });

  function svg(): SVGSVGElement {
    return (overlay as any).svg as SVGSVGElement;
  }
});
