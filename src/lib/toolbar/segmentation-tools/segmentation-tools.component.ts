import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { MenuItem, SharedModule } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { ButtonGroupModule } from 'primeng/buttongroup';
import { MenuModule } from 'primeng/menu';
import { TieredMenuModule } from 'primeng/tieredmenu';
import { TooltipModule } from 'primeng/tooltip';

import { ToolbarToolContribution } from '../../contracts/toolbar-tool.contract';

/**
 * The toolbar's contributed run tools (`TOOLBAR_TOOLS`), each with run, pick checkpoint and
 * parameters. The library's own segmentation is the Cell Segmentation dialog.
 * Presentational: the host runs every action.
 */
@Component({
  selector: 'toolbar-segmentation-tools',
  imports: [
    CommonModule,
    SharedModule,
    ButtonModule,
    ButtonGroupModule,
    MenuModule,
    TieredMenuModule,
    TooltipModule,
  ],
  templateUrl: './segmentation-tools.component.html',
  styleUrls: ['./segmentation-tools.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SegmentationToolsComponent implements OnChanges {
  /** The contributed run tools, already filtered and sorted by the host. */
  @Input() contributedTools: ToolbarToolContribution[] = [];
  /** Active checkpoint per contributed tool, keyed by tool id. */
  @Input() toolModelIds: Record<string, string> = {};

  /** Run a contributed tool over the current view (its id). */
  @Output() runTool = new EventEmitter<string>();
  /** A contributed tool's checkpoint was picked. */
  @Output() toolModelChange = new EventEmitter<{ toolId: string; modelId: string }>();
  /** Open a contributed tool's parameter dialog (its id). */
  @Output() openToolParams = new EventEmitter<string>();

  /**
   * Model menus for the contributed tools, keyed by tool id. Rebuilt in `ngOnChanges`, not
   * by a method called from the template: a new array on every change-detection tick makes
   * the bound menu rebuild its DOM mid-interaction and swallow the click on an item.
   *
   * `tooltip` carries the tool's own description of the model; the shared item template turns
   * it into the hover info icon.
   */
  protected toolMenuItems: Record<string, MenuItem[]> = {};

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['contributedTools'] || changes['toolModelIds']) {
      this.toolMenuItems = {};
      for (const tool of this.contributedTools) {
        const active = this.toolModelIds[tool.id] ?? tool.defaultModelId();
        const paramsLabel = tool.params.length ? tool.paramsInModelMenu : undefined;
        const models = tool.models();
        const paramsEntry = (modelId: string): MenuItem => ({
          label: paramsLabel,
          command: () => {
            // Under another checkpoint: select it first, so the dialog edits its values.
            if (modelId !== active) this.toolModelChange.emit({ toolId: tool.id, modelId });
            this.openToolParams.emit(tool.id);
          },
        });
        // One checkpoint and the parameters in the menu: nothing to pick, so the menu is
        // just the parameters entry.
        if (paramsLabel && models.length === 1) {
          this.toolMenuItems[tool.id] = [paramsEntry(models[0].id)];
          continue;
        }
        this.toolMenuItems[tool.id] = models.map((m) => ({
          label: m.label,
          icon: m.id === active ? 'pi pi-check' : 'pi pi-fw',
          tooltip: m.info,
          infoLabel: this.infoLabel(m.label, m.info),
          command: () => this.toolModelChange.emit({ toolId: tool.id, modelId: m.id }),
          // The parameters, under each checkpoint (`paramsInModelMenu`).
          items: paramsLabel ? [paramsEntry(m.id)] : undefined,
        }));
      }
    }
  }

  /**
   * Strip markup from a model description so it can be read aloud.
   *
   * The copy in a contribution's `ToolModelOption.info` is
   * written for a visual tooltip rendered with `[escape]="false"`, so it carries
   * `<b>` and `<br>`. Passed to `aria-label` verbatim a screen reader announces
   * the tags, so they are removed and `<br>` becomes a sentence break. Entities
   * used in that copy (`&nbsp;`, `&times;`, `&amp;`) are decoded for the same
   * reason.
   */
  protected plainText(html: string): string {
    return (html ?? '')
      .replace(/<br\s*\/?>/gi, '. ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&times;/g, 'x')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** The info button's `aria-label` (`infoLabel` on a menu item), built once with the
   *  menu rather than by a template call on every check; none without a description. */
  private infoLabel(label: string, info: string | undefined): string | undefined {
    return info ? `About ${label}: ${this.plainText(info)}` : undefined;
  }

  /** Keeps each contributed tool's `p-menu` overlay alive across CD ticks —
   *  re-creating it mid-interaction swallows the click on a menu item. */
  protected trackToolById(_index: number, tool: { id: string }): string {
    return tool.id;
  }
}
