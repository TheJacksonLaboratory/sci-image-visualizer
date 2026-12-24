import { LruCache } from 'napari-js';
import * as ort from 'onnxruntime-web';

import type { SamAutoSegmentParams, SamPrompt } from '../../contracts/sam.contract';
import { flowInstanceSegmentationAsync } from '../micro-sam/unisam2-postprocess';
import { ORT_SESSION_LOG } from './ort-runtime-config';
import { fetchModel, type CoreMask } from './sam-onnx-core';
import {
  PercentileBounds,
  Sam2DecoderOutput,
  Sam2Features,
  Sam2Geometry,
  Sam2LoadRequest,
  Sam2ResizeMode,
  Tensor32,
  addChannelVector,
  buildSam2Prompt,
  logitsToImageMask,
  percentileBounds,
  planeToImage,
  preprocessSam2,
  sam2Geometry,
} from './sam2-onnx-core';
import {
  Sam2Constants,
  Sam2FrameMask,
  Sam2Graphs,
  Sam2MemoryParams,
  Sam2Tracker,
  parseBankConstants,
  validateSam2Params,
} from './sam2-tracker';

/**
 * The SAM2-family inference engine (micro-sam2, SAM 2.1): its ONNX graphs on
 * onnxruntime-web, behind the operations the SAM tools need — encode an image,
 * decode a prompt on it, propagate prompts through a stack, segment automatically
 * with the UniSAM2 head, and hand out the image features for the classifiers.
 * DOM-free: the SAM Web Worker hosts it for WebGPU models and `OnnxSamSession`
 * in-process for small WASM ones, so the two paths share every line of inference.
 * Graph I/O, preprocessing and the bank follow browser-onnx-tools' ONNX contract.
 */

/** The image features of an encoded image, for the classifiers. */
export interface Sam2FeatureMap {
  /** `(1, C, H, W)`: the 2-D embedding, `feats2 + no_memory_embedding` (256 × 64 × 64). */
  features: Tensor32;
  geometry: Sam2Geometry;
}

/** Most voxels a 3-D automatic segmentation holds (its flow fields are 16 bytes a voxel). */
export const MAX_AUTO_VOLUME_VOXELS = 24_000_000;
/** UniSAM2 z-blocks: slices kept per run, and the context on either side (micro-sam's). */
const AUTO_BLOCK = 4;
const AUTO_HALO = 2;

/**
 * The largest tensor of a UniSAM2 head run on `z` slices: 32 channels of `(z + 2)` padded
 * 1026² slices (browser-onnx-tools' WebGPU export keeps every other tensor smaller).
 * 1.25 GiB for a full block of 8 slices.
 */
export function headPeakBytes(z: number): number {
  return 4 * 32 * (z + 2) * 1026 * 1026;
}

/**
 * onnxruntime-web 1.26's WebGPU EP returns garbage, without an error, once a tensor passes
 * 2 GiB, even where the adapter allows 4 GB buffers (Apple M1 Max, Chrome).
 */
const WEBGPU_TENSOR_CAP = 2 ** 31 - 1;

/** The largest tensor the WebGPU device runs correctly: its buffer limits, at most 2 GiB. */
async function gpuTensorLimit(): Promise<number> {
  try {
    const device = (await ort.env.webgpu.device) as unknown as {
      limits?: { maxStorageBufferBindingSize?: number; maxBufferSize?: number };
    };
    const l = device?.limits;
    return Math.min(WEBGPU_TENSOR_CAP, l?.maxStorageBufferBindingSize ?? Infinity, l?.maxBufferSize ?? Infinity);
  } catch {
    return WEBGPU_TENSOR_CAP;
  }
}

interface TrackState {
  tracker: Sam2Tracker;
  bounds: PercentileBounds | null;
  boundsSet: boolean;
}

interface VolumeState {
  depth: number;
  width: number;
  height: number;
  bounds: PercentileBounds | null;
  /** Raw feats2 of the slices still needed by a block, by z. */
  feats: Map<number, Tensor32>;
  geometry: Sam2Geometry | null;
  added: number;
  nextBlock: number;
  fg: Float32Array;
  dz: Float32Array;
  dy: Float32Array;
  dx: Float32Array;
}

