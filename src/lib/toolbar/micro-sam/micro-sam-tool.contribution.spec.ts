import { BehaviorSubject, Subject, of } from 'rxjs';

import { dialogToolContributions } from '../../contracts/toolbar-tool.contract';
import type { ToolDialogContext } from '../../contracts/toolbar-tool.contract';
import { AsyncToolStatus } from '../tool-kit/async-tool-status';
import { MICRO_SAM_TOOL_ID, MicroSamToolContribution } from './micro-sam-tool.contribution';
import type { MicroSamService } from './micro-sam.service';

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
  return {
    status: new AsyncToolStatus(),
    runProgress$: new BehaviorSubject(-1),
    changed$: new Subject<void>(),
    models: () => [
      { id: 'microsam2-hvit-t-cells', label: 'T' },
      { id: 'microsam2-hvit-s-cells', label: 'S' },
    ],
    getModelId: () => 'microsam2-hvit-t-cells',
    setModel: jest.fn(),
    autoDefaults: jest.fn(() => ({ ...DEFAULTS })),
    cancel: jest.fn(),
    segmentAutomatically: jest.fn(async () => 4),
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
    importForest: jest.fn(),
  };
}

function mount() {
  const service = fakeService();
  const tool = new MicroSamToolContribution(service as unknown as MicroSamService);
  const armBrush = jest.fn();
  const ctx = {
    visualizer: {},
    viewport: {},
    imageInfo$: of({ urls: ['a.png'] }),
    tools: { armBrush, disarm: jest.fn(), activeTool$: of(null) },
  } as unknown as ToolDialogContext;
  const host = document.createElement('div');
  document.body.append(host);
  const session = tool.activate(ctx);
  const teardown = tool.mount(host, ctx);
  void session;
  const button = (label: string, n = 0) =>
    Array.from(host.querySelectorAll('button')).filter((b) => b.textContent === label)[n] as HTMLButtonElement;
  const message = () => host.querySelector('[role=status]')!.textContent;
  return { service, host, button, message, armBrush, teardown, tool };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('MicroSamToolContribution', () => {
  it('is a valid dialog tool', () => {
    const { tool } = mount();
    expect(dialogToolContributions([tool])).toEqual([tool]);
    expect(tool.id).toBe(MICRO_SAM_TOOL_ID);
  });

  it('runs automatic segmentation with the parameters shown', async () => {
    const { service, host, button, message } = mount();
    const minSize = host.querySelector('input[aria-label="Minimum size (px)"]') as HTMLInputElement;
    expect(minSize.value).toBe('50');
    minSize.value = '80';
    button('Segment slice').click();
    await flush();
    expect(service.segmentAutomatically).toHaveBeenCalledWith(
      expect.anything(),
      { imageInfo: { urls: ['a.png'] } },
      '2d',
      expect.objectContaining({ minSize: 80 }),
    );
    expect(message()).toBe('4 objects segmented.');
    button('Segment stack (3-D)').click();
    await flush();
    expect(service.segmentAutomatically).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      '3d',
      DEFAULTS,
    );
  });

  it('propagates through z and tracks through t', async () => {
    const { service, button, message } = mount();
    button('Propagate through z').click();
    await flush();
    expect(service.propagate).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'z');
    button('Track through t').click();
    await flush();
    expect(service.propagate).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 't');
    expect(message()).toContain('9');
  });

  it('paints a pixel class with the brush, and trains the classifiers', async () => {
    const { service, button, armBrush, message } = mount();
    button('Paint').click();
    expect(armBrush).toHaveBeenCalledWith({ label: 'Tumor', color: '#ff0000' });
    button('Train & classify').click();
    await flush();
    expect(service.trainPixels).toHaveBeenCalled();
    button('Label', 1).click();
    expect(service.labelSelected).toHaveBeenCalledWith(expect.anything(), 2);
    expect(message()).toBe('2 labelled B.');
    button('Train & predict').click();
    await flush();
    expect(service.trainObjects).toHaveBeenCalled();
    button('Apply to all slices').click();
    await flush();
    expect(message()).toBe('7 objects classified.');
  });

  it('shows errors, and a cancelled run as cancelled', async () => {
    const { service, button, message } = mount();
    service.propagate.mockRejectedValueOnce(new Error('Draw a rectangle'));
    button('Propagate through z').click();
    await flush();
    expect(message()).toBe('Draw a rectangle');
    service.propagate.mockRejectedValueOnce(new DOMException('x', 'AbortError'));
    button('Propagate through z').click();
    await flush();
    expect(message()).toBe('Cancelled.');
  });

  it('disables the buttons while busy and offers Cancel', () => {
    const { service, button } = mount();
    const cancel = button('Cancel');
    expect(cancel.style.display).toBe('none');
    service.status.busy$.next(true);
    expect(button('Segment slice').disabled).toBe(true);
    expect(cancel.style.display).toBe('');
    cancel.click();
    expect(service.cancel).toHaveBeenCalled();
    service.status.busy$.next(false);
    expect(button('Segment slice').disabled).toBe(false);
  });

  it('switches the model and reloads its defaults; the teardown empties the dialog', () => {
    const { service, host, teardown } = mount();
    const select = host.querySelector('select[aria-label="micro-sam model"]') as HTMLSelectElement;
    select.value = 'microsam2-hvit-s-cells';
    select.dispatchEvent(new Event('change'));
    expect(service.setModel).toHaveBeenCalledWith('microsam2-hvit-s-cells');
    expect(service.autoDefaults).toHaveBeenCalledTimes(4);
    teardown();
    expect(host.childElementCount).toBe(0);
  });
});
