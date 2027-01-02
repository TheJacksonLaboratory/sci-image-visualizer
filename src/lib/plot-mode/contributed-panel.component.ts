import { NgComponentOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  StaticProvider,
  Type,
  computed,
  inject,
  input,
} from '@angular/core';

/**
 * Creates a contributed plot mode's component panel where it stands, inside its `<viz-panel>`.
 *
 * The component's injector is a child of this element's, not of the viewer's, so that it gets what
 * the panel provides to its content: above all the `DOCUMENT` of the browser window it is in, which
 * PrimeNG opens dropdowns, menus and dialogs in.
 */
@Component({
  selector: 'contributed-panel',
  imports: [NgComponentOutlet],
  template: '<ng-container *ngComponentOutlet="component(); injector: injector()" />',
  styles: ':host { display: contents }',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ContributedPanelComponent {
  readonly component = input.required<Type<unknown>>();
  /** The session's own providers (`PLOT_MODE_CONTEXT`, `PLOT_MODE_SESSION`). */
  readonly providers = input.required<StaticProvider[]>();

  private readonly parent = inject(Injector);
  protected readonly injector = computed(() =>
    Injector.create({ parent: this.parent, providers: this.providers() }),
  );
}
