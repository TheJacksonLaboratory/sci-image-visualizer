import { Injectable } from '@angular/core';
import type { Subscription } from 'rxjs';

import type { IImageInfo } from '../../contracts/image.contract';
import type { SamAutoSegmentParams } from '../../contracts/sam.contract';
import type {
  ToolDialogContext,
  ToolDialogSession,
  ToolbarDialogToolContribution,
} from '../../contracts/toolbar-tool.contract';
import { MODEL_INFO } from '../model-info';
import { ClassifierTask, MicroSamService, MicroSamTarget } from './micro-sam.service';

/** The micro-sam tool's id among the toolbar tools. */
export const MICRO_SAM_TOOL_ID = 'micro-sam';

/** The automatic-segmentation parameters the dialog shows, with their help. */
const AUTO_FIELDS: { key: keyof SamAutoSegmentParams; label: string; step: number; help: string }[] = [
  {
    key: 'foregroundThreshold',
    label: 'Foreground threshold',
    step: 0.05,
    help: 'Foreground probability above which a pixel belongs to an object. Lower finds fainter objects.',
  },
  {
    key: 'densityThreshold',
    label: 'Seed density',
    step: 0.05,
    help: 'How strongly the flows must converge to seed an object. Higher merges, lower splits.',
  },
  {
    key: 'minSize',
    label: 'Minimum size (px)',
    step: 1,
    help: 'Objects smaller than this (in pixels of the view) are dropped.',
  },
  { key: 'sigma', label: 'Smoothing', step: 0.1, help: 'Gaussian smoothing of the seed density, in pixels.' },
  {
    key: 'foregroundWeight',
    label: 'Foreground weight',
    step: 0.05,
    help: 'How much the object boundaries follow the foreground (1) rather than the distances (0).',
  },
];

/**
 * The micro-sam tool (sci-image-visualizer#137): a dialog over the Image view with
 * the micro-sam2 models' automatic segmentation (2-D and 3-D), prompt propagation
 * through z and tracking through t, and the pixel and object classifiers with
 * their `*.forest.json` import and export. The work and its state live in
 * {@link MicroSamService}; this only draws the dialog, in plain DOM.
 */
@Injectable({ providedIn: 'root' })
export class MicroSamToolContribution implements ToolbarDialogToolContribution {
  readonly kind = 'dialog' as const;
  readonly id = MICRO_SAM_TOOL_ID;
  readonly label = 'micro-sam';
  readonly icon = { pi: 'pi-sparkles' };
  readonly tooltip = 'micro-sam: automatic segmentation, propagation, tracking and classification';
  readonly order = 50;
  readonly dialog = { title: 'micro-sam', width: '24rem' };

  constructor(private readonly service: MicroSamService) {}

  activate(_ctx: ToolDialogContext): ToolDialogSession {
    return { deactivate: () => undefined };
  }

  mount(host: HTMLElement, ctx: ToolDialogContext): () => void {
    return new MicroSamDialog(host, ctx, this.service).teardown;
  }
}

/** The dialog body. */
class MicroSamDialog {
  private readonly subs: Subscription[] = [];
  private imageInfo: IImageInfo | null = null;
  private buttons: HTMLButtonElement[] = [];
  private readonly params: Record<'2d' | '3d', SamAutoSegmentParams>;
  private message!: HTMLElement;
  private statusLine!: HTMLElement;
  private bar!: HTMLProgressElement;
  private cancelButton!: HTMLButtonElement;
  private paramInputs = new Map<keyof SamAutoSegmentParams, HTMLInputElement>();
  private dims: '2d' | '3d' = '2d';
  private readonly classLists: Record<ClassifierTask, HTMLElement | null> = { pixel: null, object: null };
  private modelInfo!: HTMLElement;

