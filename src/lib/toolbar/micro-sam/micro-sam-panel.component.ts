import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  OnInit,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { MultiSelectModule } from 'primeng/multiselect';
import { ProgressBarModule } from 'primeng/progressbar';
import { SelectModule } from 'primeng/select';
import { SelectButtonModule } from 'primeng/selectbutton';
import { SliderModule } from 'primeng/slider';
import { TooltipModule } from 'primeng/tooltip';
import { merge } from 'rxjs';

import {
  SAM_DECODER_SEGMENT_DEFAULTS,
  type SamAutoSegmentParams,
  type SamDecoderSegmentParams,
} from '../../contracts/sam.contract';
import type { ToolDialogContext } from '../../contracts/toolbar-tool.contract';
import type { ReadableChannel } from '../../contracts/visualizer.contract';
import type { IRegionEditorApi } from '../../contracts/region-editor-api.contract';
import type { RegionStyle } from '../../region-overlay/region-style';
import { HexColorPickerComponent } from '../../hex-color-picker/hex-color-picker.component';
import { MODEL_INFO } from '../model-info';
import { currentMicronsPerPixel, currentSliceCount } from '../segmentation/view-at-scale';
import { ClickPrompts } from './click-prompts';
import {
  type ImageSizes,
  type ObjectSizes,
  type SizeUnit,
  convertSizes,
  pixelsHint,
  sizeUnitFor,
  sizesFromPixels,
  sizesInPixels,
} from './object-sizes';
import {
  CELLPOSE_DEFAULTS,
  CLASS_FILL_OPACITY,
  MAX_CHANNELS,
  cellposeDiameterPx,
  type CellposeParams,
  type ClassifierTask,
  type DialogModelKind,
  type MicroSamClass,
  type MicroSamService,
  type MicroSamTarget,
} from './micro-sam.service';

/** The classes' fill when shown filled (the region editor's filled look). */

/** The automatic-segmentation parameters the dialog shows, with their help. */
export const AUTO_FIELDS: {
  key: keyof SamAutoSegmentParams;
  label: string;
  step: number;
  digits: number;
  help: string;
}[] = [
  {
    key: 'foregroundThreshold',
    label: 'Foreground threshold',
    step: 0.05,
    digits: 2,
    help: 'Foreground probability above which a pixel belongs to an object. Lower finds fainter objects.',
  },
  {
    key: 'densityThreshold',
    label: 'Seed density',
    step: 0.05,
    digits: 2,
    help: 'How strongly the flows must converge to seed an object. Higher merges, lower splits.',
  },
  {
    key: 'sigma',
    label: 'Smoothing',
    step: 0.1,
    digits: 1,
    help: 'Gaussian smoothing of the seed density, in pixels.',
  },
  {
    key: 'foregroundWeight',
    label: 'Foreground weight',
    step: 0.05,
    digits: 2,
    help: 'How much the object boundaries follow the foreground (1) rather than the distances (0).',
  },
];

/** Cellpose-SAM's parameters, as the dialog shows them. */
/** The instance decoder's parameters shown (patho-sam's automatic segmentation, micro-sam's). */
export const DECODER_FIELDS: {
  key: keyof SamDecoderSegmentParams;
  label: string;
  step: number;
  digits: number;
  max?: number;
  help: string;
}[] = [
  {
    key: 'foregroundThreshold',
    label: 'Foreground threshold',
    step: 0.05,
    digits: 2,
    max: 1,
    help: 'Foreground probability above which a pixel belongs to an object. Lower finds fainter objects.',
  },
  {
    key: 'centerDistanceThreshold',
    label: 'Centre distance',
    step: 0.05,
    digits: 2,
    max: 1,
    help: "How near an object's centre a pixel must be to seed it. Higher finds more seeds (splits), lower fewer (merges).",
  },
  {
    key: 'boundaryDistanceThreshold',
    label: 'Boundary distance',
    step: 0.05,
    digits: 2,
    max: 1,
    help: "How far from an object's boundary a pixel must be to seed it. Higher finds more seeds (splits), lower fewer (merges).",
  },
  {
    key: 'foregroundSmoothing',
    label: 'Foreground smoothing',
    step: 0.1,
    digits: 1,
    help: 'Gaussian smoothing of the foreground probability, in pixels, before the objects are found.',
  },
  {
    key: 'distanceSmoothing',
    label: 'Distance smoothing',
    step: 0.1,
    digits: 1,
    help: 'Gaussian smoothing of the centre and boundary distances, in pixels, before the seeds are found.',
  },
];

