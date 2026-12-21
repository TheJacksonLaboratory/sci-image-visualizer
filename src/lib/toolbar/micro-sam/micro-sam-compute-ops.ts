import { EmbeddingImage, Rings, gridLabels, objectFeatures, pixelFeatures, probaToImage } from './features';
import { LoadedForest, transformFeatures } from './forest-json';
import {
  ClassOutline,
  FrameMap,
  LabelOutline,
  OutlineRing,
  classMapOutlines,
  labelOutlines,
  maskOutline,
} from './micro-sam-contours';
import type { ImageRect } from '../segmentation/view-at-scale';
import { RandomForest, predictProba, trainRandomForest } from './random-forest';

/**
 * The micro-sam tool's CPU work, as messages: outlining the models' masks and label
 * images, and the pixel and object classifiers' features, training and prediction.
 * What crosses into `micro-sam-compute.worker` and back, and the one dispatcher both
 * the worker and the main-thread fallback run. DOM-free and Angular-free, because the
 * worker bundles it.
 */

/** Training samples: `X` is `[n, dim]` row-major, `y` the 0-based classes. */
export interface ClassifierSamples {
  X: Float32Array;
  y: Int32Array;
  dim: number;
}

/**
 * A tile's class probabilities, as the pixel classifier gives them on its feature grid: `gh × gw`
 * cells of `nClasses` each (cell-major), quantised to bytes (0–255; the most probable class of
 * an interpolation is the same).
 */
export interface ClassProba {
  proba: Uint8Array;
  gh: number;
  gw: number;
  nClasses: number;
}

/** A tile of a class mosaic: its probabilities over `rect` (image coordinates). */
export interface MosaicTile extends ClassProba {
  rect: ImageRect;
}

/** The predicted class of the objects that had features: `index` into the request's objects. */
export interface ObjectPredictions {
  index: Int32Array;
  classIndex: Int32Array;
  confidence: Float64Array;
}

export type MicroSamComputeRequest =
  | {
      op: 'labelOutlines';
      labels: Uint32Array;
      depth: number;
      frame: FrameMap;
      minSize: number;
      /** Objects with more pixels than this on a slice are dropped; 0 or absent keeps them. */
      maxSize?: number;
      /** Outline simplification in frame pixels; absent: the default smoothing. */
      epsilon?: number;
    }
  | { op: 'maskOutline'; mask: Uint8Array; frame: FrameMap }
  | {
      op: 'pixelSamples';
      image: EmbeddingImage;
      /** Scribbles in frame pixels; `classIndex` 1-based. */
      scribbles: { rings: Rings; classIndex: number }[];
      nClasses: number;
    }
  | { op: 'pixelClassify'; image: EmbeddingImage; forest: LoadedForest; frame: FrameMap; minSize?: number }
  | { op: 'pixelProba'; image: EmbeddingImage; forest: LoadedForest }
  | { op: 'classMosaic'; tiles: MosaicTile[]; nClasses: number; frame: FrameMap; minSize?: number }
  | { op: 'objectSamples'; image: EmbeddingImage; objects: Rings[]; classes: number[] }
  | { op: 'objectPredict'; image: EmbeddingImage; objects: Rings[]; forest: LoadedForest }
  | { op: 'train'; samples: ClassifierSamples; nClasses: number };

export interface MicroSamComputeResults {
  labelOutlines: { outlines: LabelOutline[]; maxLabel: number };
  maskOutline: OutlineRing | null;
  pixelSamples: ClassifierSamples;
  pixelClassify: ClassOutline[];
  pixelProba: ClassProba;
  classMosaic: ClassOutline[];
  objectSamples: ClassifierSamples;
  objectPredict: ObjectPredictions;
  train: RandomForest;
}

export type MicroSamComputeMessage = MicroSamComputeRequest & { id: number };

/** The worker's answer: progress (training) or the result of call `id`. */
export type MicroSamComputeReply =
  | { id: number; kind: 'progress'; fraction: number }
  | { id: number; kind: 'result'; result: unknown }
  | { id: number; kind: 'error'; error: string };

/** Run one request. `onProgress`: training progress (0..1), awaited per tree. */
export async function runMicroSamCompute(
  req: MicroSamComputeRequest,
  onProgress?: (fraction: number) => void | Promise<void>,
): Promise<MicroSamComputeResults[MicroSamComputeRequest['op']]> {
  switch (req.op) {
    case 'labelOutlines':
      return labelOutlines(req.labels, req.depth, req.frame, req.minSize, req.maxSize, req.epsilon);
    case 'maskOutline':
      return maskOutline(req.mask, req.frame);
    case 'pixelSamples': {
      const { features, gh, gw } = pixelFeatures(req.image);
      const labels = gridLabels(req.scribbles, req.image.imageWidth, req.image.imageHeight, gh, gw, req.nClasses);
      return pickLabelled(features, labels, req.image.channels);
    }
    case 'pixelClassify':
      return pixelClassify(req.image, req.forest, req.frame, req.minSize);
    case 'pixelProba':
      return pixelProba(req.image, req.forest);
    case 'classMosaic':
      return classMapOutlines(
        classMosaic(req.tiles, req.nClasses, req.frame),
        req.frame,
        req.nClasses,
        req.minSize,
      );
    case 'objectSamples': {
      const f = objectFeatures(req.image, req.objects);
      const rows: number[] = [];
      req.objects.forEach((_, k) => {
        if (f.valid[k] && req.classes[k] >= 0) rows.push(k);
      });
      const X = new Float32Array(rows.length * f.dim);
      rows.forEach((k, i) => X.set(f.features.subarray(k * f.dim, (k + 1) * f.dim), i * f.dim));
      return { X, y: Int32Array.from(rows.map((k) => req.classes[k])), dim: f.dim };
    }
    case 'objectPredict':
      return objectPredict(req.image, req.objects, req.forest);
    case 'train':
      return trainRandomForest(req.samples.X, req.samples.y, req.samples.dim, req.nClasses, {
        onProgress: (f) => onProgress?.(f),
      });
  }
}

