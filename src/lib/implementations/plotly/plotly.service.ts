import { Injectable, Inject, Optional } from '@angular/core';

import { cropCachedRegion } from '../../toolbar/crop/slide-crop';
import type { CellposeRunOptions, CropBox, ImageCrop } from '../../contracts/visualizer.contract';
import * as Plotly from 'plotly.js-dist-min';
import { Image } from 'image-js';
import { HttpClient } from '@angular/common/http';

import { Region } from '../../models/region';
import { IImageInfo } from '../../contracts/image.contract';
import { TileAccessPort, TILE_ACCESS_PORT } from '../../contracts/ports/tile-access.port';
import { ImageStatePort, IMAGE_STATE_PORT } from '../../contracts/ports/image-state.port';
import { BehaviorSubject, Observable, Subject, Subscription, combineLatest, of } from 'rxjs';
import { MessageService } from 'primeng/api';
import { CONFIG, CONFIG_SURFACE } from '../../plot.utilities';
import { WandService } from '../../toolbar/wand/wand.service';
import { CachedImageData, CanvasToolHost } from '../../toolbar/tool-kit/canvas-tool';
import { CanvasToolManager } from '../../toolbar/tool-kit/canvas-tool-manager';
import { createCanvasToolManager } from '../../toolbar/canvas-tools';
import { SamToolService } from '../../toolbar/segmentation/sam-tool.service';
import { SamPointToolService } from '../../toolbar/segmentation/sam-point-tool.service';
import { CellSegmentToolService } from '../../toolbar/segmentation/cell-segment-tool.service';
import { ICellSegmenter, CELL_SEGMENTER } from '../../contracts/cell-segmenter.contract';
import { PlotType, PLOT_TYPE_DESCRIPTORS, PlotTypeDescriptor } from '../../contracts/plot-type';
import type { PlotModeRect } from '../../contracts/plot-type-contribution.contract';
import {
  PLOTLY_PLOT_TYPE_IMPLS,
  PlotlyPlotTypeImpl,
  TraceBuildInput,
  buildHeatmapTraces,
  buildRgbImageTraces,
  buildSurfaceTraces,
} from './plotly-trace-builders';
import {
  ImageLayoutContext,
  chartLayout,
  heatmapLayout,
  overlayLayout,
  surfaceLayout,
  volumeLayout,
} from './plotly-layouts';
import {
  IViewerBackend,
  IntensityProfile,
  IIsosurfaceControls,
  IIntensityControls,
  PixelData,
} from '../../contracts/visualizer.contract';
import { IHistogram } from '../../contracts/channel-histogram-api.contract';
import { ViewerCapabilities, ViewerFeature, capabilitiesOf } from '../../contracts/capabilities.contract';
import { IRegionOverlay } from '../../contracts/region-overlay.contract';
import { PlotlyRegionOverlay } from './plotly-region-overlay';
import { PlotlyIsosurfaceControls } from './plotly-isosurface-controls';
import { PlotlyShapeProjection } from './plotly-shape-projection';
import { PlotlyZoomController } from './plotly-zoom-controller';
import { PlotlyImageLoader, PlotlyLoaded } from './plotly-image-loader';
import {
  axesSourceRect,
  channelDisplayRestyle,
  frameHistogram,
  planeHistogram,
  tracePixels,
} from './plotly-readback';
import { PlotlyImageRecolor, recolorKind } from './plotly-image-recolor';
import { renderIntensityInset as renderPlotlyIntensityInset } from './plotly-intensity-inset';
import { IntensityProfileService } from '../../intensity/intensity-profile.service';
import { ICoordinateTransform } from '../../contracts/coordinate-transform.contract';
import { PlotlyCoordinateTransform } from './plotly-coordinate-transform';
import { VisualizerStore } from '../../store/visualizer-store.service';
import { RegionStore } from '../../store/region-store.service';
import { BaseStoreVisualizer } from '../base-store-visualizer';
import { ColormapNode } from '../../contracts/display-types';
import { throwIfAborted } from '../tile-server/transport';

// Re-exported so existing consumers can keep importing PlotType from this
// module while it physically lives in the backend-neutral contracts/ dir.
// TODO(plotting-abstraction): once all consumers import from
// './contracts/plot-type' directly, drop this re-export.
export { PlotType } from '../../contracts/plot-type';

/** What a render draws, and where: the plot div, the image's URLs and its frames (one per
 *  z-plane) with their extent (`trueImgSize`, [x0, x1, y0, y1]) and pixel ratios. `inPlace`
 *  updates the existing plot (Plotly.react) instead of purge + newPlot. */
interface FramePlot {
  plotDiv: string;
  urls: string[];
  frames: any[];
  trueImgSize: number[];
  ratios: number[];
  screenHeight: number;
  inPlace?: boolean;
}

/** Whether Plotly lays plot type `type` out on image-aligned 2D axes (Heatmap, Contour, …). */
export function isPlotlyImageAligned(type: PlotType | null | undefined): boolean {
  if (!type) return false;
  const impl = PLOTLY_PLOT_TYPE_IMPLS[type];
  return impl ? impl.layoutKind === '2d-image' : type === PlotType.HEATMAP;
}

@Injectable({
  providedIn: 'root',
})
export class PlotlyService extends BaseStoreVisualizer implements IViewerBackend {
  /**
   * Plotly is the full-featured data backend: it supports every feature,
   * including 3D scenes, live scalar colormaps, pixel readback and the
   * server-side high-def zoom re-fetch. (OpenSeadragon, the tiled image
   * backend, advertises only image display.)
   */
  readonly capabilities: ViewerCapabilities = capabilitiesOf([
    ViewerFeature.ImageDisplay,
    ViewerFeature.Surface3D,
    ViewerFeature.ScalarColormap,
    ViewerFeature.PixelReadback,
    ViewerFeature.HighDefZoom,
    ViewerFeature.StackSlider,
    ViewerFeature.Isosurface,
  ]);

  /** Plotly's render projection of the shared RegionStore (the shape dicts) and
   *  the selection ↔ active-shape mapping (see PlotlyShapeProjection). */
  private readonly shapeProjection = new PlotlyShapeProjection(
    { plotDiv: () => this.plotDiv, fileName: () => this.fileName },
    this.regionStore,
  );
  /** Step/box zoom, autoscale and the high-def zoom re-fetch (see PlotlyZoomController). */
  private readonly zoom: PlotlyZoomController;
  private imageLength!: number;
  private screenHeight!: number;
  private plotDiv!: string;
  private scaleratio = true;
  private trueImgSize!: number[];
  private fileName!: string | undefined;

