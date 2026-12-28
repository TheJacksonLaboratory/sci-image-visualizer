import { Component, NgZone, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { DockablePanel, PANEL_DOCK_PORT, PanelDockPort } from '../contracts/ports/panel-dock.port';
import { VizPanelComponent } from './viz-panel.component';

@Component({
  imports: [VizPanelComponent],
  template: `
    <viz-panel
      kind="test"
      [title]="title()"
      [visible]="open()"
      (visibleChange)="open.set($event)"
      (shown)="shown = shown + 1"
      [dialogStyle]="{ width: '30rem' }"
      appendTo="body"
    >
      <input class="field" />
    </viz-panel>
  `,
})
class HostComponent {
  readonly open = signal(false);
  readonly title = signal('One');
  shown = 0;
}

/** A host layout: puts each panel's element in a box of its own. */
class FakeDock implements PanelDockPort {
  readonly box = document.body.appendChild(document.createElement('div'));
  readonly panels = new Map<string, DockablePanel>();
  dock = jest.fn((p: DockablePanel) => {
    this.panels.set(p.id, p);
    this.box.appendChild(p.element);
  });
  undock = jest.fn((id: string) => void this.panels.delete(id));
  reveal = jest.fn();
  retitle = jest.fn();
  get only(): DockablePanel {
    expect(this.panels.size).toBe(1);
    return [...this.panels.values()][0];
  }
}

function build(dock: PanelDockPort | null): ComponentFixture<HostComponent> {
  TestBed.configureTestingModule({ providers: [{ provide: PANEL_DOCK_PORT, useValue: dock }] });
  const fixture = TestBed.createComponent(HostComponent);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  return fixture;
}

/** Run the effects as the app does: a tick inside the zone (PrimeNG's dialog re-enters it). */
const tick = () => TestBed.inject(NgZone).run(() => TestBed.tick());

function set(fixture: ComponentFixture<HostComponent>, open: boolean): void {
  fixture.componentInstance.open.set(open);
  fixture.detectChanges();
  tick();
}

describe('VizPanelComponent', () => {
  let dock: FakeDock;
  beforeEach(() => (dock = new FakeDock()));
  afterEach(() => {
    dock.box.remove();
    document.querySelectorAll('.p-dialog').forEach((el) => el.remove());
  });

  it('is a floating dialog when the host provides no port, or null', () => {
    const fixture = build(null);
    set(fixture, true);
    expect(document.querySelector('.p-dialog .field')).toBeTruthy();
    expect(document.querySelector('.p-dialog-title')?.textContent).toContain('One');
  });

  it('hands the host its body when opened, and no dialog', () => {
    const fixture = build(dock);
    expect(dock.dock).not.toHaveBeenCalled();
    set(fixture, true);
    expect(dock.only).toMatchObject({ kind: 'test', title: 'One', closable: true, width: '30rem' });
    expect(dock.box.querySelector('.field')).toBeTruthy();
    expect(document.querySelector('.p-dialog')).toBeNull();
  });

  it('reports shown once, when the host first says the panel is on screen', () => {
    const fixture = build(dock);
    set(fixture, true);
    expect(fixture.componentInstance.shown).toBe(0);
    for (const active of [false, true, false, true]) dock.only.setActive(active);
    expect(fixture.componentInstance.shown).toBe(1);
  });

  it('keeps the same content, with its state, through a close and a reopen', () => {
    const fixture = build(dock);
    set(fixture, true);
    const field = dock.box.querySelector<HTMLInputElement>('.field')!;
    field.value = 'typed';

    dock.only.close(); // the user closed the tab
    fixture.detectChanges();
    tick();
    expect(fixture.componentInstance.open()).toBe(false);
    expect(dock.panels.size).toBe(0);
    expect(dock.box.childElementCount).toBe(0);

    set(fixture, true);
    expect(dock.box.querySelector('.field')).toBe(field);
    expect(field.value).toBe('typed');
  });

  it('passes on a new title without docking again', () => {
    const fixture = build(dock);
    set(fixture, true);
    fixture.componentInstance.title.set('Two');
    fixture.detectChanges();
    tick();
    expect(dock.retitle).toHaveBeenLastCalledWith(dock.only.id, 'Two');
    expect(dock.dock).toHaveBeenCalledTimes(1);
  });

  it('leaves the layout when its component is destroyed', () => {
    const fixture = build(dock);
    set(fixture, true);
    const { id } = dock.only;
    fixture.destroy();
    expect(dock.undock).toHaveBeenCalledTimes(1);
    expect(dock.undock).toHaveBeenCalledWith(id);
    expect(dock.box.childElementCount).toBe(0);
  });
});