  constructor(
    private readonly host: HTMLElement,
    private readonly ctx: ToolDialogContext,
    private readonly service: MicroSamService,
  ) {
    this.params = { '2d': service.autoDefaults('2d'), '3d': service.autoDefaults('3d') };
    host.classList.add('micro-sam-dialog');
    host.style.cssText = 'display:flex;flex-direction:column;gap:.6rem;font-size:.875rem';
    host.append(
      this.modelSection(),
      this.autoSection(),
      this.propagateSection(),
      this.classifierSection('pixel'),
      this.classifierSection('object'),
      this.statusSection(),
    );
    this.subs.push(
      ctx.imageInfo$.subscribe((i) => (this.imageInfo = i)),
      service.status.busy$.subscribe((busy) => this.setBusy(busy)),
      service.status.status$.subscribe((s) => (this.statusLine.textContent = s)),
      service.runProgress$.subscribe(() => this.showProgress()),
      service.status.progress$.subscribe(() => this.showProgress()),
      service.changed$.subscribe(() => this.renderClasses()),
    );
    this.renderClasses();
  }

  readonly teardown = (): void => {
    this.subs.forEach((s) => s.unsubscribe());
    this.host.replaceChildren();
  };

  private get viz(): MicroSamTarget {
    return this.ctx.visualizer;
  }

  private get runCtx() {
    return { imageInfo: this.imageInfo };
  }

  // ── sections ──────────────────────────────────────────────────────────────

  private modelSection(): HTMLElement {
    const select = el('select', { 'aria-label': 'micro-sam model' }) as HTMLSelectElement;
    select.style.flex = '1';
    for (const m of this.service.models()) {
      const o = el('option', { value: m.id }, m.label) as HTMLOptionElement;
      o.selected = m.id === this.service.getModelId();
      select.append(o);
    }
    select.addEventListener('change', () => {
      this.service.setModel(select.value);
      this.params['2d'] = this.service.autoDefaults('2d');
      this.params['3d'] = this.service.autoDefaults('3d');
      this.showParams();
      this.showModelInfo();
    });
    this.modelInfo = el('div', { class: 'micro-sam-hint' });
    this.modelInfo.style.cssText = HINT;
    this.showModelInfo();
    return section('Model', row(select), this.modelInfo);
  }

  private showModelInfo(): void {
    const info = MODEL_INFO[this.service.getModelId()];
    // MODEL_INFO is this library's own trusted text.
    this.modelInfo.innerHTML = info ?? '';
  }

  private autoSection(): HTMLElement {
    const run2d = this.button('Segment slice', 'Segment every object in the view, on this slice', () =>
      this.act(
        () => this.service.segmentAutomatically(this.viz, this.runCtx, '2d', this.readParams('2d')),
        (n) => `${n} objects segmented.`,
      ),
    );
    const run3d = this.button(
      'Segment stack (3-D)',
      'Segment every object in the view through the whole stack',
      () =>
        this.act(
          () => this.service.segmentAutomatically(this.viz, this.runCtx, '3d', this.readParams('3d')),
          (n) => `${n} outlines segmented through the stack.`,
        ),
    );
    const details = el('details');
    const summary = el('summary', {}, 'Parameters');
    summary.style.cursor = 'pointer';
    const dimsSelect = el('select', { 'aria-label': 'Parameters for' }) as HTMLSelectElement;
    dimsSelect.append(el('option', { value: '2d' }, '2-D'), el('option', { value: '3d' }, '3-D'));
    dimsSelect.addEventListener('change', () => {
      this.readParams(this.dims);
      this.dims = dimsSelect.value as '2d' | '3d';
      this.showParams();
    });
    const grid = el('div');
    grid.style.cssText =
      'display:grid;grid-template-columns:1fr 6rem;gap:.25rem .5rem;align-items:center;margin-top:.4rem';
    grid.append(el('label', {}, 'For'), dimsSelect);
    for (const f of AUTO_FIELDS) {
      const input = el('input', {
        type: 'number',
        step: String(f.step),
        min: '0',
        title: f.help,
        'aria-label': f.label,
      }) as HTMLInputElement;
      this.paramInputs.set(f.key, input);
      grid.append(el('label', { title: f.help }, f.label), input);
    }
    const reset = this.button('Model defaults', 'Reset the parameters to the model’s defaults', () => {
      this.params[this.dims] = this.service.autoDefaults(this.dims);
      this.showParams();
    });
    details.append(summary, grid, row(reset));
    this.showParams();
    return section('Automatic segmentation', row(run2d, run3d), details);
  }

