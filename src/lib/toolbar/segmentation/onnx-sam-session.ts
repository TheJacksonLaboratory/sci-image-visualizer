import { LruCache } from 'napari-js';
import * as ort from 'onnxruntime-web';

import {
  ISamDecoderSession,
  ISamStackSession,
  SamAutoSegmentParams,
  SamCallOptions,
  SamDecoderSegmentParams,
  SamEmbedOptions,
  SamEmbedding,
  SamFeatureMap,
  SamFrameReader,
  SamInputGeometry,
  SamIntensityBounds,
  SamLabelImage,
  SamMaskResult,
  SamModelDef,
  SamPrompt,
  SamTrackMask,
} from '../../contracts/sam.contract';
import { AisDecoderLoader, segmentWithAisDecoder } from './sam-ais-decoder';
import { fetchModel, runEncoder, runDecoder, sam1FeatureMap, type CoreEmbedding } from './sam-onnx-core';
import type { Sam2Checkpoint, Sam2Engine } from './sam2-engine';
import { sam2Request } from './sam-model-registry';
import { getOrtWasmBase, ORT_LOG_LEVEL, ORT_SESSION_LOG } from './ort-runtime-config';
import { PendingCalls, WorkerReply, abortError } from './pending-calls';

/**
 * onnxruntime-web implementation of {@link ISamSession} (jit-ui#90), with two
 * execution modes chosen per model:
 *
 *  - **in-process** (main thread) — for small WASM models flagged `inProcess`
 *    (e.g. micro-sam ViT-T). Fast load + inference with no Web Worker spawn /
 *    second ORT runtime / message round-trips; the brief encode runs on the main
 *    thread (fine for a tiny model).
 *  - **worker** — for WebGPU models (e.g. ViT-B, patho-sam fp16, micro-sam2) whose
 *    heavy encode would otherwise freeze the tab. Runs in {@link ./onnx-sam.worker}
 *    so the UI stays responsive (the spinner animates).
 *
 * SAM1 models use the encoder/decoder pair of {@link ./sam-onnx-core}; SAM2-family
 * models (`variant: 'sam2'`) the four graphs of {@link ./sam2-engine}, which also
 * propagate prompts through a stack ({@link ISamStackSession}). Both modes share
 * their inference code. Lazy-imported by the SAM tools so onnxruntime-web / the
 * worker never load in unit tests or the initial bundle.
 */
export class OnnxSamSession implements ISamStackSession, ISamDecoderSession {
  private mode: 'inproc' | 'worker' | null = null;
  private loaded = false;
  private inputSize = 1024;
  private propagates = false;
  private segmentsAutomatically = false;
  /** micro-sam's instance decoder (a SAM1 model with one): in-process, opened on first use. */
  private instanceDecoder: AisDecoderLoader | null = null;
  private hasInstances = false;

  // ── worker mode ──
  private worker: Worker | null = null;
  private readonly calls = new PendingCalls();

  // ── in-process mode ──
  private encoder: ort.InferenceSession | null = null;
  private decoder: ort.InferenceSession | null = null;
  private sam2: Sam2Engine | null = null;
  private nextToken = 1;
  /** The few most recently used SAM1 embeddings, by token (one per recently viewed image). */
  private readonly embeddings = new LruCache<CoreEmbedding, number>(3);

