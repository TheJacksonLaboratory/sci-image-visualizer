import type { SamPrompt } from '../../contracts/sam.contract';
import {
  Sam2DecoderOutput,
  Sam2Features,
  Tensor32,
  addChannelVector,
  buildSam2Prompt,
  chwToTokens,
  logitsToImageMask,
  tokensToChw,
  type Sam2Geometry,
} from './sam2-onnx-core';

/**
 * Propagation of SAM2 prompts through a z-stack or a time series: the memory bank,
 * ported from Hugging Face `Sam2VideoModel` (`_prepare_memory_conditioned_features`,
 * `_gather_memory_frame_outputs`, `_get_object_pointers`, `_encode_new_memory`).
 *
 * The four graphs (vision encoder, mask decoder, memory attention, memory encoder)
 * are behind {@link Sam2Graphs}; the bank — which frames' memories a frame attends
 * to, their temporal encodings, the object pointers and their sine encodings — is
 * plain arithmetic on frame indices and lives here, as the export intends
 * (browser-onnx-tools `export_sam_video_onnx.py`: "memory bank assembly is done in
 * JS"). DOM-free and graph-agnostic, so it runs in the SAM worker, in-process, and
 * against fake graphs in the specs.
 *
 * Usage: {@link encodeFrame} each frame once, {@link addPrompt} on the prompted
 * frame (one call per object), then {@link track} every object frame by frame,
 * away from the prompt in each direction.
 */

/** The bank geometry from the model's `constants.json`. */
export interface Sam2Constants {
  image_size: number;
  /** Per FPN level `[h, w]`; the last is the memory level (64×64 for SAM 2.1). */
  backbone_feature_sizes: number[][];
  hidden_dim: number;
  mem_dim: number;
  num_maskmem: number;
  max_object_pointers_in_encoder: number;
  /** -1 = every conditioning frame is used. */
  max_cond_frame_num: number;
  enable_temporal_pos_encoding_for_object_pointers: boolean;
}

/** The learned constants of the bank that are in no graph (from the model's `bank_constants.json`). */
export interface Sam2MemoryParams {
  /** `(hidden,)`: added to `feats2` on a frame decoded without memory. */
  no_memory_embedding: number[];
  /** `(num_maskmem, mem_dim)`: added to a memory block's position encoding. */
  memory_temporal_positional_encoding: number[][];
  /** Projects an object pointer's 1-D sine encoding to `mem_dim`; null = identity. */
  object_pointer_tpos_proj: { weight: number[][]; bias: number[] } | null;
}

/** The four graphs, as the tracker calls them. */
export interface Sam2Graphs {
  /** `pixel_values (1,3,S,S)` → features (tagged with the image's geometry). */
  encode(pixels: Float32Array, geometry: Sam2Geometry): Promise<Sam2Features>;
  /**
   * Features (feats2 already memory-conditioned or no-memory-embedded) + prompt → one
   * mask: the single-mask output when `single` (a box or several points), else the
   * best of the multimask output.
   */
  decode(
    feats: Tensor32[],
    points: Float32Array,
    labels: Int32Array,
    numPoints: number,
    single: boolean,
  ): Promise<Sam2DecoderOutput>;
  /** Memory attention: current tokens + bank → conditioned tokens (channels last). */
  attend(
    current: Tensor32,
    currentPos: Tensor32,
    spatial: Tensor32,
    spatialPos: Tensor32,
    pointer: Tensor32,
    pointerPos: Tensor32,
  ): Promise<Float32Array>;
  /** Memory encoder: raw feats2 + high-res mask logits → memory tokens + position encoding. */
  memorize(
    feats2: Tensor32,
    highResMasks: Tensor32,
    objectScore: number,
    isMaskFromPoints: boolean,
  ): Promise<{ tokens: Tensor32; pos: Tensor32 }>;
}

/** One object's result on one frame. */
export interface Sam2FrameMask {
  /** 0/1 mask at the frame's pixel size. */
  mask: Uint8Array;
  width: number;
  height: number;
  /** The model's estimate of the mask's IoU. */
  iou: number;
  /** False when the model says the object is not on this frame (the mask is then empty). */
  present: boolean;
}

