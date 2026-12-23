/// <reference lib="webworker" />
import { LruCache } from 'napari-js';
import * as ort from 'onnxruntime-web';

import { AisDecoderLoader, segmentWithAisDecoder } from './sam-ais-decoder';
import { ORT_LOG_LEVEL, ORT_SESSION_LOG } from './ort-runtime-config';
import { fetchModel, runEncoder, runDecoder, sam1FeatureMap, type CoreEmbedding } from './sam-onnx-core';
import { Sam2Engine, type Sam2Checkpoint } from './sam2-engine';

/**
 * Dedicated SAM inference Web Worker (jit-ui#90).
 *
 * Runs the promptable-SAM ONNX graphs OFF the main thread so a heavy WebGPU
 * encode never freezes the tab and the busy spinner keeps animating. Small WASM
 * models (e.g. micro-sam ViT-T) run in-process instead — the worker's
 * startup/round-trip overhead isn't worth it for them. Shares its inference math
 * with the in-process path via sam-onnx-core (SAM1) and sam2-engine (SAM2).
 *
 * Protocol (request `{id, type, …}` → `{id, type, …}`): load → progress* →
 * loaded | error; embed → embedded (caches under a token) | error; decode →
 * decoded (uses the cached embedding) | error; features → features. SAM2 models
 * add the propagation calls track-open / track-encode / track-prompt / track-step
 * / track-clear / track-close, and the automatic segmentation calls auto-2d and
 * auto-volume-begin / -add / -finish / -cancel. A SAM1 model with micro-sam's instance decoder
 * adds `instances` (automatic segmentation of a cached embedding; the decoder downloads on the
 * first call, with progress).
 *
 * Calls run one at a time, in order. `{type: 'cancel', target}` is handled at once: the
 * target call, queued or running, stops at its next checkpoint (between graph runs and
 * post-processing phases) and replies `{type: 'error', name: 'AbortError'}`. The worker
 * keeps its state (the model, the open tracks), so the next call runs normally.
 */

let encoder: ort.InferenceSession | null = null;
let decoder: ort.InferenceSession | null = null;
let sam2: Sam2Engine | null = null;
/** micro-sam's instance decoder of a SAM1 model, opened on first use. */
let aisDecoder: AisDecoderLoader | null = null;
let inputSize = 1024;
let nextToken = 1;
/** The few most recently used SAM1 embeddings, by token (one per recently viewed image). */
const embeddings = new LruCache<CoreEmbedding, number>(3);

/** Calls cancelled by the page, until they stop. */
const cancelled = new Set<number>();

/** The checkpoint of call `id`: yields (so a cancel can arrive), then throws once cancelled. */
function checkpointOf(id: number): Sam2Checkpoint {
  return async () => {
    await new Promise<void>((r) => setTimeout(r, 0));
    if (cancelled.has(id)) throw new DOMException('Cancelled', 'AbortError');
  };
}

function post(msg: any, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(msg, transfer);
}

async function onLoad(msg: any): Promise<void> {
  ort.env.wasm.wasmPaths = msg.wasmPaths;
  ort.env.logLevel = ORT_LOG_LEVEL;
  inputSize = msg.inputSize || 1024;
  const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
  const eps: string[] =
    msg.encoderProviders && msg.encoderProviders.length
      ? msg.encoderProviders
      : hasGpu
        ? ['webgpu', 'wasm']
        : ['wasm'];
  const progress = (f: number) => post({ id: msg.id, type: 'progress', fraction: f });
  if (msg.sam2) {
    sam2 = await Sam2Engine.load({ ...msg.sam2, encoderProviders: eps }, progress);
    post({ id: msg.id, type: 'loaded', canPropagate: !!sam2.params, canAuto: sam2.hasAutoHead });
    return;
  }
  const encBuf = await fetchModel(msg.encoderUrl, progress, msg.revision);
  const decBuf = await fetchModel(msg.decoderUrl, undefined, msg.revision);
  encoder = await ort.InferenceSession.create(encBuf, { executionProviders: eps, ...ORT_SESSION_LOG });
  decoder = await ort.InferenceSession.create(decBuf, { executionProviders: ['wasm'], ...ORT_SESSION_LOG });
  // The instance decoder runs on the GPU when there is one, whatever the encoder's providers.
  aisDecoder = msg.aisDecoderUrl
    ? new AisDecoderLoader(msg.aisDecoderUrl, msg.revision, hasGpu ? ['webgpu', 'wasm'] : ['wasm'])
    : null;
  post({ id: msg.id, type: 'loaded', canPropagate: false, canAuto: false, canInstances: !!aisDecoder });
}

