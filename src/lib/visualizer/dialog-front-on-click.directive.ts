import { Directive, effect, inject, NgZone } from '@angular/core';
import { Dialog } from 'primeng/dialog';
import { ZIndexUtils } from 'primeng/utils';

/**
 * Brings a dialog to the front when the user presses anywhere in it, so of several
 * overlapping dialogs the one last clicked is on top. PrimeNG raises a dialog only when it
 * opens, so without this the dialogs stay stacked in the order they were opened.
 *
 * Put it on every `p-dialog` of the library: `<p-dialog vizFrontOnClick …>`.
 */
@Directive({ selector: 'p-dialog[vizFrontOnClick]' })
export class DialogFrontOnClickDirective {
  private readonly dialog = inject(Dialog);
  private readonly zone = inject(NgZone);

  constructor() {
    // The container exists only while the dialog is shown (null when hidden).
    effect((onCleanup) => {
      const el = this.dialog.container();
      if (!el) return;
      // Capture: a control inside the dialog that stops propagation still raises it.
      // Outside the zone: it only changes z-index styles, no change detection needed.
      const raise = () => bringDialogToFront(this.dialog);
      this.zone.runOutsideAngular(() => el.addEventListener('pointerdown', raise, true));
      onCleanup(() => el.removeEventListener('pointerdown', raise, true));
    });
  }
}

/**
 * Puts the dialog above every other layered element (dialogs, overlays), as PrimeNG does when
 * a dialog opens. Its previous z-index is released first, so the shared z-index stack keeps one
 * entry per dialog however often it is raised. Does nothing when it is already on top, or when
 * the dialog manages no z-index of its own (`autoZIndex` off).
 */
export function bringDialogToFront(dialog: Dialog): void {
  const el = dialog.container();
  if (!el || !dialog.autoZIndex) return;
  if (ZIndexUtils.get(el) === ZIndexUtils.getCurrent()) return;
  ZIndexUtils.clear(el);
  dialog.moveOnTop();
}
