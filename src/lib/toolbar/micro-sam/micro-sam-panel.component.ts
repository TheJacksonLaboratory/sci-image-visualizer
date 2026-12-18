import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { ProgressBarModule } from 'primeng/progressbar';
import { SelectModule } from 'primeng/select';
import { SelectButtonModule } from 'primeng/selectbutton';
import { TooltipModule } from 'primeng/tooltip';
import { merge } from 'rxjs';

import type { SamAutoSegmentParams } from '../../contracts/sam.contract';
import type { ToolDialogContext } from '../../contracts/toolbar-tool.contract';
import { HexColorPickerComponent } from '../../hex-color-picker/hex-color-picker.component';
import { MODEL_INFO } from '../model-info';
import { ClickPrompts } from './click-prompts';
import {
  CELLPOSE_DEFAULTS,
  type CellposeParams,
  type ClassifierTask,
  type DialogModelKind,
  type MicroSamClass,
  type MicroSamService,
  type MicroSamTarget,
} from './micro-sam.service';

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
    key: 'minSize',
    label: 'Minimum size (px)',
    step: 1,
    digits: 0,
    help: 'Objects smaller than this (in pixels of the view) are dropped.',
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
    key: 'diameter',
    label: 'Cell diameter (px)',
    step: 1,
    digits: 0,
    min: 0,
    help: 'Typical diameter of the cells, in image pixels: the view is rescaled so they are about 30 px, the size Cellpose-SAM was trained on. 0 segments the view as it is.',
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
type Section = 'auto' | 'propagate' | 'pixel' | 'object';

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
  readonly dimsOptions = [
    { label: '2-D', value: '2d' as Dims },
    { label: '3-D', value: '3d' as Dims },
  ];

  readonly modelId = signal('');
  /** What the chosen model can do: automatic segmentation, prompts, which parameters. */
  readonly kind = signal<DialogModelKind>('sam2');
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
  readonly open = signal<Record<Section, boolean>>({ auto: true, propagate: true, pixel: false, object: false });
  /** Whether a click on the view prompts an object (see {@link toggleClicks}). */
  readonly clicking = signal(false);
  /** The objects clicked on the slice on screen. */
  readonly clickCount = signal(0);

  /** The parameters on screen, per dimensionality; the inputs edit them in place. */
  params!: Record<Dims, SamAutoSegmentParams>;
  /** Cellpose-SAM's parameters (one set for a slice and a stack). */
  cellposeParams: CellposeParams = { ...CELLPOSE_DEFAULTS };
  dims: Dims = '2d';

  private readonly destroyRef = inject(DestroyRef);
  private clicks?: ClickPrompts;
  /** Click previews not yet settled: a click while only they run is still taken. */
  private previewing = 0;

  ngOnInit(): void {
    const s = this.service();
    this.modelId.set(s.getModelId());
    this.kind.set(s.modelKind());
    this.params = { '2d': s.autoDefaults('2d'), '3d': s.autoDefaults('3d') };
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
      .subscribe((info) => s.setImage(info));
    this.setUpClicks();
  }

  // ── view helpers ──────────────────────────────────────────────────────────

  /** The models, grouped by what they can do. */
  get modelGroups(): { label: string; items: { id: string; label: string }[] }[] {
    if (!this.groups) {
      const all = this.service().models();
      const group = (label: string, kind: DialogModelKind) => ({
        label,
        items: all.filter((m) => (m.kind ?? 'sam2') === kind).map((m) => ({ id: m.id, label: m.label })),
      });
      this.groups = [
        group('micro-sam2: automatic, 3-D and tracking', 'sam2'),
        group('micro-sam · patho-sam: prompts and classifiers', 'sam1'),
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
    // Cellpose-SAM takes no prompts.
    if (this.kind() === 'cellpose' && this.clicks?.armed) this.toggleClicks();
    this.params = { '2d': s.autoDefaults('2d'), '3d': s.autoDefaults('3d') };
  }

  setParam(key: keyof SamAutoSegmentParams, value: number | null): void {
    // An emptied or negative field keeps the value the run would use.
    if (value === null || !Number.isFinite(value) || value < 0) return;
    this.params[this.dims] = { ...this.params[this.dims], [key]: value };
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
    else this.params[this.dims] = this.service().autoDefaults(this.dims);
  }

  /** The SAM model the classifiers' features come from, when it is not the one chosen. */
  get featuresModel(): string | null {
    return this.kind() === 'cellpose' ? this.service().getModel().label : null;
  }

  // ── actions ───────────────────────────────────────────────────────────────

  segment(dims: Dims): Promise<void> {
    return this.act(
      () =>
        this.kind() === 'cellpose'
          ? this.service().segmentCellpose(this.viz, dims, { ...this.cellposeParams })
          : this.service().segmentAutomatically(this.viz, dims, { ...this.params[dims] }),
      (n) => (dims === '2d' ? `${n} objects segmented.` : `${n} outlines segmented through the stack.`),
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
    const obj = s.addClick(this.viz, x, y, exclude);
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

  trainPixels(): Promise<void> {
    return this.act(
      () => this.service().trainPixels(this.viz),
      (n) => `${n} class regions.`,
    );
  }

  predictPixels(): Promise<void> {
    return this.act(
      () => this.service().predictPixels(this.viz),
      (n) => `${n} class regions.`,
    );
  }

  trainObjects(): Promise<void> {
    return this.act(
      () => this.service().trainObjects(this.viz),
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

  label(c: MicroSamClass): void {
    const n = this.service().labelSelected(this.viz, c.id);
    this.say(n ? `${n} labelled ${c.name}.` : 'Select one or more outlines first.', !n);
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