/** Fetch a small JSON file through the model cache. */
async function fetchJson<T>(url: string, revision?: string): Promise<T> {
  const buf = await fetchModel(url, undefined, revision);
  return JSON.parse(new TextDecoder().decode(buf)) as T;
}

/** The mask decoder's IoU output holds one score or the multimask's three: take the best. */
function bestIou(t: ort.Tensor | undefined): number {
  if (!t) return 1;
  const d = t.data as Float32Array;
  let best = -Infinity;
  for (let i = 0; i < d.length; i++) if (d[i] > best) best = d[i];
  return Number.isFinite(best) ? best : 1;
}

const toOrt = (t: Tensor32): ort.Tensor => new ort.Tensor('float32', t.data, t.dims);
const fromOrt = (t: ort.Tensor): Tensor32 => ({ data: t.data as Float32Array, dims: t.dims.slice() as number[] });

export type { Sam2LoadRequest };

interface Sessions {
  encoder: ort.InferenceSession;
  decoder: Sam2Graph;
  decoderSingle: Sam2Graph | null;
  memAttention: Sam2Graph;
  memEncoder: Sam2Graph;
  auto: Sam2Graph | null;
}

/**
 * Awaited between the steps of a long call (graph runs, post-processing phases): it
 * yields, so the worker can take a cancel, and throws an `AbortError` once the call is
 * cancelled. The default only yields.
 */
export type Sam2Checkpoint = () => Promise<void>;

const noCheckpoint: Sam2Checkpoint = () => Promise.resolve();

/** A graph whose run fails on the GPU, and which would not fit in WASM's memory. */
export class Sam2GpuOnlyError extends Error {
  /** `reason`: the GPU's own error, when the run failed there. */
  constructor(
    message: string,
    readonly reason?: unknown,
  ) {
    super(message);
  }
}

/**
 * One ONNX graph on its execution providers. When a run fails on WebGPU (a kernel the
 * WebGPU EP lacks or gets wrong), the graph is rebuilt on WASM and the run repeated
 * there; it stays on WASM from then on. A GPU-only run that fails leaves the graph on
 * the GPU: its input may just have been too large for the GPU's memory.
 */
export class Sam2Graph {
  private bytes: ArrayBuffer | null;

  private constructor(
    readonly name: string,
    private session: ort.InferenceSession,
    bytes: ArrayBuffer,
    private readonly gpu: boolean,
  ) {
    this.bytes = gpu ? bytes : null;
  }

  static async create(name: string, bytes: ArrayBuffer, providers: string[]): Promise<Sam2Graph> {
    const session = await ort.InferenceSession.create(bytes, {
      executionProviders: providers,
      ...ORT_SESSION_LOG,
    });
    return new Sam2Graph(name, session, bytes, providers.includes('webgpu'));
  }

  /** Whether the graph runs on the GPU (false once it fell back to WASM). */
  get onGpu(): boolean {
    return this.bytes !== null;
  }

  get inputNames(): readonly string[] {
    return this.session.inputNames;
  }

  get outputNames(): readonly string[] {
    return this.session.outputNames;
  }

  /**
   * Run it; `gpuOnly`: throw {@link Sam2GpuOnlyError} instead of falling back to WASM.
   * `peakBytes`: the run's largest tensor. A GPU whose buffers cannot hold it would return
   * garbage, so the run is treated as failing there (GPU-only: refused; otherwise on WASM).
   */
  async run(
    feeds: ort.InferenceSession.FeedsType,
    opts: { gpuOnly?: boolean; peakBytes?: number } = {},
  ): Promise<ort.InferenceSession.ReturnType> {
    if (!this.onGpu && opts.gpuOnly) throw new Sam2GpuOnlyError(`${this.name} does not run on the GPU here.`);
    if (this.onGpu && opts.peakBytes && opts.peakBytes > (await gpuTensorLimit())) {
      const gb = (opts.peakBytes / 2 ** 30).toFixed(2);
      if (opts.gpuOnly)
        throw new Sam2GpuOnlyError(`${this.name} needs ${gb} GiB GPU buffers, more than this GPU has.`);
      console.warn(`[SIV] ${this.name} needs ${gb} GiB GPU buffers, more than this GPU has; it runs on WASM.`);
      await this.toWasm();
      return this.session.run(feeds);
    }
    try {
      return await this.session.run(feeds);
    } catch (err) {
      if (!this.onGpu || !this.gpu) throw err;
      if (opts.gpuOnly) {
        console.warn(`[SIV] ${this.name} failed on WebGPU.`, err);
        throw new Sam2GpuOnlyError(`${this.name} failed on the GPU.`, err);
      }
      console.warn(`[SIV] ${this.name} failed on WebGPU; it runs on WASM from now on.`, err);
      await this.toWasm();
      return this.session.run(feeds);
    }
  }

