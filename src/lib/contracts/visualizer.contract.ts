import { InjectionToken } from '@angular/core';
import type { SectionAxis, SectionViews } from './section-view.contract';
import { Observable } from 'rxjs';
import { Image } from 'image-js';

import { IImageInfo, IImageMetadata } from './image.contract';
import { Polygon, Region } from '../models/region';
import { PlotType, PlotTypeDescriptor } from './plot-type';
import { ViewerCapabilities } from './capabilities.contract';
import { IRegionOverlay } from './region-overlay.contract';
import type { RegionSource } from '../region-source/region-source';
import { IHistogram } from './channel-histogram-api.contract';
import {
  CanvasToolOptions,
  ColormapNode,
  IWandOptions,
  IBrushOptions,
  SpatialViewState,
  SpatialColorBy,
  Cells3dStatus,
  ObservationsInSelection,
  TranscriptsInSelection,
} from './display-types';
import {
  CategoricalColumnMeta,
  SpatialDataset,
  SpatialEmbedding,
  SpatialGeneHeatmap,
  SpatialGeneHeatmapMeans,
  SpatialGeneHeatmapScale,
  SpatialMarkerGenes,
  SpatialSelectionMask,
  SpatialTranscriptCounts,
} from './spatial-dataset.contract';
import type { PlotModeRect, PlotModeViewport } from './plot-type-contribution.contract';

/**
 * Backend-neutral visualization contract. Plotly is one implementation;
 * OpenSeadragon is another (for the image plot type). The abstraction renders
 * data — a raster image OR a scientific plot (heatmap, surface, contour,
 * scatter, line, isosurface) — draws regions on it, and drives on-canvas tools.
 *
 * Split into role interfaces so a consumer can depend only on the slice it
 * uses, then composed into `IVisualizer`.
 */

/** Pixel readback shape returned by `getDisplayedPixelData`. */
export interface PixelData {
  width: number;
  height: number;
  channels: number;
  data: Uint8ClampedArray;
}

/** Intensity sampled along a line ROI (PlotType.LINE over image data). */
export interface IntensityProfile {
  /** Distance along the line. In microns when the image carries a physical
   *  pixel size (mpp); otherwise in image pixels. See {@link unit}. */
  positions: number[];
  /** Sampled intensity (grayscale value or RGB luminance). */
  values: number[];
  /** Unit of {@link positions}: 'µm' when scaled by the image's mpp, else 'px'. */
  unit?: 'µm' | 'px';
  /** Stable id of the line ROI this profile came from (multi-line support). */
  id?: number;
  /** Colour of the line ROI — the inset trace is drawn in the same colour. */
  color?: string;
}

/**
 * What `IDataRenderer.load()` resolves to. Backend-specific beyond `filename`,
 * which names the image the handle was loaded for: the host compares it with the
 * image it asked for, to drop a handle a newer request has overtaken. Pass the
 * handle on to `plot()` unchanged.
 */
export interface LoadedImage {
  readonly filename: string | undefined;
}

/** A box in image data coordinates (as a Rectangle region stores it). */
export interface CropBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Where a cut-out sits in the image it was cut from: its pixel (u, v) is the image's
 * (`x + u · scaleX`, `y + v · scaleY`), in data coordinates. The same contract as the
 * JIT slide-crop's `CropOrigin`, so results are placed back the same way.
 */
export interface CropOrigin {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
}

/** A browser slide-crop's cut-out: RGBA pixels and their {@link CropOrigin}. */
export interface ImageCrop {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  origin: CropOrigin;
}

/** A channel a tool can read on its own (`IVisualizer.readChannelRegion`): a multichannel,
 *  non-RGB image's, such as one fluorescence channel. */
export interface ReadableChannel {
  index: number;
  name: string;
  /** Display tint, `#rrggbb`, when known. */
  color?: string;
}

/** An area of the image in full-resolution (level-0) pixels. */
export interface ChannelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The render/viewport role: load data, render it (image or plot), and handle
 * zoom, stack navigation, and pixel readback.
 */
export interface IDataRenderer {
  /** Fetch what {@link plot} needs for this image/slice. `signal` aborts when the
   *  host no longer wants the result (a newer image, Cancel, teardown); a backend
   *  may stop its network work then. Optional, and ignored by backends that do
   *  not support it yet. */
  load(imageInfo: IImageInfo, zIndex: number, signal?: AbortSignal): Promise<LoadedImage>;
  /** `imageLoaded` is the {@link LoadedImage} handle returned by `load()` (or null
   *  for a draw with no image) — pass it straight through. Resolves false when the
   *  backend could not draw (no plot target, no WebGPU, …). */
  plot(
    plotDiv: string,
    imageLoaded: unknown,
    imageInfo: IImageInfo,
    screenHeight: number,
    plotType: PlotType,
    inPlace?: boolean,
  ): Promise<boolean>;
  /** @deprecated Plotly-specific re-render; the OSD backend no-ops it. The host
   *  re-drives `plot()` from its image stream instead. */
  reloadAndPlot(): void;
  reset(): void;
  relayout(trueImageSize?: number[]): void;
  /**
   * Fit the whole image (or scene) into the view — every backend does: Plotly
   * autoranges its axes, OpenSeadragon goes home, napari-js fits its camera. The
   * backend then emits on {@link getAutoscaleEvent}.
   */
  fitToView(): void;
  /** Reset the view to the image extent. Same intent as {@link fitToView}; kept for
   *  callers of the original name. */
  resetAxes(): void;
  /** @deprecated Use {@link fitToView} — the same operation under its backend-neutral name. */
  autoscale(): void;
  zoomIn(): void;
  zoomOut(): void;
  setDragMode(mode: string | false): void;
  /** @deprecated Use `getOsdViewOptions().setNavigatorVisible()` on `IVisualizer`. */
  setNavigatorVisible(visible: boolean): void;
  /** @deprecated Use `getOsdViewOptions().setImageSmoothingEnabled()` on `IVisualizer`. */
  setImageSmoothingEnabled(enabled: boolean): void;

