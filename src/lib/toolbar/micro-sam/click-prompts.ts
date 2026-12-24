import type { Subscription } from 'rxjs';

import type { PlotModeViewport } from '../../contracts/plot-type-contribution.contract';
import { ToolOverlayCanvas } from '../tool-kit/tool-overlay';

/** A point prompt in image (level-0) pixels; `label` 1 includes, 0 excludes. */
export interface ClickPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

/** One object clicked on the slice on screen: its id-to-be and its points. */
export interface ClickObject {
  id: number;
  points: ClickPoint[];
  /** Whether it has been segmented (found or not): it then lasts as long as its outline. */
  settled?: boolean;
  /** The side of the area read for it, in image pixels, once larger than the models' usual. */
  field?: number;
}

/** Dot radius, in screen pixels. */
const DOT_RADIUS = 5;

/**
 * The micro-sam dialog's clicks on the view: while armed, a click is reported at its image
 * pixel, a Shift- or Alt-click as a point to exclude, and Esc stops. A click leaves no mark
 * of its own; the caller's `dots` (the objects labelled for a classifier) are drawn, and
 * follow the view as it pans and zooms.
 *
 * While armed it lies over the view and takes the pointer, as the toolbar's on-canvas
 * tools do; disarm it to pan.
 */
export class ClickPrompts {
  private readonly overlay = new ToolOverlayCanvas();
  private frames?: Subscription;
  private readonly onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !this.armed) return;
    e.preventDefault();
    e.stopPropagation(); // the dialog closes on Esc too: this one only stops the clicks
    this.handlers.escape();
  };

  constructor(
    private readonly viewport: PlotModeViewport,
    private readonly handlers: {
      /** Dots to draw (the objects labelled for a classifier). */
      dots?(): readonly { x: number; y: number; color: string }[];
      /** A click at image pixel (`x`, `y`); `exclude` for Shift- or Alt-click. */
      click(x: number, y: number, exclude: boolean): void;
      /** Esc: stop. */
      escape(): void;
    },
  ) {}

  get armed(): boolean {
    return this.overlay.attached;
  }

  /** Lay the overlay over the view; false when the view has none yet. */
  arm(): boolean {
    if (this.armed) return true;
    const container = this.viewport.getOverlayContainer();
    if (!container) return false;
    this.overlay.attach(
      container,
      {
        down: (e) => this.onDown(e),
        resize: () => this.draw(),
      },
      'default',
    );
    this.frames?.unsubscribe(); // never two (arm returns early while armed; this is a guard)
    this.frames = this.viewport.frame$.subscribe(() => this.draw());
    document.addEventListener('keydown', this.onKey, true); // before the dialog's own
    this.draw();
    return true;
  }

  disarm(): void {
    this.frames?.unsubscribe();
    this.frames = undefined;
    document.removeEventListener('keydown', this.onKey, true);
    this.overlay.detach();
  }

  /** Redraw the dots (after they change). */
  draw(): void {
    const g = this.overlay.context();
    if (!g) return;
    g.clearRect(0, 0, this.overlay.cssWidth, this.overlay.cssHeight);
    if (!this.viewport.isReady()) return;
    const dot = (px: number, py: number, color: string) => {
      const c = this.viewport.dataToClient(px, py);
      const { x, y } = this.overlay.toLocal({ clientX: c.x, clientY: c.y });
      g.beginPath();
      g.arc(x, y, DOT_RADIUS, 0, Math.PI * 2);
      g.fillStyle = color;
      g.fill();
      g.lineWidth = 1;
      g.strokeStyle = 'rgba(0, 0, 0, 0.6)';
      g.stroke();
    };
    for (const d of this.handlers.dots?.() ?? []) dot(d.x, d.y, d.color);
  }

  private onDown(e: PointerEvent): void {
    if (!this.viewport.isReady()) return;
    const { x, y } = this.viewport.clientToData(e.clientX, e.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    e.preventDefault();
    this.handlers.click(x, y, e.shiftKey || e.altKey);
    this.draw();
  }
}
