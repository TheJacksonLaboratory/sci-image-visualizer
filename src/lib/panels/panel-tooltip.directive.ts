import { DOCUMENT } from '@angular/common';
import { Directive, ElementRef, inject } from '@angular/core';
import { Tooltip, TooltipModule } from 'primeng/tooltip';

let lastTrigger: HTMLElement | null = null;

/** The element whose tooltip was asked for last. */
export const tooltipTrigger = () => lastTrigger;

/**
 * Shows a tooltip in the browser window its panel is in. Unlike the rest of PrimeNG, `Tooltip`
 * appends to the global `document`, but it accepts another element.
 */
@Directive({
  selector: '[pTooltip]',
  host: { '(mouseenter)': 'follow()', '(focusin)': 'follow()' },
})
export class PanelTooltipDirective {
  private readonly tooltip = inject(Tooltip, { self: true });
  private readonly document = inject(DOCUMENT);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private body: HTMLElement | null = null;

  /** Runs before the tooltip's own listeners, which are added after the view is created. */
  protected follow(): void {
    lastTrigger = this.element;
    const { body } = this.document;
    const target = body === document.body ? null : body;
    if (target === this.body) return;
    this.tooltip.remove(); // one still showing is removed from where it is
    this.body = target;
    this.tooltip.setOption({ appendTo: target ?? this.tooltip.appendTo() ?? 'body' });
  }
}

/** For the `imports` of a component shown in a panel, in place of `TooltipModule`. */
export const PANEL_TOOLTIP = [TooltipModule, PanelTooltipDirective] as const;
