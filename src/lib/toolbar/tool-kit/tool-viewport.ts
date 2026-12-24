import { Observable, Subject, defer } from 'rxjs';
import { debounceTime, finalize, share, startWith } from 'rxjs/operators';

import type { IViewportHost } from '../../contracts/coordinate-transform.contract';
import type { PlotModeRect, PlotModeViewport } from '../../contracts/plot-type-contribution.contract';

/** How long the view stays still before it counts as settled (ms). */
const SETTLE_MS = 200;

/**
 * The view a backend's canvas tools work on, as a dialog tool sees it, from what every backend
 * gives those tools: the overlay's container and the pointer's coordinate transform. The view is
 * watched once per animation frame while someone listens (Plotly and napari-js have no common
 * redraw event); `outsideZone` keeps that loop from triggering change detection.
 */
export function hostViewport(
  host: IViewportHost,
  outsideZone: (fn: () => void) => void = (fn) => fn(),
): PlotModeViewport {
  const ready = () => !!host.getOverlayContainer() && !!host.getCoordinateTransform()?.isReady();
  const nan = { x: NaN, y: NaN };
  // Image pixel -> client: the transform's own, or its inverse from two corners of the view.
  const dataToClient = (x: number, y: number) => {
    if (!ready()) return nan;
    const ct = host.getCoordinateTransform();
    if (ct.dataToClient) return ct.dataToClient(x, y);
    const b = host.getOverlayContainer()!.getBoundingClientRect();
    const p = ct.clientToData(b.left, b.top);
    const q = ct.clientToData(b.left + 100, b.top + 100);
    return { x: b.left + ((x - p.x) * 100) / (q.x - p.x), y: b.top + ((y - p.y) * 100) / (q.y - p.y) };
  };
  const rect = (): PlotModeRect | null => {
    if (!ready()) return null;
    const ct = host.getCoordinateTransform();
    const b = host.getOverlayContainer()!.getBoundingClientRect();
    const p = ct.clientToData(b.left, b.top);
    const q = ct.clientToData(b.right, b.bottom);
    const r = {
      x: Math.min(p.x, q.x),
      y: Math.min(p.y, q.y),
      width: Math.abs(q.x - p.x),
      height: Math.abs(q.y - p.y),
    };
    return [r.x, r.y, r.width, r.height].every(Number.isFinite) ? r : null;
  };

  const changes = defer(() => {
    const out = new Subject<PlotModeRect>();
    const key = (r: PlotModeRect | null) => r && [r.x, r.y, r.width, r.height].join('|');
    let last = key(rect());
    let raf = 0;
    const tick = () => {
      const r = rect();
      const k = key(r);
      if (r && k !== last) out.next(r);
      last = k;
      raf = requestAnimationFrame(tick);
    };
    outsideZone(() => (raf = requestAnimationFrame(tick)));
    return out.pipe(finalize(() => cancelAnimationFrame(raf)));
  }).pipe(share());
  const withCurrent = (source: Observable<PlotModeRect>) =>
    defer(() => {
      const r = rect();
      return r ? source.pipe(startWith(r)) : source;
    });

  return {
    getOverlayContainer: () => host.getOverlayContainer(),
    dataToClient,
    clientToData: (cx, cy) => (ready() ? host.getCoordinateTransform().clientToData(cx, cy) : nan),
    dataLengthToScreen: (len) => (ready() ? host.getCoordinateTransform().dataLengthToScreen(len) : NaN),
    isReady: ready,
    frame$: withCurrent(changes),
    settled$: withCurrent(changes.pipe(debounceTime(SETTLE_MS))),
  };
}