  setShowStack(showstack: boolean): void;
  setZIndex(zIndex: number): void;
  setStackLoading(stackLoading: boolean): void;
  isStackLoading(): Observable<boolean>;
  getStackLoadingProgress(): Observable<number>;
  /** Cancel any in-flight multi-frame loading (volume-assembly / surface preload) so it stops
   *  fetching more frames and clears the loading state. Optional — only backends that stream a
   *  z-stack (napari-js WebGPU) do real work here; others no-op. */
  cancelLoading?(): void;

  getTrueImageSize(): { width: number; height: number } | null;
  getCurrentImage(): Promise<Image | null>;
  getDisplayedPixelData(): PixelData | null;
  /**
   * The region of the original, full-resolution image that the pixels returned
   * by {@link getDisplayedPixelData} currently cover — `{ x, y, width, height }`
   * in full-image pixel coordinates. When zoomed/panned into a sub-area this is
   * the crop's origin + extent; when zoomed out/panned beyond the edges, the
   * rectangle may extend outside the image bounds (matching the pixel readback
   * canvas). Lets a consumer map displayed-pixel coordinates back to the original
   * image via `origin + displayedPx * (extent / displayedDim)`.
   *
   * Returns `null` when the viewport isn't laid out yet or the backend can't
   * report it — callers should then fall back to the full-image scale (treat
   * the displayed pixels as a downsample of the whole image).
   */
  getDisplayedSourceRect(): { x: number; y: number; width: number; height: number } | null;
  downloadImage(): void;

  setPlotType(plotType: PlotType): void;
  /** @deprecated Use `getVolumeResolution()?.set()` on `IVisualizer`. */
  setResolutionScale?(scale: number): void;
  /** @deprecated Use `getVolumeResolution()?.get()` on `IVisualizer` (this returns 1 without one). */
  getResolutionScale?(): number;
  /** @deprecated Use `getSurface3dControls()?.setSurfaceDragMode()` — 3D scene controls
   *  only exist on a backend that renders 3D plot types; this silently no-ops on OSD. */
  setSurfaceDragMode(mode: string): void;
  /** @deprecated Use `getSurface3dControls()` — see {@link setSurfaceDragMode}. */
  resetSurfaceCamera(): void;

  /** Emits whenever the backend fits the view ({@link fitToView}). */
  getAutoscaleEvent(): Observable<unknown>;

  /** Plot types this backend advertises (drives the UI selector). */
  getPlotTypeDescriptors(): PlotTypeDescriptor[];

  /** Intensity along the line ROIs; emits the full set as any line is added,
   *  moved, or removed (PlotType.LINE). One entry per line ROI. */
  getIntensityProfile$(): Observable<IntensityProfile[]>;

  /** Render the floating intensity-profile inset chart into `divId` from the
   *  given profiles (one trace per line ROI, coloured to match its line).
   *  Owned by the backend so consumers never reach a charting library directly. */
  renderIntensityInset(divId: string, profiles: IntensityProfile[]): void;
}

/** Region/shape state: CRUD, selection, classification colours, GeoJSON I/O. */
/**
 * One region with the closed polygons {@link IRegionStore.getRegionPolygons} makes of it, so a
 * caller can tell the polygons apart by the region's class (e.g. the areas to cut out from the
 * prompts) without matching the flat list back to the regions.
 */
export interface RegionPolygons {
  region: Region;
  /** Empty for an open polyline; one per closed part of a multi-polygon. */
  polygons: Polygon[];
}

/** Options for {@link IRegionStore.getRegionPolygons}. */
export interface RegionPolygonsOptions {
  /** Group the polygons by the region they come from ({@link RegionPolygons}). */
  byRegion: true;
}

export interface IRegionStore {
  setRegions(
    regions: Region[],
    showRegionLabel?: boolean,
    isRegionSaveOn?: boolean,
    fillColor?: string,
    append?: boolean,
  ): void;
  /** Framework-neutral accessor — the canonical way to read current regions. */
  getRegions(): Region[];
  /** The current regions as polygons (rectangles expanded), for server requests. */
  getRegionPolygons(): Polygon[];
  /**
   * With `{ byRegion: true }`: every region, in {@link getRegions} order, with its polygons (the same
   * polygons as the flat list, in the same order).
   */
  getRegionPolygons(options: RegionPolygonsOptions): RegionPolygons[];
  /** Emits the region set whenever it changes. */
  getRegionUpdateEvent(): Observable<Region[]>;

  setSelectedShapeIndices(indices: number[]): void;
  getSelectedShapeIndices$(): Observable<number[]>;
  /** Select a specific region (by identity), highlighting it on whichever
   *  backend is rendering — Plotly sets its active-shape handles, OpenSeadragon
   *  highlights the SVG element. No-op if the region isn't in the store. */
  selectRegion(region: Region): void;
  deleteActiveShape(): void;

  getShowShapeLabel(): boolean;
  getShapeColor(): string;
  getFillColor(): string;
  getClassificationColors(): Map<string, string>;
  setClassificationColor(label: string, color: string): void;