  private async toWasm(): Promise<void> {
    const bytes = this.bytes as ArrayBuffer;
    this.bytes = null;
    void this.session.release?.();
    this.session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], ...ORT_SESSION_LOG });
  }

  release(): void {
    void this.session.release?.();
    this.bytes = null;
  }
}

export class Sam2Engine implements Sam2Graphs {
  private nextToken = 1;
  private nextTrack = 1;
  private nextVolume = 1;
  private readonly images = new LruCache<Sam2Features, number>(3);
  private readonly tracks = new Map<number, TrackState>();
  private readonly volumes = new Map<number, VolumeState>();

  private constructor(
    private readonly s: Sessions,
    readonly constants: Sam2Constants,
    /** Null when the model ships no bank constants: 2-D still decodes (without the
     *  no-memory embedding), propagation does not. */
    readonly params: Sam2MemoryParams | null,
    private readonly resize: Sam2ResizeMode,
    private readonly percentile: boolean,
  ) {}

  /** Whether the model has the automatic-segmentation head. */
  get hasAutoHead(): boolean {
    return !!this.s.auto;
  }

  /** Download (or read from cache) and build the sessions. */
  static async load(req: Sam2LoadRequest, onProgress?: (f: number) => void): Promise<Sam2Engine> {
    type Pre = { resize?: string; normalize?: string; image?: string };
    const constants = await fetchJson<Sam2Constants & { preprocess?: Pre; preprocessing?: Pre }>(
      req.constantsUrl,
      req.revision,
    );
    let params: Sam2MemoryParams | null = null;
    try {
      params = parseBankConstants(await fetchJson<unknown>(req.bankConstantsUrl, req.revision));
      validateSam2Params(constants, params);
    } catch (err) {
      params = null;
      console.warn('[SIV] SAM2 bank_constants.json unavailable; stack propagation is disabled.', err);
    }
    const pre = constants.preprocessing ?? constants.preprocess;
    const resize: Sam2ResizeMode = pre?.resize === 'square' || pre?.resize === 'longest' ? pre.resize : req.resize;
    const norm = pre?.normalize ?? pre?.image;
    const percentile = typeof norm === 'string' ? norm.startsWith('percentile') : req.percentileNormalize;

    // The vision encoder is most of the download: it alone drives the progress bar.
    const encBuf = await fetchModel(req.encoderUrl, (f) => onProgress?.(f * 0.85), req.revision);
    const optional = (url?: string) =>
      url
        ? fetchModel(url, undefined, req.revision).catch((err) => {
            console.warn(`[SIV] optional SAM2 graph unavailable: ${url}`, err);
            return null;
          })
        : Promise.resolve(null);
    const [decBuf, attBuf, memBuf, singleBuf, autoBuf] = await Promise.all([
      fetchModel(req.decoderUrl, undefined, req.revision),
      fetchModel(req.memoryAttentionUrl, undefined, req.revision),
      fetchModel(req.memoryEncoderUrl, undefined, req.revision),
      optional(req.singleDecoderUrl),
      optional(req.autoDecoderUrl),
    ]);
    onProgress?.(0.9);
    // The propagation graphs and the multimask decoder run where the encoder runs (WebGPU
    // when there is one, 15-20x faster than single-threaded WASM), unless the model says
    // otherwise. mask_decoder_single stays on WASM: its GatherElements shader fails to
    // compile on onnxruntime-web 1.26's WebGPU EP (5-D indices) and then returns garbage
    // without an error. The head tries the GPU and falls back (see Sam2Graph).
    const gpu = req.graphProviders ?? req.encoderProviders;
    const s: Sessions = {
      // onnxruntime-web 1.26 refuses every SAM 2.1 / µSAM2 vision encoder (any precision) with graph
      // optimizations on: "[ShapeInferenceError] Can't merge shape info … Inferred=4 Declared=5".
      // With them off it loads and matches Python (browser-onnx-tools #5); the other graphs are fine.
      encoder: await ort.InferenceSession.create(encBuf, {
        executionProviders: req.encoderProviders,
        graphOptimizationLevel: 'disabled',
        ...ORT_SESSION_LOG,
      }),
      decoder: await Sam2Graph.create('mask_decoder', decBuf, gpu),
      decoderSingle: singleBuf ? await Sam2Graph.create('mask_decoder_single', singleBuf, ['wasm']) : null,
      memAttention: await Sam2Graph.create('memory_attention', attBuf, gpu),
      memEncoder: await Sam2Graph.create('memory_encoder', memBuf, gpu),
      // The head upsamples to 1024² × 5 channels: the encoder's providers (WebGPU when there).
      auto: autoBuf ? await Sam2Graph.create('unisam2_decoder', autoBuf, req.encoderProviders) : null,
    };
    onProgress?.(1);
    return new Sam2Engine(s, constants, params, resize, percentile);
  }

