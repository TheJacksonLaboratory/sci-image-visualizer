import { Sam2ModelFiles, SamModelDef } from '../../contracts/sam.contract';
import type { Sam2LoadRequest } from './sam2-onnx-core';

/** Hugging Face base URL of a micro-sam2 ONNX repo (browser-onnx-tools export). */
const microSam2RepoUrl = (repo: string) => `https://huggingface.co/jax-image-tools/${repo}/resolve/main/`;
/** patho-sam's instance decoder, for automatic segmentation (both patho-sam encoders' embeddings). */
const PATHO_SAM_AIS_DECODER =
  'https://huggingface.co/jax-image-tools/patho-sam-vit-b-onnx/resolve/main/ais_decoder.fp16.onnx';

/**
 * A micro-sam2 entry (SAM 2.1 Hiera, microscopy-finetuned; micro-sam 2.0). Each repo
 * holds the four SAM2 graphs (vision encoder, mask decoder with the object pointer,
 * memory attention, memory encoder) in fp32 / fp16 / fp16w, the UniSAM2
 * automatic-segmentation head, `constants.json` and `bank_constants.json`. The
 * entries use the fp16w files (fp16 weights, fp32 I/O): half the download, the
 * fp32 graphs' masks.
 */
function microSam2(microSamId: string, label: string): SamModelDef {
  const base = microSam2RepoUrl(`microsam2-${microSamId.replace(/_/g, '-')}-onnx`);
  return {
    id: `microsam2-${microSamId.replace(/_/g, '-')}`,
    label,
    encoderUrl: `${base}vision_encoder.fp16w.onnx`,
    decoderUrl: `${base}mask_decoder.fp16w.onnx`,
    variant: 'sam2',
    inputSize: 1024,
    microscopy: true,
    microSamId,
    sam2: {
      memoryAttentionUrl: `${base}memory_attention.fp16w.onnx`,
      memoryEncoderUrl: `${base}memory_encoder.fp16w.onnx`,
      bankConstantsUrl: `${base}bank_constants.json`,
      singleDecoderUrl: `${base}mask_decoder_single.fp16w.onnx`,
      constantsUrl: `${base}constants.json`,
      // `?v=3`: the head was re-exported in place so it runs on WebGPU (Conv3d as Conv2d,
      // every tensor of an 8-slice block under 2 GiB: browser-onnx-tools webgpu_graph_fixes);
      // the query refetches only this file.
      autoDecoderUrl: `${base}unisam2_decoder.fp16w.onnx?v=3`,
      // micro-sam2 fits the longest side and normalises between the 2nd/98th percentiles.
      resize: 'longest',
      percentileNormalize: true,
    },
  };
}

/**
 * Registry of promptable SAM models for the browser segment tool.
 *
 * micro-sam (microscopy-finetuned, promptable), micro-sam2 (SAM 2.1 Hiera,
 * microscopy-finetuned: also propagates through stacks and segments
 * automatically) and patho-sam (histopathology-finetuned) are entries; SAM3
 * slots in here once its quantized ONNX export and a `variant: 'sam3'` decoder
 * path are published. The
 * automatic cellpose-SAM model is intentionally NOT here — it's not promptable
 * and lives in the processing-pipeline's cellpose engine as the automatic tool.
 *
 * `encoderUrl` / `decoderUrl` point at the public HF-hosted ONNX pairs by
 * default, so the segment tools work out of the box in any host (mirroring the
 * cellpose default). A host can repoint them at its own hosting (e.g. a GCS
 * bucket) at runtime via {@link setSamModelUrls}; an empty URL disables a model
 * (the session throws a clear "not configured" error). Export/quantization
 * tooling: the sibling `browser-onnx-tools` project; see
 * docs/design/sam-segmentation-design.md.
 *
 * Downloads are cached in the browser by URL and `revision`: when a model's files are
 * re-exported under the same URLs, set (or bump) its `revision` so browsers fetch the
 * new files instead of serving the old ones from cache.
 */
