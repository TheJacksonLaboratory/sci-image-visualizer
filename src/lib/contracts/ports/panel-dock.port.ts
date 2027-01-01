import { InjectionToken } from '@angular/core';

/**
 * One of the library's modeless panels (Channels & Histogram, the Region Editor, …), handed
 * to the host to place in its own layout. No framework or layout-library types: `element`
 * is a live DOM element the host may move around the document, or to another browser window (see
 * `connectPanelWindow`), but must not clone or empty.
 */
export interface DockablePanel {
  /** Unique among the panels open on the page (two viewers can each open one of a kind). */
  readonly id: string;
  /**
   * What the panel is, stable across sessions so a host can key a saved layout on it: `channels`,
   * `region-editor`, `spatial-omics`, `spatial-chart`, `plot-mode:<id>` or `dialog-tool:<id>`.
   */
  readonly kind: string;
  /** The panel's title when it is docked; {@link PanelDockPort.retitle} reports later changes. */
  readonly title: string;
  /**
   * Whether the user may close it. A contributed plot mode's panel is closed by leaving the mode.
   * Hiding the tab's close button may not be enough: dockview, for one, also closes the focused tab
   * on Delete and Backspace.
   */
  readonly closable: boolean;
  /** The width the panel was designed for, as a CSS length, e.g. to size it when floating. */
  readonly width?: string;
  /** The panel's content. It fills and scrolls inside whatever box the host puts it in. */
  readonly element: HTMLElement;
  /**
   * The host reports whether the panel is on screen (its tab is the selected one). The first
   * `true` must come once `element` is in the document and has a size: the panel draws then.
   */
  setActive(active: boolean): void;
  /** The user closed the panel in the host's layout. The library answers with `undock(id)`. */
  close(): void;
}

/**
 * Port for a host that places the library's modeless panels itself, as tabs, split panes or
 * floating windows. Optional: without it each panel is the library's own floating dialog.
 *
 * Modal dialogs (save, export, simplify, …) never go through it.
 */
export interface PanelDockPort {
  /** Place a panel the user opened, and show it. */
  dock(panel: DockablePanel): void;
  /** Take a panel out of the layout. A no-op for an id that is not in it. */
  undock(id: string): void;
  /** Bring a panel that is already open to the front: the user asked for it again. */
  reveal(id: string): void;
  /** A docked panel's title changed. */
  retitle(id: string, title: string): void;
}

/**
 * DI token for the host's {@link PanelDockPort}. Provide `null` at the scope of a second viewer
 * that is not part of the docked layout (one in a modal, say) to keep its panels floating.
 */
export const PANEL_DOCK_PORT = new InjectionToken<PanelDockPort | null>('PANEL_DOCK_PORT');
