/**
 * Contracts for the client-side, promptable Segment Anything (SAM) tooling
 * (jit-ui#90). A SAM model is a promptable encoder/decoder ONNX pair: the heavy
 * encoder runs once per image (its embedding is cached), and the light decoder
 * runs per prompt (box/points) to produce a mask.
 *
 * The inference backend is abstracted behind {@link ISamSession} so the tool
 * (SamToolService) is testable with a fake and so different runtimes (an
 * onnxruntime-web session today, a worker-backed one later) can be swapped in.
 */

/** A promptable SAM model: a quantized encoder + decoder ONNX pair. */
export interface SamModelDef {
  /** Stable id used by the registry (e.g. 'microsam-vit-b-lm'). */
  id: string;
  /** Human label for a model picker. */
  label: string;
  /** Encoder ONNX URL (image → image embedding). Empty until hosted. */
  encoderUrl: string;
  /** Decoder ONNX URL (embedding + prompts → mask). Empty until hosted. */
  decoderUrl: string;
  /**
   * Revision of the hosted ONNX files. Downloaded models are cached by URL AND revision,
   * and hosted URLs are typically mutable (`.../resolve/main/...`), so bump this when the
   * files are re-exported under the same URLs: browsers then fetch the new files once and
   * drop their older copies. Absent means the URL alone is the cache key.
   */
  revision?: string;
  /** Decoder I/O family — SAM v1 vs v2/v3 differ in mask output size + names. */
  variant: 'sam1' | 'sam2' | 'sam3';
  /** Encoder input side length (1024 for SAM v1). */
  inputSize: number;
  /** True for microscopy-finetuned checkpoints (micro-sam, pathoSAM). */
  microscopy?: boolean;
  /** Override the onnxruntime-web execution providers for the ENCODER session
   *  (decoder is always WASM). Defaults to WebGPU-with-WASM-fallback. Set to
   *  `['wasm']` for architectures whose fp16 attention overflows on the WebGPU
   *  EP and returns an empty mask (e.g. micro-sam ViT-T's TinyViT encoder),
   *  which run correctly — and fast, when small — on WASM. */
  encoderProviders?: string[];
  /**
   * The extra graphs and files of a SAM2-family model (`variant: 'sam2'`, e.g. the
   * micro-sam2 models). `encoderUrl` is then the SAM2 `vision_encoder` and `decoderUrl`
   * the `mask_decoder` (with the object pointer); these add the memory graphs that
   * propagate a prompt through a z-stack or a time series, the learned constants the
   * memory bank needs, and the automatic-segmentation (UniSAM2) head. Absent on SAM1
   * models.
   */
  sam2?: Sam2ModelFiles;
  /**
   * micro-sam's instance-segmentation decoder of a SAM1 model (micro-sam v1, patho-sam): the
   * UNETR decoder micro-sam ships as `<model>_decoder`, exported to ONNX
   * (`image_embeddings` (1, 256, 64, 64) → `ais` (1, 3, size, size): foreground, centre
   * distances, boundary distances). It reads the encoder's embedding, so it adds automatic
   * segmentation to the model ({@link ISamDecoderSession}). Downloaded on first use.
   */
  aisDecoderUrl?: string;
  /** The micro-sam registry name of the checkpoint (e.g. `hvit_t_cells`, `vit_b_lm`):
   *  picks micro-sam's per-model default parameters, and is recorded in an exported
   *  classifier so the server worker can tell which encoder its features came from. */
  microSamId?: string;
  /** Run inference in-process on the main thread instead of the SAM Web Worker.
   *  Only valid for small WASM-only models (e.g. micro-sam ViT-T) where the
   *  worker's spawn + second-ORT-runtime + message overhead outweighs its
   *  off-thread benefit. WebGPU models ignore this (they must stay in the
   *  worker to avoid freezing the tab). */
  inProcess?: boolean;
}

