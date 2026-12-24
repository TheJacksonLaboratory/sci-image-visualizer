import { Inject, Injectable, Optional } from '@angular/core';
import { BehaviorSubject, Subject } from 'rxjs';

import { TILE_ACCESS_PORT, type TileAccessPort } from '../../contracts/ports/tile-access.port';
import {
  canSegmentAutomatically,
  hasInstanceDecoder,
  isStackSession,
  type ISamSession,
  type ISamStackSession,
  type SamAutoSegmentParams,
  type SamDecoderSegmentParams,
  type SamEmbedding,
  type SamIntensityBounds,
  type SamModelDef,
  type SamTrackMask,
} from '../../contracts/sam.contract';
import type { IVisualizer, ReadableChannel } from '../../contracts/visualizer.contract';
import { Rectangle, Region } from '../../models/region';
import { withRegionPatch } from '../../models/region-clone';
import { AsyncToolStatus } from '../tool-kit/async-tool-status';
import {
  type ImageRect,
  type ViewCapture,
  captureView,
  currentMicronsPerPixel,
  fetchCrop,
  intersectRect,
  sampleCaptureRect,
} from '../segmentation/view-at-scale';
import { channelsToRgba } from '../../implementations/tile-server/channel-region';
import { DEFAULT_SAM2_MODEL_ID, SAM_MODELS, getSamModel, sam2Models } from '../segmentation/sam-model-registry';
import { CELL_SEGMENTER, type ICellSegmenter } from '../../contracts/cell-segmenter.contract';
import { stitchSlices } from './label-stitch';
import {
  type TileCore,
  cellDiameterPx,
  cutByField,
  inCore,
  minCellPixels,
  objectFields,
  planViewTiles,
  promptField,
  wellInside,
} from '../segmentation/model-scale';
import { SamSessionService } from '../segmentation/sam-session.service';
import { EmbeddingImage, OBJECT_RECIPE, PIXEL_RECIPE } from './features';
import { LoadedForest, forestCompatibility, fromJitForest, toJitForest } from './forest-json';
import { MicroSamComputeClient, ownBuffer } from './micro-sam-compute';
import type { ClassifierSamples, MosaicTile } from './micro-sam-compute-ops';
import { percentileBounds } from '../segmentation/sam2-onnx-core';
import {
  FrameMap,
  LABELLED,
  MICRO_SAM_PIXEL_SOURCE,
  MICRO_SAM_SOURCE,
  PREDICTED,
  RegionStyle,
  SliceTarget,
  buildInSlices,
  classStyle,
  commitSlices,
  outlineRegion,
  regionBox,
  regionFrameRings,
  replaceSlices,
  sliceRegions,
} from './micro-sam-regions';
import { PropagationOptions, projectPrompts, propagatePrompts } from './propagation';
import { type MaskRing, boxPromptIn, pointPromptIn, segmentBoxPrompts } from '../segmentation/sam-box-prompts';
import { type OutlineRing, matrixFrameOf } from './micro-sam-contours';
import type { ClickObject } from './click-prompts';
import { RegionScopeCache } from '../../store/region-scope-cache';
import { isAbortError } from '../../implementations/tile-server/transport';
import { regionAreaPx } from '../../region-editor/region-metrics';
import { regionContains } from '../../region-overlay/region-geometry';
import type { IImageInfo } from '../../contracts/image.contract';
import { SimpleSliceAccessService } from '../../implementations/simple-slice-access.service';
import { type SliceFileReader, sliceFileReader } from './slice-files';
import { ChannelReader, FramePixels, StackFrames, openStackFrames, stackBounds } from './stack-frames';
import { autoSegmentDefaults } from './unisam2-postprocess';
import { type ImageSizes, inFramePixels } from './object-sizes';

/** A class of the pixel or object classifier. `id` is 1-based and stable. */
export interface MicroSamClass {
  id: number;
  name: string;
  color: string;
}

export type ClassifierTask = 'pixel' | 'object';

/** What a micro-sam run needs from the visualizer. */
export type MicroSamTarget = SliceTarget &
  Pick<
    IVisualizer,
    | 'getDisplayedPixelData'
    | 'getDisplayedSourceRect'
    | 'getTrueImageSize'
    | 'getImageMeta'
    | 'getSelectedShapeIndices$'
    | 'getRegionUpdateEvent'
    | 'setClassificationColor'
    | 'cropImageRegion'
    | 'getReadableChannels'
    | 'readChannelRegion'
    | 'getMicronsPerPixel'
    | 'serverPixelsMatchDisplay'
  >;

/** An object labelled by a click (micro-sam's one dot per object), drawn where it was clicked. */
export interface LabelDot {
  x: number;
  y: number;
  color: string;
}

/** The fill opacity of the classes shown filled, until the user chooses another. */
export const CLASS_FILL_OPACITY = 0.6;

/** Most channels the dialog reads: the three a SAM model's image has (R, G, B). */
export const MAX_CHANNELS = 3;

/** Cellpose-SAM's id among the dialog's models. */
export const CELLPOSE_SAM_ID = 'cellpose-sam';

/**
 * What a dialog model can do: `sam2` (micro-sam2) segments automatically (UniSAM2), takes
 * clicks and follows them with SAM2's memory; `sam1` (micro-sam v1, patho-sam) takes clicks
 * and follows them by carrying each mask on as the next frame's prompt; `cellpose`
 * (Cellpose-SAM) segments automatically and is not promptable. Every SAM model feeds the
 * classifiers; with Cellpose-SAM they use the default micro-sam2 model's features.
 */
export type DialogModelKind = 'sam2' | 'sam1' | 'cellpose';

/** A model of the dialog's model list. */
export interface DialogModel {
  id: string;
  label: string;
  kind: DialogModelKind;
}

/** Cellpose-SAM's parameters in the dialog. */
export interface CellposeParams {
  /** Typical cell diameter in image pixels, for an image without a pixel size; 0 segments
   *  the view as it is. */
  diameter: number;
  /** Typical cell diameter in µm, for an image with a pixel size (see
   *  {@link cellposeDiameterPx}); 0 segments the view as it is. */
  diameterUm: number;
  /** Cell-probability threshold (Cellpose's `cellprob_threshold`). */
  cellprobThreshold: number;
}

/** Cellpose-SAM's defaults: Cellpose's own (no rescale, threshold 0) for an image without a
 *  pixel size; 10 µm (a typical nucleus) with one. */
export const CELLPOSE_DEFAULTS: CellposeParams = { diameter: 0, diameterUm: 10, cellprobThreshold: 0 };

/**
 * The cell diameter in full-resolution image pixels: from µm when the image reports its
 * pixel size (`mpp`, µm per pixel), else the pixel setting. 0 segments the view as it is.
 */
export function cellposeDiameterPx(params: CellposeParams, mpp: number | null): number {
  // One rule for the px and the µm field, whichever the dialog shows.
  return cellDiameterPx({ cellDiameterUm: params.diameterUm, cellDiameterPx: params.diameter }, mpp) ?? 0;
}

/** Cellpose's `min_size`: smaller pieces are dropped (pixels of the view). */
const CELLPOSE_MIN_SIZE = 15;
/** Smallest outline (pixels of the frame) kept from the instance decoder's labels. */
const DECODER_MIN_OUTLINE = 10;

/** Labels one area of an automatic run (see `segmentAreas`): a label image, or a volume of the
 *  stack from slice `base`. */
type AreaLabeller = (
  frames: StackFrames,
  i: number,
  n: number,
  say: (status: string) => void,
  part: AreaPart,
) => Promise<{
  labels: Uint32Array;
  width: number;
  height: number;
  depth: number;
  base: number;
  /** Smallest object kept, in label pixels, when the model has its own. */
  minSize?: number;
}>;

/** A part of an area read and labelled on its own (see {@link planViewTiles}): `rect` (absent: the
 *  whole area) at `factor` image pixels per pixel (absent: as displayed), keeping the objects
 *  centred in `core`. */
interface AreaPart {
  rect?: ImageRect;
  factor?: number;
  core?: TileCore;
  /** ≥ 1: how much larger than they are the model is told the cells are (see `ViewTilePlan`). */
  shrink?: number;
}

/** An area an automatic run segmented: from which rectangle (`box`; none for the view), and how
 *  many objects it found. */
interface SegmentedArea {
  box: Region | null;
  found: number;
  maxLabel: number;
}

/** A distinct colour per object / track id (cycled). */
const OBJECT_COLORS = [
  '#e6194b',
  '#3cb44b',
  '#ffe119',
  '#4363d8',
  '#f58231',
  '#911eb4',
  '#46f0f0',
  '#f032e6',
  '#bcf60c',
  '#fabebe',
  '#008080',
  '#e6beff',
  '#9a6324',
  '#800000',
  '#aaffc3',
  '#808000',
];

const DEFAULT_CLASSES: MicroSamClass[] = [
  { id: 1, name: 'Class 1', color: '#e6194b' },
  { id: 2, name: 'Class 2', color: '#4363d8' },
];

/** Training samples gathered on one view (slice + area), replaced when re-gathered there. */
type Samples = ClassifierSamples;

/** The slice on screen as last encoded: the embedding, by the session that made it. */
interface EncodedView {
  key: string;
  session: ISamSession;
  embedding: SamEmbedding;
  current: number;
  frame: FrameMap;
  /** The classifiers' feature map of it, once asked for. */
  image?: EmbeddingImage;
  /** Its intensity normalisation (micro-sam2's percentiles), what tiles extending it reuse. */
  bounds: SamIntensityBounds;
}

/**
 * The micro-sam tools: automatic segmentation (2-D and 3-D), prompt propagation
 * through a z-stack and tracking through a time series, and the pixel and object
 * classifiers, all on the micro-sam2 models in the browser (sci-image-visualizer#137).
 *
 * Provided in root and, like the other tool services, per viewer by
 * `provideVisualization()`: the classes, training samples and forests survive the
 * tool dialog closing and the view being re-rendered on a slice change. The model
 * session comes from the shared root {@link SamSessionService}
 * ({@link SamSessionService.withModelSession}): the dialog's model is used for the run
 * without becoming the session's selected model, and its residency holds (one model per
 * tab). One run at a time; {@link cancel} stops it, and a cancelled run changes no
 * region (every run checks its signal right before it writes).
 *
 * Nothing heavy runs on the page's thread: the model runs in the SAM worker (which a
 * cancel stops at its next step), and the outlines and the classifiers in the micro-sam
 * compute worker ({@link MicroSamComputeClient}, terminated on cancel); the regions are
 * then built a few milliseconds at a time.
 *
 * Everything works on the view on screen (the area the user sees, at the resolution
 * it is displayed or read back from the tile server), slice by slice: a 3-D run and a
 * propagation read the same area of every slice.
 */
@Injectable({ providedIn: 'root' })
export class MicroSamService {
  /** Busy flag, status text and download progress (the model). */
  readonly status = new AsyncToolStatus();
  /** Run progress, 0..1; -1 when not running or unknown. */
  readonly runProgress$ = new BehaviorSubject<number>(-1);
  /** What the run going on does, as "Cancel …" ends it (e.g. "tracking forward"); '' when idle. */
  readonly running$ = new BehaviorSubject<string>('');
  /** Emits when the classes or the classifiers change (the dialog redraws). */
  readonly changed$ = new Subject<void>();

  private modelId: string;
  private readonly classes: Record<ClassifierTask, MicroSamClass[]> = {
    pixel: DEFAULT_CLASSES.map((c) => ({ ...c })),
    object: DEFAULT_CLASSES.map((c) => ({ ...c })),
  };
  private readonly forests: Record<ClassifierTask, LoadedForest | null> = { pixel: null, object: null };
  private readonly samples: Record<ClassifierTask, Map<string, Samples>> = { pixel: new Map(), object: new Map() };
  private abort: AbortController | null = null;
  /** The last view encoded (for the classifiers and the click prompts): its session, the
   *  embedding, and the classifiers' feature map once asked for. */
  private view: EncodedView | null = null;
  /** The objects clicked on one slice, kept once their outline is gone: undo may bring it back
   *  (see {@link clickObjects}). */
  private clicks: { image: string; slice: number; objects: ClickObject[] } | null = null;
  /** Whether the last automatic run read the image coarser than the model's best scale: zooming
   *  in would find more. */
  coarse = false;
  /** The click previews, one after another. */
  private previews: Promise<unknown> = Promise.resolve();
  /** Whether the dialog's click prompts are armed; kept when the dialog is mounted again. */
  clickArmed = false;
  /** The object class a click on the view labels with (see {@link labelObjectAt}), or null;
   *  kept when the dialog is mounted again. */
  labelArmed: number | null = null;
  /** Each object's features as last read, by its outline (see {@link describeObjects}). */
  private readonly described = new WeakMap<object, { key: string; features: Float32Array | null }>();
  /** Whether the classes are shown filled once classified (micro-sam's class map look). */
  fillClasses = true;
  /** The fill opacity of the classes when filled (see the dialog's Opacity). */
  classOpacity = CLASS_FILL_OPACITY;
  /** The outlines and the classifiers, off the main thread. */
  private readonly compute = new MicroSamComputeClient();
  /** The image the dialog works on (see {@link setImage}). */
  private image: IImageInfo | null = null;
  /** The channels chosen for the runs, per image (see {@link setChannels}). */
  private readonly channelChoice = new Map<string, number[]>();
  /** The objects labelled by a click, per image and slice (`image|slice`). */
  private readonly dots = new Map<string, LabelDot[]>();
  /**
   * Classify each image or slice newly opened with the classifier kept (micro-sam's batch
   * annotators, which predict on the next image as it opens), per task.
   */
  readonly autoClassify: Record<ClassifierTask, boolean> = { pixel: false, object: false };
  /** The image and slice each task last classified (see {@link classifyNewView}). */
  private readonly classified: Record<ClassifierTask, string> = { pixel: '', object: '' };
  /**
   * Classify the parts of the view the pixel classifier has not classified yet as the view
   * is panned or zoomed out (see {@link extendPixelsToView}).
   */
  followView = true;
  /** Where the pixel classifier has classified (see {@link extendPixelsToView}). */
  private pixelGrid: PixelGrid | null = null;
  /** A follow-the-view run is in progress; `extendAgain` names the view that superseded it. */
  private extending = false;
  private extendAgain: MicroSamTarget | null = null;
  /** Tiles of the view the last follow-the-view run left for the next one. */
  extendLeft = 0;