async function onInstances(msg: any): Promise<void> {
  if (!aisDecoder) throw new Error('This model has no instance decoder.');
  const e = embeddings.get(msg.token);
  if (!e) throw new Error('SAM embedding expired; re-encode the image.');
  const session = await aisDecoder.get((f) => post({ id: msg.id, type: 'progress', fraction: f }));
  const cp = checkpointOf(msg.id);
  await cp();
  const r = await segmentWithAisDecoder(session, e, inputSize, msg.params, cp);
  post({ id: msg.id, type: 'instances', width: r.width, height: r.height, buffer: r.labels.buffer }, [
    r.labels.buffer,
  ]);
}

async function onEmbed(msg: any): Promise<void> {
  await checkpointOf(msg.id)();
  const data = new Uint8ClampedArray(msg.buffer as ArrayBuffer);
  if (sam2) {
    const { token, geometry } = await sam2.embed(data, msg.width, msg.height, msg.bounds);
    post({
      id: msg.id,
      type: 'embedded',
      token,
      scale: geometry.sx,
      imageWidth: msg.width,
      imageHeight: msg.height,
      dims: [],
    });
    return;
  }
  if (!encoder) throw new Error('SAM encoder not loaded.');
  const e = await runEncoder(encoder, data, msg.width, msg.height, inputSize);
  const token = nextToken++;
  embeddings.set(token, e);
  post({
    id: msg.id,
    type: 'embedded',
    token,
    scale: e.scale,
    imageWidth: e.imageWidth,
    imageHeight: e.imageHeight,
    dims: e.dims,
  });
}

function postMask(
  id: number,
  type: string,
  r: { mask: Uint8Array; width: number; height: number; iou: number; present?: boolean },
): void {
  post(
    { id, type, width: r.width, height: r.height, iou: r.iou, present: r.present ?? true, buffer: r.mask.buffer },
    [r.mask.buffer],
  );
}

async function onDecode(msg: any): Promise<void> {
  if (sam2) {
    postMask(msg.id, 'decoded', await sam2.decodePrompt(msg.token, msg.prompt));
    return;
  }
  if (!decoder) throw new Error('SAM decoder not loaded.');
  const e = embeddings.get(msg.token);
  if (!e) throw new Error('SAM embedding expired; re-encode the image.');
  postMask(msg.id, 'decoded', await runDecoder(decoder, e, msg.prompt));
}

function onFeatures(msg: any): void {
  let data: Float32Array;
  let dims: number[];
  let geometry;
  if (sam2) {
    const f = sam2.featureMap(msg.token);
    data = f.features.data.slice();
    dims = f.features.dims;
    geometry = f.geometry;
  } else {
    const e = embeddings.get(msg.token);
    if (!e) throw new Error('SAM embedding expired; re-encode the image.');
    const f = sam1FeatureMap(e, inputSize);
    data = f.data.slice();
    dims = f.dims;
    geometry = f.geometry;
  }
  post({ id: msg.id, type: 'features', buffer: data.buffer, dims, geometry }, [data.buffer]);
}

function engine(): Sam2Engine {
  if (!sam2) throw new Error('This model cannot propagate through a stack.');
  return sam2;
}

