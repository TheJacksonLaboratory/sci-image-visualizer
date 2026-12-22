import {
  convertSizes,
  inFramePixels,
  pixelsHint,
  sizeUnitFor,
  sizesFromPixels,
  sizesInPixels,
} from './object-sizes';

describe('object sizes', () => {
  it('are in µm with a pixel size, else in px', () => {
    expect(sizeUnitFor(0.5)).toBe('µm');
    expect(sizeUnitFor(null)).toBe('px');
    expect(sizeUnitFor(0)).toBe('px');
  });

  it('go between µm² / µm and image pixels', () => {
    const um = { minSize: 100, maxSize: 1000, simplify: 1 };
    expect(sizesInPixels(um, 'µm', 0.5)).toEqual({ minArea: 400, maxArea: 4000, tolerance: 2 });
    expect(sizesInPixels(um, 'px', 0.5)).toEqual({ minArea: 100, maxArea: 1000, tolerance: 1 });
    expect(sizesFromPixels({ minArea: 400, maxArea: 0, tolerance: 2 }, 'µm', 0.5)).toEqual({
      minSize: 100,
      maxSize: 0,
      simplify: 1,
    });
    expect(sizesInPixels({ minSize: -1, maxSize: NaN, simplify: 0 }, 'µm', 0.5)).toEqual({
      minArea: 0,
      maxArea: 0,
      tolerance: 0,
    });
  });

  it('convert when the unit changes, to three significant digits', () => {
    expect(convertSizes({ minSize: 50, maxSize: 0, simplify: 0.5 }, 'px', 'µm', 0.3)).toEqual({
      minSize: 4.5,
      maxSize: 0,
      simplify: 0.15,
    });
    expect(convertSizes({ minSize: 4.5, maxSize: 0, simplify: 0.15 }, 'µm', 'px', 0.3)).toEqual({
      minSize: 50,
      maxSize: 0,
      simplify: 0.5,
    });
  });

  it('become frame pixels at the scale the view is read', () => {
    expect(inFramePixels({ minArea: 400, maxArea: 4000, tolerance: 2 }, 2)).toEqual({
      minSize: 100,
      maxSize: 1000,
      epsilon: 1,
    });
    // Not rounded: a positive size never becomes 0 (off), and 0 stays off.
    expect(inFramePixels({ minArea: 1, maxArea: 0, tolerance: 0 }, 4)).toEqual({
      minSize: 1 / 16,
      maxSize: 0,
      epsilon: undefined,
    });
  });

  it('keep exactly the objects whose image area is in range (no rounding past the limits)', () => {
    // At scale 2 a 100-pixel object covers 400 image pixels.
    const object = 100;
    const keeps = (minArea: number, maxArea: number) => {
      const { minSize, maxSize } = inFramePixels({ minArea, maxArea, tolerance: 0 }, 2);
      return object >= minSize && (maxSize <= 0 || object <= maxSize);
    };
    expect(keeps(400, 400)).toBe(true);
    expect(keeps(401, 0)).toBe(false);
    expect(keeps(0, 399)).toBe(false);
    // A positive maximum under one frame pixel drops everything; 0 is no maximum.
    expect(inFramePixels({ minArea: 0, maxArea: 1, tolerance: 0 }, 2).maxSize).toBe(0.25);
    expect(keeps(0, 0)).toBe(true);
  });

  it('show their pixels when entered in µm', () => {
    expect(pixelsHint(208.3, 'µm', 0.48)).toBe('= 208 px at 0.48 µm/px');
    expect(pixelsHint(2, 'µm', 0.48)).toBe('= 2 px at 0.48 µm/px');
    expect(pixelsHint(2, 'px', null)).toBe('');
    expect(pixelsHint(0, 'µm', 0.48)).toBe('');
  });
});