  release(): void {
    for (const x of Object.values(this.s)) (x as { release?: () => unknown } | null)?.release?.();
    this.images.clear();
    this.tracks.clear();
    this.volumes.clear();
  }

  private geometryOf(width: number, height: number): Sam2Geometry {
    return sam2Geometry(width, height, this.constants.image_size, this.resize);
  }

  /** feats2 + no_memory_embedding (as is, when the model has no bank constants). */
  private withNoMemory(feats2: Tensor32): Tensor32 {
    return this.params ? addChannelVector(feats2, this.params.no_memory_embedding) : feats2;
  }

  // ── single images ────────────────────────────────────────────────────────

  /**
   * Encode an RGBA image (2-D preprocessing); returns a token for the other calls. `bounds`:
   * a percentile-normalising model's bounds for this image instead of its own (a tile of a
   * larger image normalised as the whole).
   */
  async embed(
    data: Uint8ClampedArray,
    width: number,
    height: number,
    bounds?: PercentileBounds | null,
  ): Promise<{ token: number; geometry: Sam2Geometry }> {
    const geometry = this.geometryOf(width, height);
    bounds = this.percentile ? (bounds ?? percentileBounds(data, width, height)) : null;
    const feats = await this.encode(preprocessSam2(data, geometry, bounds, this.percentile), geometry);
    const token = this.nextToken++;
    this.images.set(token, feats);
    return { token, geometry };
  }

  private image(token: number): Sam2Features {
    const feats = this.images.get(token);
    if (!feats) throw new Error('SAM embedding expired; re-encode the image.');
    return feats;
  }

  /** Decode one prompt on an encoded image: no memory, single-mask output (as micro-sam 2-D). */
  async decodePrompt(token: number, prompt: SamPrompt): Promise<CoreMask> {
    const feats = this.image(token);
    const p = buildSam2Prompt(prompt, feats.geometry);
    const out = await this.decode(
      [feats.feats[0], feats.feats[1], this.withNoMemory(feats.feats[2])],
      p.points,
      p.labels,
      p.numPoints,
      true,
    );
    const g = feats.geometry;
    return {
      mask: logitsToImageMask(out.highResMasks.data, g),
      width: g.imageWidth,
      height: g.imageHeight,
      iou: out.iou,
    };
  }

  /** The 2-D embedding of an encoded image (for the pixel and object classifiers). */
  featureMap(token: number): Sam2FeatureMap {
    const feats = this.image(token);
    return { features: this.withNoMemory(feats.feats[2]), geometry: feats.geometry };
  }

  // ── automatic segmentation (UniSAM2) ─────────────────────────────────────

  private autoHead(): Sam2Graph {
    if (!this.s.auto) throw new Error('This model has no automatic-segmentation head.');
    return this.s.auto;
  }

