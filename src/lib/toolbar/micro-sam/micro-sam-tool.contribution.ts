import { DOCUMENT } from '@angular/common';
import { ApplicationRef, EnvironmentInjector, Injectable, Injector, createComponent } from '@angular/core';

import type {
  ToolDialogContext,
  ToolDialogSession,
  ToolbarDialogToolContribution,
} from '../../contracts/toolbar-tool.contract';
import { documentOf } from '../../panels/panel-document';
import { MicroSamPanelComponent } from './micro-sam-panel.component';
import { MicroSamService } from './micro-sam.service';

/** The micro-sam tool's id among the toolbar tools. */
export const MICRO_SAM_TOOL_ID = 'micro-sam';

/**
 * The micro-sam tool (sci-image-visualizer#137): a dialog over any 2D view with
 * the micro-sam2 models' automatic segmentation (2-D and 3-D), prompt propagation
 * through z and tracking forward through the slices, and the pixel and object classifiers with
 * their `*.forest.json` import and export. The work and its state live in
 * {@link MicroSamService}.
 *
 * A host's dialog tools fill their dialog with plain DOM, so they need neither Angular
 * nor this library's PrimeNG. This one is built in, so it mounts an Angular component
 * ({@link MicroSamPanelComponent}) and looks like the library's other dialogs.
 */
@Injectable({ providedIn: 'root' })
export class MicroSamToolContribution implements ToolbarDialogToolContribution {
  readonly kind = 'dialog' as const;
  readonly id = MICRO_SAM_TOOL_ID;
  readonly label = 'Cell Segmentation';
  readonly icon = { src: 'assets/plotting/cells.svg' };
  readonly tooltip =
    'Cell Segmentation: micro-sam, patho-sam and Cellpose-SAM — automatic segmentation, propagation, tracking and classification';
  readonly order = 50;
  readonly regionViews = true;
  readonly dialog = { title: 'Cell Segmentation', width: '26rem', position: 'left' as const };

  constructor(
    private readonly service: MicroSamService,
    private readonly injector: Injector,
  ) {}

  activate(_ctx: ToolDialogContext): ToolDialogSession {
    return { deactivate: () => undefined };
  }

  mount(host: HTMLElement, ctx: ToolDialogContext): () => void {
    const appRef = this.injector.get(ApplicationRef);
    const ref = createComponent(MicroSamPanelComponent, {
      environmentInjector: this.injector.get(EnvironmentInjector),
      // Created outside the panel's own component tree, so it is told which document it is in.
      elementInjector: Injector.create({
        parent: this.injector,
        providers: [{ provide: DOCUMENT, useValue: documentOf(() => host, this.injector.get(DOCUMENT)) }],
      }),
    });
    ref.setInput('service', this.service);
    ref.setInput('ctx', ctx);
    host.classList.add('micro-sam-dialog');
    host.append(ref.location.nativeElement);
    appRef.attachView(ref.hostView);
    ref.changeDetectorRef.detectChanges();
    return () => {
      appRef.detachView(ref.hostView);
      ref.destroy();
      host.replaceChildren();
    };
  }
}
