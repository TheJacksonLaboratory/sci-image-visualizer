import { Injectable } from '@angular/core';
import type { PresetSet } from '../models/class-preset';
import { BehaviorSubject, Observable, Subject, combineLatest } from 'rxjs';
import { distinctUntilChanged, map } from 'rxjs/operators';

import { IImageInfo } from '../contracts/image.contract';
import { Region, Rectangle, Polygon, MultiPolygon, hydrateBounds } from '../models/region';
import type { ClipRect } from '../geometry/clip-to-rect';
import {
  GeoJsonFeature,
  downloadGeoJson,
  featureFromRegion,
  regionFromGeoJsonFeature,
  regionsFromGeoJson,
  regionsToGeoJson,
} from '../models/region-geojson';
import { VisualizerStore } from './visualizer-store.service';
import { IRegionStore, RegionPolygons, RegionPolygonsOptions } from '../contracts/visualizer.contract';
import { IRegionEditApi, IRegionSourceApi } from '../contracts/region-store.contract';
import { applyPresetColors, colorForLabel, presetKey } from './class-color.util';
import {
  clipBoundsToRect,
  cloneBounds,
  makePolygon,
  rectToRing,
  regionPolygons,
  regionPolylines,
  replaceBounds,
} from '../models/polygon-factory';
import type { Mesh } from 'napari-js/geometry';
import { SliceOutlines, outlinesArea } from '../geometry/reconstruct';
import { reconstructInWorker } from '../region-source/worker-region-source';
import * as edit from '../models/polygon-edit';
import { regionsEqual, withRegionPatch, withRegionZ } from '../models/region-clone';
import { RegionHistory } from './region-history';
import { RegionSelection } from './region-selection';
import { RegionScopeCache, StackSaveLayout } from './region-scope-cache';
import { RegionSourceOpener, RegionSourceScope, RegionSourceSlices } from './region-source-scope';
import type { RegionSource, RegionSourceView } from '../region-source/region-source';
import type { RegionIndexPage, RegionIndexQuery, RegionSourceStyle } from '../region-source/region-tiles';
import { DEFAULT_REGION_STYLE, RegionStyle } from '../region-overlay/region-style';

/** Selecting classes takes at most this many region-source features into the regions. */
export const SELECT_CLASSES_LIMIT = 5000;
/** A region source's outlines on a slice, each ring's and line's class with it when read for all. */
type LabelledOutlines = SliceOutlines & { ringLabels?: string[]; lineLabels?: string[] };

/** Class sets whose region-source outlines are kept for rebuilding their surfaces. */
const SOURCE_OUTLINE_CACHE_SIZE = 8;
/** Classes whose region-source part of the volume is kept (see RegionStore.classVolumes). */
const SOURCE_VOLUME_CACHE_SIZE = 64;

/** A slice's rings, each with its feature (see SliceOutlines.ringGroups), and its lines. */
interface SliceParts {
  rings: ArrayLike<number>[];
  ringGroups: number[];
  lines: ArrayLike<number>[];
}

/**
 * Feature ids unique across outlines read from several places: each call gives one part's
 * renumbering of its own ids (a part without them is one feature).
 */
function featureIds(): () => (own: number | undefined) => number {
  let next = 0;
  return () => {
    const ids = new Map<number | undefined, number>();
    return (own) => {
      let id = ids.get(own);
      if (id === undefined) ids.set(own, (id = next++));
      return id;
    };
  };
}

/** A slice's parts as outlines. */
function sliceOutlines(z: number, s: SliceParts): SliceOutlines {
  return {
    z,
    rings: s.rings,
    ...(s.rings.length ? { ringGroups: s.ringGroups } : {}),
    ...(s.lines.length ? { lines: s.lines } : {}),
  };
}

/**
 * Outlines by slice merged into one entry per slice (rings, then lines), in slice order, each
 * part's features apart from the others' (they fill as their union).
 */
function mergeOutlines(parts: readonly SliceOutlines[]): SliceOutlines[] {
  const byZ = new Map<number, SliceParts>();
  const nextPart = featureIds();
  for (const part of parts) {
    if (!part.rings.length && !part.lines?.length) continue;
    let slice = byZ.get(part.z);
    if (!slice) byZ.set(part.z, (slice = { rings: [], ringGroups: [], lines: [] }));
    const id = nextPart();
    part.rings.forEach((r, i) => {
      slice.rings.push(r);
      slice.ringGroups.push(id(part.ringGroups?.[i]));
    });
    slice.lines.push(...(part.lines ?? []));
  }
  return Array.from(byZ, ([z, s]) => sliceOutlines(z, s)).sort((a, b) => a.z - b.z);
}

/** The region sources' part of a class's volume: its area on each slice, with the outlines. */
interface SourceVolume {
  slices: ReadonlyMap<number, { area: number; outlines: SliceOutlines }>;
}

/** One undo step: the region set and, for a slice with a region source, what was taken from it. */
interface RegionSnapshot {
  regions: Region[];
  taken: ReadonlySet<string>;
  /** On a stack, every slice's: a step can change any of them, and be undone from another one. */
  stack?: {
    /** The slice `regions` and `taken` above are of. */
    slice: number;
    slices: ReadonlyMap<number, Region[]>;
    taken: ReadonlyMap<number, ReadonlySet<string>>;
    /** The sources `taken` is from: another one's ids mean nothing to it. */
    sources: number;
  };
  /** The class list, for a step that changed it (see {@link RegionStore.recordClassStep}). */
  presets?: PresetSet;
}

/**
 * Backend-neutral region store — the single source of truth for region state.
 *
 * Holds the neutral {@link Region} model (never a backend's own shape
 * representation), keyed per image so regions persist as the user switches
 * files and survive a Plotly⇄OpenSeadragon backend switch (both backends read
 * and write *this* store, so no migration is needed). Backends own *rendering*
 * and react to {@link getRegionUpdateEvent}; this service owns *state* and the
 * editing operations.
 *
 * Implements:
 *  - {@link IRegionStore} — the cross-backend CRUD/selection/colour contract
 *    every consumer (Region Editor, segmentation, etc.) already uses.
 *  - {@link IRegionEditApi} — Region-native geometry edits (move/resize, and
 *    add/delete/move vertex) the OSD overlay drives.
 *
 * Copy-on-write (review RT-13): no operation changes a stored {@link Region}
 * (or the regions array) in place. An edit builds a replacement — the geometry
 * through the pure `models/polygon-edit` functions — and swaps it in, so the
 * undo history ({@link RegionHistory}) can keep shallow snapshots that share
 * every untouched region instead of deep-cloning the whole set per step.
 * Callers must follow the same rule with the instances {@link getRegions}
 * returns: treat them as read-only, and commit a changed copy.
 *
 * Classification colours live in {@link VisualizerStore} (shared by both
 * backends); GeoJSON import/export is `models/region-geojson`. All coordinates
 * are image pixels.
 */
@Injectable({ providedIn: 'root' })
export class RegionStore implements IRegionStore, IRegionEditApi, IRegionSourceApi {
  private static readonly UNDO_LIMIT = 10;
  private static readonly UNDO_COALESCE_MS = 250;

  /** The current image's regions — the live, edited array. */
  private regions: Region[] = [];

  /**
   * Undo/redo history (jit-ui#85): up to {@link UNDO_LIMIT} snapshots of the
   * region set, each taken just *before* a region-editing action; continuous
   * gestures and rapid commits coalesce (see {@link RegionHistory}). Snapshots
   * are shallow — the regions array as it was — which is safe because nothing
   * here mutates a region or an array in place (RT-13). History never crosses an
   * image load/switch — {@link resetUndoHistory} clears it.
   */
  private readonly history = new RegionHistory<RegionSnapshot>(
    RegionStore.UNDO_LIMIT,
    RegionStore.UNDO_COALESCE_MS,
  );

  /** Monotonic id source — ids never repeat within the service lifetime, so
   *  selection stays correct across delete/add cycles even when names collide. */
  private nextId = 1;

  private showShapeLabel = false;
  private shapeColor = '#00FFFF';
  private fillColor = '#ff00ff';
  private isRegionSavedOn = true;

  /**
   * Per-image cache and, for z-stacks, per-slice regions (jit-ui#93). In stack
   * mode the live `regions` array holds ONE slice — the display slice — so the
   * overlays, the selection projection and the Regions table work unchanged
   * (they all read {@link getRegions}); {@link setDisplaySlice} swaps the live
   * set on scrub and {@link getSliceRegions} flattens every slice (each tagged
   * with its zero-based {@link Region.z}) for save/export. Off by default, so
   * single-plane images are unaffected.
   */
  private readonly scope = new RegionScopeCache();

  /** Selection by region *id* (stable across edits), projected to array
   *  indices on the IRegionStore boundary. */
  private readonly selection = new RegionSelection();
  private readonly regionUpdate$ = new Subject<Region[]>();
  /** Non-coalesced sibling of regionUpdate$: fires on every change even during a
   *  batched drag, so live consumers (intensity inset) update per frame. */
  private readonly regionLiveEdit$ = new Subject<Region[]>();
  /** See {@link getRegionSetReplaced$}. */
  private readonly regionSetReplaced$ = new Subject<void>();

  /** Emit coalescing for live drags (see IRegionEditApi.beginBatch). */
  private batchDepth = 0;
  private pendingEmit = false;

