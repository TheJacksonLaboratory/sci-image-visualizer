import { TestBed } from '@angular/core/testing';

import { RegionStore } from './region-store.service';
import { VisualizerStore } from './visualizer-store.service';
import { Region, Rectangle, Polygon, MultiPolygon } from '../models/region';
import { IImageInfo } from '../contracts/image.contract';

function rectRegion(x: number, y: number, w: number, h: number): Region {
  const r = new Region();
  const rect = new Rectangle();
  rect.x = x;
  rect.y = y;
  rect.width = w;
  rect.height = h;
  r.bounds = rect;
  return r;
}

function polyRegion(xs: number[], ys: number[], closed = true): Region {
  const r = new Region();
  const p = new Polygon();
  p.npoints = xs.length;
  p.xpoints = xs.slice();
  p.ypoints = ys.slice();
  p.coordinates = xs.map((x, i) => [x, ys[i]]);
  p.closed = closed;
  r.bounds = p;
  return r;
}

function imageInfo(url: string): IImageInfo {
  const info = {} as IImageInfo;
  info.urls = [url];
  return info;
}

describe('RegionStore', () => {
  let store: RegionStore;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [RegionStore, VisualizerStore] });
    store = TestBed.inject(RegionStore);
  });

  describe('addDrawnRegion (clipped to the image, #148)', () => {
    const extent = { x0: 0, y0: 0, x1: 100, y1: 100 };

    it('without an extent adds the region as drawn', () => {
      const r = rectRegion(90, 90, 30, 30);
      const ids = store.addDrawnRegion(r);
      expect(ids).toHaveLength(1);
      expect(store.getRegions()[0].bounds).toEqual(
        Object.assign(new Rectangle(), { x: 90, y: 90, width: 30, height: 30 }),
      );
    });

    it('cuts a rectangle drawn past the edge at the edge', () => {
      store.setDrawExtent(extent);
      store.addDrawnRegion(rectRegion(90, 80, 30, 30));
      const b = store.getRegions()[0].bounds as Rectangle;
      expect([b.x, b.y, b.width, b.height]).toEqual([90, 80, 10, 20]);
    });

    it('adds nothing for a shape wholly off the image', () => {
      store.setDrawExtent(extent);
      expect(store.addDrawnRegion(rectRegion(110, 10, 5, 5))).toEqual([]);
      expect(store.getRegions()).toEqual([]);
    });

    it('keeps a shape on the image unchanged (the same bounds)', () => {
      store.setDrawExtent(extent);
      const r = polyRegion([10, 20, 20], [10, 10, 20]);
      const bounds = r.bounds;
      store.addDrawnRegion(r);
      expect(store.getRegions()[0].bounds).toBe(bounds);
    });

    it('adds one region per part on the image, selected, as one undo step', () => {
      store.setDrawExtent(extent);
      // An upside-down U whose base is below the image: its two arms are apart on it.
      const u = polyRegion([10, 10, 30, 30, 70, 70, 90, 90], [150, 50, 50, 130, 130, 50, 50, 150]);
      u.label = 'Cells';
      const ids = store.addDrawnRegion(u);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      expect(store.getRegions().map((r) => r.label)).toEqual(['Cells', 'Cells']);
      expect(store.getSelectedShapeIndices()).toEqual([0, 1]);
      store.undo();
      expect(store.getRegions()).toEqual([]);
    });

    it('cuts an open line at the edge', () => {
      store.setDrawExtent(extent);
      store.addDrawnRegion(polyRegion([50, 150], [50, 50], false));
      const p = store.getRegions()[0].bounds as Polygon;
      expect([p.xpoints, p.ypoints, p.closed]).toEqual([[50, 100], [50, 50], false]);
    });
  });

  describe('addRegion', () => {
    it('mints an id, selects the new region, and emits the full list', () => {
      const emitted: Region[][] = [];
      const selected: number[][] = [];
      store.getRegionUpdateEvent().subscribe((rs) => emitted.push(rs as Region[]));
      store.getSelectedShapeIndices$().subscribe((s) => selected.push(s));

      const id = store.addRegion(rectRegion(0, 0, 10, 10));

      expect(id).toBeGreaterThan(0);
      expect(store.getRegions().length).toBe(1);
      expect(emitted[emitted.length - 1].length).toBe(1);
      expect(selected[selected.length - 1]).toEqual([0]);
    });

    it('assigns distinct ids across calls', () => {
      const a = store.addRegion(rectRegion(0, 0, 1, 1));
      const b = store.addRegion(rectRegion(2, 2, 1, 1));
      expect(a).not.toBe(b);
    });
  });

  describe('setRegions', () => {
    it('replaces the current regions', () => {
      store.setRegions([rectRegion(0, 0, 1, 1), rectRegion(2, 2, 1, 1)]);
      expect(store.getRegions().length).toBe(2);
      store.setRegions([rectRegion(5, 5, 1, 1)]);
      expect(store.getRegions().length).toBe(1);
    });

    it('append de-dupes by identical geometry', () => {
      store.setRegions([rectRegion(0, 0, 10, 10)]);
      store.setRegions([rectRegion(0, 0, 10, 10)], undefined, undefined, undefined, true);
      expect(store.getRegions().length).toBe(1);
      store.setRegions([rectRegion(3, 3, 10, 10)], undefined, undefined, undefined, true);
      expect(store.getRegions().length).toBe(2);
    });

    // jit-ui#124: a host handing over regions parsed from a server response has
    // `bounds` with the right fields and the wrong prototype. Normalizing here
    // is what lets everything downstream keep using `instanceof`.
    describe('JSON bounds (jit-ui#124)', () => {
      /** A region shaped exactly as JIT's Java API serializes one. */
      const jsonRectRegion = (x: number, y: number, w: number, h: number): Region =>
        Object.assign(new Region(), { bounds: { x, y, width: w, height: h } });

      it('rebuilds a JSON rectangle as a Rectangle instance', () => {
        store.setRegions([jsonRectRegion(10, 20, 30, 40)]);

        const bounds = store.getRegions()[0].bounds as Rectangle;
        expect(bounds).toBeInstanceOf(Rectangle);
        expect(bounds).toEqual(expect.objectContaining({ x: 10, y: 20, width: 30, height: 40 }));
      });

      it('rebuilds a JSON polygon as a Polygon instance', () => {
        store.setRegions([
          Object.assign(new Region(), { bounds: { npoints: 3, xpoints: [0, 4, 4], ypoints: [0, 0, 6] } }),
        ]);

        expect(store.getRegions()[0].bounds).toBeInstanceOf(Polygon);
      });

      // The de-dup is geometry equality, which is `instanceof`-gated — so before
      // the fix a repeated Find appended the same regions over and over.
      it('append de-dupes JSON regions by geometry, as it does instances', () => {
        store.setRegions([jsonRectRegion(0, 0, 10, 10)]);
        store.setRegions([jsonRectRegion(0, 0, 10, 10)], undefined, undefined, undefined, true);
        expect(store.getRegions().length).toBe(1);

        store.setRegions([jsonRectRegion(3, 3, 10, 10)], undefined, undefined, undefined, true);
        expect(store.getRegions().length).toBe(2);
      });

      it('leaves a JSON region draggable', () => {
        store.setRegions([jsonRectRegion(10, 20, 30, 40)]);
        const id = store.getRegions()[0].id as number;

        store.moveRegion(id, 5, -5);

        expect(store.getRegions()[0].bounds).toEqual(
          expect.objectContaining({ x: 15, y: 15, width: 30, height: 40 }),
        );
      });

      it('rebuilds bounds on addRegion too', () => {
        store.addRegion(jsonRectRegion(1, 2, 3, 4));

        expect(store.getRegions()[0].bounds).toBeInstanceOf(Rectangle);
      });

      it('rebuilds bounds on the per-slice stack path', () => {
        store.enterStackMode(new Map([[0, [jsonRectRegion(1, 2, 3, 4)]]]), 0);

        expect(store.getRegions()[0].bounds).toBeInstanceOf(Rectangle);
      });
    });

    it('does not store transient regions when isRegionSaveOn is false', () => {
      const emitted: Region[][] = [];
      store.getRegionUpdateEvent().subscribe((rs) => emitted.push(rs as Region[]));
      store.setRegions([rectRegion(0, 0, 1, 1)], undefined, false);
      expect(store.getRegions().length).toBe(0);
      expect(emitted[emitted.length - 1].length).toBe(1); // emitted transiently
    });
  });

  describe('vertex edits', () => {
    let id: number;
    beforeEach(() => {
      id = store.addRegion(polyRegion([0, 10, 10, 0], [0, 0, 10, 10]));
    });

    it('moveVertex updates a single vertex', () => {
      store.moveVertex(id, 1, 99, 88);
      const poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.xpoints[1]).toBe(99);
      expect(poly.ypoints[1]).toBe(88);
      expect(poly.coordinates[1]).toEqual([99, 88]);
    });

    it('addVertex inserts after the segment index and bumps npoints', () => {
      store.addVertex(id, 0, 5, -1);
      const poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.xpoints).toEqual([0, 5, 10, 10, 0]);
      expect(poly.npoints).toBe(5);
      expect(poly.coordinates.length).toBe(5);
    });

    it('deleteVertex removes a vertex', () => {
      store.deleteVertex(id, 0);
      const poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.xpoints.length).toBe(3);
      expect(poly.npoints).toBe(3);
    });

    it('deleteVertex refuses to drop a closed polygon below 3 vertices', () => {
      const triId = store.addRegion(polyRegion([0, 10, 5], [0, 0, 10]));
      store.deleteVertex(triId, 0);
      const poly = store.getRegions().find((r) => r.id === triId)!.bounds as Polygon;
      expect(poly.xpoints.length).toBe(3);
    });

    it('vertex edits are no-ops on rectangles', () => {
      const rectId = store.addRegion(rectRegion(0, 0, 10, 10));
      store.moveVertex(rectId, 0, 5, 5);
      const b = store.getRegions().find((r) => r.id === rectId)!.bounds as Rectangle;
      expect(b.x).toBe(0);
    });
  });

  describe('setBezier', () => {
    it('toggles the bezier flag on a polygon without moving anchors', () => {
      const id = store.addRegion(polyRegion([0, 10, 5], [0, 0, 10]));
      store.setBezier(id, true);
      let poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.bezier).toBe(true);
      expect(poly.xpoints).toEqual([0, 10, 5]); // anchors untouched
      store.setBezier(id, false);
      poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.bezier).toBe(false);
    });

    it('converts a rectangle to a 4-anchor closed polygon when smoothing', () => {
      const id = store.addRegion(rectRegion(0, 0, 10, 20));
      store.setBezier(id, true);
      const b = store.getRegions()[0].bounds as Polygon;
      expect(b).toBeInstanceOf(Polygon);
      expect(b.bezier).toBe(true);
      expect(b.closed).toBe(true);
      expect(b.xpoints.length).toBe(4);
    });

    it('bezier=false on a rectangle is a no-op', () => {
      const id = store.addRegion(rectRegion(0, 0, 10, 10));
      store.setBezier(id, false);
      expect(store.getRegions()[0].bounds).toBeInstanceOf(Rectangle);
    });

    it('seeds editable handles when bezier is turned on and clears them when off', () => {
      const id = store.addRegion(polyRegion([0, 10, 5], [0, 0, 10]));
      store.setBezier(id, true);
      let poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.handlesIn?.length).toBe(3);
      expect(poly.handlesOut?.length).toBe(3);
      store.setBezier(id, false);
      poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.handlesIn).toBeUndefined();
      expect(poly.handlesOut).toBeUndefined();
    });

    it('moveBezierHandle stores the handle relative to its anchor', () => {
      const id = store.addRegion(polyRegion([10, 30, 20], [10, 10, 30]));
      store.setBezier(id, true);
      store.moveBezierHandle(id, 0, 'out', 14, 7); // anchor 0 is (10,10)
      const poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.handlesOut![0]).toEqual([4, -3]); // offset = handle - anchor
    });
  });

  describe('moveRegion', () => {
    it('translates a rectangle', () => {
      const id = store.addRegion(rectRegion(1, 2, 10, 10));
      store.moveRegion(id, 5, -1);
      const b = store.getRegions()[0].bounds as Rectangle;
      expect(b.x).toBe(6);
      expect(b.y).toBe(1);
    });

    it('translates every polygon vertex', () => {
      const id = store.addRegion(polyRegion([0, 10, 5], [0, 0, 10]));
      store.moveRegion(id, 2, 3);
      const poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.xpoints).toEqual([2, 12, 7]);
      expect(poly.ypoints).toEqual([3, 3, 13]);
    });
  });

  describe('selection', () => {
    it('survives an edit and prunes ids on removal', () => {
      const a = store.addRegion(rectRegion(0, 0, 1, 1));
      const b = store.addRegion(rectRegion(2, 2, 1, 1));
      store.setSelectedShapeIndices([1]); // select b

      let latest: number[] = [];
      store.getSelectedShapeIndices$().subscribe((s) => (latest = s));
      expect(latest).toEqual([1]);

      store.removeRegion(a); // shifts b from index 1 -> 0
      expect(latest).toEqual([0]); // selection follows b by id
      expect(store.getRegions()[0].id).toBe(b);
    });

    it('deleteActiveShape removes the selection and clears it', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      store.addRegion(rectRegion(2, 2, 1, 1));
      store.setSelectedShapeIndices([0]);
      store.deleteActiveShape();
      expect(store.getRegions().length).toBe(1);
      let latest: number[] = [-1];
      store.getSelectedShapeIndices$().subscribe((s) => (latest = s));
      expect(latest).toEqual([]);
    });

    it('deleteActiveShape removes every selected region when multi-selected', () => {
      ['s0', 's1', 's2', 's3'].forEach((name, i) => {
        const r = rectRegion(i, i, 1, 1);
        r.name = name;
        store.addRegion(r);
      });
      store.setSelectedShapeIndices([0, 2]); // out of order on purpose
      store.deleteActiveShape();
      expect(store.getRegions().map((r) => r.name)).toEqual(['s1', 's3']);
      expect(store.getSelectedShapeIndices()).toEqual([]);
    });

    it('drops out-of-range and duplicate indices, keeping the given order', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      store.addRegion(rectRegion(2, 2, 1, 1));
      store.addRegion(rectRegion(4, 4, 1, 1));
      store.setSelectedShapeIndices([2, -1, 0, 2, 9, NaN]);
      expect(store.getSelectedShapeIndices()).toEqual([2, 0]);
    });

    it('emits only when the projected index set changes', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      store.addRegion(rectRegion(2, 2, 1, 1));
      const seen: number[][] = [];
      store.getSelectedShapeIndices$().subscribe((s) => seen.push(s));
      store.setSelectedShapeIndices([0]);
      store.setSelectedShapeIndices([0]);
      store.moveRegion(store.getRegions()[0].id, 1, 1); // an edit keeps the same projection
      store.setSelectedShapeIndices([1, 0]);
      expect(seen).toEqual([[1], [0], [1, 0]]);
    });

    it('getSelectedRegionIds gives the selected regions by id, for the brush (#148)', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      const b = store.addRegion(rectRegion(2, 2, 1, 1));
      const c = store.addRegion(rectRegion(4, 4, 1, 1));
      store.setSelectedShapeIndices([2, 1]);
      expect(store.getSelectedRegionIds()).toEqual([c, b]);
      store.setSelectedShapeIndices([]);
      expect(store.getSelectedRegionIds()).toEqual([]);
    });

    it('selectRegion ignores a region the store does not hold', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      const stranger = rectRegion(9, 9, 1, 1);
      stranger.id = 999;
      store.selectRegion(stranger);
      expect(store.getSelectedShapeIndices()).toEqual([0]);
    });

    it('undo drops selected ids the restored set no longer contains', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      store.addRegion(rectRegion(2, 2, 1, 1)); // selected (index 1)
      store.undo();
      expect(store.getSelectedShapeIndices()).toEqual([]);
    });
  });

  describe('batching', () => {
    it('emits once per batch, not per edit', () => {
      const id = store.addRegion(polyRegion([0, 10, 10, 0], [0, 0, 10, 10]));
      let emits = 0;
      store.getRegionUpdateEvent().subscribe(() => emits++);

      store.beginBatch();
      store.moveVertex(id, 0, 1, 1);
      store.moveVertex(id, 0, 2, 2);
      store.moveVertex(id, 0, 3, 3);
      expect(emits).toBe(0);
      store.endBatch();
      expect(emits).toBe(1);

      const poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.xpoints[0]).toBe(3); // last write wins
    });
  });

  describe('undo (jit-ui#85)', () => {
    // The store coalesces a burst of rapid commits into one undo entry via an
    // idle timer (UNDO_COALESCE_MS). Fake timers let us close a burst
    // deterministically between distinct "actions".
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => {
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    });

    /** Advance past the coalescing window so the next edit opens a new entry. */
    const settle = () => jest.advanceTimersByTime(500);

    it('starts with nothing to undo', () => {
      expect(store.canUndo()).toBe(false);
    });

    it('signals a replaced region set on every undo, redo and slice switch, not on an edit', () => {
      let replaced = 0;
      store.getRegionSetReplaced$().subscribe(() => replaced++);
      store.addRegion(rectRegion(0, 0, 10, 10));
      expect(replaced).toBe(0);
      store.undo();
      store.redo();
      store.undo();
      store.undo(); // nothing left to undo: still signalled (tool work is dropped either way)
      store.setDisplaySlice(3); // outside stack mode too
      expect(replaced).toBe(5);
    });

    it('undoes a single add, restoring the prior (empty) state', () => {
      store.addRegion(rectRegion(0, 0, 10, 10));
      expect(store.getRegions().length).toBe(1);
      expect(store.canUndo()).toBe(true);

      store.undo();
      expect(store.getRegions().length).toBe(0);
      expect(store.canUndo()).toBe(false);
    });

    it('retains at most 10 steps, then greys out', () => {
      // 12 distinct add actions -> only the last 10 are undoable.
      for (let i = 0; i < 12; i++) {
        store.addRegion(rectRegion(i, i, 1, 1));
        settle();
      }
      expect(store.getRegions().length).toBe(12);

      // Undo the full retained depth (10): the two oldest adds can't be reverted.
      for (let i = 0; i < 10; i++) {
        expect(store.canUndo()).toBe(true);
        store.undo();
      }
      expect(store.getRegions().length).toBe(2); // floored at the first two adds
      expect(store.canUndo()).toBe(false);

      store.undo(); // no-op
      expect(store.getRegions().length).toBe(2);
    });

    it('emits canUndo state changes', () => {
      const states: boolean[] = [];
      store.getCanUndo$().subscribe((s) => states.push(s));
      expect(states).toEqual([false]);

      store.addRegion(rectRegion(0, 0, 1, 1));
      expect(states[states.length - 1]).toBe(true);

      store.undo();
      expect(states[states.length - 1]).toBe(false);
    });

    it('undoes a delete, bringing the region back', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      settle();
      store.setSelectedShapeIndices([0]);
      store.deleteActiveShape();
      expect(store.getRegions().length).toBe(0);

      store.undo();
      expect(store.getRegions().length).toBe(1);
    });

    it('coalesces a rapid burst (a drag) into a single undo entry', () => {
      const id = store.addRegion(rectRegion(0, 0, 1, 1));
      settle(); // entry 1
      // Simulate a wand/brush drag: many commits within the coalescing window.
      store.moveRegion(id, 1, 0);
      store.moveRegion(id, 1, 0);
      store.moveRegion(id, 1, 0);
      const moved = store.getRegions()[0].bounds as Rectangle;
      expect(moved.x).toBe(3);

      store.undo(); // one undo reverts the whole drag, not just the last tick
      expect((store.getRegions()[0].bounds as Rectangle).x).toBe(0);
    });

    describe('gesture-based coalescing (RT-12)', () => {
      it('keeps a gesture with a long pause as one undo step', () => {
        const id = store.addRegion(rectRegion(0, 0, 1, 1));
        settle();
        store.beginGesture();
        store.moveRegion(id, 1, 0);
        jest.advanceTimersByTime(1000); // the user pauses mid-drag
        store.moveRegion(id, 1, 0);
        store.endGesture();

        store.undo();
        expect((store.getRegions()[0].bounds as Rectangle).x).toBe(0);
      });

      it('never merges two gestures, however close together', () => {
        store.beginGesture();
        store.addRegion(rectRegion(0, 0, 1, 1));
        store.endGesture();
        store.beginGesture();
        store.addRegion(rectRegion(5, 5, 1, 1));
        store.endGesture();

        store.undo();
        expect(store.getRegions().length).toBe(1);
      });

      it('starts a new step when a gesture follows a commit within the timer window', () => {
        store.addRegion(rectRegion(0, 0, 1, 1)); // no settle(): the timed burst is still open
        store.beginGesture();
        store.addRegion(rectRegion(5, 5, 1, 1));
        store.endGesture();

        store.undo();
        expect(store.getRegions().length).toBe(1);
      });

      it('treats a batched drag (beginBatch/endBatch) as one gesture', () => {
        const id = store.addRegion(rectRegion(0, 0, 1, 1));
        settle();
        store.beginBatch();
        store.moveRegion(id, 1, 0);
        jest.advanceTimersByTime(1000);
        store.moveRegion(id, 1, 0);
        store.endBatch();
        store.addRegion(rectRegion(5, 5, 1, 1)); // right after the drag: its own step

        store.undo();
        expect(store.getRegions().length).toBe(1);
        expect((store.getRegions()[0].bounds as Rectangle).x).toBe(2);
        store.undo();
        expect((store.getRegions()[0].bounds as Rectangle).x).toBe(0);
      });

      it('an unbalanced endGesture is harmless', () => {
        store.endGesture();
        store.addRegion(rectRegion(0, 0, 1, 1));
        store.undo();
        expect(store.getRegions().length).toBe(0);
      });
    });

    it('does not alias the live region — an edit after undo is independent', () => {
      const id = store.addRegion(polyRegion([0, 10, 5], [0, 0, 10]));
      settle();
      store.moveVertex(id, 0, 99, 99);
      settle();
      store.undo(); // restore pre-move vertices
      const poly = store.getRegions()[0].bounds as Polygon;
      expect(poly.xpoints[0]).toBe(0);

      // Mutating again must not corrupt any retained snapshot.
      store.moveVertex(id, 1, 50, 50);
      settle();
      expect((store.getRegions()[0].bounds as Polygon).xpoints[1]).toBe(50);
    });

    it('resetUndoHistory clears the stack', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      expect(store.canUndo()).toBe(true);
      store.resetUndoHistory();
      expect(store.canUndo()).toBe(false);
    });

    it('clears undo history on image switch', () => {
      store.setActiveImage(imageInfo('a.tif'));
      settle();
      store.addRegion(rectRegion(0, 0, 1, 1));
      settle();
      expect(store.canUndo()).toBe(true);

      store.setActiveImage(imageInfo('b.tif'));
      expect(store.canUndo()).toBe(false);
    });

    it('a transient (isRegionSaveOn=false) display records no history', () => {
      store.setRegions([rectRegion(0, 0, 1, 1)], undefined, false);
      expect(store.canUndo()).toBe(false);
    });

    it('redo re-applies an undone action', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      settle();
      expect(store.canRedo()).toBe(false);

      store.undo();
      expect(store.getRegions().length).toBe(0);
      expect(store.canRedo()).toBe(true);

      store.redo();
      expect(store.getRegions().length).toBe(1);
      expect(store.canRedo()).toBe(false);
      expect(store.canUndo()).toBe(true);
    });

    it('redoes the full undone chain in order', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      settle();
      store.addRegion(rectRegion(2, 2, 1, 1));
      settle();
      store.addRegion(rectRegion(4, 4, 1, 1));
      settle();

      store.undo();
      store.undo();
      expect(store.getRegions().length).toBe(1);

      store.redo();
      expect(store.getRegions().length).toBe(2);
      store.redo();
      expect(store.getRegions().length).toBe(3);
      expect(store.canRedo()).toBe(false);

      store.redo(); // no-op
      expect(store.getRegions().length).toBe(3);
    });

    it('a new action after undo clears the redo future', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      settle();
      store.addRegion(rectRegion(2, 2, 1, 1));
      settle();
      store.undo();
      expect(store.canRedo()).toBe(true);

      store.addRegion(rectRegion(9, 9, 1, 1));
      settle(); // diverge
      expect(store.canRedo()).toBe(false);
      store.redo(); // no-op — the old redo future is gone
      expect(store.getRegions().map((r) => (r.bounds as Rectangle).x)).toEqual([0, 9]);
    });

    it('resetUndoHistory clears redo too', () => {
      store.addRegion(rectRegion(0, 0, 1, 1));
      settle();
      store.undo();
      expect(store.canRedo()).toBe(true);
      store.resetUndoHistory();
      expect(store.canRedo()).toBe(false);
    });

    it('emits canRedo state changes', () => {
      const states: boolean[] = [];
      store.getCanRedo$().subscribe((s) => states.push(s));
      expect(states).toEqual([false]);

      store.addRegion(rectRegion(0, 0, 1, 1));
      store.undo();
      expect(states[states.length - 1]).toBe(true);
      store.redo();
      expect(states[states.length - 1]).toBe(false);
    });
  });

  /**
   * Copy-on-write (review RT-13): an edit replaces the region it changes and never touches an
   * instance a caller (or an undo snapshot) holds, so history can share every untouched region
   * instead of deep-cloning the whole set per step.
   */
  describe('copy-on-write (RT-13)', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => {
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    });
    const settle = () => jest.advanceTimersByTime(500);

    function donut(): Region {
      const r = polyRegion([0, 20, 20, 0], [0, 0, 20, 20]);
      (r.bounds as Polygon).holes = [
        [
          [7, 7],
          [13, 7],
          [13, 13],
          [7, 13],
        ],
      ];
      return r;
    }

    const edits: Array<[string, (s: RegionStore, id: number) => void]> = [
      ['updateBounds', (s, id) => s.updateBounds(id, rectRegion(1, 1, 1, 1).bounds as Rectangle)],
      ['moveRegion', (s, id) => s.moveRegion(id, 5, 5)],
      ['moveVertex', (s, id) => s.moveVertex(id, 0, 1, 1)],
      ['addVertex', (s, id) => s.addVertex(id, 0, 10, 0)],
      ['deleteVertex', (s, id) => s.deleteVertex(id, 0)],
      ['moveHoleVertex', (s, id) => s.moveHoleVertex(id, 0, 0, 8, 8)],
      ['addHoleVertex', (s, id) => s.addHoleVertex(id, 0, 0, 10, 7)],
      ['deleteHoleVertex', (s, id) => s.deleteHoleVertex(id, 0, 0)],
      ['setBezier', (s, id) => s.setBezier(id, true)],
      [
        'moveBezierHandle',
        (s, id) => {
          s.setBezier(id, true);
          s.moveBezierHandle(id, 0, 'out', 3, 3);
        },
      ],
      [
        'moveHoleBezierHandle',
        (s, id) => {
          s.setBezier(id, true);
          s.moveHoleBezierHandle(id, 0, 0, 'in', 3, 3);
        },
      ],
    ];
    it.each(edits)('%s replaces the region and leaves the instance a caller holds untouched', (_name, apply) => {
      const id = store.addRegion(donut());
      const held = store.getRegions()[0];
      const before = JSON.stringify(held);
      apply(store, id);
      const after = store.getRegions()[0];
      expect(after).not.toBe(held);
      expect(after.id).toBe(id);
      expect(JSON.stringify(held)).toBe(before);
      expect(JSON.stringify(after)).not.toBe(before);
    });

    it('an undo step shares the regions the action did not touch', () => {
      const a = store.addRegion(polyRegion([0, 10, 5], [0, 0, 10]));
      store.addRegion(rectRegion(50, 50, 5, 5));
      settle();
      const [, untouched] = store.getRegions();
      store.moveVertex(a, 0, 3, 3);
      settle();
      store.undo();
      const [restored, b] = store.getRegions();
      expect(b).toBe(untouched); // shared, not a clone
      expect((restored.bounds as Polygon).xpoints[0]).toBe(0);
      store.redo();
      expect(store.getRegions()[1]).toBe(untouched);
      expect((store.getRegions()[0].bounds as Polygon).xpoints[0]).toBe(3);
    });

    it('re-colouring a stored region on setRegions copies it rather than changing the snapshot', () => {
      const r = rectRegion(0, 0, 1, 1);
      r.label = 'Tumor';
      store.setRegions([r]);
      settle();
      const stored = store.getRegions()[0];
      const colour = stored.color;
      TestBed.inject(VisualizerStore).upsertClass({ name: 'Tumor', color: '#123456', source: 'user' });
      store.setRegions(store.getRegions());
      expect(store.getRegions()[0].color).toBe('#123456');
      expect(stored.color).toBe(colour); // the instance the undo snapshot holds is unchanged
      store.undo();
      expect(store.getRegions()[0].color).toBe(colour);
    });

    it('removeRegions drops several regions in one undo step', () => {
      const a = store.addRegion(rectRegion(0, 0, 1, 1));
      const b = store.addRegion(rectRegion(5, 5, 1, 1));
      store.addRegion(rectRegion(9, 9, 1, 1));
      settle();
      store.removeRegions([a, b]);
      expect(store.getRegions()).toHaveLength(1);
      store.undo();
      expect(store.getRegions()).toHaveLength(3);
    });

    it('removeRegions with recordUndo: false takes no undo step (NAPARI-SVC-11)', () => {
      const keep = store.addRegion(rectRegion(0, 0, 1, 1));
      settle();
      const lasso = store.addRegion(rectRegion(5, 5, 1, 1));
      settle();
      const emitted: number[] = [];
      store.getRegionUpdateEvent().subscribe((rs) => emitted.push(rs.length));
      store.removeRegions([lasso], { recordUndo: false });
      expect(store.getRegions().map((r) => r.id)).toEqual([keep]);
      expect(emitted).toEqual([1]);
      // The newest step is still "add the lasso": undo goes back past it to [keep]; had the
      // removal been recorded, undo would have brought the lasso back instead.
      store.undo();
      expect(store.getRegions().map((r) => r.id)).toEqual([keep]);
      store.undo();
      expect(store.getRegions()).toEqual([]);
      emitted.length = 0;
      store.removeRegions([12345], { recordUndo: false }); // nothing to remove: no emit
      expect(emitted).toEqual([]);
    });
  });

  describe('per-image cache', () => {
    it('snapshots and restores regions across image switches', () => {
      store.setActiveImage(imageInfo('a.tif'));
      store.addRegion(rectRegion(0, 0, 1, 1));
      store.addRegion(rectRegion(2, 2, 1, 1));
      expect(store.getRegions().length).toBe(2);

      store.setActiveImage(imageInfo('b.tif'));
      expect(store.getRegions().length).toBe(0); // fresh image
      store.addRegion(rectRegion(9, 9, 1, 1));

      store.setActiveImage(imageInfo('a.tif'));
      expect(store.getRegions().length).toBe(2); // restored

      store.setActiveImage(imageInfo('b.tif'));
      expect(store.getRegions().length).toBe(1);
    });

    it('is idempotent for the same image (keeps regions on replot)', () => {
      store.setActiveImage(imageInfo('a.tif'));
      store.addRegion(rectRegion(0, 0, 1, 1));
      store.setActiveImage(imageInfo('a.tif'));
      expect(store.getRegions().length).toBe(1);
    });

    it('keys by URL so the same basename in different folders does not collide', () => {
      const a = {} as IImageInfo;
      a.urls = ['s3://bkt/folderA/img.tif'];
      a.fileName = 'img.tif';
      const b = {} as IImageInfo;
      b.urls = ['s3://bkt/folderB/img.tif'];
      b.fileName = 'img.tif';

      store.setActiveImage(a);
      const ra = rectRegion(0, 0, 1, 1);
      ra.name = 'A-only';
      store.addRegion(ra);
      store.setActiveImage(b);
      const rb = rectRegion(2, 2, 1, 1);
      rb.name = 'B-only';
      store.addRegion(rb);

      store.setActiveImage(a);
      expect(store.getRegions().map((r) => r.name)).toEqual(['A-only']);
    });

    it('falls back to fileName as the key when no URL is present', () => {
      const a = {} as IImageInfo;
      a.fileName = 'only-name.tif';
      store.setActiveImage(a);
      store.addRegion(rectRegion(0, 0, 1, 1));
      store.setActiveImage(imageInfo('b.tif'));
      expect(store.getRegions().length).toBe(0);
      store.setActiveImage(a);
      expect(store.getRegions().length).toBe(1);
    });
  });

  describe('holes (jit-ui#85)', () => {
    const holedPoly = () => {
      const r = polyRegion([0, 20, 20, 0], [0, 0, 20, 20]);
      (r.bounds as Polygon).holes = [
        [
          [5, 5],
          [10, 5],
          [10, 10],
          [5, 10],
        ],
      ];
      return r;
    };

    it('moveRegion translates holes with the exterior', () => {
      const id = store.addRegion(holedPoly());
      store.moveRegion(id, 100, 0);
      const b = store.getRegions()[0].bounds as Polygon;
      expect(b.holes![0]).toEqual([
        [105, 5],
        [110, 5],
        [110, 10],
        [105, 10],
      ]);
    });

    it('moveHoleVertex moves a single hole vertex, leaving others + exterior intact', () => {
      const id = store.addRegion(holedPoly()); // hole [[5,5],[10,5],[10,10],[5,10]]
      store.moveHoleVertex(id, 0, 1, 99, 88);
      const b = store.getRegions()[0].bounds as Polygon;
      expect(b.holes![0][1]).toEqual([99, 88]);
      expect(b.holes![0][0]).toEqual([5, 5]); // sibling untouched
      expect(b.xpoints).toEqual([0, 20, 20, 0]); // exterior untouched
    });

    it('moveHoleVertex is a no-op for an out-of-range hole or vertex index', () => {
      const id = store.addRegion(holedPoly());
      store.moveHoleVertex(id, 5, 0, 1, 1); // bad hole index
      store.moveHoleVertex(id, 0, 99, 1, 1); // bad vertex index
      expect((store.getRegions()[0].bounds as Polygon).holes![0][0]).toEqual([5, 5]);
    });

    it('addHoleVertex inserts after the segment index', () => {
      const id = store.addRegion(holedPoly()); // hole [[5,5],[10,5],[10,10],[5,10]]
      store.addHoleVertex(id, 0, 0, 7, 5); // after vertex 0
      const ring = (store.getRegions()[0].bounds as Polygon).holes![0];
      expect(ring.length).toBe(5);
      expect(ring[1]).toEqual([7, 5]);
    });

    it('deleteHoleVertex removes a vertex, and drops the hole below 3', () => {
      const id = store.addRegion(holedPoly()); // 4-vertex hole
      store.deleteHoleVertex(id, 0, 0);
      expect((store.getRegions()[0].bounds as Polygon).holes![0].length).toBe(3);
      // Below 3 → the whole hole is removed, and the last hole clears `holes`.
      store.deleteHoleVertex(id, 0, 0);
      expect((store.getRegions()[0].bounds as Polygon).holes).toBeUndefined();
    });

    it('append dedupe distinguishes the same exterior with different holes', () => {
      store.setRegions([holedPoly()]);
      store.setRegions([holedPoly()], undefined, undefined, undefined, true); // identical → deduped
      expect(store.getRegions().length).toBe(1);
      // Same exterior, no holes → a different region → appended.
      store.setRegions([polyRegion([0, 20, 20, 0], [0, 0, 20, 20])], undefined, undefined, undefined, true);
      expect(store.getRegions().length).toBe(2);
    });

    it('undo restores holes without aliasing the live region', () => {
      jest.useFakeTimers();
      try {
        const id = store.addRegion(holedPoly());
        jest.advanceTimersByTime(500);
        store.moveRegion(id, 100, 0);
        jest.advanceTimersByTime(500);
        store.undo();
        const b = store.getRegions()[0].bounds as Polygon;
        expect(b.holes![0][0]).toEqual([5, 5]);
      } finally {
        jest.runOnlyPendingTimers();
        jest.useRealTimers();
      }
    });
  });

  describe('MultiPolygon (jit-ui#85)', () => {
    /** Two disjoint 10×10 squares: part A at x0–10, part B at x20–30. */
    const multi = () => {
      const r = new Region();
      const mp = new MultiPolygon();
      mp.polygons = [
        polyRegion([0, 10, 10, 0], [0, 0, 10, 10]).bounds as Polygon,
        polyRegion([20, 30, 30, 20], [0, 0, 10, 10]).bounds as Polygon,
      ];
      r.bounds = mp;
      return r;
    };

    it('stores and returns both parts', () => {
      store.addRegion(multi());
      expect((store.getRegions()[0].bounds as MultiPolygon).polygons.length).toBe(2);
    });

    it('moveRegion translates every part (and would translate their holes)', () => {
      const id = store.addRegion(multi());
      store.moveRegion(id, 100, 5);
      const mp = store.getRegions()[0].bounds as MultiPolygon;
      expect(mp.polygons[0].xpoints).toEqual([100, 110, 110, 100]);
      expect(mp.polygons[1].xpoints).toEqual([120, 130, 130, 120]);
      expect(mp.polygons[0].ypoints).toEqual([5, 5, 15, 15]);
    });

    it('undo restores a moved MultiPolygon without aliasing', () => {
      jest.useFakeTimers();
      try {
        const id = store.addRegion(multi());
        jest.advanceTimersByTime(500);
        store.moveRegion(id, 100, 0);
        jest.advanceTimersByTime(500);
        store.undo();
        expect((store.getRegions()[0].bounds as MultiPolygon).polygons[0].xpoints).toEqual([0, 10, 10, 0]);
      } finally {
        jest.runOnlyPendingTimers();
        jest.useRealTimers();
      }
    });

    it('append dedupe treats an identical MultiPolygon as a duplicate', () => {
      store.setRegions([multi()]);
      store.setRegions([multi()], undefined, undefined, undefined, true);
      expect(store.getRegions().length).toBe(1);
    });
  });

  describe('getRegionPolygons', () => {
    it('returns closed polygons and excludes open polylines', () => {
      store.addRegion(polyRegion([0, 10, 5], [0, 0, 10], true));
      store.addRegion(polyRegion([0, 10], [0, 10], false)); // open polyline
      const polys = store.getRegionPolygons();
      expect(polys.length).toBe(1);
      expect(polys[0].closed).toBe(true);
    });

    it('projects a rectangle to its four corners (RT-15)', () => {
      store.addRegion(rectRegion(10, 20, 30, 40));
      const [p] = store.getRegionPolygons();
      expect(p.xpoints).toEqual([10, 40, 40, 10]);
      expect(p.ypoints).toEqual([60, 60, 20, 20]);
    });

    it('returns one polygon per part of a multi-part region (RT-15)', () => {
      const r = new Region();
      const mp = new MultiPolygon();
      mp.polygons = [
        polyRegion([0, 10, 5], [0, 0, 10]).bounds as Polygon,
        polyRegion([50, 60, 55], [0, 0, 10]).bounds as Polygon,
      ];
      r.bounds = mp;
      store.addRegion(r);
      const polys = store.getRegionPolygons();
      expect(polys.length).toBe(2);
      expect(polys[1].xpoints).toEqual([50, 60, 55]);
    });

    it("keeps a donut's holes (RT-15)", () => {
      const r = polyRegion([0, 40, 40, 0], [0, 0, 40, 40]);
      (r.bounds as Polygon).holes = [
        [
          [10, 10],
          [20, 10],
          [20, 20],
          [10, 20],
        ],
      ];
      store.addRegion(r);
      const [p] = store.getRegionPolygons();
      expect(p.holes).toEqual([
        [
          [10, 10],
          [20, 10],
          [20, 20],
          [10, 20],
        ],
      ]);
    });

    it("sends a bézier region's curve, not its anchors (RT-15)", () => {
      const r = polyRegion([0, 40, 40, 0], [0, 0, 40, 40]);
      store.addRegion(r);
      store.setBezier(store.getRegions()[0].id, true);
      const [p] = store.getRegionPolygons();
      expect(p.xpoints.length).toBeGreaterThan(4);
      expect(p.bezier).toBe(false); // a plain polygon: the flattened curve
    });
  });

  describe('classification colours', () => {
    it('applies a stored class colour to a region by label', () => {
      store.setClassificationColor('Tumor', '#123456');
      const r = polyRegion([0, 10, 5], [0, 0, 10]);
      r.label = 'Tumor';
      store.addRegion(r);
      expect(store.getRegions()[0].color).toBe('#123456');
    });

    it('auto-promotes an unknown class with a trimmed name in normalized mode', () => {
      const vis = TestBed.inject(VisualizerStore);
      vis.setPresetSet({
        classes: [],
        fallbackPalette: ['#111111', '#222222'],
        autoPromote: true,
        matchMode: 'normalized',
      });
      const r = polyRegion([0, 10, 5], [0, 0, 10]);
      r.label = '  Mitosis  ';
      store.setRegions([r]);
      const names = vis.getPresetSet().classes.map((c) => c.name);
      expect(names).toContain('Mitosis'); // trimmed, not the raw '  Mitosis  '
      expect(names).not.toContain('  Mitosis  ');
    });
  });

  describe('colour / label + previous-shapes accessors', () => {
    it('takes the show-label and fill-colour defaults from setRegions', () => {
      store.setRegions([], true, true, '#fedcba');
      expect(store.getShowShapeLabel()).toBe(true);
      expect(store.getShapeColor()).toBe('#00FFFF');
      expect(store.getFillColor()).toBe('#fedcba');
    });

    it('exposes classification colours from the shared store', () => {
      store.setClassificationColor('Tumor', '#112233');
      expect(store.getClassificationColors().get('Tumor')).toBe('#112233');
    });
  });

  describe('GeoJSON round-trip helpers', () => {
    it('serialises regions to a GeoJSON string and parses them back', () => {
      const json = store.getGeoJsonString([polyRegion([0, 10, 5], [0, 0, 10])]);
      expect(typeof json).toBe('string');
      expect(store.importRegions(json).length).toBeGreaterThan(0);
    });

    describe("an imported file's class colours", () => {
      const feature = (name: string, color: number[]) => ({
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [0, 0],
              [10, 0],
              [5, 10],
              [0, 0],
            ],
          ],
        },
        properties: { classification: { name, color } },
      });
      const file = (...features: object[]) => JSON.stringify({ type: 'FeatureCollection', features });

      it('are kept for classes with no preset, and preset colours still win', () => {
        store.setClassificationColor('Tumor', '#123456');
        store.setRegions(store.importRegions(file(feature('root', [255, 255, 255]), feature('Tumor', [0, 0, 0]))));
        const byLabel = new Map(store.getRegions().map((r) => [r.label, r.color]));
        expect(byLabel.get('root')).toBe('#ffffff');
        expect(byLabel.get('Tumor')).toBe('#123456');
      });

      it('apply to regions of that class added later, and give way to a class colour set afterwards', () => {
        store.setRegions(store.importRegions(file(feature('CA1', [120, 0, 0]))));
        const r = polyRegion([0, 10, 5], [0, 0, 10]);
        r.label = 'CA1';
        store.addRegion(r);
        expect(store.getRegions().map((x) => x.color)).toEqual(['#780000', '#780000']);
        store.setClassificationColor('CA1', '#00FF00');
        store.setRegions(store.getRegions());
        expect(store.getRegions().every((x) => x.color === '#00FF00')).toBe(true);
      });

      it('are not persisted or exported with the preset set', () => {
        const vis = TestBed.inject(VisualizerStore);
        store.importRegions(file(feature('root', [255, 255, 255])));
        expect(vis.getPresetSet().importedColors).toEqual({ root: '#ffffff' });
        expect(vis.getPresetSet().classes.map((c) => c.name)).not.toContain('root');
      });
    });
  });

  describe('updateBounds clones the incoming bounds (no aliasing)', () => {
    it('deep-clones a Bézier polygon including its handles', () => {
      const id = store.addRegion(polyRegion([0, 10, 5], [0, 0, 10]));
      const poly = new Polygon();
      poly.npoints = 3;
      poly.xpoints = [1, 2, 3];
      poly.ypoints = [4, 5, 6];
      poly.coordinates = [
        [1, 4],
        [2, 5],
        [3, 6],
      ];
      poly.closed = true;
      poly.bezier = true;
      poly.handlesIn = [
        [0, 0],
        [0, 0],
        [0, 0],
      ];
      poly.handlesOut = [
        [1, 1],
        [1, 1],
        [1, 1],
      ];
      store.updateBounds(id, poly);

      const stored = store.getRegions()[0].bounds as Polygon;
      expect(stored).not.toBe(poly); // cloned, not aliased
      expect(stored.xpoints).toEqual([1, 2, 3]);
      expect(stored.handlesOut).toEqual([
        [1, 1],
        [1, 1],
        [1, 1],
      ]);
      expect(stored.handlesOut).not.toBe(poly.handlesOut);
    });

    it('clones a Rectangle bounds', () => {
      const id = store.addRegion(rectRegion(0, 0, 5, 5));
      const rect = new Rectangle();
      rect.x = 1;
      rect.y = 2;
      rect.width = 3;
      rect.height = 4;
      store.updateBounds(id, rect);
      const stored = store.getRegions()[0].bounds as Rectangle;
      expect(stored).not.toBe(rect);
      expect([stored.x, stored.y, stored.width, stored.height]).toEqual([1, 2, 3, 4]);
    });

    it('is a no-op for an unknown id', () => {
      store.updateBounds(9999, rectRegion(0, 0, 1, 1).bounds as Rectangle);
      expect(store.getRegions().length).toBe(0);
    });
  });

  describe('setRegions(append) de-duplicates by geometry equality', () => {
    it('rejects an appended polygon with identical coordinates, keeps a different one', () => {
      store.setRegions([polyRegion([0, 10, 5], [0, 0, 10])], true, true);
      expect(store.getRegions().length).toBe(1);

      // same coordinates → deduped
      store.setRegions([polyRegion([0, 10, 5], [0, 0, 10])], true, true, undefined, true);
      expect(store.getRegions().length).toBe(1);

      // different coordinates → appended
      store.setRegions([polyRegion([0, 20, 5], [0, 0, 20])], true, true, undefined, true);
      expect(store.getRegions().length).toBe(2);
    });

    it('treats a closed and an open polygon with the same points as different', () => {
      store.setRegions([polyRegion([0, 10, 5], [0, 0, 10], true)], true, true);
      store.setRegions([polyRegion([0, 10, 5], [0, 0, 10], false)], true, true, undefined, true);
      expect(store.getRegions().length).toBe(2); // closed !== open
    });

    it('de-dupes equal rectangles on append', () => {
      store.setRegions([rectRegion(0, 0, 10, 10)], true, true);
      store.setRegions([rectRegion(0, 0, 10, 10)], true, true, undefined, true);
      expect(store.getRegions().length).toBe(1);
    });
  });

  /**
   * Per-slice regions for z-stacks (jit-ui#93). In stack mode the live
   * getRegions() holds ONE slice (so overlays/selection/table are unchanged),
   * setDisplaySlice swaps the live set on scrub, getSliceRegions() flattens
   * every slice (each tagged with its z) for save, and a region drawn on a
   * slice is tagged with it. All off by default so single-plane images are
   * unaffected.
   */
  describe('per-slice regions (stack mode)', () => {
    it('stack mode is off by default — z stays 0 and getSliceRegions === getRegions', () => {
      store.addRegion(rectRegion(0, 0, 5, 5));
      store.addRegion(rectRegion(10, 10, 5, 5));
      expect(store.isStackMode()).toBe(false);
      expect(store.getRegions().length).toBe(2);
      expect(store.getRegions().every((r) => r.z === 0)).toBe(true);
      expect(store.getSliceRegions().length).toBe(2);
    });

    it('setDisplaySlice off stack mode only records the slice for tagging (no swap)', () => {
      // Off: z stays 0 regardless of the requested slice.
      store.setDisplaySlice(3);
      const idOff = store.addRegion(rectRegion(0, 0, 5, 5));
      expect(store.getRegions().find((r) => r.id === idOff)!.z).toBe(0);
      expect(store.getRegions().length).toBe(1);
    });

    it('enterStackMode shows the initial slice live; getSliceRegions flattens all', () => {
      const slices = new Map<number, Region[]>([
        [0, [rectRegion(0, 0, 5, 5)]],
        [2, [rectRegion(2, 2, 5, 5), rectRegion(3, 3, 5, 5)]],
      ]);
      store.enterStackMode(slices, 0);

      expect(store.isStackMode()).toBe(true);
      expect(store.getDisplaySlice()).toBe(0);
      expect(store.getRegions().length).toBe(1); // only slice 0 is live
      const all = store.getSliceRegions();
      expect(all.length).toBe(3); // every slice, for save
      expect(all.filter((r) => r.z === 0).length).toBe(1);
      expect(all.filter((r) => r.z === 2).length).toBe(2);
    });

    it('setDisplaySlice swaps the live set and preserves edits on the previous slice', () => {
      store.enterStackMode(new Map<number, Region[]>([[0, [rectRegion(0, 0, 5, 5)]]]), 0);

      // Edit slice 0: add a region, then scrub to slice 2 and draw there.
      store.addRegion(rectRegion(1, 1, 5, 5)); // slice 0 now has 2
      store.setDisplaySlice(2);
      expect(store.getRegions().length).toBe(0); // fresh slice
      const idOnTwo = store.addRegion(rectRegion(2, 2, 5, 5)); // z tagged 2
      expect(store.getRegions().find((r) => r.id === idOnTwo)!.z).toBe(2);

      // Back to slice 0 — the two regions are still there (edits preserved).
      store.setDisplaySlice(0);
      expect(store.getRegions().length).toBe(2);

      // getSliceRegions sees both slices (2 + 1) with correct z tags.
      const all = store.getSliceRegions();
      expect(all.length).toBe(3);
      expect(all.filter((r) => r.z === 0).length).toBe(2);
      expect(all.filter((r) => r.z === 2).length).toBe(1);
    });

    it('setDisplaySlice re-emits regionUpdate on a real slice change only', () => {
      store.enterStackMode(
        new Map<number, Region[]>([
          [0, []],
          [5, []],
        ]),
        0,
      );
      let emissions = 0;
      store.getRegionUpdateEvent().subscribe(() => emissions++);
      const before = emissions;
      store.setDisplaySlice(5);
      expect(emissions).toBe(before + 1);
      // Same slice again → no redundant emit.
      store.setDisplaySlice(5);
      expect(emissions).toBe(before + 1);
    });

    it('getStackSaveSlices returns slices with regions plus cleared-since-load slices (empty)', () => {
      const slices = new Map<number, Region[]>([
        [0, [rectRegion(0, 0, 5, 5)]],
        [1, [rectRegion(1, 1, 5, 5)]],
        [2, []],
      ]);
      store.enterStackMode(slices, 0, 'per-slice-file');

      // Draw on slice 2 (was empty), and clear slice 0 (was non-empty).
      store.setDisplaySlice(2);
      store.addRegion(rectRegion(2, 2, 5, 5));
      store.setDisplaySlice(0);
      store.setRegions([], undefined, true); // clear slice 0's regions

      const save = store.getStackSaveSlices();
      // Slice 0: loaded non-empty, now cleared → present, empty (overwrite/clear).
      expect(save.has(0)).toBe(true);
      expect(save.get(0)!.length).toBe(0);
      // Slice 1: untouched, still has its region.
      expect(save.get(1)!.length).toBe(1);
      // Slice 2: newly drawn → present with its region, tagged z=2.
      expect(save.get(2)!.length).toBe(1);
      expect(save.get(2)![0].z).toBe(2);
    });

    it('getStackSaveSlices is empty outside stack mode', () => {
      store.addRegion(rectRegion(0, 0, 5, 5));
      expect(store.getStackSaveSlices().size).toBe(0);
    });

    it('records the stack save layout (combined by default, per-slice-file when asked)', () => {
      store.enterStackMode(new Map<number, Region[]>([[0, []]]), 0);
      expect(store.getStackSaveLayout()).toBe('combined');

      store.enterStackMode(new Map<number, Region[]>([[0, []]]), 0, 'per-slice-file');
      expect(store.getStackSaveLayout()).toBe('per-slice-file');
    });

    it('exitStackMode resets to single-plane behaviour', () => {
      store.enterStackMode(
        new Map<number, Region[]>([
          [0, [rectRegion(0, 0, 5, 5)]],
          [1, [rectRegion(1, 1, 5, 5)]],
        ]),
        0,
      );
      expect(store.isStackMode()).toBe(true);
      store.exitStackMode();
      expect(store.isStackMode()).toBe(false);
      expect(store.getDisplaySlice()).toBe(0);
      // Live set is whatever slice was current (slice 0); getSliceRegions no
      // longer flattens other slices.
      expect(store.getSliceRegions().length).toBe(store.getRegions().length);
    });

    // Characterization (§6 RegionStore split): pins the scope cache's coupling
    // to history, selection and the per-image cache before it moves.
    it('the undo history goes on across slices, telling which slice a step changed', () => {
      const labels = () => store.getSliceRegions().map((r) => `${r.z}:${r.name}`);
      store.enterStackMode(new Map<number, Region[]>([[0, [rectRegion(0, 0, 5, 5)]]]), 0);
      const start = labels();
      store.addRegion(rectRegion(1, 1, 5, 5));
      expect(store.getSelectedShapeIndices()).toEqual([1]);
      const first = labels();
      store.setDisplaySlice(3); // within the history's coalescing window: still two steps
      expect(store.getSelectedShapeIndices()).toEqual([]);
      store.addRegion(rectRegion(2, 2, 5, 5));
      const second = labels();

      store.undo();
      expect(labels()).toEqual(first);
      expect(store.getRegions()).toEqual([]);
      expect(store.getRestoredSlice()).toBeNull(); // on the slice shown
      store.undo();
      expect(labels()).toEqual(start);
      expect(store.getRestoredSlice()).toBe(0); // on another one
      store.redo();
      expect(labels()).toEqual(first);
      expect(store.getRestoredSlice()).toBe(0);
      store.redo();
      expect(labels()).toEqual(second);
      expect(store.getRestoredSlice()).toBeNull();
    });

    it('setStackRegions replaces every slice as one undo step, on the slice shown', () => {
      store.enterStackMode(new Map<number, Region[]>([[0, [rectRegion(0, 0, 5, 5)]]]), 1, 'per-slice-file');
      store.addRegion(rectRegion(1, 1, 5, 5));
      const before = store.getSliceRegions();
      store.setStackRegions(
        new Map([
          [1, [rectRegion(9, 9, 5, 5)]],
          [2, [rectRegion(8, 8, 5, 5)]],
        ]),
      );
      expect(store.getSliceRegions().map((r) => r.z)).toEqual([1, 2]);
      expect(store.getRegions()).toHaveLength(1);
      expect(store.getDisplaySlice()).toBe(1);
      expect(store.getStackSaveLayout()).toBe('per-slice-file');
      const after = store.getSliceRegions();
      store.addRegion(rectRegion(3, 3, 5, 5)); // right after: a step of its own
      store.undo();
      expect(store.getSliceRegions()).toEqual(after);
      store.undo();
      expect(store.getSliceRegions()).toEqual(before);
    });

    it('enterStackMode resets the undo history and clears the selection', () => {
      store.addRegion(rectRegion(1, 1, 5, 5));
      expect(store.canUndo()).toBe(true);
      store.enterStackMode(new Map<number, Region[]>([[0, [rectRegion(0, 0, 5, 5)]]]), 0);
      expect(store.canUndo()).toBe(false);
      expect(store.getSelectedShapeIndices()).toEqual([]);
    });

    it('setDisplaySlice to the current slice keeps history and selection', () => {
      store.enterStackMode(new Map<number, Region[]>([[0, []]]), 0);
      store.addRegion(rectRegion(1, 1, 5, 5));
      store.setDisplaySlice(0);
      expect(store.canUndo()).toBe(true);
      expect(store.getSelectedShapeIndices()).toEqual([0]);
    });

    it('enterStackMode tags imported regions with their slice and mints ids', () => {
      const a = rectRegion(0, 0, 5, 5);
      store.enterStackMode(new Map<number, Region[]>([[3, [a]]]), 3);
      const [live] = store.getRegions();
      expect(live.z).toBe(3);
      expect(live.id).toEqual(expect.any(Number));
      expect(live.name).toBe(`shape${live.id}`);
    });

    it('an image switch ends stack mode; the outgoing live slice is cached under the old image', () => {
      store.setActiveImage(imageInfo('a.tif'));
      store.enterStackMode(
        new Map<number, Region[]>([
          [0, [rectRegion(0, 0, 5, 5)]],
          [1, []],
        ]),
        0,
      );
      store.setActiveImage(imageInfo('b.tif'));
      expect(store.isStackMode()).toBe(false);
      expect(store.getRegions()).toEqual([]);
      store.setActiveImage(imageInfo('a.tif'));
      // Only the live slice was cached for the image (the loader re-enters stack mode).
      expect(store.getRegions().length).toBe(1);
    });

    it('getSliceRegions does not change the stored instances it tags', () => {
      store.enterStackMode(new Map<number, Region[]>([[0, [rectRegion(0, 0, 5, 5)]]]), 0);
      const live = store.getRegions()[0];
      const before = live.z;
      store.getSliceRegions();
      expect(live.z).toBe(before);
    });
  });

  describe('classVolumes', () => {
    it("sums a class's area over the slices, following the regions", async () => {
      const a = Object.assign(rectRegion(0, 0, 10, 10), { label: 'A' });
      const b = Object.assign(rectRegion(20, 0, 5, 4), { label: 'A' });
      const c = Object.assign(rectRegion(0, 0, 3, 3), { label: 'B' });
      store.setRegions([a, b, c], false, true);
      const first = await store.classVolumes(['A', 'B', 'C']);
      expect(Object.fromEntries(first)).toEqual({ A: 120, B: 9, C: 0 });

      store.setRegions([Object.assign(rectRegion(0, 0, 2, 2), { label: 'A' })], false, true);
      expect((await store.classVolumes(['A'])).get('A')).toBe(4);
    });
  });

  describe('hidden classes', () => {
    it('hides a class: its regions redraw hidden and drop out of the selection; showing restores', () => {
      const a = Object.assign(rectRegion(0, 0, 10, 10), { label: 'A' });
      const b = Object.assign(rectRegion(20, 0, 5, 4), { label: 'B' });
      store.setRegions([a, b], false, true);
      store.setSelectedShapeIndices([0, 1]);
      const updates: unknown[] = [];
      store.getRegionUpdateEvent().subscribe((r) => updates.push(r));

      store.setClassesHidden(['A'], true);
      expect(store.isClassHidden('A')).toBe(true);
      expect(store.isClassHidden('B')).toBe(false);
      expect(store.isClassHidden(undefined)).toBe(false);
      expect([...store.getHiddenClasses()]).toEqual(['A']);
      expect(store.getSelectedShapeIndices()).toEqual([1]);
      expect(updates).toHaveLength(1);
      // The regions stay in the set.
      expect(store.getRegions()).toHaveLength(2);

      // No change, no redraw.
      store.setClassesHidden(['A'], true);
      expect(updates).toHaveLength(1);

      store.setClassesHidden(['A'], false);
      expect(store.isClassHidden('A')).toBe(false);
      expect(updates).toHaveLength(2);
    });
  });
});