  private dragMode!: string;
  // Region data lives in the shared RegionStore (`this.regionStore`), Plotly's
  // shape dicts in `shapeProjection`; colormap, image metadata and
  // classification colours in the shared VisualizerStore (`this.store`).
  private urls!: string[];
  /**
   * The image currently plotted.
   *
   * The `!` is a definite-assignment ASSERTION, not a guarantee: nothing sets this until
   * an image loads, and a host can clear its image while these paths still run — a
   * spatial-omics dataset that brings no tissue section does exactly that. So reads here
   * are optional and assignments guarded; an unguarded one threw
   * "can't access property isGrayscale" and aborted the load.
   */
  imageInfo!: IImageInfo;
  private plotType!: PlotType;
  /** The whole image as last plotted, so Fit to view can bring it back over a zoom crop. */
  private fullImage: { loaded: any; info: IImageInfo } | null = null;
  /** Whether the plot shows a high-definition zoom crop rather than the whole image. */
  private zoomCropShown = false;
  /** The plot type on screen: `plotType` follows the selection at once, before a switch
   *  away from Plotly has torn the plot down (see getVisibleImageRect). */
  private plottedType: PlotType | null = null;

  private onPlotMouseDown: (() => void) | null = null;

  /** Pixel data cached for wand sampling. data[zIndex] is a 2-D matrix. */
  private cachedImageFrames?: any[];
  private cachedImageWidth = 0;
  private cachedImageHeight = 0;
  private cachedImageRatios: number[] = [1, 1];
  private cachedIsGrayscale = false;
  /** A serverless multichannel stack's raw channel planes, per loaded slice: the channels'
   *  histograms, and what its `image` trace is composited from. */
  private cachedChannelPlanes?: Uint8Array[][];
  /** The channel display of a colour image's `image` traces (see PlotlyImageRecolor). */
  private readonly recolor = new PlotlyImageRecolor({
    channelStates: () => this.store.currentChannelStates(),
    invert: () => this.store.currentInvert(),
  });
  /** The pending contour redraw for the channel display (requestAnimationFrame handle), if any. */
  private contourFrame: number | null = null;
  /** The pending per-frame recolour (requestAnimationFrame handle), if any. */
  private recolorFrame: number | null = null;
  /** A recoloured slice is being encoded; `recolorAgain`: an edit came in meanwhile. */
  private recoloring = false;
  private recolorAgain = false;
  /** Recolours the slice a stack's slider brings on screen. */
  private onSliderChange: (event: { slider?: { active?: unknown } } | undefined) => void;
  /** Data-space coordinate of the cached frame's pixel (0,0). [0,0] for the full
   *  image; a crop's top-left after a high-def zoom (so the tools sample the
   *  zoom-level pixels at the right offset/resolution). */
  private cachedFrameOrigin: [number, number] = [0, 0];
  /** events */
  private onRelayoutEvent: any;
  /** Bumped by every render of the plot div (plot, a high-def zoom re-render,
   *  purge, reset). A high-def zoom drops its crop if another render (or the
   *  hand-over of the div to another backend) happened while it was fetching. */
  private renderGen = 0;
  /** Slice fetch + decode, the stack pool and its loading flag/progress. */
  private readonly loader: PlotlyImageLoader;
  // current index of image in stack (if stack), 0 if single image
  private zIndex = new BehaviorSubject<number>(0);
  private autoscaleEvent = new Subject<any>();
  /** The ISOSURFACE band, mapped onto the measured volume (see PlotlyIsosurfaceControls). */
  private readonly iso = new PlotlyIsosurfaceControls(
    () => this.plotType === PlotType.ISOSURFACE && !!this.plotDiv && !!this.liveGd(),
    (update) => void Plotly.restyle(this.liveGd(), update as Plotly.Data),
  );
  private imageCached = false;
  private imageCachedSubscription?: Subscription;
  private filenameSubscription?: Subscription;
  private channelSub?: Subscription;

  /** What this backend's canvas tools read and write (one host for every tool). */
  private readonly toolHost: CanvasToolHost;
  /** This backend's own wand, brush, eraser, zoom-to-box and SAM point tools. */
  protected readonly canvasTools: CanvasToolManager;
  /** This backend's region renderer (lazily created in getRegionOverlay). */
  private regionOverlay?: IRegionOverlay;
  private readonly coordinateTransform: ICoordinateTransform = new PlotlyCoordinateTransform(
    () => document.getElementById(this.plotDiv),
    () => this.getOverlayContainer(),
  );

  constructor(
    @Inject(TILE_ACCESS_PORT) private tiles: TileAccessPort,
    @Inject(IMAGE_STATE_PORT) private state: ImageStatePort,
    public messageService: MessageService,
    http: HttpClient,
    wandService: WandService,
    private samTool: SamToolService,
    private samPointTool: SamPointToolService,
    private cellSegmentTool: CellSegmentToolService,
    @Optional() @Inject(CELL_SEGMENTER) private cellSegmenter: ICellSegmenter | null,
    store: VisualizerStore,
    regionStore: RegionStore,
    private intensity: IntensityProfileService,
  ) {
    super(regionStore, store);
    this.loader = new PlotlyImageLoader(http);
    this.zoom = new PlotlyZoomController(
      {
        plotDiv: () => this.plotDiv,
        trueImgSize: () => this.trueImgSize,
        imageInfo: () => this.imageInfo,
        fileName: () => this.fileName,
        imageCached: () => this.imageCached,
        zIndex: () => this.zIndex.value,
        nextRenderGen: () => ++this.renderGen,
        isCurrentRender: (gen) => gen === this.renderGen,
        heatmapLayout: (x, y) => this.getHeatmapLayout(x, y),
        setScreenHeight: (h) => {
          this.screenHeight = h;
        },
        cropSampler: () => {
          const gen = this.intensity.supersede();
          return (frames, ratios, origin) => {
            if (!this.intensity.isCurrent(gen)) return;
            this.setSamplingFrames(frames, ratios, origin);
            this.intensity.emitProfiles();
          };
        },
        renderCrop: (frame, ratios, size, imageSize, fileName) =>
          this.renderZoomCrop(frame, ratios, size, imageSize, fileName),
        reset: () => this.reset(),
      },
      state,
      tiles,
      messageService,
    );
    // relayout event router
    this.onRelayoutEvent = (event: any) => {
      this.relayoutEventHandler(event);
    };
    this.onSliderChange = (event) => {
      const active = event?.slider?.active;
      void this.recolorShownFrame(typeof active === 'number' ? active : this.activeFrameIndex());
    };

    // The canvas tools read/mutate our state through one host, and this backend
    // owns its own tool instances (RT-21) — nothing to re-bind on activation.
    this.toolHost = {
      getRegions: () => this.regionStore.getRegions(),
      setRegions: (regions) => this.setRegions(regions),
      getCachedImageData: () => this.getCachedImageData(),
      getDrawExtent: () => this.regionStore.getDrawExtent(),
      getSelectedRegionIds: () => this.regionStore.getSelectedRegionIds(),
      getActiveFrameIndex: () => this.activeFrameIndex(),
      getOverlayContainer: () => this.getOverlayContainer(),
      getCoordinateTransform: () => this.getCoordinateTransform(),
      getFileName: () => this.fileName,
      getShapeColor: () => this.regionStore.getShapeColor(),
      pixelToData: (px, py) => this.zoom.pixelToData(px, py),
      applyZoomToBox: (coords) => this.zoom.applyZoomToBox(coords),
    };
    this.canvasTools = createCanvasToolManager(this.toolHost, {
      wandService,
      regionStore,
      samPoint: samPointTool,
      // Plotly's own shape editing has no vertex tools: these canvas tools add them.
      vertexEdit: regionStore,
    });

    this.ensureSubscriptions();
    // Service-lifetime, unlike ensureSubscriptions(): the shapes follow the
    // store across a view teardown (they no-op while no Plotly graph is live).
    this.shapeProjection.connect();
  }

