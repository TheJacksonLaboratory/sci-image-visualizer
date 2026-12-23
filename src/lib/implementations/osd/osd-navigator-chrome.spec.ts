import type * as OpenSeadragon from 'openseadragon';

import { OsdNavigatorChrome } from './osd-navigator-chrome';

describe('OsdNavigatorChrome open-time fit', () => {
  function fakeViewer() {
    return {
      addHandler: jest.fn(),
      viewport: { goHome: jest.fn() },
    } as unknown as OpenSeadragon.Viewer & { viewport: { goHome: jest.Mock } };
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('fits the whole image while the layout settles', () => {
    const viewer = fakeViewer();
    new OsdNavigatorChrome({ viewer: () => viewer, plotDiv: () => 'none' }).attach(viewer, 'none');
    jest.advanceTimersByTime(500);
    expect(viewer.viewport.goHome).toHaveBeenCalled();
  });

  it('fits the view the host asks for instead (an area kept from another backend)', () => {
    const viewer = fakeViewer();
    const fitInitialView = jest.fn().mockReturnValue(true);
    new OsdNavigatorChrome({ viewer: () => viewer, plotDiv: () => 'none', fitInitialView }).attach(viewer, 'none');
    jest.advanceTimersByTime(500);
    expect(fitInitialView).toHaveBeenCalled();
    expect(viewer.viewport.goHome).not.toHaveBeenCalled();
  });
});
