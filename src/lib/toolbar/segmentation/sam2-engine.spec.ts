/**
 * Sam2Engine.load: how the ONNX sessions are created. onnxruntime-web 1.26 refuses every
 * SAM 2.1 / µSAM2 vision encoder with graph optimizations on (browser-onnx-tools #5), so the
 * encoder session must be created with them disabled; the other graphs keep the defaults.
 * The memory graphs and the multimask decoder run where the encoder does; the single-mask
 * decoder stays on WASM (its GatherElements shader fails on WebGPU). Sam2Graph: a graph that
 * fails on WebGPU is rebuilt on WASM.
 */
jest.mock('onnxruntime-web', () => ({
  InferenceSession: { create: jest.fn(async () => ({ release: jest.fn() })) },
}));
jest.mock('./sam-onnx-core', () => ({
  ...jest.requireActual('./sam-onnx-core'),
  fetchModel: jest.fn(async (url: string) => new TextEncoder().encode(url.endsWith('.json') ? '{}' : url).buffer),
}));

import * as ort from 'onnxruntime-web';
import { Sam2Engine, Sam2GpuOnlyError, Sam2Graph } from './sam2-engine';

describe('Sam2Engine.load', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => {
    jest.restoreAllMocks();
    (ort.InferenceSession.create as unknown as jest.Mock).mockClear();
  });

  const files = {
    encoderUrl: 'm/vision_encoder.onnx',
    decoderUrl: 'm/mask_decoder.onnx',
    singleDecoderUrl: 'm/single_mask_decoder.onnx',
    memoryAttentionUrl: 'm/memory_attention.onnx',
    memoryEncoderUrl: 'm/memory_encoder.onnx',
    bankConstantsUrl: 'm/bank_constants.json',
    autoDecoderUrl: 'm/unisam2_decoder.onnx',
    constantsUrl: 'm/constants.json',
    resize: 'longest' as const,
    percentileNormalize: true,
  };
  const optionsOf = (name: string) =>
    (ort.InferenceSession.create as unknown as jest.Mock).mock.calls.find(([buf]) =>
      new TextDecoder().decode(buf as ArrayBuffer).endsWith(`/${name}.onnx`),
    )?.[1];

  it('runs the encoder unoptimized, the propagation graphs where it runs, the single-mask decoder on WASM', async () => {
    await Sam2Engine.load({ ...files, encoderProviders: ['webgpu', 'wasm'] });
    expect(optionsOf('vision_encoder')).toEqual({
      executionProviders: ['webgpu', 'wasm'],
      graphOptimizationLevel: 'disabled',
    });
    const gpu = { executionProviders: ['webgpu', 'wasm'] };
    expect(optionsOf('mask_decoder')).toEqual(gpu);
    expect(optionsOf('memory_attention')).toEqual(gpu);
    expect(optionsOf('memory_encoder')).toEqual(gpu);
    expect(optionsOf('unisam2_decoder')).toEqual(gpu);
    expect(optionsOf('single_mask_decoder')).toEqual({ executionProviders: ['wasm'] });
  });

  it('runs the propagation graphs on graphProviders when given', async () => {
    await Sam2Engine.load({ ...files, encoderProviders: ['webgpu', 'wasm'], graphProviders: ['wasm'] });
    expect(optionsOf('memory_attention')).toEqual({ executionProviders: ['wasm'] });
    expect(optionsOf('mask_decoder')).toEqual({ executionProviders: ['wasm'] });
    expect(optionsOf('vision_encoder')?.executionProviders).toEqual(['webgpu', 'wasm']);
  });
});

describe('Sam2Graph', () => {
  const create = ort.InferenceSession.create as unknown as jest.Mock;
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => {
    jest.restoreAllMocks();
    create.mockReset();
  });

  function session(run: () => Promise<unknown>) {
    return { run: jest.fn(run), release: jest.fn(), inputNames: ['x'], outputNames: ['y'] };
  }

  it('rebuilds a graph that fails on WebGPU on WASM, and stays there', async () => {
    const gpu = session(async () => {
      throw new Error('[WebGPU] Kernel failed');
    });
    const wasm = session(async () => ({ y: 'ok' }));
    create.mockResolvedValueOnce(gpu).mockResolvedValueOnce(wasm);
    const g = await Sam2Graph.create('head', new ArrayBuffer(4), ['webgpu', 'wasm']);
    expect(g.onGpu).toBe(true);
    await expect(g.run({})).resolves.toEqual({ y: 'ok' });
    expect(create).toHaveBeenLastCalledWith(expect.anything(), { executionProviders: ['wasm'] });
    expect(g.onGpu).toBe(false);
    await g.run({});
    expect(gpu.run).toHaveBeenCalledTimes(1);
    expect(wasm.run).toHaveBeenCalledTimes(2);
  });

  it('refuses a GPU-only run once on WASM, without running it there', async () => {
    const gpu = session(async () => {
      throw new Error('[WebGPU] Kernel failed');
    });
    const wasm = session(async () => ({ y: 'ok' }));
    create.mockResolvedValueOnce(gpu).mockResolvedValueOnce(wasm);
    const g = await Sam2Graph.create('head', new ArrayBuffer(4), ['webgpu', 'wasm']);
    await expect(g.run({}, { gpuOnly: true })).rejects.toBeInstanceOf(Sam2GpuOnlyError);
    await expect(g.run({}, { gpuOnly: true })).rejects.toBeInstanceOf(Sam2GpuOnlyError);
    expect(wasm.run).not.toHaveBeenCalled();
  });

  it("passes a WASM graph's errors through", async () => {
    create.mockResolvedValueOnce(
      session(async () => {
        throw new Error('bad input');
      }),
    );
    const g = await Sam2Graph.create('decoder', new ArrayBuffer(4), ['wasm']);
    await expect(g.run({})).rejects.toThrow('bad input');
    expect(create).toHaveBeenCalledTimes(1);
  });
});