  constructor(
    private readonly sam: SamSessionService,
    @Optional() @Inject(TILE_ACCESS_PORT) private readonly tiles: TileAccessPort | null = null,
    @Optional() private readonly sliceFiles: SimpleSliceAccessService | null = null,
    @Optional() @Inject(CELL_SEGMENTER) private readonly cellpose: ICellSegmenter | null = null,
  ) {
    const current = sam.getModel();
    this.modelId = current.sam2 ? current.id : DEFAULT_SAM2_MODEL_ID;
  }

  // ── model ──────────────────────────────────────────────────────────────────

  /** The dialog's models: micro-sam2, the SAM1 models (micro-sam v1,
   *  patho-sam) and Cellpose-SAM. */
  models(): DialogModel[] {
    return [
      ...sam2Models().map((m) => ({ id: m.id, label: m.label, kind: 'sam2' as const })),
      ...SAM_MODELS.filter((m) => m.variant !== 'sam2').map((m) => ({
        id: m.id,
        label: m.label,
        kind: 'sam1' as const,
      })),
      { id: CELLPOSE_SAM_ID, label: 'Cellpose-SAM', kind: 'cellpose' as const },
    ];
  }

  getModelId(): string {
    return this.modelId;
  }

  /** What the chosen model can do (see {@link DialogModelKind}). */
  modelKind(): DialogModelKind {
    if (this.modelId === CELLPOSE_SAM_ID) return 'cellpose';
    return getSamModel(this.modelId).variant === 'sam2' ? 'sam2' : 'sam1';
  }

  /** Whether the chosen SAM1 model (patho-sam) segments automatically, with micro-sam's
   *  instance decoder ({@link segmentWithDecoder}). */
  hasInstanceDecoder(): boolean {
    return this.modelKind() === 'sam1' && !!this.getModel().aisDecoderUrl;
  }

  /** The chosen model's name. */
  modelLabel(): string {
    return this.modelId === CELLPOSE_SAM_ID ? 'Cellpose-SAM' : this.getModel().label;
  }

  /** The SAM model the prompts and the classifiers run on: the chosen one, or with
   *  Cellpose-SAM chosen the default micro-sam2 model. */
  getModel(): SamModelDef {
    return getSamModel(this.samModelId());
  }

  private samModelId(): string {
    return this.modelId === CELLPOSE_SAM_ID ? DEFAULT_SAM2_MODEL_ID : this.modelId;
  }

  /**
   * Choose the model. When the classifiers' features change model, they were trained on
   * the old model's features, so they go (Cellpose-SAM keeps the default micro-sam2's).
   */
  setModel(id: string): void {
    if (id === this.modelId) return;
    const features = this.samModelId();
    this.modelId = id === CELLPOSE_SAM_ID ? id : getSamModel(id).id;
    if (this.samModelId() !== features) {
      this.view = null;
      for (const task of ['pixel', 'object'] as const) {
        this.forests[task] = null;
        this.samples[task].clear();
      }
    }
    this.changed$.next();
  }

  /** The automatic-segmentation defaults of the current model. */
  autoDefaults(dims: '2d' | '3d'): SamAutoSegmentParams {
    return autoSegmentDefaults(this.getModel().microSamId, dims);
  }

  /** Stop the run in progress (it rejects with an AbortError). */
  cancel(): void {
    this.abort?.abort();
  }

  // ── automatic segmentation ────────────────────────────────────────────────

  /**
   * Segment every object automatically, on the slice on screen (`2d`) or through the
   * stack (`3d`: one object keeps its id from slice to slice).
   *
   * Like Cellpose-SAM: with rectangles drawn on the slice on screen, each rectangle's
   * area is cropped (with the library's crop engines, see {@link openStackFrames}),
   * segmented, and its objects placed back by the crop's origin; a rectangle that
   * produced objects is replaced by them. With none, the whole view is segmented.
   * The outlines already there stay, an earlier run's too. Resolves with the regions added.
   */
  segmentAutomatically(
    viz: MicroSamTarget,
    dims: '2d' | '3d',
    params: SamAutoSegmentParams,
    sizes?: ImageSizes,
  ): Promise<number | undefined> {
    const task = dims === '2d' ? 'segmenting the slice' : 'segmenting the stack in 3-D';
    return this.run('Segmenting…', task, async (session, signal) => {
      if (!canSegmentAutomatically(session)) {
        throw new Error(
          `${this.getModel().label} has no automatic segmentation: choose a micro-sam2 model or Cellpose-SAM.`,
        );
      }
      // With sizes, the minimum is the dialog's (in the frame's pixels) and the outlines' own.
      const floor = sizes ? 0 : params.minSize;
      return this.segmentAreas(
        viz,
        dims,
        floor,
        signal,
        async (frames, i, n, say) => {
          if (dims === '2d' || frames.depth === 1) {
            say('Segmenting…');
            const embedding = await session.embed(await frames.read(frames.current), { signal });
            const at = sizes ? { ...params, minSize: inFramePixels(sizes, frameScale(frames)).minSize } : params;
            return { ...(await session.autoSegment(embedding, at, { signal })), base: frames.current };
          }
          say('Reading the stack…');
          const bounds = await stackBounds(frames, 8, signal);
          say(`Segmenting ${frames.depth} slices…`);
          const out = await session.autoSegmentVolume(frames.depth, frames.read, params, {
            bounds,
            signal,
            onProgress: (f) => this.runProgress$.next((i + f) / n),
          });
          return { ...out, base: 0 };
        },
        sizes,
      );
    });
  }

  /**
   * Box prompts ({@link segmentBoxPrompts}): each drawn rectangle of the slice on
   * screen segmented on that slice (`2d`) or on every slice of the stack (`3d`), the largest
   * piece of its mask kept. A rectangle's object takes its label and colour, and one object
   * id on every slice; a rectangle that found an object is replaced by it, the others stay.
   * Rectangles are read at full resolution, those near each other together
   * ({@link promptFrames}), in the channels chosen.
   */
  segmentRectangles(viz: MicroSamTarget, dims: '2d' | '3d'): Promise<number | undefined> {
    const task = dims === '2d' ? 'segmenting the rectangles' : 'segmenting the rectangles through the stack';
    return this.run('Segmenting…', task, async (session, signal) => {
      const boxes = promptBoxes(viz);
      if (!boxes.length) {
        throw new Error(
          this.modelKind() === 'sam2' || this.hasInstanceDecoder()
            ? 'Draw a rectangle around each object first.'
            : `${this.getModel().label} has no automatic segmentation: draw rectangles around the objects ` +
                '(or choose a micro-sam2 model or Cellpose-SAM).',
        );
      }
      const groups = await this.promptGroups(viz, boxes);
      const { depth, current: shown } = groups[0].frames;
      const stack = dims === '3d' && depth > 1;
      const slices = stack ? Array.from({ length: depth }, (_, z) => z) : [shown];
      const firstId = nextObjectId(viz);
      const added = new Map<number, Region[]>();
      const found = new Set<Region>();
      for (const [i, z] of slices.entries()) {
        signal.throwIfAborted();
        const at = stack ? `Slice ${z + 1}/${depth}: ` : '';
        const rings: (MaskRing | null)[] = boxes.map(() => null);
        let done = 0;
        for (const [g, { frames, members }] of groups.entries()) {
          signal.throwIfAborted();
          const parts = slices.length * groups.length;
          this.runProgress$.next(parts > 1 ? (i * groups.length + g) / parts : -1);
          this.status.status$.next(`${at}Encoding…`);
          const embedding = await session.embed(await frames.read(z), { signal });
          const found = await segmentBoxPrompts(
            session,
            embedding,
            members.map((k) => boxes[k].bounds as Rectangle),
            matrixFrameOf(frames),
            { signal, onBox: () => this.status.status$.next(`${at}Segmenting ${++done}/${boxes.length}…`) },
          );
          members.forEach((k, j) => (rings[k] = found[j]));
        }
        rings.forEach((ring, k) => {
          if (!ring) return;
          found.add(boxes[k]);
          addTo(
            added,
            z,
            outlineRegion(ring, {
              label: boxes[k].label || `Object ${firstId + k}`,
              color: boxes[k].color,
              source: MICRO_SAM_SOURCE,
              properties: { microSamRun: 'box', objectId: firstId + k, ...(stack ? { z } : {}) },
            }),
          );
        });
      }
      signal.throwIfAborted(); // a cancelled run writes nothing
      const current = displaySlice(viz);
      commitSlices(viz, current, added, (r, z) => z === current && found.has(r));
      return countRegions(added);
    });
  }

  /** The drawn rectangles by the area they are read in ({@link promptFrames}): those well inside
   *  the same one share it, so it is encoded once. */
  private async promptGroups(
    viz: MicroSamTarget,
    boxes: readonly Region[],
  ): Promise<{ frames: StackFrames; members: number[] }[]> {
    const view = captureView(viz)?.rect;
    const groups: { frames: StackFrames; members: number[] }[] = [];
    for (const [k, b] of boxes.entries()) {
      const box = view && intersectRect(b.bounds as Rectangle, view);
      const own = view && box && promptField(box, view);
      const shared =
        own && groups.find(({ frames: { rect } }) => rect.width >= own.width - 1 && wellInside(box, rect, view));
      if (shared) shared.members.push(k);
      // One off the view prompts nothing: it goes with whichever is there.
      else if (!box && groups.length) groups[0].members.push(k);
      else groups.push({ frames: box ? await this.promptFrames(viz, box) : await this.frames(viz), members: [k] });
    }
    return groups;
  }

  /**
   * {@link segmentAutomatically} with a SAM1 model's instance decoder (patho-sam), as micro-sam's
   * automatic segmentation: the slice on screen (`2d`), or every slice of the stack (`3d`), each
   * segmented on its own and the slices' objects joined where they overlap ({@link stitchSlices}).
   * Rectangles drawn on the slice are segmented and replaced as with micro-sam2.
   */
  segmentWithDecoder(
    viz: MicroSamTarget,
    dims: '2d' | '3d',
    params: SamDecoderSegmentParams,
    sizes?: ImageSizes,
  ): Promise<number | undefined> {
    const task = dims === '2d' ? 'segmenting the slice' : 'segmenting the stack';
    return this.run('Segmenting…', task, async (session, signal) => {
      if (!hasInstanceDecoder(session)) {
        throw new Error(`${this.getModel().label} has no automatic segmentation.`);
      }
      // Pieces under a few pixels are noise, whatever micro-sam's minimum size (0 by default).
      const minSize = sizes ? DECODER_MIN_OUTLINE : Math.max(params.minSize, DECODER_MIN_OUTLINE);
      return this.segmentAreas(
        viz,
        dims,
        minSize,
        signal,
        (frames, i, n, say) =>
          this.labelEachSlice(frames, dims, i, n, say, async (z) => {
            if (dims === '2d' || frames.depth === 1) say('Segmenting…');
            const embedding = await session.embed(await frames.read(z), { signal });
            const at = sizes ? { ...params, minSize: inFramePixels(sizes, frameScale(frames)).minSize } : params;
            return session.segmentInstances(embedding, at, {
              signal,
              onProgress: (f) => this.status.progress$.next(f < 1 ? f : -1),
            });
          }),
        sizes,
      );
    });
  }

