import { isSignal } from '@angular/core';

import { ImageRenderSession, RenderSessionHost } from './render-session';
import { IImageInfo } from './contracts/image.contract';
import { PlotType } from './contracts/plot-type';
import { RegionScopeCache } from './store/region-scope-cache';

/** The session is pinned end-to-end through VisualizerComponent (render preemption #5,
 *  CORE-11, image-less datasets); these cover it on its own. */
describe('ImageRenderSession', () => {
  const info = (fileName: string, over: Partial<IImageInfo> = {}): IImageInfo => ({
    fileName,
    urls: ['/0'],
    isStack: false,
    showStack: false,
    isGrayscale: true,
    trueImageSize: [1, 1],
    imageMeta: [],
    scaleRatio: true,
    ...over,
  });

  function setup(over: Partial<RenderSessionHost> = {}) {
    const visualizer = {
      load: jest.fn(
        (i: IImageInfo, _z?: number, _signal?: AbortSignal): Promise<{ filename: string | undefined }> =>
          Promise.resolve({ filename: i.fileName }),
      ),
      plot: jest.fn().mockResolvedValue(true),
      reset: jest.fn(),
      cancelLoading: jest.fn(),
    };
    const host: RenderSessionHost = {
      plotDivName: 'viz-plot-x',
      visualizer: visualizer as never,
      zIndex: () => 0,
      plotType: () => PlotType.IMAGE,
      isHeatmap: () => true,
      isCaching: () => false,
      beforeReset: jest.fn(),
      prepare: jest.fn(),
      releaseOverlay: jest.fn(),
      landed: jest.fn(),
      setImageLoading: jest.fn(),
      alert: jest.fn(),
      detectChanges: jest.fn(),
      ...over,
    };
    return { session: new ImageRenderSession(host), host, visualizer };
  }

  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('ends the old view, resets, lays the image out, then lands it once', async () => {
    const { session, host, visualizer } = setup();
    session.render(info('a'));
    expect(session.running).toBe(true);
    expect((host.beforeReset as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      visualizer.reset.mock.invocationCallOrder[0],
    );
    expect(host.prepare).toHaveBeenCalled();
    await settle();
    expect(host.releaseOverlay).toHaveBeenCalledTimes(1);
    expect(host.landed).toHaveBeenCalledTimes(1);
    expect(session.running).toBe(false);
  });

  it("a newer render aborts the older one's load and makes its result inert", async () => {
    let resolveA!: (v: { filename: string | undefined }) => void;
    const { session, host, visualizer } = setup();
    visualizer.load.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveA = r;
        }),
    );
    session.render(info('a'));
    const signalA = visualizer.load.mock.calls[0][2] as AbortSignal;
    session.render(info('b'));
    expect(signalA.aborted).toBe(true);
    expect(visualizer.cancelLoading).toHaveBeenCalled();
    resolveA({ filename: 'a' });
    await settle();
    expect(visualizer.plot).toHaveBeenCalledTimes(1); // only b
    expect(host.landed).toHaveBeenCalledTimes(1);
  });

  it('loads again for the new plot type when the type changes while the image loads', async () => {
    // Switching from an image-less spatial dataset to one with an image: the old dataset is
    // cleared while the new image loads, so Spatial omics falls back to Image. The load came
    // from napari; handing it to OSD's plot() drew nothing ("could not draw the image").
    let type = PlotType.SPATIAL_OMICS;
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    const { session, host, visualizer } = setup({ plotType: () => type, isHeatmap: () => false });
    visualizer.load.mockImplementationOnce((i: IImageInfo) => first.then(() => ({ filename: i.fileName })));
    const loadTypes: PlotType[] = [];
    visualizer.load.mockImplementation((i: IImageInfo) => {
      loadTypes.push(type);
      return Promise.resolve({ filename: i.fileName });
    });
    session.render(info('visium'));
    type = PlotType.IMAGE; // the fallback, mid-load
    release();
    await settle();
    await settle();
    expect(loadTypes).toEqual([PlotType.IMAGE]); // loaded again, for the new type
    expect(visualizer.plot).toHaveBeenCalledTimes(1);
    expect(visualizer.plot.mock.calls[0][4]).toBe(PlotType.IMAGE);
    expect(host.alert).not.toHaveBeenCalled();
    expect(host.landed).toHaveBeenCalledTimes(1);
  });

  it('cancel makes the render in flight inert', async () => {
    const { session, host, visualizer } = setup();
    visualizer.load.mockImplementationOnce(
      (_i, _z, signal) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    session.render(info('a'));
    session.cancel();
    await settle();
    expect(session.running).toBe(false);
    expect(host.alert).not.toHaveBeenCalled();
    expect(host.landed).not.toHaveBeenCalled();
  });

  it('renders the small tier first only in a 2D view', () => {
    const tiers = { urls: ['/big'], smallUrls: ['/small'] };
    const flat = setup();
    flat.session.render(info('a', tiers));
    expect(flat.visualizer.load.mock.calls[0][0].urls).toEqual(['/small']);
    const scene = setup({ isHeatmap: () => false });
    scene.session.render(info('a', tiers));
    expect(scene.visualizer.load.mock.calls[0][0].urls).toEqual(['/big']);
  });

  it("draws the small tier as the same image to the regions (a stack's slices are kept)", () => {
    const { session, visualizer } = setup();
    session.render(info('a', { urls: ['/big'], smallUrls: ['/small'] }));
    expect(RegionScopeCache.imageKey(visualizer.load.mock.calls[0][0])).toBe('/big');
  });

  it('shows sharpening from the small tier until the large one lands, as a signal the view follows', async () => {
    let drawLarge!: (v: boolean) => void;
    const { session, visualizer } = setup();
    visualizer.plot
      .mockResolvedValueOnce(true) // small tier
      .mockImplementationOnce(() => new Promise<boolean>((r) => (drawLarge = r))); // large tier
    // A signal: the OnPush view re-renders when it changes. A plain field cleared in this
    // promise chain marked nothing, and the badge stayed over the sharp image.
    expect(isSignal(session.sharpening)).toBe(true);
    session.render(info('a', { urls: ['/big'], smallUrls: ['/small'] }));
    await settle();
    expect(session.sharpening()).toBe(true);
    drawLarge(true);
    await settle();
    expect(session.sharpening()).toBe(false);
    expect(session.running).toBe(false);
  });

  it('holds an image-less draw until the view is ready, and drops it for an image', async () => {
    const dataset = { id: 'd', name: 'D' } as never;
    const waiting = setup();
    await waiting.session.plotWithoutImage(dataset);
    expect(waiting.visualizer.plot).not.toHaveBeenCalled();
    waiting.session.viewIsReady(dataset, false);
    await settle();
    expect(waiting.visualizer.plot.mock.calls[0][2].fileName).toBe('spatial:d');

    const dropped = setup();
    await dropped.session.plotWithoutImage(dataset);
    dropped.session.viewIsReady(dataset, true);
    expect(dropped.visualizer.plot).not.toHaveBeenCalled();
  });
});