  /**
   * Large region sets held as tiled region sources rather than as regions (see
   * {@link attachRegionSource}): per image and slice, with the ids taken out of each.
   */
  private readonly sources = new RegionSourceScope();
  private readonly sourceView$ = new BehaviorSubject<RegionSourceView | null>(null);
  /** Whether the overlays draw the source (see setRegionSourceDrawn). */
  private readonly sourceDrawn$ = new BehaviorSubject<boolean>(true);
  /** The region look the user chose (overrides the source's hint), field by field. */
  private userStyle: Partial<RegionStyle> = {};
  /** The current source's style hint. */
  private hintStyle: RegionSourceStyle | undefined;
  private readonly regionStyle$ = new BehaviorSubject<RegionStyle>(DEFAULT_REGION_STYLE);
  /** Bumped on every change of the slice's source, so a late open is dropped. */
  private sourceGeneration = 0;
  /** The source last published as the view: a source shown again does not turn the labels back on. */
  private shownSource: RegionSource | null = null;
  /** Bumped when a region source is attached or dropped: what is read from the sources is stale. */
  private sourcesVersion = 0;

  /**
   * The region sources' part of {@link classVolumes}, by class and what the sources hold (see
   * {@link sourceStateKey}): an edit of the regions leaves it, so the volumes of a slice being drawn
   * on cost no source reads.
   */
  private readonly sourceVolumeCache = new Map<string, Promise<SourceVolume>>();
  /** The region sources' outlines of the class sets reconstructed last (see {@link sourceOutlines}). */
  private readonly sourceOutlineCache = new Map<string, Promise<LabelledOutlines[]>>();

  /** The classes hidden from view (names as given); every class is shown at first. */
  private readonly hiddenClasses$ = new BehaviorSubject<ReadonlySet<string>>(new Set());
  /** {@link hiddenClasses$} by {@link presetKey}, as a region's label is matched. */
  private hiddenKeys: ReadonlySet<string> = new Set();

  constructor(private store: VisualizerStore) {
    // A class colour change recolours the source's features as it recolours regions.
    this.store.getPresetSet$().subscribe(() => {
      const view = this.sourceView$.value;
      if (view) this.sourceView$.next({ ...view });
    });
  }

  // ── IRegionStore: CRUD ─────────────────────────────────────────────────

  /**
   * Replace (or, with `append`, add to) the current image's regions. Mints ids
   * and default names, applies stored classification colours, and emits. When
   * `isRegionSaveOn` is false the regions are shown transiently (emitted) but
   * not stored — mirrors the previous Plotly behaviour.
   */
  setRegions(
    regions: Region[],
    showRegionLabel?: boolean,
    isRegionSaveOn?: boolean,
    fillColor?: string,
    append: boolean = false,
  ): void {
    if (showRegionLabel === undefined) showRegionLabel = this.showShapeLabel;
    if (isRegionSaveOn === undefined) isRegionSaveOn = this.isRegionSavedOn;
    if (fillColor === undefined) fillColor = this.fillColor;

    regions = this.admit(regions);

    this.isRegionSavedOn = isRegionSaveOn;
    if (isRegionSaveOn) {
      this.recordUndoSnapshot();
      if (this.showShapeLabel !== showRegionLabel) {
        this.showShapeLabel = showRegionLabel;
        this.republishView();
      }
      this.fillColor = fillColor;
      if (append) {
        // Reject by id collision (already tracked) or geometry equality (same
        // coordinates) — the find button can push the same region repeatedly.
        const added = regions.filter(
          (r) => !this.regions.some((existing) => existing.id === r.id || regionsEqual(existing, r)),
        );
        this.regions = this.regions.concat(added);
      } else {
        this.regions = regions.slice();
      }
      this.syncCache();
      this.emitSelection();
      this.emit();
    } else {
      // Transient display only — don't touch stored state.
      this.regionUpdate$.next(regions.slice());
    }
  }

  /**
   * The canonical accessor: the current image's regions. A fresh array, but the
   * instances are the stored ones, shared with the undo history: treat them as
   * read-only and change a region through the store's operations (or by
   * committing a copy). Typed `Region[]` rather than
   * `ReadonlyArray<Readonly<Region>>` because the IRegionStore contract and the
   * backends still take a mutable array.
   */
  getRegions(): Region[] {
    return this.regions.slice();
  }

  // ── Per-slice regions for z-stacks (jit-ui#93) ─────────────────────────

  /** True while a z-stack is loaded and the store holds regions per slice. */
  isStackMode(): boolean {
    return this.scope.stackMode;
  }

  /** The current display slice (zero-based). */
  getDisplaySlice(): number {
    return this.scope.displaySlice;
  }

  /** How the current stack persists to disk (jit-ui#93): `combined` = one
   *  z-indexed geojson (single-file z-stack); `per-slice-file` = one geojson per
   *  slice-file (folder stack). Meaningless outside stack mode. */
  getStackSaveLayout(): StackSaveLayout {
    return this.scope.saveLayout;
  }

  /**
   * Enter per-slice stack mode. `slices` maps each zero-based slice index to
   * the regions imported for that slice; the store makes `initialZ`'s slice the
   * live set, so the overlays / selection / Regions table are unchanged (they
   * still read {@link getRegions}). Freshly-created regions are tagged with the
   * current slice so they persist on it, and {@link getSliceRegions} returns
   * every slice for save/export. Ids/names/classification colours are minted
   * exactly as {@link setRegions} does.
   */
  enterStackMode(slices: Map<number, Region[]>, initialZ = 0, saveLayout: StackSaveLayout = 'combined'): void {
    const admitted = new Map<number, Region[]>();
    for (const [z, regs] of slices) admitted.set(z, this.normalizeSlice(regs || [], z));
    this.regions = this.scope.enterStack(admitted, initialZ, saveLayout);
    this.selection.replace([]);
    this.syncCache();
    this.resetUndoHistory();
    this.emitSelection();
    this.emit();
    this.refreshSourceView();
  }

  /** Leave stack mode (single-plane image, or the stack was closed). */
  exitStackMode(): void {
    this.scope.exitStack();
    this.refreshSourceView();
  }

  /** The live-set swap of {@link setDisplaySlice}. */
  private showSlice(z: number): void {
    const next = this.scope.showSlice(z, this.regions);
    if (!next) return;
    this.regions = next;
    this.selection.replace([]);
    this.syncCache();
    // An edit on this slice is a step of its own, however soon after one on the last.
    this.history.closeStep();
    this.emitSelection();
    this.emit();
    this.refreshSourceView();
  }

  /**
   * Show a different slice: capture the current slice's (possibly edited)
   * regions back into the per-slice store, then load the target slice's regions
   * as the live set and emit. The undo history goes on across slices. Outside stack mode
   * this only records the requested slice index (a no-op otherwise: single-plane
   * regions stay on the default plane — addRegion tags Region.z only in stack
   * mode, so the recorded index is unused until a stack is entered). (jit-ui#93)
   * Either way {@link getRegionSetReplaced$} emits: the slice on screen changed
   * under any in-progress tool work.
   */
  setDisplaySlice(z: number): void {
    this.showSlice(z);
    this.regionSetReplaced$.next();
  }

  /**
   * Every slice's regions for save/export, each tagged with its zero-based
   * slice index in {@link Region.z}. Captures the current slice's live edits
   * first. Returns the flat single-plane set when not in stack mode. (jit-ui#93)
   */
  getSliceRegions(): Region[] {
    return this.scope.sliceRegions(this.regions);
  }

  /**
   * Slices to write on a per-slice-file save (folder stack, jit-ui#93): every
   * slice that currently has regions, PLUS slices that were loaded non-empty but
   * are now empty (so their file is re-written empty, clearing a slice whose
   * regions the user deleted). Each returned region is tagged with its z, and
   * the current live slice is captured first. Empty outside stack mode.
   */
  getStackSaveSlices(): Map<number, Region[]> {
    const slices = this.scope.stackSaveSlices(this.regions);
    // A slice whose region source lost features (taken, deleted) is re-written too, and so is one
    // whose source was imported: it is on no file yet.
    const image = this.scope.activeImage;
    const changed = [
      ...new Set([...this.sources.slicesWithTaken(image), ...this.sources.importedSlices(image)]),
    ].filter((z) => !slices.has(z));
    if (!changed.length) return slices;
    for (const z of changed) slices.set(z, []);
    return new Map(Array.from(slices).sort((a, b) => a[0] - b[0]));
  }

  /** Mint ids/names + apply classification colours + tag the slice index, as
   *  {@link setRegions} does, for regions entering the per-slice store. */
  private normalizeSlice(regions: Region[], z: number): Region[] {
    // A fresh (imported) region is tagged in place; a stored one is copied.
    return this.admit(regions.map((r) => (r.id == null ? Object.assign(r, { z }) : withRegionZ(r, z))));
  }

  /**
   * Regions entering the store: mint ids and default names, hydrate JSON bounds
   * into class instances — everything downstream (rendering, geometry de-dup,
   * moveRegion, GeoJSON export) discriminates them with `instanceof`
   * (jit-ui#124) — and apply classification colours. A region that is new to
   * the store (no id yet) is completed in place; one that already has an id may
   * be a stored instance shared with the undo history, so it is copied if it
   * changes.
   */
  private admit(regions: Region[]): Region[] {
    const fresh = new Set<Region>();
    const admitted = regions.map((region) => {
      if (region.id == null) {
        region.id = this.nextId++;
        if (region.name == null) region.name = `shape${region.id}`;
        region.bounds = hydrateBounds(region.bounds);
        fresh.add(region);
        return region;
      }
      const bounds = hydrateBounds(region.bounds);
      return region.name == null || bounds !== region.bounds
        ? withRegionPatch(region, { name: region.name ?? `shape${region.id}`, bounds })
        : region;
    });
    return this.withClassificationColors(admitted, (r) => fresh.has(r));
  }

