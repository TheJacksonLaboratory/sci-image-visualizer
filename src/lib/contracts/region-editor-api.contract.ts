import { InjectionToken } from '@angular/core';
import { Observable } from 'rxjs';
import { Region } from '../models/region';
import { ClassPreset, PresetSet } from '../models/class-preset';
import { IImageMetadata } from './image.contract';
import type { RegionSource, RegionSourceView } from '../region-source/region-source';
import type { RegionIndexPage, RegionIndexQuery } from '../region-source/region-tiles';
import type { RegionStyle } from '../region-overlay/region-style';

/**
 * Where the slices of a class's volume are, when they are a region set's planes (see
 * {@link IRegionEditorApi.getSliceScale$}).
 */
export interface SliceScale {
  /** The planes' mean spacing, in the units of the set's coordinates (the image's pixels). */
  spacing: number;
  /** Microns per unit of those coordinates, when the set says. */
  micronsPerUnit: number | null;
}

/**
 * Public, implementation-agnostic surface that the Region Editor (an *external*
 * consumer of the visualization package) depends on. It deals only in
 * **annotation** regions — intensity-profile lines (`Region.isProfile()`) are
 * owned by the intensity tool and are filtered out / preserved internally, so
 * the editor never sees or disturbs them.
 *
 * The editor injects this via {@link REGION_EDITOR_API} (bound to the concrete
 * `RoutingVisualizerService` with `useExisting`) instead of importing the
 * service class, so it cannot reach the implementation. This is the boundary
 * that lets `services/visualization` become a library whose only public surface
 * is the contracts.
 *
 * Selection is expressed in terms of {@link Region}s, not array indices — the
 * index space (which includes profile lines) stays internal to the package.
 */
export interface IRegionEditorApi {
  // ── display defaults ─────────────────────────────────────────────────
  getShowShapeLabel(): boolean;
  getShapeColor(): string;
  getFillColor(): string;

  // ── annotation regions (profile lines excluded & preserved internally) ─
  /** Annotation regions for the current image. Intensity-profile lines are
   *  never included. */
  getAnnotationRegions(): Region[];
  /** Replace the annotation regions. Intensity-profile lines in the store are
   *  preserved (the editor must not be able to drop them). */
  setAnnotationRegions(
    regions: Region[],
    showRegionLabel?: boolean,
    isRegionSaveOn?: boolean,
    fillColor?: string,
  ): void;
  /** Change signal — fires whenever regions change on any backend. */
  getRegionUpdateEvent(): Observable<Region[]>;

  // ── selection (by region identity; index space stays internal) ────────
  /** The currently-selected annotation regions (profile lines never appear). */
  getSelectedRegions$(): Observable<Region[]>;
  /** Set the selection to these regions. */
  setSelectedRegions(regions: Region[]): void;

  // ── classification colours ────────────────────────────────────────────
  getClassificationColors(): Map<string, string>;
  setClassificationColor(label: string, color: string): void;

  // ── annotation-class presets (jit-ui#70) ───────────────────────────────
  /** The current per-user preset set (source of truth for region colours). */
  getPresetSet(): PresetSet;
  /** Emits the preset set on every change (BehaviorSubject-backed). */
  getPresetSet$(): Observable<PresetSet>;
  /** Replace the whole preset set (persists per-user). */
  setPresetSet(set: PresetSet): void;
  /** Add or update one class by name (persists). */
  upsertClass(preset: ClassPreset): void;
  /** Remove a class by name (persists). */
  removeClass(name: string): void;
  /** Restore the default preset set (persists). */
  resetPresets(): void;

  // ── image metadata (for region areas in µm²) ──────────────────────────
  getImageMeta(): Observable<IImageMetadata[]>;
  /**
   * µm per pixel as the viewer's scale bar shows it (`IVisualizer.getMicronsPerPixel`): the
   * fallback for an image whose metadata declares no pixel size. Optional.
   */
  getMicronsPerPixel?(): number | null;
  /**
   * The scale of the slices {@link getClassVolumes} counts when they are planes the image does not
   * have itself (a spatial dataset's 3D segmentation slicing its image of one plane), so a volume
   * is µm³ though the image declares no slice spacing; null otherwise.
   */
  getSliceScale$?(): Observable<SliceScale | null>;

