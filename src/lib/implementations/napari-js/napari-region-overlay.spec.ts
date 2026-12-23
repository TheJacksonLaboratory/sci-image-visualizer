import { NapariRegionOverlay } from './napari-region-overlay';
import { RegionStore } from '../../store/region-store.service';
import { VisualizerStore } from '../../store/visualizer-store.service';
import { Region, Rectangle, Polygon, MultiPolygon } from '../../models/region';
import { bezierAnchorHandles } from '../../models/bezier';

/**
 * Tests for the napari-js SVG region overlay (jit-ui#102), mirroring
 * {@link OsdRegionOverlay}'s spec but driving the overlay through the real
 * pointer/dblclick listeners it attaches to its `<svg>`.
 *
 * The fake napari Viewer uses an *identity* transform: image coords == client
 * coords == SVG-local px (the svg's getBoundingClientRect is the jsdom default
 * {left:0, top:0}, and `canvasTransform` is the identity), so a press at client
 * (5,5) is image pixel (5,5). The camera's
 * `changed.connect` records the listener and returns a disconnect fn so teardown
 * can be asserted. `setControlsEnabled` is tracked.
 *
 * jsdom lacks PointerEvent and Element.setPointerCapture/releasePointerCapture;
 * we stub the capture methods on SVGElement.prototype and dispatch pointer
 * gestures as MouseEvents typed `pointerdown`/`pointermove`/`pointerup` (jsdom
 * routes events by type string), carrying a `pointerId`.
 */

beforeAll(() => {
  // The overlay calls svg.setPointerCapture(...) unguarded; jsdom has neither.
  (SVGElement.prototype as any).setPointerCapture = function () {
    /* noop */
  };
  (SVGElement.prototype as any).releasePointerCapture = function () {
    /* noop */
  };
});

interface FakeViewer {
  canvasToWorld: (clientX: number, clientY: number) => [number, number];
  canvasTransform: () => [number, number, number, number, number, number];
  setControlsEnabled: (enabled: boolean) => void;
  camera: { changed: { connect(listener: () => void): () => void } };
  cameraListeners: Array<() => void>;
  controlsEnabledLog: boolean[];
}

function fakeViewer(): FakeViewer {
  const cameraListeners: Array<() => void> = [];
  const controlsEnabledLog: boolean[] = [];
  return {
    canvasToWorld: (clientX: number, clientY: number) => [clientX, clientY],
    canvasTransform: () => [1, 0, 0, 1, 0, 0],
    setControlsEnabled: (enabled: boolean) => {
      controlsEnabledLog.push(enabled);
    },
    camera: {
      changed: {
        connect(listener: () => void) {
          cameraListeners.push(listener);
          return () => {
            const i = cameraListeners.indexOf(listener);
            if (i >= 0) cameraListeners.splice(i, 1);
          };
        },
      },
    },
    cameraListeners,
    controlsEnabledLog,
  };
}

/** Half the rendered handle size (handles are centred on their vertex). */
const HANDLE_HALF = 3.5;

function svgOf(overlay: NapariRegionOverlay): SVGSVGElement {
  return (overlay as any).svg as SVGSVGElement;
}

/** Dispatch a typed pointer gesture event on the overlay's svg. */
function ptr(
  overlay: NapariRegionOverlay,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  x: number,
  y: number,
): void {
  const ev = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
  (ev as any).pointerId = 1;
  svgOf(overlay).dispatchEvent(ev);
}

