import { closeOverlays, overlayHost } from './panel-document';
import { tooltipTrigger } from './panel-tooltip.directive';

/** Distance kept between an overlay and the window's edge. */
const EDGE = 4;

/** The page's styles and the attributes a theme hangs on (`class`, `data-theme`, …). */
function mirrorLook(page: Document, target: Document): () => void {
  const clones = new Map<Element, Element>();
  const copy = (source: Element): Element => {
    const clone = target.createElement(source.localName);
    for (const { name, value } of Array.from(source.attributes)) clone.setAttribute(name, value);
    if (source instanceof HTMLLinkElement) clone.setAttribute('href', source.href);
    else {
      // Not the text: rules added by script (Plotly's, say) are only in the sheet.
      const rules = (source as HTMLStyleElement).sheet?.cssRules;
      clone.textContent = rules?.length
        ? Array.from(rules, (rule) => rule.cssText).join('\n')
        : source.textContent;
    }
    return clone;
  };
  const styles = (changed: ReadonlySet<Node>) => {
    const sources = Array.from(page.querySelectorAll('head style, head link[rel~="stylesheet"]'));
    for (const [source, clone] of clones) {
      if (sources.includes(source) && !changed.has(source)) continue;
      clone.remove();
      clones.delete(source);
    }
    let previous: Element | null = null;
    for (const source of sources) {
      let clone = clones.get(source);
      if (!clone) {
        clones.set(source, (clone = copy(source)));
        // Same order as in the page: the later of two equal rules wins.
        if (previous) previous.after(clone);
        else target.head.prepend(clone);
      }
      previous = clone;
    }
  };
  const root = () => {
    const from = page.documentElement;
    const to = target.documentElement;
    for (const { name } of Array.from(to.attributes)) if (!from.hasAttribute(name)) to.removeAttribute(name);
    for (const { name, value } of Array.from(from.attributes)) to.setAttribute(name, value);
  };
  let bodyClasses: string[] = [];
  const body = () => {
    target.body.classList.remove(...bodyClasses);
    bodyClasses = Array.from(page.body.classList);
    target.body.classList.add(...bodyClasses);
  };

  // Whatever the host's layout library copied when it opened the window is replaced: it would
  // never change again, and win over the copies kept up to date here.
  target.querySelectorAll('head style, head link[rel~="stylesheet"]').forEach((el) => el.remove());
  const base = target.head.querySelector('base') ?? target.head.appendChild(target.createElement('base'));
  base.setAttribute('href', page.baseURI);
  styles(new Set());
  root();
  body();

  const heads = new MutationObserver((records) => {
    const changed = new Set<Node>();
    for (const { type, target: node } of records) {
      if (type === 'childList' && node === page.head) continue;
      changed.add(node instanceof Element ? node : (node.parentElement ?? node));
    }
    styles(changed);
  });
  heads.observe(page.head, { childList: true, subtree: true, characterData: true, attributes: true });
  const roots = new MutationObserver(root);
  roots.observe(page.documentElement, { attributes: true });
  const bodies = new MutationObserver(body);
  bodies.observe(page.body, { attributes: true, attributeFilter: ['class'] });
  return () => [heads, roots, bodies].forEach((o) => o.disconnect());
}

/** Put a tooltip that found no room beside its element under it, or else above it. */
function placeTooltip(win: Window, tip: HTMLElement, trigger: HTMLElement): void {
  const { left, top, right, bottom } = tip.getBoundingClientRect();
  if (left >= 0 && top >= 0 && right <= win.innerWidth && bottom <= win.innerHeight) return;
  tip.style.left = `${EDGE}px`; // so that it wraps to the window's width
  const at = trigger.getBoundingClientRect();
  const below = at.bottom + tip.offsetHeight + EDGE <= win.innerHeight;
  tip.classList.remove('p-tooltip-left', 'p-tooltip-right', 'p-tooltip-top', 'p-tooltip-bottom');
  tip.classList.add(below ? 'p-tooltip-bottom' : 'p-tooltip-top');
  tip.style.left = `${win.scrollX + (at.left + at.right - tip.offsetWidth) / 2}px`;
  tip.style.top = `${win.scrollY + (below ? at.bottom : at.top - tip.offsetHeight)}px`;
}