  /** Undo the most recent region action (jit-ui#85). Restores the region set to
   *  the state before that action; up to a small fixed depth (10) is retained,
   *  so it can be invoked up to 10 times in a row. No-op when nothing is left to
   *  undo. */
  undo(): void;
  /** Re-apply the most recently undone region action. No-op when there's
   *  nothing to redo (any fresh region action clears the redo future). */
  redo(): void;
  /** Synchronous read of {@link getCanUndo$}. */
  canUndo(): boolean;
  /** Synchronous read of {@link getCanRedo$}. */
  canRedo(): boolean;
  /** Emits whether an undo step is currently available — drives the toolbar
   *  Undo button's enabled (greyed-out) state. */
  getCanUndo$(): Observable<boolean>;
  /** Emits whether a redo step is currently available — drives the toolbar
   *  Redo button's enabled (greyed-out) state. */
  getCanRedo$(): Observable<boolean>;
  /** Clear the undo/redo history (e.g. on image load/switch). */
  resetUndoHistory(): void;

  importRegions(geoJsonStr: string): Region[];
  exportRegions(regions: Region[]): void;
  getGeoJsonString(regions: Region[]): string;

  /** Begin a per-slice z-stack region session (jit-ui#93). `slices` maps each
   *  zero-based slice index to that slice's regions; the store shows `initialZ`
   *  live while holding the rest, so scrubbing swaps region sets and edits on a
   *  slice persist. `saveLayout` records how the stack persists — `combined`
   *  (one z-indexed geojson, single-file z-stack) or `per-slice-file` (folder
   *  stack). See {@link setDisplaySlice}, {@link getSliceRegions}. */
  enterStackMode(
    slices: Map<number, Region[]>,
    initialZ?: number,
    saveLayout?: 'combined' | 'per-slice-file',
  ): void;
  /** Replace every slice's regions as one undo step, during a per-slice session (a segmentation's
   *  result through the stack, say): the slice shown and the save layout stay. */
  setStackRegions?(slices: ReadonlyMap<number, Region[]>): void;
  /** The nearest slice the last undo or redo changed when it changed nothing on the slice shown
   *  (a 2D view then shows it); null otherwise. */
  getRestoredSlice?(): number | null;
  /** End the per-slice session (single-plane image, or the stack was closed). */
  exitStackMode(): void;
  /** True while a per-slice z-stack session is active. */
  isStackMode(): boolean;
  /** How the current stack persists to disk (jit-ui#93). */
  getStackSaveLayout(): 'combined' | 'per-slice-file';
  /** Swap the live region set to slice `z` (stack mode only), capturing the
   *  current slice's edits first. Called on every committed slice scrub. */
  setDisplaySlice(z: number): void;
  /** Every slice's regions for save/export, each tagged with its zero-based
   *  {@link Region.z}; the flat set outside stack mode. */
  getSliceRegions(): Region[];
  /** Slices to write on a per-slice-file save (folder stack, jit-ui#93): each
   *  slice with regions, plus slices cleared since load (empty, to overwrite).
   *  Keyed by zero-based slice index; regions tagged with their z. */
  getStackSaveSlices(): Map<number, Region[]>;
}

/** On-canvas tool modes (wand, brush, vertex eraser, zoom-to-box, SAM point). */
export interface IToolController {
  /**
   * Arm one on-canvas tool (`CanvasToolId`) with its options — the wand's
   * {@link IWandOptions}, the brush's {@link IBrushOptions} (`size` is the
   * matrix-pixel diameter of the painted disc), the eraser's `{ radius }` —
   * and disarm the one that was armed. `null`, or any id that is not a canvas
   * tool (a region draw mode such as `'drawrect'`, `'pan'`), disarms only.
   * Arming the armed tool again applies the options and keeps its work in
   * progress.
   */
  setActiveTool(id: string | null, options?: CanvasToolOptions): void;
  /** @deprecated Use `setActiveTool('wand', options)` / `setActiveTool(null)`. */
  setWandMode(active: boolean, options?: IWandOptions): void;
  setWandOptions(options: IWandOptions): void;
  clearActiveWandRegion(): void;
  /** @deprecated Use `setActiveTool('brush', options)` / `setActiveTool(null)`. */
  setBrushMode(active: boolean, options?: IBrushOptions): void;
  setBrushOptions(options: IBrushOptions): void;
  /** @deprecated Use `setActiveTool('eraseVertex', { radius })` / `setActiveTool(null)`. */
  setVertexEraserMode(active: boolean): void;
  setVertexEraserRadius(radius: number): void;
  /** @deprecated Use `setActiveTool('zoomToBox')` / `setActiveTool(null)`. */
  setZoomToBoxMode(active: boolean): void;
  /** Box-prompted SAM segmentation: segment every rectangle region into masks.
   *  Returns the number of mask regions added. (jit-ui#90) */
  segmentRectangles(): Promise<number>;
  /** Cellpose-on-crop: client slide-crop each rectangle and segment cells in it
   *  (cellpose-SAM via the host's CELL_SEGMENTER). Returns regions added.
   *  `diameterPx`: typical cell diameter in full-resolution image pixels, so each crop
   *  is rescaled to the size the segmenter works best at; omitted, crops go as they are. */
  segmentRectanglesCellpose(opts?: CellposeRunOptions): Promise<number>;
  /** Cellpose over the whole view (sci-image-visualizer#97): every cell in the view of the
   *  backend regions are edited on (the slice pane while the volume view is split), read
   *  at the scale `diameterPx` asks for rather than the zoom's (#98). Returns regions added. */
  segmentViewCellpose(opts?: CellposeRunOptions): Promise<number>;
  /**
   * The browser slide-crop (`cropImageRegion`, the crop Cellpose-SAM's rectangles use) as a
   * service: the box (image data coordinates) cut from the pixels the backend regions are
   * edited on already holds — a fresh viewport readback (OpenSeadragon, napari-js) or the
   * loaded frame (Plotly) — with where the cut-out sits in the image. `z` names a slice of
   * a stack; omitted, the slice on screen. Null when the box misses the image or that slice
   * is not in the backend's pixels (read it from the tile server then). Optional: a
   * backend without cached pixels has none.
   */
  cropImageRegion?(box: CropBox, z?: number): Promise<ImageCrop | null>;
  /**
   * The channels {@link readChannelRegion} reads: a multichannel, non-RGB image's (such as
   * fluorescence channels), in order. Null or empty for an RGB or single-channel image, or a
   * backend that cannot read them. Optional.
   */
  getReadableChannels?(): ReadableChannel[] | null;
  /**
   * Channels `channels` of the `rect` area (full-resolution pixels) of slice `z`, each as a
   * gray plane of `width × height` bytes: the channel's own 8-bit values, without the
   * display's tints, windows or hidden channels. For tools that work on chosen channels
   * (the Cell Segmentation dialog). Null when the image has no channels to read. Optional.
   */
  readChannelRegion?(
    rect: ChannelRect,
    width: number,
    height: number,
    z: number,
    channels: readonly number[],
  ): Promise<Uint8ClampedArray[] | null>;
  /**
   * µm per full-resolution pixel of the image the region tools work on (the slice pane while
   * the volume view is split), as the backend's scale bar measures it: the tile server's
   * `/tiles/info` pixel size, which some images (a spatial omics `.zarr.zip`) report while
   * their image metadata does not (sci-image-visualizer#128). Null when the backend knows
   * none; the image metadata's `mppX` is then the fallback. Optional: Plotly has no scale bar.
   */
  getMicronsPerPixel?(): number | null;
  /** Choose the registered SAM model the segment tools use (jit-ui#90 P1). */
  setSamModel(id: string): void;
  /** Toggle the interactive SAM point-prompt tool (click = +point, Shift = -).
   *  @deprecated Use `setActiveTool('samPoint')` / `setActiveTool(null)`. */
  setSamPointMode(active: boolean): void;
  /** Finalise / discard the in-progress SAM point object. */
  commitSamPoints(): void;
  clearSamPoints(): void;
}