  async loadModel(model: SamModelDef, onProgress?: (fraction: number) => void): Promise<void> {
    if (!model.encoderUrl || !model.decoderUrl) {
      throw new Error(`SAM model "${model.id}" has no ONNX URLs configured.`);
    }
    const sam2 = sam2Request(model);
    this.inputSize = model.inputSize;
    const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
    const eps: string[] = model.encoderProviders ?? (hasGpu ? ['webgpu', 'wasm'] : ['wasm']);
    const usesWebGpu = eps.includes('webgpu');
    // WebGPU must run in the worker (else it freezes the main thread); small
    // WASM models opt into the faster in-process path via `inProcess`.
    this.mode = !usesWebGpu && model.inProcess ? 'inproc' : 'worker';

    if (this.mode === 'inproc') {
      ort.env.wasm.wasmPaths = getOrtWasmBase();
      ort.env.logLevel = ORT_LOG_LEVEL;
      if (sam2) {
        const { Sam2Engine } = await import('./sam2-engine');
        this.sam2 = await Sam2Engine.load({ ...sam2, encoderProviders: eps }, onProgress);
        this.propagates = !!this.sam2.params;
        this.segmentsAutomatically = this.sam2.hasAutoHead;
      } else {
        const encBuf = await fetchModel(model.encoderUrl, onProgress, model.revision);
        const decBuf = await fetchModel(model.decoderUrl, undefined, model.revision);
        this.encoder = await ort.InferenceSession.create(encBuf, { executionProviders: eps, ...ORT_SESSION_LOG });
        this.decoder = await ort.InferenceSession.create(decBuf, {
          executionProviders: ['wasm'],
          ...ORT_SESSION_LOG,
        });
        this.instanceDecoder = model.aisDecoderUrl
          ? new AisDecoderLoader(model.aisDecoderUrl, model.revision, ['wasm'])
          : null;
        this.hasInstances = !!this.instanceDecoder;
      }
    } else {
      const res = await this.call(
        {
          type: 'load',
          encoderUrl: model.encoderUrl,
          decoderUrl: model.decoderUrl,
          revision: model.revision,
          wasmPaths: getOrtWasmBase(),
          inputSize: model.inputSize,
          encoderProviders: model.encoderProviders,
          aisDecoderUrl: sam2 ? undefined : model.aisDecoderUrl,
          sam2,
        },
        [],
        { onProgress },
      );
      this.propagates = !!res['canPropagate'];
      this.segmentsAutomatically = !!res['canAuto'];
      this.hasInstances = !!res['canInstances'];
    }
    this.loaded = true;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  canPropagate(): boolean {
    return this.loaded && this.propagates;
  }

  canSegmentAutomatically(): boolean {
    return this.loaded && this.segmentsAutomatically;
  }

  hasInstanceDecoder(): boolean {
    return this.loaded && this.hasInstances;
  }

  /** micro-sam's automatic segmentation with the model's instance decoder (downloaded on first use). */
  async segmentInstances(
    embedding: SamEmbedding,
    params: SamDecoderSegmentParams,
    opts: SamCallOptions & { onProgress?: (fraction: number) => void } = {},
  ): Promise<SamLabelImage> {
    if (!this.hasInstanceDecoder()) throw new Error('This model has no automatic segmentation.');
    if (this.mode === 'inproc') {
      const e = this.embeddings.get(embedding.token as number);
      if (!e) throw new Error('SAM embedding expired; re-encode the image.');
      const session = await this.instanceDecoder!.get(opts.onProgress);
      const r = await segmentWithAisDecoder(session, e, this.inputSize, params, checkpoint(opts.signal));
      return { ...r, depth: 1 };
    }
    const res = await this.call({ type: 'instances', token: embedding.token, params }, [], {
      signal: opts.signal,
      onProgress: opts.onProgress,
    });
    return {
      labels: new Uint32Array(res['buffer'] as ArrayBuffer),
      width: res['width'] as number,
      height: res['height'] as number,
      depth: 1,
    };
  }

  async embed(
    image: { data: Uint8ClampedArray; width: number; height: number },
    opts: SamEmbedOptions = {},
  ): Promise<SamEmbedding> {
    if (this.mode === 'inproc') {
      await checkpoint(opts.signal)();
      if (this.sam2) {
        const { token, geometry } = await this.sam2.embed(image.data, image.width, image.height, opts.bounds);
        return {
          data: new Float32Array(0),
          dims: [],
          scale: geometry.sx,
          imageWidth: image.width,
          imageHeight: image.height,
          token,
        };
      }
      const e = await runEncoder(this.encoder!, image.data, image.width, image.height, this.inputSize);
      const token = this.nextToken++;
      this.embeddings.set(token, e);
      return {
        data: new Float32Array(0),
        dims: e.dims,
        scale: e.scale,
        imageWidth: e.imageWidth,
        imageHeight: e.imageHeight,
        token,
      };
    }
    // worker: transfer the RGBA buffer (callers pass a fresh frame buffer).
    const buffer = image.data.buffer;
    const res = await this.call(
      { type: 'embed', width: image.width, height: image.height, buffer, bounds: opts.bounds ?? null },
      [buffer],
      { signal: opts.signal },
    );
    return {
      data: new Float32Array(0),
      dims: res['dims'] as number[],
      scale: res['scale'] as number,
      imageWidth: res['imageWidth'] as number,
      imageHeight: res['imageHeight'] as number,
      token: res['token'] as number,
    };
  }

  async decode(embedding: SamEmbedding, prompt: SamPrompt): Promise<SamMaskResult> {
    if (this.mode === 'inproc') {
      if (this.sam2) return this.sam2.decodePrompt(embedding.token as number, prompt);
      const e = this.embeddings.get(embedding.token as number);
      if (!e) throw new Error('SAM embedding expired; re-encode the image.');
      return runDecoder(this.decoder!, e, prompt);
    }
    return toMask(await this.call({ type: 'decode', token: embedding.token, prompt }));
  }

  async featureMap(embedding: SamEmbedding, opts: SamCallOptions = {}): Promise<SamFeatureMap> {
    if (this.mode === 'inproc') {
      if (this.sam2) {
        const f = this.sam2.featureMap(embedding.token as number);
        return { data: f.features.data, dims: f.features.dims, geometry: f.geometry };
      }
      const e = this.embeddings.get(embedding.token as number);
      if (!e) throw new Error('SAM embedding expired; re-encode the image.');
      return sam1FeatureMap(e, this.inputSize);
    }
    const res = await this.call({ type: 'features', token: embedding.token }, [], { signal: opts.signal });
    return {
      data: new Float32Array(res['buffer'] as ArrayBuffer),
      dims: res['dims'] as number[],
      geometry: res['geometry'] as SamInputGeometry,
    };
  }

  // ── propagation (SAM2) ───────────────────────────────────────────────────

  async openTrack(numFrames: number, bounds?: SamIntensityBounds | null): Promise<number> {
    if (this.mode === 'inproc') return this.engine().openTrack(numFrames, bounds);
    return (await this.call({ type: 'track-open', numFrames, bounds: bounds ?? null }))['track'] as number;
  }

  async encodeTrackFrame(
    track: number,
    frame: number,
    image: { data: Uint8ClampedArray; width: number; height: number },
    opts: SamCallOptions = {},
  ): Promise<void> {
    if (this.mode === 'inproc') {
      await checkpoint(opts.signal)();
      await this.engine().encodeTrackFrame(track, frame, image.data, image.width, image.height);
      return;
    }
    const buffer = image.data.buffer;
    await this.call(
      { type: 'track-encode', track, frame, width: image.width, height: image.height, buffer },
      [buffer],
      { signal: opts.signal },
    );
  }

  async promptTrack(
    track: number,
    objectId: number,
    frame: number,
    prompt: SamPrompt,
    opts: SamCallOptions = {},
  ): Promise<SamTrackMask> {
    if (this.mode === 'inproc') {
      return this.engine().promptTrack(track, objectId, frame, prompt, checkpoint(opts.signal));
    }
    return toMask(
      await this.call({ type: 'track-prompt', track, objectId, frame, prompt }, [], { signal: opts.signal }),
    );
  }

  async stepTrack(
    track: number,
    objectId: number,
    frame: number,
    reverse: boolean,
    opts: SamCallOptions = {},
  ): Promise<SamTrackMask> {
    if (this.mode === 'inproc') {
      return this.engine().stepTrack(track, objectId, frame, reverse, checkpoint(opts.signal));
    }
    return toMask(
      await this.call({ type: 'track-step', track, objectId, frame, reverse }, [], { signal: opts.signal }),
    );
  }

  async clearTracked(track: number): Promise<void> {
    if (this.mode === 'inproc') return this.engine().clearTracked(track);
    await this.call({ type: 'track-clear', track });
  }

  async closeTrack(track: number): Promise<void> {
    if (this.mode === 'inproc') return this.sam2?.closeTrack(track);
    if (this.worker) await this.call({ type: 'track-close', track });
  }

  // ── automatic segmentation (SAM2 UniSAM2 head) ───────────────────────────

  async autoSegment(
    embedding: SamEmbedding,
    params: SamAutoSegmentParams,
    opts: SamCallOptions = {},
  ): Promise<SamLabelImage> {
    if (this.mode === 'inproc') {
      const r = await this.engine().autoSegment2d(embedding.token as number, params, checkpoint(opts.signal));
      return { ...r, depth: 1 };
    }
    const res = await this.call({ type: 'auto-2d', token: embedding.token, params }, [], { signal: opts.signal });
    return {
      labels: new Uint32Array(res['buffer'] as ArrayBuffer),
      width: res['width'] as number,
      height: res['height'] as number,
      depth: 1,
    };
  }

  async autoSegmentVolume(
    depth: number,
    read: SamFrameReader,
    params: SamAutoSegmentParams,
    opts: {
      bounds?: SamIntensityBounds | null;
      signal?: AbortSignal;
      onProgress?: (fraction: number) => void;
    } = {},
  ): Promise<SamLabelImage> {
    const first = await read(0);
    const { width, height } = first;
    const inproc = this.mode === 'inproc';
    const signal = opts.signal;
    const cp = checkpoint(signal);
    const volume = inproc
      ? this.engine().autoVolumeBegin(depth, width, height, opts.bounds ?? null)
      : ((await this.call({ type: 'auto-volume-begin', depth, width, height, bounds: opts.bounds ?? null }))[
          'volume'
        ] as number);
    try {
      for (let z = 0; z < depth; z++) {
        if (signal?.aborted) throw abortError();
        const img = z === 0 ? first : await read(z);
        if (inproc) await this.engine().autoVolumeAdd(volume, img.data, img.width, img.height, cp);
        else {
          const buffer = img.data.buffer;
          await this.call(
            { type: 'auto-volume-add', volume, width: img.width, height: img.height, buffer },
            [buffer],
            { signal },
          );
        }
        opts.onProgress?.((z + 1) / depth);
      }
      const labels = inproc
        ? await this.engine().autoVolumeFinish(volume, params, cp)
        : new Uint32Array(
            (await this.call({ type: 'auto-volume-finish', volume, params }, [], { signal }))[
              'buffer'
            ] as ArrayBuffer,
          );
      return { labels, width, height, depth };
    } catch (err) {
      if (inproc) this.sam2?.autoVolumeCancel(volume);
      else if (this.worker) await this.call({ type: 'auto-volume-cancel', volume }).catch(() => undefined);
      throw err;
    }
  }

  private engine(): Sam2Engine {
    if (!this.sam2) throw new Error('This model cannot propagate through a stack.');
    return this.sam2;
  }

  /** Release the worker / ORT sessions. Calls still in flight reject (RT-8), so
   *  their callers' `finally` blocks run (e.g. a tool's busy flag clears). */
  dispose(): void {
    this.dropWorker(new Error('SAM session disposed'));
    this.encoder?.release?.();
    this.decoder?.release?.();
    this.sam2?.release();
    this.encoder = this.decoder = null;
    this.sam2 = null;
    this.embeddings.clear();
    this.loaded = false;
    this.propagates = false;
    this.segmentsAutomatically = false;
    this.instanceDecoder = null;
    this.hasInstances = false;
    this.mode = null;
  }

  // ── worker plumbing ──────────────────────────────────────────────────────
  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./onnx-sam.worker', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent<WorkerReply>) => this.calls.handle(ev.data);
    worker.onerror = (ev: ErrorEvent) => {
      // A crashed worker can't serve the loaded model any more: drop it, so the
      // next run reloads instead of posting to a dead worker.
      this.dropWorker(new Error(ev.message || 'SAM worker crashed.'));
      this.loaded = false;
      this.mode = null;
    };
    this.worker = worker;
    return worker;
  }