  /**
   * The label image of a 2-D run (the slice on screen), or the label volume of a 3-D one: every
   * slice segmented on its own by `segment`, the slices' objects joined where they overlap
   * ({@link stitchSlices}). Shared by Cellpose-SAM and the instance decoder.
   */
  private async labelEachSlice(
    frames: StackFrames,
    dims: '2d' | '3d',
    i: number,
    n: number,
    say: (status: string) => void,
    segment: (z: number) => Promise<{ labels: Uint32Array; width: number; height: number }>,
  ): Promise<{ labels: Uint32Array; width: number; height: number; depth: number; base: number }> {
    if (dims === '2d' || frames.depth === 1) {
      const out = await segment(frames.current);
      return { labels: out.labels, width: out.width, height: out.height, depth: 1, base: frames.current };
    }
    const slices: Uint32Array[] = [];
    let size = { width: frames.width, height: frames.height };
    for (let z = 0; z < frames.depth; z++) {
      say(`Segmenting slice ${z + 1} of ${frames.depth}…`);
      this.runProgress$.next((i + z / frames.depth) / n);
      const out = await segment(z);
      size = { width: out.width, height: out.height };
      slices.push(out.labels);
    }
    say('Joining the slices…');
    const labels = stitchSlices(slices, size.width, size.height);
    return { labels, ...size, depth: frames.depth, base: 0 };
  }

  /**
   * {@link segmentAutomatically} with Cellpose-SAM: the slice on screen (`2d`), or every slice
   * of the stack (`3d`), each segmented on its own and the slices' objects joined where they
   * overlap ({@link stitchSlices}), so an object keeps its id through the stack. Rectangles
   * drawn on the slice are segmented and replaced as with the SAM models.
   *
   * With a cell diameter the image is read at the cells' scale, not the zoom's: at full
   * resolution from the tile server when zoomed out, a slice in overlapping tiles
   * ({@link planViewTiles}), a stack's slices each in one piece.
   */
  segmentCellpose(
    viz: MicroSamTarget,
    dims: '2d' | '3d',
    params: CellposeParams,
    sizes?: ImageSizes,
  ): Promise<number | undefined> {
    const cellpose = this.cellpose;
    const task =
      dims === '2d' ? 'segmenting the slice with Cellpose-SAM' : 'segmenting the stack with Cellpose-SAM';
    return this.runTask('Segmenting…', task, async (signal) => {
      if (!cellpose) throw new Error('Cellpose-SAM is not available here.');
      // µm with the image's pixel size, else pixels; in image pixels either way.
      const diameterPx = cellposeDiameterPx(params, currentMicronsPerPixel(viz));
      return this.segmentAreas(
        viz,
        dims,
        CELLPOSE_MIN_SIZE,
        signal,
        async (frames, i, n, say, part) => {
          // The cells' diameter in the frame's pixels, and as the model is told it.
          const cell = diameterPx > 0 ? diameterPx / frameScale(frames) : undefined;
          const diameter = cell && cell * (part.shrink ?? 1);
          const segment = async (z: number) => {
            const out = await cellpose.segmentCells(
              await frames.read(z),
              {
                onProgress: (f) => this.status.progress$.next(f < 1 ? f : -1),
                onStatus: (t) => say(t),
              },
              { diameter, cellprobThreshold: params.cellprobThreshold, signal },
            );
            signal.throwIfAborted();
            return out;
          };
          const out = await this.labelEachSlice(frames, dims, i, n, say, segment);
          // Cellpose-SAM traces small rings on blank background: a cell is not a third of its size.
          return cell ? { ...out, minSize: minCellPixels((cell * out.width) / frames.width) } : out;
        },
        sizes,
        diameterPx > 0
          ? (area) => {
              if (dims === '3d') return [{ rect: area, factor: 1 }];
              const plan = planViewTiles(area, 1, diameterPx);
              this.coarse ||= plan.coarse;
              return plan.tiles.map((t) => ({ rect: t.rect, factor: plan.factor, core: t, shrink: plan.shrink }));
            }
          : undefined,
      );
    });
  }

  /**
   * The automatic segmentations' shared flow: each drawn rectangle of the slice on screen
   * (or, with none, the whole view) is read as frames, labelled by `labelsOf` (a label
   * image, or a volume of the stack from slice `base`), outlined, and written: one object
   * id per label, a rectangle's objects with its label and colour (the whole view's each named
   * and coloured on its own), a rectangle that produced objects replaced by them. Every other
   * region stays, an earlier run's outlines too. `parts` splits an area into tiles, or sets the scale it is read
   * at. Resolves with the regions added.
   */
  private async segmentAreas(
    viz: MicroSamTarget,
    dims: '2d' | '3d',
    minSize: number,
    signal: AbortSignal,
    labelsOf: AreaLabeller,
    sizes?: ImageSizes,
    parts?: (area: ImageRect) => AreaPart[],
  ): Promise<number> {
    const boxes = promptBoxes(viz);
    const areas: (Region | null)[] = boxes.length ? boxes : [null];
    const view = viz.getDisplayedSourceRect?.() ?? null;
    const onScreen = parts ? (captureView(viz)?.rect ?? null) : null;
    this.coarse = false;
    // A rectangle is read with context around it, as the model needs to tell an object from
    // its surroundings (one drawn tight around a nucleus finds nothing on its own); its objects
    // are those centred in it, whole.
    const jobs = areas.flatMap((box) => {
      const area = box ? withContext(box.bounds as Rectangle, view) : null;
      const shown = onScreen && (area ? intersectRect(area, onScreen) : onScreen);
      const split = parts && shown ? parts(shown) : [area ? { rect: area } : {}];
      return split.map((part) => ({ box, part }));
    });
    const added = new Map<number, Region[]>();
    const done: SegmentedArea[] = [];
    const run = { viz, dims, minSize, sizes, signal, labelsOf };
    let nextId = nextObjectId(viz);
    for (const [i, { box, part }] of jobs.entries()) {
      signal.throwIfAborted();
      const area = await this.segmentArea(run, box, part, i, jobs.length, nextId, added);
      nextId += area.maxLabel;
      done.push(area);
    }
    signal.throwIfAborted(); // a cancelled run writes nothing
    const current = displaySlice(viz);
    // A rectangle that found nothing stays, to adjust and run again (as Cellpose's).
    const consumed = new Set(done.filter((a) => a.found > 0 && a.box).map((a) => a.box as Region));
    if (added.size) commitSlices(viz, current, added, (r, z) => z === current && consumed.has(r));
    return countRegions(added);
  }

  /** One area of {@link segmentAreas}, or a part of it: a drawn rectangle (`box`), or with none
   *  the view. Its objects go into `added`, numbered from `firstId`. */
  private async segmentArea(
    run: {
      viz: MicroSamTarget;
      dims: '2d' | '3d';
      minSize: number;
      /** The dialog's object sizes and outline simplification, in image pixels. */
      sizes?: ImageSizes;
      signal: AbortSignal;
      labelsOf: AreaLabeller;
    },
    box: Region | null,
    part: AreaPart,
    i: number,
    n: number,
    firstId: number,
    added: Map<number, Region[]>,
  ): Promise<SegmentedArea> {
    const { signal, dims } = run;
    const prefix = n > 1 ? `${part.core ? 'Tile' : 'Region'} ${i + 1}/${n}: ` : '';
    const say = (t: string) => this.status.status$.next(`${prefix}${t}`);
    const rect = box ? (box.bounds as Rectangle) : null;
    const frames = await this.frames(run.viz, part.rect ?? null, part.factor);
    if (part.factor && frameScale(frames) > part.factor * 1.02) this.coarse = true;
    // A rectangle's objects take its label and colour (an unlabelled one's, the object's name).
    const style = (z: number, label: number): RegionStyle => ({
      label: box?.label || `Object ${firstId + label - 1}`,
      color: box ? box.color : OBJECT_COLORS[(firstId + label - 2) % OBJECT_COLORS.length],
      source: MICRO_SAM_SOURCE,
      properties: { microSamRun: 'auto', objectId: firstId + label - 1, ...(dims === '3d' ? { z } : {}) },
    });
    const out = await run.labelsOf(frames, i, n, say, part);
    signal.throwIfAborted();
    say('Outlining…');
    // The sizes in the pixels of the label image (the frame read, at the view's scale).
    const sized = run.sizes ? inFramePixels(run.sizes, frames.rect.width / out.width) : null;
    const { outlines, maxLabel } = await this.compute.run(
      {
        op: 'labelOutlines',
        labels: out.labels,
        depth: out.depth,
        frame: { rect: frames.rect, width: out.width, height: out.height },
        minSize: Math.max(run.minSize, sized?.minSize ?? 0, out.minSize ?? 0),
        maxSize: sized?.maxSize,
        epsilon: sized?.epsilon,
      },
      { signal, transfer: ownBuffer(out.labels) },
    );
    let found = 0;
    await buildInSlices(
      outlines,
      (o) => {
        const z = out.base + o.z;
        const r = outlineRegion(o, style(z, o.label));
        if (rect && !centredIn(r, rect)) return;
        const at = part.core && regionBox(r);
        if (at && !inCore(at.x + at.width / 2, at.y + at.height / 2, part.core!)) return;
        addTo(added, z, r);
        found++;
      },
      signal,
    );
    return {
      box,
      found,
      maxLabel,
    };
  }

  // ── propagation and tracking ──────────────────────────────────────────────

  /**
   * Follow the objects clicked (see {@link addObject}) or boxed on the slice on screen
   * through the stack: `z` segments them on every slice of a volume (both directions),
   * `t` tracks them forward through a time series, each object one track
   * (`properties.trackId`). The boxes (rectangles on the slice on screen) and the click
   * previews are replaced by the objects' outlines.
   * Resolves with the regions added.
   */
  propagate(viz: MicroSamTarget, mode: 'z' | 't'): Promise<number | undefined> {
    return this.run(
      mode === 'z' ? 'Propagating…' : 'Tracking…',
      mode === 'z' ? 'propagating through z' : 'tracking forward',
      async (session, signal) => {
        if (this.modelKind() === 'cellpose') {
          throw new Error('Cellpose-SAM takes no prompts: choose a SAM model to follow objects.');
        }
        // micro-sam2 follows the objects with SAM2's memory; the others carry each mask on.
        const memory = isStackSession(session) && session.canPropagate();
        const frames = await this.frames(viz);
        if (frames.depth < 2) throw new Error('Propagation needs a stack: this image has one plane.');
        const boxes = promptBoxes(viz);
        const clicked = this.clickObjects(viz).filter((o) => o.points.some((p) => p.label === 1));
        if (!boxes.length && !clicked.length) {
          throw new Error('Click each object to follow on this slice (or draw a rectangle around it).');
        }
        const firstId = Math.max(nextObjectId(viz), ...clicked.map((o) => o.id + 1));
        const frame = matrixFrameOf(frames);
        const prompts = clicked.map((o) => ({
          objectId: o.id,
          prompt: pointPromptIn(o.points, frame, frames.width, frames.height),
        }));
        // A rectangle off the view prompts nothing, and stays.
        const used = new Set<Region>();
        boxes.forEach((r, k) => {
          const prompt = boxPromptIn(r.bounds as Rectangle, frame, frames.width, frames.height);
          if (!prompt) return;
          prompts.push({ objectId: firstId + k, prompt });
          used.add(r);
        });
        this.status.status$.next('Reading the stack…');
        const bounds = await stackBounds(frames, 8, signal);
        // Each mask becomes a region as it arrives, so the masks are not all held at once;
        // the regions are written together at the end.
        const added = new Map<number, Region[]>();
        // Each mask is outlined in the compute worker while the model goes on with the next.
        const outlining: Promise<void>[] = [];
        const toRegion = (frame: number, id: number, m: SamTrackMask) => {
          const style: RegionStyle = {
            label: mode === 't' ? `Track ${id}` : `Object ${id}`,
            color: OBJECT_COLORS[(id - 1) % OBJECT_COLORS.length],
            source: MICRO_SAM_SOURCE,
            properties:
              mode === 't'
                ? { microSamRun: 'track', objectId: id, trackId: id, t: frame }
                : { microSamRun: 'propagate', objectId: id },
          };
          const frameMap = { rect: frames.rect, width: m.width, height: m.height };
          outlining.push(
            this.compute
              .run({ op: 'maskOutline', mask: m.mask, frame: frameMap }, { signal, transfer: ownBuffer(m.mask) })
              .then((o) => {
                if (o) addTo(added, frame, outlineRegion(o, style));
              }),
          );
        };
        try {
          const options: PropagationOptions = {
            mode,
            seed: frames.current,
            depth: frames.depth,
            bounds,
            signal,
            onMask: toRegion,
            onProgress: (done, total) => {
              this.runProgress$.next(done / total);
              this.status.status$.next(`${mode === 'z' ? 'Propagating' : 'Tracking'}… ${done}/${total}`);
            },
          };
          await (memory
            ? propagatePrompts(session as ISamStackSession, frames.read, prompts, options)
            : projectPrompts(session, frames.read, prompts, options));
          await Promise.all(outlining);
        } finally {
          // A failed or cancelled run leaves outlines unawaited: settle them quietly.
          for (const p of outlining) p.catch(() => undefined);
        }
        signal.throwIfAborted(); // a cancelled run writes nothing
        const ids = new Set(clicked.map((o) => o.id));
        commitSlices(
          viz,
          frames.current,
          added,
          (r, z) => z === frames.current && (used.has(r) || isClickPreview(r, ids)),
        );
        return countRegions(added);
      },
    );
  }