/**
 * Controls specific to the ISOSURFACE plot type. Optional and capability-gated
 * (`ViewerFeature.Isosurface`): only a backend that renders isosurfaces exposes
 * it, via `IVisualizer.getIsosurfaceControls()`. Kept off the always-on
 * contract so consumers never call a control that's meaningless for the current
 * plot type / backend.
 */
export interface IIsosurfaceControls {
  /** Live-update the isosurface intensity band [isomin, isomax] over 0–255. */
  setIsoRange(isoMin: number, isoMax: number): void;
}

/**
 * Controls specific to the 3D plot types (SURFACE / SCATTER3D / ISOSURFACE
 * scenes). Capability-gated like {@link IIsosurfaceControls}: only a backend
 * that renders 3D scenes exposes it, via `IVisualizer.getSurface3dControls()` —
 * the deprecated top-level `setSurfaceDragMode`/`resetSurfaceCamera` silently
 * no-op on 2D-only backends.
 */
export interface ISurface3dControls {
  /** Switch the 3D scene interaction mode (orbit / turntable / pan / zoom). */
  setSurfaceDragMode(mode: string): void;
  /** Reset the 3D scene camera to its default eye position. */
  resetSurfaceCamera(): void;
  /** Toggle the 3D coordinate-axes / scale gizmo on/off. Optional — only the napari-js WebGPU
   *  volume/isosurface backend renders one (jit-ui#102). */
  setAxesVisible?(visible: boolean): void;
  /** Whether the axes gizmo is currently shown (for initializing the toggle UI). Optional. */
  axesVisible?(): boolean;
  /** Render the surface as a wireframe (edges) instead of a filled surface. Optional — only the
   *  napari-js WebGPU surface backend supports it (jit-ui#102). */
  setWireframe?(on: boolean): void;
  /** Whether the surface is currently drawn as a wireframe (for initializing the toggle UI). */
  wireframe?(): boolean;
}

/**
 * Controls specific to the LINE (intensity-profile) plot type. Capability-gated
 * like {@link IIsosurfaceControls}: only a backend that renders the line-ROI /
 * inset exposes it, via `IVisualizer.getIntensityControls()`.
 */
export interface IIntensityControls {
  /** Add another line ROI (next bright palette colour) and its inset trace.
   *  Returns the created region so the caller can select it on the active
   *  backend, or null if no image extent is known yet. */
  addProfileLine(): Region | null;
}

/** A categorical column resolved for charting: labels, codes and map colours. */
export interface SpatialCategoricalView {
  name: string;
  categories: string[];
  /** `#rrggbb` per category, index-aligned with {@link categories}. */
  colors: string[];
  /** Per-observation category index, or `NO_CATEGORY`. */
  codes: Uint16Array;
}

/**
 * How "Select from ROIs" selects: inside the volumes of the region classes picked
 * in the Region Editor (Spatial omics 3D, the regions on the dataset's reference
 * volume shown), or by the drawn regions.
 */
export type RoiSelectionMode = 'class-volumes' | 'regions';

/**
 * Controls for the SPATIAL_OMICS plot type: what the observation markers are
 * coloured by, and how they are drawn. Capability-gated like
 * {@link IIsosurfaceControls} — `getSpatialControls()` returns null unless a
 * host has bound `SPATIAL_DATA_PORT`.
 *
 * The view state is backend-neutral (it lives in the shared store, like the
 * colormap), so these controls work whichever backend is on screen.
 */
