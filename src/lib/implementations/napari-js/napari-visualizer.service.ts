import { Inject, Injectable, NgZone, Optional, inject } from '@angular/core';
import type { CellposeRunOptions, CropBox, ImageCrop } from '../../contracts/visualizer.contract';
import { Observable, BehaviorSubject, Subject, map, of } from 'rxjs';
import { Image } from 'image-js';
import { saveAs } from 'file-saver';
import { Viewer } from 'napari-js';

import { IImageInfo } from '../../contracts/image.contract';
import { IHistogram } from '../../contracts/channel-histogram-api.contract';
import { CanvasToolId, Cells3dStatus } from '../../contracts/display-types';
import { IRegionOverlay } from '../../contracts/region-overlay.contract';
import { SpatialObservations } from '../../contracts/spatial-dataset.contract';
import { SPATIAL_DATA_PORT, SpatialDataPort } from '../../contracts/ports/spatial-data.port';
import { TILE_ACCESS_PORT, TileAccessPort } from '../../contracts/ports/tile-access.port';
import { VIZ_CONFIG, VizConfig } from '../../contracts/viz-config';
import { ICellSegmenter, CELL_SEGMENTER } from '../../contracts/cell-segmenter.contract';
import { ViewerCapabilities, ViewerFeature, capabilitiesOf } from '../../contracts/capabilities.contract';
import {
  PlotType,
  PlotTypeDescriptor,
  PLOT_TYPE_DESCRIPTORS,
  NAPARI_DEFAULT_DECIMATE,
  isNapari3d,
  isNapariIsosurface,
  isNapariScatter,
  isNapariScatter3d,
  isNapariSurface,
  isSpatialOmics,
  isSpatialOmics3d,
} from '../../contracts/plot-type';
import {
  IViewerBackend,
  PixelData,
  IIsosurfaceControls,
  IIntensityControls,
  ISurface3dControls,
  IOsdViewOptions,
  IVolumeResolution,
  IIntensityViewportSource,
} from '../../contracts/visualizer.contract';
import { VisualizerStore } from '../../store/visualizer-store.service';
import { RegionStore } from '../../store/region-store.service';
import { SpatialSelectionStore } from '../../store/spatial-selection.service';
import { CanvasToolManager } from '../../toolbar/tool-kit/canvas-tool-manager';
import { WandService } from '../../toolbar/wand/wand.service';
import { SamToolService } from '../../toolbar/segmentation/sam-tool.service';
import { SamPointToolService } from '../../toolbar/segmentation/sam-point-tool.service';
import { CellSegmentToolService } from '../../toolbar/segmentation/cell-segment-tool.service';
import { BaseStoreVisualizer } from '../base-store-visualizer';
import { canShareStackWindow, throwIfAborted } from '../tile-server';
import { inNativeUnits } from './napari-helpers';
import { SimpleSliceAccessService } from '../simple-slice-access.service';
import { ZOOM_BUTTON_STEP } from '../osd/osd-zoom';
import { NAPARI_WHEEL_ZOOM_SPEED } from './napari-zoom';
import { TranscriptEstimate } from './napari-spatial-tiles';
import { NapariTileClient } from './napari-tile-client';
import { NapariDisplayState } from './napari-display-state';
import { LoadingBadgeState } from './napari-loading-state';
import { NapariToolBridge } from './napari-tool-bridge';
import { cameraDragMode } from './napari-axes-gizmo';
import { NapariScene, NapariSettings, SceneContext, VolumeVoxelsOnScreen } from './napari-scene';
import type { PlaneAxis, SlicePlanes } from './napari-volume-slice-planes';
import type { RegionMesh3D } from './napari-volume-region-meshes';
import { Image2dScene, ScatterRegionsScene } from './napari-image-2d-scene';
import { Scatter3dScene, VolumeScene } from './napari-volume-scene';
import { SurfaceScene } from './napari-surface-scene';
import { SpatialSession } from './napari-spatial-scene';
import { Spatial2dScene } from './napari-spatial-2d-scene';
import { Spatial3dScene } from './napari-spatial-3d-scene';

/** Opaque handle from {@link NapariVisualizerService.load}, passed back to plot(). */
interface NapariLoaded {
  imageInfo: IImageInfo;
  z: number;
  /** Must match `IImageInfo.fileName` — the render orchestrator drops the result if the
   *  handle's `filename` doesn't match the requested image (guards against stale clicks). */
  filename: string;
}

/**
 * The WebGPU image backend, built on the published `napari-js` library (jit-ui#102: a
 * browser-based napari shipped as a JS library, alongside OpenSeadragon for images and Plotly
 * for 3D).
 *
 * One scene is mounted per {@link plot}, chosen by plot type:
 *  - **2D image** (and the region-centroid scatter and spatial-omics views over it): pyramidal
 *    `TiledSource`s against the jit-service `/tile` endpoint when `/tiles/info` describes the
 *    image, else a single stitched level (`tiled:false` stacks fetch each slice's own URL);
 *    multichannel additive tints, grayscale colormap or RGB; scale bar, navigator, region
 *    overlay and the shared pixel tools (wand, brush, eraser, zoom-to-box, SAM/cellpose).
 *  - **Volume / isosurface / 3D scatter / surface**: slices assembled into a decimated volume
 *    (or one height field per slice), with the axes gizmo and the Z-height handle.
 *  - **Spatial omics 2D / 3D**: observation markers or a 3D cloud, gene maps, density volumes,
 *    level-of-detail tiles, hover tooltip and click-to-select.
 *
 * Per-channel histograms come from the client data, or from the server's `/histogram` for
 * >8-bit images; TIFF export from `/export/tiff`. Region state and display options delegate to
 * the shared {@link RegionStore} / {@link VisualizerStore} through {@link BaseStoreVisualizer},
 * exactly as OSD does. napari-js's render loop and the hot pointer paths run outside the
 * Angular zone.
 */