  /** Run the head on `slices` raw-or-embedded feats2 → prediction `[1, 5, Z, S, S]`. */
  private async runHead(
    slices: Tensor32[],
    opts: { gpuOnly?: boolean } = {},
  ): Promise<{ data: Float32Array; z: number; size: number }> {
    const head = this.autoHead();
    const [, c, h, w] = slices[0].dims;
    const z = slices.length;
    const input = new Float32Array(c * z * h * w);
    const hw = h * w;
    // (1, C, Z, H, W): channel-major, then slice.
    slices.forEach((t, k) => {
      for (let ch = 0; ch < c; ch++) input.set(t.data.subarray(ch * hw, (ch + 1) * hw), (ch * z + k) * hw);
    });
    const out = await head.run(
      { [head.inputNames[0]]: new ort.Tensor('float32', input, [1, c, z, h, w]) },
      { ...opts, peakBytes: headPeakBytes(z) },
    );
    const pred = out['prediction'] ?? out[head.outputNames[0]];
    return { data: pred.data as Float32Array, z, size: (pred.dims as number[])[3] };
  }

  /** One channel/slice plane of a head prediction, on the image grid. */
  private predPlane(
    pred: { data: Float32Array; z: number; size: number },
    ch: number,
    zl: number,
    g: Sam2Geometry,
  ): Float32Array {
    const plane = pred.size * pred.size;
    const off = (ch * pred.z + zl) * plane;
    return planeToImage(pred.data.subarray(off, off + plane), g);
  }

  /** Automatic 2-D instance segmentation of an encoded image (feats2 + no-memory embedding, Z = 1). */
  async autoSegment2d(
    token: number,
    params: SamAutoSegmentParams,
    checkpoint: Sam2Checkpoint = noCheckpoint,
  ): Promise<{ labels: Uint32Array; width: number; height: number }> {
    const feats = this.image(token);
    const g = feats.geometry;
    const pred = await this.runHead([this.withNoMemory(feats.feats[2])]);
    await checkpoint();
    const fg = this.predPlane(pred, 0, 0, g);
    const dy = this.predPlane(pred, 2, 0, g);
    const dx = this.predPlane(pred, 3, 0, g);
    const labels = await flowInstanceSegmentationAsync(
      { shape: [1, g.imageHeight, g.imageWidth], foreground: fg, distances: [dy, dx] },
      params,
      checkpoint,
    );
    return { labels, width: g.imageWidth, height: g.imageHeight };
  }

  /** Start a 3-D automatic segmentation of `depth` slices of `width × height`. */
  autoVolumeBegin(depth: number, width: number, height: number, bounds: PercentileBounds | null): number {
    this.autoHead();
    const n = depth * width * height;
    if (n > MAX_AUTO_VOLUME_VOXELS) {
      throw new Error(
        `The stack is too large to segment in the browser (${depth} × ${width} × ${height}); zoom in to a smaller area.`,
      );
    }
    const id = this.nextVolume++;
    this.volumes.set(id, {
      depth,
      width,
      height,
      bounds,
      feats: new Map(),
      geometry: null,
      added: 0,
      nextBlock: 0,
      fg: new Float32Array(n),
      dz: new Float32Array(n),
      dy: new Float32Array(n),
      dx: new Float32Array(n),
    });
    return id;
  }