  /**
   * Closed polygons projected for image-processing consumers (segmentation,
   * crop requests, trace builders), straight from each region's bounds: a
   * rectangle's corners, a polygon with its holes (a bézier as its curve), one
   * polygon per part of a multi-polygon. Open polylines are annotation-only and
   * excluded. Coordinates are rounded to whole pixels.
   *
   * With `{ byRegion: true }`, each region with its own polygons (an open polyline with none), in
   * region order: the class of every polygon is known without matching the flat list back.
   */
  getRegionPolygons(): Polygon[];
  getRegionPolygons(options: RegionPolygonsOptions): RegionPolygons[];
  getRegionPolygons(options?: RegionPolygonsOptions): Polygon[] | RegionPolygons[] {
    if (options?.byRegion) return this.regions.map((region) => ({ region, polygons: regionPolygons(region) }));
    return this.regions.flatMap((region) => regionPolygons(region));
  }

  getRegionUpdateEvent(): Observable<any[]> {
    return this.regionUpdate$.asObservable();
  }

  /** Live (non-coalesced) region-change stream — fires per frame during a drag.
   *  Used by the intensity-profile inset so it tracks line ROIs live. */
  getRegionLiveEdit$(): Observable<Region[]> {
    return this.regionLiveEdit$.asObservable();
  }

  /**
   * Emits after every {@link undo}, {@link redo} and {@link setDisplaySlice} call
   * (even one that changed nothing): the region set was replaced under whatever
   * a canvas tool was building on (a brush stroke, a SAM point prompt), so the
   * backends reset their canvas tools on it. Not emitted for ordinary edits —
   * a tool's own commit must not reset it.
   */
  getRegionSetReplaced$(): Observable<void> {
    return this.regionSetReplaced$.asObservable();
  }

  // ── IRegionStore: selection ────────────────────────────────────────────

  /** Select regions by array index (or [] to clear). Stored internally by id
   *  so the selection survives subsequent edits/reorders. */
  setSelectedShapeIndices(indices: number[]): void {
    this.selection.selectIndices(indices, this.regions);
  }

  /** Select a single region by identity (id). Backends call this from their
   *  `selectRegion()`; the OSD overlay + region editor highlight off the
   *  resulting selection emit. No-op if the region isn't in the store. */
  selectRegion(region: Region): void {
    if (region?.id == null || this.indexOfId(region.id) < 0) return;
    this.selection.replace([region.id]);
    this.emitSelection();
  }

  getSelectedShapeIndices$(): Observable<number[]> {
    return this.selection.indices$;
  }

  /** Synchronous current selection (array indices) — for callers that need to
   *  read the selection without subscribing. */
  getSelectedShapeIndices(): number[] {
    return this.selection.indices;
  }

  /** The selected regions' ids (what the canvas tools read: the brush extends only a selected region). */
  getSelectedRegionIds(): number[] {
    return [...this.selection.ids];
  }

  /** Delete the currently selected regions and clear the selection. */
  deleteActiveShape(): void {
    if (this.selection.ids.length === 0) return;
    this.recordUndoSnapshot();
    const ids = new Set(this.selection.ids);
    this.regions = this.regions.filter((r) => !ids.has(r.id));
    this.selection.replace([]);
    this.syncCache();
    this.emitSelection();
    this.emit();
  }

  // ── IRegionStore: colours / labels ─────────────────────────────────────

  getShowShapeLabel(): boolean {
    return this.showShapeLabel;
  }
  getShapeColor(): string {
    return this.shapeColor;
  }
  getFillColor(): string {
    return this.fillColor;
  }

  /** Show or hide region labels (not on the contract; specs drive it directly).
   *  @deprecated Nothing in the library calls it; will be removed next minor. */
  setShowShapeLabel(show: boolean): void {
    this.showShapeLabel = show;
    this.republishView();
  }

  getClassificationColors(): Map<string, string> {
    return this.store.getClassificationColors();
  }
  setClassificationColor(label: string, color: string): void {
    this.store.setClassificationColor(label, color);
  }

  // ── IRegionStore: undo / redo (jit-ui#85) ──────────────────────────────

  /** Emits whether an undo step is currently available — drives the toolbar
   *  Undo button's enabled state (greyed out when false). */
  getCanUndo$(): Observable<boolean> {
    return this.history.canUndo$;
  }

  /** Emits whether a redo step is currently available — drives the toolbar
   *  Redo button's enabled state. */
  getCanRedo$(): Observable<boolean> {
    return this.history.canRedo$;
  }

  /** Synchronous read of {@link getCanUndo$} — true when at least one region
   *  action can be undone. */
  canUndo(): boolean {
    return this.history.canUndo();
  }

  /** Synchronous read of {@link getCanRedo$} — true when an undone action can
   *  be re-applied. */
  canRedo(): boolean {
    return this.history.canRedo();
  }

  /**
   * Undo the most recent region action, restoring the region set to its state
   * just before that action and pushing the current state onto the redo stack.
   * Up to {@link UNDO_LIMIT} steps are retained, so this can be called up to
   * {@link UNDO_LIMIT} times in a row before the history empties. No-op when
   * nothing is left to undo.
   */
  undo(): void {
    const snapshot = this.history.undo(this.snapshot(!!this.history.nextUndo?.presets));
    if (snapshot) this.restoreSnapshot(snapshot);
    this.regionSetReplaced$.next();
  }

  /**
   * Redo the action most recently undone, restoring the region set to the state
   * it had before that undo and pushing the current state back onto the undo
   * stack. No-op when there's nothing to redo (the redo stack is cleared by any
   * fresh region action).
   */
  redo(): void {
    const snapshot = this.history.redo(this.snapshot(!!this.history.nextRedo?.presets));
    if (snapshot) this.restoreSnapshot(snapshot);
    this.regionSetReplaced$.next();
  }

  /** Discard the undo/redo history (e.g. on image load/switch — history never
   *  crosses images). */
  resetUndoHistory(): void {
    this.history.reset();
  }

  /** Make `snapshot` the live region set and notify both backends. Shared by
   *  {@link undo} and {@link redo}; nothing records history while it runs. */
  private restoreSnapshot(snapshot: RegionSnapshot): void {
    this.history.restore(() => {
      if (snapshot.presets && snapshot.presets !== this.store.getPresetSet()) {
        this.store.setPresetSet(snapshot.presets);
      }
      if (snapshot.stack) this.restoreStack(snapshot, snapshot.stack);
      else {
        this.regions = snapshot.regions.slice();
        this.setTaken(snapshot.taken);
      }
      this.syncCache();
      // Drops any selected ids the restored set no longer contains.
      this.emitSelection();
    });
    // Notify the live + coalesced streams so whichever backend is on screen
    // re-renders from the restored store state.
    this.regionLiveEdit$.next(this.regions.slice());
    this.regionUpdate$.next(this.getRegions());
  }

  /**
   * Capture the pre-action region set into the bounded undo history. Called at
   * the top of every mutating operation, *before* it changes `regions`. The
   * snapshot is the array itself: every operation replaces `regions` (and any
   * region it edits) rather than changing them, so it never changes after this.
   */
  /** See {@link setDrawExtent}. */
  private drawExtent: ClipRect | null = null;

  private recordUndoSnapshot(): void {
    this.history.record(this.snapshot());
  }

  /** The state an undo step restores, with the class list when the step changes it. */
  private snapshot(withPresets = false): RegionSnapshot {
    const base: RegionSnapshot = { regions: this.regions, taken: this.currentTaken() };
    if (withPresets) base.presets = this.store.getPresetSet();
    if (!this.scope.stackMode && !this.sources.hasPlanesSource(this.scope.activeImage)) return base;
    return {
      ...base,
      stack: {
        slice: this.sourceSlice,
        slices: this.scope.slices(),
        taken: this.sources.takenBySlice(this.scope.activeImage),
        sources: this.sourcesVersion,
      },
    };
  }

  /** Put every slice back as in `snapshot`, whichever slice it was taken on or is shown now. */
  private restoreStack(snapshot: RegionSnapshot, stack: NonNullable<RegionSnapshot['stack']>): void {
    const shown = this.sourceSlice;
    const before = new Map(this.scope.slices()).set(shown, this.regions);
    const after = new Map(stack.slices).set(stack.slice, snapshot.regions);
    const changed = new Set(
      [...before.keys(), ...after.keys()].filter((z) => !sameItems(before.get(z), after.get(z))),
    );
    this.scope.replaceSlices(after);
    this.regions = (this.scope.stackMode ? (after.get(shown) ?? []) : snapshot.regions).slice();

    if (stack.sources === this.sourcesVersion) {
      const image = this.scope.activeImage;
      const taken = new Map(stack.taken).set(stack.slice, snapshot.taken);
      for (const z of new Set([...this.sources.slicesWithTaken(image), ...taken.keys()])) {
        const ids = taken.get(z) ?? new Set<string>();
        if (!sameItems([...ids], [...this.sources.taken(image, z)])) changed.add(z);
        if (z === shown) this.setTaken(ids);
        else this.sources.setTaken(image, z, ids);
      }
    }
    this.restoredSlice = changed.has(shown) ? null : nearest(changed, shown);
    if ([...changed].some((z) => z !== shown)) this.stackEdit++;
  }

  /** See {@link getRestoredSlice}. */
  private restoredSlice: number | null = null;

  /**
   * The slice (the nearest one) the last undo or redo changed when it changed nothing on the slice
   * shown, for a 2D view to show it; null when the slice shown changed, or no slice did.
   */
  getRestoredSlice(): number | null {
    return this.restoredSlice;
  }