@Injectable({ providedIn: 'root' })
export class NapariVisualizerService extends BaseStoreVisualizer implements IViewerBackend {
  readonly capabilities: ViewerCapabilities = capabilitiesOf([
    ViewerFeature.ImageDisplay,
    ViewerFeature.StackSlider,
    ViewerFeature.PixelReadback,
    ViewerFeature.Surface3D,
    ViewerFeature.Isosurface,
  ]);

  /** The jit-service tile server: descriptor, slices, tiled sources, histograms, export. */
  private readonly tileClient: NapariTileClient;
  /** napari-js's render loop and the hot pointer/timer paths run outside the Angular zone
   *  (NAPARI-SVC-25); what they produce for the UI re-enters it through {@link inZone}. */
  private readonly zone = inject(NgZone);

  private viewer: Viewer | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private host: HTMLElement | null = null;
  private loaded: NapariLoaded | null = null;
  /** For the panel: the transcripts-in-view estimate and the density window in use. */
  readonly transcriptEstimate$ = new BehaviorSubject<TranscriptEstimate | null>(null);
  /** Transcripts of each selected gene in view (see NapariSpatialTileLayers.geneCountsIn). */
  readonly geneCountsInView$ = new BehaviorSubject<Record<string, number> | null>(null);
  readonly densityStats$ = new BehaviorSubject<{ lo: number; hi: number; max: number } | null>(null);
  /** The observation gene filter could not be applied (an expression read failed). */
  readonly geneFilterFailed$ = new BehaviorSubject<boolean>(false);
  /** The 3D view's individual cells as they stand (see Spatial3dCells), for the panel. */
  readonly cells3dStatus$ = new BehaviorSubject<Cells3dStatus | null>(null);
  /** "x reloading…" at the bottom of the canvas: the tile layers' loads and the observations'. */
  private readonly badge = new LoadingBadgeState();
  /** The store's display state (colormap, reverse, invert) and the colormaps derived from it. */
  private readonly display: NapariDisplayState;
  /**
   * The mounted scene's lifetime: aborted by {@link reset}, so everything a plot starts — its
   * descriptor poll, its tile fetches, its badge counts, its awaits — can tell that a newer plot
   * has replaced it. A tile that settles after a reset belongs to the aborted scene and leaves the
   * new scene's count alone.
   */
  private lifetime = new AbortController();
  /** What {@link plot} mounted, while it is mounted. */
  private scene: NapariScene | null = null;
  /** Whether the scene draws a whole stack at once (volume, isosurface, 3D scatter). */
  private volumeType = false;
  /** The server has yet to say whether the volume's slices share a scale (askStackWindow). */
  private askingStackWindow = false;
  /** Region reconstructions to show in a volume view, kept across re-plots of their image. */
  private regionMeshes: readonly RegionMesh3D[] = [];
  /** The image (file name) {@link regionMeshes} were built from. */
  private regionMeshesImage: string | undefined;
  /** Where {@link regionMeshes}' slices are, when their region set says (see setRegionMeshes). */
  private regionPlanes: readonly number[] | null = null;
  /** The plane of {@link regionPlanes} the 2D spatial view shows (see setRegionPlane). */
  private regionPlane = 0;
  /** The classes the spatial 3D view draws as individual cells (see setRegionCells). */
  private regionCells: readonly string[] | null = null;
  /** The keys of the reconstructions highlighted. */
  private regionHighlight: readonly string[] = [];
  /** The keys of the reconstructions hidden. */
  private regionHidden: readonly string[] = [];
  /** The planes of the sections beside a volume view, or none. */
  private slicePlanes: SlicePlanes = { x: null, y: null, z: null };
  /** A section's plane dragged in the volume (see {@link getSlicePlaneMove$}). */
  private readonly slicePlaneMove$ = new Subject<{ axis: PlaneAxis; value: number }>();
  /** Clicks on the reconstructions (see {@link getRegionMeshPick$}). */
  private readonly regionMeshPick$ = new Subject<{ key: string | null; additive: boolean }>();
  /** Spatial state that outlives a scene (latest data, windows, estimated gene-map fields). */
  private readonly spatial: SpatialSession;
  /** Viewer settings that outlive a scene. */
  private readonly settings: NapariSettings = {
    resolutionScale: NAPARI_DEFAULT_DECIMATE,
    navigatorVisible: true,
    imageSmoothing: false,
    axesVisible: true,
    surfaceDragMode: 'rotate',
    surfaceWireframe: false,
    volumeZScale: 1,
    spatialZScale: 1,
  };
  /**
   * Frame loading (volume assembly, surface preload): aborted by {@link reset} AND by
   * {@link cancelLoading}, so a Cancel actually stops fetching frames instead of running to
   * completion in the background, while the scene itself stays mounted. (Latest-wins WITHIN a
   * scene — a scrub, a colour rebuild, a hover-source fetch — is each scene's own business.)
   */
  private loading = new AbortController();
  /** The image's full-resolution size as the last scene drew it (it outlives the scene). */
  private imageW = 0;
  private imageH = 0;
  /** The region overlay, the pixel tools and the displayed-pixel readback they read. */
  private readonly tools: NapariToolBridge;
  /** This backend's own wand, brush, eraser, zoom-to-box and SAM point tools. */
  protected readonly canvasTools: CanvasToolManager;
  private readonly stackLoading$ = new BehaviorSubject<boolean>(false);
  private readonly stackLoadingProgress$ = new BehaviorSubject<number>(0);
  private readonly autoscaleEvent$ = new Subject<unknown>();
  private readonly viewportChange$ = new Subject<{
    x: number;
    y: number;
    width: number;
    height: number;
  }>();