  // ── import / export ────────────────────────────────────────────────────
  importRegions(geoJsonStr: string): Region[];
  getGeoJsonString(regions: Region[]): string;

  // ── per-slice z-stacks (jit-ui#93) ──────────────────────────────────────
  /** True while a per-slice z-stack region session is active — the editor then
   *  saves/edits regions per displayed slice. */
  isStackMode(): boolean;
  /** How the current stack persists: `combined` = one z-indexed geojson
   *  (single-file z-stack, QuPath schema); `per-slice-file` = one geojson per
   *  slice-file (folder stack). */
  getStackSaveLayout(): 'combined' | 'per-slice-file';
  /** Every slice's annotation regions (profile lines excluded), each tagged
   *  with its zero-based {@link Region.z}, for a combined z-indexed save. */
  getSliceAnnotationRegions(): Region[];
  /** Per-slice annotation regions for a folder-stack (`per-slice-file`) save:
   *  zero-based slice index → that slice's annotation regions. Includes
   *  now-empty slices loaded non-empty, so their file is overwritten empty. */
  getStackSaveAnnotationSlices(): Map<number, Region[]>;
  /**
   * Full-resolution image size (image-pixel dimensions) used to size an exported
   * region mask. Backend-neutral: prefers the active renderer's reported size
   * and falls back to the image metadata. Returns null when no size is known.
   *
   * The mask itself is rasterized off the main thread (see the Region Editor's
   * mask worker) from the region geometry and this size.
   */
  getMaskImageSize(): { width: number; height: number } | null;

