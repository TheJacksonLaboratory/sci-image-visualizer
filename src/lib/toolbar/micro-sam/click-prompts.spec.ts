import { Subject } from 'rxjs';

import type { PlotModeViewport } from '../../contracts/plot-type-contribution.contract';
import { ClickObject, ClickPrompts } from './click-prompts';

function pointer(type: string, init: { clientX: number; clientY: number; shiftKey?: boolean; altKey?: boolean }) {
  const e = new MouseEvent(type, { button: 0, ...init });
  Object.defineProperty(e, 'pointerId', { value: 1 });
  return e;
}

/** A 2D context that records the dots drawn. */
function fakeContext() {
  const dots: { x: number; y: number; fill: string }[] = [];
  let at = { x: 0, y: 0 };
  const g: { fillStyle: string; [k: string]: unknown } = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    setTransform: jest.fn(),
    clearRect: jest.fn(() => dots.splice(0)),
    beginPath: jest.fn(),
    arc: jest.fn((x: number, y: number) => (at = { x, y })),
    fill: jest.fn((): void => void dots.push({ ...at, fill: g.fillStyle })),
    stroke: jest.fn(),
  };
  return { g, dots };
}

describe('ClickPrompts', () => {
  let container: HTMLDivElement;
  let viewport: PlotModeViewport;
  let frame$: Subject<{ x: number; y: number; width: number; height: number }>;
  let objects: ClickObject[];
  let handlers: { objects: () => ClickObject[]; click: jest.Mock; clear: jest.Mock };
  let prompts: ClickPrompts;
  let dots: { x: number; y: number; fill: string }[];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    frame$ = new Subject();
    // Image pixels are twice the screen's, the image starting at the container's corner.
    viewport = {
      getOverlayContainer: () => container,
      dataToClient: (x: number, y: number) => ({ x: x / 2, y: y / 2 }),
      clientToData: (x: number, y: number) => ({ x: x * 2, y: y * 2 }),
      dataLengthToScreen: (l: number) => l / 2,
      isReady: () => true,
      frame$,
      settled$: frame$,
    };
    objects = [];
    handlers = { objects: () => objects, click: jest.fn(), clear: jest.fn() };
    const ctx = fakeContext();
    dots = ctx.dots;
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx.g as never);
    prompts = new ClickPrompts(viewport, handlers);
  });

  afterEach(() => {
    prompts.disarm();
    container.remove();
    jest.restoreAllMocks();
  });

  it('armed, a click reports its image pixel; Shift- or Alt-click a point to leave out', () => {
    expect(prompts.arm()).toBe(true);
    expect(prompts.armed).toBe(true);
    const canvas = container.querySelector('canvas')!;
    expect(canvas.style.cursor).toBe('default');
    canvas.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 20 }));
    expect(handlers.click).toHaveBeenLastCalledWith(20, 40, false);
    canvas.dispatchEvent(pointer('pointerdown', { clientX: 5, clientY: 5, shiftKey: true }));
    expect(handlers.click).toHaveBeenLastCalledWith(10, 10, true);
    canvas.dispatchEvent(pointer('pointerdown', { clientX: 5, clientY: 5, altKey: true }));
    expect(handlers.click).toHaveBeenLastCalledWith(10, 10, true);
  });

  it('draws a green dot per point and a red one per point left out, following the view', () => {
    objects = [
      {
        id: 1,
        points: [
          { x: 20, y: 40, label: 1 },
          { x: 30, y: 30, label: 0 },
        ],
      },
    ];
    prompts.arm();
    expect(dots).toEqual([
      { x: 10, y: 20, fill: '#00ff00' },
      { x: 15, y: 15, fill: '#ff2020' },
    ]);
    viewport.dataToClient = (x, y) => ({ x, y });
    frame$.next({ x: 0, y: 0, width: 1, height: 1 });
    expect(dots[0]).toEqual({ x: 20, y: 40, fill: '#00ff00' });
  });

  it('draws the dots of their own colour as well', () => {
    const withDots = new ClickPrompts(viewport, { ...handlers, dots: () => [{ x: 40, y: 20, color: '#123456' }] });
    withDots.arm();
    expect(dots).toEqual([{ x: 20, y: 10, fill: '#123456' }]);
    withDots.disarm();
  });

  it('Esc clears while armed; disarmed, it lets the view have the pointer and the keys', () => {
    prompts.arm();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(handlers.clear).toHaveBeenCalledTimes(1);
    prompts.disarm();
    expect(container.querySelector('canvas')).toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(handlers.clear).toHaveBeenCalledTimes(1);
    frame$.next({ x: 0, y: 0, width: 1, height: 1 }); // no longer drawn
  });

  it('cannot arm without a view to lie over', () => {
    viewport.getOverlayContainer = () => null;
    expect(prompts.arm()).toBe(false);
    expect(prompts.armed).toBe(false);
  });
});