  // ── click prompts ─────────────────────────────────────────────────────────

  /**
   * The objects clicked on the slice on screen (none while another slice or image is shown).
   * Once segmented, an object counts only while its outline is there: one deleted, undone or
   * not found is not followed through the stack.
   */
  clickObjects(viz: SliceTarget): readonly ClickObject[] {
    const objects = this.rememberedClicks(viz);
    if (!objects.length) return objects;
    const regions = viz.getRegions();
    return objects.filter((o) => !o.settled || regions.some((r) => isClickPreview(r, new Set([o.id]))));
  }

  /** Every object clicked on the slice on screen, its outline there or not. */
  private rememberedClicks(viz: object): readonly ClickObject[] {
    const c = this.clicks;
    return c && c.image === this.imageId() && c.slice === displaySlice(viz) ? c.objects : [];
  }

  /**
   * A click at image pixel (`x`, `y`) on the slice on screen: a new object to follow.
   * {@link segmentClick} shows it.
   */
  addObject(viz: SliceTarget, x: number, y: number): ClickObject {
    const objects = this.rememberedClicks(viz);
    const last = objects[objects.length - 1];
    const obj: ClickObject = {
      id: Math.max(nextObjectId(viz), last ? last.id + 1 : 1),
      points: [{ x, y, label: 1 }],
    };
    this.clicks = { image: this.imageId(), slice: displaySlice(viz), objects: [...objects, obj] };
    return obj;
  }

  /**
   * A point at image pixel (`x`, `y`) to leave out of the last object clicked on the slice on
   * screen. Null when no object has been clicked.
   * {@link segmentClick} shows the object again.
   */
  excludePoint(viz: SliceTarget, x: number, y: number): ClickObject | null {
    const objects = this.clickObjects(viz);
    const last = objects[objects.length - 1];
    if (!last) return null;
    last.points.push({ x, y, label: 0 });
    return last;
  }

  /**
   * Segment a clicked object on the slice on screen, from its points, and show it as its
   * outline (replacing the one shown before for it). The view is encoded once and reused
   * while it does not change; previews run one after another. Resolves with whether the
   * object was found (undefined when another run was going on, or the object is gone).
   */
  segmentClick(viz: MicroSamTarget, obj: ClickObject): Promise<boolean | undefined> {
    const next = this.previews.then(() =>
      this.run('Segmenting…', `segmenting object ${obj.id}`, async (session, signal) => {
        if (!this.clickObjects(viz).includes(obj)) return undefined; // deleted, or another slice
        const shown = captureView(viz)?.rect;
        let o: OutlineRing | null;
        for (;;) {
          const frames = await this.promptFrames(viz, pointsBox(obj.points), obj.field);
          const { res, frame } = await this.decodePoints(viz, session, signal, frames, obj);
          o = await this.compute.run(
            { op: 'maskOutline', mask: res.mask, frame },
            { signal, transfer: ownBuffer(res.mask) },
          );
          signal.throwIfAborted();
          // Cut off by the area read: a larger object than the models' usual ones. Read more of it.
          const box = o && ringBox(o);
          if (!box || !shown || !cutByField(box, frame.rect, shown, (2 * frame.rect.width) / frame.width)) break;
          obj.field = 2 * Math.max(frame.rect.width, frame.rect.height);
        }
        if (!this.clickObjects(viz).includes(obj)) return undefined;
        const ids = new Set([obj.id]);
        const regions = viz.getRegions().filter((r) => !isClickPreview(r, ids));
        if (o) {
          regions.push(
            outlineRegion(o, {
              label: `Object ${obj.id}`,
              color: OBJECT_COLORS[(obj.id - 1) % OBJECT_COLORS.length],
              source: MICRO_SAM_SOURCE,
              properties: { microSamRun: 'click', objectId: obj.id },
            }),
          );
        }
        viz.setRegions(regions);
        return !!o;
      }).finally(() => (obj.settled = true)),
    );
    this.previews = next.catch(() => undefined);
    return next;
  }

  /** Decode a clicked object's points on `frames`, encoded once. */
  private async decodePoints(
    viz: MicroSamTarget,
    session: ISamSession,
    signal: AbortSignal,
    frames: StackFrames,
    obj: ClickObject,
  ): Promise<{ res: Awaited<ReturnType<ISamSession['decode']>>; frame: FrameMap }> {
    let view = await this.encodeView(viz, session, signal, frames);
    const f = view.frame;
    const prompt = pointPromptIn(obj.points, matrixFrameOf(f), f.width, f.height);
    let res;
    try {
      res = await session.decode(view.embedding, prompt);
    } catch (e) {
      // The model keeps a few encoded images; runs since may have pushed this one out.
      if (!/expired/i.test((e as Error)?.message ?? '')) throw e;
      this.view = null;
      view = await this.encodeView(viz, session, signal, frames);
      res = await session.decode(view.embedding, prompt);
    }
    signal.throwIfAborted();
    return { res, frame: { rect: f.rect, width: res.width, height: res.height } };
  }

  /** The image the clicks belong to. */
  private imageId(): string {
    return RegionScopeCache.imageKey(this.image ?? undefined) ?? '';
  }

  // ── channels ──────────────────────────────────────────────────────────────

  /** The channels of the image on screen the runs can read on their own: a multichannel,
   *  non-RGB image's (none for an RGB or single-channel one). */
  readableChannels(viz: MicroSamTarget | null | undefined): ReadableChannel[] {
    const all = viz?.getReadableChannels?.() ?? null;
    return all && all.length > 1 && viz?.readChannelRegion ? all : [];
  }

  /** The channels the runs read on this image, in the order they go to R, G and B; empty
   *  for the image as it is displayed. */
  getChannels(): readonly number[] {
    return this.channelChoice.get(this.imageId()) ?? [];
  }

  /**
   * Choose the channels the runs read (at most {@link MAX_CHANNELS}, laid in R, G and B as
   * micro-sam lays an image's channels); empty reads the image as it is displayed. The
   * classifiers were trained on the other channels' features, so they go.
   */
  setChannels(channels: readonly number[]): void {
    const next = [...new Set(channels)].slice(0, MAX_CHANNELS);
    const prev = this.getChannels();
    if (next.length === prev.length && next.every((c, i) => c === prev[i])) return;
    if (next.length) this.channelChoice.set(this.imageId(), next);
    else this.channelChoice.delete(this.imageId());
    this.view = null;
    for (const task of ['pixel', 'object'] as const) {
      this.forests[task] = null;
      this.samples[task].clear();
    }
    this.changed$.next();
  }

  // ── classes ───────────────────────────────────────────────────────────────

  getClasses(task: ClassifierTask): readonly MicroSamClass[] {
    return this.classes[task];
  }

  /** Add a class (next id, a colour of its own); the trained classifier no longer fits. */
  addClass(task: ClassifierTask, name?: string): MicroSamClass {
    const list = this.classes[task];
    const id = Math.max(0, ...list.map((c) => c.id)) + 1;
    const c = { id, name: name?.trim() || `Class ${id}`, color: OBJECT_COLORS[(id - 1) % OBJECT_COLORS.length] };
    list.push(c);
    this.forests[task] = null;
    this.changed$.next();
    return c;
  }

  /** Rename or recolour a class. Labels already given keep their old name. */
  updateClass(task: ClassifierTask, id: number, patch: Partial<Pick<MicroSamClass, 'name' | 'color'>>): void {
    const c = this.classes[task].find((k) => k.id === id);
    if (!c) return;
    if (patch.name !== undefined && patch.name.trim()) c.name = patch.name.trim();
    if (patch.color) c.color = patch.color;
    this.changed$.next();
  }

  /** Remove a class (two stay); its samples and the trained classifier go. */
  removeClass(task: ClassifierTask, id: number): void {
    const list = this.classes[task];
    if (list.length <= 2) return;
    const k = list.findIndex((c) => c.id === id);
    if (k < 0) return;
    list.splice(k, 1);
    this.samples[task].clear();
    this.forests[task] = null;
    this.changed$.next();
  }

  /** Whether a classifier is trained (or imported) for the task. */
  hasClassifier(task: ClassifierTask): boolean {
    return this.forests[task] !== null;
  }

  // ── pixel classification ──────────────────────────────────────────────────

  /**
   * Train the pixel classifier on the scribbles of the slice on screen (regions
   * labelled with a class name, e.g. painted with the brush in that class) together
   * with those gathered on other views before, then classify the view. Resolves with
   * the class regions added.
   */
  trainPixels(viz: MicroSamTarget): Promise<number | undefined> {
    return this.run('Training the pixel classifier…', 'training the pixel classifier', async (session, signal) => {
      const view = await this.viewEmbedding(viz, session, signal);
      const classes = this.classes.pixel;
      const scribbles = sliceRegions(viz, view.current, view.current)
        .filter((r) => isScribble(r, classes))
        .map((r) => ({ rings: regionFrameRings(r, view.frame), classIndex: classIndexOf(classes, r.label) + 1 }));
      const samples = await this.compute.run(
        { op: 'pixelSamples', image: view.image, scribbles, nClasses: classes.length },
        { signal },
      );
      this.samples.pixel.set(view.key, samples);
      const forest = await this.train('pixel', samples.dim, signal);
      return this.writePixelClasses(viz, view, forest, signal);
    });
  }

  /** Classify the view with the current pixel classifier (trained or imported). */
  predictPixels(viz: MicroSamTarget): Promise<number | undefined> {
    return this.run('Classifying pixels…', 'classifying the pixels', async (session, signal) => {
      const forest = this.requireForest('pixel');
      const view = await this.viewEmbedding(viz, session, signal);
      return this.writePixelClasses(viz, view, forest, signal);
    });
  }

  private async writePixelClasses(
    viz: MicroSamTarget,
    view: { current: number; frame: FrameMap; image: EmbeddingImage; bounds: SamIntensityBounds },
    forest: LoadedForest,
    signal: AbortSignal,
  ): Promise<number> {
    this.status.status$.next('Classifying pixels…');
    const z = view.current;
    const frame = view.frame;
    const proba = await this.compute.run({ op: 'pixelProba', image: view.image, forest }, { signal });
    // Read from the screen: once the view extends, read again as its tiles are (from the tile
    // server or the chosen channels), so the tiles of the class map are read alike.
    const reread = !!this.tiles || !!this.channelReader(viz);
    const tile: StoredTile = { ...proba, rect: frame.rect, full: true, reread };
    const regions = await this.classRegions([tile], frame, forest, signal);
    signal.throwIfAborted(); // a cancelled run writes nothing
    this.markClassified(viz, 'pixel');
    for (const c of forest.classes) viz.setClassificationColor(c.name, c.color);
    commitSlices(
      viz,
      z,
      new Map([[z, regions]]),
      (r, rz) => rz === z && r.source === MICRO_SAM_PIXEL_SOURCE && centredIn(r, frame.rect),
    );
    // The class map extends from here (see extendPixelsToView): this view is the grid's tile.
    this.pixelGrid = {
      forest,
      image: this.imageId(),
      x0: frame.rect.x,
      y0: frame.rect.y,
      tileWidth: frame.rect.width,
      tileHeight: frame.rect.height,
      frameWidth: frame.width,
      frameHeight: frame.height,
      bounds: view.bounds,
      tiles: new Map([[tileKey(z, { col: 0, row: 0 }), tile]]),
      traced: new Map(),
    };
    return regions.length;
  }

  /** Class regions of tiles' probabilities, traced as one class map over `frame`. */
  private async classRegions(
    tiles: StoredTile[],
    frame: FrameMap,
    forest: LoadedForest,
    signal: AbortSignal,
  ): Promise<Region[]> {
    const outlines = await this.compute.run(
      {
        op: 'classMosaic',
        tiles: tiles.map(({ proba, gh, gw, nClasses, rect }) => ({ proba, gh, gw, nClasses, rect })),
        nClasses: forest.classes.length,
        frame,
      },
      { signal },
    );
    const regions: Region[] = [];
    await buildInSlices(
      outlines,
      (o) => regions.push(outlineRegion(o, classStyle(forest.classes[o.classIndex]))),
      signal,
    );
    return regions;
  }