  constructor(
    @Inject(TILE_ACCESS_PORT) private readonly tiles: TileAccessPort,
    store: VisualizerStore,
    regionStore: RegionStore,
    wandService: WandService,
    private readonly samTool: SamToolService,
    private readonly samPointTool: SamPointToolService,
    private readonly cellSegmentTool: CellSegmentToolService,
    @Optional() @Inject(CELL_SEGMENTER) private readonly cellSegmenter: ICellSegmenter | null,
    private readonly simpleStack: SimpleSliceAccessService,
    @Inject(VIZ_CONFIG) config: VizConfig,
    // Optional: only a host that serves spatial-omics data provides it, and
    // without it the SPATIAL_OMICS plot type is never offered anyway.
    @Optional() @Inject(SPATIAL_DATA_PORT) spatialData: SpatialDataPort | null = null,
    selectionStore: SpatialSelectionStore | null = null,
  ) {
    super(regionStore, store);
    this.tileClient = new NapariTileClient(tiles, simpleStack, config.slideCropServer);
    this.tileClient.startScene(this.lifetime.signal);
    this.display = new NapariDisplayState(store);
    this.spatial = new SpatialSession(spatialData, selectionStore, {
      continuousLut: (view) => this.display.spatialLut(view),
      // These follow the camera, which moves outside the zone; the panel reads them.
      estimateChanged: (e) => this.inZone(() => this.transcriptEstimate$.next(e)),
      geneCountsChanged: (c) => this.inZone(() => this.geneCountsInView$.next(c)),
      densityChanged: (d) => this.inZone(() => this.densityStats$.next(d)),
      geneFilterFailed: (failed) => this.inZone(() => this.geneFilterFailed$.next(failed)),
      cells3dStatus: (status) => this.inZone(() => this.cells3dStatus$.next(status)),
      loadingChanged: (layers) => this.badge.setTileLayers(layers),
    });
    this.tools = new NapariToolBridge(
      {
        viewer: () => this.viewer,
        host: () => this.host,
        canvas: () => this.canvas,
        imageSize: () => this.getTrueImageSize(),
        frameIndex: () => this.loaded?.z ?? 0,
        fileName: () => this.loaded?.filename,
        // Reached from timers armed outside the zone; subscribers are UI.
        viewportChanged: (rect) => this.inZone(() => this.viewportChange$.next(rect)),
        outsideZone: (fn) => this.zone.runOutsideAngular(fn),
        inZone: (fn) => this.inZone(fn),
      },
      { regionStore, wandService, samTool, samPointTool, cellSegmentTool, cellSegmenter },
    );
    this.canvasTools = this.tools.canvasTools;
  }

  /** Run `fn` inside the Angular zone: for output (subjects the UI renders, store writes)
   *  produced by work that runs outside it. */
  private inZone<T>(fn: () => T): T {
    return NgZone.isInAngularZone() ? fn() : this.zone.run(fn);
  }

  /** What a scene is built from (see {@link SceneContext}). */
  private sceneContext(viewer: Viewer, host: HTMLElement, canvas: HTMLCanvasElement): SceneContext {
    return {
      viewer,
      host,
      canvas,
      signal: this.lifetime.signal,
      loading: () => this.loading.signal,
      info: () => this.loaded?.imageInfo,
      z: () => this.loaded?.z ?? 0,
      tiles: this.tileClient,
      display: this.display,
      badge: this.badge,
      tools: this.tools,
      store: this.store,
      regionStore: this.regionStore,
      settings: this.settings,
      stack: {
        loading: (on) => this.stackLoading$.next(on),
        progress: (percent) => this.stackLoadingProgress$.next(percent),
      },
      imageSize: () => ({ width: this.imageW, height: this.imageH }),
      setImageSize: (width, height) => {
        this.imageW = width;
        this.imageH = height;
      },
      fitCameraSoon: () => this.fitCameraSoon(),
      outsideZone: (fn) => this.zone.runOutsideAngular(fn),
      inZone: (fn) => this.inZone(fn),
      regionMeshPicked: (key, additive) => this.regionMeshPick$.next({ key, additive }),
      slicePlaneMoved: (axis, value) => this.slicePlaneMove$.next({ axis, value }),
    };
  }

