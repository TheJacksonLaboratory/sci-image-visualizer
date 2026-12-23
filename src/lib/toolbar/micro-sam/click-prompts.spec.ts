import { Subject } from 'rxjs';

import type { PlotModeViewport } from '../../contracts/plot-type-contribution.contract';
import { ClickPrompts } from './click-prompts';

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
  let handlers: { click: jest.Mock; escape: jest.Mock };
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
    handlers = { click: jest.fn(), escape: jest.fn() };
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

  it('a click leaves no mark', () => {
    prompts.arm();
    container.querySelector('canvas')!.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 20 }));
    expect(handlers.click).toHaveBeenCalled();
    expect(dots).toEqual([]);
  });

  it("draws the caller's dots, following the view", () => {
    const withDots = new ClickPrompts(viewport, { ...handlers, dots: () => [{ x: 40, y: 20, color: '#123456' }] });
    withDots.arm();
    expect(dots).toEqual([{ x: 20, y: 10, fill: '#123456' }]);
    viewport.dataToClient = (x, y) => ({ x, y });
    frame$.next({ x: 0, y: 0, width: 1, height: 1 });
    expect(dots).toEqual([{ x: 40, y: 20, fill: '#123456' }]);
    withDots.disarm();
  });

  it('Esc is reported while armed; disarmed, it lets the view have the pointer and the keys', () => {
    prompts.arm();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(handlers.escape).toHaveBeenCalledTimes(1);
    prompts.disarm();
    expect(container.querySelector('canvas')).toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(handlers.escape).toHaveBeenCalledTimes(1);
    frame$.next({ x: 0, y: 0, width: 1, height: 1 }); // no longer drawn
  });

  it('Esc while armed does not reach the dialog, which would close; the next one does', () => {
    const dialog = jest.fn();
    document.addEventListener('keydown', dialog); // as PrimeNG's dialog, before the clicks are armed
    handlers.escape.mockImplementation(() => prompts.disarm());
    prompts.arm();
    const esc = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    esc();
    expect(handlers.escape).toHaveBeenCalledTimes(1);
    expect(dialog).not.toHaveBeenCalled();
    esc();
    expect(dialog).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', dialog);
  });

  it('cannot arm without a view to lie over', () => {
    viewport.getOverlayContainer = () => null;
    expect(prompts.arm()).toBe(false);
    expect(prompts.armed).toBe(false);
  });
});