/**
 * The gene heatmap of a dataset, as the port serves it ({@link SpatialDataPort.getGeneHeatmap}
 * and its siblings), for one categorical column at a time.
 */
export interface SpatialGeneHeatmapAccess {
  info(column: string): Promise<SpatialGeneHeatmap>;
  means(column: string): Promise<SpatialGeneHeatmapMeans>;
  order(column: string): Promise<Uint32Array>;
  tile(
    column: string,
    cx: number,
    gy: number,
    tx: number,
    ty: number,
    scale: SpatialGeneHeatmapScale,
  ): Promise<Float32Array>;
}

export interface ISpatialControls {
  /** The dataset being visualized, or null. Drives the column/gene pickers and
   *  the legend. */
  getDataset$(): Observable<SpatialDataset | null>;
  /** Current display state (colour source, point scale, opacity, scaling). */
  getViewState$(): Observable<SpatialViewState>;
  /** Synchronous read, for seeding a control's initial value. */
  viewState(): SpatialViewState;
  /** Patch the display state; the markers rebuild without remounting the scene. */
  setViewState(partial: Partial<SpatialViewState>): void;
  /** Colour by an annotation column. Rejects for an unknown column. */
  colorByColumn(name: string): void;
  /** Colour by a gene; its vector is fetched on demand. */
  colorByFeature(name: string): void;
  /** Clear the colour source — every observation renders in one neutral colour. */
  clearColorBy(): void;
  /** Typeahead over feature names, for datasets too wide to inline the list. */
  searchFeatures(query: string, limit?: number): Promise<string[]>;
  /** Per-category display colours for a categorical column, index-aligned with
   *  its `categories` — the legend's swatches, resolved the same way the
   *  renderer resolves them so the two cannot disagree. */
  categoryColors(name: string): Promise<string[]>;

  // ── values, for the 1-D charts ────────────────────────────────────────
  /**
   * The values behind a colour source, index-aligned with the observations.
   * Rejects for a categorical column — there is nothing continuous to chart.
   */
  continuousValues(source: SpatialColorBy): Promise<Float32Array>;
  /**
   * A categorical column's categories, per-observation codes and display
   * colours — everything a grouped violin/box needs, with the colours resolved
   * the same way the map resolves them.
   */
  categoricalView(column: string): Promise<SpatialCategoricalView>;

  /**
   * One embedding's coordinates — a UMAP, t-SNE or PCA plane over the same observations.
   *
   * Optional, and absent when the data source serves none: `SpatialDataPort.getEmbedding`
   * is itself optional, so a panel must be able to ask whether this exists rather than
   * calling it and catching.
   */
  getEmbedding?(name: string): Promise<SpatialEmbedding>;
  /** Names of the categorical columns available to group by. */
  categoricalColumns(): string[];
  /**
   * Import a cell grouping (CSV/TSV of `cell_id`, `group`) as a new categorical column.
   * Optional: only data sources that can join cell ids implement it.
   */
  importGroups?(label: string, table: string): Promise<{ column: CategoricalColumnMeta; matched: number }>;
  /** Transcript totals per gene — for the points estimate. Optional. */
  transcriptCounts?(genes: string[]): Promise<SpatialTranscriptCounts>;
  /** Marker genes of each group of a categorical column. Optional (see the port). */
  markerGenes?(column: string, perGroup?: number): Promise<SpatialMarkerGenes>;
  /** The gene heatmap: every gene against every cell, by group. Optional (see the port). */
  geneHeatmap?: SpatialGeneHeatmapAccess;
  /** Transcripts of each selected gene in the current view, or null when not known
   *  (all genes at once, transcripts off, or a selection zoomed out on a dataset without the
   *  pyramid's per-gene levels, where clusters are drawn from summed density grids). */
  getGeneCountsInView$?(): Observable<Record<string, number> | null>;
  /** Estimated transcripts in view for the current selection, against the marker budget. */
  getTranscriptEstimate$?(): Observable<{ points: number; max: number } | null>;
  /** The density map's colour window in use (auto-derived or set) and its densest bin. */
  getDensityStats$?(): Observable<{ lo: number; hi: number; max: number } | null>;
  /** True while the observation gene filter could not be applied (an expression read failed):
   *  the observations then still show the last filter that could be. */
  getGeneFilterFailed$?(): Observable<boolean>;
  /** The 3D view's individual cells as they stand (null: none are drawn). Optional. */
  getCells3dStatus$?(): Observable<Cells3dStatus | null>;
  /**
   * Whether the dataset's region set (a 3D segmentation's) is attached and placed among the
   * observations, so the 3D view can show the cells: not until its source opened with its planes,
   * and never when it could not be or was not attached. Optional: without it, the dataset naming a
   * set is taken for it.
   */
  getCells3dAvailable$?(): Observable<boolean>;
  /**
   * The transcripts of the selection, by gene, kept up to date as the selection, the picked
   * classes, the regions or the plane shown change (see {@link TranscriptsInSelection}). Optional:
   * only a dataset with tiled transcripts has it.
   */
  getTranscriptsInSelection$?(): Observable<TranscriptsInSelection>;
  /**
   * The observations of the same selection, by group, kept up to date as it changes (see
   * {@link ObservationsInSelection}). Optional.
   */
  getObservationsInSelection$?(): Observable<ObservationsInSelection>;
  /**
   * The z positions of the sections the dataset was imaged at, ascending — or
   * null when its z is continuous rather than sectioned (so there are no sections
   * to offer) or when there is no dataset.
   *
   * Lets a panel offer "one section at a time" for the 3D cloud only where that
   * means something, and label the chosen one. Scanned once per dataset.
   */
  sampledSections(): Float32Array | null;

