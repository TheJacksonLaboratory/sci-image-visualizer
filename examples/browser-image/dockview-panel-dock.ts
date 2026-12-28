import { Injectable, NgZone, OnDestroy, inject } from '@angular/core';
import { DockviewApi, IContentRenderer, createDockview, themeLight } from 'dockview';
import 'dockview/dist/styles/dockview.css';
import './dockview-panel-dock.css';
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

/**
 * A {@link PanelDockPort} over dockview: the viewer is a fixed panel, and the library's panels
 * are tabs in a group on its right, which the user can drag, split off or float.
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
        createComponent: ({ id }) =>
          new ElementRenderer(id === VIEWER ? viewer : this.open.get(id)?.element),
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
      added.api.onDidVisibilityChange(({ isVisible }) => panel.setActive(isVisible));
      // dockview floats a tab at 300 x 300, too small for these panels.
      added.api.onDidLocationChange(({ location }) => {
        if (location.type === 'floating') added.group.api.setSize(FLOATING_SIZE);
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
    this.api?.getPanel(id)?.api.setActive();
  }

  retitle(id: string, title: string): void {
    this.api?.getPanel(id)?.setTitle(title);
  }

  ngOnDestroy(): void {
    this.api?.dispose();
  }
}