  /**
   * Start a step that changes the class list too (a class deleted, recoloured, renamed), before the
   * change: undoing it brings the classes back with the regions. Changes in quick succession (a
   * colour being dragged) are one step.
   */
  recordClassStep(): void {
    // An earlier step without the class list must not absorb this one.
    if (!this.history.nextUndo?.presets) this.history.closeStep();
    this.history.record(this.snapshot(true));
  }

  /** Counts the edits that changed slices other than the one shown, undone or redone ones too. */
  private stackEdit = 0;

  getStackEdit(): number {
    return this.stackEdit;
  }

  /**
   * Replace every slice's regions as one undo step, on a stack (a segmentation's result through z,
   * say). The slice shown and how the stack saves stay; the selection is cleared.
   */
  setStackRegions(slices: ReadonlyMap<number, Region[]>): void {
    if (!this.scope.stackMode) return;
    const shown = this.sourceSlice;
    const admitted = new Map<number, Region[]>();
    for (const [z, regions] of slices) admitted.set(z, this.normalizeSlice(regions, z));
    this.history.closeStep(); // a run's result is a step of its own
    this.recordUndoSnapshot();
    this.history.closeStep(); // the next edit is not part of it
    this.stackEdit++;
    this.scope.replaceSlices(admitted);
    this.regions = (admitted.get(shown) ?? []).slice();
    this.selection.replace([]);
    this.syncCache();
    this.emitSelection();
    this.emit();
  }

  // ── IRegionStore: GeoJSON I/O (models/region-geojson) ──────────────────

  /** Parse GeoJSON into regions, remembering the class colours the file carries so they are
   *  kept for classes with no preset (see VisualizerStore.rememberImportedClassColors). */
  importRegions(geoJsonStr: string): Region[] {
    const regions = regionsFromGeoJson(geoJsonStr);
    const colors = new Map<string, string>();
    for (const r of regions) {
      if (r.label && r.color && !colors.has(r.label)) colors.set(r.label, r.color);
    }
    if (colors.size) this.store.rememberImportedClassColors(colors);
    return regions;
  }
  /** Download `regions` as GeoJSON, named after `fileName` (extension
   *  replaced by `.geojson`) or `rois.geojson` without one. */
  exportRegions(regions: Region[], fileName?: string): void {
    downloadGeoJson(regionsToGeoJson(regions), fileName);
  }
  getGeoJsonString(regions: Region[]): string {
    return regionsToGeoJson(regions);
  }

  // ── IRegionEditApi: structural edits ───────────────────────────────────

  addRegion(region: Region): number {
    return this.addRegionsAsOneStep([region])[0];
  }

  /**
   * The extent drawn regions are clipped to (level-0 image px), set from the plotted image, or
   * null where the view's coordinates are not the image's pixels (spatial omics, 3D) (#148).
   */
  setDrawExtent(extent: ClipRect | null): void {
    this.drawExtent = extent;
  }

  getDrawExtent(): ClipRect | null {
    return this.drawExtent;
  }

  /**
   * Add a region a drawing tool made, clipped to the {@link setDrawExtent | draw extent}: the
   * part on the image, one region per part when it leaves the image and comes back, nothing when
   * it is wholly off it (#148). One undo step; the new regions are selected. Their ids, [] when
   * none was on the image.
   */
  addDrawnRegion(region: Region): number[] {
    const parts = this.drawExtent ? clipBoundsToRect(region.bounds, this.drawExtent) : [region.bounds];
    if (!parts.length) return [];
    const regions = parts.map((bounds, i) => {
      // The first part is the caller's instance; the others copy its class, colour and file.
      const r = i === 0 ? region : Object.assign(new Region(), region, { id: undefined, name: undefined });
      r.bounds = bounds;
      return r;
    });
    return this.addRegionsAsOneStep(regions);
  }

  /** Add `regions` as one undo step, minting ids and names, and select them. */
  private addRegionsAsOneStep(regions: Region[]): number[] {
    this.recordUndoSnapshot();
    const stored = regions.map((region) => {
      if (region.id == null) region.id = this.nextId++;
      if (region.name == null) region.name = `shape${region.id}`;
      region.bounds = hydrateBounds(region.bounds); // jit-ui#124
      // A region drawn on a stack belongs to the slice currently displayed, so
      // it saves/reloads on that slice (jit-ui#93). No-op for single-plane images
      // (the display slice stays 0).
      if (this.scope.stackMode) region.z = this.scope.displaySlice;
      // The caller's instance becomes the stored one (completed in place).
      return this.withClassificationColors([region], () => true)[0];
    });
    this.regions = [...this.regions, ...stored];
    this.selection.replace(stored.map((r) => r.id));
    this.syncCache();
    this.emitSelection();
    this.emit();
    return stored.map((r) => r.id);
  }

  removeRegion(id: number): void {
    this.removeRegions([id]);
  }

  /**
   * Remove the regions with these ids, if present. With `{ recordUndo: false }`
   * no undo step is taken — for clearing transient shapes that were never the
   * user's work (the 3D view's screen-space lassos on an orbit, NAPARI-SVC-11).
   */
  removeRegions(ids: Iterable<number>, opts: { recordUndo?: boolean } = {}): void {
    const drop = new Set(ids);
    if (!this.regions.some((r) => drop.has(r.id))) return;
    if (opts.recordUndo !== false) this.recordUndoSnapshot();
    this.regions = this.regions.filter((r) => !drop.has(r.id));
    this.selection.retain((s) => !drop.has(s));
    this.syncCache();
    this.emitSelection();
    this.emit();
  }

  updateBounds(id: number, bounds: Rectangle | Polygon | MultiPolygon): void {
    const r = this.findById(id);
    if (!r) return;
    this.recordUndoSnapshot();
    // A copy, so the caller can keep using (and changing) the bounds it passed.
    this.replaceRegion(replaceBounds(r, cloneBounds(bounds)));
  }

  moveRegion(id: number, dx: number, dy: number): void {
    const r = this.findById(id);
    if (!r || !r.bounds) return;
    this.recordUndoSnapshot();
    // Every part (and its holes) moves together (jit-ui#85).
    this.replaceRegion(replaceBounds(r, edit.translateBounds(r.bounds, dx, dy)));
  }

  // ── IRegionEditApi: vertex edits (polygons only) ───────────────────────
  // Each one is a pure copy-on-write edit from models/polygon-edit; a null
  // result (out of range, would degenerate) records nothing and emits nothing.

  moveVertex(id: number, index: number, x: number, y: number): void {
    this.editPolygon(id, (p) => edit.moveVertex(p, index, x, y));
  }

  /** Move a vertex on a polygon's interior ring (hole) — jit-ui#85. */
  moveHoleVertex(id: number, holeIndex: number, index: number, x: number, y: number): void {
    this.editPolygon(id, (p) => edit.moveHoleVertex(p, holeIndex, index, x, y));
  }

  /** Insert a vertex on a polygon's interior ring (hole), after `segIndex`
   *  (the edge's start vertex). No-op for an out-of-range hole — jit-ui#85. */
  addHoleVertex(id: number, holeIndex: number, segIndex: number, x: number, y: number): void {
    this.editPolygon(id, (p) => edit.addHoleVertex(p, holeIndex, segIndex, x, y));
  }

  /** Delete the vertex at `index` on a polygon's interior ring (hole). Removing
   *  it below 3 vertices drops the whole hole (a ring with < 3 points bounds no
   *  area) — jit-ui#85. */
  deleteHoleVertex(id: number, holeIndex: number, index: number): void {
    this.editPolygon(id, (p) => edit.deleteHoleVertex(p, holeIndex, index));
  }

  addVertex(id: number, segIndex: number, x: number, y: number): void {
    this.editPolygon(id, (p) => edit.addVertex(p, segIndex, x, y));
  }

  deleteVertex(id: number, index: number): void {
    this.editPolygon(id, (p) => edit.deleteVertex(p, index));
  }

  setBezier(id: number, bezier: boolean): void {
    const r = this.findById(id);
    if (!r || !r.bounds) return;
    let next: Polygon | null = null;
    if (r.bounds instanceof Polygon) {
      next = edit.setBezier(r.bounds, bezier);
    } else if (r.bounds instanceof Rectangle && bezier) {
      // Smoothing a rectangle: convert it to a 4-anchor closed polygon first.
      const ring = rectToRing(r.bounds);
      next = edit.setBezier(makePolygon(ring.xs, ring.ys), true);
    }
    if (!next) return; // already in that state, or bezier=false on a rectangle
    this.recordUndoSnapshot();
    this.replaceRegion(replaceBounds(r, next));
  }

  /** Drag a bezier control point on a hole ring vertex (donut bezier editing). */
  moveHoleBezierHandle(
    id: number,
    holeIndex: number,
    index: number,
    side: 'in' | 'out',
    x: number,
    y: number,
  ): void {
    this.editPolygon(id, (p) => edit.moveHoleBezierHandle(p, holeIndex, index, side, x, y));
  }

  moveBezierHandle(id: number, index: number, side: 'in' | 'out', x: number, y: number): void {
    this.editPolygon(id, (p) => edit.moveBezierHandle(p, index, side, x, y));
  }

  /** Apply a copy-on-write polygon edit to region `id`: record, swap in, emit. */
  private editPolygon(id: number, apply: (p: Polygon) => Polygon | null): void {
    const r = this.findById(id);
    if (!r || !(r.bounds instanceof Polygon)) return;
    const next = apply(r.bounds);
    if (!next) return;
    this.recordUndoSnapshot();
    this.replaceRegion(replaceBounds(r, next));
  }

  /** Swap `next` in for the stored region with its id (a new array), then sync and emit. */
  private replaceRegion(next: Region): void {
    this.regions = this.regions.map((r) => (r.id === next.id ? next : r));
    this.syncCache();
    this.emit();
  }