/** What the bank keeps of an object on a frame. */
interface FrameMemory {
  /** `(H·W, 1, mem_dim)`; null once the frame is too far to be a memory block. */
  tokens: Tensor32 | null;
  pos: Tensor32 | null;
  /** `(hidden,)`. */
  pointer: Float32Array;
}

/** The memory attention's bank inputs for one object on one frame. */
export interface Sam2Bank {
  spatial: Tensor32;
  spatialPos: Tensor32;
  pointer: Tensor32;
  pointerPos: Tensor32;
}

interface ObjectState {
  cond: Map<number, FrameMemory>;
  nonCond: Map<number, FrameMemory>;
}

/**
 * The bank constants as a model ships them: `bank_constants.json` (ONNX-CONTRACT §3:
 * `no_memory_embedding`, `memory_temporal_positional_encoding`, `tpos_proj_weight`,
 * `tpos_proj_bias`), or the same in {@link Sam2MemoryParams} form.
 */
export function parseBankConstants(json: unknown): Sam2MemoryParams {
  const j = json as Record<string, unknown>;
  if (!j || !Array.isArray(j['no_memory_embedding']) || !Array.isArray(j['memory_temporal_positional_encoding'])) {
    throw new Error('bank constants: no_memory_embedding / memory_temporal_positional_encoding missing');
  }
  const flat = (v: unknown): number[] => (Array.isArray(v) ? (v as unknown[]).flat(4) : []) as number[];
  // Tolerate the PyTorch shapes ((1,1,256), (7,1,1,64)) as well as flat rows.
  const tpos = (j['memory_temporal_positional_encoding'] as unknown[]).map((r) => flat(r));
  let proj: Sam2MemoryParams['object_pointer_tpos_proj'] = null;
  if (Array.isArray(j['tpos_proj_weight'])) {
    proj = { weight: (j['tpos_proj_weight'] as unknown[]).map((r) => flat(r)), bias: flat(j['tpos_proj_bias']) };
  } else if (j['object_pointer_tpos_proj']) {
    proj = j['object_pointer_tpos_proj'] as Sam2MemoryParams['object_pointer_tpos_proj'];
  }
  return {
    no_memory_embedding: flat(j['no_memory_embedding']),
    memory_temporal_positional_encoding: tpos,
    object_pointer_tpos_proj: proj,
  };
}

/** Shape-check the bank geometry and the learned constants against each other. */
export function validateSam2Params(c: Sam2Constants, p: Sam2MemoryParams): void {
  if (p.no_memory_embedding?.length !== c.hidden_dim) {
    throw new Error(`bank constants: no_memory_embedding must have ${c.hidden_dim} entries`);
  }
  const t = p.memory_temporal_positional_encoding;
  if (!Array.isArray(t) || t.length !== c.num_maskmem || t.some((r) => r.length !== c.mem_dim)) {
    throw new Error(`bank constants: memory_temporal_positional_encoding must be ${c.num_maskmem}×${c.mem_dim}`);
  }
  const proj = p.object_pointer_tpos_proj;
  if (c.enable_temporal_pos_encoding_for_object_pointers && proj) {
    if (proj.weight.length !== c.mem_dim || proj.weight.some((r) => r.length !== c.hidden_dim)) {
      throw new Error(`bank constants: tpos_proj_weight must be ${c.mem_dim}×${c.hidden_dim}`);
    }
    if (proj.bias.length !== c.mem_dim)
      throw new Error(`bank constants: tpos_proj_bias must have ${c.mem_dim} entries`);
  }
}

/**
 * 1-D sine position encoding of `positions` (Transformer style, as HF `get_1d_sine_pe`):
 * `dim/2` sines then `dim/2` cosines per position.
 */
export function sinePositionEncoding(positions: number[], dim: number, temperature = 10000): Float32Array[] {
  const half = dim / 2;
  const dimT = new Float64Array(half);
  for (let k = 0; k < half; k++) dimT[k] = Math.pow(temperature, (2 * Math.floor(k / 2)) / half);
  return positions.map((p) => {
    const out = new Float32Array(dim);
    for (let k = 0; k < half; k++) {
      out[k] = Math.sin(p / dimT[k]);
      out[half + k] = Math.cos(p / dimT[k]);
    }
    return out;
  });
}