function dbl(overlay: NapariRegionOverlay, x: number, y: number): void {
  const ev = new MouseEvent('dblclick', { clientX: x, clientY: y, bubbles: true, cancelable: true });
  svgOf(overlay).dispatchEvent(ev);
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

/** A 2-part MultiPolygon (merge output with disjoint parts): a 0–20 square with a 7–13 hole,
 *  and a separate 50–60 square. */
function multiRegion(): Region {
  const square = (x0: number, y0: number, x1: number, y1: number): Polygon => {
    const p = new Polygon();
    p.xpoints = [x0, x1, x1, x0];
    p.ypoints = [y0, y0, y1, y1];
    p.npoints = 4;
    p.coordinates = p.xpoints.map((x, i) => [x, p.ypoints[i]]);
    p.closed = true;
    return p;
  };
  const a = square(0, 0, 20, 20);
  a.holes = [
    [
      [7, 7],
      [13, 7],
      [13, 13],
      [7, 13],
    ],
  ];
  const mp = new MultiPolygon();
  mp.polygons = [a, square(50, 50, 60, 60)];
  const r = new Region();
  r.bounds = mp;
  return r;
}

describe('NapariRegionOverlay', () => {
  let store: RegionStore;
  let viewer: FakeViewer;
  let overlay: NapariRegionOverlay;
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    store = new RegionStore(new VisualizerStore());
    viewer = fakeViewer();
    overlay = new NapariRegionOverlay(host, viewer as any, store);
  });

  afterEach(() => {
    overlay.destroy();
    host.remove();
  });

  // ── construction / lifecycle ──────────────────────────────────────────

  it('mounts an svg into the host and wires the camera + store', () => {
    expect(svgOf(overlay).parentNode).toBe(host);
    expect(viewer.cameraListeners).toHaveLength(1);
  });

  it('promotes a statically-positioned host to relative so the svg can anchor', () => {
    const staticHost = document.createElement('div');
    staticHost.style.position = 'static';
    document.body.appendChild(staticHost);
    const o = new NapariRegionOverlay(staticHost, viewer as any, store);
    expect(staticHost.style.position).toBe('relative');
    o.destroy();
    staticHost.remove();
  });

  it('hides and shows the drawn regions (the Annotations switch)', () => {
    store.addRegion(rectRegion());
    overlay.redraw();
    const drawn = svgOf(overlay).childElementCount;
    expect(drawn).toBeGreaterThan(0);
    overlay.setRegionsVisible(false);
    expect(svgOf(overlay).childElementCount).toBe(0);
    store.addRegion(triRegion()); // a store change while hidden draws nothing
    overlay.redraw();
    expect(svgOf(overlay).childElementCount).toBe(0);
    overlay.setRegionsVisible(true);
    expect(svgOf(overlay).childElementCount).toBeGreaterThan(0);
    expect(store.getRegions()).toHaveLength(2); // hiding never touched the regions themselves
  });

  it('setMode toggles control gating and svg pointer-events', () => {
    overlay.setMode('drawrect');
    expect(viewer.controlsEnabledLog.at(-1)).toBe(false); // disabled while drawing
    expect(svgOf(overlay).style.pointerEvents).toBe('auto');
    overlay.setMode('none');
    expect(viewer.controlsEnabledLog.at(-1)).toBe(true); // handed back for pan/zoom
    expect(svgOf(overlay).style.pointerEvents).toBe('none');
  });

  it('reads no layout to follow the camera or to redraw: one transform per camera (NAPARI-BOUNDARY-10)', () => {
    for (let i = 0; i < 5; i++) store.addRegion(triRegion()); // the last one is selected
    store.setShowShapeLabel(true);
    const read = jest.spyOn(svgOf(overlay), 'getBoundingClientRect');
    const transform = jest.spyOn(viewer, 'canvasTransform');
    viewer.cameraListeners[0]();
    overlay.redraw();
    expect(read).not.toHaveBeenCalled();
    expect(transform).toHaveBeenCalledTimes(2); // once per camera change, once per redraw
    expect(svgOf(overlay).querySelectorAll('polygon')).toHaveLength(5);
  });

  it('a camera move rewrites one transform and does not rebuild the regions (NAPARI-BOUNDARY-10)', () => {
    let zoom = 1;
    viewer.canvasTransform = () => [zoom, 0, 0, zoom, 5, 0];
    store.addRegion(triRegion());
    store.setSelectedShapeIndices([]); // no handles: only the regions are on screen
    overlay.redraw();
    const svg = svgOf(overlay);
    const shape = svg.querySelector('polygon')!;
    expect(shape.getAttribute('points')).toBe('0,0 10,0 5,10'); // world coordinates
    const observer = new MutationObserver(() => undefined);
    observer.observe(svg, { subtree: true, childList: true, attributes: true, characterData: true });

    zoom = 3;
    viewer.cameraListeners[0]();
    const records = observer.takeRecords();
    observer.disconnect();
    expect(
      records.map((r) => [r.type, r.attributeName, (r.target as Element).getAttribute?.('data-layer')]),
    ).toEqual([['attributes', 'transform', 'regions']]);
    expect(svg.querySelector('polygon')).toBe(shape);
    expect(shape.parentElement!.getAttribute('transform')).toBe('matrix(3 0 0 3 5 0)');
  });

  it("a camera move re-positions the selected region's handles in place", () => {
    let zoom = 1;
    viewer.canvasTransform = () => [zoom, 0, 0, zoom, 0, 0];
    store.addRegion(rectRegionAt(0, 0, 10, 10)); // selected → four corner handles
    const handles = () =>
      Array.from(svgOf(overlay).querySelectorAll('rect')).filter((el) => el.getAttribute('fill') === '#fff');
    const before = handles();
    zoom = 2;
    viewer.cameraListeners[0]();
    expect(handles()).toEqual(before); // the same nodes
    expect(before.map((el) => Number(el.getAttribute('x')) + HANDLE_HALF)).toEqual([0, 20, 0, 20]);
  });

  it('camera change triggers a redraw without throwing', () => {
    store.addRegion(rectRegion());
    expect(() => viewer.cameraListeners[0]()).not.toThrow();
    expect(svgOf(overlay).querySelector('rect')).toBeTruthy();
  });

  // ── drawing ───────────────────────────────────────────────────────────

  it('drawrect: press-drag-release commits a rectangle to the store', () => {
    overlay.setMode('drawrect');
    ptr(overlay, 'pointerdown', 2, 3);
    ptr(overlay, 'pointermove', 12, 13);
    ptr(overlay, 'pointerup', 12, 13);
    const regions = store.getRegions();
    expect(regions).toHaveLength(1);
    const b = regions[0].bounds as Rectangle;
    expect(b.x).toBe(2);
    expect(b.y).toBe(3);
    expect(b.width).toBe(10);
    expect(b.height).toBe(10);
  });

  /**
   * seqFISH's whole sample spans about 5 x 7 world units, so a canvas of ~800 px shows
   * roughly 0.006 world units per screen pixel. Everything the overlay measures in world
   * units has to cope with that, and two things did not.
   */
  describe('a world only a few units across', () => {
    const PER_PX = 0.00634; // 5.07 units across an ~800 px canvas

    function tinyWorldOverlay(quantum: number) {
      const v = fakeViewer();
      v.canvasToWorld = (cx: number, cy: number) => [cx * PER_PX, cy * PER_PX];
      v.canvasTransform = () => [1 / PER_PX, 0, 0, 1 / PER_PX, 0, 0];
      const o = new NapariRegionOverlay(host, v as any, store);
      o.setWorldQuantum(quantum);
      return o;
    }

    it('keeps two nearby presses apart instead of snapping them together', () => {
      // On the pixel grid, 400 px and 410 px both land on world 3 — every rectangle in
      // the sample collapses onto the same few boxes, which is why an ROI could not be
      // drawn. Reported as "roi creation is not possible".
      const coarse = tinyWorldOverlay(1);
      coarse.setMode('drawrect');
      ptr(coarse, 'pointerdown', 400, 400);
      ptr(coarse, 'pointermove', 410, 410);
      ptr(coarse, 'pointerup', 410, 410);
      const collapsed = store.getRegions();
      expect((collapsed[0]?.bounds as Rectangle | undefined)?.width ?? 0).toBe(0);
      coarse.destroy();
      store.setRegions([]);

      const fine = tinyWorldOverlay(0.001);
      fine.setMode('drawrect');
      ptr(fine, 'pointerdown', 400, 400);
      ptr(fine, 'pointermove', 410, 410);
      ptr(fine, 'pointerup', 410, 410);
      const drawn = store.getRegions();
      expect(drawn).toHaveLength(1);
      const b = drawn[0].bounds as Rectangle;
      // 10 screen px is 0.063 world units, which the fine grid can express.
      expect(b.width).toBeCloseTo(10 * PER_PX, 3);
      expect(b.height).toBeCloseTo(10 * PER_PX, 3);
      fine.destroy();
    });

    it('records a freehand path from the screen, not from world units', () => {
      // The threshold was 2 WORLD units — 40% of this sample — so a drag across it
      // recorded about three points and any traced shape came out as a triangle.
      const o = tinyWorldOverlay(0.001);
      o.setMode('drawclosedpath');
      ptr(o, 'pointerdown', 100, 100);
      for (let px = 110; px <= 400; px += 10) ptr(o, 'pointermove', px, 100 + px / 4);
      ptr(o, 'pointerup', 400, 200);
      const regions = store.getRegions();
      expect(regions).toHaveLength(1);
      const poly = regions[0].bounds as Polygon;
      // ~30 moves at 10 screen px each: every one clears a 2-screen-pixel threshold.
      expect(poly.npoints).toBeGreaterThan(20);
      o.destroy();
    });

    it('selects with a rubber band smaller than 3 world units', () => {
      // The "tiny marquee = click" threshold was 3 WORLD units — over half this sample —
      // so any band drawn across it cleared the selection instead of selecting.
      const o = tinyWorldOverlay(0.001);
      store.addRegion(rectRegionAt(0.1, 0.1, 0.1, 0.1)); // screen ~16–32 px
      store.addRegion(rectRegionAt(2, 2, 0.1, 0.1)); // selected, far away
      o.setMode('select');
      ptr(o, 'pointerdown', 100, 100); // empty space
      ptr(o, 'pointermove', 5, 5);
      ptr(o, 'pointerup', 5, 5);
      expect(store.getSelectedShapeIndices()).toEqual([0]);
      o.destroy();
    });
  });

  it('drawrect: a degenerate (sub-2px) drag commits nothing', () => {
    overlay.setMode('drawrect');
    ptr(overlay, 'pointerdown', 5, 5);
    ptr(overlay, 'pointermove', 6, 6);
    ptr(overlay, 'pointerup', 6, 6);
    expect(store.getRegions()).toHaveLength(0);
  });

  it('drawclosedpath: freehand drag commits a closed polygon', () => {
    overlay.setMode('drawclosedpath');
    ptr(overlay, 'pointerdown', 0, 0);
    ptr(overlay, 'pointermove', 10, 0);
    ptr(overlay, 'pointermove', 10, 10);
    ptr(overlay, 'pointermove', 0, 10);
    ptr(overlay, 'pointerup', 0, 10);
    const regions = store.getRegions();
    expect(regions).toHaveLength(1);
    const p = regions[0].bounds as Polygon;
    expect(p.closed).toBe(true);
    expect(p.npoints).toBeGreaterThanOrEqual(3);
  });

  it('drawopenpath: freehand drag commits an open polyline', () => {
    overlay.setMode('drawopenpath');
    ptr(overlay, 'pointerdown', 0, 0);
    ptr(overlay, 'pointermove', 20, 20);
    ptr(overlay, 'pointerup', 20, 20);
    const p = store.getRegions()[0].bounds as Polygon;
    expect(p.closed).toBe(false);
  });

  it('drawline: the first vertex is the press, the second the release, whatever lies between', () => {
    overlay.setMode('drawline');
    ptr(overlay, 'pointerdown', 2, 3);
    ptr(overlay, 'pointermove', 40, 5);
    ptr(overlay, 'pointermove', 12, 30);
    ptr(overlay, 'pointerup', 20, 25);
    const regions = store.getRegions();
    expect(regions).toHaveLength(1);
    const p = regions[0].bounds as Polygon;
    expect(p.closed).toBe(false);
    expect(p.xpoints).toEqual([2, 20]);
    expect(p.ypoints).toEqual([3, 25]);
  });

  it('drawline: a click without a drag draws nothing', () => {
    overlay.setMode('drawline');
    ptr(overlay, 'pointerdown', 5, 5);
    ptr(overlay, 'pointerup', 5, 5);
    expect(store.getRegions()).toHaveLength(0);
  });

  it('a selected open polyline is outlined, never filled', () => {
    overlay.setMode('drawopenpath');
    ptr(overlay, 'pointerdown', 0, 0);
    ptr(overlay, 'pointermove', 20, 0);
    ptr(overlay, 'pointermove', 20, 20);
    ptr(overlay, 'pointerup', 20, 20); // selected once drawn
    for (const fillOpacity of [0, 0.7]) {
      store.setRegionStyle({ fillOpacity });
      overlay.redraw();
      const line = svgOf(overlay).querySelector('polyline')!;
      expect(line.getAttribute('fill')).toBe('none');
      expect(line.getAttribute('fill-opacity')).toBe('0');
    }
  });

  it('drawpolygon: clicks place vertices, clicking near the first closes it', () => {
    overlay.setMode('drawpolygon');
    ptr(overlay, 'pointerdown', 0, 0); // start
    ptr(overlay, 'pointerdown', 20, 0); // v2
    ptr(overlay, 'pointerdown', 10, 20); // v3
    ptr(overlay, 'pointerdown', 1, 1); // within CLOSE_SNAP_PX of first → close
    const regions = store.getRegions();
    expect(regions).toHaveLength(1);
    const p = regions[0].bounds as Polygon;
    expect(p.closed).toBe(true);
    expect(p.xpoints).toEqual([0, 20, 10]);
  });

  it('drawpolygon: a double-click finishes an open chain of vertices', () => {
    overlay.setMode('drawpolygon');
    ptr(overlay, 'pointerdown', 0, 0);
    ptr(overlay, 'pointerdown', 30, 0);
    ptr(overlay, 'pointerdown', 15, 30);
    dbl(overlay, 15, 30);
    const regions = store.getRegions();
    expect(regions).toHaveLength(1);
    expect((regions[0].bounds as Polygon).npoints).toBe(3);
  });

  // ── select / move ──────────────────────────────────────────────────────

  it('select: clicking a region body selects it', () => {
    store.addRegion(rectRegionAt(0, 0, 10, 10)); // index 0
    store.addRegion(rectRegionAt(100, 100, 10, 10)); // index 1 (selected by add)
    overlay.setMode('select');
    ptr(overlay, 'pointerdown', 5, 5); // inside region 0
    ptr(overlay, 'pointerup', 5, 5);
    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });

  /** What a bare click in select mode selects (selection cleared first). */
  function clickSelect(x: number, y: number): number[] {
    store.setSelectedShapeIndices([]);
    ptr(overlay, 'pointerdown', x, y);
    ptr(overlay, 'pointerup', x, y);
    return store.getSelectedShapeIndices();
  }

  it("select: a click inside a donut's hole does not select the donut (as OSD)", () => {
    store.addRegion(rectRegionAt(200, 200, 10, 10)); // index 0
    store.addRegion(donutRegion()); // index 1, hole 7–13
    overlay.setMode('select');
    expect(clickSelect(3, 3)).toEqual([1]); // the ring
    expect(clickSelect(10, 10)).toEqual([]); // the hole
  });

  it('select: an open polyline is picked near its line, not by its implied interior', () => {
    const r = triRegion();
    const p = r.bounds as Polygon;
    // A U: down the left, across the bottom, up the right.
    p.xpoints = [0, 0, 40, 40];
    p.ypoints = [0, 40, 40, 0];
    p.npoints = 4;
    p.closed = false;
    store.addRegion(rectRegionAt(200, 200, 10, 10)); // index 0
    store.addRegion(r); // index 1
    overlay.setMode('select');
    expect(clickSelect(20, 20)).toEqual([]); // inside the U: nothing is there
    expect(clickSelect(3, 20)).toEqual([1]); // 3 px from the left stroke
    expect(clickSelect(20, 37)).toEqual([1]); // 3 px from the bottom stroke
  });

  it('move: dragging the body translates the whole region', () => {
    // A large rect so the press point sits clear of every corner handle.
    const id = store.addRegion(rectRegionAt(0, 0, 100, 100));
    overlay.setMode('move');
    ptr(overlay, 'pointerdown', 50, 50); // well inside the rect, far from corners
    ptr(overlay, 'pointermove', 53, 54); // delta (3,4)
    ptr(overlay, 'pointerup', 53, 54);
    const b = store.getRegions().find((r) => r.id === id)!.bounds as Rectangle;
    expect(b.x).toBe(3);
    expect(b.y).toBe(4);
  });

  it('move: clicking empty space clears the selection', () => {
    store.addRegion(rectRegion()); // selected
    overlay.setMode('move');
    ptr(overlay, 'pointerdown', 500, 500); // empty
    ptr(overlay, 'pointerup', 500, 500);
    expect(store.getSelectedShapeIndices()).toEqual([]);
  });

  it('select: dragging a polygon vertex moves just that vertex', () => {
    const id = store.addRegion(triRegion()); // selected; vertex 0 at (0,0)
    overlay.setMode('select');
    ptr(overlay, 'pointerdown', 0, 0); // grab vertex 0
    ptr(overlay, 'pointermove', 3, 4);
    ptr(overlay, 'pointerup', 3, 4);
    const p = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(p.xpoints[0]).toBe(3);
    expect(p.ypoints[0]).toBe(4);
    expect(p.xpoints[1]).toBe(10); // sibling untouched
  });

  it('select: dragging a rectangle corner resizes it from the opposite anchor', () => {
    const id = store.addRegion(rectRegionAt(0, 0, 10, 10)); // selected
    overlay.setMode('select');
    ptr(overlay, 'pointerdown', 10, 10); // grab bottom-right corner (anchor 0,0)
    ptr(overlay, 'pointermove', 20, 30);
    ptr(overlay, 'pointerup', 20, 30);
    const b = store.getRegions().find((r) => r.id === id)!.bounds as Rectangle;
    expect(b.x).toBe(0);
    expect(b.y).toBe(0);
    expect(b.width).toBe(20);
    expect(b.height).toBe(30);
  });

  it('edit gestures coalesce into a single store emit on release', () => {
    const id = store.addRegion(triRegion());
    overlay.setMode('select');
    let emits = 0;
    store.getRegionUpdateEvent().subscribe(() => emits++);
    ptr(overlay, 'pointerdown', 0, 0);
    ptr(overlay, 'pointermove', 1, 1);
    ptr(overlay, 'pointermove', 2, 2);
    ptr(overlay, 'pointermove', 3, 3);
    expect(emits).toBe(0); // batched while dragging
    ptr(overlay, 'pointerup', 3, 3);
    expect(emits).toBe(1); // one emit on release
    const p = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(p.xpoints[0]).toBe(3);
  });

  /**
   * A drag can end without a pointerup: the browser cancels it, capture is lost, or the
   * overlay is torn down (a backend switch). Each must close the store batch and drop the
   * gesture, or later edits are never emitted and the region follows a bare hover
   * (review NAPARI-BOUNDARY-7).
   */
  describe('a drag that ends without a pointerup', () => {
    function startBodyDrag(): { id: number; emits: () => number } {
      const id = store.addRegion(rectRegionAt(0, 0, 100, 100));
      overlay.setMode('move');
      let n = 0;
      store.getRegionUpdateEvent().subscribe(() => n++);
      ptr(overlay, 'pointerdown', 50, 50);
      ptr(overlay, 'pointermove', 53, 54);
      return { id, emits: () => n };
    }
    const xOf = (id: number) => (store.getRegions().find((r) => r.id === id)!.bounds as Rectangle).x;

    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
      it(`${type} closes the batch and stops the drag`, () => {
        const { id, emits } = startBodyDrag();
        expect(emits()).toBe(0); // batched
        svgOf(overlay).dispatchEvent(new MouseEvent(type));
        expect(emits()).toBe(1); // the batch was flushed
        ptr(overlay, 'pointermove', 80, 80); // a plain hover afterwards
        expect(xOf(id)).toBe(3); // did not follow the cursor
        store.addRegion(rectRegion()); // later edits emit at once again
        expect(emits()).toBe(2);
      });
    }

    it('setMode mid-drag closes the batch', () => {
      const { emits } = startBodyDrag();
      overlay.setMode('select');
      expect(emits()).toBe(1);
    });

    it('destroy mid-drag closes the batch', () => {
      const { emits } = startBodyDrag();
      overlay.destroy();
      expect(emits()).toBe(1);
      overlay = new NapariRegionOverlay(host, viewer, store); // for afterEach
    });

    it('pointercancel drops a rectangle being drawn', () => {
      overlay.setMode('drawrect');
      ptr(overlay, 'pointerdown', 2, 3);
      ptr(overlay, 'pointermove', 12, 13);
      svgOf(overlay).dispatchEvent(new MouseEvent('pointercancel'));
      ptr(overlay, 'pointerup', 12, 13);
      expect(store.getRegions()).toHaveLength(0);
      expect(svgOf(overlay).querySelector('rect')).toBeNull();
    });

    it('keeps a click-placed polygon in progress across a cancelled pointer', () => {
      overlay.setMode('drawpolygon');
      ptr(overlay, 'pointerdown', 0, 0);
      ptr(overlay, 'pointerdown', 20, 0);
      svgOf(overlay).dispatchEvent(new MouseEvent('pointercancel'));
      ptr(overlay, 'pointerdown', 10, 20);
      ptr(overlay, 'pointerdown', 1, 1); // close
      expect((store.getRegions()[0].bounds as Polygon).xpoints).toEqual([0, 20, 10]);
    });
  });

  /**
   * A pointer speaks CLIENT px, and the overlay maps it into its svg itself; drawing is
   * canvas-local (= svg-local). With the host at the page origin (jsdom's default zero rects) a
   * mix-up of the two would pass too, so these put the host at (100, 50) (review
   * NAPARI-BOUNDARY-6).
   */
  describe('a host away from the page origin', () => {
    const LEFT = 100;
    const TOP = 50;
    let offset: NapariRegionOverlay;

    beforeEach(() => {
      const v = fakeViewer();
      // What napari-js does: client px = canvas rect origin + canvas-local px.
      v.canvasToWorld = (cx: number, cy: number) => [cx - LEFT, cy - TOP];
      // ...and canvas-local px = world: the identity camera.
      offset = new NapariRegionOverlay(host, v, store);
      jest
        .spyOn(svgOf(offset), 'getBoundingClientRect')
        .mockReturnValue({ left: LEFT, top: TOP, x: LEFT, y: TOP, width: 400, height: 300 } as DOMRect);
    });
    afterEach(() => offset.destroy());

    it('draws a region where the pointer drew it', () => {
      offset.setMode('drawrect');
      ptr(offset, 'pointerdown', LEFT + 2, TOP + 3);
      ptr(offset, 'pointermove', LEFT + 12, TOP + 13);
      ptr(offset, 'pointerup', LEFT + 12, TOP + 13);
      const b = store.getRegions()[0].bounds as Rectangle;
      expect([b.x, b.y, b.width, b.height]).toEqual([2, 3, 10, 10]);
      const rect = svgOf(offset).querySelector('rect')!; // svg-local px
      expect([rect.getAttribute('x'), rect.getAttribute('y')]).toEqual(['2', '3']);
    });

    it('closes a polygon on a click near its first vertex', () => {
      offset.setMode('drawpolygon');
      for (const [x, y] of [
        [0, 0],
        [20, 0],
        [10, 20],
        [1, 1],
      ])
        ptr(offset, 'pointerdown', LEFT + x, TOP + y);
      expect((store.getRegions()[0].bounds as Polygon).xpoints).toEqual([0, 20, 10]);
    });

    it('grabs a vertex handle under the pointer', () => {
      const id = store.addRegion(triRegion()); // selected; vertex 0 at (0,0)
      offset.setMode('select');
      ptr(offset, 'pointerdown', LEFT, TOP);
      ptr(offset, 'pointermove', LEFT + 3, TOP + 4);
      ptr(offset, 'pointerup', LEFT + 3, TOP + 4);
      const p = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
      expect([p.xpoints[0], p.ypoints[0]]).toEqual([3, 4]);
    });
  });

  // ── vertex add / delete ────────────────────────────────────────────────

  it('addpoint: clicking an edge inserts a vertex after that segment', () => {
    const id = store.addRegion(triRegion());
    overlay.setMode('addpoint');
    ptr(overlay, 'pointerdown', 5, 0); // midpoint of edge 0
    ptr(overlay, 'pointerup', 5, 0);
    const p = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(p.npoints).toBe(4);
    expect(p.xpoints).toEqual([0, 5, 10, 5]);
  });

  it('deletepoint: clicking a vertex removes it', () => {
    const r = triRegion();
    (r.bounds as Polygon).xpoints = [0, 10, 10, 0];
    (r.bounds as Polygon).ypoints = [0, 0, 10, 10];
    (r.bounds as Polygon).npoints = 4;
    const id = store.addRegion(r);
    overlay.setMode('deletepoint');
    ptr(overlay, 'pointerdown', 10, 0); // vertex 1
    ptr(overlay, 'pointerup', 10, 0);
    const p = store.getRegions().find((r2) => r2.id === id)!.bounds as Polygon;
    expect(p.xpoints.length).toBe(3);
    expect(p.xpoints).toEqual([0, 10, 0]);
  });

  it('addpoint: clicking a hole edge inserts a vertex on that ring (as OSD)', () => {
    const id = store.addRegion(donutRegion()); // hole [[7,7],[13,7],[13,13],[7,13]]
    overlay.setMode('addpoint');
    ptr(overlay, 'pointerdown', 10, 7); // midpoint of hole edge 0
    ptr(overlay, 'pointerup', 10, 7);
    const p = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(p.holes![0]).toEqual([
      [7, 7],
      [10, 7],
      [13, 7],
      [13, 13],
      [7, 13],
    ]);
    expect(p.npoints).toBe(4); // exterior unchanged
  });

  it('deletepoint: clicking a hole vertex removes it from that ring (as OSD)', () => {
    const r = donutRegion();
    (r.bounds as Polygon).holes = [
      [
        [7, 7],
        [13, 7],
        [13, 13],
        [7, 13],
        [9, 9],
      ],
    ];
    const id = store.addRegion(r);
    overlay.setMode('deletepoint');
    ptr(overlay, 'pointerdown', 7, 7); // hole vertex 0
    ptr(overlay, 'pointerup', 7, 7);
    const p = store.getRegions().find((r2) => r2.id === id)!.bounds as Polygon;
    expect(p.holes![0]).toEqual([
      [13, 7],
      [13, 13],
      [7, 13],
      [9, 9],
    ]);
    expect(p.xpoints).toEqual([0, 20, 20, 0]);
  });

  // ── marquee ──────────────────────────────────────────────────────────

  it('select: a rubber-band marquee selects every region it intersects', () => {
    store.addRegion(rectRegionAt(0, 0, 10, 10)); // index 0
    store.addRegion(rectRegionAt(100, 100, 10, 10)); // index 1 (selected)
    overlay.setMode('select');
    ptr(overlay, 'pointerdown', 50, 50); // press empty space
    ptr(overlay, 'pointermove', 30, 30); // a band over region 0 (its 0..10 box)
    ptr(overlay, 'pointermove', -1, -1);
    ptr(overlay, 'pointerup', -1, -1);
    expect(store.getSelectedShapeIndices()).toEqual([0]);
  });

  it('select: a tiny marquee (a click on empty space) clears the selection', () => {
    store.addRegion(rectRegion()); // selected
    overlay.setMode('select');
    ptr(overlay, 'pointerdown', 500, 500); // empty
    ptr(overlay, 'pointermove', 501, 501); // barely moved → treated as a click
    ptr(overlay, 'pointerup', 501, 501);
    expect(store.getSelectedShapeIndices()).toEqual([]);
  });

  // ── bezier ─────────────────────────────────────────────────────────────

  it('setSelectedBezier toggles the bezier flag on the selected region', () => {
    const id = store.addRegion(triRegion());
    overlay.setSelectedBezier(true);
    expect((store.getRegions().find((r) => r.id === id)!.bounds as Polygon).bezier).toBe(true);
    overlay.setSelectedBezier(false);
    expect((store.getRegions().find((r) => r.id === id)!.bounds as Polygon).bezier).toBe(false);
  });

  it('renders a bezier region as a single <path> with editable control handles', () => {
    store.addRegion(triRegion()); // selected
    overlay.setSelectedBezier(true); // seeds handles
    overlay.setMode('select'); // draws handles
    const svg = svgOf(overlay);
    expect(svg.querySelector('path')).toBeTruthy(); // bezier exterior is a path
    // anchor handles (rects) + bezier control dots (circles) + tangent lines.
    expect(svg.querySelectorAll('circle').length).toBeGreaterThanOrEqual(1);
    expect(svg.querySelectorAll('line').length).toBeGreaterThanOrEqual(1);
  });

  it('lets a bezier control handle be dragged', () => {
    const id = store.addRegion(triRegion()); // anchor 0 at (0,0)
    overlay.setSelectedBezier(true);
    overlay.setMode('select');
    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    const out = poly.handlesOut![0];
    const absX = poly.xpoints[0] + out[0];
    const absY = poly.ypoints[0] + out[1];
    ptr(overlay, 'pointerdown', absX, absY); // grab vertex 0's out-handle
    ptr(overlay, 'pointermove', 20, 5);
    ptr(overlay, 'pointerup', 20, 5);
    const after = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(after.handlesOut![0]).toEqual([20, 5]); // offset = handle - anchor(0,0)
  });

  /**
   * GeoJSON import keeps `bezier: true` without handles, and so do a clone and the vertex
   * eraser. OSD draws those with the Catmull-Rom default, so napari has to as well
   * (review NAPARI-BOUNDARY-3).
   */
  describe('a bezier region with no stored handles', () => {
    function handlelessBezier(): Region {
      const r = triRegion();
      (r.bounds as Polygon).bezier = true;
      return r;
    }

    it('draws a curve through the default handles, not a straight polygon', () => {
      store.addRegion(handlelessBezier());
      const path = svgOf(overlay).querySelector('path');
      expect(path).toBeTruthy();
      expect(path!.getAttribute('d')).toContain(' C ');
      expect(svgOf(overlay).querySelector('polygon')).toBeNull();
    });

    it('shows and drags the default control handles', () => {
      const id = store.addRegion(handlelessBezier()); // selected
      overlay.setMode('select');
      expect(svgOf(overlay).querySelectorAll('circle').length).toBeGreaterThan(0);
      const p = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
      const [h] = bezierAnchorHandles(p.xpoints, p.ypoints, true);
      ptr(overlay, 'pointerdown', h.out[0], h.out[1]); // vertex 0's default out-handle
      ptr(overlay, 'pointermove', 20, 5);
      ptr(overlay, 'pointerup', 20, 5);
      const after = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
      expect(after.handlesOut![0]).toEqual([20, 5]);
      expect(after.xpoints).toEqual([0, 10, 5]); // the anchor did not move
    });
  });

  // ── holes / donuts ───────────────────────────────────────────────────

  it('renders a donut as one even-odd <path>', () => {
    store.addRegion(donutRegion());
    const path = svgOf(overlay).querySelector('path');
    expect(path).toBeTruthy();
    expect(path!.getAttribute('fill-rule')).toBe('evenodd');
  });

  it('shows hole vertex handles (not just the exterior) when a donut is selected', () => {
    store.addRegion(donutRegion()); // selected
    overlay.setMode('select');
    // 4 exterior + 4 hole vertex handles = 8 rect markers.
    const handles = Array.from(svgOf(overlay).querySelectorAll('rect')).filter(
      (el) => el.getAttribute('fill') === '#fff',
    );
    expect(handles.length).toBe(8);
  });

  it('select: dragging a hole vertex moves just that vertex', () => {
    const id = store.addRegion(donutRegion()); // hole [[7,7],...]
    overlay.setMode('select');
    ptr(overlay, 'pointerdown', 7, 7); // grab hole vertex 0
    ptr(overlay, 'pointermove', 9, 8);
    ptr(overlay, 'pointerup', 9, 8);
    const p = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(p.holes![0][0]).toEqual([9, 8]);
    expect(p.holes![0][1]).toEqual([13, 7]); // sibling untouched
    expect(p.xpoints).toEqual([0, 20, 20, 0]); // exterior untouched
  });

  it('select: dragging a donut hole bezier handle moves it', () => {
    const id = store.addRegion(donutRegion());
    overlay.setSelectedBezier(true); // seeds exterior + hole handles
    overlay.setMode('select');
    const poly = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    const ring = poly.holes![0];
    const out = poly.holeHandlesOut![0][0];
    const absX = ring[0][0] + out[0];
    const absY = ring[0][1] + out[1];
    ptr(overlay, 'pointerdown', absX, absY); // grab hole vertex 0 out-handle
    ptr(overlay, 'pointermove', 5, 6);
    ptr(overlay, 'pointerup', 5, 6);
    const after = store.getRegions().find((r) => r.id === id)!.bounds as Polygon;
    expect(after.holeHandlesOut![0][0]).toEqual([5 - ring[0][0], 6 - ring[0][1]]);
  });

  // ── multi-part regions (review NAPARI-BOUNDARY-1) ─────────────────────

  it('renders a MultiPolygon as one even-odd <path> holding every part and its holes', () => {
    store.addRegion(multiRegion());
    const path = svgOf(overlay).querySelector('path');
    expect(path).toBeTruthy();
    expect(path!.getAttribute('fill-rule')).toBe('evenodd');
    // Two exteriors + one hole = three closed sub-paths.
    expect(path!.getAttribute('d')!.match(/M/g)).toHaveLength(3);
    expect(path!.getAttribute('d')).toContain('50,50');
  });

  it('select: clicking inside either part of a MultiPolygon selects it, but not inside a hole', () => {
    store.addRegion(rectRegionAt(200, 200, 10, 10)); // index 0
    store.addRegion(multiRegion()); // index 1
    overlay.setMode('select');
    const click = (x: number, y: number) => {
      store.setSelectedShapeIndices([]);
      ptr(overlay, 'pointerdown', x, y);
      ptr(overlay, 'pointerup', x, y);
      return store.getSelectedShapeIndices();
    };
    expect(click(3, 3)).toEqual([1]); // first part
    expect(click(55, 55)).toEqual([1]); // second part
    expect(click(10, 10)).toEqual([]); // the first part's hole
    expect(click(35, 35)).toEqual([]); // between the parts
  });

  it('draws a MultiPolygon label at the top-left of all its parts', () => {
    store.setShowShapeLabel(true);
    const r = multiRegion();
    r.label = 'merged';
    store.addRegion(r);
    overlay.redraw();
    const text = svgOf(overlay).querySelector('text');
    expect(text).toBeTruthy();
    expect(text!.textContent).toBe('merged');
    expect(text!.getAttribute('x')).toBe('0');
    expect(text!.getAttribute('y')).toBe('-4');
  });

  // ── labels ─────────────────────────────────────────────────────────────

  it('draws a region label when labels are enabled', () => {
    store.setShowShapeLabel(true);
    const r = rectRegion();
    r.label = 'tumour';
    store.addRegion(r);
    overlay.redraw();
    const text = svgOf(overlay).querySelector('text');
    expect(text).toBeTruthy();
    expect(text!.textContent).toBe('tumour');
  });

  it('omits labels when label display is off', () => {
    store.setShowShapeLabel(false);
    const r = rectRegion();
    r.label = 'tumour';
    store.addRegion(r);
    overlay.redraw();
    expect(svgOf(overlay).querySelector('text')).toBeNull();
  });

  it('skips profile ROIs in render and selection handles', () => {
    const r = rectRegion();
    r.kind = 'profile';
    store.addRegion(r);
    overlay.setMode('select');
    overlay.redraw();
    expect(svgOf(overlay).querySelector('rect')).toBeNull(); // not drawn
  });

  // ── teardown ───────────────────────────────────────────────────────────

  it('destroy removes the svg and disconnects the camera', () => {
    const o = new NapariRegionOverlay(host, viewer as any, store);
    const svg = svgOf(o);
    const before = viewer.cameraListeners.length;
    o.destroy();
    expect(svg.parentNode).toBeNull();
    expect(viewer.cameraListeners.length).toBe(before - 1);
  });

  it('ignores pointer activity while no tool is active', () => {
    overlay.setMode('none');
    ptr(overlay, 'pointerdown', 5, 5);
    ptr(overlay, 'pointerup', 5, 5);
    expect(store.getRegions()).toHaveLength(0);
  });

  it('reports whether a tool owns the pointer', () => {
    // The spatial views read this to tell a bare click on the cloud ("select this
    // class") from a click that belongs to a drawing gesture — placing a polygon
    // vertex is also a click that does not move.
    expect(overlay.toolActive).toBe(false);
    overlay.setMode('drawpolygon');
    expect(overlay.toolActive).toBe(true);
    overlay.setMode('none');
    expect(overlay.toolActive).toBe(false);
  });
});