  // ── IDataRenderer: load / render / viewport ───────────────────────────────
  /**
   * Record the image to draw. No network work happens here — the descriptor poll and the tile,
   * volume and spatial fetches all run in {@link plot} under its scene signal, which a newer plot,
   * {@link reset} or `cancelLoading()` aborts — so `signal` is only checked: an already-aborted
   * load rejects with an `AbortError` and leaves the recorded image alone.
   */
  async load(imageInfo: IImageInfo, zIndex: number, signal?: AbortSignal): Promise<NapariLoaded> {
    throwIfAborted(signal);
    // Keeps SimpleSliceAccessService's blob cache in sync even when the user
    // switches backends (e.g. OSD Image → napari Volume) on the same file —
    // whichever backend loads a genuinely different file first evicts it.
    this.simpleStack.noteActiveFile(imageInfo.fileName);
    this.loaded = { imageInfo, z: zIndex, filename: imageInfo.fileName };
    return this.loaded;
  }

  async plot(
    plotDiv: string,
    imageLoaded: unknown,
    imageInfo: IImageInfo,
    screenHeight: number,
    plotType: PlotType,
    inPlace?: boolean,
  ): Promise<boolean> {
    const host = document.getElementById(plotDiv);
    if (!host) {
      console.error(`[napari-js] plot target #${plotDiv} not found`);
      return false;
    }
    this.reset();
    // A new image: a stroke or SAM prompt in progress belonged to the old one.
    if (!inPlace) this.canvasTools.resetAll();
    this.volumeType = isNapari3d(plotType) && !isNapariSurface(plotType);
    this.tileClient.stackWindow = this.store.currentStackWindow(this.volumeType ? 'volume' : 'image');
    // This plot's scene. A newer plot resets into the next one while this one still awaits, and
    // a superseded plot must not go on to draw (or count image tiles) into the newer scene.
    const scene = this.lifetime.signal;
    this.host = host;
    this.badge.attach(host);

    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = screenHeight ? `${screenHeight}px` : '100%';
    host.appendChild(canvas);
    this.canvas = canvas;

    const info = (imageLoaded as NapariLoaded)?.imageInfo ?? imageInfo;

    try {
      // Built OUTSIDE the Angular zone, so its requestAnimationFrame loop, its canvas pointer /
      // wheel listeners and its ResizeObserver do not each trigger app-wide change detection.
      // Whatever they cause that the UI shows re-enters the zone (see inZone).
      const viewer = this.zone.runOutsideAngular(
        () =>
          new Viewer({
            canvas,
            background: { r: 0.07, g: 0.07, b: 0.09, a: 1 },
            // Set here rather than left to napari-js's own default so the gentler
            // step applies with the version currently installed. Chosen to match the
            // OSD backend's step (see OSD_ZOOM_PER_SCROLL): the wheel should feel the
            // same on an image whichever renderer is drawing it. The step applies per
            // scroll EVENT, and a trackpad sends a burst of them per swipe, so a step
            // tuned to a mouse notch runs away under a trackpad.
            wheelZoomSpeed: NAPARI_WHEEL_ZOOM_SPEED,
            // The FIRST 3D layer of a scene frames the orbit camera; every later one leaves the
            // pose alone. A spatial scene is built from several layers and rebuilt constantly —
            // recolouring by a class, picking a gene, stepping a section — and with napari-js's
            // previous unconditional framing each of those threw away an orbit the user had set.
            // The pose it snapped back to depended on WHICH layer was rebuilt, so isolating one
            // section zoomed to that section's bounds. `resetFit3D()` on a dataset change is what
            // lets the next scene frame itself.
            fit3d: 'once',
            // In the spatial modes a plain click SELECTS the class under the cursor,
            // so napari's OSD-style click-to-zoom is turned off there: otherwise one
            // click would both select a class and zoom 2x about the cursor, and the
            // zoom would then halve the pixel radius the next click hit-tests with.
            // Zooming is still on the wheel, the zoom buttons and the zoom-box tool.
            ...(isSpatialOmics(plotType) || isSpatialOmics3d(plotType) ? { clickZoomFactor: 0 } : {}),
          }),
      );
      this.viewer = viewer;
      // A re-plot (another resolution) builds a new camera: it takes the tool still selected.
      viewer.setCameraDragMode(this.settings.surfaceDragMode);
      await viewer.ready;
      if (scene.aborted) return false;

      // No loaded image: an image-less spatial dataset opened before any image (the visualizer's
      // plotSpatialWithoutImage) — the observations alone.
      this.scene = this.createScene(plotType, this.sceneContext(viewer, host, canvas), info, imageLoaded == null);
      // Another image's surfaces would land in this volume's frame at the wrong size: drop them.
      if (info?.fileName !== this.regionMeshesImage) this.regionMeshes = [];
      this.scene.setRegionPlanes?.(this.regionPlanes);
      this.scene.setRegionPlane?.(this.regionPlane);
      this.scene.setRegionCells?.(this.regionCells);
      this.scene.setRegionMeshes?.(this.regionMeshes);
      this.scene.setRegionHighlight?.(this.regionHighlight);
      this.scene.setRegionHidden?.(this.regionHidden);
      this.scene.setRegionsThroughVolume?.(this.regionsThroughVolume);
      this.scene.setSlicePlanes?.(this.slicePlanes);
      await this.scene.mount();
      if (this.volumeType) this.askStackWindow(info, scene);
      this.tools.scheduleReadback();
      return true;
    } catch (err) {
      console.error('[napari-js] plot failed:', err);
      return false;
    }
  }