  /** Coalesce `regionUpdate$` until the matching {@link endBatch} (live drags);
   *  the batch is also one undo gesture ({@link beginGesture}). */
  beginBatch(): void {
    this.batchDepth++;
    this.beginGesture();
  }
  endBatch(): void {
    if (this.batchDepth > 0) this.batchDepth--;
    this.endGesture();
    if (this.batchDepth === 0 && this.pendingEmit) {
      this.pendingEmit = false;
      this.regionUpdate$.next(this.getRegions());
    }
  }

  /**
   * Mark the start of one user gesture (e.g. a wand/brush mousedown): every
   * commit until the matching {@link endGesture} becomes a single undo step,
   * without delaying `regionUpdate$` (tools render through it while dragging).
   * Calls nest. A gesture never folds into an earlier timed burst.
   */
  beginGesture(): void {
    this.history.beginGesture();
  }

  /** End the gesture opened by {@link beginGesture}; the next commit starts a new step. */
  endGesture(): void {
    this.history.endGesture();
  }

  // ── Region sources: large region sets, tiled by level of detail ─────────

  /**
   * Hold a large region set as a tiled region source instead of as regions: the backends that
   * draw sources (OpenSeadragon, napari) draw its features at the detail the zoom shows, from
   * the tiles in view, and a feature joins the regions — exactly, as an ordinary editable
   * {@link Region} with its {@link Region.sourceId} — only when it is selected or edited
   * ({@link takeSourceFeatures}). Until then {@link getRegions} does not include it.
   *
   * `source` may be an opener, called the first time its slice is shown (and again if the
   * source was closed to save memory). `slices` says which slice of the current image it
   * serves: one (default: the slice shown; plane 0 of the source), or `'planes'`, every slice z
   * from plane z of a z-indexed source. Replaces the source those slices had.
   *
   * `imported` marks a source brought in over the image (an imported volume, folder or served set)
   * rather than the image's own regions: it is on no file yet, so a save writes its slices though
   * nothing was taken from it — `true` for a source of one slice, the slices its planes cover for a
   * `'planes'` source. The image's own sources are not marked: loading them changes nothing to save.
   */
  attachRegionSource(
    source: RegionSource | RegionSourceOpener,
    slices: RegionSourceSlices = { slice: this.sourceSlice },
    imported: boolean | readonly number[] = false,
  ): void {
    const image = this.scope.activeImage;
    if (!image) return;
    const open: RegionSourceOpener = typeof source === 'function' ? source : () => Promise.resolve(source);
    const importedSlices =
      imported === false ? [] : imported === true ? (slices === 'planes' ? [] : [slices.slice]) : imported;
    this.sources.attach(image, open, slices, importedSlices);
    this.sourcesVersion++;
    this.refreshSourceView();
  }

  /** Drop the current image's region sources (closing them) and what was taken from them. */
  detachRegionSources(): void {
    const image = this.scope.activeImage;
    if (!image) return;
    this.sources.detachImage(image);
    this.sourcesVersion++;
    this.refreshSourceView();
  }

  /**
   * Drop the slice's region source, for regions imported in place of the slice's (a small file
   * replacing a large one): a source of the slice's own is detached; a z-indexed source over every
   * slice has this slice's features taken out (as deleted). The other slices keep theirs.
   */
  async dropSliceRegionSource(): Promise<void> {
    const image = this.scope.activeImage;
    const slice = this.sourceSlice;
    if (!image || !this.sources.has(image, slice)) return;
    if (this.sources.hasOwnSource(image, slice)) {
      this.sources.detachSlice(image, slice);
      this.sourcesVersion++;
      this.refreshSourceView();
      return;
    }
    const generation = this.sourceGeneration;
    const binding = await this.sources.binding(image, slice);
    if (!binding || generation !== this.sourceGeneration) return;
    const all = await binding.source.getIndex(binding.plane, {
      offset: 0,
      limit: binding.source.info.featureCount,
    });
    if (generation !== this.sourceGeneration) return;
    this.setTaken(new Set([...this.currentTaken(), ...all.rows.map((r) => r.id)]));
  }

  /** Whether the slice shown has a region source. */
  hasRegionSource(): boolean {
    return this.sources.has(this.scope.activeImage, this.sourceSlice);
  }

  /** Whether the current image has any region source, over all its slices or a slice's own. */
  hasAnyRegionSource(): boolean {
    return this.sources.hasAny(this.scope.activeImage);
  }

  /**
   * The opener of the current image's source over all its slices, as attached (see
   * {@link attachRegionSource}), or null without one: tells whose source it still is.
   */
  getPlanesSourceOpener(): RegionSourceOpener | null {
    return this.sources.planesOpener(this.scope.activeImage);
  }

  /** The slice's region source as a source layer draws it; null without one (or until it opens). */
  getRegionSourceView(): RegionSourceView | null {
    return this.sourceView$.value;
  }

  /** {@link getRegionSourceView} and every change of it (slice, taken ids, class colours). */
  getRegionSourceView$(): Observable<RegionSourceView | null> {
    return this.sourceView$.asObservable();
  }

  /**
   * The source view the overlays draw: {@link getRegionSourceView$}, or null while the source is
   * drawn by another layer instead (see {@link setRegionSourceDrawn}). The Region Editor's list
   * and the source's other uses keep reading the source itself.
   */
  getDrawnRegionSourceView$(): Observable<RegionSourceView | null> {
    return combineLatest([this.sourceView$, this.sourceDrawn$.pipe(distinctUntilChanged())]).pipe(
      map(([view, drawn]) => (drawn ? view : null)),
    );
  }

  /**
   * Whether the overlays draw the region source (default), or leave it to another layer that draws
   * the same outlines (the 2D spatial view's cells, from a 3D segmentation's region set), so they
   * are not drawn twice. Only the drawing: the source stays attached, listed and editable.
   */
  setRegionSourceDrawn(drawn: boolean): void {
    if (drawn !== this.sourceDrawn$.value) this.sourceDrawn$.next(drawn);
  }

  /**
   * Take source features into the working set for editing: their exact geometry becomes
   * ordinary regions (minted, coloured and slice-tagged as any region entering the store) and
   * the source stops drawing them. Not an undo step of its own — undoing past it puts the
   * features back in the source. Resolves the region ids, in the order asked (a feature already
   * taken resolves to its region); [] when the slice changed meanwhile.
   */
  async takeSourceFeatures(ids: readonly string[]): Promise<number[]> {
    const view = this.sourceView$.value;
    if (!view || !ids.length) return [];
    const generation = this.sourceGeneration;
    const wanted = ids.filter((id) => !view.taken.has(id));
    const features = wanted.length ? await view.source.getFeatures(wanted) : [];
    if (generation !== this.sourceGeneration) return [];
    const taken = this.currentTaken();
    const fresh = features.filter((f) => !taken.has(f.id));
    if (fresh.length) {
      const regions = fresh.map((f) => {
        const region = regionFromGeoJsonFeature(f.feature as GeoJsonFeature, 0, f.id);
        if (this.scope.stackMode) region.z = this.scope.displaySlice;
        return region;
      });
      const admitted = this.admit(regions);
      // Fresh instances, completed in place: named after their new id like a drawn region.
      for (const r of admitted) r.name = `shape${r.id}`;
      this.regions = this.regions.concat(admitted);
      this.setTaken(new Set([...taken, ...fresh.map((f) => f.id)]));
      this.syncCache();
      this.emitSelection();
      this.emit();
    }
    const bySource = new Map(this.regions.filter((r) => r.sourceId !== undefined).map((r) => [r.sourceId, r.id]));
    return ids.map((id) => bySource.get(id)).filter((id): id is number => id !== undefined);
  }

  /** {@link takeSourceFeatures}, then select them (added to the selection with `additive`). */
  async selectSourceFeatures(ids: readonly string[], additive = false): Promise<number[]> {
    const taken = await this.takeSourceFeatures(ids);
    if (!taken.length) return taken;
    this.selection.replace(additive ? [...new Set([...this.selection.ids, ...taken])] : taken);
    this.emitSelection();
    return taken;
  }

  /**
   * Features per class still in the slice's region source (not taken); {} without one. With
   * `stack`, a z-stack's over every slice: its source's planes, or each slice's source added up.
   */
  async getRegionSourceClassCounts(stack = false): Promise<Record<string, number>> {
    const view = this.sourceView$.value;
    const image = this.scope.activeImage;
    if (!stack || !this.scope.stackMode) {
      return view ? view.source.getClassCounts(view.plane, Array.from(view.taken)) : {};
    }
    if (this.sources.hasPlanesSource(image)) {
      const binding = await this.sources.binding(image, this.sourceSlice);
      if (!binding) return {};
      try {
        return await binding.source.getClassCounts(null, this.sources.allTaken(image));
      } catch (err) {
        // A tile server that predates counting every plane: the slice's counts.
        console.warn('[regions] could not count the classes of every slice', err);
        return view ? view.source.getClassCounts(view.plane, Array.from(view.taken)) : {};
      }
    }
    const counts: Record<string, number> = {};
    for (const slice of this.sources.slicesWithSource(image)) {
      const binding = await this.sources.binding(image, slice);
      if (!binding) continue;
      const own = await binding.source.getClassCounts(binding.plane, Array.from(this.sources.taken(image, slice)));
      for (const [label, n] of Object.entries(own)) counts[label] = (counts[label] ?? 0) + n;
    }
    return counts;
  }

