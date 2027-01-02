import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  afterRenderEffect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Dialog, DialogModule } from 'primeng/dialog';

import { PANEL_DOCK_PORT } from '../contracts/ports/panel-dock.port';
import { PANEL_DOCUMENT_PROVIDERS, PanelBody } from './panel-document';
import { DialogFrontOnClickDirective, bringDialogToFront } from '../visualizer/dialog-front-on-click.directive';

/** Quiet time after a docked panel's last size change before it re-fits its content. */
const RESIZE_SETTLE_MS = 100;

let nextId = 0;

/**
 * A modeless panel of the viewer. With a {@link PANEL_DOCK_PORT} its body is a live element
 * the host places in its own layout; without one it is a floating dialog.
 *
 * The content is projected, so it is created once with the component that declares it: moving
 * the body, closing the panel and opening it again all keep its state.
 */
@Component({
  selector: 'viz-panel',
  imports: [NgTemplateOutlet, DialogModule, DialogFrontOnClickDirective],
  templateUrl: './viz-panel.component.html',
  styleUrls: ['./viz-panel.component.scss'],
  providers: PANEL_DOCUMENT_PROVIDERS,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VizPanelComponent {
  /** What the panel is; see `DockablePanel.kind`. */
  readonly kind = input.required<string>();
  readonly title = input('');
  readonly visible = input(false);
  readonly closable = input(true);
  /** Class of the dialog, or of the docked body. */
  readonly styleClass = input('');
  /** Inline style of the box around the content, docked or not. */
  readonly contentStyle = input<Record<string, string> | undefined>(undefined);

  // The floating dialog's own; of these a docked panel only passes on the width.
  readonly dialogStyle = input<Record<string, string> | undefined>(undefined);
  readonly position = input<'left' | 'right'>('right');
  readonly breakpoints = input<Record<string, string> | undefined>(undefined);
  readonly maximizable = input(false);
  readonly appendTo = input<'body' | undefined>(undefined);

  /** The user closed the panel (or, for the dialog, it opened). */
  readonly visibleChange = output<boolean>();
  /** The panel is on screen after being opened: its content can be measured and drawn. */
  readonly shown = output<void>();
  /** The panel's size settled on a new value: re-fit what does not follow it by itself. */
  readonly resizeEnd = output<void>();

  protected readonly port = inject(PANEL_DOCK_PORT, { optional: true });
  private readonly zone = inject(NgZone);
  private readonly place = inject(PanelBody);
  private readonly id = `viz-panel-${nextId++}`;
  private readonly body = viewChild<ElementRef<HTMLElement>>('body');
  private readonly dialog = viewChild(Dialog);
  private undock: (() => void) | null = null;

  constructor() {
    if (!this.port) return;
    // After render, not during it: docking runs host code, which may change host state.
    afterRenderEffect(() => {
      const element = this.body()?.nativeElement;
      untracked(() => {
        this.undock?.();
        if (element) this.dock(element);
      });
    });
    afterRenderEffect(() => {
      const title = this.title();
      if (this.undock) this.port?.retitle(this.id, title);
    });
    inject(DestroyRef).onDestroy(() => this.undock?.());
  }

  /** Bring the open panel to the front: its button was pressed again. */
  reveal(): void {
    if (this.port) this.port.reveal(this.id);
    else if (this.dialog()) bringDialogToFront(this.dialog()!);
  }

  private dock(element: HTMLElement): void {
    const port = this.port!;
    let shown = false;
    let fitted = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const size = () => `${element.clientWidth}x${element.clientHeight}`;

    // The host's layout has no "resize ended" to report, so the panel watches its own box.
    // A panel behind another tab has no size; it is re-fitted, if need be, when it is back.
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              if (!shown || !element.clientWidth || !element.clientHeight || size() === fitted) return;
              fitted = size();
              this.zone.run(() => this.resizeEnd.emit());
            }, RESIZE_SETTLE_MS);
          });

    this.undock = () => {
      this.undock = null;
      clearTimeout(timer);
      observer?.disconnect();
      port.undock(this.id);
      element.remove();
      this.place.element = null;
    };
    this.place.element = element;
    port.dock({
      id: this.id,
      kind: this.kind(),
      title: this.title(),
      closable: this.closable(),
      width: this.dialogStyle()?.['width'],
      element,
      setActive: (active) => {
        if (!active || shown || !this.undock) return;
        shown = true;
        fitted = size();
        this.zone.run(() => this.shown.emit());
      },
      close: () => this.zone.run(() => this.visibleChange.emit(false)),
    });
    observer?.observe(element);
  }
}