async function onTrack(msg: any): Promise<void> {
  const e = engine();
  switch (msg.type) {
    case 'track-open':
      post({ id: msg.id, type: 'track-opened', track: e.openTrack(msg.numFrames, msg.bounds ?? null) });
      return;
    case 'track-encode':
      await checkpointOf(msg.id)();
      await e.encodeTrackFrame(
        msg.track,
        msg.frame,
        new Uint8ClampedArray(msg.buffer as ArrayBuffer),
        msg.width,
        msg.height,
      );
      post({ id: msg.id, type: 'track-encoded' });
      return;
    case 'track-prompt':
      postMask(
        msg.id,
        'track-mask',
        await e.promptTrack(msg.track, msg.objectId, msg.frame, msg.prompt, checkpointOf(msg.id)),
      );
      return;
    case 'track-step':
      postMask(
        msg.id,
        'track-mask',
        await e.stepTrack(msg.track, msg.objectId, msg.frame, msg.reverse, checkpointOf(msg.id)),
      );
      return;
    case 'track-clear':
      e.clearTracked(msg.track);
      post({ id: msg.id, type: 'track-cleared' });
      return;
    case 'track-close':
      e.closeTrack(msg.track);
      post({ id: msg.id, type: 'track-closed' });
      return;
  }
}

async function onAuto(msg: any): Promise<void> {
  const e = engine();
  switch (msg.type) {
    case 'auto-2d': {
      const r = await e.autoSegment2d(msg.token, msg.params, checkpointOf(msg.id));
      post(
        { id: msg.id, type: 'auto-labels', width: r.width, height: r.height, depth: 1, buffer: r.labels.buffer },
        [r.labels.buffer],
      );
      return;
    }
    case 'auto-volume-begin':
      post({
        id: msg.id,
        type: 'auto-volume',
        volume: e.autoVolumeBegin(msg.depth, msg.width, msg.height, msg.bounds ?? null),
      });
      return;
    case 'auto-volume-add':
      await e.autoVolumeAdd(
        msg.volume,
        new Uint8ClampedArray(msg.buffer as ArrayBuffer),
        msg.width,
        msg.height,
        checkpointOf(msg.id),
      );
      post({ id: msg.id, type: 'auto-volume-added' });
      return;
    case 'auto-volume-finish': {
      const labels = await e.autoVolumeFinish(msg.volume, msg.params, checkpointOf(msg.id));
      post({ id: msg.id, type: 'auto-labels', buffer: labels.buffer }, [labels.buffer]);
      return;
    }
    case 'auto-volume-cancel':
      e.autoVolumeCancel(msg.volume);
      post({ id: msg.id, type: 'auto-volume-cancelled' });
      return;
  }
}

async function handle(msg: any): Promise<void> {
  try {
    if (cancelled.has(msg.id)) throw new DOMException('Cancelled', 'AbortError');
    if (msg.type === 'load') await onLoad(msg);
    else if (msg.type === 'embed') await onEmbed(msg);
    else if (msg.type === 'decode') await onDecode(msg);
    else if (msg.type === 'features') onFeatures(msg);
    else if (msg.type === 'instances') await onInstances(msg);
    else if (typeof msg.type === 'string' && msg.type.startsWith('track-')) await onTrack(msg);
    else if (typeof msg.type === 'string' && msg.type.startsWith('auto-')) await onAuto(msg);
  } catch (err) {
    const name = (err as { name?: string })?.name;
    post({ id: msg.id, type: 'error', name, error: err instanceof Error ? err.message : String(err) });
  } finally {
    cancelled.delete(msg.id);
  }
}

/** The calls, one after another: the ORT sessions and the tracks are not reentrant. */
let queue: Promise<void> = Promise.resolve();

self.onmessage = (ev: MessageEvent): void => {
  const msg = ev.data;
  if (msg.type === 'cancel') {
    cancelled.add(msg.target);
    return;
  }
  queue = queue.then(() => handle(msg));
};