  /**
   * Select every region of these classes on the slice — the regions', and the region source's,
   * which are taken into the regions (at most {@link SELECT_CLASSES_LIMIT} of them). Added to the
   * selection with `additive`. The selection holds the classes too (see {@link getPickedClasses}).
   * Resolves the selected region ids.
   */
  async selectClasses(classes: readonly string[], additive = false): Promise<number[]> {
    const wanted = new Set(classes);
    const view = this.sourceView$.value;
    if (view && classes.length) {
      const page = await view.source.getIndex(view.plane, {
        offset: 0,
        limit: SELECT_CLASSES_LIMIT,
        classes,
        exclude: Array.from(view.taken),
      });
      if (page.rows.length) await this.takeSourceFeatures(page.rows.map((r) => r.id));
    }
    const ids = this.regions.filter((r) => !r.isProfile?.() && r.label && wanted.has(r.label)).map((r) => r.id);
    this.selection.replace(
      additive ? [...new Set([...this.selection.ids, ...ids])] : ids,
      additive ? [...new Set([...this.selection.classes, ...classes])] : classes,
    );
    this.emitSelection();
    return ids;
  }

  /**
   * The classes the selection was picked as by {@link selectClasses} (a class tree node with its
   * subclasses, a surface clicked in 3D); [] once anything else selected. Each is a volume through
   * the whole stack, whether or not it has a region on the slice.
   */
  getPickedClasses(): readonly string[] {
    return this.selection.classes;
  }

  getPickedClasses$(): Observable<readonly string[]> {
    return this.selection.classes$;
  }

  /**
   * Every slice's exact outlines of these classes, the region sources' and the regions' (as the
   * 3D reconstruction reads them at the stack's own resolution): what is inside their volume.
   */
  classSliceOutlines(classes: readonly string[]): Promise<SliceOutlines[]> {
    return this.classOutlines(classes, 0);
  }

  /**
   * The 3D reconstruction of each group of classes over every slice of the stack (an atlas
   * structure with its substructures, say): the outlines of the regions of those classes on every
   * slice — the region sources' and those drawn or taken — stacked and meshed in a worker. Meshes
   * are in image px (x, y) and slice indices (z). `pixelStep` is the in-plane voxel size (image
   * px); the outlines are read at the matching level of detail. A group with no outline gets an
   * empty mesh.
   */
  async reconstructClasses(
    groups: ReadonlyArray<{ key: string; classes: readonly string[] }>,
    pixelStep = 1,
  ): Promise<Array<{ key: string; mesh: Mesh }>> {
    const level = Math.max(0, Math.floor(Math.log2(Math.max(1, pixelStep))));
    const out: Array<{ key: string; mesh: Mesh }> = [];
    for (const group of groups) {
      const slices = await this.classOutlines(group.classes, level);
      out.push({ key: group.key, mesh: await reconstructInWorker(slices, { pixelStep }) });
    }
    return out;
  }

  /**
   * Each class's volume over the whole stack, in px² × slices: its outlines' area on every slice
   * (its features' union, see `outlinesArea`), one slice thick (Cavalieri's estimator), from the
   * exact outlines. Where a feature is, a region source's or a drawn or taken region, does not
   * change it: taking one leaves the volume as it was. The region sources' part is cached until
   * what they hold changes (a feature taken or deleted, another source); only the slices with
   * drawn or taken regions of the class are measured again.
   *
   * `weight` is how many slices thick each slice is (by its index): 1 for a stack's evenly spaced
   * slices, a plane's share of the depth for planes that are not (see `planeWeights`).
   */
  async classVolumes(
    classes: readonly string[],
    weight: (slice: number) => number = () => 1,
  ): Promise<Map<string, number>> {
    const state = this.sourceStateKey();
    const out = new Map<string, number>();
    await Promise.all(
      [...new Set(classes)].map(async (name) => {
        const source = await this.sourceVolume(state, name);
        let volume = 0;
        for (const [z, slice] of source.slices) volume += slice.area * weight(z);
        for (const regions of mergeOutlines(this.regionOutlines([name]))) {
          const under = source.slices.get(regions.z);
          const [both] = under ? mergeOutlines([under.outlines, regions]) : [regions];
          volume += (outlinesArea(both.rings, both.ringGroups) - (under?.area ?? 0)) * weight(regions.z);
        }
        out.set(name, volume);
      }),
    );
    return out;
  }

  /** The region sources' part of a class's volume, cached by what they hold (see classVolumes). */
  private sourceVolume(state: string, name: string): Promise<SourceVolume> {
    const key = `${state}\n${name}`;
    let source = this.sourceVolumeCache.get(key);
    if (source) {
      // Most recently used last.
      this.sourceVolumeCache.delete(key);
      this.sourceVolumeCache.set(key, source);
      return source;
    }
    source = this.sourceOutlines([name], 0).then((parts) => {
      const slices = new Map<number, { area: number; outlines: SliceOutlines }>();
      for (const outlines of mergeOutlines(parts)) {
        slices.set(outlines.z, { area: outlinesArea(outlines.rings, outlines.ringGroups), outlines });
      }
      return { slices };
    });
    this.sourceVolumeCache.set(key, source);
    source.catch(() => this.sourceVolumeCache.delete(key));
    while (this.sourceVolumeCache.size > SOURCE_VOLUME_CACHE_SIZE) {
      this.sourceVolumeCache.delete(this.sourceVolumeCache.keys().next().value as string);
    }
    return source;
  }

  /**
   * Every slice's outlines of these classes, the region sources' then the regions': closed shapes'
   * rings, and open polylines as `lines`.
   */
  private async classOutlines(classes: readonly string[], level: number): Promise<SliceOutlines[]> {
    return mergeOutlines([...(await this.sourceOutlines(classes, level)), ...this.regionOutlines(classes)]);
  }

  /**
   * The region sources' outlines of these classes on every slice, without the features taken or
   * deleted. The last few class sets are kept until what the sources hold changes: rebuilding a
   * surface after an edit reads nothing again.
   */
  private sourceOutlines(classes: readonly string[] | null, level: number): Promise<LabelledOutlines[]> {
    const key = `${this.sourceStateKey()}\n${level}\n${classes ? classes.join('\n') : '*'}`;
    const cached = this.sourceOutlineCache.get(key);
    if (cached) {
      // Most recently used last.
      this.sourceOutlineCache.delete(key);
      this.sourceOutlineCache.set(key, cached);
      return cached;
    }
    const read = this.readSourceOutlines(classes, level);
    this.sourceOutlineCache.set(key, read);
    read.catch(() => this.sourceOutlineCache.delete(key));
    while (this.sourceOutlineCache.size > SOURCE_OUTLINE_CACHE_SIZE) {
      this.sourceOutlineCache.delete(this.sourceOutlineCache.keys().next().value as string);
    }
    return read;
  }

  private async readSourceOutlines(classes: readonly string[] | null, level: number): Promise<LabelledOutlines[]> {
    const out: LabelledOutlines[] = [];
    const image = this.scope.activeImage;
    if (this.sources.hasPlanesSource(image)) {
      const binding = await this.sources.binding(image, this.sourceSlice);
      const outlines = await binding?.source.getClassOutlines(classes, level, this.sources.allTaken(image));
      out.push(...(outlines ?? []));
    }
    for (const z of this.sources.slicesWithSource(image)) {
      const binding = await this.sources.binding(image, z);
      if (!binding) continue;
      const outlines = await binding.source.getClassOutlines(
        classes,
        level,
        Array.from(this.sources.taken(image, z)),
      );
      for (const s of outlines) if (s.z === binding.plane) out.push({ ...s, z });
    }
    return out;
  }

  /**
   * Every class's outlines on every slice, by class: the region sources' (one read for all, kept
   * like {@link sourceOutlines}) and the drawn and taken regions'. What a section through the
   * stack cuts (see `geometry/section`).
   */
  async outlinesByClass(level: number): Promise<Map<string, SliceOutlines[]>> {
    const byClass = new Map<string, Map<number, SliceParts>>();
    const slot = (label: string, z: number) => {
      let slices = byClass.get(label);
      if (!slices) byClass.set(label, (slices = new Map()));
      let slice = slices.get(z);
      if (!slice) slices.set(z, (slice = { rings: [], ringGroups: [], lines: [] }));
      return slice;
    };
    const nextPart = featureIds();
    for (const s of await this.sourceOutlines(null, level)) {
      const id = nextPart();
      s.rings.forEach((r, i) => {
        const label = s.ringLabels?.[i];
        if (!label) return;
        const slice = slot(label, s.z);
        slice.rings.push(r);
        slice.ringGroups.push(id(s.ringGroups?.[i]));
      });
      (s.lines ?? []).forEach((l, i) => {
        const label = s.lineLabels?.[i];
        if (label) slot(label, s.z).lines.push(l);
      });
    }
    for (const { label, outlines } of this.labelledRegionOutlines(null)) {
      // A region is one feature.
      const id = nextPart()(undefined);
      const slice = slot(label, outlines.z);
      slice.rings.push(...outlines.rings);
      slice.ringGroups.push(...outlines.rings.map(() => id));
      slice.lines.push(...(outlines.lines ?? []));
    }
    return new Map(
      Array.from(byClass, ([label, slices]) => [label, Array.from(slices, ([z, s]) => sliceOutlines(z, s))]),
    );
  }

  /** The drawn and taken regions' outlines of these classes, by slice. */
  private regionOutlines(classes: readonly string[]): SliceOutlines[] {
    return this.labelledRegionOutlines(new Set(classes)).map((o) => o.outlines);
  }

