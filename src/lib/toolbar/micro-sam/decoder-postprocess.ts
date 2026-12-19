import type { SamDecoderSegmentParams } from '../../contracts/sam.contract';
import { gaussianSmooth, labelComponents, removeSmall, watershed } from './unisam2-postprocess';

/**
 * micro-sam's automatic segmentation with its instance decoder, ported from
 * `InstanceSegmentationWithDecoder.generate` and torch_em's
 * `watershed_from_center_and_boundary_distances`: the decoder's three predictions, smoothed,
 * give seeds where a pixel is near an object's centre and away from its boundary, and the
 * seeds grow over the boundary distances inside the foreground, so touching objects split
 * where their boundaries meet.
 */

/** The instance decoder's predictions for one image, each `width × height`. */
export interface DecoderMaps {
  /** Foreground probability. */
  foreground: Float32Array;
  /** Distance to the object's centre (small at the centre). */
  centerDistances: Float32Array;
  /** Distance to the object's boundary (small away from it). */
  boundaryDistances: Float32Array;
  width: number;
  height: number;
}

/** The instances of `maps` as a label image (0 = background, ids from 1). */
export function decoderInstanceSegmentation(maps: DecoderMaps, p: SamDecoderSegmentParams): Uint32Array {
  const shape: [number, number, number] = [1, maps.height, maps.width];
  const smoothed = (plane: Float32Array, sigma: number): Float32Array => {
    const out = plane.slice();
    gaussianSmooth(out, shape, sigma);
    return out;
  };
  const fg = smoothed(maps.foreground, p.foregroundSmoothing);
  const center = smoothed(maps.centerDistances, p.distanceSmoothing);
  const boundary = smoothed(maps.boundaryDistances, p.distanceSmoothing);
  const n = fg.length;
  const mask = new Uint8Array(n);
  const seeds = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!(fg[i] > p.foregroundThreshold)) continue;
    mask[i] = 1;
    if (center[i] < p.centerDistanceThreshold && boundary[i] < p.boundaryDistanceThreshold) seeds[i] = 1;
  }
  // torch_em labels the seeds with axis-aligned neighbours, and floods over the boundary distances.
  const markers = labelComponents(seeds, shape, 'axis');
  const labels = watershed(boundary, markers, mask, shape);
  return p.minSize > 0 ? removeSmall(labels, p.minSize) : labels;
}