  /**
   * Subscribe to the shared stores (cached flag, filename, live channel recolor,
   * profile-inset refresh). Idempotent and self-healing, like OSD's
   * ensureColormapSubscription: this service is a root singleton, but
   * `unsubscribe()` (called on VisualizerComponent destroy) tears these down and
   * the constructor never runs again. So `load()`/`plot()` call this to
   * re-establish them after a component teardown/recreate.
   */
  private ensureSubscriptions(): void {
    if (this.channelSub) return;
    this.imageCachedSubscription = this.state.isImageCached$().subscribe((imageCached) => {
      this.imageCached = imageCached;
    });
    this.filenameSubscription = this.state.getFilename$().subscribe((filename) => {
      this.fileName = filename;
    });
    // Live recolor from the Channels & Histogram pane: restyle the display window (zmin/zmax for
    // a heatmap, cmin/cmax for isosurface/surface), the colorscale (colormap), and reverse/invert
    // when the channel state OR the colormap changes. A colour (RGB / multichannel) image's
    // `image` trace has no colour scale: it is recomposited per channel instead (applyChannelDisplay).
    this.channelSub = combineLatest([
      this.store.getChannelStates(),
      this.store.getReverseScale(),
      this.store.getInvert(),
      this.store.getColormap(),
    ]).subscribe(([channels, rev, inv]) => this.applyChannelDisplay(channels, rev, inv));
  }

  getTrueImageSize(): { width: number; height: number } | null {
    if (!this.trueImgSize) return null;
    return {
      width: this.trueImgSize[1] - this.trueImgSize[0],
      height: this.trueImgSize[3] - this.trueImgSize[2],
    };
  }

  /**
   * Load slice `zIndex`, or the whole shown stack (see PlotlyImageLoader).
   * `signal` aborts the requests: the load then rejects with an `AbortError`.
   */
  public async load(imageInfo: IImageInfo, zIndex: number, signal?: AbortSignal): Promise<PlotlyLoaded> {
    throwIfAborted(signal);
    // Re-establish the store subscriptions if a prior component teardown
    // (unsubscribe()) tore them down — see ensureSubscriptions().
    this.ensureSubscriptions();
    return this.loader.load(
      imageInfo,
      zIndex,
      signal,
      () => {
        // [x0, x1, y0, y1]
        this.trueImgSize = [0, imageInfo.trueImageSize[0], 0, imageInfo.trueImageSize[1]];
        this.fileName = imageInfo.fileName;
      },
      () => this.fileName === imageInfo.fileName,
    );
  }

  /**
   * Plot a loaded image (see {@link load}) as `plotType`. `inPlace` updates the
   * existing plot via Plotly.react instead of purge + newPlot — the multi-tier
   * swap (small → large) — so the canvas doesn't briefly blank between phases.
   */
  public plot(
    plotDiv: string,
    imageLoaded: any,
    imageInfo: IImageInfo,
    screenHeight: number,
    plotType: PlotType,
    inPlace: boolean = false,
  ) {
    this.ensureSubscriptions();
    // A new image: a stroke or SAM prompt in progress belonged to the old one.
    if (!inPlace) this.canvasTools.resetAll();
    this.renderGen++;
    this.zoom.zoomCoordinates = [];
    this.fullImage = { loaded: imageLoaded, info: imageInfo };
    this.zoomCropShown = false;
    this.plottedType = plotType;
    const trueImageSize = [0, imageInfo.trueImageSize[0], 0, imageInfo.trueImageSize[1]]; // [x0, x1, y0, y1]
    // Save the current image's regions and pull in any cached regions for the
    // image we're about to display, before Plotly.newPlot reads the shape projection.
    this.setActiveImage(imageInfo);
    this.imageInfo = imageInfo;
    this.plotType = plotType;
    // Cache pixel matrices so the wand tool can sample them.
    this.cachedImageFrames = imageLoaded.data;
    this.cachedImageWidth = imageLoaded.sizes[0];
    this.cachedImageHeight = imageLoaded.sizes[1];
    this.cachedImageRatios = imageLoaded.ratios;
    this.cachedFrameOrigin = [0, 0]; // full image — reset any prior zoom-crop origin
    this.cachedIsGrayscale = !!imageInfo.isGrayscale;
    this.cachedChannelPlanes = imageLoaded.channelPlanes;
    // The profiles sample the image on screen from now on (superseding any
    // sampling fetch still in flight for the previous one).
    this.intensity.supersede();
    this.intensity.setSamplingElement(plotDiv);
    this.intensity.setFrames(
      { frames: imageLoaded.data, ratios: imageLoaded.ratios },
      { imageInfo, extent: trueImageSize, frameIndex: () => this.activeFrameIndex() },
    );

    // Pluggable plot types (contour, scatter, scatter3d, isosurface) render
    // through the trace-builder registry. The original HEATMAP/SURFACE/RGB-image
    // renderers keep their dedicated paths below (also reused by the high-def
    // zoom re-fetch). Intensity profiles are no longer a plot type — they're
    // Region-based line ROIs, available in HEATMAP/IMAGE mode.
    const impl = PLOTLY_PLOT_TYPE_IMPLS[plotType];
    if (impl) {
      // Guarded: `imageInfo` is declared with a definite-assignment assertion, so
      // nothing stops it being unset at runtime — a plot driven while no image is
      // loaded reached here and threw on the assignment.
      if (this.imageInfo) this.imageInfo.isGrayscale = !!imageInfo.isGrayscale;
      return this.plotViaRegistry(
        plotDiv,
        impl,
        this.buildTraceInput(imageInfo, imageLoaded, trueImageSize),
        screenHeight,
        inPlace,
      );
    }

    const target: FramePlot = {
      plotDiv,
      urls: imageInfo.urls,
      frames: imageLoaded.data,
      trueImgSize: trueImageSize,
      ratios: imageLoaded.ratios,
      screenHeight,
      inPlace,
    };
    if (imageInfo.isGrayscale) {
      return plotType === PlotType.SURFACE ? this.plotSurface(target) : this.plotHeatmap(target);
    }
    return this.plotRGBHeatmap(target, imageLoaded.sizes[0], imageLoaded.sizes[1], imageLoaded.channelPlanes);
  }