  // ── selection ─────────────────────────────────────────────────────────
  /** The current selection. Empty means "nothing selected", in which case the
   *  whole tissue renders normally rather than everything being muted. */
  getSelection$(): Observable<SpatialSelectionMask>;
  /**
   * Select every observation inside the currently-drawn regions (their union).
   * Reuses the existing ROI tools — rectangle, polygon, freehand, wand, brush —
   * so there is no separate marquee to learn. In the 3D cloud, the region classes
   * picked in the Region Editor (see {@link getPickedRegionClasses$}) select the
   * observations inside their volumes instead, when the regions sit on the
   * dataset's reference volume; without a pick, the lassos drawn over the cloud.
   * Resolves how many were selected — or null when it was superseded while the
   * classes' outlines were read (a newer selection, a Clear, another dataset, view
   * or pick), in which case nothing was published.
   */
  selectFromRegions(): Promise<number | null>;
  /**
   * How {@link selectFromRegions} would select now: inside the picked classes'
   * volumes, or by the drawn regions. The rule it runs by, so a panel describing
   * the button can never disagree with what it does.
   */
  roiSelectionMode?(): RoiSelectionMode;
  /**
   * The region classes the region selection was picked as (a class tree node with
   * its subclasses, a surface clicked in 3D); [] for any other selection.
   */
  getPickedRegionClasses$?(): Observable<readonly string[]>;
  /** Select every observation in one category of a categorical column — the
   *  legend click. Rejects for an unknown or continuous column. */
  selectCategory(column: string, categoryIndex: number): Promise<number>;

  /**
   * Select an explicit set of observations, replacing any current selection.
   *
   * For a linked plot: lassoing points in an embedding is a selection OF observations,
   * and every other view — the map, the distributions — reads the same mask, so brushing
   * one lights up the rest. Returns how many were selected.
   */
  selectIndices(indices: Iterable<number>): number;
  clearSelection(): void;
}

/** Display options (colormap/LUT, reverse scale, image metadata). */
export interface IDisplayOptions {
  getColormap(): Observable<ColormapNode | null>;
  setColormap(colormap: ColormapNode): void;
  getColormapOptions(): ColormapNode[];
  getReverseScale(): Observable<boolean>;
  setReverseScale(reverse: boolean): void;
  /** Publish the current image's metadata. `imageKey` (its file name) lets the
   *  channel state survive a re-plot of the same image but not a switch to another. */
  setImageMeta(imageMeta: IImageMetadata[], imageKey?: string): void;
  getImageMeta(): Observable<IImageMetadata[]>;
}

/**
 * The part of intensity sampling a rendering backend owns: where its view settled.
 * What `IViewerBackend.getIntensitySampling()` returns.
 */
export interface IIntensityViewportSource {
  /** Visible-region changes (image-pixel coords), emitted when the view settles,
   *  so the inset can re-sample at the current zoom. */
  getViewportChange$(): Observable<{ x: number; y: number; width: number; height: number }>;
}

/**
 * Intensity-profile sampling (the line ROIs' inset), from `IVisualizer.getIntensitySampling()`.
 * The sampling itself is backend-neutral (the library's IntensityProfileService
 * samples whatever image is on screen); the viewport-change signal comes from the
 * backend that draws the image (OpenSeadragon and napari-js report it; Plotly
 * re-samples its high-def zoom crops inline instead).
 */
export interface IIntensitySampling extends IIntensityViewportSource {
  /** Load the current image/slice's pixels so the line-ROI profiles have data
   *  (a backend with no frames of its own: OpenSeadragon, napari-js). */
  ensureIntensitySampling(imageInfo: IImageInfo, zIndex: number): Promise<void>;
  /** Re-sample the profiles from a fresh crop of the given image-pixel ROI at
   *  display resolution. */
  refreshIntensitySamplingForRoi(x: number, y: number, width: number, height: number, zIndex: number): void;
}

/**
 * The 2D view options of a tiled image viewer: the overview navigator and image
 * smoothing. OpenSeadragon's, mirrored by napari-js's 2D views; Plotly has neither.
 * Capability-gated: `IViewerBackend.getOsdViewOptions()` is null on a backend
 * without them.
 */
export interface IOsdViewOptions {
  /** Show/hide the overview navigator (the minimap). Applied when the viewer is
   *  (re)created, and toggled live when one is already mounted. */
  setNavigatorVisible(visible: boolean): void;
  /** Image smoothing (bilinear interpolation). `false` = nearest-neighbour, so
   *  zooming past 1:1 shows crisp pixel blocks (pixel-level inspection). Applied
   *  at viewer creation and live (with a redraw) when one is mounted. */
  setImageSmoothingEnabled(enabled: boolean): void;
}

/**
 * The 3D decimate factor of a volume renderer (napari-js WebGPU): 1 = full
 * resolution … 8 = ⅛ per axis. Capability-gated: null on a backend without one.
 */
export interface IVolumeResolution {
  /** The current factor (to initialize the Resolution control). */
  get(): number;
  /** Set the factor (rounded, at least 1). Takes effect on the next (re)load —
   *  the host re-plots after calling it, since it changes the fetched data. */
  set(scale: number): void;
}

/** A Cellpose-SAM run's options (see {@link IVisualizer.segmentViewCellpose}). */
export interface CellposeRunOptions {
  /** Typical cell diameter in full-resolution image pixels; omitted or 0: the pixels as displayed. */
  diameterPx?: number | null;
  /** Cells with a smaller area, in full-resolution image pixels, are dropped. */
  minAreaPx?: number | null;
  /** Cells with a larger area, in full-resolution image pixels, are dropped; omitted or 0: none. */
  maxAreaPx?: number | null;
}

