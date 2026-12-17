/**
 * Sam2Engine.load: how the ONNX sessions are created. onnxruntime-web 1.26 refuses every
 * SAM 2.1 / µSAM2 vision encoder with graph optimizations on (browser-onnx-tools #5), so the
 * encoder session must be created with them disabled; the other graphs keep the defaults.
 */
jest.mock('onnxruntime-web', () => ({
  InferenceSession: { create: jest.fn(async () => ({ release: jest.fn() })) },
}));
jest.mock('./sam-onnx-core', () => ({
  ...jest.requireActual('./sam-onnx-core'),
  fetchModel: jest.fn(async (url: string) => new TextEncoder().encode(url.endsWith('.json') ? '{}' : url).buffer),
}));

import * as ort from 'onnxruntime-web';
import { Sam2Engine } from './sam2-engine';

describe('Sam2Engine.load', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('creates the vision encoder with graph optimizations disabled, the other graphs as they were', async () => {
    await Sam2Engine.load({
      encoderUrl: 'm/vision_encoder.onnx',
      decoderUrl: 'm/mask_decoder.onnx',
      memoryAttentionUrl: 'm/memory_attention.onnx',
      memoryEncoderUrl: 'm/memory_encoder.onnx',
      bankConstantsUrl: 'm/bank_constants.json',
      autoDecoderUrl: 'm/unisam2_decoder.onnx',
      constantsUrl: 'm/constants.json',
      encoderProviders: ['webgpu', 'wasm'],
      resize: 'longest',
      percentileNormalize: true,
    });
    const calls = (ort.InferenceSession.create as unknown as jest.Mock).mock.calls;
    const options = (name: string) =>
      calls.find(([buf]) => new TextDecoder().decode(buf as ArrayBuffer).includes(name))?.[1];
    expect(options('vision_encoder')).toEqual({
      executionProviders: ['webgpu', 'wasm'],
      graphOptimizationLevel: 'disabled',
    });
    expect(options('mask_decoder')).toEqual({ executionProviders: ['wasm'] });
    expect(options('memory_attention')).toEqual({ executionProviders: ['wasm'] });
    expect(options('unisam2_decoder')).toEqual({ executionProviders: ['webgpu', 'wasm'] });
  });
});