  /** Each drawn or taken region's outlines (of the `wanted` classes; null: every class) with its class. */
  private labelledRegionOutlines(
    wanted: ReadonlySet<string> | null,
  ): Array<{ label: string; outlines: SliceOutlines }> {
    const out: Array<{ label: string; outlines: SliceOutlines }> = [];
    for (const r of this.scope.stackMode ? this.getSliceRegions() : this.regions) {
      if (r.isProfile?.() || !r.label || (wanted && !wanted.has(r.label))) continue;
      const rings: Float64Array[] = [];
      for (const p of regionPolygons(r)) {
        rings.push(Float64Array.from(p.xpoints.flatMap((x, i) => [x, p.ypoints[i]])));
        for (const hole of p.holes ?? []) rings.push(Float64Array.from(hole.flat()));
      }
      const lines = regionPolylines(r);
      out.push({ label: r.label, outlines: { z: r.z ?? 0, rings, ...(lines.length ? { lines } : {}) } });
    }
    return out;
  }

  /** What the region sources of the image hold (see {@link sourceStateKey}): it changes when a
   *  feature is taken or deleted, or that is undone. */
  getSourceStateKey(): string {
    return this.sourceStateKey();
  }

  /**
   * What the region sources of the image hold: the image, its sources (one attached or dropped
   * bumps the version) and the features taken from them. A key for what is read from them.
   */
  private sourceStateKey(): string {
    const image = this.scope.activeImage;
    let taken = 2166136261;
    for (const z of this.sources.slicesWithTaken(image)) {
      for (const id of [...this.sources.taken(image, z)].sort()) {
        const s = `${z}:${id};`;
        for (let i = 0; i < s.length; i++) taken = Math.imul(taken ^ s.charCodeAt(i), 16777619) >>> 0;
      }
    }
    return `${image}\n${this.sourcesVersion}\n${taken}`;
  }

  /**
   * Delete every region of these classes (null: every region) on every slice of the stack, the
   * region sources' features too, as one undo step: their volumes. Profile lines are kept. Outside
   * a stack, the slice's. Only what is there when this is called goes: the sources can take a while
   * to read, and a region drawn or given one of the classes meanwhile stays. `also` runs once they
   * are deleted, its edits in the same undo step.
   */
  async deleteThroughStack(classes: readonly string[] | null, also?: () => void): Promise<void> {
    const image = this.scope.activeImage;
    const { stackMode } = this.scope;
    const slice = this.sourceSlice;
    const { sourcesVersion } = this;
    const wanted = classes && new Set(classes);
    const matches = (r: Region) => !r.isProfile?.() && (!wanted || (!!r.label && wanted.has(r.label)));
    const targets = new Map(
      [...new Map(this.scope.slices()).set(slice, this.regions)].map(([z, regions]) => [
        z,
        new Set(regions.filter(matches).map((r) => r.id)),
      ]),
    );
    const fromSources = await this.sourceFeatures(classes);
    // Another image, slice or source came up while the sources were read: not what was asked.
    if (
      this.scope.activeImage !== image ||
      this.scope.stackMode !== stackMode ||
      this.sourceSlice !== slice ||
      this.sourcesVersion !== sourcesVersion
    ) {
      throw new Error('The image or slice changed before the regions were deleted; nothing was deleted.');
    }
    const remaining = (z: number, regions: Region[]) => {
      const ids = targets.get(z);
      const features = new Set(fromSources.get(z)); // one selected meanwhile is a region by now
      return regions.filter(
        (r) => !matches(r) || !(ids?.has(r.id) || (r.sourceId !== undefined && features.has(r.sourceId))),
      );
    };

    this.beginGesture(); // a step of its own, apart from the edits just before and after
    try {
      this.recordUndoSnapshot();
      this.stackEdit++;
      this.scope.replaceSlices(
        new Map([...this.scope.slices()].map(([z, regions]) => [z, remaining(z, regions)])),
      );
      this.regions = remaining(slice, this.regions);
      for (const [z, ids] of fromSources) {
        const taken = new Set([...this.sources.taken(image, z), ...ids]);
        if (z === slice) this.setTaken(taken);
        else this.sources.setTaken(image, z, taken);
      }
      this.syncCache();
      this.emitSelection();
      this.emit();
      also?.();
    } finally {
      this.endGesture();
    }
  }

  /** The ids of these classes' features (null: every class's) in the region sources, by slice, as
   *  they are when this is called: one taken while the sources are read is still listed. */
  private async sourceFeatures(classes: readonly string[] | null): Promise<Map<number, string[]>> {
    const image = this.scope.activeImage;
    const taken = this.sources.takenBySlice(image);
    const out = new Map<number, string[]>();
    const slices = new Set(this.sources.slicesWithSource(image));
    if (this.sources.hasPlanesSource(image)) {
      const binding = await this.sources.binding(image, this.sourceSlice);
      for (const z of binding?.source.info.planes ?? []) slices.add(z);
    }
    for (const z of slices) {
      const binding = await this.sources.binding(image, z);
      if (!binding) continue;
      const { rows } = await binding.source.getIndex(binding.plane, {
        offset: 0,
        limit: Number.MAX_SAFE_INTEGER,
        ...(classes ? { classes } : {}),
        exclude: Array.from(taken.get(z) ?? []),
      });
      if (rows.length)
        out.set(
          z,
          rows.map((r) => r.id),
        );
    }
    return out;
  }

  /** Delete source features without taking them (one undo step). */
  deleteSourceFeatures(ids: readonly string[]): void {
    const taken = this.currentTaken();
    const drop = ids.filter((id) => !taken.has(id));
    if (!drop.length || !this.sourceView$.value) return;
    this.recordUndoSnapshot();
    this.setTaken(new Set([...taken, ...drop]));
    this.emit();
  }

  /**
   * A page of the slice source's features not taken from it (file order), e.g. for the Region
   * Editor's list; an empty page without a source.
   */
  async getRegionSourceIndex(query: Omit<RegionIndexQuery, 'exclude'>): Promise<RegionIndexPage> {
    const view = this.sourceView$.value;
    if (!view) return { total: 0, rows: [] };
    return view.source.getIndex(view.plane, { ...query, exclude: Array.from(view.taken) });
  }

  /**
   * `regions` as a GeoJSON FeatureCollection string merged with the region sources behind them:
   * the sources' features that were not taken (or deleted), then `regions`. Without a source,
   * {@link getGeoJsonString}.
   *
   * `slice` names one slice-file of a folder stack (a per-slice-file save): its source's features,
   * on the file's own plane — of a z-indexed source over every slice, only that slice's plane.
   * Without it, the export is the image's: on a stack saved as one file, every slice's source
   * (each feature on its slice's plane, `geometry.plane.z`) and a z-indexed source's every plane;
   * otherwise the source of the slice shown.
   */
  async getGeoJsonWithSource(regions: Region[], slice?: number): Promise<string> {
    const image = this.scope.activeImage;
    const planes = this.scope.stackMode && this.sources.hasPlanesSource(image);
    const features = regions
      .filter((r) => !r.isProfile?.())
      .map((r) => featureFromRegion(r))
      .filter((f): f is object => !!f);
    if (slice === undefined && this.scope.stackMode && this.scope.saveLayout === 'combined' && !planes) {
      const sliced = this.sources.slicesWithSource(image);
      if (sliced.length) {
        const sourceFeatures: object[] = [];
        for (const z of sliced) {
          const binding = await this.sources.binding(image, z);
          if (!binding) continue;
          const exported = await binding.source.exportGeoJson(Array.from(this.sources.taken(image, z)), []);
          sourceFeatures.push(...onPlane(planeFeatures(exported, binding.plane), z));
        }
        return JSON.stringify({ type: 'FeatureCollection', features: [...sourceFeatures, ...features] });
      }
    }
    const at = slice ?? this.sourceSlice;
    const binding = await this.sources.binding(image, at);
    if (!binding) return regionsToGeoJson(regions);
    if (planes && slice !== undefined) {
      // One slice-file of a z-indexed source: that slice's plane, written on the file's plane 0.
      const exported = await binding.source.exportGeoJson(this.sources.allTaken(image), []);
      return JSON.stringify({
        type: 'FeatureCollection',
        features: [...onPlane(planeFeatures(exported, binding.plane), 0), ...features],
      });
    }
    const exclude = planes ? this.sources.allTaken(image) : Array.from(this.sources.taken(image, at));
    return binding.source.exportGeoJson(exclude, features);
  }

  // ── Region look ────────────────────────────────────────────────────────

  /**
   * Whether a region of class `label` goes unlabelled because a subclass of it (by the region
   * source's class hierarchy) is among the regions too — an atlas's "Isocortex" under its areas.
   * False without a hierarchy.
   */
  isLabelCovered(label: string | undefined): boolean {
    if (!label) return false;
    const hierarchy = this.sourceView$.value?.source.info.hierarchy;
    if (!hierarchy) return false;
    if (this.coveredFor?.regions !== this.regions || this.coveredFor.hierarchy !== hierarchy) {
      const parent = new Map(hierarchy.filter((n) => n.parent).map((n) => [n.name, n.parent as string]));
      const covered = new Set<string>();
      for (const r of this.regions) {
        let p = r.label ? parent.get(r.label) : undefined;
        while (p && !covered.has(p)) {
          covered.add(p);
          p = parent.get(p);
        }
      }
      this.coveredFor = { regions: this.regions, hierarchy, covered };
    }
    return this.coveredFor.covered.has(label);
  }
  private coveredFor: { regions: Region[]; hierarchy: readonly object[]; covered: Set<string> } | null = null;

  /** The classes hidden from view (see {@link setClassesHidden}). */
  getHiddenClasses(): ReadonlySet<string> {
    return this.hiddenClasses$.value;
  }