/**
 * The host-facing composite contract, implemented by the router (`VISUALIZER`). A
 * rendering backend implements {@link IViewerBackend} instead.
 */
export interface IVisualizer
  extends IDataRenderer, IRegionStore, IToolController, IDisplayOptions, IIntensitySampling {
  readonly capabilities: ViewerCapabilities;
  /** This backend's region renderer. May be null until a plot is mounted
   *  (OpenSeadragon). Drives region draw/select modes uniformly. */
  getRegionOverlay(): IRegionOverlay | null;
  /**
   * Attach a spatial dataset's region set (a 3D segmentation's cells, see
   * `SpatialDataPort.openRegionSet`) to its image, the one plotted, beside the image's own regions;
   * once per image and `key`. Resolves whether it is attached. Optional: the router's.
   */
  attachDatasetRegionSet?(open: () => Promise<RegionSource>, key: string): Promise<boolean>;
  /**
   * The spatial dataset no longer names the attached region set (it was cleared, or another was
   * selected) while its image is still plotted: take down what the set brought to the views (its
   * planes, its cells and surfaces in 3D) unless `keep` is its key. Its regions stay the image's,
   * with what was taken from or deleted in them, as on another image: the same set attached again
   * is restored as it was. Optional: the router's.
   */
  releaseDatasetRegionSet?(keep: string | null): void;
  /**
   * The planes of that region set (its `sliceZ`) while they slice the plotted image, an image of
   * one plane; null otherwise. The host's slice slider runs over them: each position shows that
   * plane's regions and, in the 2D spatial view, its observations and transcripts. Optional: the
   * router's.
   */
  getDatasetPlanes$?(): Observable<readonly number[] | null>;
  /** Split a volume view: the displayed slice, with every region tool, in the div `div` beside
   *  the 3D view; null closes it. Resolves whether the slice shows. Optional: the router's. */
  setSliceEditor?(div: string | null): Promise<boolean>;
  /** The slice editor's sections through x and y (nulls while it is closed). Optional: the router's. */
  getSectionViews$?(): Observable<SectionViews>;
  /** Move the slice editor's section plane through `axis` to `at` (image px). */
  setSectionPlane?(axis: SectionAxis, at: number): void;
  /** The slice picked by dragging the z plane in the volume (the host shows it). */
  getSliceDrag$?(): Observable<number>;
  /** Isosurface controls when this backend advertises `ViewerFeature.Isosurface`,
   *  else null — so consumers gate on the returned object, not a no-op method. */
  getIsosurfaceControls(): IIsosurfaceControls | null;
  /** Intensity (line-ROI) controls when the backend renders the LINE plot type,
   *  else null. */
  getIntensityControls(): IIntensityControls | null;
  /** 3D scene controls when this backend renders 3D plot types, else null —
   *  the capability-gated replacement for the deprecated top-level
   *  `setSurfaceDragMode`/`resetSurfaceCamera`. */
  getSurface3dControls(): ISurface3dControls | null;
  /** The navigator / image-smoothing options. Never null on the router: a setting
   *  applies to every backend that has them (OpenSeadragon, napari-js), so it can
   *  be set before the first render and survives a backend switch. */
  getOsdViewOptions(): IOsdViewOptions;
  /** The 3D decimate factor of the backend on screen, or null when it has none
   *  (only napari-js renders volumes). */
  getVolumeResolution(): IVolumeResolution | null;
  /** Intensity-profile sampling, whichever backend is on screen. */
  getIntensitySampling(): IIntensitySampling;
  /** @deprecated Use `getIntensitySampling().ensureIntensitySampling()`. */
  ensureIntensitySampling(imageInfo: IImageInfo, zIndex: number): Promise<void>;
  /** @deprecated Use `getIntensitySampling().refreshIntensitySamplingForRoi()`. */
  refreshIntensitySamplingForRoi(x: number, y: number, width: number, height: number, zIndex: number): void;
  /** @deprecated Use `getIntensitySampling().getViewportChange$()`. */
  getViewportChange$(): Observable<{ x: number; y: number; width: number; height: number }>;
  /** Spatial-omics controls when a `SPATIAL_DATA_PORT` is bound, else null.
   *  Optional: only the routing service implements it, since the state is shared
   *  rather than owned by any one backend. */
  getSpatialControls?(): ISpatialControls | null;
  /** The viewport a contributed plot mode draws over, when the backend on
   *  screen can provide one (OpenSeadragon), else null. Optional: backends that
   *  no contributed mode rides on need not implement it. */
  getPlotModeViewport?(): PlotModeViewport | null;
  /** Binned intensity histogram for a channel from the currently-displayed
   *  pixels, or null when none are available. Feeds the Channels & Histogram
   *  pane. */
  getHistogram(channelIndex: number, bins: number): IHistogram | null;
  /** Async histogram stream — native bit depth for >8-bit images (server), else
   *  the 8-bit client histogram. */
  getHistogram$(channelIndex: number, bins: number): Observable<IHistogram | null>;
  /** Export the displayed image, composited with the current display settings,
   *  as a publication-ready PNG download. */
  exportComposite(): void;
  /** Export the underlying image data as a data-preserving multi-band TIFF
   *  (native bit depth). No-op on backends that can't provide it. */
  exportData(): void;
  /**
   * The view is going away (the `<visualizer>` is destroyed): drop what is bound to
   * it — the on-screen viewer, its render loop and view subscriptions — so nothing
   * outlives the view. Service-lifetime state (stores, the backends' own store
   * subscriptions) is untouched, so a later view on the same chain renders normally.
   */
  detach(): void;
  /** @deprecated Use {@link detach}, which this delegates to. */
  unsubscribe(): void;
}