/** The typed-array buffers of a result, to transfer instead of copy. */
export function resultTransferables(result: unknown): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  const visit = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object' || depth > 3) return;
    if (ArrayBuffer.isView(v)) {
      if (v.buffer instanceof ArrayBuffer) out.add(v.buffer);
      return;
    }
    if (Array.isArray(v)) return; // outlines: plain number arrays
    for (const x of Object.values(v)) visit(x, depth + 1);
  };
  visit(result, 0);
  // A forest's trees are an array of typed-array records.
  const trees = (result as RandomForest | null)?.trees;
  if (Array.isArray(trees)) for (const t of trees) visit(t, 0);
  return [...out];
}

/** The labelled grid cells' features and classes (0-based). */
export function pickLabelled(features: Float32Array, labels: Int32Array, dim: number): ClassifierSamples {
  let n = 0;
  for (const l of labels) if (l > 0) n++;
  const X = new Float32Array(n * dim);
  const y = new Int32Array(n);
  let o = 0;
  labels.forEach((l, i) => {
    if (l <= 0) return;
    X.set(features.subarray(i * dim, (i + 1) * dim), o * dim);
    y[o++] = l - 1;
  });
  return { X, y, dim };
}

function pixelClassify(
  image: EmbeddingImage,
  forest: LoadedForest,
  frame: FrameMap,
  minSize?: number,
): ClassOutline[] {
  const { proba, gh, gw, nClasses } = pixelProba(image, forest);
  // Smooth class boundaries: the probabilities interpolated between the cells, not the cells'
  // squares (each cell keeps its class at its centre).
  const classMap = probaToImage(proba, nClasses, gh, gw, frame.width, frame.height);
  return classMapOutlines(classMap, frame, forest.classes.length, minSize);
}

/** The pixel classifier's class probabilities on the image's feature grid. */
function pixelProba(image: EmbeddingImage, forest: LoadedForest): ClassProba {
  const { features, gh, gw } = pixelFeatures(image);
  const dim = features.length / (gh * gw);
  const C = forest.forest.nClasses;
  const proba = new Uint8Array(gh * gw * C);
  const p = new Float32Array(C);
  for (let i = 0; i < gh * gw; i++) {
    const x = transformFeatures(forest.features, features.subarray(i * dim, (i + 1) * dim));
    predictProba(forest.forest, x, p);
    for (let c = 0; c < C; c++) proba[i * C + c] = Math.round(p[c] * 255);
  }
  return { proba, gh, gw, nClasses: C };
}

/**
 * Tiles' class probabilities as ONE class map over `frame` (0 where no tile is): each tile's
 * part interpolated from its own cells (see `probaToImage`), the tiles laid edge to edge, so
 * a class spread over several tiles is one piece, outlined once.
 */
export function classMosaic(tiles: readonly MosaicTile[], nClasses: number, frame: FrameMap): Uint8Array {
  const { width: W, height: H, rect: R } = frame;
  const out = new Uint8Array(W * H);
  const kx = W / R.width;
  const ky = H / R.height;
  for (const t of tiles) {
    const x0 = Math.max(0, Math.round((t.rect.x - R.x) * kx));
    const y0 = Math.max(0, Math.round((t.rect.y - R.y) * ky));
    const x1 = Math.min(W, Math.round((t.rect.x + t.rect.width - R.x) * kx));
    const y1 = Math.min(H, Math.round((t.rect.y + t.rect.height - R.y) * ky));
    if (x1 <= x0 || y1 <= y0) continue;
    const part = probaToImage(t.proba, Math.min(nClasses, t.nClasses), t.gh, t.gw, x1 - x0, y1 - y0);
    for (let y = y0; y < y1; y++)
      out.set(part.subarray((y - y0) * (x1 - x0), (y - y0 + 1) * (x1 - x0)), y * W + x0);
  }
  return out;
}

function objectPredict(image: EmbeddingImage, objects: Rings[], forest: LoadedForest): ObjectPredictions {
  const index: number[] = [];
  const classIndex: number[] = [];
  const confidence: number[] = [];
  if (objects.length) {
    const f = objectFeatures(image, objects);
    const p = new Float32Array(forest.forest.nClasses);
    objects.forEach((_, k) => {
      if (!f.valid[k]) return;
      const x = transformFeatures(forest.features, f.features.subarray(k * f.dim, (k + 1) * f.dim));
      predictProba(forest.forest, x, p);
      const best = argmax(p);
      index.push(k);
      classIndex.push(best);
      confidence.push(Math.round(p[best] * 1000) / 1000);
    });
  }
  return {
    index: Int32Array.from(index),
    classIndex: Int32Array.from(classIndex),
    confidence: Float64Array.from(confidence),
  };
}

function argmax(p: Float32Array): number {
  let best = 0;
  for (let c = 1; c < p.length; c++) if (p[c] > p[best]) best = c;
  return best;
}
