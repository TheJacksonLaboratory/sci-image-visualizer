import type { IImageInfo } from '../../contracts/image.contract';
import type { ImageRect } from '../segmentation/view-at-scale';
import type { FramePixels } from './stack-frames';

/**
 * Reads an area of a slice of a stack whose slices are image files of their own (a folder
 * of numbered images, `IImageInfo.tiled === false`), at `width` × `height` pixels.
 */
export type SliceFileReader = (z: number, rect: ImageRect, width: number, height: number) => Promise<FramePixels>;

/**
 * The reader of `info`'s slice files, or null when its slices are not files of their own (a
 * single image, or a stack the tile server serves). `fetchBlob` fetches a slice's URL (with the
 * host's auth). Each read decodes only the area asked for, scaled as it decodes.
 */
export function sliceFileReader(
  info: IImageInfo | null | undefined,
  fetchBlob: (url: string) => Promise<Blob>,
): SliceFileReader | null {
  const urls = info?.urls;
  if (!info?.isStack || info.tiled !== false || !urls || urls.length < 2) return null;
  return async (z, rect, width, height) => {
    const url = urls[z];
    if (!url) throw new Error(`Slice ${z + 1} has no image file.`);
    const blob = await fetchBlob(url);
    const bitmap = await createImageBitmap(
      blob,
      Math.round(rect.x),
      Math.round(rect.y),
      Math.max(1, Math.round(rect.width)),
      Math.max(1, Math.round(rect.height)),
      {
        resizeWidth: width,
        resizeHeight: height,
        resizeQuality: 'high',
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      },
    );
    try {
      const canvas = new OffscreenCanvas(width, height);
      const g = canvas.getContext('2d', { willReadFrequently: true });
      if (!g) throw new Error('No 2D canvas to read the slice with.');
      g.drawImage(bitmap, 0, 0);
      return { data: g.getImageData(0, 0, width, height).data, width, height };
    } finally {
      bitmap.close();
    }
  };
}