  /** {@link getHiddenClasses} and every change of it. */
  getHiddenClasses$(): Observable<ReadonlySet<string>> {
    return this.hiddenClasses$.asObservable();
  }

  /**
   * Hide (or show again) these classes' regions: the overlays and the region source's layer stop
   * drawing them, and a hidden region can be neither picked nor kept selected. The regions stay in
   * the set (the table lists them; a save keeps them).
   */
  setClassesHidden(classes: readonly string[], hidden: boolean): void {
    const cur = this.hiddenClasses$.value;
    const next = new Set(cur);
    for (const c of classes) {
      if (hidden) next.add(c);
      else next.delete(c);
    }
    if (next.size === cur.size && [...next].every((c) => cur.has(c))) return;
    const set = this.store.getPresetSet();
    this.hiddenKeys = new Set([...next].map((c) => presetKey(set, c)));
    this.hiddenClasses$.next(next);
    if (hidden) {
      const shown = this.selection.indices.filter((i) => !this.isClassHidden(this.regions[i]?.label));
      if (shown.length !== this.selection.indices.length) this.setSelectedShapeIndices(shown);
    }
    this.republishView();
    this.regionUpdate$.next(this.getRegions());
  }

  /** Whether regions labelled `label` are hidden (an unlabelled region never is). */
  isClassHidden(label: string | null | undefined): boolean {
    return !!label && this.hiddenKeys.size > 0 && this.hiddenKeys.has(presetKey(this.store.getPresetSet(), label));
  }

  /** The region look: outlines, or filled (an atlas's look); see `region-style`. */
  getRegionStyle(): RegionStyle {
    return this.regionStyle$.value;
  }

  /** {@link getRegionStyle} and every change of it. */
  getRegionStyle$(): Observable<RegionStyle> {
    return this.regionStyle$.asObservable();
  }

  /**
   * Choose the region look, field by field; it overrides a region source's hint for the session.
   * The overlays redraw.
   */
  setRegionStyle(patch: Partial<RegionStyle>): void {
    this.userStyle = { ...this.userStyle, ...patch };
    this.restyle();
  }

  /** The look now: the user's choice, else the source's hint, else outlines. */
  private effectiveStyle(): RegionStyle {
    const hint = this.hintStyle ?? {};
    return {
      fillOpacity: this.userStyle.fillOpacity ?? hint.fillOpacity ?? DEFAULT_REGION_STYLE.fillOpacity,
      stroke: this.userStyle.stroke !== undefined ? this.userStyle.stroke : (hint.stroke ?? null),
      strokeWidth:
        this.userStyle.strokeWidth !== undefined ? this.userStyle.strokeWidth : (hint.strokeWidth ?? null),
      highlight: this.userStyle.highlight !== undefined ? this.userStyle.highlight : (hint.highlight ?? null),
    };
  }

  /** Publish the look when it changed: the overlays redraw the regions, the source layer its features. */
  private restyle(redraw = false): void {
    const next = this.effectiveStyle();
    const cur = this.regionStyle$.value;
    const same = (Object.keys(next) as Array<keyof RegionStyle>).every((k) => next[k] === cur[k]);
    if (!same) this.regionStyle$.next(next);
    const view = this.sourceView$.value;
    if (redraw || !same || (view && view.labels !== this.showShapeLabel)) {
      this.republishView();
      this.regionUpdate$.next(this.getRegions());
    }
  }

  /** Re-emit the source view with the current look and label setting. */
  private republishView(): void {
    const view = this.sourceView$.value;
    if (view) this.sourceView$.next({ ...view, style: this.regionStyle$.value, labels: this.showShapeLabel });
  }

  /** The slice a region source is keyed by: the display slice in stack mode, else 0. */
  private get sourceSlice(): number {
    return this.scope.stackMode ? this.scope.displaySlice : 0;
  }

  private currentTaken(): ReadonlySet<string> {
    return this.sources.taken(this.scope.activeImage, this.sourceSlice);
  }

  /** Replace the slice's taken ids and tell the source layers. */
  private setTaken(taken: ReadonlySet<string>): void {
    if (taken === this.currentTaken()) return;
    this.sources.setTaken(this.scope.activeImage, this.sourceSlice, taken);
    const view = this.sourceView$.value;
    if (view) this.sourceView$.next({ ...view, taken });
  }

  /**
   * Look up (opening it if needed) the slice's source and publish it as the source view. The view
   * is withdrawn at once: until the incoming source opens, nothing reads, takes or deletes from the
   * outgoing one into the slice now shown.
   */
  private refreshSourceView(): void {
    const generation = ++this.sourceGeneration;
    const image = this.scope.activeImage;
    const slice = this.sourceSlice;
    if (this.sourceView$.value) this.sourceView$.next(null);
    this.sources.show(image, slice);
    if (!this.sources.has(image, slice)) {
      this.hintStyle = undefined;
      this.restyle();
      return;
    }
    this.sources.binding(image, slice).then(
      (binding) => {
        if (generation !== this.sourceGeneration) return;
        if (!binding) {
          this.sourceView$.next(null);
          return;
        }
        const info = binding.source.info;
        const classColors = Object.entries(info.classColors);
        if (classColors.length) this.store.rememberImportedClassColors(new Map(classColors));
        // A source that asks for labels gets them when it opens (the toggle still turns them off).
        const labelsOn = !!info.style?.labels && !this.showShapeLabel && this.shownSource !== binding.source;
        if (labelsOn) this.showShapeLabel = true;
        this.shownSource = binding.source;
        this.hintStyle = info.style;
        this.sourceView$.next({
          source: binding.source,
          plane: binding.plane,
          taken: this.sources.taken(image, slice),
          colorOf: (f) =>
            f.label ? colorForLabel(f.label, this.store.getPresetSet()) : f.color || this.shapeColor,
          style: this.regionStyle$.value,
          labels: this.showShapeLabel,
          isHidden: (label) => this.isClassHidden(label),
        });
        this.restyle(labelsOn);
      },
      (err) => {
        if (generation !== this.sourceGeneration) return;
        console.warn('[regions] could not open the region source', err);
        this.sourceView$.next(null);
      },
    );
  }

  // ── per-image lifecycle ────────────────────────────────────────────────

  /**
   * Switch the active image: snapshot the outgoing regions, restore the
   * incoming image's (or [] if none), clear selection, and notify. Idempotent
   * for the same image (so repeated replots of one image keep its regions).
   */
  setActiveImage(imageInfo: IImageInfo): void {
    // Switching images also ends any per-slice stack session (jit-ui#93).
    const incoming = this.scope.switchImage(RegionScopeCache.imageKey(imageInfo), this.regions);
    if (!incoming) return;
    this.regions = incoming;
    this.selection.replace([]);
    // Undo never crosses an image switch.
    this.resetUndoHistory();
    this.emitSelection();
    this.regionUpdate$.next(this.getRegions());
    this.refreshSourceView();
  }

  // ── internals ──────────────────────────────────────────────────────────

  /** Apply the preset set's class colours (see {@link applyPresetColors}),
   *  promoting unknown classes into the shared store when the set asks for it. */
  private withClassificationColors(regions: Region[], inPlace: (r: Region) => boolean): Region[] {
    return applyPresetColors(regions, this.store.getPresetSet(), {
      inPlace,
      onPromote: (preset) => this.store.upsertClass(preset),
    });
  }

  private syncCache(): void {
    this.scope.sync(this.regions);
  }

  private emit(): void {
    // Live-edit listeners (e.g. the intensity-profile inset) react on EVERY
    // change — including per-frame during a batched drag — so they track the
    // region live. The main regionUpdate$ stays coalesced during a batch (fires
    // once on endBatch) to keep heavier consumers (Regions tab) calm.
    this.regionLiveEdit$.next(this.regions.slice());
    if (this.batchDepth > 0) {
      this.pendingEmit = true;
      return;
    }
    this.regionUpdate$.next(this.getRegions());
  }

  /** Project the selected ids onto the current regions (pruning gone ones);
   *  emits only if the index set changed. */
  private emitSelection(): void {
    this.selection.sync(this.regions);
  }

  private findById(id: number): Region | undefined {
    return this.regions.find((r) => r.id === id);
  }

  private indexOfId(id: number): number {
    return this.regions.findIndex((r) => r.id === id);
  }
}

/** The features of an exported FeatureCollection on `plane` (a missing plane is plane 0). */
function planeFeatures(geoJson: string, plane: number): GeoFeature[] {
  const features = (JSON.parse(geoJson)?.features ?? []) as GeoFeature[];
  return features.filter((f) => (f?.geometry?.plane?.z ?? 0) === plane);
}

/** `features` moved onto plane `z`, as QuPath writes it: `geometry.plane`, left out for plane 0. */
function onPlane(features: GeoFeature[], z: number): GeoFeature[] {
  return features.map((f) => {
    const { plane: _plane, ...geometry } = f.geometry ?? {};
    return { ...f, geometry: z === 0 ? geometry : { ...geometry, plane: { c: -1, z, t: 0 } } };
  });
}

interface GeoFeature {
  geometry?: { plane?: { z?: number }; [key: string]: unknown };
  [key: string]: unknown;
}

/** Whether two lists hold the same items in the same order (a missing one: empty). */
function sameItems<T>(a: readonly T[] = [], b: readonly T[] = []): boolean {
  return a === b || (a.length === b.length && a.every((x, i) => x === b[i]));
}

/** The item of `slices` nearest to `z`; null when there is none. */
function nearest(slices: Iterable<number>, z: number): number | null {
  let best: number | null = null;
  for (const s of slices) if (best === null || Math.abs(s - z) < Math.abs(best - z)) best = s;
  return best;
}