/**
 * The object sizes and the outline simplification, shared by every automatic segmentation: in µm
 * (µm² for the sizes, areas) when the image reports its pixel size, else in image pixels.
 */
export const SIZE_FIELDS: { key: keyof ObjectSizes; label: string; area: boolean; help: string }[] = [
  {
    key: 'minSize',
    label: 'Minimum object size',
    area: true,
    help: 'Objects with a smaller area (on each slice) are dropped.',
  },
  {
    key: 'maxSize',
    label: 'Maximum object size',
    area: true,
    help: 'Objects with a larger area (on each slice) are dropped, e.g. merged clumps or background. 0: no maximum.',
  },
  {
    key: 'simplify',
    label: 'Outline simplification',
    area: false,
    help: 'Simplifies the outlines: no point moves more than this, so there are fewer points to draw and export. 0: the default, a light 0.2 pixels of the view.',
  },
];

export const CELLPOSE_FIELDS: {
  key: keyof CellposeParams;
  label: string;
  step: number;
  digits: number;
  min: number;
  max?: number;
  help: string;
}[] = [
  {
    key: 'diameterUm',
    label: 'Cell diameter (µm)',
    step: 1,
    digits: 1,
    min: 0,
    help: "Typical diameter of the cells, in micrometres: with the image's pixel size, the view is rescaled so they are about 30 px, the size Cellpose-SAM was trained on, whatever the zoom. 0 segments the view as it is.",
  },
  {
    key: 'diameter',
    label: 'Cell diameter (px)',
    step: 1,
    digits: 0,
    min: 0,
    help: 'This image reports no pixel size, so the diameter is in pixels: the typical diameter of the cells in full-resolution image pixels. The view is rescaled so they are about 30 px, the size Cellpose-SAM was trained on. 0 segments the view as it is.',
  },
  {
    key: 'cellprobThreshold',
    label: 'Cell threshold',
    step: 0.5,
    digits: 1,
    min: -6,
    max: 6,
    help: 'Cell-probability threshold: pixels above it can belong to a cell. Lower finds more and larger cells, higher fewer and smaller (Cellpose default 0).',
  },
];

type Dims = '2d' | '3d';
type Section = 'auto' | 'interactive' | 'propagate' | 'pixel' | 'object';

/**
 * A model's description for its info icon (`info`, HTML for the tooltip) and, read aloud, its
 * `infoLabel`; none for a model without one in {@link MODEL_INFO}.
 */
