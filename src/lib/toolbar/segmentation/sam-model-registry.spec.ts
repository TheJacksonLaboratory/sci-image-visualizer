import {
  SAM_MODELS,
  DEFAULT_SAM_MODEL_ID,
  getSamModel,
  isSamModelReady,
  setSamModelUrls,
  getDefaultSamModelId,
  setDefaultSamModel,
  setSam2ModelFiles,
  sam2Models,
  DEFAULT_SAM2_MODEL_ID,
  sam2Request,
} from './sam-model-registry';
import { MODEL_INFO } from '../model-info';

describe('sam-model-registry', () => {
  it('exposes at least one micro-sam model and a default id', () => {
    expect(SAM_MODELS.length).toBeGreaterThan(0);
    expect(getSamModel(DEFAULT_SAM_MODEL_ID).id).toBe(DEFAULT_SAM_MODEL_ID);
  });

  it('getSamModel falls back to the default for unknown/absent ids', () => {
    expect(getSamModel('nope').id).toBe(SAM_MODELS[0].id);
    expect(getSamModel().id).toBe(SAM_MODELS[0].id);
  });

  it('ships hosted ONNX URLs by default, and a model is "ready" only with both URLs', () => {
    const id = SAM_MODELS[0].id;
    // Snapshot the baked-in URLs as strings (setSamModelUrls mutates the entry).
    const enc = getSamModel(id).encoderUrl;
    const dec = getSamModel(id).decoderUrl;
    // URLs are baked in, so models are ready out of the box.
    expect(isSamModelReady(getSamModel(id))).toBe(true);
    expect(enc).toMatch(/^https?:\/\//);
    expect(dec).toMatch(/^https?:\/\//);
    // Clearing a URL (host opting out) marks it not ready…
    setSamModelUrls(id, '', '');
    expect(isSamModelReady(getSamModel(id))).toBe(false);
    // …and re-pointing it makes it ready again.
    setSamModelUrls(id, enc, dec);
    expect(isSamModelReady(getSamModel(id))).toBe(true);
  });

  it('configuring a model makes it the active default (so getSamModel() returns it)', () => {
    expect(getDefaultSamModelId()).toBe(SAM_MODELS[0].id);
    const second = SAM_MODELS[Math.min(1, SAM_MODELS.length - 1)].id;
    setSamModelUrls(second, 'https://x/encoder.onnx', 'https://x/decoder.onnx');
    expect(getDefaultSamModelId()).toBe(second);
    expect(getSamModel().id).toBe(second);
    // reset
    setSamModelUrls(second, '', '');
    setDefaultSamModel(SAM_MODELS[0].id);
  });

  it('records a revision with the URLs, and keeps it when only the URLs change', () => {
    const m = SAM_MODELS[0];
    const { encoderUrl, decoderUrl, revision } = m;
    setSamModelUrls(m.id, 'https://x/e.onnx', 'https://x/d.onnx', '7');
    expect(getSamModel(m.id).revision).toBe('7');
    setSamModelUrls(m.id, 'https://y/e.onnx', 'https://y/d.onnx');
    expect(getSamModel(m.id).revision).toBe('7');
    // reset
    setSamModelUrls(m.id, encoderUrl, decoderUrl);
    m.revision = revision;
    setDefaultSamModel(SAM_MODELS[0].id);
  });

  it('ships the six micro-sam2 models (fp16w, all four graphs + head), keeping the v1 models', () => {
    const ids = sam2Models().map((m) => m.microSamId);
    expect(ids).toEqual([
      'hvit_t_cells',
      'hvit_s_cells',
      'hvit_b_cells',
      'hvit_l_cells',
      'hvit_s_em_mito',
      'hvit_s_em_nuclei',
    ]);
    expect(SAM_MODELS.filter((m) => m.variant === 'sam1').map((m) => m.id)).toEqual([
      'microsam-vit-t-lm',
      'microsam-vit-b-lm',
      'patho-sam-vit-b',
      'patho-sam-vit-b-int8',
    ]);
    const t = getSamModel(DEFAULT_SAM2_MODEL_ID);
    expect(t.microSamId).toBe('hvit_t_cells');
    const base = 'https://huggingface.co/jax-image-tools/microsam2-hvit-t-cells-onnx/resolve/main/';
    expect(t.encoderUrl).toBe(`${base}vision_encoder.fp16w.onnx`);
    expect(t.decoderUrl).toBe(`${base}mask_decoder.fp16w.onnx`);
    expect(t.sam2).toEqual({
      memoryAttentionUrl: `${base}memory_attention.fp16w.onnx`,
      memoryEncoderUrl: `${base}memory_encoder.fp16w.onnx`,
      bankConstantsUrl: `${base}bank_constants.json`,
      singleDecoderUrl: `${base}mask_decoder_single.fp16w.onnx`,
      constantsUrl: `${base}constants.json`,
      autoDecoderUrl: `${base}unisam2_decoder.fp16w.onnx?v=3`,
      resize: 'longest',
      percentileNormalize: true,
    });
    for (const m of sam2Models()) {
      expect(isSamModelReady(m)).toBe(true);
      expect(MODEL_INFO[m.id]).toContain('micro-sam2');
    }
  });

  it('setSam2ModelFiles repoints a SAM2 model’s other files, and ignores SAM1 models', () => {
    const m = getSamModel(DEFAULT_SAM2_MODEL_ID);
    const before = { ...m.sam2! };
    setSam2ModelFiles(m.id, { bankConstantsUrl: 'https://x/bank_constants.json' });
    expect(m.sam2!.bankConstantsUrl).toBe('https://x/bank_constants.json');
    expect(m.sam2!.constantsUrl).toBe(before.constantsUrl);
    setSam2ModelFiles(SAM_MODELS[0].id, { constantsUrl: 'https://x' });
    expect(SAM_MODELS[0].sam2).toBeUndefined();
    m.sam2 = before;
  });

  it('sam2Request builds the engine request for SAM2 models only', () => {
    expect(sam2Request(SAM_MODELS[0])).toBeNull();
    const r = sam2Request(getSamModel(DEFAULT_SAM2_MODEL_ID))!;
    expect(r.resize).toBe('longest');
    expect(r.percentileNormalize).toBe(true);
    expect(r.memoryAttentionUrl).toMatch(/memory_attention\.fp16w\.onnx$/);
    expect(() => sam2Request({ ...SAM_MODELS[0], variant: 'sam2' })).toThrow('memory graphs');
  });

  it('sam2Request passes graph providers through only when the model sets them', () => {
    const m = getSamModel(DEFAULT_SAM2_MODEL_ID);
    expect(sam2Request(m)).not.toHaveProperty('graphProviders');
    expect(sam2Request({ ...m, sam2: { ...m.sam2!, graphProviders: ['wasm'] } })!.graphProviders).toEqual([
      'wasm',
    ]);
  });
});
