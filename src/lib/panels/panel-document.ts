import { DOCUMENT } from '@angular/common';
import { Injectable, Provider, inject } from '@angular/core';

import { PANEL_DOCK_PORT } from '../contracts/ports/panel-dock.port';

/** The body elements of the docked panels: any of them may be in a browser window of its own. */
const dockedBodies = new Set<HTMLElement>();

/** The element a panel's content lives in, while it is docked. */
@Injectable()
export class PanelBody {
  private current: HTMLElement | null = null;

  get element(): HTMLElement | null {
    return this.current;
  }

  set element(element: HTMLElement | null) {
    if (this.current) dockedBodies.delete(this.current);
    this.current = element;
    if (element) dockedBodies.add(element);
  }
}

/** `getElementById` over the page and the windows its docked panels are in. */
export function panelElementById(id: string): HTMLElement | null {
  const found = document.getElementById(id);
  if (found) return found;
  for (const { ownerDocument } of dockedBodies) {
    const el = ownerDocument === document ? null : ownerDocument.getElementById(id);
    if (el) return el;
  }
  return null;
}

/** What to give Plotly for the div `id`: it looks an id up in the page only. */
export function plotTarget(id: string): string | HTMLElement {
  return document.getElementById(id) ? id : (panelElementById(id) ?? id);
}

const overlayHosts = new WeakMap<Document, HTMLElement>();

/**
 * Where overlays go in another window's document. Not its `<body>`: PrimeNG only appends to an
 * `instanceof Element`, and each window has an `Element` of its own. So it is an element made by
 * the page, unpositioned, which leaves the overlays placed as they would be in the body.
 */
export function overlayHost(target: Document): HTMLElement {
  let host = overlayHosts.get(target);
  if (!host) {
    host = document.createElement('div');
    host.className = 'viz-panel-overlays';
    overlayHosts.set(target, host);
  }
  if (host.parentNode !== target.body) target.body.append(host);
  return host;
}

type Listener = EventListenerOrEventListenerObject;

/** The listeners overlays have on other windows, to hide when one is resized. */
const resizeListeners = new Set<{ from: EventTarget; hide: () => void }>();

/**
 * Close the dropdowns and menus open in `win`, as resizing it would. Only they are told: the
 * host's layout library listens to the window too, and may be done with it already.
 */
export function closeOverlays(win: Window): void {
  for (const { from, hide } of Array.from(resizeListeners)) if (from === win) hide();
}

/** Run `fn` in the zone it was registered in: zone.js patches the page's window, not the others. */
function inCurrentZone(fn: Listener): Listener {
  const zone = (globalThis as { Zone?: { current: { wrap<T>(f: T, source: string): T } } }).Zone;
  return zone && typeof fn === 'function' ? zone.current.wrap(fn, 'panel-window') : fn;
}

/** An object that forwards everything to `target()` as it is at that moment. */
function forwarder<T extends EventTarget>(target: () => T, own: Partial<Record<PropertyKey, () => unknown>>): T {
  // A listener is removed from where it was added, even if the panel has moved since.
  const added: { type: string; fn: Listener; capture: boolean; undo: () => void }[] = [];
  const captures = (o?: boolean | AddEventListenerOptions) => (typeof o === 'object' ? !!o.capture : !!o);
  const listen = (type: string, fn: Listener, options?: boolean | AddEventListenerOptions) => {
    const from = target();
    const inPage = ([document, window] as EventTarget[]).includes(from);
    const as = inPage ? fn : inCurrentZone(fn);
    from.addEventListener(type, as, options);
    const closing = { from, hide: () => typeof as === 'function' && as(new Event(type)) };
    if (type === 'resize' && !inPage) resizeListeners.add(closing);
    const undo = () => {
      from.removeEventListener(type, as, options);
      resizeListeners.delete(closing);
    };
    added.push({ type, fn, capture: captures(options), undo });
  };
  const unlisten = (type: string, fn: Listener, options?: boolean | AddEventListenerOptions) => {
    const capture = captures(options);
    const at = added.findIndex((a) => a.type === type && a.fn === fn && a.capture === capture);
    if (at >= 0) added.splice(at, 1)[0].undo();
  };
  return new Proxy({} as T, {
    get: (_, key) => {
      if (key === 'addEventListener') return listen;
      if (key === 'removeEventListener') return unlisten;
      if (own[key]) return own[key]!();
      const real = target();
      const value = Reflect.get(real, key, real);
      return typeof value === 'function' ? value.bind(real) : value;
    },
    set: (_, key, value) => Reflect.set(target(), key, value, target()),
    has: (_, key) => key in target(),
  });
}

/**
 * The document `element` is in, whichever that is at the time of each use.
 *
 * PrimeNG injects `DOCUMENT` once per component and reads it whenever it opens a dropdown, a menu
 * or a dialog: where to append it, and where to listen for the click or the key that closes it.
 * Given this one instead, all of that follows a panel into another browser window and back.
 */
export function documentOf(element: () => HTMLElement | null, page: Document): Document {
  const current = () => element()?.ownerDocument ?? page;
  const view = forwarder<Window>(() => current().defaultView ?? page.defaultView!, {});
  return forwarder<Document>(current, {
    body: () => (current() === page ? page.body : overlayHost(current())),
    defaultView: () => (current() === page ? page.defaultView : view),
  });
}

/** For a panel's component: what is inside it gets the document the panel is in. */
export const PANEL_DOCUMENT_PROVIDERS: Provider[] = [
  PanelBody,
  {
    provide: DOCUMENT,
    useFactory: () => {
      const page = inject(DOCUMENT, { skipSelf: true });
      const body = inject(PanelBody);
      // Without a host layout the panels are dialogs, and never leave the page.
      return inject(PANEL_DOCK_PORT, { optional: true }) ? documentOf(() => body.element, page) : page;
    },
  },
];