/** The tracker. One instance per propagation run (one image/stack, one model). */
export class Sam2Tracker {
  private readonly frames = new Map<number, Sam2Features>();
  private readonly objects = new Map<number, ObjectState>();
  private readonly memHw: [number, number];

  constructor(
    private readonly graphs: Sam2Graphs,
    private readonly constants: Sam2Constants,
    private readonly params: Sam2MemoryParams,
    /** Total frames (slices or time points) of the stack. */
    private readonly numFrames: number,
    /** Frame features kept (LRU). Memory blocks are separate; only frames still being decoded need features. */
    private readonly maxCachedFrames = 2,
  ) {
    validateSam2Params(constants, params);
    const top = constants.backbone_feature_sizes[constants.backbone_feature_sizes.length - 1];
    this.memHw = [top[0], top[1]];
  }

  /** Encode a frame once; later calls for the same index are free. */
  async encodeFrame(
    index: number,
    pixels: () => Promise<Float32Array> | Float32Array,
    geometry: Sam2Geometry,
  ): Promise<void> {
    if (this.frames.has(index)) {
      const f = this.frames.get(index)!;
      this.frames.delete(index);
      this.frames.set(index, f); // most recent
      return;
    }
    const feats = await this.graphs.encode(await pixels(), geometry);
    this.frames.set(index, feats);
    while (this.frames.size > this.maxCachedFrames) {
      this.frames.delete(this.frames.keys().next().value as number);
    }
  }

  /** Whether frame `index`'s features are cached. */
  hasFrame(index: number): boolean {
    return this.frames.has(index);
  }

  /** Object ids with a prompt. */
  objectIds(): number[] {
    return [...this.objects.keys()];
  }

  /**
   * Segment object `objectId` on its prompted frame and store that frame as a
   * conditioning memory. The frame must be encoded.
   */
  async addPrompt(
    objectId: number,
    frame: number,
    prompt: SamPrompt,
    checkpoint: () => Promise<void> = () => Promise.resolve(),
  ): Promise<Sam2FrameMask> {
    const feats = this.features(frame);
    const decoderFeats = [
      feats.feats[0],
      feats.feats[1],
      addChannelVector(feats.feats[2], this.params.no_memory_embedding),
    ];
    const p = buildSam2Prompt(prompt, feats.geometry);
    // SAM2's video predictor: one mask for a box or ≥ 2 points, the best of three for a click.
    const single = !!prompt.box || (prompt.points?.length ?? 0) >= 2;
    const out = await this.graphs.decode(decoderFeats, p.points, p.labels, p.numPoints, single);
    await checkpoint();
    // is_mask_from_pts false, as on a tracked frame: true binarises the mask before it enters
    // memory (SAM2's stock video predictor), while micro-sam's leaves
    // `binarize_mask_from_pts_for_mem_enc` off and keeps the sigmoid (browser-onnx-tools README).
    const mem = await this.graphs.memorize(feats.feats[2], out.highResMasks, out.objectScore, false);
    const state = this.objects.get(objectId) ?? { cond: new Map(), nonCond: new Map() };
    state.nonCond.delete(frame);
    state.cond.set(frame, { tokens: mem.tokens, pos: mem.pos, pointer: out.objectPointer });
    this.objects.set(objectId, state);
    return this.toMask(out, feats);
  }

  /**
   * Segment object `objectId` on `frame` from its memory (no prompt), and store the
   * result as a memory for the frames after it. `reverse`: tracking towards frame 0.
   */
  async track(
    objectId: number,
    frame: number,
    reverse: boolean,
    checkpoint: () => Promise<void> = () => Promise.resolve(),
  ): Promise<Sam2FrameMask> {
    const state = this.objects.get(objectId);
    if (!state || state.cond.size === 0) throw new Error(`object ${objectId} has no prompt`);
    const feats = this.features(frame);
    const [h, w] = this.memHw;
    const bank = this.bankFor(state, frame, reverse);
    const current = chwToTokens(feats.feats[2]);
    const currentPos = chwToTokens(feats.pos[2]);
    const conditioned = await this.graphs.attend(
      current,
      currentPos,
      bank.spatial,
      bank.spatialPos,
      bank.pointer,
      bank.pointerPos,
    );
    await checkpoint();
    const pixFeat = tokensToChw(conditioned, this.constants.hidden_dim, h, w);
    const p = buildSam2Prompt(null, feats.geometry);
    const out = await this.graphs.decode(
      [feats.feats[0], feats.feats[1], pixFeat],
      p.points,
      p.labels,
      p.numPoints,
      false,
    );
    await checkpoint();
    const mem = await this.graphs.memorize(feats.feats[2], out.highResMasks, out.objectScore, false);
    state.nonCond.set(frame, { tokens: mem.tokens, pos: mem.pos, pointer: out.objectPointer });
    this.prune(state, frame, reverse);
    return this.toMask(out, feats);
  }