  /**
   * Add the next slice (in z order) of a 3-D run: encode it (volume preprocessing, raw
   * feats2) and run every z-block whose context is now complete (blocks of 4, halo 2).
   */
  async autoVolumeAdd(
    id: number,
    data: Uint8ClampedArray,
    width: number,
    height: number,
    checkpoint: Sam2Checkpoint = noCheckpoint,
  ): Promise<void> {
    const v = this.volume(id);
    if (width !== v.width || height !== v.height) throw new Error('Every slice must have the same size.');
    const g = (v.geometry ??= this.geometryOf(width, height));
    const z = v.added++;
    const feats = await this.encode(preprocessSam2(data, g, v.bounds, false), g);
    v.feats.set(z, feats.feats[2]);
    while (v.nextBlock < v.depth) {
      const z0 = v.nextBlock;
      const z1 = Math.min(z0 + AUTO_BLOCK, v.depth);
      const c0 = Math.max(0, z0 - AUTO_HALO);
      const c1 = Math.min(v.depth, z1 + AUTO_HALO);
      if (v.added < c1) break;
      const ctx: Tensor32[] = [];
      for (let k = c0; k < c1; k++) ctx.push(v.feats.get(k) as Tensor32);
      await checkpoint();
      // A block's output is 5 × (up to 8) × 1024² values, and its largest intermediates are
      // ~2.7 GB: on WASM that runs out of memory (std::bad_alloc) and leaves the worker
      // unusable, so 3-D needs the head on the GPU.
      let pred: { data: Float32Array; z: number; size: number };
      try {
        pred = await this.runHead(ctx, { gpuOnly: true });
      } catch (err) {
        if (!(err instanceof Sam2GpuOnlyError)) throw err;
        throw new Error(
          '3-D automatic segmentation needs the GPU, and the automatic-segmentation head could not ' +
            'run on it here (no WebGPU, or not enough GPU memory for a block of 8 slices; on the CPU ' +
            'a stack runs out of memory). Segment slice works slice by slice.',
        );
      }
      const hw = v.width * v.height;
      for (let k = z0; k < z1; k++) {
        const zl = k - c0;
        v.fg.set(this.predPlane(pred, 0, zl, g), k * hw);
        v.dz.set(this.predPlane(pred, 1, zl, g), k * hw);
        v.dy.set(this.predPlane(pred, 2, zl, g), k * hw);
        v.dx.set(this.predPlane(pred, 3, zl, g), k * hw);
      }
      v.nextBlock = z1;
      // Slices before the next block's context are no longer needed.
      for (const k of [...v.feats.keys()]) if (k < z1 - AUTO_HALO) v.feats.delete(k);
    }
  }

  /** Post-process a finished 3-D run → labels (`depth × height × width`). */
  autoVolumeFinish(
    id: number,
    params: SamAutoSegmentParams,
    checkpoint: Sam2Checkpoint = noCheckpoint,
  ): Promise<Uint32Array> {
    const v = this.volume(id);
    this.volumes.delete(id);
    if (v.nextBlock < v.depth) throw new Error(`Only ${v.added} of ${v.depth} slices were added.`);
    return flowInstanceSegmentationAsync(
      { shape: [v.depth, v.height, v.width], foreground: v.fg, distances: [v.dz, v.dy, v.dx] },
      params,
      checkpoint,
    );
  }

  autoVolumeCancel(id: number): void {
    this.volumes.delete(id);
  }

  private volume(id: number): VolumeState {
    const v = this.volumes.get(id);
    if (!v) throw new Error('The automatic segmentation was cancelled.');
    return v;
  }

  // ── propagation ──────────────────────────────────────────────────────────

  /** Start a propagation over `numFrames` frames; returns its id. */
  openTrack(numFrames: number, bounds?: PercentileBounds | null): number {
    if (!this.params) {
      throw new Error(
        'This model has no memory-bank constants (bank_constants.json), so it cannot propagate through a stack.',
      );
    }
    const id = this.nextTrack++;
    this.tracks.set(id, {
      tracker: new Sam2Tracker(this, this.constants, this.params, numFrames, 3),
      bounds: bounds ?? null,
      boundsSet: bounds !== undefined && bounds !== null,
    });
    return id;
  }

  /**
   * Encode frame `frame` of a propagation (volume preprocessing: float, one set of
   * bounds for the stack — the first frame's when the caller gave none).
   */
  async encodeTrackFrame(
    track: number,
    frame: number,
    data: Uint8ClampedArray,
    width: number,
    height: number,
  ): Promise<void> {
    const t = this.track(track);
    if (t.tracker.hasFrame(frame)) return;
    if (!t.boundsSet) {
      t.bounds = this.percentile ? percentileBounds(data, width, height) : null;
      t.boundsSet = true;
    }
    if (!this.percentile) t.bounds = null;
    const geometry = this.geometryOf(width, height);
    await t.tracker.encodeFrame(frame, () => preprocessSam2(data, geometry, t.bounds, false), geometry);
  }

