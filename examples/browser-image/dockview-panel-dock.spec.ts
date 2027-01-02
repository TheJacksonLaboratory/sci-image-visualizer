import { TestBed } from '@angular/core/testing';
import type { DockablePanel } from '@jax-data-science/sci-image-visualizer';
import { DockviewPanelDock } from './dockview-panel-dock';

// Only used for panels moved to another window, which these tests do not do. The real one would load
// and type-check the whole library in this suite's worker.
jest.mock('@jax-data-science/sci-image-visualizer', () => ({ connectPanelWindow: jest.fn() }));

describe('DockviewPanelDock', () => {
  let dock: DockviewPanelDock;
  let page: HTMLElement;

  const panel = (closable: boolean): DockablePanel =>
    ({
      id: 'viz-panel-0',
      kind: 'plot-mode:dianne',
      title: 'DIANNE',
      closable,
      element: document.createElement('div'),
      setActive: jest.fn(),
      close: jest.fn(),
    }) as unknown as DockablePanel;
  const closeButton = () => page.querySelector<HTMLElement>('[aria-label="Close panel"]');
  /** The panel's tab; the viewer has one too, in a hidden header. */
  const tab = () =>
    Array.from(page.querySelectorAll('.panel-tab'))
      .find((t) => t.textContent === 'DIANNE')
      ?.closest('.dv-tab');
  /** Press `key` on the panel's tab, as a keyboard user does once it has the focus. */
  const press = (key: string) =>
    tab()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  beforeEach(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    page = document.body.appendChild(document.createElement('div'));
    const viewer = page.appendChild(document.createElement('div'));
    TestBed.configureTestingModule({ providers: [DockviewPanelDock] });
    dock = TestBed.inject(DockviewPanelDock);
    dock.attach(viewer);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    page.remove();
  });

  it.each(['Delete', 'Backspace'])('the user cannot close a panel that is not closable (%s)', (key) => {
    const mode = panel(false);
    dock.dock(mode);
    expect(closeButton()).toBeNull();
    press(key);
    expect(page.contains(mode.element)).toBe(true);
    expect(mode.close).not.toHaveBeenCalled();
  });

  it('the library takes back a panel that is not closable, without a report that the user closed it', () => {
    const mode = panel(false);
    dock.dock(mode);
    press('Delete');
    dock.undock(mode.id);
    expect(page.contains(mode.element)).toBe(false);
    expect(tab()).toBeUndefined();
    expect(mode.close).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['its ✕', () => closeButton()!.click()],
    ['Delete', () => press('Delete')],
  ])('the user closes a closable panel with %s, and the library is told once', (_, close) => {
    const tool = panel(true);
    dock.dock(tool);
    close();
    expect(page.contains(tool.element)).toBe(false);
    expect(tool.close).toHaveBeenCalledTimes(1);
  });
});
