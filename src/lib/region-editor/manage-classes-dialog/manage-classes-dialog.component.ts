import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SharedModule } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { DialogModule } from 'primeng/dialog';
import { DialogFrontOnClickDirective } from '../../visualizer/dialog-front-on-click.directive';
import { InputTextModule } from 'primeng/inputtext';
import { PaginatorModule } from 'primeng/paginator';
import { SelectButtonModule } from 'primeng/selectbutton';
import { PANEL_TOOLTIP } from '../../panels/panel-tooltip.directive';

import { ClassPreset, MatchMode, PresetSet } from '../../models/class-preset';
import { HexColorPickerComponent } from '../../hex-color-picker/hex-color-picker.component';

/**
 * "Manage annotation classes" (jit-ui#70): edit the classes, the fallback
 * palette, auto-add and label matching of a working copy of the preset set,
 * plus reset / import / export. The editor owns the draft (`[(draft)]`); every
 * edit here emits a new draft object (nothing is changed in place), and Apply
 * asks the editor to persist it.
 *
 * The classes are paged: only one page of rows (each with its colour picker) is built, so a set of
 * thousands of classes (an atlas's, or auto-added ones) opens at once instead of freezing the page.
 */
@Component({
  selector: 'region-manage-classes-dialog',
  imports: [
    FormsModule,
    SharedModule,
    ButtonModule,
    CheckboxModule,
    DialogModule,
    DialogFrontOnClickDirective,
    InputTextModule,
    PaginatorModule,
    SelectButtonModule,
    PANEL_TOOLTIP,
    HexColorPickerComponent,
  ],
  templateUrl: './manage-classes-dialog.component.html',
  styleUrls: ['./manage-classes-dialog.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ManageClassesDialogComponent implements OnChanges {
  /** The dialog is open. */
  @Input() visible = false;
  /** The dialog was closed (`false`); two-way with {@link visible}. */
  @Output() visibleChange = new EventEmitter<boolean>();

  /** The working copy being edited (null until the dialog is opened). */
  @Input() draft: PresetSet | null = null;
  /** Every edit: the new draft object; two-way with {@link draft}. */
  @Output() draftChange = new EventEmitter<PresetSet>();

  /** Apply clicked: persist the draft and close. */
  @Output() apply = new EventEmitter<void>();
  /** Reset clicked: restore the default classes. */
  @Output() resetDefaults = new EventEmitter<void>();
  /** A preset JSON file was chosen (the input's change event). */
  @Output() importFile = new EventEmitter<Event>();
  /** Export clicked. */
  @Output() export = new EventEmitter<void>();

  /** The class rows per page, and the choices. */
  protected rows = 10;
  protected readonly rowsPerPageOptions = [10, 20, 50];
  /** Index of the first class on the page shown. */
  protected first = 0;

  /** The classes on the page shown, with their index in the whole set. */
  protected get pageClasses(): { c: ClassPreset; i: number }[] {
    const classes = this.draft?.classes ?? [];
    return classes.slice(this.first, this.first + this.rows).map((c, k) => ({ c, i: this.first + k }));
  }

  ngOnChanges(changes: SimpleChanges): void {
    // Each opening starts on the first page; an edit (a new draft) keeps the page, in range.
    if (changes['visible'] && this.visible) this.first = 0;
    this.clampFirst();
  }

  protected onPage(event: { first?: number; rows?: number }): void {
    this.rows = event.rows ?? this.rows;
    this.first = event.first ?? 0;
  }

  /** Back onto the last page when it ran out of classes (a removal). */
  private clampFirst(): void {
    const n = this.draft?.classes.length ?? 0;
    const last = n > 0 ? Math.floor((n - 1) / this.rows) * this.rows : 0;
    if (this.first > last) this.first = last;
  }

  protected readonly matchModeOptions = [
    { label: 'Exact', value: 'exact' },
    { label: 'Normalized', value: 'normalized' },
  ];

  /** A new, empty class at the end; the page turns to it. */
  protected addClass(): void {
    this.update((d) => ({ classes: [...d.classes, { name: '', color: '#888888', source: 'user' }] }));
    const n = this.draft?.classes.length ?? 0;
    this.first = Math.floor((n - 1) / this.rows) * this.rows;
  }

  protected removeClass(i: number): void {
    this.update((d) => ({ classes: d.classes.filter((_, k) => k !== i) }));
    this.clampFirst();
  }

  protected patchClass(i: number, patch: Partial<ClassPreset>): void {
    this.update((d) => ({ classes: d.classes.map((c, k) => (k === i ? { ...c, ...patch } : c)) }));
  }

  protected addFallbackColor(): void {
    this.update((d) => ({ fallbackPalette: [...d.fallbackPalette, '#888888'] }));
  }

  protected removeFallbackColor(i: number): void {
    this.update((d) => ({ fallbackPalette: d.fallbackPalette.filter((_, k) => k !== i) }));
  }

  protected setFallbackColor(i: number, color: string): void {
    this.update((d) => ({ fallbackPalette: d.fallbackPalette.map((c, k) => (k === i ? color : c)) }));
  }

  protected setAutoPromote(autoPromote: boolean): void {
    this.update(() => ({ autoPromote }));
  }

  protected setMatchMode(matchMode: MatchMode): void {
    this.update(() => ({ matchMode }));
  }

  private update(change: (d: PresetSet) => Partial<PresetSet>): void {
    if (!this.draft) return;
    this.draft = { ...this.draft, ...change(this.draft) };
    this.draftChange.emit(this.draft);
  }
}