  promptTrack(
    track: number,
    objectId: number,
    frame: number,
    prompt: SamPrompt,
    checkpoint: Sam2Checkpoint = noCheckpoint,
  ): Promise<Sam2FrameMask> {
    return this.track(track).tracker.addPrompt(objectId, frame, prompt, checkpoint);
  }

  stepTrack(
    track: number,
    objectId: number,
    frame: number,
    reverse: boolean,
    checkpoint: Sam2Checkpoint = noCheckpoint,
  ): Promise<Sam2FrameMask> {
    return this.track(track).tracker.track(objectId, frame, reverse, checkpoint);
  }

  clearTracked(track: number): void {
    this.track(track).tracker.clearTracked();
  }

  closeTrack(track: number): void {
    this.tracks.get(track)?.tracker.dispose();
    this.tracks.delete(track);
  }

  private track(id: number): TrackState {
    const t = this.tracks.get(id);
    if (!t) throw new Error('The propagation was closed.');
    return t;
  }

  // ── Sam2Graphs ───────────────────────────────────────────────────────────

  async encode(pixels: Float32Array, geometry: Sam2Geometry): Promise<Sam2Features> {
    const enc = this.s.encoder;
    const size = geometry.size;
    const out = await enc.run({ [enc.inputNames[0]]: new ort.Tensor('float32', pixels, [1, 3, size, size]) });
    const pick = (name: string, i: number) => fromOrt(out[name] ?? out[enc.outputNames[i]]);
    return {
      feats: [pick('feats0', 0), pick('feats1', 1), pick('feats2', 2)],
      pos: [pick('pos0', 3), pick('pos1', 4), pick('pos2', 5)],
      geometry,
    };
  }

  async decode(
    feats: Tensor32[],
    points: Float32Array,
    labels: Int32Array,
    numPoints: number,
    single: boolean,
  ): Promise<Sam2DecoderOutput> {
    const graph = single && this.s.decoderSingle ? this.s.decoderSingle : this.s.decoder;
    const out = await graph.run({
      feats0: toOrt(feats[0]),
      feats1: toOrt(feats[1]),
      feats2: toOrt(feats[2]),
      input_points: new ort.Tensor('float32', points, [1, 1, numPoints, 2]),
      input_labels: new ort.Tensor('int32', labels, [1, 1, numPoints]),
    });
    const score = out['object_score_logits'];
    return {
      highResMasks: fromOrt(out['high_res_masks']),
      iou: bestIou(out['iou_scores']),
      objectPointer: out['object_pointer'].data as Float32Array,
      objectScore: score ? (score.data as Float32Array)[0] : 1,
    };
  }

  async attend(
    current: Tensor32,
    currentPos: Tensor32,
    spatial: Tensor32,
    spatialPos: Tensor32,
    pointer: Tensor32,
    pointerPos: Tensor32,
  ): Promise<Float32Array> {
    const att = this.s.memAttention;
    const out = await att.run({
      current_vision_features: toOrt(current),
      current_vision_position_embeddings: toOrt(currentPos),
      spatial_memory: toOrt(spatial),
      spatial_memory_position_embeddings: toOrt(spatialPos),
      pointer_memory: toOrt(pointer),
      pointer_memory_position_embeddings: toOrt(pointerPos),
    });
    return (out['conditioned_features'] ?? out[att.outputNames[0]]).data as Float32Array;
  }

  async memorize(
    feats2: Tensor32,
    highResMasks: Tensor32,
    objectScore: number,
    isMaskFromPoints: boolean,
  ): Promise<{ tokens: Tensor32; pos: Tensor32 }> {
    const out = await this.s.memEncoder.run({
      vision_features: toOrt(feats2),
      pred_masks_high_res: toOrt(highResMasks),
      object_score_logits: new ort.Tensor('float32', Float32Array.from([objectScore]), [1, 1]),
      is_mask_from_pts: new ort.Tensor('bool', Uint8Array.from([isMaskFromPoints ? 1 : 0]), [1]),
    });
    return { tokens: fromOrt(out['memory_tokens']), pos: fromOrt(out['memory_pos_enc']) };
  }
}