  /** Grayscale heatmap, one trace per z-plane. */
  private plotHeatmap(target: FramePlot): Promise<boolean> {
    this.recolor.clear();
    const { frames, trueImgSize, ratios } = target;
    const traces = buildHeatmapTraces(
      frames,
      trueImgSize,
      ratios,
      this.store.currentColormap().data.value,
      this.store.currentReverseScale(),
    );
    const layout = () => this.getHeatmapLayout([trueImgSize[0], trueImgSize[1]], [trueImgSize[3], trueImgSize[2]]);
    return this.renderPlot(target, traces, layout, CONFIG, true);
  }

  /** Grayscale surface. */
  private plotSurface(target: FramePlot): Promise<boolean> {
    this.recolor.clear();
    const traces = buildSurfaceTraces(
      target.frames,
      this.store.currentColormap().data.value,
      this.store.currentReverseScale(),
    );
    return this.renderPlot(target, traces, () => surfaceLayout(0.4), CONFIG_SURFACE, true);
  }

  /** RGB image (`width` × `height` pixels), one trace per z-plane, in the current channel
   *  display: `target.frames` are the raw frames, `planes` a serverless multichannel stack's raw
   *  channel planes per frame. An image that follows the channel states draws a `source` per
   *  slice (see PlotlyImageRecolor). */
  private async plotRGBHeatmap(
    target: FramePlot,
    width: number,
    height: number,
    planes?: Uint8Array[][],
  ): Promise<boolean> {
    const { frames, trueImgSize, ratios } = target;
    const render = this.renderGen;
    let sources: string[] | null = null;
    try {
      sources = await this.recolor.plot(recolorKind(this.imageInfo, !!planes?.length), frames, planes);
    } catch (err) {
      console.warn('[plotly] channel display unavailable; drawing the image as it is', err);
      this.recolor.clear();
    }
    // A newer render took the plot over while the slices were encoded: it draws instead.
    if (render !== this.renderGen) return true;
    // As autorange is off and the axis not reversed, the y range is set here.
    const traces = buildRgbImageTraces(frames, trueImgSize, ratios, width, height, sources ?? undefined);
    const layout = () => this.getHeatmapLayout([trueImgSize[0], trueImgSize[1]], [trueImgSize[3], trueImgSize[2]]);
    return this.renderPlot(target, traces, layout, CONFIG, false);
  }

  /**
   * Render `traces` into the plot div and wire the relayout/click events. In
   * place (`Plotly.react`) for the multi-tier small → large swap — `Plotly.purge`
   * + `Plotly.newPlot` blanks the canvas for ~100ms, which looks like a
   * regression to "loading" before the sharper version appears. The layout is
   * built after the per-plot state (screen height, slice count) is set.
   */
  private renderPlot(
    target: FramePlot,
    traces: any[],
    layout: () => any,
    config: unknown,
    isGrayscale: boolean,
  ): Promise<boolean> {
    const { plotDiv, screenHeight, inPlace } = target;
    if (!inPlace) Plotly.purge(plotDiv);
    this.plotDiv = plotDiv;
    this.imageLength = target.frames.length;
    this.urls = target.urls;
    this.screenHeight = screenHeight;
    const render = inPlace ? Plotly.react : Plotly.newPlot;
    return (render as any)(plotDiv, traces as any, layout(), config as any).then(() => {
      // handle the relayout event for zoom / rois and the click event
      this.setEvents(plotDiv, isGrayscale, screenHeight);
      return true;
    });
  }

  /**
   * Assemble the normalised input the pluggable trace builders consume.
   * Pure data only — no Plotly handles — so the builders stay backend-neutral.
   */
  private buildTraceInput(imageInfo: IImageInfo, imageLoaded: any, trueImageSize: number[]): TraceBuildInput {
    // Measure the volume's real intensity range so the iso band can be clamped
    // into it (the slider is a fixed 0–255 but a stack may occupy only part of
    // that, which would otherwise leave the surfaces with nothing to cross).
    if (this.plotType === PlotType.ISOSURFACE) {
      this.iso.measure(imageLoaded.data, !!imageInfo.isGrayscale);
    }
    const [isoMin, isoMax] = this.iso.band();
    return {
      frames: imageLoaded.data,
      width: imageLoaded.sizes[0],
      height: imageLoaded.sizes[1],
      ratios: imageLoaded.ratios,
      trueImageSize,
      isGrayscale: !!imageInfo.isGrayscale,
      colorscale: this.store.currentColormap().data.value,
      reversescale: this.store.currentReverseScale(),
      regions: this.getRegionPolygons(),
      shapeColor: this.regionStore.getShapeColor(),
      isoMin,
      isoMax,
    };
  }

  /** Update the isosurface intensity band (see PlotlyIsosurfaceControls). */
  public setIsoRange(isoMin: number, isoMax: number): void {
    this.iso.setIsoRange(isoMin, isoMax);
  }

  /** Plotly renders isosurfaces, so it exposes the isosurface controls (itself). */
  public getIsosurfaceControls(): IIsosurfaceControls | null {
    return this.iso;
  }

  /**
   * Render a registry-backed plot type: build its traces from the input, pick
   * the matching layout, render, and wire the usual relayout/click events.
   * Mirrors the structure of the dedicated heatmap/surface renderers.
   */
  private plotViaRegistry(
    plotDiv: string,
    impl: PlotlyPlotTypeImpl,
    input: TraceBuildInput,
    screenHeight: number,
    inPlace: boolean = false,
  ): Promise<boolean> {
    this.recolor.clear();
    const [x0, x1, y0, y1] = input.trueImageSize;
    const layout = (): any => {
      switch (impl.layoutKind) {
        case '3d-volume':
          return volumeLayout(this.screenHeight);
        case '2d-chart':
          return chartLayout(this.screenHeight);
        case '2d-overlay':
          return overlayLayout(this.layoutContext(), [x0, x1], [y1, y0]); // reversed y
        default:
          return this.getHeatmapLayout([x0, x1], [y1, y0]); // '2d-image'
      }
    };
    return this.renderPlot(
      {
        plotDiv,
        urls: this.imageInfo?.urls ?? this.urls,
        frames: input.frames,
        trueImgSize: input.trueImageSize,
        ratios: input.ratios,
        screenHeight,
        inPlace,
      },
      impl.buildTraces(input),
      layout,
      impl.threeD ? CONFIG_SURFACE : CONFIG,
      input.isGrayscale,
    );
  }

  /** Plot types this backend advertises (drives the UI selector). */
  public getPlotTypeDescriptors(): PlotTypeDescriptor[] {
    return Object.values(PLOT_TYPE_DESCRIPTORS).filter((d): d is PlotTypeDescriptor => !!d);
  }