  /** The scene a plot type mounts. */
  private createScene(
    plotType: PlotType,
    ctx: SceneContext,
    info: IImageInfo | undefined,
    noImage: boolean,
  ): NapariScene {
    if (isSpatialOmics3d(plotType)) return new Spatial3dScene(ctx, this.spatial, info);
    if (isSpatialOmics(plotType)) return new Spatial2dScene(ctx, this.spatial, noImage);
    if (isNapariScatter(plotType)) return new ScatterRegionsScene(ctx);
    if (isNapariScatter3d(plotType)) return new Scatter3dScene(ctx, info);
    if (isNapariSurface(plotType)) return new SurfaceScene(ctx);
    if (isNapari3d(plotType)) return new VolumeScene(ctx, info, isNapariIsosurface(plotType) ? 'iso' : 'mip');
    return new Image2dScene(ctx);
  }

  /** Show/hide the overview navigator (same setting as OSD's). */
  setNavigatorVisible(visible: boolean): void {
    this.settings.navigatorVisible = visible;
    this.scene?.setNavigatorVisible?.(visible);
  }

  /** Observations projected to canvas pixels under the 3D camera (the spatial 3D cloud), indexed
   *  by observation with NaN for any not drawn; null when no cloud is mounted. */
  getSpatialScreenProjection(obs: SpatialObservations): Float32Array | null {
    return this.scene?.screenProjection?.(obs) ?? null;
  }

  /** The ids of the regions drawn over the 3D cloud in screen space (its lassos); [] in 2D. Every
   *  other region in the store is in image space, and means nothing at canvas pixels. */
  getSpatialLassoIds(): number[] {
    return this.tools.regionOverlay?.ownRegionIds() ?? [];
  }

  private fitCameraSoon(): void {
    const run = (): void => {
      if (this.viewer && this.canvas && this.imageW > 0 && this.imageH > 0) {
        this.viewer.camera.fit(
          this.imageW,
          this.imageH,
          this.canvas.clientWidth || this.imageW,
          this.canvas.clientHeight || this.imageH,
        );
      }
    };
    if (typeof requestAnimationFrame === 'function') this.zone.runOutsideAngular(() => requestAnimationFrame(run));
    else run();
  }

  /** @deprecated Plotly-specific; host re-drives plot() from its image stream. */
  reloadAndPlot(): void {
    /* no-op */
  }

  /** Show `message` on the canvas's loading badge until the returned function is called. */
  beginTask(message: string): () => void {
    return this.badge.beginTask(message);
  }

  /** Show these region reconstructions of `image` in the volume view (kept for its next volume plot). */
  setRegionMeshes(meshes: readonly RegionMesh3D[], image: string | undefined): void {
    this.regionMeshes = meshes;
    this.regionMeshesImage = image;
    this.scene?.setRegionMeshes?.(meshes);
  }

  /**
   * Where the region reconstructions' slices are, in the observations' units, when their region set
   * says (a 3D segmentation's planes, placed among the observations in spatial 3D); null: they are
   * the plotted stack's. Kept for the next plot of the same image, as the meshes are; the spatial 3D
   * view's voxel step follows it (see regionVoxelStep).
   */
  /**
   * Draw these classes of the dataset's region set as individual cells in the spatial 3D view, each
   * its own surface in the panel's Cell Color, rather than as their merged class surfaces (none:
   * no cells). Kept for the next scene.
   */
  setRegionCells(classes: readonly string[] | null): void {
    this.regionCells = classes?.length ? [...classes] : null;
    this.scene?.setRegionCells?.(this.regionCells);
  }

  setRegionPlanes(planes: readonly number[] | null): void {
    this.regionPlanes = planes;
    this.scene?.setRegionPlanes?.(planes);
  }

  /**
   * Which of the region set's planes (see {@link setRegionPlanes}) the 2D spatial view shows over
   * an image of one plane, whose own slice stays 0: the slider picks the plane, not the image's.
   */
  setRegionPlane(k: number): void {
    this.regionPlane = k;
    this.scene?.setRegionPlane?.(k);
  }

  /** Highlight the reconstructions of these keys (none: all as usual). */
  setRegionHighlight(keys: readonly string[]): void {
    this.regionHighlight = keys;
    this.scene?.setRegionHighlight?.(keys);
  }

  /** Hide the reconstructions of these keys (kept for the next volume plot). */
  setRegionHidden(keys: readonly string[]): void {
    this.regionHidden = keys;
    this.scene?.setRegionHidden?.(keys);
  }

  /** Draw the reconstructions through the volume rather than hidden behind it (kept across plots). */
  setRegionsThroughVolume(through: boolean): void {
    this.regionsThroughVolume = through;
    this.scene?.setRegionsThroughVolume?.(through);
  }
  private regionsThroughVolume = false;

  /** Show the planes of the sections beside a volume view (null: hide one); kept across plots. */
  setSlicePlanes(planes: SlicePlanes): void {
    this.slicePlanes = planes;
    this.scene?.setSlicePlanes?.(planes);
  }

