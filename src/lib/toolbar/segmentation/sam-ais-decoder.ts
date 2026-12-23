import * as ort from 'onnxruntime-web';

import type { SamDecoderSegmentParams } from '../../contracts/sam.contract';
import { decoderInstanceSegmentation } from '../micro-sam/decoder-postprocess';
import { ORT_SESSION_LOG } from './ort-runtime-config';
import { fetchModel, sam1FeatureMap, type CoreEmbedding } from './sam-onnx-core';
import { planeToImage } from './sam2-onnx-core';

/**
 * micro-sam's instance decoder ({@link SamModelDef.aisDecoderUrl}) on a SAM1 embedding: the
 * decoder's three predictions over the model's input square, cropped to the image and resized
 * to it as micro-sam's `postprocess_masks` does, then micro-sam's seeded watershed
 * ({@link decoderInstanceSegmentation}). Shared by the SAM worker and the in-page session.
 */

/** Yields between the steps of a call; throws once it is cancelled. */
export type AisCheckpoint = () => Promise<void>;

/** The instance decoder of the loaded model: downloaded and opened on first use, once. */
export class AisDecoderLoader {
  private session: Promise<ort.InferenceSession> | null = null;

  constructor(
    private readonly url: string,
    private readonly revision: string | undefined,
    private readonly providers: string[],
  ) {}

  get(onProgress?: (fraction: number) => void): Promise<ort.InferenceSession> {
    if (!this.session) {
      this.session = fetchModel(this.url, onProgress, this.revision)
        .then((buf) =>
          ort.InferenceSession.create(buf, { executionProviders: this.providers, ...ORT_SESSION_LOG }),
        )
        .catch((err) => {
          this.session = null; // a failed download is tried again next time
          throw err;
        });
    }
    return this.session;
  }
}

/** Every object of an encoded image, labelled at the image's size. */
export async function segmentWithAisDecoder(
  decoder: ort.InferenceSession,
  e: CoreEmbedding,
  inputSize: number,
  params: SamDecoderSegmentParams,
  checkpoint: AisCheckpoint,
): Promise<{ labels: Uint32Array; width: number; height: number }> {
  const out = await decoder.run({ [decoder.inputNames[0]]: new ort.Tensor('float32', e.data, e.dims) });
  const pred = out[decoder.outputNames[0]];
  const size = (pred.dims as number[])[3];
  const data = pred.data as Float32Array;
  await checkpoint();
  const geometry = { ...sam1FeatureMap(e, inputSize).geometry, size };
  const plane = size * size;
  const map = (k: number) => planeToImage(data.subarray(k * plane, (k + 1) * plane), geometry);
  const labels = decoderInstanceSegmentation(
    {
      foreground: map(0),
      centerDistances: map(1),
      boundaryDistances: map(2),
      width: e.imageWidth,
      height: e.imageHeight,
    },
    params,
  );
  return { labels, width: e.imageWidth, height: e.imageHeight };
}
