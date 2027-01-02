import { Injectable, NgZone, OnDestroy, inject } from '@angular/core';
import {
  DockviewApi,
  IContentRenderer,
  IDockviewPanel,
  ITabRenderer,
  TabPartInitParameters,
  createDockview,
  themeLight,
} from 'dockview';
import 'dockview/dist/styles/dockview.css';
import './dockview-panel-dock.css';
import { connectPanelWindow } from '@jax-data-science/sci-image-visualizer';
import type { DockablePanel, PanelDockPort } from '@jax-data-science/sci-image-visualizer';

const VIEWER = 'viewer';
const FLOATING_SIZE = { width: 480, height: 560 };

/** A dockview panel around an element that already exists. */
class ElementRenderer implements IContentRenderer {
  readonly element = document.createElement('div');
  constructor(content?: HTMLElement) {
    this.element.style.cssText = 'width:100%;height:100%;overflow:hidden';
    if (content) this.element.appendChild(content);
  }
  init(): void {}
}

/** The browser window a panel was opened in, if it is not in the page. */
function windowOf(panel?: IDockviewPanel): Window | undefined {
  const location = panel?.api.location;
  return location?.type === 'popout' ? location.getWindow() : undefined;
}

/** A tab with a button that opens its panel in a window of its own, or puts it back. */
class PanelTab implements ITabRenderer {
  readonly element = document.createElement('div');
  constructor(
    private readonly closable: boolean,
    private readonly popOut: () => void,
  ) {
    this.element.className = 'panel-tab';
  }
  init({ title, api }: TabPartInitParameters): void {
    const label = document.createElement('span');
    label.textContent = title;
    api.onDidTitleChange((e) => (label.textContent = e.title));
    this.element.append(label);
    const move = this.button(() => this.popOut());
    const describe = () => {
      const out = api.location.type === 'popout';
      move.className = out ? 'pi pi-sign-in' : 'pi pi-external-link';
      move.title = out ? 'Back to the main window' : 'Open in a new window';
      move.setAttribute('aria-label', move.title);
    };
    api.onDidLocationChange(describe);
    describe();
    if (!this.closable) return;
    const close = this.button(() => api.close());
    close.className = 'pi pi-times';
    close.setAttribute('aria-label', 'Close panel');
  }
  private button(action: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    // Pressing it must neither select the tab nor start dragging it.
    button.addEventListener('pointerdown', (event) => event.stopPropagation());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      action();
    });
    this.element.append(button);
    return button;
  }
}

/**
 * A {@link PanelDockPort} over dockview: the viewer is a fixed panel, and the library's panels
 * are tabs in a group on its right, which the user can drag, split off, float or open in a window.
 */
@Injectable()
export class DockviewPanelDock implements PanelDockPort, OnDestroy {
  private readonly zone = inject(NgZone);
  private api?: DockviewApi;
  private readonly open = new Map<string, DockablePanel>();
  /** Panels the library took back, so their removal is not reported as the user's. */
  private readonly undocking = new Set<string>();

  /** Put `viewer`'s place in the page under dockview, with `viewer` as its fixed panel. */
  attach(viewer: HTMLElement): void {
    const root = document.createElement('div');
    root.className = 'dock-root';
    root.style.cssText = 'flex:1 1 auto;min-width:0;height:100%;position:relative';
    viewer.replaceWith(root);
    viewer.style.width = viewer.style.height = '100%';
    // Outside the zone: dockview listens to pointer moves while a tab or a sash is dragged.
    this.zone.runOutsideAngular(() => {
      this.api = createDockview(root, {
        theme: themeLight,
        // Hidden and floating panels keep their place in the document, so plots keep their state.
        defaultRenderer: 'always',
        floatingGroupBounds: 'boundedWithinViewport',
        defaultTabComponent: 'panel-tab',
        createTabComponent: ({ id }) =>
          new PanelTab(this.open.get(id)?.closable ?? false, () => void this.popOut(id)),
        createComponent: ({ id }) => new ElementRenderer(id === VIEWER ? viewer : this.open.get(id)?.element),
      });
      // The viewer has no tab, and nothing can be dropped into its group.
      const group = this.api.addGroup({ id: VIEWER, direction: 'right', hideHeader: true });
      group.locked = 'no-drop-target';
      this.api.addPanel({ id: VIEWER, component: VIEWER, position: { referenceGroup: group } });
      this.api.onDidRemovePanel(({ id }) => {
        const gone = this.open.get(id);
        this.open.delete(id);
        if (!this.undocking.delete(id)) gone?.close();
      });
    });
  }

  dock(panel: DockablePanel): void {
    const api = this.api;
    if (!api) return;
    this.open.set(panel.id, panel);
    // With the other docked panels, else in a new group on the viewer's right.
    const neighbour = api.panels.find((p) => p.id !== VIEWER && p.api.location.type === 'grid');
    this.zone.runOutsideAngular(() => {
      const added = api.addPanel({
        id: panel.id,
        component: panel.kind,
        title: panel.title,
        initialWidth: 420,
        position: neighbour
          ? { referencePanel: neighbour.id, direction: 'within' }
          : { referencePanel: VIEWER, direction: 'right' },
      });
      // No ✕ is not enough: dockview also closes a focused tab on Delete and Backspace, through this
      // method. undock() does not use it, so the library still takes the panel back.
      if (!panel.closable) added.api.close = () => undefined;
      added.api.onDidVisibilityChange(({ isVisible }) => panel.setActive(isVisible));
      // dockview floats a tab at 300 x 300, too small for these panels.
      let from = added.api.location.type;
      added.api.onDidLocationChange(({ location }) => {
        if (location.type === 'floating' && from === 'grid') added.group.api.setSize(FLOATING_SIZE);
        from = location.type;
      });
      // Once dockview has laid the new panel out.
      requestAnimationFrame(() => panel.setActive(added.api.isVisible));
    });
  }

  undock(id: string): void {
    const panel = this.api?.getPanel(id);
    if (!panel) return;
    this.undocking.add(id);
    this.api!.removePanel(panel);
  }

  reveal(id: string): void {
    const panel = this.api?.getPanel(id);
    panel?.api.setActive();
    windowOf(panel)?.focus();
  }

  /** Open a panel in a browser window of its own, or put it back if it is in one. */
  private async popOut(id: string): Promise<void> {
    const panel = this.api?.getPanel(id);
    if (!panel) return;
    const own = windowOf(panel);
    if (own) return own.close(); // dockview puts the panel back
    let disconnect: (() => void) | undefined;
    const { width, height } = panel.view.content.element.getBoundingClientRect();
    await this.api!.addPopoutGroup(panel, {
      popoutUrl: new URL('popout.html', document.baseURI).pathname,
      position: {
        left: window.screenX + 80,
        top: window.screenY + 80,
        width: Math.max(width, FLOATING_SIZE.width),
        height: Math.max(height, FLOATING_SIZE.height),
      },
      onWillClose: () => disconnect?.(),
    });
    const opened = windowOf(panel); // none if the browser blocked it
    if (!opened) return;
    disconnect = connectPanelWindow(opened);
    opened.document.title = panel.title ?? '';
    opened.document.body.classList.add('dock-root');
  }

  retitle(id: string, title: string): void {
    this.api?.getPanel(id)?.setTitle(title);
  }

  ngOnDestroy(): void {
    this.api?.dispose();
  }
}
