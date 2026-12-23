import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CommonModule } from '@angular/common';
import { Component, NO_ERRORS_SCHEMA } from '@angular/core';
import { Subject, of } from 'rxjs';

import * as Plotly from 'plotly.js-dist-min';
import { ChannelHistogramComponent } from './channel-histogram.component';
import {
  CHANNEL_HISTOGRAM_API,
  IChannelHistogramApi,
  IChannelState,
  IHistogram,
} from '../contracts/channel-histogram-api.contract';

jest.mock('plotly.js-dist-min', () => ({ react: jest.fn(), relayout: jest.fn(), purge: jest.fn() }));

describe('ChannelHistogramComponent', () => {
  let component: ChannelHistogramComponent;
  let fixture: ComponentFixture<ChannelHistogramComponent>;
  let api: jest.Mocked<IChannelHistogramApi>;

  const channels: IChannelState[] = [
    { index: 0, name: 'Intensity', color: '#ffffff', min: 0, max: 255, gamma: 1, visible: true },
  ];

  beforeEach(async () => {
    api = {
      getChannels$: jest.fn(() => of(channels)),
      setChannelState: jest.fn(),
      setSelectedChannel: jest.fn(),
      autoContrast: jest.fn(),
      resetContrast: jest.fn(),
      getHistogram: jest.fn(() => ({ bins: [0, 1], counts: [3, 7], max: 7 })),
      getHistogram$: jest.fn(() => of({ bins: [0, 1], counts: [3, 7], max: 7 })),
      getColormap: jest.fn(() => of({ label: 'Greys Inv' })),
      setColormap: jest.fn(),
      getColormapOptions: jest.fn(() => []),
      getReverseScale: jest.fn(() => of(false)),
      setReverseScale: jest.fn(),
      getGrayscale$: jest.fn(() => of(false)),
      setGrayscale: jest.fn(),
      getInvert$: jest.fn(() => of(false)),
      setInvert: jest.fn(),
      getImageMeta: jest.fn(() => of([])),
      exportComposite: jest.fn(),
      exportData: jest.fn(),
    } as unknown as jest.Mocked<IChannelHistogramApi>;

    await TestBed.configureTestingModule({
      imports: [ChannelHistogramComponent],
      providers: [{ provide: CHANNEL_HISTOGRAM_API, useValue: api }],
    })
      // Shallow: the pane's own template only; PrimeNG, its form controls and the colour
      // picker stay unknown elements.
      .overrideComponent(ChannelHistogramComponent, {
        set: { imports: [CommonModule], schemas: [NO_ERRORS_SCHEMA] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(ChannelHistogramComponent);
    component = fixture.componentInstance;
    component.ngOnInit();
  });

  it('should create and seed channels from the API', () => {
    expect(component).toBeTruthy();
    expect(component['channels'].length).toBe(1);
    expect(component['selected']?.name).toBe('Intensity');
  });

  it('lists grouped channels under their groups, folds a group, and shows or hides all of it', () => {
    const grouped: IChannelState[] = [
      {
        index: 0,
        name: 'Nucleus',
        color: '#0000ff',
        min: 0,
        max: 255,
        gamma: 1,
        visible: true,
        group: ['Cell Paint'],
      },
      {
        index: 1,
        name: 'Actin',
        color: '#ff0000',
        min: 0,
        max: 255,
        gamma: 1,
        visible: false,
        group: ['Cell Paint'],
      },
      {
        index: 2,
        name: 'GM130',
        color: '#00ff00',
        min: 0,
        max: 255,
        gamma: 1,
        visible: false,
        group: ['Protein IF'],
      },
    ];
    api.getChannels$.mockReturnValue(of(grouped));
    const fx = TestBed.createComponent(ChannelHistogramComponent);
    const c = fx.componentInstance;
    c.ngOnInit();
    const rows = c['rows'];
    expect(rows.map((r) => r.kind)).toEqual(['group', 'channel', 'channel', 'group', 'channel']);
    const cellPaint = rows[0];
    if (cellPaint.kind !== 'group') throw new Error('a group first');
    expect(cellPaint).toMatchObject({ label: 'Cell Paint', channels: [0, 1], shown: 1 });

    c['toggleGroup'](cellPaint);
    expect(c['rows'].map((r) => r.kind)).toEqual(['group', 'group', 'channel']);
    c['toggleGroup'](c['rows'][0] as typeof cellPaint);
    expect(c['rows']).toHaveLength(5);

    // Showing a group shows its hidden channels only; a group row is never selected.
    c['onGroupVisibleToggle'](cellPaint, true);
    expect(api.setChannelState).toHaveBeenCalledTimes(1);
    expect(api.setChannelState).toHaveBeenCalledWith(1, { visible: true });
    c['onRowSelect'](cellPaint);
    expect(api.setSelectedChannel).not.toHaveBeenCalled();
    c['onRowSelect'](c['rows'][4]);
    expect(api.setSelectedChannel).toHaveBeenCalledWith(2);
    expect(c['selectedRow']?.key).toBe(c['rows'][4].key);
  });

  it('should route a min/max edit through the API (clamped, ordered)', () => {
    component['onMinChange'](300); // clamps to 255, then max stays ≥ min
    expect(api.setChannelState).toHaveBeenCalledWith(0, { min: 255, max: 255 });
  });

  it('should route gamma + auto + reset through the API', () => {
    component['onGammaChange'](2.2);
    expect(api.setChannelState).toHaveBeenCalledWith(0, { gamma: 2.2 });
    component['auto']();
    expect(api.autoContrast).toHaveBeenCalledWith([0], 0.001);
    component['reset']();
    expect(api.resetContrast).toHaveBeenCalledWith([0]);
  });

  it('should toggle invert through the API', () => {
    component['onInvert'](true);
    expect(api.setInvert).toHaveBeenCalledWith(true);
  });

  it('should assign a preset LUT colour and export through the API', () => {
    component['setPreset'](channels[0], '#00ffff');
    expect(api.setChannelState).toHaveBeenCalledWith(0, { color: '#00ffff' });
    component['exportComposite']();
    expect(api.exportComposite).toHaveBeenCalled();
  });

  it('should route a 16-bit data export through the API', () => {
    component['exportData']();
    expect(api.exportData).toHaveBeenCalled();
  });

  it('maps an 8-bit window edit identically (native==display for 8-bit)', () => {
    // No native histogram → obsRange is 0..255, so native units == display units.
    component['onMaxChange'](128);
    expect(api.setChannelState).toHaveBeenCalledWith(0, { min: 0, max: 128 });
  });

  it('onColormap applies a leaf node but ignores a parent', () => {
    component['onColormap']({ label: 'Viridis' } as any);
    expect(api.setColormap).toHaveBeenCalledTimes(1);
    component['onColormap']({ label: 'group', children: [] } as any);
    expect(api.setColormap).toHaveBeenCalledTimes(1);
  });

  it('onVisibleToggle writes channel visibility', () => {
    component['onVisibleToggle'](channels[0], false);
    expect(api.setChannelState).toHaveBeenCalledWith(0, { visible: false });
  });

  it('onVisibleChange(false) emits and is reflected in state', () => {
    const emit = jest.spyOn(component.visibleChange, 'emit');
    component['onVisibleChange'](false);
    expect(component.visible).toBe(false);
    expect(emit).toHaveBeenCalledWith(false);
  });

  it('multichannel is false for a single channel', () => {
    expect(component['multichannel']).toBe(false);
  });

  describe('histogram rendering (with the plot div present)', () => {
    beforeEach(() => {
      document.body.innerHTML = `<div id="${component['histogramDiv']}"></div>`;
    });
    afterEach(() => {
      document.body.innerHTML = '';
    });

    it('selectChannel loads and renders the histogram via Plotly', () => {
      component['selectChannel'](channels[0]);
      expect(api.getHistogram$).toHaveBeenCalledWith(0, 256);
      expect(component['hist']).toEqual({ bins: [0, 1], counts: [3, 7], max: 7 });
      expect(Plotly.react).toHaveBeenCalled();
    });

    it('purges the plot when no histogram is available (and not retrying)', () => {
      (api.getHistogram$ as jest.Mock).mockReturnValue(of(null));
      component['selectChannel'](channels[0]); // visible=false → no retry loop → purge
      expect(component['hist']).toBeNull();
      expect(Plotly.purge).toHaveBeenCalled();
    });

    it('toggleLog re-renders the histogram', () => {
      component['selectChannel'](channels[0]);
      (Plotly.react as jest.Mock).mockClear();
      component['toggleLog'](true);
      expect(component['logScale']).toBe(true);
      expect(Plotly.react).toHaveBeenCalled();
    });

    it('onColorChange on the selected channel updates the colour and re-renders', () => {
      component['selectChannel'](channels[0]);
      (Plotly.react as jest.Mock).mockClear();
      component['onColorChange'](channels[0], '#ff0000');
      expect(api.setChannelState).toHaveBeenCalledWith(0, { color: '#ff0000' });
      expect(component['selected']!.color).toBe('#ff0000');
      expect(Plotly.react).toHaveBeenCalled();
    });

    it('a min edit moves the marker lines (relayout) once a histogram is drawn', () => {
      component['selectChannel'](channels[0]);
      (Plotly.relayout as jest.Mock).mockClear();
      component['onMinChange'](50);
      expect(Plotly.relayout).toHaveBeenCalled();
    });
  });

  describe('16-bit native window mapping', () => {
    beforeEach(() => {
      component['hist'] = {
        bins: [100, 300, 500, 700, 900],
        counts: [0, 5, 20, 5, 0],
        max: 20,
        bitDepth: 16,
        observedMin: 100,
        observedMax: 900,
      } as any;
    });

    it('reports 16-bit and an observed slider range', () => {
      expect(component['is16bit']).toBe(true);
      expect(component['sliderMin']).toBe(100);
      expect(component['sliderMax']).toBe(900);
      expect(component['sliderStep']).toBeGreaterThanOrEqual(1);
    });

    it('maps the 0..255 display window onto native units for the sliders', () => {
      expect(component['minNative']).toBe(100); // toNative(0)
      expect(component['maxNative']).toBe(900); // toNative(255)
    });

    it('auto() saturates the native distribution and writes a display window (not autoContrast)', () => {
      component['auto']();
      expect(api.setChannelState).toHaveBeenCalled();
      expect(api.autoContrast).not.toHaveBeenCalled();
    });

    it('a min edit maps native→display via the observed range', () => {
      component['onMinChange'](500); // mid of 100..900 → ~128/255
      const lastCall = (api.setChannelState as jest.Mock).mock.calls.pop();
      expect(lastCall[1].min).toBeGreaterThan(120);
      expect(lastCall[1].min).toBeLessThan(135);
    });
  });

  describe('following the slice on screen', () => {
    const native = (lo: number, hi: number): IHistogram => ({
      bins: [lo, (lo + hi) / 2, hi],
      counts: [1, 5, 1],
      max: 5,
      bitDepth: 16,
      observedMin: lo,
      observedMax: hi,
    });
    let changes: Subject<void>;
    let c: ChannelHistogramComponent;

    beforeEach(() => {
      jest.useFakeTimers();
      changes = new Subject<void>();
      api.getHistogramChanges$ = jest.fn(() => changes);
      c = TestBed.createComponent(ChannelHistogramComponent).componentInstance;
      c.visible = true;
      c.ngOnInit();
      c['hist'] = native(0, 1000);
      api.getHistogram$.mockClear();
      api.getHistogram$.mockReturnValue(of(native(0, 4000)));
    });
    afterEach(() => jest.useRealTimers());

    it('reads the histogram and native range of the slice moved to, once per scrub', () => {
      changes.next();
      changes.next();
      changes.next();
      jest.advanceTimersByTime(200);
      expect(api.getHistogram$).toHaveBeenCalledTimes(1);
      expect(c['sliderMax']).toBe(4000);
    });

    it('runs an Auto pressed before that on the new slice, not the old one', () => {
      const auto = jest.spyOn(c as any, 'toDisp');
      changes.next();
      c['auto']();
      expect(api.setChannelState).not.toHaveBeenCalled();
      jest.advanceTimersByTime(200);
      expect(api.setChannelState).toHaveBeenCalledTimes(1);
      expect(auto.mock.calls.map((a) => a[0])).toContain(4000);
    });

    it.each([
      ['Reset', () => c['reset']()],
      ['a Min edit', () => c['onMinChange'](10)],
      ['a Max edit', () => c['onMaxChange'](200)],
      ['the scale switch', () => c['onStackWindow'](false)],
    ])('drops a waiting Auto for %s made after it', (_, act) => {
      const auto = jest.spyOn(c as any, 'auto');
      changes.next();
      c['auto']();
      act();
      const edits = api.setChannelState.mock.calls.length;
      jest.advanceTimersByTime(200);
      expect(api.getHistogram$).toHaveBeenCalled();
      expect(auto).toHaveBeenCalledTimes(1);
      expect(api.setChannelState).toHaveBeenCalledTimes(edits);
    });

    it('waits for an 8-bit slice whose samples are still loading', () => {
      const h8: IHistogram = { bins: [0, 1], counts: [3, 7], max: 7 };
      api.getHistogram$.mockReturnValueOnce(of(null)).mockReturnValue(of(h8));
      changes.next();
      c['auto']();
      jest.advanceTimersByTime(200);
      expect(api.autoContrast).not.toHaveBeenCalled();
      jest.advanceTimersByTime(500);
      expect(api.autoContrast).toHaveBeenCalledWith([0], 0.001);
    });

    it('fetches nothing while closed', () => {
      c.visible = false;
      changes.next();
      jest.advanceTimersByTime(1000);
      expect(api.getHistogram$).not.toHaveBeenCalled();
    });
  });

  it('labels the sliders with the range of the stack while its slices share one', () => {
    component['hist'] = {
      bins: [0],
      counts: [1],
      max: 1,
      bitDepth: 16,
      observedMin: -8000,
      observedMax: 3000,
      windowMin: -330,
      windowMax: 3015,
    };
    expect([component['sliderMin'], component['sliderMax']]).toEqual([-330, 3015]);
  });

  it('shows the scale switch only where there is a choice, and passes it on', () => {
    const state = new Subject<boolean | null>();
    // Two channels: the single-channel colormap picker does not render in a shallow template.
    api.getChannels$.mockReturnValue(of([channels[0], { ...channels[0], index: 1 }]));
    api.getStackWindow$ = jest.fn(() => state);
    api.setStackWindow = jest.fn();
    const fx = TestBed.createComponent(ChannelHistogramComponent);
    const shown = () => !!fx.nativeElement.querySelector('.ch-stack-window');
    fx.detectChanges();
    expect(shown()).toBe(false);
    state.next(true);
    fx.detectChanges();
    expect(shown()).toBe(true);
    const note = () => !!fx.nativeElement.querySelector('.ch-stack-window-note');
    expect(note()).toBe(false);
    fx.componentInstance['hist'] = { bins: [0], counts: [1], max: 1, windowUnavailable: true };
    fx.componentInstance['changed']();
    fx.detectChanges();
    expect(note()).toBe(true);
    fx.componentInstance['onStackWindow'](false);
    expect(api.setStackWindow).toHaveBeenCalledWith(false);
    state.next(null);
    fx.detectChanges();
    expect(shown()).toBe(false);
  });

  describe('lifecycle (RT-33)', () => {
    it('gives each instance its own plot element id', () => {
      const other = TestBed.createComponent(ChannelHistogramComponent).componentInstance;
      expect(other['histogramDiv']).not.toBe(component['histogramDiv']);
    });

    it('cancels a pending histogram retry on destroy', () => {
      jest.useFakeTimers();
      try {
        api.getHistogram$.mockReturnValue(of(null));
        component.visible = true;
        component['selectChannel'](component['channels'][0]); // not ready → schedules a retry
        const calls = api.getHistogram$.mock.calls.length;
        component.ngOnDestroy();
        jest.advanceTimersByTime(5000);
        expect(api.getHistogram$.mock.calls.length).toBe(calls);
      } finally {
        jest.useRealTimers();
      }
    });

    it('a channel switch replaces the pending retry instead of stacking another', () => {
      jest.useFakeTimers();
      try {
        api.getHistogram$.mockReturnValue(of(null));
        component.visible = true;
        component['selectChannel'](component['channels'][0]);
        component['selectChannel'](component['channels'][0]);
        const calls = api.getHistogram$.mock.calls.length;
        jest.advanceTimersByTime(400);
        expect(api.getHistogram$.mock.calls.length).toBe(calls + 1);
      } finally {
        component.ngOnDestroy();
        jest.useRealTimers();
      }
    });

    it('a colour edit does not mutate the channel state the store emitted', () => {
      const emitted = component['selected']!;
      component['onColorChange'](emitted, '#ff0000');
      expect(emitted.color).toBe('#ffffff');
      expect(component['selected']?.color).toBe('#ff0000');
    });
  });

  describe('OnPush (CORE-21)', () => {
    @Component({
      imports: [ChannelHistogramComponent],
      template: '<channel-histogram [visible]="true"></channel-histogram>',
    })
    class HostComponent {}

    it('re-renders when a histogram arrives asynchronously', () => {
      const meta = new Subject<[]>();
      const hist = new Subject<IHistogram | null>();
      api.getImageMeta.mockReturnValue(meta);
      api.getHistogram$.mockReturnValue(hist);
      // Two channels: no colormap picker (its scrollHeight binding can't land on a bare element).
      api.getChannels$.mockReturnValue(of([...channels, { ...channels[0], index: 1, name: 'B' }]));
      const host = TestBed.createComponent(HostComponent);
      host.detectChanges();
      // The Min box's upper bound is the native range's end: 255 for 8-bit, the observed max
      // for 16-bit. Shallow render: the binding lands as a property on the bare element.
      const nativeMax = () => (host.nativeElement.querySelector('.ch-row p-inputnumber') as { max?: number }).max;
      expect((ChannelHistogramComponent as unknown as { ɵcmp: { onPush: boolean } }).ɵcmp.onPush).toBe(true);
      expect(nativeMax()).toBe(255);

      meta.next([]); // a new image: reload the histogram
      hist.next({ bins: [0, 1], counts: [1, 1], max: 1, bitDepth: 16, observedMin: 0, observedMax: 4095 });
      host.detectChanges();
      expect(nativeMax()).toBe(4095);
      host.destroy();
    });

    it('shows the Log and Invert checkboxes with their text', () => {
      // PrimeNG 18+ has no p-checkbox `label`: the text is a wrapping <label>'s, so it renders
      // and clicking it toggles the box.
      api.getChannels$.mockReturnValue(of([...channels, { ...channels[0], index: 1, name: 'B' }]));
      const host = TestBed.createComponent(HostComponent);
      host.detectChanges();
      const labels = Array.from(host.nativeElement.querySelectorAll('label.siv-check')) as HTMLElement[];
      expect(labels.map((l) => l.textContent?.trim())).toEqual(['Log', 'Invert']);
      for (const l of labels) expect(l.querySelector('p-checkbox')).not.toBeNull();
      host.destroy();
    });
  });
});
