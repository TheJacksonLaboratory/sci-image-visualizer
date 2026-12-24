import type { PlotModeRect } from '../../contracts/plot-type-contribution.contract';
import { hostViewport } from './tool-viewport';

describe('hostViewport', () => {
  // A 200 × 100 overlay at (10, 20), 2 image px per screen px, scrolled to `x`.
  let x = 0;
  let ready = true;
  const el = document.createElement('div');
  el.getBoundingClientRect = () => ({ left: 10, top: 20, right: 210, bottom: 120 }) as DOMRect;
  const host = {
    getOverlayContainer: () => el,
    getCoordinateTransform: () => ({
      isReady: () => ready,
      clientToData: (cx: number, cy: number) => ({ x: x + (cx - 10) * 2, y: (cy - 20) * 2 }),
      dataLengthToScreen: (l: number) => l / 2,
    }),
  } as never;

  beforeEach(() => {
    x = 0;
    ready = true;
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('maps both ways, from clientToData alone when the backend has no inverse', () => {
    const v = hostViewport(host);
    expect(v.clientToData(60, 40)).toEqual({ x: 100, y: 40 });
    expect(v.dataToClient(100, 40)).toEqual({ x: 60, y: 40 });
    expect(v.dataLengthToScreen(10)).toBe(5);
    ready = false;
    expect(v.dataToClient(1, 1)).toEqual({ x: NaN, y: NaN });
    expect(v.isReady()).toBe(false);
  });

  it('emits the view now, each change, and once it stays still; watches only while listened to', () => {
    const v = hostViewport(host);
    const frames: PlotModeRect[] = [];
    const settled: PlotModeRect[] = [];
    const a = v.frame$.subscribe((r) => frames.push(r));
    const b = v.settled$.subscribe((r) => settled.push(r));
    expect(frames).toEqual([{ x: 0, y: 0, width: 400, height: 200 }]);
    x = 50;
    jest.advanceTimersByTime(40);
    x = 80;
    jest.advanceTimersByTime(40);
    expect(frames.map((r) => r.x)).toEqual([0, 50, 80]);
    expect(settled.map((r) => r.x)).toEqual([0]);
    jest.advanceTimersByTime(300);
    expect(settled.map((r) => r.x)).toEqual([0, 80]);
    a.unsubscribe();
    b.unsubscribe();
    expect(jest.getTimerCount()).toBe(0);
  });
});