export const SAM_MODELS: SamModelDef[] = [
  {
    id: 'microsam-vit-t-lm',
    label: 'micro-sam ViT-T',
    encoderUrl: 'https://huggingface.co/jax-image-tools/microsam-vit-t-lm-onnx/resolve/main/encoder.fp16.onnx',
    decoderUrl: 'https://huggingface.co/jax-image-tools/microsam-vit-t-lm-onnx/resolve/main/decoder.onnx',
    variant: 'sam1',
    inputSize: 1024,
    microscopy: true,
    // TinyViT's fp16 attention overflows on the onnxruntime-web WebGPU EP and
    // returns an empty mask ("No masks found"); it's numerically correct on
    // WASM, and the encoder is tiny (~14 MB) so WASM is plenty fast.
    encoderProviders: ['wasm'],
    // Small enough to run in-process on the main thread — avoids the Web
    // Worker's spawn / second-ORT-runtime / round-trip overhead, which made it
    // noticeably slower to load and segment.
    inProcess: true,
  },
  {
    id: 'microsam-vit-b-lm',
    label: 'micro-sam ViT-B',
    encoderUrl: 'https://huggingface.co/jax-image-tools/microsam-vit-b-lm-onnx/resolve/main/encoder.fp16.onnx',
    decoderUrl: 'https://huggingface.co/jax-image-tools/microsam-vit-b-lm-onnx/resolve/main/decoder.onnx',
    variant: 'sam1',
    inputSize: 1024,
    microscopy: true,
  },
  {
    id: 'patho-sam-vit-b',
    label: 'patho-sam ViT-B',
    // fp16 weights computed in fp32: the fully fp16 encoder drifts on WebGPU (embedding off by up to
    // 0.6), which the instance decoder does not tolerate (browser-onnx-tools' fp16_weights.py).
    encoderUrl: 'https://huggingface.co/jax-image-tools/patho-sam-vit-b-onnx/resolve/main/encoder.fp16w.onnx',
    decoderUrl: 'https://huggingface.co/jax-image-tools/patho-sam-vit-b-onnx/resolve/main/decoder.onnx',
    // micro-sam's instance decoder (vit_b_histopathology_decoder): automatic segmentation.
    aisDecoderUrl: PATHO_SAM_AIS_DECODER,
    variant: 'sam1',
    inputSize: 1024,
    microscopy: true,
  },
  {
    id: 'patho-sam-vit-b-int8',
    label: 'patho-sam ViT-B (int8)',
    encoderUrl: 'https://huggingface.co/jax-image-tools/patho-sam-vit-b-onnx/resolve/main/encoder.int8.onnx',
    decoderUrl: 'https://huggingface.co/jax-image-tools/patho-sam-vit-b-onnx/resolve/main/decoder.onnx',
    // micro-sam's instance decoder (vit_b_histopathology_decoder): automatic segmentation.
    aisDecoderUrl: PATHO_SAM_AIS_DECODER,
    variant: 'sam1',
    inputSize: 1024,
    microscopy: true,
    // int8 dynamic-quantized encoder (~100 MB vs ~180 MB fp16, IoU ~0.99 on the
    // sanity test). onnxruntime-web's WebGPU EP doesn't support int8 matmul, so
    // it runs on WASM — smaller download, slower encode than the fp16 entry.
    encoderProviders: ['wasm'],
  },
  // ── micro-sam2 (SAM 2.1 Hiera): 2-D, propagation through z / t, automatic ──
  microSam2('hvit_t_cells', 'micro-sam2 Hiera-T (cells)'),
  microSam2('hvit_s_cells', 'micro-sam2 Hiera-S (cells)'),
  microSam2('hvit_b_cells', 'micro-sam2 Hiera-B+ (cells)'),
  microSam2('hvit_l_cells', 'micro-sam2 Hiera-L (cells)'),
  microSam2('hvit_s_em_mito', 'micro-sam2 Hiera-S (EM mitochondria)'),
  microSam2('hvit_s_em_nuclei', 'micro-sam2 Hiera-S (EM nuclei)'),
];

