/**
 * Sam2Engine.load: how the ONNX sessions are created. onnxruntime-web 1.26 refuses every
 * SAM 2.1 / µSAM2 vision encoder with graph optimizations on (browser-onnx-tools #5), so the
 * encoder session must be created with them disabled; the other graphs keep the defaults.
 * The memory graphs and the multimask decoder run where the encoder does; the single-mask
 * decoder stays on WASM (its GatherElements shader fails on WebGPU). Sam2Graph: a graph that
 * fails on WebGPU is rebuilt on WASM, unless the run was GPU-only.
 */
jest.mock('onnxruntime-web', () => ({
  InferenceSession: { create: jest.fn(async () => ({ release: jest.fn() })) },
}));
jest.mock('./sam-onnx-core', () => ({
  ...jest.requireActual('./sam-onnx-core'),
  fetchModel: jest.fn(async (url: string) => new TextEncoder().encode(url.endsWith('.json') ? '{}' : url).buffer),
}));

import * as ort from 'onnxruntime-web';
import { Sam2Engine, Sam2GpuOnlyError, Sam2Graph, headPeakBytes } from './sam2-engine';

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
      logSeverityLevel: 3, // errors only: no note about CPU nodes per session
    });
    const gpu = { executionProviders: ['webgpu', 'wasm'], logSeverityLevel: 3 };
    expect(optionsOf('mask_decoder')).toEqual(gpu);
    expect(optionsOf('memory_attention')).toEqual(gpu);
    expect(optionsOf('memory_encoder')).toEqual(gpu);
    expect(optionsOf('unisam2_decoder')).toEqual(gpu);
    expect(optionsOf('single_mask_decoder')).toEqual({ executionProviders: ['wasm'], logSeverityLevel: 3 });
  });

  it('runs the propagation graphs on graphProviders when given', async () => {
    await Sam2Engine.load({ ...files, encoderProviders: ['webgpu', 'wasm'], graphProviders: ['wasm'] });
    expect(optionsOf('memory_attention')).toEqual({ executionProviders: ['wasm'], logSeverityLevel: 3 });
    expect(optionsOf('mask_decoder')).toEqual({ executionProviders: ['wasm'], logSeverityLevel: 3 });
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
    expect(create).toHaveBeenLastCalledWith(expect.anything(), {
      executionProviders: ['wasm'],
      logSeverityLevel: 3,
    });
    expect(g.onGpu).toBe(false);
    await g.run({});
    expect(gpu.run).toHaveBeenCalledTimes(1);
    expect(wasm.run).toHaveBeenCalledTimes(2);
  });

  it('keeps the graph on the GPU when a GPU-only run fails there', async () => {
    let calls = 0;
    const gpu = session(async () => {
      if (calls++ === 0) throw new Error('[WebGPU] out of memory');
      return { y: 'gpu' };
    });
    create.mockResolvedValueOnce(gpu);
    const g = await Sam2Graph.create('head', new ArrayBuffer(4), ['webgpu', 'wasm']);
    const err = await g.run({}, { gpuOnly: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Sam2GpuOnlyError);
    expect((err as Sam2GpuOnlyError).reason).toEqual(new Error('[WebGPU] out of memory'));
    expect(g.onGpu).toBe(true);
    await expect(g.run({})).resolves.toEqual({ y: 'gpu' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('refuses a GPU-only run once on WASM, without running it there', async () => {
    const gpu = session(async () => {
      throw new Error('[WebGPU] Kernel failed');
    });
    const wasm = session(async () => ({ y: 'ok' }));
    create.mockResolvedValueOnce(gpu).mockResolvedValueOnce(wasm);
    const g = await Sam2Graph.create('head', new ArrayBuffer(4), ['webgpu', 'wasm']);
    await g.run({});
    expect(g.onGpu).toBe(false);
    await expect(g.run({}, { gpuOnly: true })).rejects.toBeInstanceOf(Sam2GpuOnlyError);
    expect(wasm.run).toHaveBeenCalledTimes(1);
  });

  describe('with a run larger than the GPU holds', () => {
    const env = ort as unknown as { env?: unknown };
    const setLimits = (limits: object | null) => {
      env.env = { webgpu: { device: Promise.resolve(limits ? { limits } : {}) } };
    };
    afterEach(() => delete env.env);

    it('refuses a GPU-only run without running it, and stays on the GPU', async () => {
      setLimits({ maxStorageBufferBindingSize: 2 ** 30, maxBufferSize: 2 ** 32 });
      const gpu = session(async () => ({ y: 'gpu' }));
      create.mockResolvedValueOnce(gpu);
      const g = await Sam2Graph.create('head', new ArrayBuffer(4), ['webgpu', 'wasm']);
      await expect(g.run({}, { gpuOnly: true, peakBytes: 2 ** 30 + 1 })).rejects.toBeInstanceOf(Sam2GpuOnlyError);
      expect(gpu.run).not.toHaveBeenCalled();
      expect(g.onGpu).toBe(true);
      await expect(g.run({}, { gpuOnly: true, peakBytes: 2 ** 30 })).resolves.toEqual({ y: 'gpu' });
    });

    it('runs any other run on WASM', async () => {
      setLimits({ maxStorageBufferBindingSize: 2 ** 28 });
      const gpu = session(async () => ({ y: 'gpu' }));
      const wasm = session(async () => ({ y: 'wasm' }));
      create.mockResolvedValueOnce(gpu).mockResolvedValueOnce(wasm);
      const g = await Sam2Graph.create('head', new ArrayBuffer(4), ['webgpu', 'wasm']);
      await expect(g.run({}, { peakBytes: 2 ** 29 })).resolves.toEqual({ y: 'wasm' });
      expect(gpu.run).not.toHaveBeenCalled();
      expect(g.onGpu).toBe(false);
    });

    it('treats 2 GiB as the limit even where the device allows more', async () => {
      setLimits({ maxStorageBufferBindingSize: 2 ** 32, maxBufferSize: 2 ** 32 });
      create.mockResolvedValueOnce(session(async () => ({ y: 'gpu' })));
      const g = await Sam2Graph.create('head', new ArrayBuffer(4), ['webgpu', 'wasm']);
      await expect(g.run({}, { gpuOnly: true, peakBytes: 2 ** 31 })).rejects.toBeInstanceOf(Sam2GpuOnlyError);
    });

    it('fits a full z-block of the head (8 slices) under 2 GiB', () => {
      expect(headPeakBytes(8)).toBeLessThan(1.3 * 2 ** 30);
      expect(headPeakBytes(1)).toBeLessThan(0.4 * 2 ** 30);
    });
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