function modelInfo(id: string, label: string): { info?: string; infoLabel?: string } {
  const info = MODEL_INFO[id];
  if (!info) return {};
  const plain = info
    .replace(/<br\s*\/?>/gi, '. ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&times;/g, 'x')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return { info, infoLabel: `About ${label}: ${plain}` };
}

/**
 * The micro-sam tool's dialog body (sci-image-visualizer#137), in the look of the other
 * built-in dialogs: PrimeNG controls, and the spatial-omics dialog's collapsible
 * sections. The work and its state live in {@link MicroSamService}; this draws them.
 */
@Component({
  selector: 'siv-micro-sam-panel',
  imports: [
    NgTemplateOutlet,
    FormsModule,
    ButtonModule,
    InputNumberModule,
    InputTextModule,
    ProgressBarModule,
    SelectModule,
    SelectButtonModule,
    MultiSelectModule,
    CheckboxModule,
    SliderModule,
    TooltipModule,
    HexColorPickerComponent,
  ],
  templateUrl: './micro-sam-panel.component.html',
  styleUrls: ['./micro-sam-panel.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MicroSamPanelComponent implements OnInit {
  readonly service = input.required<MicroSamService>();
  readonly ctx = input.required<ToolDialogContext>();

  readonly fields = AUTO_FIELDS;
  readonly cellposeFields = CELLPOSE_FIELDS;
  readonly decoderFields = DECODER_FIELDS;
  readonly sizeFields = SIZE_FIELDS;
  readonly dimsOptions = [
    { label: '2-D', value: '2d' as Dims },
    { label: '3-D', value: '3d' as Dims },
  ];

  readonly modelId = signal('');
  /** What the chosen model can do: automatic segmentation, prompts, which parameters. */
  readonly kind = signal<DialogModelKind>('sam2');
  /** A SAM1 model that segments automatically, with micro-sam's instance decoder (patho-sam). */
  readonly decoder = signal(false);
  readonly busy = signal(false);
  readonly status = signal('');
  /** What the run going on does (the Cancel button's tooltip). */
  readonly running = signal('');
  /** Download progress when downloading, else the run's; -1 is indeterminate. */
  readonly progress = signal(-1);
  readonly message = signal<{ text: string; error: boolean }>({ text: '', error: false });
  readonly pixelClasses = signal<readonly MicroSamClass[]>([]);
  readonly objectClasses = signal<readonly MicroSamClass[]>([]);
  readonly showParams = signal(false);
  readonly open = signal<Record<Section, boolean>>({
    auto: true,
    interactive: true,
    propagate: true,
    pixel: false,
    object: false,
  });
  /** Whether the image is a stack (more than one z slice): the stack's runs show only then. */
  readonly isStack = signal(false);
  /** Whether a click on the view prompts an object (see {@link toggleClicks}). */
  readonly clicking = signal(false);
  /** The objects clicked on the slice on screen. */
  readonly clickCount = signal(0);
  /** The image's channels the runs can read on their own (none for an RGB image). */
  readonly readableChannels = signal<ReadableChannel[]>([]);
  /** The channels chosen, in the order they go to R, G and B. */
  readonly channels = signal<readonly number[]>([]);
  readonly maxChannels = MAX_CHANNELS;
  /** The image's pixel size in µm, when it reports one: Cellpose-SAM's diameter is in µm then. */
  readonly micronsPerPixel = signal<number | null>(null);
  /** The object class a click on the view labels with, or null (see {@link label}). */
  readonly labelling = signal<number | null>(null);
  /** Classify each image or slice as it opens, per task (micro-sam's batch annotators). */
  readonly autoClassify = signal<Record<ClassifierTask, boolean>>({ pixel: false, object: false });
  /** Whether the classes are shown filled. */
  readonly filled = signal(false);
  /** The classes' fill opacity (see {@link setOpacity}). */
  readonly opacity = signal(CLASS_FILL_OPACITY);
  readonly opacityPercent = computed(() => Math.round(this.opacity() * 100));
  /** Whether the pixel classification follows the view (see {@link setFollowView}). */
  readonly followView = signal(true);

  /** The parameters on screen, per dimensionality; the inputs edit them in place. */
  params!: Record<Dims, SamAutoSegmentParams>;
  /** Cellpose-SAM's parameters (one set for a slice and a stack). */
  cellposeParams: CellposeParams = { ...CELLPOSE_DEFAULTS };
  /** The instance decoder's parameters (one set for a slice and a stack). */
  decoderParams: SamDecoderSegmentParams = { ...SAM_DECODER_SEGMENT_DEFAULTS };
  /** The object sizes and outline simplification, in {@link sizeUnit} (see {@link SIZE_FIELDS}). */
  sizes: ObjectSizes = { minSize: 0, maxSize: 0, simplify: 0 };
  /** The unit of {@link sizes}: µm when the image reports its pixel size, else px. */
  sizeUnit: SizeUnit = 'px';
  dims: Dims = '2d';

  private readonly destroyRef = inject(DestroyRef);
  private clicks?: ClickPrompts;
  /** The object labels' clicks on the view (see {@link label}). */
  private labels?: ClickPrompts;
  /** Click previews not yet settled: a click while only they run is still taken. */
  private previewing = 0;

  ngOnInit(): void {
    const s = this.service();
    this.modelId.set(s.getModelId());
    this.kind.set(s.modelKind());
    this.decoder.set(s.hasInstanceDecoder());
    this.params = { '2d': s.autoDefaults('2d'), '3d': s.autoDefaults('3d') };
    this.sizes = this.defaultSizes();
    this.refreshClasses();
    s.status.busy$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((b) => this.busy.set(b));
    s.status.status$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((t) => this.status.set(t));
    s.running$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((t) => this.running.set(t));
    merge(s.status.progress$, s.runProgress$)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        const download = s.status.progress$.value;
        this.progress.set(download >= 0 ? download : s.runProgress$.value);
      });
    s.changed$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.refreshClasses());
    this.ctx()
      .imageInfo$.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((info) => {
        s.setImage(info);
        this.refreshImage();
      });
    // A stack's slices and a multichannel image's channels are known once its descriptor has landed; a new
    // image or slice on screen is classified when asked (see classifyNewView).
    this.ctx()
      .viewport.settled$.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.refreshImage();
        void this.classifyNewView().then(() => this.extendPixels());
      });
    this.autoClassify.set({ ...s.autoClassify });
    this.followView.set(s.followView);
    this.opacity.set(s.classOpacity);
    this.showLook(this.looks.getRegionStyle?.());
    // The look can change elsewhere too (the Region Editor's).
    this.looks
      .getRegionStyle$?.()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((style) => this.showLook(style));
    this.setUpClicks();
    this.setUpLabels();
    // The dialog is mounted again on each slice: classify the new one.
    void this.classifyNewView();
  }

  // ── view helpers ──────────────────────────────────────────────────────────

  /** The models, grouped by what they can do. */
  get modelGroups(): {
    label: string;
    items: { id: string; label: string; info?: string; infoLabel?: string }[];
  }[] {
    if (!this.groups) {
      const all = this.service().models();
      const group = (label: string, kind: DialogModelKind) => ({
        label,
        items: all
          .filter((m) => (m.kind ?? 'sam2') === kind)
          .map((m) => ({ id: m.id, label: m.label, ...modelInfo(m.id, m.label) })),
      });
      this.groups = [
        group('micro-sam2: automatic, 3-D and tracking', 'sam2'),
        group('micro-sam · patho-sam: prompts and classifiers (patho-sam: automatic too)', 'sam1'),
        group('Cellpose-SAM: automatic', 'cellpose'),
      ].filter((g) => g.items.length);
    }
    return this.groups;
  }
  private groups?: { label: string; items: { id: string; label: string }[] }[];

  /** The model's description: this library's own trusted text. */
  get modelInfo(): string {
    return MODEL_INFO[this.modelId()] ?? '';
  }

  private get viz(): MicroSamTarget {
    return this.ctx().visualizer;
  }

  /** The regions' look (outlines, or filled), when the visualizer offers it. */
  private get looks(): Partial<Pick<IRegionEditorApi, 'getRegionStyle$' | 'setRegionStyle'>> & {
    getRegionStyle?(): RegionStyle;
  } {
    return this.ctx().visualizer as never;
  }

  toggle(section: Section): void {
    this.open.update((o) => ({ ...o, [section]: !o[section] }));
  }

  classes(task: ClassifierTask): readonly MicroSamClass[] {
    return task === 'pixel' ? this.pixelClasses() : this.objectClasses();
  }

  private refreshClasses(): void {
    const s = this.service();
    this.pixelClasses.set([...s.getClasses('pixel')]);
    this.objectClasses.set([...s.getClasses('object')]);
  }

  // ── model and parameters ──────────────────────────────────────────────────

  setModel(id: string): void {
    const s = this.service();
    s.setModel(id);
    this.modelId.set(s.getModelId());
    this.kind.set(s.modelKind());
    this.decoder.set(s.hasInstanceDecoder());
    // Cellpose-SAM takes no prompts.
    if (this.kind() === 'cellpose' && this.clicks?.armed) this.toggleClicks();
    this.params = { '2d': s.autoDefaults('2d'), '3d': s.autoDefaults('3d') };
    this.sizes = this.defaultSizes();
  }

  /** Choose the channels the runs read (see `MicroSamService.setChannels`). */
  setChannels(channels: readonly number[] | null): void {
    this.service().setChannels(channels ?? []);
    this.channels.set([...this.service().getChannels()]);
  }

  /** The channel names for the hint: `DAPI → R, GFP → G`, or `DAPI alone (as gray)`. */
  channelMapping(): string {
    const names = new Map(this.readableChannels().map((c) => [c.index, c.name]));
    const name = (c: number) => names.get(c) ?? `Channel ${c + 1}`;
    const chosen = this.channels();
    if (chosen.length === 1) return `${name(chosen[0])} alone (as gray)`;
    return chosen.map((c, i) => `${name(c)} → ${'RGB'[i]}`).join(', ');
  }

  /** Cellpose-SAM's fields: the diameter in µm when the image has a pixel size, else in px. */
  cellposeFieldsShown(): typeof CELLPOSE_FIELDS {
    const skip = this.micronsPerPixel() ? 'diameter' : 'diameterUm';
    return CELLPOSE_FIELDS.filter((f) => f.key !== skip);
  }

  /** What the µm diameter is in pixels of this image: `10 µm = 21 px at 0.48 µm per pixel`. */
  diameterInPixels(): string {
    const mpp = this.micronsPerPixel();
    if (!mpp) return '';
    const px = cellposeDiameterPx(this.cellposeParams, mpp);
    const um = this.cellposeParams.diameterUm;
    const per = mpp >= 1 ? mpp.toFixed(2) : mpp.toPrecision(2);
    return px > 0 ? `${um} µm = ${Math.round(px)} px at ${per} µm per pixel` : `As it is (${per} µm per pixel)`;
  }

  /** What the image on screen offers: a stack, its pixel size and its channels. */
  private refreshImage(): void {
    const stack = currentSliceCount(this.viz) > 1;
    this.isStack.set(stack);
    if (!stack) this.dims = '2d';
    const s = this.service();
    const mpp = currentMicronsPerPixel(this.viz);
    const perPixel = mpp && mpp > 0 ? mpp : null;
    // The sizes follow the unit: µm become pixels with the old pixel size, pixels µm with the new.
    const unit = sizeUnitFor(perPixel);
    if (unit !== this.sizeUnit) {
      this.sizes = convertSizes(
        this.sizes,
        this.sizeUnit,
        unit,
        unit === 'µm' ? perPixel : this.micronsPerPixel(),
      );
      this.sizeUnit = unit;
    }
    this.micronsPerPixel.set(perPixel);
    const next = s.readableChannels(this.viz);
    const prev = this.readableChannels();
    if (next.length !== prev.length || next.some((c, i) => c.name !== prev[i].name || c.index !== prev[i].index)) {
      this.readableChannels.set(next);
    }
    this.channels.set([...s.getChannels()]);
  }

  setParam(key: keyof SamAutoSegmentParams, value: number | null): void {
    // An emptied or negative field keeps the value the run would use.
    if (value === null || !Number.isFinite(value) || value < 0) return;
    this.params[this.dims] = { ...this.params[this.dims], [key]: value };
  }

  setDecoderParam(key: keyof SamDecoderSegmentParams, value: number | null): void {
    const f = DECODER_FIELDS.find((k) => k.key === key);
    if (value === null || !Number.isFinite(value) || value < 0 || (f?.max !== undefined && value > f.max)) return;
    this.decoderParams = { ...this.decoderParams, [key]: value };
  }

  setCellposeParam(key: keyof CellposeParams, value: number | null): void {
    const f = CELLPOSE_FIELDS.find((k) => k.key === key);
    if (
      value === null ||
      !Number.isFinite(value) ||
      !f ||
      value < f.min ||
      (f.max !== undefined && value > f.max)
    ) {
      return;
    }
    this.cellposeParams = { ...this.cellposeParams, [key]: value };
  }

  resetParams(): void {
    if (this.kind() === 'cellpose') this.cellposeParams = { ...CELLPOSE_DEFAULTS };
    else if (this.decoder()) this.decoderParams = { ...SAM_DECODER_SEGMENT_DEFAULTS };
    else this.params[this.dims] = this.service().autoDefaults(this.dims);
    this.sizes = this.defaultSizes();
  }

  // ── object sizes ──────────────────────────────────────────────────────────

  /** A size field's unit: µm² or µm with a pixel size, else px. */
  sizeUnitOf(f: { area: boolean }): string {
    return this.sizeUnit === 'µm' ? (f.area ? 'µm²' : 'µm') : 'px';
  }

  setSize(key: keyof ObjectSizes, value: number | null): void {
    if (value === null || !Number.isFinite(value) || value < 0) return;
    this.sizes = { ...this.sizes, [key]: value };
  }

  /** What a size field is in image pixels, when entered in µm: `= 400 px at 0.50 µm/px`. */
  sizeInPixels(key: keyof ObjectSizes): string {
    const px = this.imageSizes();
    const value = key === 'minSize' ? px.minArea : key === 'maxSize' ? px.maxArea : px.tolerance;
    return pixelsHint(value, this.sizeUnit, this.micronsPerPixel());
  }

  /** The warning under the sizes when the maximum is below the minimum, else empty. */
  sizesProblem(): string {
    const { minSize, maxSize } = this.sizes;
    return maxSize > 0 && maxSize < minSize
      ? 'The maximum object size is below the minimum: every object is dropped.'
      : '';
  }

  /** The sizes in image pixels, as the runs take them. */
  private imageSizes(): ImageSizes {
    return sizesInPixels(this.sizes, this.sizeUnit, this.micronsPerPixel());
  }

  /** The model's minimum size (as micro-sam tunes it, in pixels), no maximum, outlines as traced. */
  private defaultSizes(): ObjectSizes {
    const kind = this.service().modelKind();
    const minArea =
      kind === 'sam2'
        ? this.service().autoDefaults('2d').minSize
        : kind === 'sam1'
          ? SAM_DECODER_SEGMENT_DEFAULTS.minSize
          : 0;
    return sizesFromPixels({ minArea, maxArea: 0, tolerance: 0 }, this.sizeUnit, this.micronsPerPixel());
  }

  /** The SAM model the classifiers' features come from, when it is not the one chosen. */
  get featuresModel(): string | null {
    return this.kind() === 'cellpose' ? this.service().getModel().label : null;
  }

  // ── actions ───────────────────────────────────────────────────────────────

  /** Whether Segment slice / stack segments only the drawn rectangles, as the Segment toolbar
   *  does: a SAM1 model without an instance decoder. */
  rectanglesOnly(): boolean {
    return this.kind() === 'sam1' && !this.decoder();
  }

  /** Segment slice / stack: a model with no automatic segmentation segments the drawn rectangles,
   *  as the Segment toolbar does. */
  segment(dims: Dims): Promise<void> {
    const s = this.service();
    const kind = this.kind();
    return this.act(
      () =>
        kind === 'cellpose'
          ? s.segmentCellpose(this.viz, dims, { ...this.cellposeParams }, this.imageSizes())
          : kind === 'sam1'
            ? this.decoder()
              ? s.segmentWithDecoder(this.viz, dims, { ...this.decoderParams }, this.imageSizes())
              : s.segmentRectangles(this.viz, dims)
            : s.segmentAutomatically(this.viz, dims, { ...this.params[dims] }, this.imageSizes()),
      (n) =>
        dims === '2d'
          ? `${n} ${n === 1 ? 'object' : 'objects'} segmented.`
          : `${n} ${n === 1 ? 'outline' : 'outlines'} segmented through the stack.`,
    );
  }

  async propagate(mode: 'z' | 't'): Promise<void> {
    await this.act(
      () => this.service().propagate(this.viz, mode),
      (n) => (mode === 'z' ? `${n} outlines on the slices.` : `${n} outlines along the tracks.`),
    );
    this.redrawClicks();
  }

  // ── click prompts ─────────────────────────────────────────────────────────

  /** Arm or disarm the click prompts; arming disarms the toolbar's tool (and the other way). */
  toggleClicks(): void {
    const s = this.service();
    const clicks = this.clicks;
    if (!clicks) return;
    if (clicks.armed) {
      clicks.disarm();
      s.clickArmed = false;
    } else {
      this.ctx().tools.disarm();
      this.stopLabelling();
      if (!clicks.arm()) {
        this.say('The view is not ready yet.', true);
        return;
      }
      s.clickArmed = true;
    }
    this.clicking.set(clicks.armed);
  }

  /** Forget the clicks on this slice and their outlines. */
  clearClicks(): void {
    this.service().clearClicks(this.viz);
    this.redrawClicks();
  }

  /** Object labelling by clicks: a click on an object labels it with the armed class. */
  private setUpLabels(): void {
    const s = this.service();
    const ctx = this.ctx();
    const labels = (this.labels = new ClickPrompts(ctx.viewport, {
      objects: () => [],
      dots: () => s.labelDots(this.viz),
      click: (x, y) => this.onLabelClick(x, y),
      clear: () => this.stopLabelling(),
    }));
    this.destroyRef.onDestroy(() => labels.disarm());
    // A label undone or redone, or an object deleted, takes or brings back its dot.
    this.viz
      .getRegionUpdateEvent?.()
      ?.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (labels.armed) labels.draw();
      });
    if (s.labelArmed !== null && s.getClasses('object').some((c) => c.id === s.labelArmed) && labels.arm()) {
      this.labelling.set(s.labelArmed);
    } else {
      s.labelArmed = null;
    }
    ctx.tools.activeTool$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((tool) => {
      if (tool && labels.armed) this.stopLabelling();
    });
  }

  private onLabelClick(x: number, y: number): void {
    const id = this.labelling();
    if (id === null || this.busy()) return;
    const c = this.service()
      .getClasses('object')
      .find((k) => k.id === id);
    const r = this.service().labelObjectAt(this.viz, x, y, id);
    this.say(r ? `${r.label} labelled.` : 'No object there: segment the objects first, or click inside one.', !r);
    if (r && c) this.labels?.draw();
  }

  /** Stop labelling objects by clicks. */
  stopLabelling(): void {
    this.labels?.disarm();
    this.service().labelArmed = null;
    this.labelling.set(null);
  }

  private setUpClicks(): void {
    const s = this.service();
    const ctx = this.ctx();
    const clicks = (this.clicks = new ClickPrompts(ctx.viewport, {
      objects: () => s.clickObjects(this.viz),
      click: (x, y, exclude) => this.onClick(x, y, exclude),
      clear: () => this.clearClicks(),
    }));
    this.destroyRef.onDestroy(() => clicks.disarm());
    // The dialog is mounted again on each slice: stay armed.
    if (s.clickArmed && clicks.arm()) this.clicking.set(true);
    this.clickCount.set(s.clickObjects(this.viz).length);
    ctx.tools.activeTool$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((tool) => {
      if (!tool || !clicks.armed) return;
      clicks.disarm();
      s.clickArmed = false;
      this.clicking.set(false);
    });
  }

  private onClick(x: number, y: number, exclude: boolean): void {
    const s = this.service();
    if (this.busy() && !this.previewing) return; // another run is going on
    const obj = exclude ? s.excludePoint(this.viz, x, y) : s.addObject(this.viz, x, y);
    if (!obj) {
      this.say('Click an object first: Shift-click leaves a point out of it.', true);
      return;
    }
    this.say('');
    this.redrawClicks();
    this.previewing++;
    s.segmentClick(this.viz, obj)
      .then((found) => {
        if (found === false && s.clickObjects(this.viz).includes(obj)) {
          this.say(`Nothing found for object ${obj.id}: click inside it.`, true);
        }
      })
      .catch((e) => {
        const abort = (e as { name?: string })?.name === 'AbortError';
        this.say(abort ? 'Cancelled.' : ((e as Error)?.message ?? String(e)), !abort);
      })
      .finally(() => {
        this.previewing--;
        this.redrawClicks();
      });
  }

  private redrawClicks(): void {
    this.clicks?.draw();
    this.clickCount.set(this.service().clickObjects(this.viz).length);
  }

  async trainPixels(): Promise<void> {
    await this.act(
      () => this.service().trainPixels(this.viz),
      (n) => `${n} class regions.`,
    );
    this.fillAfterClassifying();
  }

  async predictPixels(): Promise<void> {
    await this.act(
      () => this.service().predictPixels(this.viz),
      (n) => `${n} class regions.`,
    );
    this.fillAfterClassifying();
  }

  async predictPixelsEverySlice(): Promise<void> {
    await this.act(
      () => this.service().predictPixelsEverySlice(this.viz),
      (n) => `${n} class regions on every slice.`,
    );
    this.fillAfterClassifying();
  }

  trainObjects(): Promise<void> {
    return this.act(
      () => this.service().trainObjects(this.viz),
      (n) => `${n} objects classified.`,
    );
  }

  classifyObjects(): Promise<void> {
    return this.act(
      () => this.service().classifyObjects(this.viz),
      (n) => `${n} objects classified.`,
    );
  }

  applyObjectsToAll(): Promise<void> {
    return this.act(
      () => this.service().applyObjectsToAll(this.viz),
      (n) => `${n} objects classified.`,
    );
  }

  addClass(task: ClassifierTask): void {
    this.service().addClass(task);
  }

  removeClass(task: ClassifierTask, c: MicroSamClass): void {
    this.service().removeClass(task, c.id);
  }

  renameClass(task: ClassifierTask, c: MicroSamClass, name: string): void {
    this.service().updateClass(task, c.id, { name });
  }

  recolorClass(task: ClassifierTask, c: MicroSamClass, color: string): void {
    this.service().updateClass(task, c.id, { color });
  }

  paint(c: MicroSamClass): void {
    this.ctx().tools.armBrush({ label: c.name, color: c.color });
  }

  /**
   * Label objects with class `c`, as micro-sam's object classifier: the selected outlines
   * at once, then each object clicked on the view (a dot in the class colour marks it)
   * until the button is pressed again, another class is chosen or Esc.
   */
  label(c: MicroSamClass): void {
    const s = this.service();
    const n = s.labelSelected(this.viz, c.id);
    if (this.labelling() === c.id) {
      this.stopLabelling();
      if (n) this.say(`${n} labelled ${c.name}.`);
      return;
    }
    if (this.clicks?.armed) this.toggleClicks();
    this.ctx().tools.disarm();
    if (!this.labels?.armed && !this.labels?.arm()) {
      this.say('The view is not ready yet.', true);
      return;
    }
    s.labelArmed = c.id;
    this.labelling.set(c.id);
    this.labels?.draw();
    this.say(
      n
        ? `${n} labelled ${c.name}. Click more objects to label them ${c.name}.`
        : `Click objects to label them ${c.name}.`,
    );
  }

  /** Clear the annotations of the slice on screen (scribbles, or object labels). */
  clearAnnotations(task: ClassifierTask): void {
    const n = this.service().clearAnnotations(this.viz, task);
    this.labels?.draw();
    this.say(n ? `${n} annotations cleared.` : 'No annotations on this slice.');
  }

  /** Clear the classification of the slice on screen (class regions, or predicted classes). */
  clearClassification(task: ClassifierTask): void {
    const n = this.service().clearClassification(this.viz, task);
    this.say(
      n
        ? task === 'pixel'
          ? `${n} class regions cleared.`
          : `${n} predicted objects cleared.`
        : 'No classification on this slice.',
    );
  }

  /** Whether each new image or slice is classified for `task`. */
  autoOn(task: ClassifierTask): boolean {
    return this.autoClassify()[task];
  }

  setAutoClassify(task: ClassifierTask, on: boolean): void {
    this.service().autoClassify[task] = on;
    this.autoClassify.update((a) => ({ ...a, [task]: on }));
    if (on) void this.classifyNewView();
  }

  /** Extend the pixel classification to the view as it is panned or zoomed out. */
  setFollowView(on: boolean): void {
    this.service().followView = on;
    this.followView.set(on);
    if (on) void this.extendPixels();
  }

  /** Classify the parts of the view the pixel classifier has not classified yet. */
  private async extendPixels(): Promise<void> {
    const s = this.service();
    if (!s.followView || !s.hasClassifier('pixel')) return;
    await this.act(
      () => s.extendPixelsToView(this.viz),
      (n) =>
        s.extendLeft
          ? `${n} class regions added on the view; ${s.extendLeft} more tiles to classify: move the view or zoom in.`
          : `${n} class regions added on the view.`,
    );
    this.fillAfterClassifying();
  }

  /** Show the classes filled (micro-sam's class map) or as outlines: the regions' look. */
  setFilled(on: boolean): void {
    this.service().fillClasses = on;
    this.filled.set(on);
    this.looks.setRegionStyle?.({ fillOpacity: on ? this.opacity() : 0 });
  }

  /** The classes' fill opacity (the regions' look): filled at once if they were outlines. */
  setOpacity(value: number): void {
    const v = Math.min(1, Math.max(0.05, Math.round(value * 100) / 100));
    this.service().classOpacity = v;
    this.opacity.set(v);
    this.service().fillClasses = true;
    this.filled.set(true);
    this.looks.setRegionStyle?.({ fillOpacity: v });
  }

  /** The regions' look as the dialog shows it: filled or not, and the opacity when filled. */
  private showLook(style: RegionStyle | null | undefined): void {
    const fill = style?.fillOpacity ?? 0;
    this.filled.set(fill > 0);
    if (fill > 0) {
      this.opacity.set(fill);
      this.service().classOpacity = fill;
    }
  }

  /** After a classification, the classes filled unless the user chose outlines. */
  private fillAfterClassifying(): void {
    if (this.service().fillClasses && !this.filled()) this.setFilled(true);
  }

  /** Classify the image or slice on screen if it is new to a classifier kept for it. */
  private async classifyNewView(): Promise<void> {
    const s = this.service();
    for (const task of ['pixel', 'object'] as const) {
      if (!s.autoClassify[task] || !s.hasClassifier(task)) continue;
      const segment =
        this.kind() === 'cellpose'
          ? () => s.segmentCellpose(this.viz, '2d', this.cellposeParams, this.imageSizes())
          : this.kind() === 'sam2'
            ? () => s.segmentAutomatically(this.viz, '2d', this.params['2d'], this.imageSizes())
            : undefined;
      await this.act(
        () => s.classifyNewView(this.viz, task, segment),
        (n) =>
          task === 'pixel' ? `${n} class regions on the new view.` : `${n} objects classified on the new view.`,
      );
      if (task === 'pixel') this.fillAfterClassifying();
    }
  }

  /** The Cancel button's label: what it stops. */
  cancelLabel(): string {
    const task = this.running();
    return task ? `Cancel ${task}` : 'Cancel';
  }

  cancel(): void {
    this.service().cancel();
  }

  exportForest(task: ClassifierTask): void {
    try {
      const text = this.service().exportForest(task);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      a.download = `${task}-classifier.forest.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      this.say(`Saved ${a.download}.`);
    } catch (e) {
      this.say((e as Error).message, true);
    }
  }

  async importForest(task: ClassifierTask, input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    input.value = ''; // the same file can be picked again
    if (!file) return;
    try {
      const f = this.service().importForest(task, await file.text());
      this.say(`Loaded ${file.name}: ${f.classes.length} classes, ${f.forest.trees.length} trees.`);
    } catch (e) {
      this.say((e as Error).message, true);
    }
  }

  private async act(run: () => Promise<number | undefined>, done: (n: number) => string): Promise<void> {
    this.say('');
    try {
      const n = await run();
      if (n !== undefined) this.say(done(n));
    } catch (e) {
      const abort = (e as { name?: string })?.name === 'AbortError';
      this.say(abort ? 'Cancelled.' : ((e as Error)?.message ?? String(e)), !abort);
    }
  }

  private say(text: string, error = false): void {
    this.message.set({ text, error });
  }
}
