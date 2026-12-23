import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Dialog } from 'primeng/dialog';
import { ZIndexUtils } from 'primeng/utils';

import { bringDialogToFront, DialogFrontOnClickDirective } from './dialog-front-on-click.directive';

/** The parts of PrimeNG's Dialog the directive uses; moveOnTop as PrimeNG's (key 'modal'). */
@Component({
  selector: 'p-dialog',
  template: '',
  providers: [{ provide: Dialog, useExisting: FakeDialogComponent }],
})
class FakeDialogComponent {
  readonly container = signal<HTMLElement | null>(null);
  autoZIndex = true;
  moveOnTop(): void {
    ZIndexUtils.set('modal', this.container(), 1100);
  }
  /** Shows the dialog the way PrimeNG does: a container, raised on top. */
  show(): HTMLElement {
    const el = document.createElement('div');
    el.className = 'p-dialog';
    document.body.appendChild(el);
    this.container.set(el);
    this.moveOnTop();
    return el;
  }
  hide(): void {
    const el = this.container();
    ZIndexUtils.clear(el);
    el?.remove();
    this.container.set(null);
  }
}

@Component({
  imports: [FakeDialogComponent, DialogFrontOnClickDirective],
  template: '<p-dialog vizFrontOnClick /><p-dialog vizFrontOnClick />',
})
class HostComponent {}

const z = (el: HTMLElement) => ZIndexUtils.get(el);

describe('DialogFrontOnClickDirective', () => {
  let a: FakeDialogComponent;
  let b: FakeDialogComponent;

  beforeEach(() => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    [a, b] = fixture.debugElement.children.map((d) => d.componentInstance as FakeDialogComponent);
  });

  afterEach(() => {
    a.hide();
    b.hide();
  });

  it('brings the dialog pressed on to the front, above one opened after it', () => {
    const elA = a.show();
    const elB = b.show();
    TestBed.tick();
    expect(z(elB)).toBeGreaterThan(z(elA));

    elA.dispatchEvent(new Event('pointerdown'));
    expect(z(elA)).toBeGreaterThan(z(elB));
    expect(z(elA)).toBe(ZIndexUtils.getCurrent());

    elB.dispatchEvent(new Event('pointerdown'));
    expect(z(elB)).toBeGreaterThan(z(elA));
  });

  it('raises it even when a control inside stops the event', () => {
    const elA = a.show();
    const elB = b.show();
    TestBed.tick();
    const button = document.createElement('button');
    button.addEventListener('pointerdown', (e) => e.stopPropagation());
    elA.appendChild(button);

    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(z(elA)).toBeGreaterThan(z(elB));
  });

  it('keeps one z-index entry per dialog however often it is raised', () => {
    const elA = a.show();
    const elB = b.show();
    TestBed.tick();
    for (let i = 0; i < 5; i++) {
      elA.dispatchEvent(new Event('pointerdown'));
      elB.dispatchEvent(new Event('pointerdown'));
    }
    a.hide();
    b.hide();
    // Both entries released: the stack is back to where it started.
    expect(ZIndexUtils.getCurrent()).toBe(0);
  });

  it('keeps its z-index when pressed again after a dropdown or tooltip opened above it', () => {
    a.show();
    const elB = b.show();
    TestBed.tick();
    const before = z(elB);
    const layer = document.createElement('div');
    document.body.appendChild(layer);
    for (const key of ['overlay', 'tooltip', 'overlay']) {
      ZIndexUtils.set(key, layer, key === 'overlay' ? 1000 : 1100);
      elB.dispatchEvent(new Event('pointerdown'));
      // The panel stays in front of the dialog it belongs to.
      expect(z(layer)).toBeGreaterThan(z(elB));
      ZIndexUtils.clear(layer);
    }
    layer.remove();
    expect(z(elB)).toBe(before);
  });

  it('still comes in front of another dialog when a tooltip is on top', () => {
    const elA = a.show();
    const elB = b.show();
    TestBed.tick();
    const tip = document.createElement('div');
    ZIndexUtils.set('tooltip', tip, 1100);

    elA.dispatchEvent(new Event('pointerdown'));
    expect(z(elA)).toBeGreaterThan(z(elB));
    ZIndexUtils.clear(tip);
  });

  it('stops listening once the dialog is hidden', () => {
    const elA = a.show();
    TestBed.tick();
    a.hide();
    TestBed.tick();
    const raise = jest.spyOn(a, 'moveOnTop');
    elA.dispatchEvent(new Event('pointerdown'));
    expect(raise).not.toHaveBeenCalled();
  });
});

describe('bringDialogToFront', () => {
  const fake = (autoZIndex = true) => {
    const el = document.createElement('div');
    return { container: signal(el), autoZIndex, moveOnTop: jest.fn() } as unknown as Dialog & {
      moveOnTop: jest.Mock;
    };
  };

  it('does nothing when the dialog is already on top', () => {
    const d = fake();
    ZIndexUtils.set('modal', d.container(), 1100);
    bringDialogToFront(d);
    expect(d.moveOnTop).not.toHaveBeenCalled();
    ZIndexUtils.clear(d.container());
  });

  it('does nothing when the dialog manages no z-index', () => {
    const top = fake();
    ZIndexUtils.set('modal', top.container(), 1100);
    const d = fake(false);
    bringDialogToFront(d);
    expect(d.moveOnTop).not.toHaveBeenCalled();
    ZIndexUtils.clear(top.container());
  });
});