  /**
   * Forget every object's tracked (non-prompted) memories within `num_maskmem` frames of
   * its prompts, as micro-sam does when a pass reaches a prompted frame
   * (`clear_non_cond_mem_around_input`). Call between the two directions of a propagation.
   * Frames farther away keep their object pointer, which the pass towards frame 0 still
   * attends to, but not their spatial memory, which is out of its reach.
   */
  clearTracked(): void {
    const reach = this.constants.num_maskmem;
    for (const s of this.objects.values()) {
      const prompted = [...s.cond.keys()];
      for (const [f, mem] of s.nonCond) {
        if (prompted.some((p) => Math.abs(f - p) <= reach)) {
          s.nonCond.delete(f);
        } else {
          mem.tokens = null;
          mem.pos = null;
        }
      }
    }
  }

  /** Forget every object (the frame features stay cached). */
  resetObjects(): void {
    this.objects.clear();
  }

  /** Drop everything. */
  dispose(): void {
    this.frames.clear();
    this.objects.clear();
  }

  // ── bank assembly ────────────────────────────────────────────────────────

  /**
   * The memory attention inputs for `frame`: the spatial memory of every
   * conditioning frame (temporal offset 0) and of the `num_maskmem - 1` frames just
   * before it in the tracking direction, then the object pointers.
   * Exposed for the specs.
   */
  assembleBank(objectId: number, frame: number, reverse: boolean): Sam2Bank {
    const state = this.objects.get(objectId);
    if (!state) throw new Error(`object ${objectId} has no prompt`);
    return this.bankFor(state, frame, reverse);
  }

  private bankFor(state: ObjectState, frame: number, reverse: boolean): Sam2Bank {
    const c = this.constants;
    const blocks: { offset: number; mem: FrameMemory }[] = [];
    for (const mem of this.selectCond(state, frame).values()) blocks.push({ offset: 0, mem });
    for (let r = c.num_maskmem - 1; r > 0; r--) {
      const prev = reverse ? frame + r : frame - r;
      const mem = state.nonCond.get(prev);
      if (mem?.tokens) blocks.push({ offset: r, mem });
    }
    const memDim = c.mem_dim;
    const nTok = blocks.reduce((n, b) => n + b.mem.tokens!.dims[0], 0);
    const spatial = new Float32Array(nTok * memDim);
    const spatialPos = new Float32Array(nTok * memDim);
    let o = 0;
    for (const { offset, mem } of blocks) {
      // Offset 0 (a conditioning frame) reads row -1, i.e. the last: upstream indexes
      // `memory_temporal_positional_encoding[offset - 1]` with Python's negative index.
      const tpos = this.params.memory_temporal_positional_encoding[(offset - 1 + c.num_maskmem) % c.num_maskmem];
      spatial.set(mem.tokens!.data, o);
      const pos = mem.pos!.data;
      const n = mem.tokens!.dims[0];
      for (let i = 0; i < n; i++) {
        const base = o + i * memDim;
        for (let k = 0; k < memDim; k++) spatialPos[base + k] = pos[i * memDim + k] + tpos[k];
      }
      o += n * memDim;
    }

    const { offsets, pointers, maxPointers } = this.selectPointers(state, frame, reverse);
    const tokensPerPointer = c.hidden_dim / memDim;
    const pointer = new Float32Array(pointers.length * tokensPerPointer * memDim);
    const pointerPos = new Float32Array(pointer.length);
    const encodings = this.pointerEncodings(offsets, maxPointers);
    pointers.forEach((ptr, j) => {
      for (let s = 0; s < tokensPerPointer; s++) {
        const dst = (j * tokensPerPointer + s) * memDim;
        pointer.set(ptr.subarray(s * memDim, (s + 1) * memDim), dst);
        pointerPos.set(encodings[j], dst);
      }
    });
    const nPtr = pointers.length * tokensPerPointer;
    return {
      spatial: { data: spatial, dims: [nTok, 1, memDim] },
      spatialPos: { data: spatialPos, dims: [nTok, 1, memDim] },
      pointer: { data: pointer, dims: [nPtr, 1, memDim] },
      pointerPos: { data: pointerPos, dims: [nPtr, 1, memDim] },
    };
  }

