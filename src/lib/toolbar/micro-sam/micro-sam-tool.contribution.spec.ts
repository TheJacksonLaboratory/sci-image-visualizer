import { ApplicationRef, Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { BehaviorSubject, Subject, of } from 'rxjs';

import { dialogToolContributions } from '../../contracts/toolbar-tool.contract';
import type { ToolDialogContext } from '../../contracts/toolbar-tool.contract';
import { AsyncToolStatus } from '../tool-kit/async-tool-status';
import { MICRO_SAM_TOOL_ID, MicroSamToolContribution } from './micro-sam-tool.contribution';
import type { MicroSamService } from './micro-sam.service';
import { MicroSamPanelComponent } from './micro-sam-panel.component';

const DEFAULTS = {
  foregroundThreshold: 0.5,
  densityThreshold: 0.2,
  minSize: 50,
  sigma: 1,
  nIter: 10,
  dt: 0.1,
  foregroundWeight: 0.5,
};

function fakeService() {
  const classes = {
    pixel: [
      { id: 1, name: 'Tumor', color: '#ff0000' },
      { id: 2, name: 'Stroma', color: '#00ff00' },
    ],
    object: [
      { id: 1, name: 'A', color: '#ff0000' },
      { id: 2, name: 'B', color: '#00ff00' },
    ],
  };
  const clicked: { id: number; points: { x: number; y: number; label: 0 | 1 }[] }[] = [];
  return {
    clickArmed: false,
    clicked,
    clickObjects: () => clicked,
    addObject: jest.fn((_v: unknown, x: number, y: number) => {
      const o = { id: clicked.length + 1, points: [{ x, y, label: 1 as const }] };
      clicked.push(o);
      return o;
    }),
    excludePoint: jest.fn(() => null),
    segmentClick: jest.fn(async () => true),
    status: new AsyncToolStatus(),
    runProgress$: new BehaviorSubject(-1),
    running$: new BehaviorSubject(''),
    changed$: new Subject<void>(),
    models: () => [
      { id: 'microsam2-hvit-t-cells', label: 'T', kind: 'sam2' },
      { id: 'microsam2-hvit-s-cells', label: 'S', kind: 'sam2' },
      { id: 'microsam-vit-t-lm', label: 'V1', kind: 'sam1' },
      { id: 'patho-sam-vit-b', label: 'P', kind: 'sam1' },
      { id: 'cellpose-sam', label: 'Cellpose-SAM', kind: 'cellpose' },
    ],
    kind: 'sam2' as 'sam2' | 'sam1' | 'cellpose',
    modelKind() {
      return this.kind;
    },
    decoder: false,
    hasInstanceDecoder() {
      return this.decoder;
    },
    segmentWithDecoder: jest.fn(async () => 5),
    getModel: () => ({ label: 'micro-sam2 Hiera-T (cells)' }),
    segmentCellpose: jest.fn(async () => 6),
    getModelId: () => 'microsam2-hvit-t-cells',
    setModel: jest.fn(function (this: { kind: string; decoder: boolean }, id: string) {
      this.kind = id === 'cellpose-sam' ? 'cellpose' : id.startsWith('microsam2') ? 'sam2' : 'sam1';
      this.decoder = id.startsWith('patho-sam');
    }),
    setImage: jest.fn(),
    readable: [] as { index: number; name: string; color?: string }[],
    chosen: [] as number[],
    readableChannels() {
      return this.readable;
    },
    getChannels() {
      return this.chosen;
    },
    setChannels: jest.fn(function (this: { chosen: number[] }, c: number[]) {
      this.chosen = c.slice(0, 3);
    }),
    autoDefaults: jest.fn(() => ({ ...DEFAULTS })),
    cancel: jest.fn(),
    segmentAutomatically: jest.fn(async () => 4),
    segmentRectangles: jest.fn(async () => 2),
    propagate: jest.fn(async () => 9),
    getClasses: (t: 'pixel' | 'object') => classes[t],
    addClass: jest.fn(),
    updateClass: jest.fn(),
    removeClass: jest.fn(),
    trainPixels: jest.fn(async () => 3),
    predictPixels: jest.fn(async () => 3),
    labelSelected: jest.fn(() => 2),
    trainObjects: jest.fn(async () => 5),
    applyObjectsToAll: jest.fn(async () => 7),
    exportForest: jest.fn(() => '{}'),
    labelArmed: null as number | null,
    fillClasses: true,
    classOpacity: 0.6,
    autoClassify: { pixel: false, object: false },
    trained: { pixel: false, object: false },
    hasClassifier(t: 'pixel' | 'object') {
      return this.trained[t];
    },
    dots: [] as { x: number; y: number; color: string }[],
    labelDots() {
      return this.dots;
    },
    labelObjectAt: jest.fn(function (
      this: { dots: { x: number; y: number; color: string }[] },
      _v: unknown,
      x: number,
      y: number,
    ) {
      if (x > 100) return null;
      this.dots.push({ x, y, color: '#ff0000' });
      return { label: 'A' };
    }),
    clearAnnotations: jest.fn(() => 2),
    clearClassification: jest.fn(() => 3),
    classifyObjects: jest.fn(async () => 4),
    classifyNewView: jest.fn(async () => 5),
    predictPixelsEverySlice: jest.fn(async () => 8),
    importForest: jest.fn(),
  };
}

/** The dialog on an image of `depth` z slices (a stack by default). */
function mount(armed = false, depth = 5) {
  const service = fakeService();
  service.clickArmed = armed;
  const view = document.createElement('div');
  document.body.append(view);
  const activeTool$ = new BehaviorSubject<string | null>(null);
  const settled$ = new Subject<void>();
  const disarm = jest.fn();
  TestBed.configureTestingModule({ imports: [NoopAnimationsModule] });
  const injector = TestBed.inject(Injector);
  const tool = new MicroSamToolContribution(service as unknown as MicroSamService, injector);
  const armBrush = jest.fn();
  const setRegionStyle = jest.fn();
  const ctx = {
    visualizer: {
      getRegionStyle: () => ({ fillOpacity: 0 }),
      setRegionStyle,
      getImageMeta: () => of([{ z: depth }]),
    },
    viewport: {
      getOverlayContainer: () => view,
      dataToClient: (x: number, y: number) => ({ x, y }),
      clientToData: (x: number, y: number) => ({ x: x * 2, y: y * 2 }),
      isReady: () => true,
      frame$: new Subject(),
      settled$,
    },
    imageInfo$: of({ urls: ['a.png'] }),
    tools: { armBrush, disarm, activeTool$ },
  } as unknown as ToolDialogContext;
  const host = document.createElement('div');
  document.body.append(host);
  const session = tool.activate(ctx);
  const teardown = tool.mount(host, ctx);
  void session;
  const appRef = TestBed.inject(ApplicationRef);
  const render = () => appRef.tick();
  /** A button by its label (PrimeNG renders the label in a span inside the button). */
  const button = (label: string, n = 0) => {
    render();
    return Array.from(host.querySelectorAll('button')).filter((b) => b.textContent?.trim() === label)[n] as
      HTMLButtonElement | undefined;
  };
  const click = (label: string, n = 0) => {
    const b = button(label, n);
    if (!b) throw new Error(`no button ${label}`);
    b.click();
  };
  /** Open a collapsed section by its title. */
  const openSection = (title: string) => {
    render();
    const head = Array.from(host.querySelectorAll('.sc-panel-head')).find((h) => h.textContent?.includes(title));
    (head as HTMLElement).click();
    render();
  };
  const message = () => {
    render();
    return host.querySelector('[role=status]')!.textContent?.trim();
  };
  return {
    service,
    settled$,
    ctx,
    setRegionStyle,
    host,
    view,
    button,
    click,
    openSection,
    message,
    armBrush,
    disarm,
    activeTool$,
    teardown,
    tool,
    render,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('MicroSamToolContribution', () => {
  afterEach(() => document.body.replaceChildren());

  it("follows the host's image, so a stack of slice files is read from its files", () => {
    const { service, render, teardown } = mount();
    render();
    expect(service.setImage).toHaveBeenCalledWith({ urls: ['a.png'] });
    teardown();
  });

  it('offers the channels of a multichannel image once they are known, and maps the chosen ones to R, G, B', () => {
    const { service, settled$, host, render, teardown } = mount();
    render();
    expect(host.querySelector('p-multiselect')).toBeNull(); // RGB / single channel: nothing to choose
    service.readable = [
      { index: 0, name: 'DAPI', color: '#0000ff' },
      { index: 1, name: 'GFP', color: '#00ff00' },
    ];
    settled$.next(); // the descriptor has landed
    render();
    expect(host.querySelector('p-multiselect')).not.toBeNull();
    expect(host.textContent).toContain('as it is displayed');
    TestBedPanel().setChannels([1, 0]);
    render();
    expect(service.setChannels).toHaveBeenCalledWith([1, 0]);
    expect(host.textContent).toContain('GFP → R, DAPI → G');
    TestBedPanel().setChannels([0]);
    render();
    expect(host.textContent).toContain('DAPI alone (as gray)');
    teardown();
  });

  it("labels objects by clicks with a class's Label until pressed again, and clears them", async () => {
    const { service, view, render, openSection, message, teardown } = mount();
    openSection('Object classification');
    const panel = TestBedPanel();
    panel.label(service.getClasses('object')[0]);
    render();
    expect(panel.labelling()).toBe(1);
    const canvas = view.querySelector('canvas')!;
    canvas.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 10, clientY: 20 }));
    expect(service.labelObjectAt).toHaveBeenCalledWith(expect.anything(), 20, 40, 1);
    expect(message()).toBe('A labelled.');
    canvas.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 60, clientY: 20 }));
    expect(message()).toContain('No object there');
    panel.clearAnnotations('object');
    expect(service.clearAnnotations).toHaveBeenCalledWith(expect.anything(), 'object');
    expect(message()).toBe('2 annotations cleared.');
    // Click prompts and labelling take turns on the view.
    panel.toggleClicks();
    expect(panel.labelling()).toBeNull();
    expect(service.labelArmed).toBeNull();
    teardown();
  });

  it('classifies each new view when asked, and shows the classes filled after classifying', async () => {
    const { service, settled$, setRegionStyle, openSection, teardown } = mount();
    openSection('Pixel classification');
    const panel = TestBedPanel();
    panel.setAutoClassify('pixel', true);
    await flush();
    expect(service.classifyNewView).not.toHaveBeenCalled(); // no classifier yet
    service.trained.pixel = true;
    settled$.next();
    await flush();
    expect(service.classifyNewView).toHaveBeenCalledWith(expect.anything(), 'pixel', expect.any(Function));
    expect(setRegionStyle).toHaveBeenCalledWith({ fillOpacity: 0.6 });
    panel.setFilled(false);
    expect(setRegionStyle).toHaveBeenLastCalledWith({ fillOpacity: 0 });
    await panel.predictPixelsEverySlice();
    expect(service.predictPixelsEverySlice).toHaveBeenCalled();
    expect(setRegionStyle).toHaveBeenCalledTimes(2); // outlines chosen: kept
    teardown();
  });

  it("sets the classes' fill opacity in both classification sections", () => {
    const { host, render, setRegionStyle, openSection, teardown } = mount();
    openSection('Pixel classification');
    openSection('Object classification');
    render();
    expect(host.querySelectorAll('.ms-opacity p-slider').length).toBe(2);
    const panel = TestBedPanel();
    expect(panel.opacityPercent()).toBe(60);
    // Outlines shown: the slider fills them at its opacity.
    panel.setOpacity(0.3);
    expect(setRegionStyle).toHaveBeenLastCalledWith({ fillOpacity: 0.3 });
    expect(panel.filled()).toBe(true);
    render();
    expect(host.textContent).toContain('30%');
    // Outlines, then filled again: at the chosen opacity.
    panel.setFilled(false);
    panel.setFilled(true);
    expect(setRegionStyle).toHaveBeenLastCalledWith({ fillOpacity: 0.3 });
    teardown();
  });

  it('has a Clear classification under Clear annotations in both classification sections', () => {
    const { host, service, render, openSection, message, teardown } = mount();
    openSection('Pixel classification');
    openSection('Object classification');
    render();
    const stacks = Array.from(host.querySelectorAll('.ms-clear')).map((d) =>
      Array.from(d.querySelectorAll('p-button')).map((b) => b.textContent?.trim()),
    );
    expect(stacks).toEqual([
      ['Clear annotations', 'Clear classification'],
      ['Clear annotations', 'Clear classification'],
    ]);
    const panel = TestBedPanel();
    panel.clearClassification('pixel');
    expect(service.clearClassification).toHaveBeenCalledWith(expect.anything(), 'pixel');
    expect(message()).toBe('3 class regions cleared.');
    teardown();
  });

  it('is a valid dialog tool', () => {
    const { tool } = mount();
    expect(dialogToolContributions([tool])).toEqual([tool]);
    expect(tool.id).toBe(MICRO_SAM_TOOL_ID);
  });

  it('renders PrimeNG controls in the collapsible sections', () => {
    const { host, render } = mount();
    render();
    expect(host.querySelector('siv-micro-sam-panel')).not.toBeNull();
    expect(host.querySelector('p-select')).not.toBeNull();
    expect(host.querySelectorAll('.sc-panel').length).toBe(5);
    expect(host.querySelectorAll('p-button').length).toBeGreaterThan(3);
  });

  it('shows an info icon beside each model of the dropdown, its description on hover', async () => {
    const { host, render, teardown } = mount();
    render();
    const groups = TestBedPanel().modelGroups;
    const items = groups.flatMap((g) => g.items);
    expect(items.every((m) => !!m.info)).toBe(true);
    expect(items.find((m) => m.id === 'cellpose-sam')!.infoLabel).toMatch(/^About Cellpose-SAM: /);
    expect(items[0].infoLabel).not.toContain('<'); // read aloud without markup
    // Open the dropdown: one icon per model, with the tooltip's description.
    (host.querySelector('p-select') as HTMLElement).click();
    render();
    await flush();
    render();
    const icons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.ms-model-info-icon'));
    expect(icons.length).toBe(items.length);
    expect(icons[0].getAttribute('aria-label')).toBe(items[0].infoLabel);
    teardown();
  });

  it('runs automatic segmentation with the parameters shown', async () => {
    const { service, click, button, message, render, host } = mount();
    render();
    (host.querySelector('.sc-disclosure') as HTMLButtonElement).click();
    render();
    // The model's four, then the object sizes and the outline simplification.
    expect(host.querySelectorAll('p-inputnumber').length).toBe(7);
    const panel = TestBedPanel();
    panel.setParam('sigma', 2);
    panel.setSize('maxSize', 900);
    render();
    click('Segment slice');
    await flush();
    expect(service.segmentAutomatically).toHaveBeenCalledWith(
      expect.anything(),
      '2d',
      expect.objectContaining({ sigma: 2 }),
      { minArea: 50, maxArea: 900, tolerance: 0 },
    );
    expect(message()).toBe('4 objects segmented.');
    click('Segment stack (3-D)');
    await flush();
    expect(service.segmentAutomatically).toHaveBeenLastCalledWith(
      expect.anything(),
      '3d',
      DEFAULTS,
      expect.anything(),
    );
    // An emptied or negative field keeps the value.
    panel.setParam('sigma', null);
    panel.setParam('sigma', -3);
    expect(panel.params['2d'].sigma).toBe(2);
    panel.setSize('maxSize', -1);
    expect(panel.sizes.maxSize).toBe(900);
    panel.setSize('maxSize', 10);
    expect(panel.sizesProblem()).toMatch(/below the minimum/);
    expect(button('Model defaults')).toBeDefined();
    click('Model defaults');
    expect(panel.params['2d'].sigma).toBe(DEFAULTS.sigma);
    expect(panel.sizes).toEqual({ minSize: 50, maxSize: 0, simplify: 0 });
  });

  it('Click objects: a click on the view segments an object, with nothing to clear; Esc stops', async () => {
    const { service, host, view, click, disarm, message, render } = mount();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    expect(view.querySelector('canvas')).toBeNull();
    click('Click objects');
    expect(disarm).toHaveBeenCalled(); // the toolbar's tool gives way
    expect(service.clickArmed).toBe(true);
    const canvas = view.querySelector('canvas')!;
    const down = new MouseEvent('pointerdown', { button: 0, clientX: 3, clientY: 4 });
    canvas.dispatchEvent(down);
    expect(service.addObject).toHaveBeenCalledWith(expect.anything(), 6, 8);
    expect(service.segmentClick).toHaveBeenCalledWith(expect.anything(), service.clicked[0]);
    await flush();
    render();
    expect(host.textContent).not.toMatch(/Clear \d+ click/);
    // A Shift-click before any object is clicked is refused.
    service.clicked.splice(0);
    canvas.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 3, clientY: 4, shiftKey: true }));
    expect(message()).toContain('Click an object first');
    // Nothing under the click.
    service.segmentClick.mockResolvedValueOnce(false);
    canvas.dispatchEvent(down);
    await flush();
    expect(message()).toContain('Nothing found there');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(view.querySelector('canvas')).toBeNull();
    expect(service.clickArmed).toBe(false);
    jest.restoreAllMocks();
  });

  it('stays armed when mounted again; a toolbar tool armed disarms it', () => {
    const { service, view, activeTool$ } = mount(true);
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    expect(view.querySelector('canvas')).not.toBeNull();
    expect(TestBedPanel().clicking()).toBe(true);
    activeTool$.next('brush');
    expect(view.querySelector('canvas')).toBeNull();
    expect(service.clickArmed).toBe(false);
    jest.restoreAllMocks();
  });

  it('with Cellpose-SAM on an image with a pixel size, the cell diameter is in µm', () => {
    const { host, render, settled$, ctx } = mount();
    (ctx.visualizer as unknown as { getMicronsPerPixel: () => number }).getMicronsPerPixel = () => 0.48;
    settled$.next();
    const panel = TestBedPanel();
    panel.setModel('cellpose-sam');
    render();
    (host.querySelector('.sc-disclosure') as HTMLButtonElement).click();
    render();
    const labels = Array.from(host.querySelectorAll('.ms-params .sc-lbl')).map((l) => l.textContent?.trim());
    expect(labels).toEqual([
      'Cell diameter (µm)',
      'Cell threshold',
      'Minimum object size (µm²)',
      'Maximum object size (µm²)',
      'Outline simplification (µm)',
    ]);
    expect(host.textContent).toContain('10 µm = 21 px at 0.48 µm per pixel');
    // The sizes in µm reach the run in image pixels, with their pixels shown.
    panel.setSize('maxSize', 48);
    panel.setSize('simplify', 0.96);
    expect(panel.sizeInPixels('maxSize')).toBe('= 208 px at 0.48 µm/px');
    expect(panel.sizeInPixels('simplify')).toBe('= 2 px at 0.48 µm/px');
    panel.setCellposeParam('diameterUm', 0);
    expect(panel.diameterInPixels()).toBe('As it is (0.48 µm per pixel)');
  });

  it('with Cellpose-SAM: its two parameters, its runs, no prompts', async () => {
    const { service, host, click, button, message, render } = mount();
    const panel = TestBedPanel();
    panel.setModel('cellpose-sam');
    render();
    expect(panel.kind()).toBe('cellpose');
    (host.querySelector('.sc-disclosure') as HTMLButtonElement).click();
    render();
    const labels = Array.from(host.querySelectorAll('.ms-params .sc-lbl')).map((l) => l.textContent?.trim());
    expect(labels).toEqual([
      'Cell diameter (px)',
      'Cell threshold',
      'Minimum object size (px)',
      'Maximum object size (px)',
      'Outline simplification (px)',
    ]);
    panel.setCellposeParam('diameter', 24);
    panel.setCellposeParam('cellprobThreshold', -2);
    panel.setCellposeParam('cellprobThreshold', -9); // outside −6…6: kept
    click('Segment stack (3-D)');
    await flush();
    expect(service.segmentCellpose).toHaveBeenCalledWith(
      expect.anything(),
      '3d',
      { diameter: 24, diameterUm: 10, cellprobThreshold: -2 },
      { minArea: 0, maxArea: 0, tolerance: 0 },
    );
    expect(service.segmentAutomatically).not.toHaveBeenCalled();
    expect(message()).toBe('6 outlines segmented through the stack.');
    expect(button('Click objects')).toBeUndefined();
    expect(host.textContent).toContain('Cellpose-SAM takes no prompts');
    click('Model defaults');
    expect(panel.cellposeParams).toEqual({ diameter: 0, diameterUm: 10, cellprobThreshold: 0 });
  });

  it('a SAM model without automatic segmentation segments the rectangles, and takes clicks', async () => {
    const { service, host, button, click, render, message } = mount();
    TestBedPanel().setModel('microsam-vit-t-lm');
    render();
    expect(button('Segment slice')!.disabled).toBe(false);
    expect(host.textContent).toContain('has no automatic segmentation: draw a rectangle around each object');
    click('Segment slice');
    await flush();
    expect(service.segmentRectangles).toHaveBeenCalledWith(expect.anything(), '2d');
    expect(message()).toBe('2 objects segmented.');
    click('Segment stack (3-D)');
    await flush();
    expect(service.segmentRectangles).toHaveBeenLastCalledWith(expect.anything(), '3d');
    expect(service.segmentAutomatically).not.toHaveBeenCalled();
    expect(button('Click objects')!.disabled).toBe(false);
    expect(host.textContent).toContain('carried on as the prompt of the next slice');
  });

  it('Segment rectangles works with every SAM model; a coarse run says to zoom in', async () => {
    const { service, click, message } = mount();
    click('Segment rectangles');
    await flush();
    expect(service.segmentRectangles).toHaveBeenCalledWith(expect.anything(), '2d');
    expect(service.segmentAutomatically).not.toHaveBeenCalled();
    expect(message()).toBe('2 objects segmented.');
    Object.assign(service, { coarse: true });
    click('Segment slice');
    await flush();
    expect(message()).toContain('zoom in for finer detail');
  });

  it('on a plain image: no stack runs, interactive segmentation only', async () => {
    const { service, host, button, click, openSection, render } = mount(false, 1);
    render();
    expect(button('Segment slice')).toBeDefined();
    expect(button('Segment stack (3-D)')).toBeUndefined();
    (host.querySelector('.sc-disclosure') as HTMLButtonElement).click();
    render();
    expect(host.querySelector('p-selectbutton')).toBeNull(); // no 2-D / 3-D parameters
    expect(host.textContent).toContain('Interactive segmentation');
    expect(host.textContent).not.toContain('Interactive 3-D and tracking');
    expect(button('Click objects')).toBeDefined();
    expect(button('Propagate through z')).toBeUndefined();
    expect(button('Track forward')).toBeUndefined();
    openSection('Pixel classification');
    openSection('Object classification');
    expect(button('Apply to all slices')).toBeUndefined();
    click('Segment slice');
    await flush();
    expect(service.segmentAutomatically).toHaveBeenCalledWith(
      expect.anything(),
      '2d',
      expect.anything(),
      expect.anything(),
    );
  });

  it('on a stack: the stack runs, 3-D parameters, propagation and every-slice classification', () => {
    const { host, button, openSection, render } = mount();
    render();
    expect(button('Segment stack (3-D)')).toBeDefined();
    (host.querySelector('.sc-disclosure') as HTMLButtonElement).click();
    render();
    expect(host.querySelector('p-selectbutton')).not.toBeNull();
    expect(host.textContent).toContain('Interactive 3-D and tracking');
    expect(button('Propagate through z')).toBeDefined();
    openSection('Pixel classification');
    openSection('Object classification');
    expect(button('Apply to all slices', 1)).toBeDefined();
  });

  it('patho-sam segments automatically with its instance decoder, with its parameters', async () => {
    const { service, host, button, click, render, message } = mount();
    const panel = TestBedPanel();
    panel.setModel('patho-sam-vit-b');
    render();
    expect(panel.rectanglesOnly()).toBe(false);
    expect(host.textContent).not.toContain('has no automatic segmentation');
    (host.querySelector('.sc-disclosure') as HTMLButtonElement).click();
    render();
    const labels = Array.from(host.querySelectorAll('.ms-params .sc-lbl')).map((l) => l.textContent?.trim());
    expect(labels).toEqual([
      'Foreground threshold',
      'Centre distance',
      'Boundary distance',
      'Foreground smoothing',
      'Distance smoothing',
      'Minimum object size (px)',
      'Maximum object size (px)',
      'Outline simplification (px)',
    ]);
    panel.setDecoderParam('centerDistanceThreshold', 0.4);
    panel.setDecoderParam('foregroundThreshold', 1.5); // above 1: kept
    panel.setDecoderParam('distanceSmoothing', 2);
    panel.setSize('minSize', 30);
    panel.setSize('simplify', 1.5);
    click('Segment slice');
    await flush();
    expect(service.segmentWithDecoder).toHaveBeenCalledWith(
      expect.anything(),
      '2d',
      expect.objectContaining({ centerDistanceThreshold: 0.4, foregroundThreshold: 0.5, distanceSmoothing: 2 }),
      { minArea: 30, maxArea: 0, tolerance: 1.5 },
    );
    expect(message()).toBe('5 objects segmented.');
    click('Segment stack (3-D)');
    await flush();
    expect(service.segmentWithDecoder).toHaveBeenLastCalledWith(
      expect.anything(),
      '3d',
      expect.anything(),
      expect.anything(),
    );
    expect(service.segmentRectangles).not.toHaveBeenCalled();
    click('Model defaults');
    expect(panel.decoderParams.centerDistanceThreshold).toBe(0.5);
    expect(button('Click objects')).toBeDefined(); // still promptable
  });

  it('propagates through z and tracks forward', async () => {
    const { service, click, message } = mount();
    click('Propagate through z');
    await flush();
    expect(service.propagate).toHaveBeenCalledWith(expect.anything(), 'z');
    click('Track forward');
    await flush();
    expect(service.propagate).toHaveBeenLastCalledWith(expect.anything(), 't');
    expect(message()).toContain('9');
  });

  it('paints a pixel class with the brush, and trains the classifiers', async () => {
    const { service, click, openSection, armBrush, message } = mount();
    openSection('Pixel classification');
    click('Paint');
    expect(armBrush).toHaveBeenCalledWith({ label: 'Tumor', color: '#ff0000' });
    click('Train & classify');
    await flush();
    expect(service.trainPixels).toHaveBeenCalled();
    openSection('Object classification');
    click('Label', 1);
    expect(service.labelSelected).toHaveBeenCalledWith(expect.anything(), 2);
    expect(message()).toBe('2 labelled B. Click more objects to label them B.');
    click('Train & predict');
    await flush();
    expect(service.trainObjects).toHaveBeenCalled();
    click('Apply to all slices', 1);
    await flush();
    expect(message()).toBe('7 objects classified.');
  });

  it('keeps at least two classes', () => {
    const { host, openSection } = mount();
    openSection('Pixel classification');
    const remove = host.querySelector('button[aria-label="Remove Tumor"]') as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
  });

  it('shows errors, and a cancelled run as cancelled', async () => {
    const { service, click, message, host } = mount();
    service.propagate.mockRejectedValueOnce(new Error('Draw a rectangle'));
    click('Propagate through z');
    await flush();
    expect(message()).toBe('Draw a rectangle');
    expect(host.querySelector('[role=status]')!.classList).toContain('sc-error');
    service.propagate.mockRejectedValueOnce(new DOMException('x', 'AbortError'));
    click('Propagate through z');
    await flush();
    expect(message()).toBe('Cancelled.');
  });

  it('disables the buttons while busy and offers a cross that names what it cancels', () => {
    const { service, button, host, render } = mount();
    const cross = () => {
      render();
      return host.querySelector('.ms-cancel button') as HTMLButtonElement | null;
    };
    expect(cross()).toBeNull();
    service.running$.next('tracking forward');
    service.status.busy$.next(true);
    expect(button('Segment slice')!.disabled).toBe(true);
    expect(cross()!.textContent?.trim()).toBe('');
    expect(cross()!.getAttribute('aria-label')).toBe('Cancel tracking forward');
    expect(TestBedPanel().cancelLabel()).toBe('Cancel tracking forward');
    cross()!.click();
    expect(service.cancel).toHaveBeenCalled();
    service.running$.next('');
    service.status.busy$.next(false);
    expect(button('Segment slice')!.disabled).toBe(false);
    expect(cross()).toBeNull();
  });

  it('switches the model and reloads its defaults; the teardown empties the dialog', () => {
    const { service, host, teardown } = mount();
    TestBedPanel().setModel('microsam2-hvit-s-cells');
    expect(service.setModel).toHaveBeenCalledWith('microsam2-hvit-s-cells');
    // Each time: both dimensionalities' parameters, and the 2-D minimum size for the sizes.
    expect(service.autoDefaults).toHaveBeenCalledTimes(6);
    expect(TestBedPanel().modelGroups.map((g) => g.items.length)).toEqual([2, 2, 1]);
    teardown();
    expect(host.childElementCount).toBe(0);
  });
});

/** The mounted panel's component instance (the last one mounted). */
function TestBedPanel(): MicroSamPanelComponent {
  const el = Array.from(document.querySelectorAll('siv-micro-sam-panel')).pop()!;
  return (window as unknown as { ng: { getComponent: (e: Element) => MicroSamPanelComponent } }).ng.getComponent(
    el,
  );
}