/** The files of a SAM2-family model beyond its vision encoder and mask decoder. */
export interface Sam2ModelFiles {
  /** `memory_attention` graph: current features + memory bank → conditioned features. */
  memoryAttentionUrl: string;
  /** `memory_encoder` graph: features + predicted mask → memory tokens. */
  memoryEncoderUrl: string;
  /** `bank_constants.json`: the learned constants of the memory bank that are in no graph
   *  (no-memory embedding, temporal position encodings, pointer projection). */
  bankConstantsUrl: string;
  /** `mask_decoder_single`: the single-mask decoder micro-sam uses for 2-D prompts and
   *  SAM2 for a box or several points. Empty: the multimask decoder serves every prompt. */
  singleDecoderUrl?: string;
  /** `constants.json`: the bank geometry (num_maskmem, feature sizes, …). */
  constantsUrl: string;
  /** The UniSAM2 automatic-segmentation head (foreground, distances, boundary); empty
   *  when the model has none. */
  autoDecoderUrl?: string;
  /** How the image is fitted into the input square: `longest` side + padding
   *  (micro-sam2) or stretched to the `square` (stock SAM 2.1). The model's
   *  constants.json `preprocess` record, when present, wins. Default `square`. */
  resize?: 'longest' | 'square';
  /** Normalise each channel between its 2nd and 98th percentile (micro-sam2) instead
   *  of dividing by 255. constants.json wins when it says. Default false. */
  percentileNormalize?: boolean;
  /**
   * Execution providers of the memory attention, memory encoder and multimask decoder.
   * Absent: where the encoder runs (WebGPU when the browser has it). `['wasm']` keeps
   * them on the CPU, e.g. to compare a model's WebGPU masks with its CPU ones.
   */
  graphProviders?: string[];
}

/** Cached encoder output for one image (reused across every prompt on it). */
export interface SamEmbedding {
  /** Flattened embedding tensor, shape `dims`. */
  data: Float32Array;
  /** Embedding tensor dims, e.g. [1, 256, 64, 64]. */
  dims: number[];
  /** `inputSize / max(imageWidth, imageHeight)` — scales prompt coords. */
  scale: number;
  /** Image (matrix) size the embedding was computed for. */
  imageWidth: number;
  imageHeight: number;
  /** Opaque handle to the embedding cached inside the inference Web Worker, when
   *  the session runs off-thread. `decode` passes it back so the worker reuses
   *  the cached tensor instead of round-tripping the (multi-MB) embedding data;
   *  `data` is then an empty placeholder. Absent for in-process/fake sessions. */
  token?: number;
}

/** A prompt for one object, in image (matrix) pixel coordinates. */
export interface SamPrompt {
  /** Box prompt `[x0,y0,x1,y1]` (issue #90's primary affordance). */
  box?: { x0: number; y0: number; x1: number; y1: number };
  /** Point prompts; `label` 1 = positive (include), 0 = negative (exclude). */
  points?: { x: number; y: number; label: 0 | 1 }[];
}

/** A decoded mask, binary (0/1), at image (matrix) resolution. */
export interface SamMaskResult {
  mask: Uint8Array;
  width: number;
  height: number;
  /** Model-predicted IoU quality score for the chosen mask. */
  iou: number;
}

/**
 * Where an image sits in a model's square input, and how image coordinates map
 * there: SAM1 and micro-sam2 fit the longest side and pad the bottom/right, stock
 * SAM 2.1 stretches the image to the square.
 */
export interface SamInputGeometry {
  /** The model's input side (1024). */
  size: number;
  imageWidth: number;
  imageHeight: number;
  /** Image → input coordinate scale per axis. */
  sx: number;
  sy: number;
  /** The part of the input square the image covers (the rest is padding). */
  contentWidth: number;
  contentHeight: number;
}

/**
 * An encoded image's feature map (`(1, C, H, W)`, 256 × 64 × 64 for SAM1 and SAM2),
 * covering the model's whole input square: the classifiers sample it per pixel and
 * average it per object.
 */
export interface SamFeatureMap {
  data: Float32Array;
  dims: number[];
  geometry: SamInputGeometry;
}

/** Per-channel (RGB) intensities mapped to 0 and 1 before a micro-sam2 encoder. */
export interface SamIntensityBounds {
  lower: number[];
  upper: number[];
}

