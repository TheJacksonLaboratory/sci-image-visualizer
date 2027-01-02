import { DOCUMENT } from '@angular/common';
import { Component, NgZone, inject } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { DockablePanel, PANEL_DOCK_PORT, PanelDockPort } from '../contracts/ports/panel-dock.port';
import { HexColorPickerComponent } from '../hex-color-picker/hex-color-picker.component';
import { documentOf, overlayHost, panelElementById, plotTarget } from './panel-document';
import { PANEL_TOOLTIP } from './panel-tooltip.directive';
import { connectPanelWindow } from './panel-window';
import { VizPanelComponent } from './viz-panel.component';

/** An iframe stands in for the browser window: it has a window and a document of its own. */
function openWindow(): Window {
  const frame = document.body.appendChild(document.createElement('iframe'));
  return frame.contentWindow!;
}
const observed = () => new Promise((r) => setTimeout(r));
const cssOf = (doc: Document) => Array.from(doc.querySelectorAll('head style'), (s) => s.textContent).join('|');

afterEach(() => {
  document.querySelectorAll('iframe, .p-tooltip, .test-style').forEach((el) => el.remove());
  document.documentElement.removeAttribute('data-theme');
  document.body.className = '';
});

describe('documentOf', () => {
  it('is the document the element is in at the time', () => {
    const win = openWindow();
    const el = document.body.appendChild(document.createElement('div'));
    const doc = documentOf(() => el, document);
    expect(doc.body).toBe(document.body);
    expect(doc.defaultView).toBe(window);
    win.document.body.append(el);
    // An element PrimeNG accepts, in the other window's body.
    expect(doc.body).toBeInstanceOf(HTMLElement);
    expect(doc.body.parentElement).toBe(win.document.body);
    expect(doc.defaultView!.innerWidth).toBe(win.innerWidth);
    el.remove();
  });

  it('removes a listener from where it was added, though the element has moved since', () => {
    const win = openWindow();
    const el = win.document.body.appendChild(win.document.createElement('div'));
    const doc = documentOf(() => el, document);
    const onClick = jest.fn();
    const onResize = jest.fn();
    doc.addEventListener('click', onClick);
    doc.defaultView!.addEventListener('resize', onResize);
    win.document.dispatchEvent(new Event('click'));
    win.dispatchEvent(new Event('resize'));
    document.dispatchEvent(new Event('click'));
    expect([onClick.mock.calls.length, onResize.mock.calls.length]).toEqual([1, 1]);

    document.body.append(el);
    doc.removeEventListener('click', onClick);
    doc.defaultView!.removeEventListener('resize', onResize);
    win.document.dispatchEvent(new Event('click'));
    expect(onClick).toHaveBeenCalledTimes(1);
    el.remove();
  });
});

@Component({
  selector: 'panel-child',
  template: '<button [pTooltip]="tip" appendTo="body">b</button>',
  imports: [PANEL_TOOLTIP],
})
class ChildComponent {
  readonly document = inject(DOCUMENT);
  readonly tip = 'help';
}

@Component({
  imports: [VizPanelComponent, ChildComponent, HexColorPickerComponent],
  template:
    '<viz-panel kind="t" [visible]="true"><panel-child /><hex-color-picker /><i id="in-panel"></i></viz-panel>',
})
class HostComponent {}

describe('a docked panel in another window', () => {
  let panel: DockablePanel;
  let fixture: ComponentFixture<HostComponent>;
  const build = (port: PanelDockPort | null) => {
    TestBed.configureTestingModule({ providers: [{ provide: PANEL_DOCK_PORT, useValue: port }] });
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    TestBed.inject(NgZone).run(() => TestBed.tick()); // PrimeNG's dialog re-enters the zone
  };
  const port = (): PanelDockPort => ({
    dock: (p) => document.body.append((panel = p).element),
    undock: jest.fn(),
    reveal: jest.fn(),
    retitle: jest.fn(),
  });
  const child = () =>
    fixture.debugElement.query((d) => d.name === 'panel-child').componentInstance as ChildComponent;

  it('gives its content the document it is in, and finds elements there', () => {
    build(port());
    const win = openWindow();
    expect(child().document.body).toBe(document.body);
    expect(plotTarget('in-panel')).toBe('in-panel');
    win.document.body.append(panel.element);
    expect(child().document.body.ownerDocument).toBe(win.document);
    expect(panelElementById('in-panel')?.ownerDocument).toBe(win.document);
    expect(plotTarget('in-panel')).toBe(panelElementById('in-panel'));
    fixture.destroy();
    expect(panelElementById('in-panel')).toBeNull();
  });

  it('leaves the document alone where panels are dialogs', () => {
    build(null);
    expect(child().document).toBe(document);
  });

  it('shows tooltips in its window, and in the page again once it is back', async () => {
    build(port());
    const win = openWindow();
    const button = panel.element.querySelector('button')!;
    const shownIn = async () => {
      button.dispatchEvent(new MouseEvent('mouseenter'));
      await observed();
      const places = [document, win.document].map((d) => d.querySelectorAll('.p-tooltip').length);
      button.dispatchEvent(new MouseEvent('mouseleave'));
      return places;
    };
    expect(await shownIn()).toEqual([1, 0]);
    win.document.body.append(panel.element);
    expect(await shownIn()).toEqual([0, 1]);
    document.body.append(panel.element);
    expect(await shownIn()).toEqual([1, 0]);
  });

  it('opens the colour picker in its window, closes it on a click there and when the window goes', () => {
    build(port());
    const win = openWindow();
    const undo = connectPanelWindow(win);
    win.document.body.append(panel.element);
    const swatch = panel.element.querySelector<HTMLElement>('.hex-picker-swatch')!;
    const openIn = () =>
      [document, win.document].map((d) => d.querySelectorAll('.hex-picker-dropdown:not([hidden])').length);
    const at = { left: win.innerWidth - 30, right: win.innerWidth - 10, top: 10, bottom: 30 };
    jest.spyOn(swatch, 'getBoundingClientRect').mockReturnValue(at as DOMRect);

    swatch.click();
    fixture.detectChanges();
    expect(openIn()).toEqual([0, 1]);
    const dropdown = win.document.querySelector<HTMLElement>('.hex-picker-dropdown')!;
    expect(dropdown.parentElement).toBe(overlayHost(win.document));
    expect(parseFloat(dropdown.style.left)).toBe(Math.max(4, win.innerWidth - 10 - 280)); // by the window's width
    dropdown.click();
    fixture.detectChanges();
    expect(openIn()).toEqual([0, 1]);
    win.document.body.click();
    fixture.detectChanges();
    expect(openIn()).toEqual([0, 0]);

    swatch.click();
    undo(); // the window is closing: the panel goes back to the page
    document.body.append(panel.element);
    fixture.detectChanges();
    expect(openIn()).toEqual([0, 0]);
    swatch.click();
    fixture.detectChanges();
    expect(openIn()).toEqual([1, 0]);
  });
});