  /** A section's plane dragged in the volume view, to `value` along its axis (image px, or a slice). */
  getSlicePlaneMove$(): Observable<{ axis: PlaneAxis; value: number }> {
    return this.slicePlaneMove$.asObservable();
  }

  /** The volume on screen, as assembled (see VolumeScene.volumeVoxels); null outside a volume view. */
  volumeVoxels(): VolumeVoxelsOnScreen | null {
    return this.scene?.volumeVoxels?.() ?? null;
  }

  /** A reconstruction clicked with the selection tool (its key), or the volume beside them (null). */
  getRegionMeshPick$(): Observable<{ key: string | null; additive: boolean }> {
    return this.regionMeshPick$.asObservable();
  }

  /** Image px per voxel of the volume on screen, in-plane; null outside a volume view. */
  regionVoxelStep(): number | null {
    return this.scene?.voxelStep?.() ?? null;
  }

  /**
   * End the mounted scene: abort its lifetime (its descriptor poll, tile counts, frame loading and
   * awaits) and dispose it — its layers, keys, subscriptions and listeners go with it, so the next
   * plot can never inherit an "already built" key (NAPARI-SVC-1) — then tear the viewer down.
   */
  reset(): void {
    this.loading.abort();
    this.loading = new AbortController();
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.scene?.dispose();
    this.scene = null;
    this.badge.reset();
    this.tools.teardown();
    this.tileClient.startScene(this.lifetime.signal);
    this.viewer?.dispose();
    this.viewer = null;
    if (this.canvas && this.host?.contains(this.canvas)) this.host.removeChild(this.canvas);
    this.canvas = null;
  }

  /**
   * The plot area changed size (the slice editor split it, a divider moved): fit the canvas, whose
   * height was fixed at plot time, to it again.
   */
  relayout(_trueImageSize?: number[]): void {
    const { canvas, host } = this;
    if (canvas && host) {
      // Let the host take its height from the layout, not from the canvas inside it.
      canvas.style.height = '0px';
      const height = host.clientHeight;
      canvas.style.height = height > 0 ? `${height}px` : '100%';
    }
    this.viewer?.requestRender();
  }

  /** @deprecated Plotly-specific axis reset. */
  resetAxes(): void {
    this.fitCameraSoon();
  }

  /** @deprecated Plotly-specific autoscale. */
  autoscale(): void {
    this.fitCameraSoon();
    this.autoscaleEvent$.next(undefined);
  }

  zoomIn(): void {
    this.zoomBy(ZOOM_BUTTON_STEP);
  }

  zoomOut(): void {
    this.zoomBy(1 / ZOOM_BUTTON_STEP);
  }

  /** Zoom by `factor` (> 1 = in) on whichever camera is live: the 2D camera's zoom, or — in a 3D
   *  scene, where that would change nothing visible — the orbit camera's distance. */
  private zoomBy(factor: number): void {
    const v = this.viewer;
    if (!v) return;
    if (v.dims.ndisplay === 3)
      v.camera3d.zoomBy(1 / factor); // zoomBy scales the distance
    else v.camera.zoom = v.camera.zoom * factor;
  }

  setDragMode(_mode: string | false): void {
    // No-op: pan and zoom are always the napari camera's default gestures, and pan/zoom gating for
    // drawing is owned by the region overlay's setMode (setControlsEnabled). Toggling controls here
    // would fight that — the host calls setDragMode(false) alongside overlay.setMode(<tool>).
  }

  setImageSmoothingEnabled(enabled: boolean): void {
    this.settings.imageSmoothing = enabled;
    // Apply live to the rendered image layers; baked into the next render too.
    this.scene?.setImageSmoothing?.(enabled);
  }

  setShowStack(_showstack: boolean): void {
    /* stack navigated via setZIndex */
  }

  setZIndex(zIndex: number): void {
    if (this.loaded) this.loaded.z = zIndex;
    if (!this.viewer) return;
    // Dispatch on WHAT IS MOUNTED, not on which layer handle happens to be non-null: a surface
    // still preloading (or whose first build failed) has no layer yet, and a 3D scatter or cloud
    // has none of them — and both used to fall through to the 2D render (NAPARI-SVC-9).
    this.scene?.setZ(zIndex);
  }

  setStackLoading(stackLoading: boolean): void {
    this.stackLoading$.next(stackLoading);
  }

  /** Cancel in-flight frame loading: abort {@link loading} so the volume-assembly / surface
   *  preload workers stop fetching more frames, and clear the loading flag + progress. */
  cancelLoading(): void {
    this.loading.abort();
    this.loading = new AbortController();
    this.stackLoading$.next(false);
    this.stackLoadingProgress$.next(0);
  }

  isStackLoading(): Observable<boolean> {
    return this.stackLoading$.asObservable();
  }

  getStackLoadingProgress(): Observable<number> {
    return this.stackLoadingProgress$.asObservable();
  }

  getTrueImageSize(): { width: number; height: number } | null {
    return this.imageW > 0 && this.imageH > 0 ? { width: this.imageW, height: this.imageH } : null;
  }

  getCurrentImage(): Promise<Image | null> {
    return Promise.resolve(null);
  }

  getDisplayedPixelData(): PixelData | null {
    return this.tools.lastPixels;
  }

