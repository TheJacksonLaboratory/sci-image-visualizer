/**
 * Per-model descriptions for the info icon beside each item of the SAM / YOLO /
 * retinal model dropdowns, keyed by registry model id.
 *
 * Lives in the toolbar layer rather than in the model registries for two
 * reasons: the toolbar receives only `{ id, label }` from its host, so registry
 * copy would have to be threaded through every host; and this text was already
 * owned here — the SAM entries are the prose from the "About the SAM models"
 * overlay panel this replaced, moved next to the model it describes.
 *
 * The quoted numbers come from the registries (`sizeMb`, `miou`, `patchSize`,
 * per-model tiling `defaults`) — keep them in step when those change.
 *
 * Rendered with `[escape]="false"`, so `<b>` / `<br>` / entities are honoured.
 * A model with no entry here simply gets no info icon.
 */
export const MODEL_INFO: Record<string, string> = {
  // ── SAM (promptable; box + point tools) ────────────────────────────────────
  'microsam-vit-t-lm':
    '<b>micro-sam ViT-T</b> (default)<br>Light-microscopy finetuned. TinyViT encoder, ' +
    '~14&nbsp;MB, very fast, runs on WASM. Good mask quality — best for quick interactive ' +
    'work and many/large objects.',
  'microsam-vit-b-lm':
    '<b>micro-sam ViT-B</b><br>Light-microscopy finetuned. ViT-Base encoder, ~172&nbsp;MB, ' +
    'slower, GPU-accelerated (WebGPU). Highest accuracy — when ViT-T misses subtle or ' +
    'overlapping boundaries.',
  'patho-sam-vit-b':
    '<b>patho-sam ViT-B</b><br>Histopathology finetuned (H&amp;E / stained tissue). ViT-Base ' +
    'encoder, GPU-accelerated. Use it for pathology slides — it segments tissue/nuclei better ' +
    'than the microscopy models. Also segments every nucleus automatically in the Cell ' +
    "Segmentation dialog (micro-sam's instance decoder, ~22&nbsp;MB more, downloaded on first use).",
  'patho-sam-vit-b-int8':
    '<b>patho-sam ViT-B (int8)</b><br>Same model, int8-quantized — ~100&nbsp;MB vs ' +
    '~180&nbsp;MB (smaller download). Runs on WASM (slower encode than the fp16 version); ' +
    'masks are near-identical. Pick it on slow connections. Segments automatically too, as ' +
    'patho-sam ViT-B.',
  // ── micro-sam2 (SAM 2.1 Hiera; box + point tools, micro-sam tool) ─────────
  'microsam2-hvit-t-cells':
    '<b>micro-sam2 Hiera-T (cells)</b><br>micro-sam 2.0, light-microscopy cells. The smallest ' +
    'SAM 2.1 Hiera encoder, GPU-accelerated. Also propagates a prompt through a z-stack or a ' +
    'time series, and segments automatically — the default of the micro-sam tool.',
  'microsam2-hvit-s-cells':
    '<b>micro-sam2 Hiera-S (cells)</b><br>micro-sam 2.0, light-microscopy cells. A little ' +
    'larger and more accurate than Hiera-T; propagation and automatic segmentation too.',
  'microsam2-hvit-b-cells':
    '<b>micro-sam2 Hiera-B+ (cells)</b><br>micro-sam 2.0, light-microscopy cells. Base-plus ' +
    'encoder: slower and a larger download, for crowded or low-contrast cells.',
  'microsam2-hvit-l-cells':
    '<b>micro-sam2 Hiera-L (cells)</b><br>micro-sam 2.0, light-microscopy cells. The largest ' +
    'encoder: the most accurate and by far the largest download. Needs WebGPU to be usable.',
  'microsam2-hvit-s-em-mito':
    '<b>micro-sam2 Hiera-S (EM mitochondria)</b><br>micro-sam 2.0, electron microscopy, ' +
    'finetuned for mitochondria — interactive volume-EM segmentation through the z-stack.',
  'cellpose-sam':
    '<b>Cellpose-SAM</b><br>Cellpose 4 (CPSAM): automatic segmentation of cells and nuclei ' +
    'in any microscopy image, from flows. Not promptable: it segments the view (or the ' +
    'rectangles you draw), slice by slice through a stack. Set the cell diameter and the ' +
    'cell-probability threshold under Parameters.',
  'microsam2-hvit-s-em-nuclei':
    '<b>micro-sam2 Hiera-S (EM nuclei)</b><br>micro-sam 2.0, electron microscopy, finetuned ' + 'for nuclei.',
};
