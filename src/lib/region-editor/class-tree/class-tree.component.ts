import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { InputTextModule } from 'primeng/inputtext';
import { PANEL_TOOLTIP } from '../../panels/panel-tooltip.directive';

import type { RegionClassNode } from '../../region-source/region-tiles';
import { HexColorPickerComponent } from '../../hex-color-picker/hex-color-picker.component';
import { ClassTree, ClassTreeRow, ancestors, buildClassTree, subtree, visibleRows } from './class-tree';

/** A pick in the tree: the class, and it with every class under it. */
export interface ClassTreePick {
  name: string;
  classes: string[];
  additive: boolean;
}

/** Whether a class is shown: it and its subclasses all, none ('hidden'), or only some ('partial'). */
export type ClassVisibility = 'shown' | 'hidden' | 'partial';

/**
 * The Region Editor's classes as a hierarchy (a brain atlas's ontology), as the Allen atlas viewer
 * shows it: collapsible, each class with its colour, name and long name, and the regions it and
 * its subclasses have on this slice; a class with none is greyed. Picking a class selects all its
 * regions and its subclasses' (the editor does the selecting). Search by name or long name. A
 * class's swatch recolours it, as the class list's does; its eye hides it and its subclasses.
 */
@Component({
  selector: 'region-class-tree',
  imports: [CommonModule, FormsModule, InputTextModule, PANEL_TOOLTIP, HexColorPickerComponent],
  templateUrl: './class-tree.component.html',
  styleUrls: ['./class-tree.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassTreeComponent implements OnChanges {
  /** The hierarchy. */
  @Input() nodes: readonly RegionClassNode[] = [];
  /** Regions per class on this slice (the regions and the region source's). */
  @Input() counts: ReadonlyMap<string, number> = new Map();
  /** A class's colour (a new function when the colours change, so the rows repaint). */
  @Input() colorOf: (name: string) => string = () => '#999999';
  /** The class picked last (highlighted, its path expanded, scrolled into view). */
  @Input() picked: string | null = null;
  /** Classes with a selected region (marked). */
  @Input() marked: ReadonlySet<string> = new Set();
  /** Whether a volume view is on screen: each class can then be shown in 3D. */
  @Input() volume = false;
  /** The classes shown in 3D. */
  @Input() shown3d: ReadonlySet<string> = new Set();
  /** Classes that can be drawn as individual cells here (a 3D segmentation's, in spatial 3D). */
  @Input() cellable: ReadonlySet<string> = new Set();
  /** Those drawn as individual cells now. */
  @Input() individual: ReadonlySet<string> = new Set();
  /** Draw a class (its subclasses with it) as individual cells, or merged again. */
  @Output() toggleCells = new EventEmitter<{ classes: string[]; individual: boolean }>();

  /** The classes hidden from view. */
  @Input() hidden: ReadonlySet<string> = new Set();

  @Output() pick = new EventEmitter<ClassTreePick>();
  /** A class's swatch picked a new colour. */
  @Output() recolor = new EventEmitter<{ name: string; color: string }>();
  /** A class's 3D toggle: it with every class under it. */
  @Output() toggle3d = new EventEmitter<{ name: string; classes: string[] }>();
  /** A class's eye: hide (or show) it with every class under it. */
  @Output() toggleHidden = new EventEmitter<{ classes: string[]; hidden: boolean }>();

  protected tree: ClassTree = buildClassTree([], new Map());
  protected rows: ClassTreeRow[] = [];
  /** Each row's visibility (a row absent: shown). */
  protected visibility = new Map<string, ClassVisibility>();
  protected query = '';
  private expanded = new Set<string>();

  constructor(private readonly el: ElementRef<HTMLElement>) {}

  ngOnChanges(changes: SimpleChanges): void {
    const fresh = !!changes['nodes'];
    if (fresh || changes['counts']) this.tree = buildClassTree(this.nodes, this.counts);
    // A new hierarchy opens with its roots expanded, as the atlas viewer does.
    if (fresh) this.expanded = new Set(this.tree.roots);
    if (changes['picked'] && this.picked) for (const a of ancestors(this.tree, this.picked)) this.expanded.add(a);
    this.refresh();
    // A pick from elsewhere (a surface clicked in 3D) may be off screen: bring its row into view.
    if (changes['picked'] && this.picked)
      setTimeout(() => scrollToPicked(this.el.nativeElement, '.tree-row.picked'));
  }

  protected node(name: string): RegionClassNode | undefined {
    return this.tree.node.get(name);
  }

  protected total(name: string): number {
    return this.tree.total.get(name) ?? 0;
  }

  protected toggle(row: ClassTreeRow, event: Event): void {
    event.stopPropagation();
    if (this.expanded.has(row.name)) this.expanded.delete(row.name);
    else this.expanded.add(row.name);
    this.refresh();
  }

  protected choose(name: string, event: Event): void {
    const e = event as MouseEvent | KeyboardEvent;
    this.pick.emit({ name, classes: subtree(this.tree, name), additive: e.shiftKey || e.metaKey || e.ctrlKey });
  }

  /** A class (with its subclasses) as individual cells, or merged again: all of them as it is. */
  protected flipCells(name: string, event: Event): void {
    event.stopPropagation();
    const classes = subtree(this.tree, name).filter((c) => this.cellable.has(c));
    this.toggleCells.emit({ classes, individual: !classes.every((c) => this.individual.has(c)) });
  }

  /** Whether every cellable class of `name`'s subtree is drawn as cells. */
  protected allIndividual(name: string): boolean {
    const classes = subtree(this.tree, name).filter((c) => this.cellable.has(c));
    return !!classes.length && classes.every((c) => this.individual.has(c));
  }

  /** Whether `name` or a subclass can be drawn as cells. */
  protected anyCellable(name: string): boolean {
    return subtree(this.tree, name).some((c) => this.cellable.has(c));
  }

  /** The eye: a class hidden (wholly) is shown again with its subclasses; otherwise they are hidden. */
  protected flipHidden(name: string, event: Event): void {
    event.stopPropagation();
    const hidden = this.visibility.get(name) !== 'hidden';
    this.toggleHidden.emit({ classes: subtree(this.tree, name), hidden });
  }

  protected flip3d(name: string, event: Event): void {
    event.stopPropagation();
    this.toggle3d.emit({ name, classes: subtree(this.tree, name) });
  }

  protected onQuery(value: string): void {
    this.query = value;
    this.refresh();
  }

  /** Enter in the search box picks the first match. */
  protected pickFirstMatch(event: Event): void {
    const q = this.query.trim().toLowerCase();
    const hit = this.rows.find(
      (r) => r.name.toLowerCase().includes(q) || (this.node(r.name)?.title ?? '').toLowerCase().includes(q),
    );
    if (hit) this.choose(hit.name, event);
  }

  protected readonly trackRow = (_: number, r: ClassTreeRow) => r.name;

  private refresh(): void {
    this.rows = visibleRows(this.tree, this.expanded, this.query);
    this.visibility = new Map();
    if (!this.hidden.size) return;
    for (const row of this.rows) {
      const classes = subtree(this.tree, row.name);
      const off = classes.filter((c) => this.hidden.has(c)).length;
      if (off) this.visibility.set(row.name, off === classes.length ? 'hidden' : 'partial');
    }
  }
}

/** Scroll the row matching `selector` inside `host` into view, if it is out of it. */
export function scrollToPicked(host: HTMLElement, selector: string): void {
  const row = host.querySelector(selector) as HTMLElement | null;
  row?.scrollIntoView?.({ block: 'nearest' });
}
