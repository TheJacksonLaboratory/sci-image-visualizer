import { MultiPolygon, Rectangle, Region } from '../models/region';
import { makePolygon } from '../models/polygon-factory';
import { IImageMetadata } from '../contracts/image.contract';
import {
  formatArea,
  formatLength,
  formatVolume,
  isLineRegion,
  measureRegion,
  pickMpp,
  regionAreaPx,
  regionLengthPx,
  withShownMpp,
  withSliceScale,
} from './region-metrics';

const region = (bounds: Region['bounds']) => Object.assign(new Region(), { bounds });
const square = (x0: number, w: number) => makePolygon([x0, x0 + w, x0 + w, x0], [0, 0, w, w]);

describe('region-metrics', () => {
  const polyline = (xs: number[], ys: number[]) => region(makePolygon(xs, ys, { closed: false }));

  it('an open polyline has no area but a length; a closed shape has no length', () => {
    const l = polyline([0, 3, 3], [0, 4, 10]); // 5 + 6
    expect(regionAreaPx(l)).toBe(0);
    expect(regionLengthPx(l)).toBe(11);
    expect(isLineRegion(l)).toBe(true);
    expect(isLineRegion(polyline([0, 10], [0, 0]))).toBe(true);
    expect(isLineRegion(region(square(0, 4)))).toBe(false);
    expect(regionLengthPx(region(square(0, 4)))).toBe(0);
  });

  it('formatLength: px without calibration, µm / mm with it, each axis scaled', () => {
    expect(formatLength(polyline([0, 3], [0, 4]))).toBe('5 px');
    expect(formatLength(polyline([0, 3], [0, 4]), { mppX: 2, mppY: 2 })).toBe('10 µm');
    expect(formatLength(polyline([0, 3], [0, 0]), { mppX: 1, mppY: 5 })).toBe('3 µm'); // along x only
    expect(formatLength(polyline([0, 0], [0, 4]), { mppX: 1, mppY: 5 })).toBe('20 µm'); // along y only
    expect(formatLength(polyline([0, 1500], [0, 0]), { mppX: 1, mppY: 1 })).toBe('1.5 mm');
    expect(formatLength(polyline([2, 2], [2, 2]))).toBe('');
  });

  it("withShownMpp: the viewer's pixel size when the metadata declares none, never over it", () => {
    expect(withShownMpp({}, 0.25)).toEqual({ mppX: 0.25, mppY: 0.25 });
    expect(withShownMpp({ mppZ: 2 }, 0.25)).toEqual({ mppX: 0.25, mppY: 0.25, mppZ: 2 });
    expect(withShownMpp({ mppX: 0.5, mppY: 0.5 }, 0.25)).toEqual({ mppX: 0.5, mppY: 0.5 });
    expect(withShownMpp({}, null)).toEqual({});
    expect(withShownMpp({}, 0)).toEqual({});
  });

  it('withShownMpp keeps a declared y and stands in for y only when it is missing or invalid', () => {
    expect(withShownMpp({ mppY: 2 }, 0.5)).toEqual({ mppX: 0.5, mppY: 2 });
    expect(withShownMpp({ mppY: 0 }, 0.5)).toEqual({ mppX: 0.5, mppY: 0.5 });
    expect(withShownMpp({ mppY: -1 }, 0.5)).toEqual({ mppX: 0.5, mppY: 0.5 });
  });

  it('only x missing: lengths and areas use the declared y and the viewer x', () => {
    const mpp = withShownMpp(pickMpp([{ mppY: 2 }] as unknown as IImageMetadata[]), 0.5);
    expect(formatLength(polyline([1, 1], [1, 11]), mpp)).toBe('20 µm'); // along y: 10 px × 2
    expect(formatLength(polyline([1, 11], [1, 1]), mpp)).toBe('5 µm'); // along x: 10 px × 0.5
    expect(formatArea(regionAreaPx(region(square(0, 4))), mpp)).toBe('16 µm²'); // 16 px² × 0.5 × 2
  });

  it('measureRegion: a line by its length, anything else by its area', () => {
    const mpp = { mppX: 2, mppY: 2 };
    expect(measureRegion(polyline([0, 3], [0, 4]), mpp)).toEqual({ line: true, text: '10 µm' });
    expect(measureRegion(polyline([0, 3], [0, 4]))).toEqual({ line: true, text: '5 px' });
    expect(measureRegion(region(square(0, 4)), mpp)).toEqual({ line: false, text: '64 µm²' });
    expect(measureRegion(region(square(0, 4)))).toEqual({ line: false, text: '16 px²' });
  });

  it('pickMpp reads calibration off a non-[0] entry and squares a single axis', () => {
    const pick = (m: unknown) => pickMpp(m as IImageMetadata[]);
    expect(
      pick([
        { mppX: 0, mppY: 0 },
        { mppX: 0.5, mppY: 0.5 },
      ]),
    ).toEqual({ mppX: 0.5, mppY: 0.5 });
    expect(pick([{ mppX: 0.25 }])).toEqual({ mppX: 0.25, mppY: 0.25 });
    expect(pick([{ mppX: 0, mppY: 0 }])).toEqual({ mppX: undefined, mppY: undefined });
    expect(pick(undefined)).toEqual({ mppX: undefined, mppY: undefined });
  });

  it('regionAreaPx: rectangle, polygon minus holes, multi-polygon sum, else 0', () => {
    expect(regionAreaPx(region(Object.assign(new Rectangle(), { width: -30, height: 40 })))).toBe(1200);
    const donut = square(0, 10);
    donut.holes = [
      [
        [3, 3],
        [7, 3],
        [7, 7],
        [3, 7],
      ],
    ];
    expect(regionAreaPx(region(donut))).toBe(84);
    expect(
      regionAreaPx(region(Object.assign(new MultiPolygon(), { polygons: [square(0, 10), square(20, 5)] }))),
    ).toBe(125);
    expect(regionAreaPx(region(makePolygon([0, 1], [0, 1])))).toBe(0);
    expect(regionAreaPx(region(undefined as unknown as Region['bounds']))).toBe(0);
  });

  it("withSliceScale: a region set's planes give the slice spacing, and the pixel size the image lacks", () => {
    // The image's pixel size, the planes' spacing in its units.
    expect(withSliceScale({ mppX: 0.5, mppY: 0.5 }, { spacing: 4, micronsPerUnit: null })).toEqual({
      mppX: 0.5,
      mppY: 0.5,
      mppZ: 2,
    });
    // The set's µm per unit, for an image without a pixel size.
    expect(withSliceScale({}, { spacing: 3, micronsPerUnit: 0.25 })).toEqual({
      mppX: 0.25,
      mppY: 0.25,
      mppZ: 0.75,
    });
    // The planes, not what an image of one plane says of its own z.
    expect(withSliceScale({ mppX: 1, mppY: 1, mppZ: 9 }, { spacing: 2, micronsPerUnit: 1 })).toEqual({
      mppX: 1,
      mppY: 1,
      mppZ: 2,
    });
    // No unit at all: still voxels.
    expect(formatVolume(10, withSliceScale({}, { spacing: 2, micronsPerUnit: null }))).toBe('10 voxels');
    // No planes: the image's own.
    const own = { mppX: 1, mppY: 1, mppZ: 3 };
    expect(withSliceScale(own, null)).toBe(own);
  });

  it('formatVolume: voxels without a slice spacing, µm³ / mm³ with it, blank when empty', () => {
    expect(formatVolume(0)).toBe('');
    expect(formatVolume(1500, { mppX: 1, mppY: 1 })).toBe('1,500 voxels');
    expect(formatVolume(8, { mppX: 2, mppY: 2, mppZ: 2 })).toBe('64 µm³');
    expect(formatVolume(1e6, { mppX: 10, mppY: 10, mppZ: 10 })).toBe('1 mm³');
    expect(formatVolume(4321, { mppX: 25, mppY: 25, mppZ: 25 })).toBe('0.0675 mm³');
    expect(formatVolume(999, { mppX: 1, mppY: 1, mppZ: 1 })).toBe('999 µm³');
    expect(pickMpp([{ mppX: 25, mppY: 25, mppZ: 50 }] as unknown as IImageMetadata[]).mppZ).toBe(50);
  });

  it('formatArea: px² without calibration, µm² / mm² with it, blank when degenerate', () => {
    expect(formatArea(0)).toBe('');
    expect(formatArea(1200)).toBe(`${(1200).toLocaleString()} px²`);
    expect(formatArea(12.345)).toBe('12.35 px²');
    expect(formatArea(1200, { mppX: 2, mppY: 2 })).toBe(`${(4800).toLocaleString()} µm²`);
    expect(formatArea(4e6, { mppX: 1, mppY: 1 })).toBe('4 mm²');
    expect(formatArea(100, { mppX: 2 })).toBe('100 px²');
  });
});