  /** The image rect {@link getDisplayedPixelData}'s readback covers: the one captured with it
   *  (so a pan since does not skew the pairing), unclamped like OSD's — the readback is the
   *  whole canvas, margins included, and a consumer clips to the image itself. */
  getDisplayedSourceRect(): { x: number; y: number; width: number; height: number } | null {
    const r = this.tools.lastPixelsRect ?? this.viewer?.visibleWorldRect();
    return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
  }

  downloadImage(): void {
    void this.exportComposite();
  }

  /** The mounted scene is fixed per {@link plot}, so a new plot type takes a re-plot; only the 3D
   *  drag mode goes back to its default here, as the toolbar's does. */
  setPlotType(_plotType: PlotType): void {
    this.settings.surfaceDragMode = 'rotate';
  }

  /** Map a Plotly-style 3D drag mode onto napari-js's camera drag mode. */
  setSurfaceDragMode(mode: string): void {
    this.settings.surfaceDragMode = cameraDragMode(mode);
    this.viewer?.setCameraDragMode(this.settings.surfaceDragMode);
  }

  /** Re-frame the 3D camera on the scene: napari-js frames the union of every 3D layer's bounds
   *  (surface, volume, point cloud), with the viewport-aware framing its adders use. */
  resetSurfaceCamera(): void {
    this.viewer?.fitToLayers();
    this.viewer?.requestRender();
  }

  getAutoscaleEvent(): Observable<unknown> {
    return this.autoscaleEvent$.asObservable();
  }

  /**
   * The plot types this backend can mount — every type {@link plot} dispatches on.
   *
   * Contract-only in production: the router answers `getPlotTypeDescriptors` from the Plotly
   * service, so nothing reaches this one through it; it is kept accurate for direct callers.
   */
  getPlotTypeDescriptors(): PlotTypeDescriptor[] {
    // The WebGPU napari-js options, offered alongside (not replacing) the OSD/Plotly types.
    return [
      PLOT_TYPE_DESCRIPTORS[PlotType.NAPARI_IMAGE]!,
      PLOT_TYPE_DESCRIPTORS[PlotType.NAPARI_SCATTER]!,
      PLOT_TYPE_DESCRIPTORS[PlotType.NAPARI_SURFACE]!,
      PLOT_TYPE_DESCRIPTORS[PlotType.NAPARI_SCATTER3D]!,
      PLOT_TYPE_DESCRIPTORS[PlotType.NAPARI_VOLUME]!,
      PLOT_TYPE_DESCRIPTORS[PlotType.NAPARI_ISOSURFACE]!,
      // Gated by `requiresSpatialData`, so the selector hides them until a dataset is published
      // (the 3D one also by `requiresSpatial3d`).
      PLOT_TYPE_DESCRIPTORS[PlotType.SPATIAL_OMICS]!,
      PLOT_TYPE_DESCRIPTORS[PlotType.SPATIAL_OMICS_3D]!,
    ];
  }

  /** The napari 3D decimate factor (1 = full … 8 = ⅛). Read by the toolbar to init the control. */
  getResolutionScale(): number {
    return this.settings.resolutionScale;
  }

  /** Set the decimate factor for the napari 3D types. Takes effect on the next (re)load — the host
   *  re-plots after calling this, since decimation changes the fetched/assembled data. */
  setResolutionScale(scale: number): void {
    this.settings.resolutionScale = Math.max(1, Math.round(scale));
  }

  /** napari-js has the navigator and image smoothing too (its 2D views). */
  getOsdViewOptions(): IOsdViewOptions {
    return this.viewOptions;
  }
  private readonly viewOptions: IOsdViewOptions = {
    setNavigatorVisible: (visible) => this.setNavigatorVisible(visible),
    setImageSmoothingEnabled: (enabled) => this.setImageSmoothingEnabled(enabled),
  };

  /** The 3D decimate factor (the 3D types' Resolution control). */
  getVolumeResolution(): IVolumeResolution {
    return this.volumeResolution;
  }
  private readonly volumeResolution: IVolumeResolution = {
    get: () => this.getResolutionScale(),
    set: (scale) => this.setResolutionScale(scale),
  };

  /** Where the camera settled, for the intensity inset's re-sampling. */
  getIntensitySampling(): IIntensityViewportSource {
    return this.viewportSource;
  }
  private readonly viewportSource: IIntensityViewportSource = {
    getViewportChange$: () => this.viewportChange$.asObservable(),
  };

  // ── IRegionStore + classification colours ──────────────────────────────────
  // Inherited from BaseStoreVisualizer — pure delegations to the shared
  // RegionStore / VisualizerStore (identical to the OSD backend).

  // ── IToolController ────────────────────────────────────────────────────────
  // setActiveTool and the per-tool setters run in BaseStoreVisualizer over this.canvasTools; the
  // pointer and readback gating, and the SAM / cellpose runs, are the tool bridge's.