  private showParams(): void {
    const p = this.params[this.dims];
    for (const [key, input] of this.paramInputs) input.value = String(p[key]);
  }

  private readParams(dims: '2d' | '3d'): SamAutoSegmentParams {
    if (dims === this.dims) {
      const p = { ...this.params[dims] };
      for (const [key, input] of this.paramInputs) {
        const v = Number(input.value);
        if (input.value !== '' && Number.isFinite(v) && v >= 0) p[key] = v;
      }
      this.params[dims] = p;
    }
    return this.params[dims];
  }

  private propagateSection(): HTMLElement {
    const z = this.button('Propagate through z', 'Segment the boxed objects on every slice of the volume', () =>
      this.act(
        () => this.service.propagate(this.viz, this.runCtx, 'z'),
        (n) => `${n} outlines on the slices.`,
      ),
    );
    const t = this.button(
      'Track through t',
      'Track the boxed objects forward through the frames, one track per box',
      () =>
        this.act(
          () => this.service.propagate(this.viz, this.runCtx, 't'),
          (n) => `${n} outlines along the tracks.`,
        ),
    );
    const hint = el(
      'div',
      {},
      'Draw a rectangle around each object on this slice, then follow them through the stack. ' +
        'Tracking runs forward from this frame; the stack axis is the time axis.',
    );
    hint.style.cssText = HINT;
    return section('Interactive 3-D and tracking', row(z, t), hint);
  }

  private classifierSection(task: ClassifierTask): HTMLElement {
    const list = el('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:.25rem';
    this.classLists[task] = list;
    const add = this.button('+ Class', 'Add a class', () => this.service.addClass(task));
    const io = [
      this.button('Export', 'Save the classifier as a .forest.json file', () => this.exportForest(task)),
      this.button('Import', 'Use a .forest.json classifier (trained here or on the server)', () =>
        this.importForest(task),
      ),
    ];
    if (task === 'pixel') {
      const train = this.button('Train & classify', 'Train on the scribbles, then classify the view', () =>
        this.act(
          () => this.service.trainPixels(this.viz, this.runCtx),
          (n) => `${n} class regions.`,
        ),
      );
      const predict = this.button('Classify view', 'Classify the view with the current classifier', () =>
        this.act(
          () => this.service.predictPixels(this.viz, this.runCtx),
          (n) => `${n} class regions.`,
        ),
      );
      const hint = el('div', {}, 'Pick a class’s brush and paint scribbles on the image, then train.');
      hint.style.cssText = HINT;
      return section('Pixel classification', hint, list, row(add, train, predict), row(...io));
    }
    const train = this.button(
      'Train & predict',
      'Train on the labelled objects, then classify the others in the view',
      () =>
        this.act(
          () => this.service.trainObjects(this.viz, this.runCtx),
          (n) => `${n} objects classified.`,
        ),
    );
    const all = this.button('Apply to all slices', 'Classify the objects of every slice', () =>
      this.act(
        () => this.service.applyObjectsToAll(this.viz, this.runCtx),
        (n) => `${n} objects classified.`,
      ),
    );
    const hint = el(
      'div',
      {},
      'Select objects (outlines) and press their class to label them, then train. Correct a ' +
        'prediction the same way and train again.',
    );
    hint.style.cssText = HINT;
    return section('Object classification', hint, list, row(add, train, all), row(...io));
  }

  private renderClasses(): void {
    for (const task of ['pixel', 'object'] as const) {
      const list = this.classLists[task];
      if (!list) continue;
      list.replaceChildren();
      this.buttons = this.buttons.filter((b) => b.isConnected);
      list.append(
        ...this.service.getClasses(task).map((c) => {
          const color = el('input', {
            type: 'color',
            value: c.color,
            'aria-label': `${c.name} colour`,
          }) as HTMLInputElement;
          color.style.cssText = 'width:1.6rem;height:1.6rem;padding:0;border:none;background:none';
          color.addEventListener('change', () => this.service.updateClass(task, c.id, { color: color.value }));
          const name = el('input', {
            type: 'text',
            value: c.name,
            'aria-label': 'Class name',
          }) as HTMLInputElement;
          name.style.cssText = 'flex:1;min-width:0';
          name.addEventListener('change', () => this.service.updateClass(task, c.id, { name: name.value }));
          const action =
            task === 'pixel'
              ? this.button('Paint', `Paint ${c.name} scribbles with the brush`, () =>
                  this.ctx.tools.armBrush({ label: c.name, color: c.color }),
                )
              : this.button('Label', `Give the selected objects the class ${c.name}`, () => {
                  const n = this.service.labelSelected(this.viz, c.id);
                  this.say(n ? `${n} labelled ${c.name}.` : 'Select one or more outlines first.', !n);
                });
          const remove = this.button('✕', `Remove ${c.name}`, () => this.service.removeClass(task, c.id));
          if (this.service.getClasses(task).length <= 2) {
            remove.dataset['locked'] = '1';
            remove.disabled = true;
          }
          return row(color, name, action, remove);
        }),
      );
    }
  }

  private statusSection(): HTMLElement {
    this.statusLine = el('div');
    this.statusLine.style.cssText = HINT;
    this.bar = el('progress', { max: '1' }) as HTMLProgressElement;
    this.bar.style.cssText = 'flex:1;display:none';
    this.cancelButton = el('button', { type: 'button' }, 'Cancel') as HTMLButtonElement;
    this.cancelButton.style.cssText = BUTTON;
    this.cancelButton.style.display = 'none';
    this.cancelButton.addEventListener('click', () => this.service.cancel());
    this.message = el('div', { role: 'status' });
    this.message.style.cssText = 'min-height:1.2em';
    const wrap = el('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:.25rem';
    wrap.append(row(this.bar, this.cancelButton), this.statusLine, this.message);
    return wrap;
  }

  // ── actions ───────────────────────────────────────────────────────────────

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

  private exportForest(task: ClassifierTask): void {
    try {
      const text = this.service.exportForest(task);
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

  private importForest(task: ClassifierTask): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const f = this.service.importForest(task, await file.text());
        this.say(`Loaded ${file.name}: ${f.classes.length} classes, ${f.forest.trees.length} trees.`);
      } catch (e) {
        this.say((e as Error).message, true);
      }
    });
    input.click();
  }