  /**
   * Extend the pixel classification to the view (micro-sam classifies the whole image): the
   * parts of the view the classifier has not classified yet, in tiles the size of the view it
   * last classified by hand, read at that view's scale and normalised with its intensities, so
   * the classifier sees the image as it was trained to, whatever the zoom. Tiles are read from
   * the tile server (or the chosen channels), else from the screen; nearest the centre first,
   * at most {@link MAX_EXTEND_TILES} a run, each shown as it is done. Then the classified tiles
   * in view are traced again as ONE class map (see {@link traceView}): a class across tiles is
   * one region, without the tiles' edges. A view that moves again supersedes the run: the
   * tiles done stay. Undefined when there is nothing to do (no classifier, the option off,
   * the view traced already, or another run in progress).
   */
  async extendPixelsToView(viz: MicroSamTarget): Promise<number | undefined> {
    const forest = this.forests.pixel;
    const grid = this.pixelGrid;
    if (!this.followView || !forest || !grid || grid.forest !== forest || grid.image !== this.imageId()) {
      return undefined;
    }
    if (this.status.busy$.value) {
      if (this.extending) {
        this.extendAgain = viz;
        this.abort?.abort();
      }
      return undefined;
    }
    const view = captureView(viz);
    if (!view) return undefined;
    const z = displaySlice(viz);
    const size = viz.getTrueImageSize?.();
    const bounds = size ? { x: 0, y: 0, width: size.width, height: size.height } : null;
    const cx = view.rect.x + view.rect.width / 2;
    const cy = view.rect.y + view.rect.height / 2;
    const inView = gridTiles(grid, view.rect, bounds);
    const stored = (t: GridTile) => grid.tiles.get(tileKey(z, t));
    const missing = inView.filter((t) => !stored(t)?.full);
    // The view classified by hand is read again with the tiles extending it (see writePixelClasses).
    const todo = (missing.length ? inView.filter((t) => !stored(t)?.full || stored(t)?.reread) : []).sort(
      (a, b) =>
        Math.hypot(a.rect.x + a.rect.width / 2 - cx, a.rect.y + a.rect.height / 2 - cy) -
        Math.hypot(b.rect.x + b.rect.width / 2 - cx, b.rect.y + b.rect.height / 2 - cy),
    );
    this.extendLeft = Math.max(0, todo.length - MAX_EXTEND_TILES);
    const batch = todo.slice(0, MAX_EXTEND_TILES);
    if (!batch.length && !this.needsTrace(viz, grid, z, inView)) return undefined;
    const factor = grid.tileWidth / grid.frameWidth;
    const channels = this.channelReader(viz);
    this.extending = true;
    let added: number | undefined;
    try {
      const job = async (signal: AbortSignal, session?: ISamSession): Promise<number> => {
        if (session) {
          const featureMap = requireFeatureMap(session);
          try {
            for (const [i, t] of batch.entries()) {
              signal.throwIfAborted();
              this.runProgress$.next(i / batch.length);
              this.status.status$.next(`Classifying the view… tile ${i + 1} of ${batch.length}`);
              const pixels = await this.readTile(view, t.rect, factor, z, channels);
              const frame = { rect: pixels.rect, width: pixels.width, height: pixels.height };
              const embedding = await session.embed(pixels, { signal, bounds: grid.bounds });
              const image = toEmbeddingImage(await featureMap(embedding, { signal }), frame);
              const proba = await this.compute.run({ op: 'pixelProba', image, forest }, { signal });
              // A tile read only in part (the screen's part of it) is read again once more shows.
              const tile: StoredTile = {
                ...proba,
                rect: frame.rect,
                full: covers(frame.rect, t.rect),
                reread: false,
              };
              const regions = await this.classRegions([tile], frame, forest, signal);
              signal.throwIfAborted(); // a cancelled tile writes nothing; those done stay
              grid.tiles.set(tileKey(z, t), tile);
              for (const c of forest.classes) viz.setClassificationColor(c.name, c.color);
              // Shown at once; traced with its neighbours below.
              commitSlices(
                viz,
                z,
                new Map([[z, regions]]),
                (r, rz) => rz === z && r.source === MICRO_SAM_PIXEL_SOURCE && centredIn(r, frame.rect),
              );
            }
          } catch (e) {
            // Superseded by a view that moved again: keep the tiles done, go on from there.
            if (isAbortError(e) && this.extendAgain) return 0;
            throw e;
          }
        }
        this.runProgress$.next(-1);
        return this.traceView(viz, grid, z, inView, forest, signal);
      };
      added = batch.length
        ? await this.run('Classifying the view…', 'classifying the view', (session, signal) =>
            job(signal, session),
          )
        : await this.runTask('Drawing the classes…', 'drawing the classes', (signal) => job(signal));
    } catch (e) {
      if (!(isAbortError(e) && this.extendAgain)) throw e;
    } finally {
      this.extending = false;
    }
    const again = this.extendAgain;
    this.extendAgain = null;
    if (!again) return added;
    const more = await this.extendPixelsToView(again);
    return more === undefined ? added : (added ?? 0) + more;
  }

  /**
   * The classified tiles {@link traceView} traces together: those in view, and the tiles under
   * class regions that reach into them (so no region is cut where the traced area ends).
   */
  private mosaicTiles(
    viz: MicroSamTarget,
    grid: PixelGrid,
    z: number,
    inView: GridTile[],
  ): Map<string, StoredTile> {
    const out = new Map<string, StoredTile>();
    for (const t of inView) {
      const k = tileKey(z, t);
      const s = grid.tiles.get(k);
      if (s) out.set(k, s);
    }
    if (!out.size) return out;
    const boxes = sliceRegions(viz, z, displaySlice(viz))
      .filter((r) => r.source === MICRO_SAM_PIXEL_SOURCE)
      .map((r) => regionBox(r))
      .filter((b): b is ImageRect => !!b);
    for (let round = 0; round < 4; round++) {
      const area = [...out.values()].map((t) => t.rect);
      let grown = false;
      for (const b of boxes) {
        if (!area.some((a) => intersectRect(a, b, 0.5))) continue;
        for (const t of gridTiles(grid, b, null)) {
          const k = tileKey(z, t);
          const s = grid.tiles.get(k);
          if (s && !out.has(k)) {
            out.set(k, s);
            grown = true;
          }
        }
      }
      if (!grown) break;
    }
    return out;
  }

  /** Whether the view's classified tiles are not yet traced together (see {@link traceView}). */
  private needsTrace(viz: MicroSamTarget, grid: PixelGrid, z: number, inView: GridTile[]): boolean {
    const tiles = this.mosaicTiles(viz, grid, z, inView);
    return tiles.size > 1 && grid.traced.get(z) !== [...tiles.keys()].sort().join(' ');
  }

  /**
   * Trace the classified tiles of the view (see {@link mosaicTiles}) again as one class map, at
   * the scale classified (coarser when they are many: at most {@link MOSAIC_MAX_PIXELS}), and
   * put its regions in place of the class regions over them. Resolves with the regions.
   */
  private async traceView(
    viz: MicroSamTarget,
    grid: PixelGrid,
    z: number,
    inView: GridTile[],
    forest: LoadedForest,
    signal: AbortSignal,
  ): Promise<number> {
    const tiles = this.mosaicTiles(viz, grid, z, inView);
    const key = [...tiles.keys()].sort().join(' ');
    if (tiles.size < 2 || grid.traced.get(z) === key) return 0;
    this.status.status$.next('Drawing the classes…');
    const rects = [...tiles.values()].map((t) => t.rect);
    const x0 = Math.min(...rects.map((r) => r.x));
    const y0 = Math.min(...rects.map((r) => r.y));
    const x1 = Math.max(...rects.map((r) => r.x + r.width));
    const y1 = Math.max(...rects.map((r) => r.y + r.height));
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    let k = grid.frameWidth / grid.tileWidth; // frame pixels per image pixel
    const n = rect.width * rect.height * k * k;
    if (n > MOSAIC_MAX_PIXELS) k *= Math.sqrt(MOSAIC_MAX_PIXELS / n);
    const frame = {
      rect,
      width: Math.max(1, Math.round(rect.width * k)),
      height: Math.max(1, Math.round(rect.height * k)),
    };
    const regions = await this.classRegions([...tiles.values()], frame, forest, signal);
    signal.throwIfAborted();
    commitSlices(viz, z, new Map([[z, regions]]), (r, rz) => {
      if (rz !== z || r.source !== MICRO_SAM_PIXEL_SOURCE) return false;
      const b = regionBox(r);
      return !!b && rects.some((t) => intersectRect(t, b, 0.5));
    });
    grid.traced.set(z, key);
    return regions.length;
  }

  /** A tile of the image at `factor` image pixels per frame pixel (see {@link extendPixelsToView}). */
  private async readTile(
    view: ViewCapture,
    rect: ImageRect,
    factor: number,
    z: number,
    channels: ChannelReader | null,
  ): Promise<FramePixels & { rect: ImageRect }> {
    const width = Math.max(1, Math.round(rect.width / factor));
    const height = Math.max(1, Math.round(rect.height / factor));
    if (channels) {
      const planes = await channels(rect, width, height, z);
      if (planes?.length) return { data: channelsToRgba(planes, width, height), width, height, rect };
    }
    if (this.tiles) {
      const t = await fetchCrop(this.tiles, rect, width, height, z);
      if (t) return { data: t.data, width: t.width, height: t.height, rect };
    }
    const s = await sampleCaptureRect(view, rect, factor);
    return { data: s.data, width: s.width, height: s.height, rect: s.rect };
  }

  /**
   * Classify the pixels of every slice (the view's area) with the current pixel
   * classifier, as micro-sam's Apply to Volume. Without a stack source only the slice on
   * screen. Resolves with the class regions added.
   */
  predictPixelsEverySlice(viz: MicroSamTarget): Promise<number | undefined> {
    return this.run(
      'Classifying pixels on every slice…',
      'classifying the pixels of every slice',
      async (session, signal) => {
        const forest = this.requireForest('pixel');
        const featureMap = requireFeatureMap(session);
        const frames = await this.frames(viz);
        const zs = Array.from({ length: frames.depth }, (_, z) => (frames.depth > 1 ? z : frames.current));
        const added = new Map<number, Region[]>();
        for (const [i, z] of zs.entries()) {
          signal.throwIfAborted();
          this.runProgress$.next(i / zs.length);
          this.status.status$.next(`Classifying pixels… slice ${z + 1} (${i + 1} of ${zs.length})`);
          const pixels = await frames.read(z);
          const frame = { rect: frames.rect, width: pixels.width, height: pixels.height };
          const embedding = await session.embed(pixels, { signal });
          const image = toEmbeddingImage(await featureMap(embedding, { signal }), frame);
          const outlines = await this.compute.run({ op: 'pixelClassify', image, forest, frame }, { signal });
          const regions: Region[] = [];
          await buildInSlices(
            outlines,
            (o) => regions.push(outlineRegion(o, classStyle(forest.classes[o.classIndex]))),
            signal,
          );
          added.set(z, regions);
        }
        signal.throwIfAborted(); // a cancelled run writes nothing
        for (const c of forest.classes) viz.setClassificationColor(c.name, c.color);
        const area = { rect: frames.rect, width: frames.width, height: frames.height };
        commitSlices(
          viz,
          frames.current,
          added,
          (r, rz) => added.has(rz) && r.source === MICRO_SAM_PIXEL_SOURCE && centredIn(r, area.rect),
        );
        return countRegions(added);
      },
    );
  }

  // ── object classification ─────────────────────────────────────────────────

  /**
   * Give the selected regions a class: they become training labels of the object
   * classifier (a correction, when the classifier had predicted another class).
   * Returns how many were labelled.
   */
  labelSelected(viz: MicroSamTarget, classId: number): number {
    const c = this.classes.object.find((k) => k.id === classId);
    if (!c) return 0;
    const regions = viz.getRegions();
    const picked = new Set(
      selectedIndices(viz)
        .map((i) => regions[i])
        .filter((r): r is Region => !!r && isObject(r, this.classes.pixel)),
    );
    if (picked.size) {
      viz.setClassificationColor(c.name, c.color);
      viz.setRegions(regions.map((r) => (picked.has(r) ? labelRegion(r, c) : r)));
    }
    return picked.size;
  }

  /**
   * Label the object under image point (`x`, `y`) of the slice on screen with class
   * `classId`, as micro-sam's object classifier takes one dot per object: the dot is kept
   * (see {@link labelDots}) and drawn where it was clicked. A click on an object labelled
   * before gives it the new class. Of objects one inside another (a nucleus in its cell), the
   * smallest is labelled, whichever was segmented last. Null when no object is there.
   */
  labelObjectAt(viz: MicroSamTarget, x: number, y: number, classId: number): Region | null {
    const c = this.classes.object.find((k) => k.id === classId);
    if (!c) return null;
    const regions = viz.getRegions();
    const i = this.objectAt(regions, x, y);
    if (i < 0) return null;
    const r = (regions[i] = labelRegion(regions[i], c));
    const key = this.viewKey(displaySlice(viz));
    // One dot per object: this one's goes, not that of an object inside it.
    const dots = (this.dots.get(key) ?? []).filter((d) => this.objectAt(regions, d.x, d.y) !== i);
    this.dots.set(key, [...dots, { x, y, color: c.color }]);
    viz.setClassificationColor(c.name, c.color);
    viz.setRegions(regions);
    return r;
  }