  /** The conditioning frames a frame attends to: all, or the `max_cond_frame_num` closest. */
  private selectCond(state: ObjectState, frame: number): Map<number, FrameMemory> {
    const max = this.constants.max_cond_frame_num;
    if (max < 0 || state.cond.size <= max) return state.cond;
    const sorted = [...state.cond.keys()].sort((a, b) => Math.abs(a - frame) - Math.abs(b - frame) || a - b);
    return new Map(sorted.slice(0, max).map((f) => [f, state.cond.get(f)!]));
  }

  /** Object pointers: conditioning frames not ahead of `frame`, then up to `max - 1` tracked frames back. */
  private selectPointers(
    state: ObjectState,
    frame: number,
    reverse: boolean,
  ): { offsets: number[]; pointers: Float32Array[]; maxPointers: number } {
    const sign = reverse ? -1 : 1;
    const maxPointers = Math.min(this.numFrames, this.constants.max_object_pointers_in_encoder);
    const offsets: number[] = [];
    const pointers: Float32Array[] = [];
    for (const [t, mem] of state.cond) {
      if (reverse ? t >= frame : t <= frame) {
        offsets.push((frame - t) * sign);
        pointers.push(mem.pointer);
      }
    }
    for (let d = 1; d < maxPointers; d++) {
      const ref = reverse ? frame + d : frame - d;
      if (ref < 0 || ref >= this.numFrames) break;
      const mem = state.nonCond.get(ref);
      if (mem) {
        offsets.push(d);
        pointers.push(mem.pointer);
      }
    }
    return { offsets, pointers, maxPointers };
  }

  /** Each pointer's temporal encoding (projected to mem_dim), or zeros when disabled. */
  private pointerEncodings(offsets: number[], maxPointers: number): Float32Array[] {
    const c = this.constants;
    if (!c.enable_temporal_pos_encoding_for_object_pointers) {
      return offsets.map(() => new Float32Array(c.mem_dim));
    }
    const maxDiff = Math.max(1, maxPointers - 1);
    const proj = this.params.object_pointer_tpos_proj;
    // Upstream encodes at `hidden_dim` when it projects (proj_tpos_enc_in_obj_ptrs),
    // and directly at `mem_dim` when it does not.
    const pe = sinePositionEncoding(
      offsets.map((d) => d / maxDiff),
      proj ? c.hidden_dim : c.mem_dim,
    );
    if (!proj) return pe;
    return pe.map((v) => {
      const out = new Float32Array(c.mem_dim);
      for (let r = 0; r < c.mem_dim; r++) {
        const row = proj.weight[r];
        let s = proj.bias[r];
        for (let k = 0; k < row.length; k++) s += row[k] * v[k];
        out[r] = s;
      }
      return out;
    });
  }

  /** Drop the spatial memory of tracked frames too far behind to be a memory block again. */
  private prune(state: ObjectState, frame: number, reverse: boolean): void {
    const keep = this.constants.num_maskmem - 1;
    for (const [f, mem] of state.nonCond) {
      const behind = reverse ? f - frame : frame - f;
      if (behind > keep && mem.tokens) {
        mem.tokens = null;
        mem.pos = null;
      }
    }
  }

  private features(frame: number): Sam2Features {
    const f = this.frames.get(frame);
    if (!f) throw new Error(`frame ${frame} is not encoded`);
    return f;
  }

  private toMask(out: Sam2DecoderOutput, feats: Sam2Features): Sam2FrameMask {
    const g = feats.geometry;
    const present = out.objectScore > 0;
    const mask = present
      ? logitsToImageMask(out.highResMasks.data, g)
      : new Uint8Array(g.imageWidth * g.imageHeight);
    return { mask, width: g.imageWidth, height: g.imageHeight, iou: out.iou, present };
  }
}