  // ── state ─────────────────────────────────────────────────────────────────

  private setBusy(busy: boolean): void {
    for (const b of this.buttons) b.disabled = busy || b.dataset['locked'] === '1';
    this.cancelButton.style.display = busy ? '' : 'none';
    this.showProgress();
  }

  private showProgress(): void {
    const download = this.service.status.progress$.value;
    const run = this.service.runProgress$.value;
    const v = download >= 0 ? download : run;
    const busy = this.service.status.busy$.value;
    this.bar.style.display = busy ? '' : 'none';
    if (v >= 0) this.bar.value = v;
    else this.bar.removeAttribute('value'); // indeterminate
  }

  private say(text: string, error = false): void {
    this.message.textContent = text;
    this.message.style.color = error ? 'var(--p-red-500, #c62828)' : '';
  }

  private button(label: string, title: string, onClick: () => void): HTMLButtonElement {
    const b = el('button', { type: 'button', title }, label) as HTMLButtonElement;
    b.style.cssText = BUTTON;
    b.addEventListener('click', onClick);
    b.disabled = this.service.status.busy$.value;
    this.buttons.push(b);
    return b;
  }
}

// ── DOM helpers ───────────────────────────────────────────────────────────────

const HINT = 'color:var(--p-text-muted-color, #666);font-size:.8rem;line-height:1.3';
const BUTTON =
  'padding:.25rem .5rem;border:1px solid var(--p-content-border-color, #ccc);border-radius:4px;' +
  'background:var(--p-content-background, #fff);color:inherit;cursor:pointer;font:inherit';

function el(tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

function row(...children: HTMLElement[]): HTMLElement {
  const r = el('div');
  r.style.cssText = 'display:flex;flex-wrap:wrap;gap:.35rem;align-items:center';
  r.append(...children);
  return r;
}

function section(title: string, ...children: HTMLElement[]): HTMLElement {
  const s = el('section');
  s.style.cssText = 'display:flex;flex-direction:column;gap:.35rem';
  const h = el('div', {}, title);
  h.style.cssText = 'font-weight:600';
  s.append(h, ...children);
  return s;
}