/** micro-sam's automatic-segmentation post-processing parameters (`DEFAULT_POSTPROCESSING`). */
export interface SamAutoSegmentParams {
  /** Foreground probability above which a pixel is part of an object. */
  foregroundThreshold: number;
  /** Particle density (after smoothing) above which a pixel seeds an object. */
  densityThreshold: number;
  /** Objects smaller than this (pixels / voxels) are dropped and re-flooded. 0 keeps all. */
  minSize: number;
  /** Gaussian smoothing of the density, in pixels. */
  sigma: number;
  /** Flow-following steps per particle. */
  nIter: number;
  /** Step size of the flow integration. */
  dt: number;
  /** Weight of the foreground probability in the watershed height map (the rest is distance). */
  foregroundWeight: number;
}

/**
 * micro-sam's automatic segmentation with its instance decoder (`InstanceSegmentationWithDecoder.generate`):
 * seeds where both distances are small inside the foreground, grown over the boundary distances.
 */
export interface SamDecoderSegmentParams {
  /** Centre-distance prediction below which a pixel can seed an object. */
  centerDistanceThreshold: number;
  /** Boundary-distance prediction below which a pixel can seed an object. */
  boundaryDistanceThreshold: number;
  /** Foreground probability above which a pixel is part of an object. */
  foregroundThreshold: number;
  /** Gaussian smoothing of the foreground probability, in pixels. */
  foregroundSmoothing: number;
  /** Gaussian smoothing of the two distance predictions, in pixels. */
  distanceSmoothing: number;
  /** Objects smaller than this (pixels) are dropped. 0 keeps all. */
  minSize: number;
}

/** micro-sam's defaults for {@link SamDecoderSegmentParams}. */
export const SAM_DECODER_SEGMENT_DEFAULTS: Readonly<SamDecoderSegmentParams> = {
  centerDistanceThreshold: 0.5,
  boundaryDistanceThreshold: 0.5,
  foregroundThreshold: 0.5,
  foregroundSmoothing: 1,
  distanceSmoothing: 1.6,
  minSize: 0,
};

/** An instance label image (0 = background): `depth` slices of `width × height`, z-major. */
export interface SamLabelImage {
  labels: Uint32Array;
  width: number;
  height: number;
  depth: number;
}

/** Reads slice `z` of a stack as RGBA (a fresh buffer each call: it may be transferred). */
export type SamFrameReader = (z: number) => Promise<{ data: Uint8ClampedArray; width: number; height: number }>;

/** One object's mask on one frame of a propagation. */
export interface SamTrackMask extends SamMaskResult {
  /** False when the model says the object is not on this frame (the mask is then empty). */
  present: boolean;
}

/**
 * Promptable-SAM inference backend. Lifecycle: `loadModel` once, `embed` once
 * per image, `decode` per prompt.
 */
/** Per-call options of a SAM session: `signal` cancels the call. It then rejects with an
 *  `AbortError` at once, and the model stops at its next step (between graph runs). */
export interface SamCallOptions {
  signal?: AbortSignal;
}

/** {@link ISamSession.embed}'s options. */
export interface SamEmbedOptions extends SamCallOptions {
  /**
   * The intensity normalisation of a model that normalises each image to its own percentiles
   * (micro-sam2): these bounds instead of the image's, so tiles of one image are normalised
   * alike (as micro-sam normalises the whole image before tiling). Ignored by other models.
   */
  bounds?: SamIntensityBounds | null;
}

export interface ISamSession {
  /** Load the model; `onProgress` reports encoder-download fraction (0..1). */
  loadModel(model: SamModelDef, onProgress?: (fraction: number) => void): Promise<void>;
  isLoaded(): boolean;
  /** Run the encoder on an RGBA image; returns a cacheable embedding. */
  embed(
    image: { data: Uint8ClampedArray; width: number; height: number },
    opts?: SamEmbedOptions,
  ): Promise<SamEmbedding>;
  /** Run the decoder for one prompt against a cached embedding. */
  decode(embedding: SamEmbedding, prompt: SamPrompt): Promise<SamMaskResult>;
  /** The feature map behind an embedding, for the pixel and object classifiers.
   *  Optional: sessions without it cannot classify. */
  featureMap?(embedding: SamEmbedding, opts?: SamCallOptions): Promise<SamFeatureMap>;
  dispose(): void;
}