/**
 * What a rendering backend implements (Plotly, OpenSeadragon, napari-js): rendering,
 * the viewport, pixel readback, export, loading state and its on-canvas tools, plus
 * capability-gated getters for what only some backends have.
 *
 * It is the backend-facing half of {@link IVisualizer}. Region and display state are
 * not here: they live in the shared `RegionStore` / `VisualizerStore`, which the router
 * serves to hosts directly; a backend draws them by subscribing to the stores' events.
 * Hosts keep depending on `IVisualizer` (the router's composite), never on a backend.
 */
export interface IViewerBackend extends IToolController {
  readonly capabilities: ViewerCapabilities;

  // ── render lifecycle ──────────────────────────────────────────────────
  load(imageInfo: IImageInfo, zIndex: number, signal?: AbortSignal): Promise<LoadedImage>;
  plot(
    plotDiv: string,
    imageLoaded: unknown,
    imageInfo: IImageInfo,
    screenHeight: number,
    plotType: PlotType,
    inPlace?: boolean,
  ): Promise<boolean>;
  reset(): void;
  relayout(trueImageSize?: number[]): void;
  /** The view is going away: release what is bound to it. */
  detach(): void;
  /** Stop streaming frames (volume assembly / surface preload). Optional: only
   *  backends that stream a z-stack do work here. */
  cancelLoading?(): void;

  // ── viewport ─────────────────────────────────────────────────────────
  zoomIn(): void;
  zoomOut(): void;
  setDragMode(mode: string | false): void;
  fitToView(): void;
  /** @see IDataRenderer.resetAxes */
  resetAxes(): void;
  /**
   * The part of the image on screen, in level-0 image px and clamped to the image, so that
   * switching to another backend can keep it; null when the view shows no 2D image (a 3D or
   * chart plot type). Optional: a backend without it starts every view on the whole image.
   */
  getVisibleImageRect?(): PlotModeRect | null;
  /** Pan and zoom so `rect` (level-0 image px) fills the view; a no-op where the view shows
   *  no 2D image. Optional, like {@link getVisibleImageRect}. */
  showImageRect?(rect: PlotModeRect): void;
  setZIndex(zIndex: number): void;
  setShowStack(showstack: boolean): void;
  /** Emits whenever the backend fits the view. */
  getAutoscaleEvent(): Observable<unknown>;
  isStackLoading(): Observable<boolean>;
  getStackLoadingProgress(): Observable<number>;

  // ── pixels, histogram, export ─────────────────────────────────────────
  getTrueImageSize(): { width: number; height: number } | null;
  getCurrentImage(): Promise<Image | null>;
  getDisplayedPixelData(): PixelData | null;
  getDisplayedSourceRect(): { x: number; y: number; width: number; height: number } | null;
  getHistogram(channelIndex: number, bins: number): IHistogram | null;
  getHistogram$(channelIndex: number, bins: number): Observable<IHistogram | null>;
  /** Whether the slices of the stack on screen share one scale, or null where they cannot
   *  (see `IChannelHistogramApi.getStackWindow$`). Optional: absent is null. */
  getStackWindow?(): boolean | null;
  downloadImage(): void;
  exportComposite(): void;
  exportData(): void;

  // ── capability-gated surfaces (null / absent where the backend lacks the feature) ──
  getRegionOverlay(): IRegionOverlay | null;
  getIsosurfaceControls(): IIsosurfaceControls | null;
  getSurface3dControls(): ISurface3dControls | null;
  getIntensityControls(): IIntensityControls | null;
  getPlotModeViewport?(): PlotModeViewport | null;
  /** Navigator / image smoothing, or null when the backend has neither (Plotly). */
  getOsdViewOptions(): IOsdViewOptions | null;
  /** The 3D decimate factor, or null when the backend renders no volumes. */
  getVolumeResolution(): IVolumeResolution | null;
  /** Where the view settled, for the intensity inset's re-sampling; null when the
   *  backend re-samples on its own (Plotly's high-def zoom). The sampling itself is
   *  the router's (IntensityProfileService). */
  getIntensitySampling(): IIntensityViewportSource | null;
}

/**
 * What a mounted `<visualizer>` hands its host through
 * `ImageStatePort.setDiagram()` — a small, typed surface rather than the component
 * itself, whose every public member would otherwise be de-facto API. Cleared
 * (`setDiagram(null)`) when the visualizer is destroyed. Hosts that can inject
 * {@link VISUALIZER} / `REGION_EDITOR_API` directly need not use it at all.
 */
export interface VisualizerHandle {
  /** The visualizer chain this `<visualizer>` renders through. */
  readonly visualizer: IVisualizer;
  /** @deprecated Use {@link visualizer}. Kept for hosts that read the component's
   *  former `plotService` field off the registered object. */
  readonly plotService: IVisualizer;
  /** Whether any region (annotation or intensity line) exists on the current image. */
  hasRegions(): boolean;
  /** The current regions as polygons, for a server request (crop / processing). */
  getRegionPolygons(): Polygon[];
  /** The polygons grouped by region (see {@link IRegionStore.getRegionPolygons}). */
  getRegionPolygons(options: RegionPolygonsOptions): RegionPolygons[];
}

/**
 * DI token for the active visualization backend. Bind it (`useExisting`) to the
 * `RoutingVisualizerService`, which selects Plotly vs OpenSeadragon per plot
 * type. Consumers — including this library's own `VisualizerComponent` —
 * inject `IVisualizer` through this token rather than the concrete router, so
 * the routing/fallback implementation can change without touching constructors.
 */
export const VISUALIZER = new InjectionToken<IVisualizer>('VISUALIZER');
