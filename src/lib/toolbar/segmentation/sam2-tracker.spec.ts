import { countMask } from '../../spatial/spatial-selection';
import {
  SAM2_LABEL_BOX_BOTTOM_RIGHT,
  SAM2_LABEL_BOX_TOP_LEFT,
  SAM2_LABEL_NOT_A_POINT,
  addChannelVector,
  buildSam2Prompt,
  chwToTokens,
  logitsToImageMask,
  percentileBounds,
  preprocessSam2,
  resamplePlane,
  resizeLogitsToMask,
  sam2Geometry,
  tokensToChw,
  type Tensor32,
} from './sam2-onnx-core';
import {
  Sam2Tracker,
  parseBankConstants,
  sinePositionEncoding,
  validateSam2Params,
  type Sam2Constants,
  type Sam2Graphs,
  type Sam2MemoryParams,
} from './sam2-tracker';

describe('sam2-onnx-core', () => {
  it('sam2Geometry: square stretches, longest keeps the aspect and pads', () => {
    const sq = sam2Geometry(100, 200, 1024, 'square');
    expect([sq.sx, sq.sy, sq.contentWidth, sq.contentHeight]).toEqual([10.24, 5.12, 1024, 1024]);
    const lg = sam2Geometry(100, 200, 1024, 'longest');
    expect([lg.sx, lg.sy, lg.contentWidth, lg.contentHeight]).toEqual([5.12, 5.12, 512, 1024]);
  });

  it('preprocessSam2 normalises with the ImageNet mean/std; padding is image-space 0', () => {
    const w = 2;
    const h = 1;
    const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
    const chw = preprocessSam2(rgba, sam2Geometry(w, h, 4, 'longest'));
    expect(chw).toHaveLength(3 * 16);
    // Rows 0-1 hold the image (4×2 content), rows 2-3 are padding.
    expect(chw[0]).toBeCloseTo((1 - 0.485) / 0.229, 5);
    expect(chw[16 + 7]).toBeCloseTo((1 - 0.456) / 0.224, 5);
    expect(chw[8]).toBeCloseTo(-0.485 / 0.229, 5);
    const sq = preprocessSam2(rgba, sam2Geometry(w, h, 4, 'square'));
    expect(sq[15]).toBeCloseTo((1 - 0.485) / 0.229, 5);
  });

  it('percentileBounds matches numpy (linear) and preprocessSam2 clips to it', () => {
    // Values 0..99 in R → p2 = 1.98, p98 = 97.02.
    const rgba = new Uint8ClampedArray(100 * 4);
    for (let i = 0; i < 100; i++) rgba[i * 4] = i;
    const b = percentileBounds(rgba, 100, 1);
    expect(b.lower[0]).toBeCloseTo(1.98, 6);
    expect(b.upper[0]).toBeCloseTo(97.02, 6);
    const chw = preprocessSam2(rgba, sam2Geometry(100, 1, 100, 'longest'), b);
    expect(chw[0]).toBeCloseTo(-0.485 / 0.229, 5);
    expect(chw[99]).toBeCloseTo((1 - 0.485) / 0.229, 5);
  });

  it('resamplePlane matches torch interpolate(bilinear, antialias=True)', () => {
    // Reference values from torch 2.x F.interpolate(..., align_corners=False, antialias=True).
    const close = (got: Float32Array, want: number[]) => want.forEach((v, i) => expect(got[i]).toBeCloseTo(v, 5));
    close(resamplePlane(Float32Array.from([0, 4]), 2, 1, 4, 1), [0, 1, 3, 4]);
    close(resamplePlane(Float32Array.from([0, 2, 4, 6]), 4, 1, 2, 1), [1.4285714, 4.5714287]);
    close(resamplePlane(Float32Array.from([0, 2, 4, 6, 8]), 5, 1, 3, 1), [0.8571428, 4, 7.1428566]);
  });

  it('buildSam2Prompt: box corners first (labels 2, 3), points scaled per axis', () => {
    const p = buildSam2Prompt(
      { box: { x0: 50, y0: 40, x1: 10, y1: 20 }, points: [{ x: 25, y: 50, label: 0 }] },
      sam2Geometry(100, 200, 1024, 'square'),
    );
    expect(p.numPoints).toBe(3);
    expect(Array.from(p.labels)).toEqual([SAM2_LABEL_BOX_TOP_LEFT, SAM2_LABEL_BOX_BOTTOM_RIGHT, 0]);
    const expected = [102.4, 102.4, 512, 204.8, 256, 256];
    Array.from(p.points).forEach((v, i) => expect(v).toBeCloseTo(expected[i], 3));
  });

  it('buildSam2Prompt: no prompt is one not-a-point slot', () => {
    const p = buildSam2Prompt(null, { sx: 1, sy: 1 });
    expect(p.numPoints).toBe(1);
    expect(Array.from(p.labels)).toEqual([SAM2_LABEL_NOT_A_POINT]);
  });

  it('logitsToImageMask crops the padding before resizing', () => {
    // 4×4 logits, image 2×1 fitted longest → content 4×2 (top half). Top-left quadrant positive.
    const logits = new Float32Array(16).fill(-1);
    logits[0] = logits[1] = logits[4] = logits[5] = 1;
    const m = logitsToImageMask(logits, sam2Geometry(2, 1, 4, 'longest'));
    expect(Array.from(m)).toEqual([1, 0]);
  });

  it('chwToTokens / tokensToChw round-trip, and addChannelVector adds per channel', () => {
    const t: Tensor32 = { data: Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]), dims: [1, 2, 2, 2] };
    const tok = chwToTokens(t);
    expect(tok.dims).toEqual([4, 1, 2]);
    expect(Array.from(tok.data)).toEqual([1, 5, 2, 6, 3, 7, 4, 8]);
    expect(Array.from(tokensToChw(tok.data, 2, 2, 2).data)).toEqual(Array.from(t.data));
    expect(() => tokensToChw(tok.data, 3, 2, 2)).toThrow();
    expect(Array.from(addChannelVector(t, [10, 100]).data)).toEqual([11, 12, 13, 14, 105, 106, 107, 108]);
    expect(() => addChannelVector(t, [1])).toThrow();
  });

  it('resizeLogitsToMask binarizes at the threshold and scales to the image size', () => {
    // Left half positive on a 4×4 grid → left half of an 8×2 image.
    const logits = Float32Array.from([5, 5, -5, -5, 5, 5, -5, -5, 5, 5, -5, -5, 5, 5, -5, -5]);
    const m = resizeLogitsToMask(logits, 4, 4, 8, 2);
    expect(Array.from(m.subarray(0, 8))).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
    expect(countMask(m)).toBe(8);
  });
});