  /**
   * The objects labelled by a click on the slice on screen, as dots in their class's colour: those
   * labelled now, so a dot goes and comes back as its label is undone and redone.
   */
  labelDots(viz: MicroSamTarget): readonly LabelDot[] {
    const dots = this.dots.get(this.viewKey(displaySlice(viz)));
    if (!dots?.length) return [];
    const regions = viz.getRegions();
    return dots.flatMap((d) => {
      const r = regions[this.objectAt(regions, d.x, d.y)];
      return r?.properties?.['microSam'] === LABELLED ? [{ ...d, color: r.color ?? d.color }] : [];
    });
  }

  /** The index of the smallest object under image point (`x`, `y`) (of equals, the topmost); -1: none. */
  private objectAt(regions: readonly Region[], x: number, y: number): number {
    let best = -1;
    let bestArea = Infinity;
    for (let i = regions.length - 1; i >= 0; i--) {
      const r = regions[i];
      if (!isObject(r, this.classes.pixel) || !regionContains(r, x, y)) continue;
      const area = regionAreaPx(r);
      if (area < bestArea) [best, bestArea] = [i, area];
    }
    return best;
  }

  /**
   * Clear the annotations of the slice on screen, as micro-sam's Clear Annotations: the
   * pixel classifier's scribbles, or the object classifier's labels (an object gets back
   * what it was before labelling) and their dots. What the slice gave the classifier goes
   * too; the classifier stays. Returns how many annotations were cleared.
   */
  clearAnnotations(viz: MicroSamTarget, task: ClassifierTask): number {
    const z = displaySlice(viz);
    const prefix = `${this.viewKey(z)}|`;
    for (const key of [...this.samples[task].keys()]) if (key.startsWith(prefix)) this.samples[task].delete(key);
    const regions = viz.getRegions();
    let n = 0;
    if (task === 'pixel') {
      const kept = regions.filter((r) => !isScribble(r, this.classes.pixel));
      n = regions.length - kept.length;
      if (n) viz.setRegions(kept);
      return n;
    }
    const labelled = (r: Region) => r.properties?.['microSam'] === LABELLED;
    n = regions.filter(labelled).length;
    this.dots.delete(this.viewKey(z));
    if (n) viz.setRegions(regions.map((r) => (labelled(r) ? unclassified(r) : r)));
    return n;
  }

  /**
   * Clear the classification of the slice on screen: the pixel classifier's class regions (the
   * class map stops following the view until the next classification), or the object
   * classifier's predictions (each predicted object gets back what it was). The annotations and
   * the classifier stay. Returns how many regions were cleared.
   */
  clearClassification(viz: MicroSamTarget, task: ClassifierTask): number {
    const regions = viz.getRegions();
    if (task === 'pixel') {
      const kept = regions.filter((r) => r.source !== MICRO_SAM_PIXEL_SOURCE);
      this.pixelGrid = null;
      const n = regions.length - kept.length;
      if (n) viz.setRegions(kept);
      return n;
    }
    const predicted = (r: Region) => r.properties?.['microSam'] === PREDICTED;
    const n = regions.filter(predicted).length;
    if (n) viz.setRegions(regions.map((r) => (predicted(r) ? unclassified(r) : r)));
    return n;
  }

  /** The image and slice a key of the classifiers' state starts with. */
  private viewKey(slice: number): string {
    return `${this.imageId()}|${slice}`;
  }

  /**
   * Train the object classifier on the labelled regions of the slice on screen (and those
   * gathered on other slices and images before), then classify the view's other objects.
   * Resolves with the number of objects classified.
   */
  trainObjects(viz: MicroSamTarget): Promise<number | undefined> {
    return this.run(
      'Training the object classifier…',
      'training the object classifier',
      async (session, signal) => {
        const z = displaySlice(viz);
        const classes = this.classes.object;
        const area = await this.viewArea(viz);
        const objects = viz.getRegions().filter((r) => isObject(r, this.classes.pixel));
        const classOf = (r: Region) =>
          r.properties?.['microSam'] === LABELLED ? classIndexOf(classes, r.label) : -1;
        const labelled = objects.filter((r) => classOf(r) >= 0);
        const others = objects.filter((r) => r.properties?.['microSam'] !== LABELLED && centredIn(r, area));
        const prefix = `${this.viewKey(z)}|`;
        const samples = this.samples.object;
        // Before reading the objects, which can take a while.
        requireTwoClasses('object', [
          ...labelled.map(classOf),
          ...[...samples].flatMap(([key, s]) => (key.startsWith(prefix) ? [] : [...s.y])),
        ]);
        const read = await this.describeObjects(viz, session, z, [...labelled, ...others], signal);
        const known = labelled.flatMap((r) => {
          const x = read.features.get(r);
          return x ? [{ x, y: classOf(r) }] : [];
        });
        const dim = read.dim || ([...samples.values()].find((s) => s.y.length)?.dim ?? 0);
        // Read from the image, the slice's labels are all there; from the screen, the view's, which
        // do not mix with those of the image's own pixels.
        for (const key of [...samples.keys()]) {
          if (read.view ? key === `${prefix}objects` : key.startsWith(prefix)) samples.delete(key);
        }
        samples.set(`${prefix}${read.view ?? 'objects'}`, {
          X: rows(
            known.map((s) => s.x),
            dim,
          ),
          y: Int32Array.from(known, (s) => s.y),
          dim,
        });
        const forest = await this.train('object', dim, signal);
        this.status.status$.next('Classifying objects…');
        const predictions = await this.predictObjects(read, others, forest, signal);
        signal.throwIfAborted(); // a cancelled run writes nothing
        this.markClassified(viz, 'object');
        for (const c of forest.classes) viz.setClassificationColor(c.name, c.color);
        viz.setRegions(withPredictions(viz.getRegions(), predictions));
        return predictions.length;
      },
    );
  }

  /**
   * Classify the view's objects with the current object classifier (trained or imported),
   * without training it again; labelled objects keep their label. Resolves with the number
   * of objects classified.
   */
  classifyObjects(viz: MicroSamTarget): Promise<number | undefined> {
    return this.run('Classifying objects…', 'classifying the objects', async (session, signal) => {
      const forest = this.requireForest('object');
      const area = await this.viewArea(viz);
      const objects = viz
        .getRegions()
        .filter(
          (r) => isObject(r, this.classes.pixel) && r.properties?.['microSam'] !== LABELLED && centredIn(r, area),
        );
      const read = await this.describeObjects(viz, session, displaySlice(viz), objects, signal);
      const predictions = await this.predictObjects(read, objects, forest, signal);
      signal.throwIfAborted(); // a cancelled run writes nothing
      this.markClassified(viz, 'object');
      for (const c of forest.classes) viz.setClassificationColor(c.name, c.color);
      viz.setRegions(withPredictions(viz.getRegions(), predictions));
      return predictions.length;
    });
  }

  /**
   * Classify the image or slice on screen when it is new to the task's classifier, as
   * micro-sam's batch annotators do when the next image opens: with {@link autoClassify}
   * on and a classifier kept, once per image and slice. Objects need objects: `segment`
   * (the dialog's automatic segmentation) runs first on a slice without any. Undefined when
   * there was nothing to do.
   */
  async classifyNewView(
    viz: MicroSamTarget,
    task: ClassifierTask,
    segment?: () => Promise<unknown>,
  ): Promise<number | undefined> {
    const key = this.viewKey(displaySlice(viz));
    if (!this.autoClassify[task] || !this.forests[task] || this.classified[task] === key) return undefined;
    if (this.status.busy$.value) return undefined;
    this.classified[task] = key;
    if (task === 'pixel') return this.predictPixels(viz);
    const hasObjects = viz.getRegions().some((r) => isObject(r, this.classes.pixel));
    if (!hasObjects && segment) await segment();
    return this.classifyObjects(viz);
  }

  /** Remember the view on screen as classified (a run the user started on it). */
  private markClassified(viz: MicroSamTarget, task: ClassifierTask): void {
    this.classified[task] = this.viewKey(displaySlice(viz));
  }

  /**
   * Classify the objects of every slice (inside the view's area) with the current
   * object classifier; labelled objects keep their label. Resolves with the number
   * of objects classified.
   */
  applyObjectsToAll(viz: MicroSamTarget): Promise<number | undefined> {
    return this.run(
      'Classifying objects on every slice…',
      'classifying the objects on every slice',
      async (session, signal) => {
        const forest = this.requireForest('object');
        const frames = await this.frames(viz);
        // Every slice's regions, classified and written back together.
        const stack = viz.isStackMode();
        const slices = new Map<number, Region[]>();
        if (stack) {
          for (const r of viz.getSliceRegions()) {
            const z = r.z ?? 0;
            let list = slices.get(z);
            if (!list) slices.set(z, (list = []));
            list.push(r);
          }
        } else {
          slices.set(frames.current, viz.getRegions());
        }
        // Without a stack source only the slice on screen can be read.
        const readable = [...slices.keys()].filter((z) =>
          frames.depth > 1 ? z < frames.depth : z === frames.current,
        );
        // Staged, and applied only once every slice is classified: a cancelled run changes
        // no region (the regions here are the live ones).
        const predictions: ObjectPrediction[] = [];
        for (const [i, z] of readable.entries()) {
          signal.throwIfAborted();
          this.runProgress$.next(i / readable.length);
          const at = `Slice ${z + 1} (${i + 1} of ${readable.length}): `;
          const objects = (slices.get(z) ?? []).filter(
            (r) =>
              isObject(r, this.classes.pixel) &&
              r.properties?.['microSam'] !== LABELLED &&
              centredIn(r, frames.rect),
          );
          if (!objects.length) continue;
          const read = await this.describeObjects(viz, session, z, objects, signal, {
            frames,
            say: at,
            progress: (f) => this.runProgress$.next((i + f) / readable.length),
          });
          predictions.push(...(await this.predictObjects(read, objects, forest, signal)));
        }
        signal.throwIfAborted(); // a cancelled run writes nothing
        for (const c of forest.classes) viz.setClassificationColor(c.name, c.color);
        for (const [z, regions] of slices) slices.set(z, withPredictions(regions, predictions));
        if (stack) replaceSlices(viz, slices, frames.current);
        else viz.setRegions(slices.get(frames.current) ?? []);
        return predictions.length;
      },
    );
  }

  // ── classifier files ──────────────────────────────────────────────────────

  /** The trained classifier as a `*.forest.json` document. */
  exportForest(task: ClassifierTask): string {
    return JSON.stringify(toJitForest(this.requireForest(task)));
  }