  /** This backend's region renderer. Plotly draws shapes natively, so the
   *  overlay is a thin adapter over this service's drag modes. */
  public getRegionOverlay(): IRegionOverlay {
    if (!this.regionOverlay) this.regionOverlay = new PlotlyRegionOverlay(this);
    return this.regionOverlay;
  }

  // ── Intensity profile (Region-based line ROIs) ──────────────────────

  /** Plotly renders the line ROIs + inset, so it exposes the intensity controls. */
  public getIntensityControls(): IIntensityControls | null {
    return this;
  }

  /** Render the floating intensity-profile inset (see plotly-intensity-inset.ts),
   *  so the consumer never touches Plotly directly. */
  public renderIntensityInset(divId: string, profiles: IntensityProfile[]): void {
    renderPlotlyIntensityInset(divId, profiles);
  }

  /** Region shapes for the image on screen (profile lines included: they are
   *  ordinary store regions). */
  private currentRenderShapes(showLabel = this.regionStore.getShowShapeLabel()): any[] {
    return this.shapeProjection.shapesToRedraw(showLabel);
  }

  /**
   * IIntensityControls: add another profile line (see IntensityProfileService).
   * It is a store region, so a Plotly plot on screen draws it from the store's
   * region-update event, like the OSD/napari overlays.
   */
  public addProfileLine(): Region | null {
    return this.intensity.addProfileLine();
  }

  /**
   * Point the pixel tools at these frames (e.g. a high-def zoom crop whose pixel
   * (0,0) sits at image `origin`), and sample the intensity profiles from them.
   */
  public setSamplingFrames(frames: any[], ratios: number[], origin: [number, number] = [0, 0]): void {
    this.cachedImageFrames = frames;
    if (ratios) this.cachedImageRatios = ratios;
    this.cachedFrameOrigin = origin;
    // The wand/brush bounds-check against these, so they must describe THESE
    // frames (e.g. a zoom crop), not the image cached before.
    const frame = frames?.[0];
    if (frame?.length) {
      this.cachedImageHeight = frame.length;
      this.cachedImageWidth = frame[0]?.length ?? 0;
    }
    this.intensity.setFrames({ frames, ratios: this.cachedImageRatios, origin });
  }

  /** No viewport signal: Plotly's own high-def zoom re-samples the profiles inline. */
  public getIntensitySampling(): null {
    return null;
  }

  /** No navigator and no smoothing toggle (OpenSeadragon/napari-js view options). */
  public getOsdViewOptions(): null {
    return null;
  }

  /** Plotly renders no decimated volumes (napari-js's Resolution control). */
  public getVolumeResolution(): null {
    return null;
  }

  /**
   * Fit the whole image into the view. Over a high-definition zoom crop the plot
   * holds only the crop, so the whole image is plotted again first: autoscaling
   * the crop alone kept the view on it.
   */
  public autoscale() {
    // A crop still in flight must not land after the fit (it would zoom back in).
    this.zoom.cancelCrop();
    const full = this.fullImage;
    if (this.zoomCropShown && full && this.plotDiv) {
      void this.plot(this.plotDiv, full.loaded, full.info, this.screenHeight, this.plotType, true).then(() =>
        this.zoom.autoscale(),
      );
      return;
    }
    this.zoom.autoscale();
  }

  /** Whether `type` (default: the selected one) lays the image out on image-aligned 2D axes. */
  private isImageAligned(type: PlotType | null = this.plotType): boolean {
    return isPlotlyImageAligned(type);
  }

