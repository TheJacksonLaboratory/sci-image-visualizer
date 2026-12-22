/**
 * The Cell Segmentation dialog's object sizes and outline simplification: entered in µm (µm²
 * for the sizes, which are areas) when the image reports its pixel size, else in full-resolution
 * image pixels, as Cellpose-SAM's cell diameter. A run reads the view at its own scale, so they
 * reach the models and the outlines in the pixels of the frame read ({@link inFramePixels}),
 * whatever the zoom.
 */

export type SizeUnit = 'µm' | 'px';

/** The sizes as entered, in their {@link SizeUnit}; 0 is off (no maximum, outlines as traced). */
export interface ObjectSizes {
  /** Objects smaller than this area are dropped. */
  minSize: number;
  /** Objects larger than this area are dropped; 0 keeps them all. */
  maxSize: number;
  /** Outline simplification: no point of an outline moves more than this; 0 traces them closely. */
  simplify: number;
}

/** {@link ObjectSizes} in full-resolution image pixels: areas in pixels, the tolerance a length. */
export interface ImageSizes {
  minArea: number;
  maxArea: number;
  tolerance: number;
}

/** The unit the sizes are entered in: µm when the image reports its pixel size, else px. */
export function sizeUnitFor(micronsPerPixel: number | null): SizeUnit {
  return micronsPerPixel && micronsPerPixel > 0 ? 'µm' : 'px';
}

/** The sizes from image pixels to `unit`, to three significant digits. */
export function sizesFromPixels(px: ImageSizes, unit: SizeUnit, micronsPerPixel: number | null): ObjectSizes {
  const m = unit === 'µm' && micronsPerPixel ? micronsPerPixel : 1;
  const round = (v: number) => (v > 0 ? Number(v.toPrecision(3)) : 0);
  return {
    minSize: round(px.minArea * m * m),
    maxSize: round(px.maxArea * m * m),
    simplify: round(px.tolerance * m),
  };
}

/** The sizes as entered, in image pixels. */
export function sizesInPixels(sizes: ObjectSizes, unit: SizeUnit, micronsPerPixel: number | null): ImageSizes {
  const m = unit === 'µm' && micronsPerPixel ? micronsPerPixel : 1;
  const pos = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  return {
    minArea: pos(sizes.minSize) / (m * m),
    maxArea: pos(sizes.maxSize) / (m * m),
    tolerance: pos(sizes.simplify) / m,
  };
}

/** The sizes from one unit to the other (an image whose pixel size appeared or went away). */
export function convertSizes(
  sizes: ObjectSizes,
  from: SizeUnit,
  to: SizeUnit,
  micronsPerPixel: number | null,
): ObjectSizes {
  if (from === to) return sizes;
  return sizesFromPixels(sizesInPixels(sizes, from, micronsPerPixel), to, micronsPerPixel);
}

/**
 * Image-pixel sizes in the pixels of a frame read `scale` image pixels per frame pixel (a view
 * read at half resolution: 2): `minSize` / `maxSize` areas in frame pixels, `epsilon` a
 * distance. The areas are not rounded: objects are whole pixel counts compared with `>=` and
 * `<=`, so a fraction keeps exactly the objects whose image area is in range (rounding would
 * let a 401 px² minimum and a 399 px² maximum both admit a 100-pixel object at scale 2). A
 * positive maximum under one frame pixel therefore drops every object, while 0 means none.
 * `undefined` for an `epsilon` that is off.
 */
export function inFramePixels(
  px: ImageSizes,
  scale: number,
): { minSize: number; maxSize: number; epsilon: number | undefined } {
  const s = scale > 0 && Number.isFinite(scale) ? scale : 1;
  const area = (a: number) => (a > 0 ? a / (s * s) : 0);
  return {
    minSize: area(px.minArea),
    maxSize: area(px.maxArea),
    epsilon: px.tolerance > 0 ? px.tolerance / s : undefined,
  };
}

/** A size for display: `= 400 px at 0.50 µm/px`, or empty when it is off or entered in px. */
export function pixelsHint(imagePixels: number, unit: SizeUnit, micronsPerPixel: number | null): string {
  if (unit !== 'µm' || !micronsPerPixel || imagePixels <= 0) return '';
  const px = imagePixels < 10 ? Number(imagePixels.toPrecision(2)) : Math.round(imagePixels);
  const per = micronsPerPixel >= 1 ? micronsPerPixel.toFixed(2) : micronsPerPixel.toPrecision(2);
  return `= ${px} px at ${per} µm/px`;
}