// ── tracker against fake graphs ───────────────────────────────────────────────

const C: Sam2Constants = {
  image_size: 8,
  backbone_feature_sizes: [
    [4, 4],
    [2, 2],
    [2, 2],
  ],
  hidden_dim: 8,
  mem_dim: 2,
  num_maskmem: 3,
  max_object_pointers_in_encoder: 4,
  max_cond_frame_num: -1,
  enable_temporal_pos_encoding_for_object_pointers: true,
};

const P: Sam2MemoryParams = {
  no_memory_embedding: [0, 0, 0, 0, 0, 0, 0, 0],
  memory_temporal_positional_encoding: [
    [10, 10],
    [20, 20],
    [30, 30],
  ],
  object_pointer_tpos_proj: null,
};

/**
 * Fake graphs: a frame's features are filled with its index, memories carry that
 * index (plus 100 when encoded with is_mask_from_pts, which micro-sam never does),
 * attention passes the current tokens through, and the decoder echoes them into the
 * pointer, so a bank shows which frames went into it.
 */
function fakeGraphs(score = (frame: number) => (frame >= 0 ? 1 : -1)) {
  const calls: {
    attend: { spatial: Tensor32; spatialPos: Tensor32; pointer: Tensor32; pointerPos: Tensor32 }[];
    single: boolean[];
  } = { attend: [], single: [] };
  const fill = (v: number, dims: number[]): Tensor32 => ({
    data: new Float32Array(dims.reduce((a, b) => a * b, 1)).fill(v),
    dims,
  });
  const graphs: Sam2Graphs = {
    async encode(pixels, geometry) {
      const f = pixels[0];
      return {
        feats: [fill(f, [1, 8, 4, 4]), fill(f, [1, 8, 2, 2]), fill(f, [1, 8, 2, 2])],
        pos: [fill(0, [1, 8, 4, 4]), fill(0, [1, 8, 2, 2]), fill(0.5, [1, 8, 2, 2])],
        geometry,
      };
    },
    async decode(feats, _p, _l, _n, single) {
      calls.single.push(single);
      const f = feats[2].data[0];
      const hi = fill(-1, [1, 1, 8, 8]);
      for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) hi.data[y * 8 + x] = 1;
      return { highResMasks: hi, iou: 0.9, objectPointer: new Float32Array(8).fill(f), objectScore: score(f) };
    },
    async attend(current, currentPos, spatial, spatialPos, pointer, pointerPos) {
      calls.attend.push({ spatial, spatialPos, pointer, pointerPos });
      return current.data.slice();
    },
    async memorize(feats2, _hi, _score, fromPoints) {
      const v = feats2.data[0] + (fromPoints ? 100 : 0);
      return { tokens: fill(v, [4, 1, 2]), pos: fill(1, [4, 1, 2]) };
    },
  };
  return { graphs, calls };
}