  /** The image area on screen (level-0 px, clamped to the image), from the axis ranges;
   *  null outside the image-aligned 2D plot types. */
  public getVisibleImageRect(): PlotModeRect | null {
    const size = this.trueImgSize;
    if (!size || !this.liveGd() || !this.isImageAligned(this.plottedType)) return null;
    const axes = this.liveGd()?._fullLayout;
    const xr = axes?.xaxis?.range;
    const yr = axes?.yaxis?.range;
    const z = xr && yr ? [xr[0], xr[1], yr[0], yr[1]] : this.zoom.zoomCoordinates;
    if (z.length < 4) return { x: size[0], y: size[2], width: size[1] - size[0], height: size[3] - size[2] };
    const x0 = Math.max(size[0], Math.min(z[0], z[1]));
    const x1 = Math.min(size[1], Math.max(z[0], z[1]));
    const y0 = Math.max(size[2], Math.min(z[2], z[3]));
    const y1 = Math.min(size[3], Math.max(z[2], z[3]));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  /** Zoom to an image area (level-0 px), re-fetched at high definition like a box zoom. */
  public showImageRect(rect: PlotModeRect): void {
    if (!this.trueImgSize || !this.isImageAligned()) return;
    this.zoom.applyZoomToBox([rect.x, rect.x + rect.width, rect.y + rect.height, rect.y]);
  }

  /** Re-apply the image layout at the current height, over the zoom box if any. */
  public relayout(trueImageSize?: number[]) {
    this.zoom.relayout(trueImageSize);
  }

  private setEvents(plotDiv: string, isGrayscale: boolean, screenHeight: number) {
    if (this.imageInfo) this.imageInfo.isGrayscale = isGrayscale;
    this.screenHeight = screenHeight;
    const plot: any = document.getElementById(plotDiv);
    if (plot) {
      // Rebind the relayout handler. gd.on() registers on Plotly's own
      // EventEmitter, so it must be unbound with removeListener — the DOM's
      // removeEventListener is a no-op for it, and every in-place render
      // (Plotly.react keeps the emitter) used to add another handler.
      plot.removeListener?.('plotly_relayout', this.onRelayoutEvent);
      plot.on('plotly_relayout', this.onRelayoutEvent);
      plot.removeListener?.('plotly_sliderchange', this.onSliderChange);
      plot.on('plotly_sliderchange', this.onSliderChange);

      // Clicking on a shape activates it but Plotly doesn't fire a dedicated
      // event — sample _activeShapeIndex on the next microtask so subscribers
      // (Region Editor) can mirror the selection.
      plot.removeEventListener('mousedown', this.onPlotMouseDown);
      this.onPlotMouseDown = () => setTimeout(() => this.shapeProjection.syncSelectionFromPlot(), 0);
      plot.addEventListener('mousedown', this.onPlotMouseDown);
    }
  }

  private relayoutEventHandler(event: any) {
    if (Object.keys(event).includes('dragmode')) {
      this.dragMode = event.dragmode;
    }
    const keys = Object.keys(event);
    // In-place shape edits and natively drawn shapes, mirrored into the store.
    this.shapeProjection.applyRelayout(event);
    // Drag-zoom: remember the box and re-fetch it at high definition.
    this.zoom.onRelayout(event);
    // if autoscale
    if (keys.includes('xaxis.autorange') && keys.includes('yaxis.autorange')) {
      // trigger an autoscale event to reset the selected image mode dropdown
      this.autoscaleEvent.next('an autoscale has happened');
      // select display type to trigger a new plotting update with all the necessary plotting parameters set
      this.tiles.selectDiagramDisplay();
    }
    // if showstack or aspectratio event
    if (event.showstack !== undefined || event.aspectratio !== undefined) {
      // Set new image info to trigger a plot update
      this.setImageInfo(event.showstack, event.aspectratio);
    }

    // Plotly may have updated the active shape index as part of the relayout
    // (e.g. clicking a shape's edit handle, or finishing a draw) — surface
    // that change to the Region Editor.
    this.shapeProjection.syncSelectionFromPlot();
  }

  public reloadAndPlot() {
    this.setImageInfo();
  }

  // ── Tool delegations ────────────────────────────────────────────────
  // The canvas tools (setActiveTool and the per-tool setters) are run by
  // BaseStoreVisualizer over this.canvasTools; Plotly needs no pointer gating.

  /** Box-prompted SAM: segment the drawn rectangles against our tool host
   *  (cached frame + coordinate transform + region store). */
  public segmentRectangles(): Promise<number> {
    return this.samTool.segmentBoxes(this.toolHost);
  }
  public segmentRectanglesCellpose(opts?: CellposeRunOptions): Promise<number> {
    if (!this.cellSegmenter) return Promise.resolve(0);
    return this.cellSegmentTool.segmentBoxes(this.toolHost, this.cellSegmenter, {
      ...opts,
      context: () => this.segmentContext(),
    });
  }
  /** The browser slide-crop over the loaded frames (one per slice of a stack). */
  public async cropImageRegion(box: CropBox, z?: number): Promise<ImageCrop | null> {
    return cropCachedRegion(this.getCachedImageData(), this.activeFrameIndex(), box, z);
  }
  public segmentViewCellpose(opts?: CellposeRunOptions): Promise<number> {
    if (!this.cellSegmenter) return Promise.resolve(0);
    return this.cellSegmentTool.segmentView(this, this.cellSegmenter, {
      ...opts,
      tileAccess: this.serverCropTiles(this.tiles),
      zIndex: this.displayedSlice(),
      context: () => this.segmentContext(),
    });
  }
  /** The image and slice a segmentation run belongs to (see CellSegmentRunOptions.context). */
  private segmentContext(): string {
    return `${this.fileName ?? ''}|${this.displayedSlice()}`;
  }
  /**
   * The source slice on screen. `activeFrameIndex()` indexes the cached frames, which is 0
   * whenever one slice is loaded on its own (`showStack` off), so it can't tell z=0 from z=1;
   * then the slice is `zIndex`. With the whole stack cached, frame i is slice i.
   */
  private displayedSlice(): number {
    if (this.cachedImageFrames && this.cachedImageFrames.length > 1) return this.activeFrameIndex();
    return this.zIndex.value || 0;
  }
  public setSamModel(id: string): void {
    this.samTool.setModel(id);
    this.samPointTool.setModel(id);
  }

  // ── IViewportHost implementation (for the on-canvas tools) ──────────

  /** The plot element the tool canvas overlays attach to. */
  public getOverlayContainer(): HTMLElement | null {
    return this.plotDiv ? document.getElementById(this.plotDiv) : null;
  }

  /** Plotly coordinate transform (screen <-> data via the axis objects). */
  public getCoordinateTransform(): ICoordinateTransform {
    return this.coordinateTransform;
  }

  // ── Canvas tool host ────────────────────────────────────────────────

  /**
   * Pixel data the wand needs for sampling. null = no image loaded.
   *
   * The traces draw cell (i, j) over `origin + [i, i + 1)·ratio` (see `firstCellCentre`), as OSD
   * and napari draw their pixels, so the frame starts at the cached origin: a click anywhere on a
   * cell floors to that cell, and traced outlines run along the cells' edges.
   */
  private getCachedImageData(): CachedImageData | null {
    if (!this.cachedImageFrames || this.cachedImageFrames.length === 0) return null;
    return {
      frames: this.cachedImageFrames,
      width: this.cachedImageWidth,
      height: this.cachedImageHeight,
      ratios: this.cachedImageRatios,
      isGrayscale: this.cachedIsGrayscale,
      // A high-def zoom caches the crop, whose pixel (0,0) is not image (0,0).
      originX: this.cachedFrameOrigin[0],
      originY: this.cachedFrameOrigin[1],
    };
  }

  /** Active frame index in the cached image stack. */
  private activeFrameIndex(): number {
    if (!this.cachedImageFrames || this.cachedImageFrames.length <= 1) return 0;
    const gd: any = document.getElementById(this.plotDiv);
    const sliderActive = gd?._fullLayout?.sliders?.[0]?.active;
    if (typeof sliderActive === 'number') return sliderActive;
    return this.zIndex.value || 0;
  }

  /** Capability-gated 3D scene controls (Plotly renders the 3D plot types). */
  getSurface3dControls() {
    return {
      setSurfaceDragMode: (mode: string) => this.setSurfaceDragMode(mode),
      resetSurfaceCamera: () => this.resetSurfaceCamera(),
    };
  }

  public setSurfaceDragMode(mode: string) {
    const gd = this.liveGd();
    if (gd) Plotly.relayout(gd, { 'scene.dragmode': mode } as any);
  }

  public resetSurfaceCamera() {
    const gd = this.liveGd();
    if (gd) Plotly.relayout(gd, { 'scene.camera': {} } as any);
  }

  /** Re-render a high-def zoom crop in the plot type on screen. Without this the
   *  re-fetch always fell back to a heatmap, so zooming in contour (or any
   *  registry type) reverted to heatmap. */
  private renderZoomCrop(
    frame: any[],
    ratios: number[],
    size: [number, number],
    imageSize: number[],
    fileName?: string,
  ): { rendered: Promise<unknown>; reapplyRange: boolean } {
    const impl = PLOTLY_PLOT_TYPE_IMPLS[this.plotType];
    this.zoomCropShown = true;
    const target: FramePlot = {
      plotDiv: this.plotDiv,
      urls: this.urls,
      frames: [frame],
      trueImgSize: imageSize,
      ratios,
      screenHeight: this.screenHeight,
    };
    const rendered = impl
      ? this.plotViaRegistry(
          this.plotDiv,
          impl,
          this.buildTraceInput(
            this.imageInfo,
            {
              data: [frame],
              ratios,
              sizes: size,
              filename: fileName,
            },
            imageSize,
          ),
          this.screenHeight,
        )
      : this.imageInfo?.isGrayscale
        ? this.plotHeatmap(target)
        : this.plotRGBHeatmap(target, size[0], size[1]);
    // plotViaRegistry already applies the type's own layout/range for non-image
    // layouts (chart/overlay); only the image-aligned paths re-apply the range.
    return { rendered, reapplyRange: !impl || impl.layoutKind === '2d-image' };
  }

  public setPlotType(plotType: PlotType) {
    this.plotType = plotType;
  }

  private setImageInfo(showStack?: boolean, scaleratio?: boolean) {
    // Nothing plotted yet (a host's first view is an image-less spatial dataset): there is no
    // image to describe, so nothing to re-plot — stop the spinner rather than throw.
    if (!this.trueImgSize) {
      this.state.setImageLoading(false);
      return;
    }
    // Build a partial image descriptor and push it to the host via the port.
    const imgInfo: Partial<IImageInfo> = {
      isGrayscale: this.imageInfo?.isGrayscale,
      trueImageSize: [this.trueImgSize[1], this.trueImgSize[3]],
      urls: this.urls,
      isStack: this.urls.length > 1,
      scaleRatio: scaleratio !== undefined ? scaleratio : this.scaleratio,
    };
    if (showStack !== undefined) imgInfo.showStack = showStack;
    if (this.fileName) imgInfo.fileName = this.fileName;
    this.state.setImageInfo(imgInfo);
  }

  /**
   * Switch the active image. The shared RegionStore owns the per-image region
   * cache (snapshot outgoing / restore incoming / clear selection / emit); we
   * delegate to it, then re-project the store's regions into Plotly's dict
   * working-set. Re-projecting unconditionally (even when the store no-ops for
   * the same image) means Plotly also picks up regions another backend (OSD)
   * added while it was off-screen. The switch is not redrawn onto the plot on
   * screen — that still shows the outgoing image, and the next plot draws the
   * incoming one's shapes. Called from `plot()` and from the router before any
   * backend renders.
   */
  public setActiveImage(imageInfo: IImageInfo) {
    this.shapeProjection.quietly(() => this.regionStore.setActiveImage(imageInfo));
    this.shapeProjection.syncFromStore();
  }

  /** The plot div, when it is in the document. {@link plotDiv} is the id of the last
   *  div plotted into, and this service is a root singleton: the visualizer that owned
   *  it may since have been destroyed (its replacement has a new `viz-plot-<n>` id) or
   *  not be attached yet, and Plotly.newPlot/purge with the id of a div that is not
   *  there throw "No DOM element with id '…' exists on the page". */
  private plotElement(): HTMLElement | null {
    return this.plotDiv ? document.getElementById(this.plotDiv) : null;
  }

  /** The plot div while it hosts a live Plotly graph, else null. `plotDiv`
   *  stays set after purgePlot() hands the div to another backend (OSD,
   *  napari-js), and Plotly.relayout/restyle throw on a non-Plotly div. */
  private liveGd(): any | null {
    const gd: any = this.plotDiv ? document.getElementById(this.plotDiv) : null;
    return gd?._fullLayout ? gd : null;
  }

  /** The live state an image-aligned layout is built from. */
  private layoutContext(): ImageLayoutContext {
    return {
      screenHeight: this.screenHeight,
      scaleratio: this.scaleratio,
      dragMode: this.dragMode,
      shapes: this.currentRenderShapes(this.regionStore.getShowShapeLabel()),
      fillColor: this.regionStore.getFillColor(),
      shapeColor: this.regionStore.getShapeColor(),
    };
  }

  private getHeatmapLayout(xRange: number[], yRange: number[]): any {
    return heatmapLayout(this.layoutContext(), xRange, yRange, this.imageLength);
  }

  /**
   * Get the currently displayed image as an image-js Image instance.
   * Used by the processing pipeline to obtain the input image.
   */
  public async getCurrentImage(): Promise<Image | null> {
    if (!this.imageInfo || !this.imageInfo.urls || this.imageInfo.urls.length === 0) {
      return null;
    }
    const zIdx = this.zIndex.value || 0;
    const url = this.imageInfo.urls[zIdx] || this.imageInfo.urls[0];
    return this.loader.loadImage(url);
  }

  /**
   * Get the currently displayed plot pixel data as a flat Uint8ClampedArray.
   * This captures whatever is actually rendered — including zoomed regions.
   * Returns { width, height, channels, data } or null if no plot is displayed.
   */
  public getDisplayedPixelData(): PixelData | null {
    const gd: any = this.plotDiv ? document.getElementById(this.plotDiv) : null;
    if (!gd?.data || gd.data.length === 0) return null;
    const index = gd.data[this.activeFrameIndex()] ? this.activeFrameIndex() : 0;
    // A trace drawn from a `source` has no `z`: its pixels are the channel display's.
    return tracePixels(gd.data[index]) ?? this.recolor.displayedPixels(index);
  }

  /** The image rect the displayed `z` grid covers, in full-image pixel coords —
   *  read off the live axis ranges (a high-def zoom relays them out to the crop),
   *  else the whole image (see axesSourceRect). */
  public getDisplayedSourceRect(): { x: number; y: number; width: number; height: number } | null {
    const gd: any = this.plotDiv ? document.getElementById(this.plotDiv) : null;
    return axesSourceRect(gd?._fullLayout?.xaxis?.range, gd?._fullLayout?.yaxis?.range, this.trueImgSize);
  }

  public reset() {
    this.renderGen++;
    this.recolor.clear();
    this.intensity.supersede();
    // Nothing on screen to blank when the div is gone (see plotElement); the next plot finds its own.
    const el = this.plotElement();
    if (el) Plotly.newPlot(el, [], this.getHeatmapLayout([0, 100], [100, 0]), CONFIG as any);
  }

  /**
   * Fully remove Plotly's DOM from the plot div (axes included). Used when
   * handing the div to another backend (OpenSeadragon) — unlike `reset()`,
   * which re-renders an empty plot and would leave the Plotly axes showing.
   */
  public purgePlot() {
    this.renderGen++;
    this.recolor.clear();
    const el = this.plotElement();
    if (el) Plotly.purge(el);
  }

  /** Export the heatmap as a PNG (the rendered plot already reflects the active
   *  colormap/window). The full-res tile composite is OSD's job. */
  public exportComposite(): void {
    this.downloadImage();
  }

  public downloadImage() {
    const gd = this.liveGd();
    if (gd) void Plotly.downloadImage(gd, { format: 'png', filename: this.fileName || 'image' });
  }

  public resetAxes() {
    this.zoom.resetAxes();
  }

  public setDragMode(mode: string | false) {
    this.dragMode = mode ? (mode as string) : '';
    if (!this.plotDiv) return;
    // Only relayout a LIVE Plotly graph. When another backend (OSD / napari-js) owns the view the
    // div id is still set but has no Plotly plot attached, and Plotly.relayout throws
    // ("can't access property _guiEditing, n is undefined"). That throw aborted the caller
    // (deactivateActiveTool → onSelectPlotType) before the re-plot ran, wedging the plot type
    // (e.g. stuck switching napari volume ↔ isosurface). Guard on `_fullLayout` like the zoom
    // helpers do so it safely no-ops when Plotly isn't the active renderer.
    const gd = document.getElementById(this.plotDiv) as unknown as { _fullLayout?: unknown } | null;
    if (!gd?._fullLayout) return;
    Plotly.relayout(this.plotDiv, { dragmode: mode } as any);
  }

  public zoomIn() {
    this.zoom.zoomIn();
  }

  public zoomOut() {
    this.zoom.zoomOut();
  }

  public isStackLoading$(): Observable<boolean> {
    return this.loader.stackLoading$.asObservable();
  }
  public setStackLoading(stackLoading: boolean) {
    this.loader.stackLoading$.next(stackLoading);
  }
  public getStackLoadingProgress$(): Observable<number> {
    return this.loader.stackLoadingProgress$.asObservable();
  }

  // Colormap / reverse-scale state lives in the shared VisualizerStore (the
  // base class forwards the getters); these setters add the Plotly-specific
  // live restyle as render glue.
  override setColormap(colormap: ColormapNode) {
    super.setColormap(colormap);
    const gd = this.liveGd(); // OSD/napari recolor via their own LUT
    const scale = colormap.data?.value;
    if (gd && scale != null) void Plotly.restyle(gd, { colorscale: [scale] } as Plotly.Data);
  }

  override setReverseScale(reverscale: boolean) {
    super.setReverseScale(reverscale);
    const gd = this.liveGd(); // OSD/napari recolor via their own LUT
    if (gd) void Plotly.restyle(gd, { reversescale: reverscale });
  }

  setShowStack(showstack: boolean) {
    if (!showstack) {
      this.zIndex.next(0);
    }
    if (this.imageInfo) this.imageInfo.showStack = showstack;
    this.loader.stackLoading$.next(showstack);
    const gd = this.liveGd();
    if (gd) Plotly.relayout(gd, { showstack: showstack } as any);
  }

  getAutoscaleEvent() {
    return this.autoscaleEvent.asObservable();
  }

  setZIndex(zIndex: number) {
    this.zIndex.next(zIndex);
  }

  /**
   * Unsubscribe Subscriptions
   */
  unsubscribe() {
    this.imageCachedSubscription?.unsubscribe();
    this.imageCachedSubscription = undefined;
    this.filenameSubscription?.unsubscribe();
    this.filenameSubscription = undefined;
    this.channelSub?.unsubscribe();
    this.channelSub = undefined;
    if (this.recolorFrame != null) cancelAnimationFrame(this.recolorFrame);
    this.recolorFrame = null;
    if (this.contourFrame != null) cancelAnimationFrame(this.contourFrame);
    this.contourFrame = null;
  }

  /** Live-apply the channel display window (zmin/zmax) + reverse/invert to the
   *  heatmap — or, for a colour image's `image` trace, recomposite it per channel
   *  (PlotlyImageRecolor). No-op when no Plotly plot is mounted (OSD owns the div). */
  private applyChannelDisplay(channels: any[], rev: boolean, inv: boolean, now = false): void {
    const gd = this.liveGd();
    if (!gd) return;
    if (this.recolor.active) {
      this.scheduleRecolor();
      return;
    }
    // Contours are traced again for a new window: once per frame, not per step of a slider drag.
    if (this.plotType === PlotType.CONTOUR && !now) {
      this.contourFrame ??= requestAnimationFrame(() => {
        this.contourFrame = null;
        this.applyChannelDisplay(
          this.store.currentChannelStates(),
          this.store.currentReverseScale(),
          this.store.currentInvert(),
          true,
        );
      });
      return;
    }
    void Plotly.restyle(
      gd,
      channelDisplayRestyle(
        channels,
        rev,
        inv,
        this.store.currentColormap()?.data?.value,
        this.plotType,
      ) as Plotly.Data,
    );
  }

  /**
   * Recolour the slice on screen on the next frame: a slider drag in the dialog
   * emits per step, and coalescing them keeps one recomposite per frame — and
   * none while the previous one is still encoding (see recolorShownFrame).
   */
  private scheduleRecolor(): void {
    if (this.recolorFrame != null) return;
    this.recolorFrame = requestAnimationFrame(() => {
      this.recolorFrame = null;
      void this.recolorShownFrame(this.activeFrameIndex());
    });
  }

  /** Restyle trace `index`'s `source` into the current channel display, unless it shows it
   *  already. One picture at a time: an edit made while one encodes is drawn after it, in the
   *  state current by then. */
  private async recolorShownFrame(index: number): Promise<void> {
    if (this.recoloring) {
      this.recolorAgain = true;
      return;
    }
    this.recoloring = true;
    try {
      const source = await this.recolor.frame(index);
      const gd = this.liveGd();
      if (source && gd) await Plotly.restyle(gd, { source: [source] } as Plotly.Data, [index]);
    } catch (err) {
      console.warn('[plotly] channel display update failed', err);
    } finally {
      this.recoloring = false;
    }
    if (this.recolorAgain) {
      this.recolorAgain = false;
      void this.recolorShownFrame(this.activeFrameIndex());
    }
  }

  /** Binned intensity histogram for a channel from the cached source frames
   *  (raw, pre-LUT). Grayscale cells are numbers; RGB cells are [r,g,b]; a
   *  serverless multichannel stack bins the channel's own raw plane. */
  getHistogram(channelIndex: number, _bins: number): IHistogram | null {
    const frames = this.cachedImageFrames;
    if (!frames?.length) return null;
    const plane = this.cachedChannelPlanes?.[this.activeFrameIndex()]?.[channelIndex];
    if (plane) return planeHistogram(plane);
    const frame = frames[this.activeFrameIndex()] ?? frames[0];
    if (!frame?.length) return null;
    return frameHistogram(frame, channelIndex);
  }

  /** Async histogram stream — Plotly renders heatmap frame data (already in
   *  memory, 8-bit luminance), so this just wraps the synchronous 8-bit
   *  histogram. Native 16-bit histograms only apply to the OSD tile path. */
  getHistogram$(channelIndex: number, bins: number): Observable<IHistogram | null> {
    return of(this.getHistogram(channelIndex, bins));
  }

  /** Data export (16-bit TIFF) is an OSD-tile-path feature backed by the server.
   *  Plotly renders heatmaps from frame data, so there's nothing to export here. */
  exportData(): void {
    console.warn('[plotly] 16-bit data export is not available for the heatmap backend.');
  }

  /** As the base class, but the file is named after the image on screen. */
  override exportRegions(regions: Region[]) {
    this.regionStore.exportRegions(regions, this.fileName);
  }

  getStackLoadingProgress() {
    return this.getStackLoadingProgress$();
  }

  isStackLoading() {
    return this.isStackLoading$();
  }
}