  protected override beforeToolChange(next: CanvasToolId | null): boolean {
    return this.tools.beforeToolChange(next);
  }
  segmentRectangles(): Promise<number> {
    return this.tools.segmentRectangles();
  }
  /** The browser slide-crop over a fresh readback (see the tool bridge). */
  cropImageRegion(box: CropBox, z?: number): Promise<ImageCrop | null> {
    return this.tools.cropImageRegion(box, z);
  }
  segmentRectanglesCellpose(opts?: CellposeRunOptions): Promise<number> {
    return this.tools.segmentRectanglesCellpose({ ...opts, context: () => this.segmentContext() });
  }
  async segmentViewCellpose(opts?: CellposeRunOptions): Promise<number> {
    const segmenter = this.cellSegmenter;
    if (!this.viewer || !segmenter) return 0;
    // A fresh readback, so the pixels and their rect match the camera now.
    await this.tools.runReadback();
    return this.cellSegmentTool.segmentView(this, segmenter, {
      ...opts,
      tileAccess: this.serverCropTiles(this.tiles),
      zIndex: this.loaded?.z ?? 0,
      context: () => this.segmentContext(),
    });
  }
  /** The scale bar's µm per pixel: `/tiles/info`'s, else the image metadata's (see Image2dScene's
   *  installScaleBar). In Spatial omics the world is the tissue image's pixels, so this is its
   *  pixel size too. */
  getMicronsPerPixel(): number | null {
    const mpp = this.tileClient.mppX(this.loaded?.imageInfo);
    return mpp > 0 ? mpp : null;
  }
  /** The image and slice a segmentation run belongs to (see CellSegmentRunOptions.context). */
  private segmentContext(): string {
    return `${this.loaded?.filename ?? ''}|${this.loaded?.z ?? 0}`;
  }
  setSamModel(id: string): void {
    this.samTool.setModel(id);
    this.samPointTool.setModel(id);
  }

  // ── IDisplayOptions ───────────────────────────────────────────────────────
  // Inherited from BaseStoreVisualizer — pure delegations to the shared
  // VisualizerStore (identical to the OSD backend).

  // ── IVisualizer composite members ─────────────────────────────────────────
  getRegionOverlay(): IRegionOverlay | null {
    return this.tools.regionOverlay;
  }
  getIsosurfaceControls(): IIsosurfaceControls | null {
    return this.scene?.isoControls?.() ?? null;
  }
  getIntensityControls(): IIntensityControls | null {
    return null;
  }
  getSurface3dControls(): ISurface3dControls | null {
    return this.scene?.surface3dControls?.() ?? null;
  }
  getHistogram(channelIndex: number, bins: number): IHistogram | null {
    if (!this.viewer) return null;
    const h = this.scene?.histogram(channelIndex, bins) ?? null;
    if (!h || !this.volumeType || !this.getStackWindow()) return h;
    const confirmed = this.tileClient.stackWindowConfirmed(channelIndex);
    // Not ready: the caller asks again, and Auto then knows whether the background is one grey.
    if (confirmed === null && this.askingStackWindow) return null;
    return confirmed ? { ...h, volume: true } : h;
  }
  /** Asks whether the volume's slices really share a scale, which decides what Auto takes for its
   *  background. Not awaited: the volume is drawn, and a slow answer must not hold it up. */
  private askStackWindow(info: IImageInfo | undefined, scene: AbortSignal): void {
    const answer = this.getStackWindow() ? this.tileClient.nativeHistogram$(info, 0, 0, 256) : null;
    this.askingStackWindow = !!answer;
    answer?.subscribe(() => {
      if (!scene.aborted) this.askingStackWindow = false;
    });
  }
  getStackWindow(): boolean | null {
    if (!this.scene || !canShareStackWindow(this.tileClient.currentDescriptor(this.loaded?.imageInfo)))
      return null;
    return this.tileClient.stackWindow;
  }
  getHistogram$(channelIndex: number, bins: number): Observable<IHistogram | null> {
    const shared = this.getStackWindow();
    if (this.volumeType && shared !== null) {
      // The whole volume's voxels, not one slice's. In native units when its slices share a range;
      // with a range each, no unit fits them all.
      const range = shared
        ? this.tileClient.nativeHistogram$(this.loaded?.imageInfo, 0, channelIndex, bins)
        : null;
      if (!range) return of(this.getHistogram(channelIndex, bins));
      return range.pipe(
        map((native) => {
          const h = this.getHistogram(channelIndex, bins);
          return h && inNativeUnits(h, native);
        }),
      );
    }
    // >8-bit channels: the true native distribution from the server (the displayed pixels are
    // 8-bit, so the client histogram would be clipped). 8-bit channels use the client path.
    return (
      this.tileClient.nativeHistogram$(this.loaded?.imageInfo, this.loaded?.z ?? 0, channelIndex, bins) ??
      of(this.getHistogram(channelIndex, bins))
    );
  }

  /** Save the displayed composite as a PNG. Through file-saver, which (unlike revoking an object
   *  URL straight after `a.click()`) does not race the browser's download. */
  exportComposite(): void {
    const v = this.viewer;
    if (!v) return;
    void v
      .screenshot()
      .then((blob) => saveAs(blob, 'napari-js.png'))
      .catch((err) => console.warn('[napari-js] PNG export failed', err));
  }
  /** Native-bit-depth (16/32-bit) multi-band TIFF export via the server `/export/tiff` endpoint —
   *  the displayed PNG is an 8-bit figure, this preserves the true pixel values. Visible channels
   *  only (omitted when all are visible → server default). Mirrors the OSD backend. */
  async exportData(): Promise<void> {
    await this.tileClient.exportTiff(
      this.loaded?.z ?? 0,
      this.store.currentChannelStates(),
      this.loaded?.filename,
    );
  }
  unsubscribe(): void {
    this.reset();
  }
}