  /** Terminate the worker (if any) and reject every call still waiting on it. */
  private dropWorker(err: Error): void {
    this.worker?.terminate();
    this.worker = null;
    this.calls.rejectAll(err);
  }

  /**
   * Post a call to the worker. `signal`: an abort rejects it at once and tells the worker,
   * which stops it at its next checkpoint and keeps its model (no reload).
   */
  private call(
    msg: Record<string, unknown>,
    transfer: Transferable[] = [],
    opts: { onProgress?: (f: number) => void; signal?: AbortSignal } = {},
  ): Promise<WorkerReply> {
    const worker = this.ensureWorker();
    const { id, promise } = this.calls.open(opts.onProgress, opts.signal, (target) =>
      this.worker?.postMessage({ type: 'cancel', target }),
    );
    if (opts.signal?.aborted) return promise;
    worker.postMessage({ ...msg, id }, transfer);
    return promise;
  }
}

/** A worker mask reply → a mask result. */
function toMask(res: WorkerReply): SamTrackMask {
  return {
    mask: new Uint8Array(res['buffer'] as ArrayBuffer),
    width: res['width'] as number,
    height: res['height'] as number,
    iou: res['iou'] as number,
    present: res['present'] !== false,
  };
}

/** The in-process checkpoint for `signal`: yields to the page, then throws once aborted. */
function checkpoint(signal?: AbortSignal): Sam2Checkpoint {
  return async () => {
    await new Promise<void>((r) => setTimeout(r, 0));
    if (signal?.aborted) throw abortError();
  };
}