/** The default micro-sam2 model: the micro-sam tool picks it when the active model is SAM1. */
export const DEFAULT_SAM2_MODEL_ID = 'microsam2-hvit-t-cells';

/** Initial default model id (overridden at runtime once the host configures a
 *  hosted model via {@link setSamModelUrls}). */
export const DEFAULT_SAM_MODEL_ID = SAM_MODELS[0].id;

/** The active default — updated when the host configures a model's ONNX URLs,
 *  so the tool uses the model that's actually hosted (not just the first entry). */
let activeDefaultId = DEFAULT_SAM_MODEL_ID;

/** Look up a model by id; falls back to the active default when id is
 *  unknown/absent. */
export function getSamModel(id?: string): SamModelDef {
  const wanted = id ?? activeDefaultId;
  return SAM_MODELS.find((m) => m.id === wanted) ?? SAM_MODELS[0];
}

/** The active default model id (what the tools/picker use when unset). */
export function getDefaultSamModelId(): string {
  return activeDefaultId;
}

/** Set the active default model id (must be a registered model). */
export function setDefaultSamModel(id: string): void {
  if (SAM_MODELS.some((m) => m.id === id)) activeDefaultId = id;
}

/** True when a model has both ONNX URLs configured (i.e. it can actually run). */
export function isSamModelReady(model: SamModelDef): boolean {
  return !!model.encoderUrl && !!model.decoderUrl;
}

/**
 * Point a registered model at its hosted ONNX pair (HF / GCS). Called by the
 * host's composition root once hosting is decided, keeping deployment URLs out
 * of the library. Pass `revision` when the files at those URLs can be replaced in
 * place, and change it whenever they are (see {@link SamModelDef.revision}).
 */
export function setSamModelUrls(id: string, encoderUrl: string, decoderUrl: string, revision?: string): void {
  const m = SAM_MODELS.find((x) => x.id === id);
  if (m) {
    m.encoderUrl = encoderUrl;
    m.decoderUrl = decoderUrl;
    if (revision !== undefined) m.revision = revision;
    // The configured (hosted) model becomes the active default, so the tools
    // use it rather than the first registry entry (which may be unhosted).
    if (encoderUrl && decoderUrl) activeDefaultId = id;
  }
}

/**
 * Point a registered SAM2-family model's other files (memory graphs, constants,
 * memory parameters, automatic head) at the host's own copies; with
 * {@link setSamModelUrls} for the vision encoder and mask decoder. Fields left out
 * keep their value.
 */
export function setSam2ModelFiles(id: string, files: Partial<Sam2ModelFiles>): void {
  const m = SAM_MODELS.find((x) => x.id === id);
  if (!m || m.variant !== 'sam2') return;
  m.sam2 = { ...(m.sam2 as Sam2ModelFiles), ...files };
}

/** The registered models that can propagate through a stack and segment automatically. */
export function sam2Models(): SamModelDef[] {
  return SAM_MODELS.filter((m) => m.variant === 'sam2' && !!m.sam2);
}

/** The SAM2 engine's load request for a model, or null for a SAM1 model. */
export function sam2Request(model: SamModelDef): Omit<Sam2LoadRequest, 'encoderProviders'> | null {
  if (model.variant !== 'sam2') return null;
  const f = model.sam2;
  if (!f) throw new Error(`SAM2 model "${model.id}" has no memory graphs configured.`);
  return {
    encoderUrl: model.encoderUrl,
    decoderUrl: model.decoderUrl,
    memoryAttentionUrl: f.memoryAttentionUrl,
    memoryEncoderUrl: f.memoryEncoderUrl,
    bankConstantsUrl: f.bankConstantsUrl,
    singleDecoderUrl: f.singleDecoderUrl || undefined,
    autoDecoderUrl: f.autoDecoderUrl || undefined,
    constantsUrl: f.constantsUrl,
    revision: model.revision,
    resize: f.resize ?? 'square',
    percentileNormalize: f.percentileNormalize ?? false,
    ...(f.graphProviders ? { graphProviders: f.graphProviders } : {}),
  };
}