  /**
   * Use a `*.forest.json` classifier (trained here or by the server worker). Its
   * classes replace the task's classes. Throws a message when this viewer cannot
   * compute its features (another model, recipe, classical features).
   */
  importForest(task: ClassifierTask, text: string): LoadedForest {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('The file is not JSON.');
    }
    const forest = fromJitForest(json);
    const problem = forestCompatibility(forest, {
      task,
      model: this.getModel().microSamId ?? this.samModelId(),
      recipes: [task === 'pixel' ? PIXEL_RECIPE : OBJECT_RECIPE],
    });
    if (problem) throw new Error(problem);
    this.forests[task] = forest;
    this.classes[task] = forest.classes.map((c) => ({ ...c }));
    this.samples[task].clear();
    this.changed$.next();
    return forest;
  }

  /** Model id a classifier file names (`hvit_t_cells`), to select before importing. */
  modelForMicroSamId(microSamId: string): SamModelDef | undefined {
    return sam2Models().find((m) => m.microSamId === microSamId);
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /**
   * One run: one at a time, as ONE model-residency use from loading the model to the
   * last decode, cancellable. Errors reject (the caller shows them). `label` is the status
   * shown while it runs; `task` says what it does in the Cancel button's tooltip.
   */
  private run<T>(
    label: string,
    task: string,
    job: (session: ISamSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    // The dialog's model, used for this run only.
    return this.runTask(label, task, (signal) =>
      this.sam.withModelSession(this.samModelId(), async (acquire) => {
        this.status.status$.next(`Loading ${this.getModel().label}…`);
        const session = await acquire((f) => this.status.progress$.next(f));
        this.status.progress$.next(-1);
        this.status.status$.next(label);
        signal.throwIfAborted();
        return job(session, signal);
      }),
    );
  }

  /** {@link run} without a SAM model (Cellpose-SAM brings its own). */
  private runTask<T>(
    label: string,
    task: string,
    job: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    return this.status.run(async () => {
      const abort = (this.abort = new AbortController());
      this.runProgress$.next(-1);
      this.running$.next(task);
      this.status.status$.next(label);
      try {
        return await job(abort.signal);
      } finally {
        if (this.abort === abort) this.abort = null;
        this.runProgress$.next(-1);
        this.running$.next('');
        this.status.progress$.next(-1);
        this.status.status$.next('');
      }
    });
  }

  /**
   * The image the dialog works on (the panel follows the host's): a stack whose slices are files
   * of their own is read from them (see {@link openStackFrames}). A run in progress belongs to
   * the image it started on: another image stops it, so its result is never written onto that
   * image (every run checks its signal before it writes), nor onto its own image if that comes
   * back.
   */
  setImage(info: IImageInfo | null): void {
    const before = this.imageId();
    this.image = info;
    if (this.imageId() !== before) {
      this.abort?.abort(new DOMException('The image changed: the run was stopped.', 'AbortError'));
    }
  }

  /** The view (or the `area` of it) as a stack of frames, from the library's crop engines: as
   *  displayed, or at `factor` image pixels per pixel when that is finer. */
  private async frames(viz: MicroSamTarget, area?: ImageRect | null, factor?: number): Promise<StackFrames> {
    const files = sliceFileReader(this.image, (url) => this.fetchSlice(url));
    const channels = this.channelReader(viz);
    const frames = await openStackFrames(viz, {
      current: displaySlice(viz),
      tiles: this.tiles,
      area,
      files,
      channels,
      factor,
      screenTiles: factor && viz.serverPixelsMatchDisplay?.() ? this.tiles : null,
    });
    if (!frames) throw new Error(area ? 'The rectangle is outside the view.' : 'Nothing on screen to work on.');
    return frames;
  }

  /**
   * The frames a SAM model reads for a prompt over `prompt`: at full resolution, `side` image
   * pixels round it ({@link promptField}), as micro-sam tiles a large image. The whole view as
   * displayed when it is no larger, or when no finer pixels than the screen's can be read.
   */
  private async promptFrames(viz: MicroSamTarget, prompt: ImageRect, side?: number): Promise<StackFrames> {
    const view = captureView(viz)?.rect;
    if (!view) return this.frames(viz);
    // Clicks near each other share the field encoded for the last one.
    const last = this.view?.frame.rect;
    let field = promptField(prompt, view, side);
    if (last && sameSide(last, field) && covers(view, last) && wellInside(prompt, last, view)) field = last;
    if (covers(field, view)) return this.frames(viz);
    const wanted = Math.max(1, Math.max(field.width, field.height) / SAM_INPUT_PX);
    const frames = await this.frames(viz, field, wanted);
    return frameScale(frames) > wanted * MAX_PROMPT_COARSER ? this.frames(viz) : frames;
  }

  /** The chosen channels' reader, or null when the runs read the image as displayed. */
  private channelReader(viz: MicroSamTarget): ChannelReader | null {
    const readable = this.readableChannels(viz).map((c) => c.index);
    const chosen = this.getChannels().filter((c) => readable.includes(c));
    return chosen.length && viz.readChannelRegion
      ? (rect, w, h, z) => viz.readChannelRegion!(rect, w, h, z, chosen)
      : null;
  }

  /** A slice file's bytes, with the host's auth (the backends' own slice access). */
  private async fetchSlice(url: string): Promise<Blob> {
    const local = this.sliceFiles ? await this.sliceFiles.fetchAsBlobUrl(url) : url;
    const res = await fetch(local);
    if (!res.ok) throw new Error(`Could not read a slice file (${res.status}).`);
    return res.blob();
  }

  /** The slice on screen encoded, or the area round a prompt (`opened`, see {@link promptFrames});
   *  reused while the pixels and the session are unchanged. */
  private async encodeView(
    viz: MicroSamTarget,
    session: ISamSession,
    signal: AbortSignal,
    opened?: StackFrames,
  ): Promise<EncodedView> {
    const frames = opened ?? (await this.frames(viz));
    const pixels = await frames.read(frames.current);
    const r = frames.rect;
    const key = [
      this.modelId,
      frames.current,
      r.x.toFixed(2),
      r.y.toFixed(2),
      r.width.toFixed(2),
      r.height.toFixed(2),
      pixels.width,
      pixels.height,
      checksum(pixels.data),
    ].join('|');
    if (this.view?.key !== key || this.view.session !== session) {
      this.status.status$.next('Encoding the view…');
      // Before the encoder: it takes the pixels' buffer (transferred to its worker).
      const bounds = percentileBounds(pixels.data, pixels.width, pixels.height);
      const embedding = await session.embed(pixels, { signal });
      this.view = {
        key,
        session,
        embedding,
        current: frames.current,
        frame: { rect: frames.rect, width: pixels.width, height: pixels.height },
        bounds,
      };
    }
    return this.view;
  }

  /** The slice on screen encoded, with its feature map (reused while the view is unchanged). */
  private async viewEmbedding(
    viz: MicroSamTarget,
    session: ISamSession,
    signal: AbortSignal,
  ): Promise<{
    key: string;
    current: number;
    frame: FrameMap;
    image: EmbeddingImage;
    bounds: SamIntensityBounds;
  }> {
    const featureMap = requireFeatureMap(session);
    const view = await this.encodeView(viz, session, signal);
    view.image ??= toEmbeddingImage(await featureMap(view.embedding, { signal }), view.frame);
    return {
      key: `${this.viewKey(view.current)}|${view.key}`,
      current: view.current,
      frame: view.frame,
      image: view.image,
      bounds: view.bounds,
    };
  }

  /** Train the task's forest on all its samples; needs two classes with samples. */
  private async train(task: ClassifierTask, dim: number, signal: AbortSignal): Promise<LoadedForest> {
    const all = [...this.samples[task].values()].filter((s) => s.dim === dim && s.y.length > 0);
    const n = all.reduce((a, s) => a + s.y.length, 0);
    const classes = this.classes[task];
    requireTwoClasses(
      task,
      all.flatMap((s) => [...s.y]),
    );
    const X = new Float32Array(n * dim);
    const y = new Int32Array(n);
    let o = 0;
    for (const s of all) {
      X.set(s.X, o * dim);
      y.set(s.y, o);
      o += s.y.length;
    }
    this.status.status$.next(`Training on ${n} ${task === 'pixel' ? 'pixels' : 'objects'}…`);
    const forest = await this.compute.run(
      { op: 'train', samples: { X, y, dim }, nClasses: classes.length },
      { signal, onProgress: (f) => this.runProgress$.next(f), transfer: [X.buffer, y.buffer] },
    );
    const loaded: LoadedForest = {
      task,
      model: this.getModel().microSamId ?? this.samModelId(),
      features: {
        recipe: task === 'pixel' ? PIXEL_RECIPE : OBJECT_RECIPE,
        embedding: true,
        classical: [],
        dim,
        pca: null,
      },
      classes: classes.map((c) => ({ ...c })),
      forest,
    };
    this.forests[task] = loaded;
    this.changed$.next();
    return loaded;
  }

  /** The most probable class of each object (those whose features could be computed). */
  private async predictObjects(
    read: ObjectReading,
    objects: readonly Region[],
    forest: LoadedForest,
    signal: AbortSignal,
  ): Promise<ObjectPrediction[]> {
    const known = objects.filter((r) => read.features.get(r));
    if (!known.length) return [];
    const features = rows(
      known.map((r) => read.features.get(r) as Float32Array),
      read.dim,
    );
    const p = await this.compute.run({ op: 'objectPredict', features, dim: read.dim, forest }, { signal });
    return known.map((region, k) => {
      const c = forest.classes[p.classIndex[k]];
      return { region, name: c.name, color: c.color, confidence: p.confidence[k] };
    });
  }

  /** The image area on screen. */
  private async viewArea(viz: MicroSamTarget): Promise<ImageRect> {
    return captureView(viz)?.rect ?? (await this.frames(viz)).rect;
  }

  /**
   * What the classifier knows of each object of slice `z`: the model's features averaged over it,
   * and its area. The image is read at full resolution in fields round the objects
   * ({@link objectFields}), all normalised with the whole slice's intensities, so an object is
   * described alike at any zoom; its features are kept until its outline, the model or the
   * pixels read change. Where only the screen has the pixels shown ({@link pixelSource}), the
   * view is read as displayed, and nothing is kept.
   */
  private async describeObjects(
    viz: MicroSamTarget,
    session: ISamSession,
    z: number,
    objects: readonly Region[],
    signal: AbortSignal,
    run: { frames?: StackFrames; say?: string; progress?: (fraction: number) => void } = {},
  ): Promise<ObjectReading> {
    const featureMap = requireFeatureMap(session);
    const say = (t: string) => this.status.status$.next(`${run.say ?? ''}${t}`);
    const progress = run.progress ?? ((f: number) => this.runProgress$.next(f));
    const features = new Map<Region, Float32Array | null>();
    let dim = 0;
    const describe = async (image: EmbeddingImage, frame: FrameMap, members: readonly Region[]) => {
      const areaScale = (frame.rect.width / frame.width) * (frame.rect.height / frame.height);
      const f = await this.compute.run(
        { op: 'objectFeatures', image, objects: members.map((r) => regionFrameRings(r, frame)), areaScale },
        { signal },
      );
      dim = f.dim;
      members.forEach((r, k) => features.set(r, f.valid[k] ? f.features.slice(k * dim, (k + 1) * dim) : null));
    };

    // Before what is kept is used: the display may have changed since.
    const source = this.pixelSource(viz);
    const key = [this.samModelId(), source?.key, this.viewKey(z)].join('|');
    const size = viz.getTrueImageSize?.() ?? null;
    const image = size && { x: 0, y: 0, width: size.width, height: size.height };
    for (const r of source ? objects : []) {
      const kept = r.bounds && this.described.get(r.bounds);
      if (kept?.key !== key) continue;
      features.set(r, kept.features);
      dim ||= kept.features?.length ?? 0;
    }
    const left = objects.filter((r) => !features.has(r) && regionBox(r));
    if (!left.length) return { features, dim };

    say('Reading the image…');
    const whole = source && image && (await this.framesPastView(viz, source, image, z, image));
    if (!whole) {
      features.clear(); // one scale for all of them
      let view: Pick<EncodedView, 'frame'> & { image: EmbeddingImage; key?: string };
      if (z === displaySlice(viz)) {
        view = await this.viewEmbedding(viz, session, signal);
      } else {
        const frames = run.frames ?? (await this.frames(viz));
        const pixels = await frames.read(z);
        const frame = { rect: frames.rect, width: pixels.width, height: pixels.height };
        const embedding = await session.embed(pixels, { signal });
        view = { frame, image: toEmbeddingImage(await featureMap(embedding, { signal }), frame) };
      }
      const inView = objects.filter((r) => centredIn(r, view.frame.rect));
      if (inView.length) await describe(view.image, view.frame, inView);
      return { features, dim, view: view.key ?? '' };
    }
    const sample = await whole.read(z);
    const bounds = percentileBounds(sample.data, sample.width, sample.height);
    const fields = objectFields(
      left.map((r) => regionBox(r) as ImageRect),
      image,
    );
    for (const [i, { field, members }] of fields.entries()) {
      signal.throwIfAborted();
      progress(fields.length > 1 ? i / fields.length : -1);
      say(fields.length > 1 ? `Reading the objects… area ${i + 1} of ${fields.length}` : 'Reading the objects…');
      const frames = await this.framesPastView(viz, source, field, z, image);
      if (!frames) throw new Error('Could not read the image at full resolution.');
      const pixels = await frames.read(z);
      const frame = { rect: frames.rect, width: pixels.width, height: pixels.height };
      const embedding = await session.embed(pixels, { signal, bounds });
      const map = await featureMap(embedding, { signal });
      const regions = members.map((k) => left[k]);
      await describe(toEmbeddingImage(map, frame), frame, regions);
      for (const r of regions) this.described.set(r.bounds as object, { key, features: features.get(r) ?? null });
    }
    progress(-1);
    return { features, dim };
  }

  /**
   * Where the image can be read past the view: the chosen channels, the slice files, or the tile
   * server while its pixels are those displayed (no contrast, channel or inversion set). `key`
   * tells their pixels apart. Null when only the screen shows what the user sees.
   */
  private pixelSource(viz: MicroSamTarget): PixelSource | null {
    const channels = this.channelReader(viz);
    if (channels) return { key: `channels ${this.getChannels().join()}`, channels, files: null, tiles: null };
    const files = sliceFileReader(this.image, (url) => this.fetchSlice(url));
    if (files) return { key: 'files', channels: null, files, tiles: null };
    const tiles = viz.serverPixelsMatchDisplay?.() ? this.tiles : null;
    return tiles ? { key: 'server', channels: null, files: null, tiles } : null;
  }

  /** `area` of slice `z` from `source`, at full resolution, or as fine as a SAM model reads it when
   *  it is larger, on screen or not; null when it cannot be read there. */
  private framesPastView(
    viz: MicroSamTarget,
    source: PixelSource,
    area: ImageRect,
    z: number,
    image: ImageRect,
  ): Promise<StackFrames | null> {
    return openStackFrames(viz, {
      current: z,
      area,
      image,
      files: source.files,
      channels: source.channels,
      factor: Math.max(1, Math.max(area.width, area.height) / SAM_INPUT_PX),
      screenTiles: source.tiles,
    });
  }

  private requireForest(task: ClassifierTask): LoadedForest {
    const f = this.forests[task];
    if (!f) throw new Error(`Train or import a ${task} classifier first.`);
    return f;
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Where the image is read past the view (one of the three), see {@link MicroSamService.pixelSource}. */
interface PixelSource {
  key: string;
  channels: ChannelReader | null;
  files: SliceFileReader | null;
  tiles: TileAccessPort | null;
}

/** What {@link MicroSamService.describeObjects} read: each object's features (null: too small for
 *  any), `dim` values each. `view`: they are the screen's, of the view with this key. */
interface ObjectReading {
  features: Map<Region, Float32Array | null>;
  dim: number;
  view?: string;
}

/** Rows of `dim` values as one row-major matrix. */
function rows(list: readonly Float32Array[], dim: number): Float32Array {
  const out = new Float32Array(list.length * dim);
  list.forEach((x, i) => out.set(x, i * dim));
  return out;
}

/** Throws unless the samples (class indices) are of two classes or more. */
function requireTwoClasses(task: ClassifierTask, samples: readonly number[]): void {
  if (new Set(samples).size >= 2) return;
  throw new Error(
    task === 'pixel'
      ? 'Paint scribbles of at least two classes (choose a class, then paint with the brush).'
      : "Label objects of at least two classes (press a class's Label, then click the objects).",
  );
}

function requireFeatureMap(session: ISamSession) {
  const fm = session.featureMap?.bind(session);
  if (!fm) throw new Error('This model cannot provide features for the classifiers.');
  return fm;
}

/** The feature map as the classifiers read it, for the encoded frame. */
export function toEmbeddingImage(
  map: { data: Float32Array; dims: number[] },
  frame: Pick<FramePixels, 'width' | 'height'>,
): EmbeddingImage {
  const [, c, h, w] = map.dims.length === 4 ? map.dims : [1, ...map.dims];
  return {
    data: map.data,
    channels: c,
    gridHeight: h,
    gridWidth: w,
    imageWidth: frame.width,
    imageHeight: frame.height,
  };
}

/** The slice on screen (the routing visualizer tells; other backends show one plane). */
export function displaySlice(viz: object): number {
  return (viz as { getDisplaySlice?(): number }).getDisplaySlice?.() ?? 0;
}

function selectedIndices(viz: Pick<IVisualizer, 'getSelectedShapeIndices$'>): number[] {
  let out: number[] = [];
  viz
    .getSelectedShapeIndices$()
    .subscribe((v) => (out = v ?? []))
    .unsubscribe();
  return out;
}

/** Whether `r` is the click preview of one of the objects `ids`. */
function isClickPreview(r: Region, ids: ReadonlySet<number>): boolean {
  return (
    r.source === MICRO_SAM_SOURCE &&
    r.properties?.['microSamRun'] === 'click' &&
    ids.has(Number(r.properties?.['objectId']))
  );
}

/** The rectangles on the slice on screen: prompts (propagation) or areas (automatic segmentation). */
function promptBoxes(viz: SliceTarget): Region[] {
  return viz.getRegions().filter((r) => r.bounds instanceof Rectangle && !r.isProfile?.());
}

/** The next free object / track id among the regions (they number from 1). */
function nextObjectId(viz: SliceTarget): number {
  const all = viz.isStackMode() ? viz.getSliceRegions() : viz.getRegions();
  let max = 0;
  for (const r of all) {
    for (const key of ['objectId', 'trackId']) {
      const v = Number(r.properties?.[key]);
      if (Number.isFinite(v) && v > max) max = v;
    }
  }
  return max + 1;
}

/** Whether the region's centre lies inside the frame's area. */
/** Most tiles one {@link MicroSamService.extendPixelsToView} run classifies; the rest are left for the next. */
export const MAX_EXTEND_TILES = 24;

/**
 * Where the pixel classifier has classified: tiles the size of the view it last classified
 * by hand (`tileWidth × tileHeight` image pixels from `x0`, `y0`), each read at
 * `frameWidth × frameHeight` (that view's scale), and the tiles done, per slice.
 */
interface PixelGrid {
  forest: LoadedForest;
  image: string;
  x0: number;
  y0: number;
  tileWidth: number;
  tileHeight: number;
  frameWidth: number;
  frameHeight: number;
  /** The intensity normalisation of the view classified, every tile's. */
  bounds: SamIntensityBounds;
  /** The tiles classified, by `slice|col|row`. */
  tiles: Map<string, StoredTile>;
  /** Per slice, the tiles last traced together (see `traceView`). */
  traced: Map<number, string>;
}

/**
 * A classified tile: its class probabilities; `full` unless only the screen's part was read;
 * `reread` when it was read from the screen but its neighbours will not be (the view classified
 * by hand, read again from where the tiles are read when the view extends).
 */
interface StoredTile extends MosaicTile {
  full: boolean;
  reread: boolean;
}

/** Most pixels of a class map traced over several tiles: more tiles are traced coarser. */
export const MOSAIC_MAX_PIXELS = 4096 * 4096;

interface GridTile {
  col: number;
  row: number;
  /** The tile clipped to the image (full-resolution pixels). */
  rect: ImageRect;
}

function tileKey(z: number, t: Pick<GridTile, 'col' | 'row'>): string {
  return `${z}|${t.col}|${t.row}`;
}

/** The grid's tiles `area` touches, clipped to `bounds` (the image) when given. */
export function gridTiles(
  g: Pick<PixelGrid, 'x0' | 'y0' | 'tileWidth' | 'tileHeight'>,
  area: ImageRect,
  bounds: ImageRect | null,
): GridTile[] {
  const eps = 1e-6;
  const c0 = Math.floor((area.x - g.x0) / g.tileWidth + eps);
  const c1 = Math.ceil((area.x + area.width - g.x0) / g.tileWidth - eps) - 1;
  const r0 = Math.floor((area.y - g.y0) / g.tileHeight + eps);
  const r1 = Math.ceil((area.y + area.height - g.y0) / g.tileHeight - eps) - 1;
  const out: GridTile[] = [];
  for (let row = r0; row <= r1; row++) {
    for (let col = c0; col <= c1; col++) {
      const tile = {
        x: g.x0 + col * g.tileWidth,
        y: g.y0 + row * g.tileHeight,
        width: g.tileWidth,
        height: g.tileHeight,
      };
      const rect = bounds ? intersectRect(tile, bounds, 0.5) : tile;
      if (rect) out.push({ col, row, rect });
    }
  }
  return out;
}

/** The side every SAM model resizes its input to. */
const SAM_INPUT_PX = 1024;

/** How much coarser than asked a prompt's own area may come: past it the screen's pixels are all
 *  there is, and the whole view gives the model more to go by. */
const MAX_PROMPT_COARSER = 1.5;

/** Whether two areas have the same larger side (to a few pixels). */
function sameSide(a: ImageRect, b: ImageRect): boolean {
  return Math.abs(Math.max(a.width, a.height) - Math.max(b.width, b.height)) <= 4;
}

/** The bounding box of some points. */
function pointsBox(points: readonly { x: number; y: number }[]): ImageRect {
  return ringBox({ xs: points.map((p) => p.x), ys: points.map((p) => p.y) });
}

/** The bounding box of an outline. */
function ringBox({ xs, ys }: { xs: readonly number[]; ys: readonly number[] }): ImageRect {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < xs.length; i++) {
    x0 = Math.min(x0, xs[i]);
    x1 = Math.max(x1, xs[i]);
    y0 = Math.min(y0, ys[i]);
    y1 = Math.max(y1, ys[i]);
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Whether `a` holds `b` (to a pixel). */
function covers(a: ImageRect, b: ImageRect): boolean {
  const tol = 1;
  return (
    a.x <= b.x + tol &&
    a.y <= b.y + tol &&
    a.x + a.width >= b.x + b.width - tol &&
    a.y + a.height >= b.y + b.height - tol
  );
}

/** Whether the centre of `r`'s bounding box lies in `area`. */
function centredIn(r: Region, area: ImageRect): boolean {
  const b = regionBox(r);
  if (!b) return false;
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  return cx >= area.x && cy >= area.y && cx <= area.x + area.width && cy <= area.y + area.height;
}

/**
 * The area read for automatic segmentation in a rectangle: the rectangle with a margin of half
 * its larger side all round, at most a tenth of the view's larger side (`view`, when known),
 * so a large rectangle is not read at a coarser scale for it.
 */
export function withContext(r: ImageRect, view: ImageRect | null): ImageRect {
  const side = Math.max(r.width, r.height);
  const m = Math.min(side / 2, view ? Math.max(view.width, view.height) / 10 : Infinity);
  return { x: r.x - m, y: r.y - m, width: r.width + 2 * m, height: r.height + 2 * m };
}

function classIndexOf(classes: readonly MicroSamClass[], label: string | undefined): number {
  return label === undefined ? -1 : classes.findIndex((c) => c.name === label);
}

/** A pixel-classifier scribble: a drawn region named after a pixel class. */
export function isScribble(r: Region, pixelClasses: readonly MicroSamClass[]): boolean {
  return !r.source && !r.isProfile?.() && !r.properties?.['microSam'] && classIndexOf(pixelClasses, r.label) >= 0;
}

/** An object the object classifier works on: any outline but a box, a line, a scribble or a class region. */
export function isObject(r: Region, pixelClasses: readonly MicroSamClass[]): boolean {
  if (!r.bounds || r.bounds instanceof Rectangle || r.isProfile?.()) return false;
  if (r.source === MICRO_SAM_PIXEL_SOURCE) return false;
  return !isScribble(r, pixelClasses);
}

/** An object's most probable class, not yet written to it. */
interface ObjectPrediction {
  region: Region;
  name: string;
  color: string;
  confidence: number;
}

/** Label `r` with class `c` for the object classifier, keeping what it was (see `clearAnnotations`). */
function labelRegion(r: Region, c: MicroSamClass): Region {
  const { confidence: _dropped, microSamWas, ...rest } = r.properties ?? {};
  // Labelled or predicted before: what it was before that; else what it is.
  const was = r.properties?.['microSam'] ? microSamWas : { label: r.label, color: r.color };
  return withRegionPatch(r, {
    label: c.name,
    color: c.color,
    properties: { ...rest, microSam: LABELLED, ...(was ? { microSamWas: was } : {}) },
  });
}

/** A copy of `r` as it was before it was labelled or predicted (see {@link labelRegion}). */
function unclassified(r: Region): Region {
  const { microSam: _m, microSamWas, confidence: _c, ...rest } = r.properties ?? {};
  const was = microSamWas as { label?: string; color?: string } | undefined;
  return withRegionPatch(r, {
    label: was?.label ?? '',
    ...(was?.color ? { color: was.color } : {}),
    properties: rest,
  });
}

/**
 * `regions` with the predicted classes: copies of the predicted ones, since the store's undo
 * history holds the regions themselves.
 */
function withPredictions(regions: readonly Region[], predictions: readonly ObjectPrediction[]): Region[] {
  const byRegion = new Map(predictions.map((p) => [p.region, p]));
  return regions.map((r) => {
    const p = byRegion.get(r);
    if (!p) return r;
    // What it was before its first prediction (see clearClassification).
    const was = r.properties?.['microSam'] ? r.properties['microSamWas'] : { label: r.label, color: r.color };
    return withRegionPatch(r, {
      label: p.name,
      color: p.color,
      properties: {
        ...(r.properties ?? {}),
        microSam: PREDICTED,
        confidence: p.confidence,
        ...(was ? { microSamWas: was } : {}),
      },
    });
  });
}

/** Append `r` to slice `z`'s list. */
function addTo(m: Map<number, Region[]>, z: number, r: Region): void {
  const list = m.get(z);
  if (list) list.push(r);
  else m.set(z, [r]);
}

function countRegions(m: Map<number, Region[]>): number {
  let n = 0;
  for (const list of m.values()) n += list.length;
  return n;
}

/** A cheap fingerprint of a frame's pixels (every 97th byte), to notice a changed view. */
function checksum(data: Uint8ClampedArray): string {
  let h = 2166136261;
  for (let i = 0; i < data.length; i += 97) h = Math.imul(h ^ data[i], 16777619);
  return (h >>> 0).toString(36);
}

/** How many image pixels one pixel of the frames read is across (2 for a view read at half size). */
function frameScale(frames: StackFrames): number {
  return frames.width > 0 ? frames.rect.width / frames.width : 1;
}