/**
 * A session that can propagate prompts through a z-stack or a time series (a
 * SAM2-family model with its memory graphs). One propagation ("track") at a time
 * per caller: open it, encode each frame before decoding on it, prompt the seed
 * frame once per object, then step every object frame by frame away from it.
 */
export interface ISamStackSession extends ISamSession {
  /** Whether the loaded model can propagate (it has its memory graphs and parameters). */
  canPropagate(): boolean;
  /** Start a propagation over `numFrames` frames; resolves to its id. `bounds`: the
   *  stack's intensity normalisation (micro-sam2: percentiles over the volume); absent,
   *  the first frame encoded fixes it. */
  openTrack(numFrames: number, bounds?: SamIntensityBounds | null): Promise<number>;
  /** Encode one frame (RGBA). */
  encodeTrackFrame(
    track: number,
    frame: number,
    image: { data: Uint8ClampedArray; width: number; height: number },
    opts?: SamCallOptions,
  ): Promise<void>;
  /** Segment object `objectId` on its prompted frame; that frame becomes its conditioning memory. */
  promptTrack(
    track: number,
    objectId: number,
    frame: number,
    prompt: SamPrompt,
    opts?: SamCallOptions,
  ): Promise<SamTrackMask>;
  /** Segment object `objectId` on `frame` from its memory (`reverse`: towards frame 0). */
  stepTrack(
    track: number,
    objectId: number,
    frame: number,
    reverse: boolean,
    opts?: SamCallOptions,
  ): Promise<SamTrackMask>;
  /** Forget the tracked memories around the prompts (keep the prompts), between the two directions. */
  clearTracked(track: number): Promise<void>;
  closeTrack(track: number): Promise<void>;

  /** Whether the loaded model has the automatic-segmentation (UniSAM2) head. */
  canSegmentAutomatically(): boolean;
  /** Automatic instance segmentation of an encoded 2-D image (labels at its size). */
  autoSegment(
    embedding: SamEmbedding,
    params: SamAutoSegmentParams,
    opts?: SamCallOptions,
  ): Promise<SamLabelImage>;
  /**
   * Automatic 3-D instance segmentation of a `depth`-slice stack, read slice by slice
   * through `read`. `bounds`: the volume's intensity normalisation.
   */
  autoSegmentVolume(
    depth: number,
    read: SamFrameReader,
    params: SamAutoSegmentParams,
    opts?: { bounds?: SamIntensityBounds | null; signal?: AbortSignal; onProgress?: (fraction: number) => void },
  ): Promise<SamLabelImage>;
}

/**
 * A SAM1 session whose model has micro-sam's instance decoder ({@link SamModelDef.aisDecoderUrl}):
 * automatic segmentation of an encoded image, as micro-sam's for micro-sam v1 and patho-sam.
 */
export interface ISamDecoderSession extends ISamSession {
  /** Whether the loaded model has the instance decoder. */
  hasInstanceDecoder(): boolean;
  /** Every object of an encoded image (labels at the image's size). */
  segmentInstances(
    embedding: SamEmbedding,
    params: SamDecoderSegmentParams,
    opts?: SamCallOptions & { onProgress?: (fraction: number) => void },
  ): Promise<SamLabelImage>;
}

/** True when `session`'s model segments automatically with micro-sam's instance decoder. */
export function hasInstanceDecoder(session: ISamSession | null | undefined): session is ISamDecoderSession {
  return (
    !!session &&
    typeof (session as ISamDecoderSession).segmentInstances === 'function' &&
    (session as ISamDecoderSession).hasInstanceDecoder()
  );
}

/** True when `session` can propagate prompts through a stack. */
export function isStackSession(session: ISamSession | null | undefined): session is ISamStackSession {
  return (
    !!session &&
    typeof (session as ISamStackSession).openTrack === 'function' &&
    (session as ISamStackSession).canPropagate()
  );
}

/** True when `session` has a model with the automatic-segmentation head loaded. */
export function canSegmentAutomatically(session: ISamSession | null | undefined): session is ISamStackSession {
  return (
    !!session &&
    typeof (session as ISamStackSession).autoSegment === 'function' &&
    (session as ISamStackSession).canSegmentAutomatically()
  );
}