async function encodeAll(t: Sam2Tracker, frames: number[]) {
  for (const f of frames)
    await t.encodeFrame(f, () => new Float32Array(3 * 64).fill(f), sam2Geometry(16, 8, 8, 'square'));
}

/** Frame tags of the bank's spatial blocks (4 tokens each) and the pointers (4 tokens each). */
function tags(bank: { spatial: Tensor32; pointer: Tensor32 }) {
  const blocks: number[] = [];
  for (let i = 0; i < bank.spatial.dims[0]; i += 4) blocks.push(bank.spatial.data[i * 2]);
  const ptrs: number[] = [];
  for (let i = 0; i < bank.pointer.dims[0]; i += 4) ptrs.push(bank.pointer.data[i * 2]);
  return { blocks, ptrs };
}

describe('sam2-tracker', () => {
  it('validateSam2Params checks the learned constants against the geometry', () => {
    expect(() => validateSam2Params(C, P)).not.toThrow();
    expect(() => validateSam2Params(C, { ...P, no_memory_embedding: [0] })).toThrow('no_memory_embedding');
    expect(() => validateSam2Params(C, { ...P, memory_temporal_positional_encoding: [[1, 1]] })).toThrow('3×2');
    expect(() =>
      validateSam2Params(C, { ...P, object_pointer_tpos_proj: { weight: [[1]], bias: [0, 0] } }),
    ).toThrow('weight');
  });

  it('sinePositionEncoding matches get_1d_sine_pe (sines then cosines)', () => {
    const [pe] = sinePositionEncoding([1], 4);
    // dim_t = 10000^(2·⌊k/2⌋/2) for k = 0, 1 → [1, 1].
    expect(pe[0]).toBeCloseTo(Math.sin(1), 6);
    expect(pe[1]).toBeCloseTo(Math.sin(1), 6);
    expect(pe[2]).toBeCloseTo(Math.cos(1), 6);
    expect(pe[3]).toBeCloseTo(Math.cos(1), 6);
  });

  it('addPrompt segments the prompted frame at the image size', async () => {
    const { graphs } = fakeGraphs();
    const t = new Sam2Tracker(graphs, C, P, 10);
    await encodeAll(t, [4]);
    const m = await t.addPrompt(1, 4, { points: [{ x: 8, y: 4, label: 1 }] });
    expect(m.width).toBe(16);
    expect(m.height).toBe(8);
    expect(m.present).toBe(true);
    expect(countMask(m.mask)).toBe(8 * 4);
    expect(t.objectIds()).toEqual([1]);
  });

  it('forward: the bank holds the prompt (offset 0) and the last num_maskmem-1 tracked frames', async () => {
    const { graphs, calls } = fakeGraphs();
    const t = new Sam2Tracker(graphs, C, P, 10, 10);
    await encodeAll(t, [2, 3, 4, 5, 6]);
    await t.addPrompt(1, 2, { points: [{ x: 1, y: 1, label: 1 }] });
    for (const f of [3, 4, 5, 6]) await t.track(1, f, false);
    const last = calls.attend[calls.attend.length - 1];
    const { blocks, ptrs } = tags(last);
    // Prompt (2) first, then frames 4 (offset 2) and 5 (offset 1).
    expect(blocks).toEqual([2, 4, 5]);
    // Temporal encodings: offset 0 → last row (30), offset 2 → row 1 (20), offset 1 → row 0 (10); pos = 1.
    expect(last.spatialPos.data[0]).toBe(31);
    expect(last.spatialPos.data[8]).toBe(21);
    expect(last.spatialPos.data[16]).toBe(11);
    // Pointers: the prompt (offset 4), then frames 5, 4, 3 (max 4 pointers → 3 tracked).
    expect(ptrs).toEqual([2, 5, 4, 3]);
    expect(last.pointer.dims).toEqual([16, 1, 2]);
  });

  it('pointer encodings: offset / (maxPointers-1), shared by the pointer’s tokens', async () => {
    const { graphs, calls } = fakeGraphs();
    const t = new Sam2Tracker(graphs, C, P, 10, 10);
    await encodeAll(t, [0, 1]);
    await t.addPrompt(1, 0, {});
    await t.track(1, 1, false);
    const { pointerPos } = calls.attend[0];
    const [expected] = sinePositionEncoding([1 / 3], 2);
    for (let s = 0; s < 4; s++) {
      expect(pointerPos.data[s * 2]).toBeCloseTo(expected[0], 6);
      expect(pointerPos.data[s * 2 + 1]).toBeCloseTo(expected[1], 6);
    }
  });

  it('projects pointer encodings when the model has a projection', async () => {
    const { graphs, calls } = fakeGraphs();
    const proj = { weight: [new Array(8).fill(0), new Array(8).fill(1)], bias: [5, 0] };
    const t = new Sam2Tracker(graphs, C, { ...P, object_pointer_tpos_proj: proj }, 10, 10);
    await encodeAll(t, [0, 1]);
    await t.addPrompt(1, 0, {});
    await t.track(1, 1, false);
    const [pe] = sinePositionEncoding([1 / 3], 8);
    const sum = pe.reduce((a, b) => a + b, 0);
    expect(calls.attend[0].pointerPos.data[0]).toBeCloseTo(5, 6);
    expect(calls.attend[0].pointerPos.data[1]).toBeCloseTo(sum, 5);
  });

  it('reverse: memories come from the frames after, clearTracked isolates the two passes', async () => {
    const { graphs, calls } = fakeGraphs();
    const t = new Sam2Tracker(graphs, C, P, 10, 10);
    await encodeAll(t, [3, 4, 5, 6, 7]);
    await t.addPrompt(1, 5, {});
    await t.track(1, 6, false);
    await t.track(1, 7, false);
    t.clearTracked();
    await t.track(1, 4, true);
    let { blocks, ptrs } = tags(calls.attend[calls.attend.length - 1]);
    expect(blocks).toEqual([5]);
    expect(ptrs).toEqual([5]);
    await t.track(1, 3, true);
    ({ blocks, ptrs } = tags(calls.attend[calls.attend.length - 1]));
    expect(blocks).toEqual([5, 4]);
    expect(ptrs).toEqual([5, 4]);
    // Frame 2 (reverse): the prompt ahead of it, then tracked frames 3 and 4.
    expect(tags(t.assembleBank(1, 2, true)).ptrs).toEqual([5, 3, 4]);
  });

  it('clearTracked keeps the pointers of frames more than num_maskmem from the prompt, as micro-sam', async () => {
    const { graphs } = fakeGraphs();
    const t = new Sam2Tracker(graphs, { ...C, max_object_pointers_in_encoder: 8 }, P, 10, 10);
    await encodeAll(t, [1, 2, 3, 4, 5, 6, 7]);
    await t.addPrompt(1, 1, {});
    for (const f of [2, 3, 4, 5, 6, 7]) await t.track(1, f, false);
    t.clearTracked();
    // num_maskmem = 3: frames 2–4 are forgotten, 5–7 stay as pointers only.
    const { blocks, ptrs } = tags(t.assembleBank(1, 0, true));
    expect(blocks).toEqual([1]);
    expect(ptrs).toEqual([1, 5, 6, 7]);
    // Frames 5 and 6 are in spatial reach of frame 4, so their absence there means released, not out of reach.
    const near = tags(t.assembleBank(1, 4, true));
    expect(near.blocks).toEqual([1]);
    expect(near.ptrs).toEqual([5, 6, 7]);
  });

  it('drops spatial memory of frames too far behind, keeps their pointers', async () => {
    const { graphs } = fakeGraphs();
    const t = new Sam2Tracker(graphs, C, P, 10, 10);
    await encodeAll(t, [0, 1, 2, 3, 4]);
    await t.addPrompt(1, 0, {});
    for (const f of [1, 2, 3, 4]) await t.track(1, f, false);
    // Next frame 5: blocks = prompt + 3, 4; frames 1, 2 pruned but still pointers.
    const { blocks, ptrs } = tags(t.assembleBank(1, 5, false));
    expect(blocks).toEqual([0, 3, 4]);
    expect(ptrs).toEqual([0, 4, 3, 2]);
  });

  it('reports an absent object with an empty mask', async () => {
    const { graphs } = fakeGraphs((f) => (f === 2 ? -1 : 1));
    const t = new Sam2Tracker(graphs, C, P, 5, 5);
    await encodeAll(t, [1, 2]);
    await t.addPrompt(1, 1, {});
    const m = await t.track(1, 2, false);
    expect(m.present).toBe(false);
    expect(countMask(m.mask)).toBe(0);
  });

  it('keeps frame features in an LRU and refuses unknown frames / objects', async () => {
    const { graphs } = fakeGraphs();
    const t = new Sam2Tracker(graphs, C, P, 10, 2);
    await encodeAll(t, [0, 1, 2]);
    expect(t.hasFrame(0)).toBe(false);
    expect(t.hasFrame(2)).toBe(true);
    await expect(t.addPrompt(1, 0, {})).rejects.toThrow('not encoded');
    await expect(t.track(9, 2, false)).rejects.toThrow('no prompt');
    expect(() => t.assembleBank(9, 2, false)).toThrow('no prompt');
    t.dispose();
    expect(t.hasFrame(2)).toBe(false);
  });

  it('max_cond_frame_num keeps the closest conditioning frames', async () => {
    const { graphs } = fakeGraphs();
    const t = new Sam2Tracker(graphs, { ...C, max_cond_frame_num: 1 }, P, 10, 10);
    await encodeAll(t, [0, 6]);
    await t.addPrompt(1, 0, {});
    await t.addPrompt(1, 6, {});
    expect(tags(t.assembleBank(1, 5, false)).blocks).toEqual([6]);
  });

  it('decodes a box or several points single-mask, a click and tracked frames multimask', async () => {
    const { graphs, calls } = fakeGraphs();
    const t = new Sam2Tracker(graphs, C, P, 10, 10);
    await encodeAll(t, [0, 1]);
    await t.addPrompt(1, 0, { box: { x0: 0, y0: 0, x1: 4, y1: 4 } });
    await t.addPrompt(2, 0, { points: [{ x: 1, y: 1, label: 1 }] });
    await t.addPrompt(3, 0, {
      points: [
        { x: 1, y: 1, label: 1 },
        { x: 2, y: 2, label: 0 },
      ],
    });
    await t.track(1, 1, false);
    expect(calls.single).toEqual([true, false, true, false]);
  });

  it('parseBankConstants reads bank_constants.json (PyTorch shapes too)', () => {
    const p = parseBankConstants({
      no_memory_embedding: [[[1, 2]]],
      memory_temporal_positional_encoding: [[[[1, 2]]], [[[3, 4]]]],
      tpos_proj_weight: [
        [1, 0],
        [0, 1],
      ],
      tpos_proj_bias: [5, 6],
      no_object_pointer: [0, 0],
    });
    expect(p.no_memory_embedding).toEqual([1, 2]);
    expect(p.memory_temporal_positional_encoding).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(p.object_pointer_tpos_proj).toEqual({
      weight: [
        [1, 0],
        [0, 1],
      ],
      bias: [5, 6],
    });
    expect(
      parseBankConstants({ no_memory_embedding: [1], memory_temporal_positional_encoding: [[1]] })
        .object_pointer_tpos_proj,
    ).toBeNull();
    expect(() => parseBankConstants({})).toThrow('missing');
  });
});