/**
 * Keep the overlays opened in `win` inside it. PrimeNG places them by the size of the page's
 * window, so in a smaller one they could end up out of sight.
 */
function keepOverlaysInside(win: Window): () => void {
  const nudge = (el: HTMLElement) => {
    if (!el.isConnected || win.getComputedStyle(el).position !== 'absolute') return;
    const trigger = el.classList.contains('p-tooltip') ? tooltipTrigger() : null;
    if (trigger?.ownerDocument === win.document) placeTooltip(win, el, trigger);
    // One narrowed by the edge it was placed at gets its full width back first.
    const fit = (at: string, size: number, room: number, scrolled: number) =>
      Math.max(scrolled + EDGE, Math.min(parseFloat(at) || 0, scrolled + room - size - EDGE));
    el.style.left = `${fit(el.style.left, el.offsetWidth, win.innerWidth, win.scrollX)}px`;
    el.style.top = `${fit(el.style.top, el.offsetHeight, win.innerHeight, win.scrollY)}px`;
  };
  const observer = new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      addedNodes.forEach((node) => {
        // Placed by the time the next frame is drawn.
        if (node.nodeType === Node.ELEMENT_NODE) win.requestAnimationFrame(() => nudge(node as HTMLElement));
      });
    }
  });
  observer.observe(overlayHost(win.document), { childList: true });
  return () => observer.disconnect();
}

/**
 * Plotly follows a drag with listeners on the page's document, and a transparent cover over the
 * page that sets the cursor. For a drag that started in this window: put the cover over it, and
 * relay the mouse until the button is released.
 */
function relayPlotlyDrags(page: Document, target: Document): () => void {
  let pressedHere = false;
  const here = () => (pressedHere = true);
  const elsewhere = () => (pressedHere = false);
  const relay = (event: MouseEvent) => {
    const { clientX, clientY, button, buttons, ctrlKey, shiftKey, altKey, metaKey } = event;
    const keys = { ctrlKey, shiftKey, altKey, metaKey };
    page.dispatchEvent(
      new MouseEvent(event.type, { clientX, clientY, button, buttons, ...keys, cancelable: true }),
    );
    if (event.type === 'mouseup') stop();
  };
  const stop = () => {
    target.removeEventListener('mousemove', relay, true);
    target.removeEventListener('mouseup', relay, true);
  };
  target.addEventListener('pointerdown', here, true);
  page.addEventListener('pointerdown', elsewhere, true);
  const observer = new MutationObserver((records) => {
    if (!pressedHere) return;
    for (const { addedNodes } of records) {
      addedNodes.forEach((node) => {
        // Already gone after a click: there is nothing to follow.
        if (!(node instanceof HTMLElement && node.isConnected && node.classList.contains('dragcover'))) return;
        target.body.append(node);
        target.addEventListener('mousemove', relay, true);
        target.addEventListener('mouseup', relay, true);
      });
    }
  });
  observer.observe(page.body, { childList: true });
  return () => {
    stop();
    observer.disconnect();
    target.removeEventListener('pointerdown', here, true);
    page.removeEventListener('pointerdown', elsewhere, true);
  };
}

/** Escape stops what the viewer has armed (Click objects, say), from this window too. */
function forwardEscape(page: Document, target: Document): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    page.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
  };
  target.addEventListener('keydown', onKey, true);
  return () => target.removeEventListener('keydown', onKey, true);
}

/**
 * Prepare a browser window for the viewer's panels, for a host whose layout can move them to one
 * (dockview's popout windows). Call it with the open, same-origin window before a panel moves in;
 * call the function it returns when the window closes.
 *
 * It gives the window the page's styles and theme, and keeps them in step with the page's; keeps
 * dropdowns and tooltips inside the window; and passes Escape on to the viewer.
 */
export function connectPanelWindow(win: Window): () => void {
  const target = win.document;
  const undo = [
    mirrorLook(document, target),
    keepOverlaysInside(win),
    relayPlotlyDrags(document, target),
    forwardEscape(document, target),
  ];
  return () => {
    if (!undo.length) return;
    // Left open, a dropdown would go down with the window, and its field would still take it for
    // open once back in the page.
    closeOverlays(win);
    undo.splice(0).forEach((f) => f());
  };
}