  // ── region sources: large region sets, tiled by level of detail (optional) ─
  /**
   * Load `geoJsonStr` as the slice's region source when it is large enough
   * (`VizConfig.regionSourceMinChars`): resolves true once it is open, false when it is small
   * and should be imported as regions; rejects when it is not a GeoJSON FeatureCollection.
   */
  importRegionSource?(geoJsonStr: string): Promise<boolean>;
  /**
   * A ticket for an import about to read or decode its files: an import method given a stale one
   * (another import took a ticket since, or another image was plotted) changes nothing.
   */
  regionImportTicket?(): number;
  /**
   * Replace the regions and region sources with one source per slice (an imported label volume,
   * or a folder of per-slice region files): openers by slice index, each opened the first time its
   * slice is shown. A single image takes slice 0's. Returns how many slices have one, or null
   * (changing nothing) when `ticket` is stale. A save writes every imported slice.
   */
  importSliceRegionSources?(
    openers: ReadonlyMap<number, () => Promise<RegionSource>>,
    ticket?: number,
  ): number | null;
  /**
   * Replace them with one imported source (a region set a server serves): over every slice of a
   * stack when z-indexed, else on the slice shown. Resolves false, changing nothing, when the
   * import went stale while the source opened.
   */
  importRegionSourceOpener?(open: () => Promise<RegionSource>, ticket?: number): Promise<boolean>;
  /**
   * Drop the slice's region source, for regions imported in its place (a small file replacing a
   * large one). The other slices keep theirs.
   */
  dropRegionSource?(): Promise<void>;
  /** The slice's region source (null without one) and every change of it. */
  getRegionSourceView$?(): Observable<RegionSourceView | null>;
  /** A page of the slice source's features that were not taken from it. */
  getRegionSourceIndex?(query: Omit<RegionIndexQuery, 'exclude'>): Promise<RegionIndexPage>;
  /** Take source features into the regions and select them (added with `additive`). */
  selectSourceFeatures?(ids: readonly string[], additive?: boolean): Promise<number[]>;
  /** Delete source features without taking them (one undo step). */
  deleteSourceFeatures?(ids: readonly string[]): void;
  /**
   * Delete every region of these classes (null: every region) on every slice of the stack, the
   * region sources' features too: their volumes (one undo step).
   * Regions added while the sources are read stay. `also` runs right after, in the same undo step.
   */
  deleteRegionsThroughStack?(classes: readonly string[] | null, also?: () => void): Promise<void>;
  /** Start an undo step that changes the class list too (call it before the change). */
  beginClassStep?(): void;
  /**
   * Features per class still in the slice's region source (not taken); with `stack`, a z-stack's
   * over every slice.
   */
  getRegionSourceClassCounts?(stack?: boolean): Promise<Record<string, number>>;
  /** The region look (outlines, or filled with labels inside) and every change of it. */
  getRegionStyle$?(): Observable<RegionStyle>;
  /** Choose the region look, field by field (overrides a region source's hint). */
  setRegionStyle?(patch: Partial<RegionStyle>): void;
  /** Whether a volume view is on screen (regions can then be shown in 3D). */
  getVolumeView$?(): Observable<boolean>;
  /**
   * Whether the volume view's slice pane is wanted (one slice edited beside the 3D view). A volume
   * view without it lists every slice's classes; with it, the slice's.
   */
  getSliceEditor$?(): Observable<boolean>;
  /** Whether the volume view draws the region reconstructions through the volume, and changes. */
  getRegionsThroughVolume$?(): Observable<boolean>;
  /**
   * Draw the region reconstructions through the volume (it hides none: surfaces traced inside its
   * bright structures) or hidden behind what it shows in front of them (the default).
   */
  setRegionsThroughVolume?(through: boolean): void;
  /**
   * Show these groups of classes in the volume view as 3D reconstructions (one surface per group,
   * in its colour), and only these; [] hides them.
   */
  showRegionClasses3d?(
    groups: ReadonlyArray<{ key: string; classes: readonly string[]; color: string; label?: string }>,
  ): Promise<void>;
  /**
   * Each class's volume over the whole stack, in px² × slices: its outlines' area on every slice,
   * one slice thick. Times the pixel size and the slice spacing (the image's `mppZ`, else
   * {@link getSliceScale$}'s), µm³.
   */
  getClassVolumes?(classes: readonly string[]): Promise<Record<string, number>>;
  /** Highlight the surfaces of these group keys in the volume view (none: all as usual). */
  highlightRegionClasses3d?(keys: readonly string[]): void;
  /** A surface clicked in the volume view with the selection tool (its group key), or none (null). */
  getRegionPicked3d$?(): Observable<{ key: string | null; additive: boolean }>;
  /** The class groups shown in 3D on the image on screen; emits [] when another image is plotted. */
  getRegionClasses3d$?(): Observable<ReadonlyArray<{ key: string; classes: readonly string[] }>>;
  /** The classes hidden from view, and every change of them. */
  getHiddenClasses$?(): Observable<ReadonlySet<string>>;
  /**
   * Hide (or show again) these classes: their regions and the region source's features are not
   * drawn or picked, and their surfaces in the volume view are hidden.
   */
  setClassesHidden?(classes: readonly string[], hidden: boolean): void;
  /**
   * The classes the spatial 3D view draws as individual cells (each cell its own surface) rather
   * than as one surface per class, and every change of it. Optional.
   */
  getIndividualClasses3d$?(): Observable<ReadonlySet<string>>;
  /** The classes that can be drawn as individual cells now (a 3D segmentation's, in spatial 3D). */
  getCellableClasses3d$?(): Observable<ReadonlySet<string>>;
  /** Draw these classes as individual cells in spatial 3D (or merged again). Optional. */
  setClassesIndividual3d?(classes: readonly string[], individual: boolean): void;
  /** Select every region of these classes on the slice, the source's included (taken). */
  selectRegionClasses?(classes: readonly string[], additive?: boolean): Promise<void>;
  /** The classes the selection was picked as by {@link selectRegionClasses}; [] once anything
   *  else is selected (a row, a region drawn or clicked). */
  getPickedRegionClasses$?(): Observable<readonly string[]>;
  /** {@link getGeoJsonString} merged with the region source behind the regions (see
   *  `RegionStore.getGeoJsonWithSource`); `slice` names a folder stack's slice. */
  getGeoJsonStringWithSource?(regions: Region[], slice?: number): Promise<string>;
}

/** DI token the Region Editor injects instead of the concrete service. */
export const REGION_EDITOR_API = new InjectionToken<IRegionEditorApi>('REGION_EDITOR_API');