describe('connectPanelWindow', () => {
  const addStyle = (css: string) => {
    const style = document.createElement('style');
    style.className = 'test-style';
    style.textContent = css;
    return document.head.appendChild(style);
  };

  it("replaces the window's styles with the page's, and follows later changes until undone", async () => {
    const win = openWindow();
    win.document.head.append(Object.assign(win.document.createElement('style'), { textContent: '.stale{}' }));
    const first = addStyle('.a { color: maroon; }');
    const undo = connectPanelWindow(win);
    expect(cssOf(win.document)).toContain('.a {color: maroon;}');
    expect(cssOf(win.document)).not.toContain('stale');

    first.textContent = '.a { color: blue; }';
    addStyle('.b { color: green; }');
    await observed();
    expect(cssOf(win.document)).toMatch(/\.a \{color: blue;\}.*\.b \{color: green;\}/s);
    expect(cssOf(win.document)).not.toContain('maroon');

    undo();
    addStyle('.c { color: pink; }');
    await observed();
    expect(cssOf(win.document)).not.toContain('.c');
  });

  it("follows the page's theme, and keeps the window's own body classes", async () => {
    const win = openWindow();
    document.documentElement.setAttribute('data-theme', 'dark');
    document.body.className = 'page';
    const undo = connectPanelWindow(win);
    win.document.body.classList.add('own');
    expect(win.document.documentElement.getAttribute('data-theme')).toBe('dark');
    document.documentElement.setAttribute('data-theme', 'light');
    document.body.className = 'other';
    await observed();
    expect(win.document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(Array.from(win.document.body.classList).sort()).toEqual(['other', 'own']);
    undo();
  });

  it('passes Escape on to the page, and no other key', () => {
    const win = openWindow();
    const undo = connectPanelWindow(win);
    const keys: string[] = [];
    const onKey = (e: KeyboardEvent) => keys.push(e.key);
    document.addEventListener('keydown', onKey);
    for (const key of ['a', 'Escape']) win.document.dispatchEvent(new KeyboardEvent('keydown', { key }));
    undo();
    win.document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    document.removeEventListener('keydown', onKey);
    expect(keys).toEqual(['Escape']);
  });

  it('moves an overlay placed outside the window back in, and closes what is open at the end', async () => {
    const win = openWindow();
    const undo = connectPanelWindow(win);
    const el = document.createElement('div');
    el.style.cssText = `position:absolute;left:${win.innerWidth + 50}px;top:-20px`;
    overlayHost(win.document).append(el);
    await observed();
    await new Promise((r) => win.requestAnimationFrame(r));
    expect(parseFloat(el.style.left)).toBeLessThan(win.innerWidth);
    expect(parseFloat(el.style.top)).toBeGreaterThan(0);

    // As PrimeNG listens while a dropdown is open; dockview does so on the window itself.
    const [hide, layout] = [jest.fn(), jest.fn()];
    documentOf(() => el, document).defaultView!.addEventListener('resize', hide);
    win.addEventListener('resize', layout);
    undo();
    undo();
    expect(hide).toHaveBeenCalledTimes(1);
    expect(layout).not.toHaveBeenCalled();
  });

  it('relays a Plotly drag that started in the window, until the button is released', async () => {
    const win = openWindow();
    const undo = connectPanelWindow(win);
    const cover = () => {
      const el = document.createElement('div');
      el.className = 'dragcover';
      return document.body.appendChild(el);
    };
    win.document.dispatchEvent(new Event('pointerdown'));
    const theirs = cover();
    await observed();
    expect(theirs.parentElement).toBe(win.document.body);
    const heard: string[] = [];
    const hear = (e: Event) => heard.push(`${e.type} ${(e as MouseEvent).clientX}`);
    for (const type of ['mousemove', 'mouseup']) document.addEventListener(type, hear);
    const mouse = (type: string, clientX: number) => win.document.dispatchEvent(new MouseEvent(type, { clientX }));
    mouse('mousemove', 5);
    mouse('mouseup', 6);
    mouse('mousemove', 7);
    for (const type of ['mousemove', 'mouseup']) document.removeEventListener(type, hear);
    expect(heard).toEqual(['mousemove 5', 'mouseup 6']);
    document.dispatchEvent(new Event('pointerdown'));
    const ours = cover();
    await observed();
    expect(ours.parentElement).toBe(document.body);
    ours.remove();
    undo();
  });
});
