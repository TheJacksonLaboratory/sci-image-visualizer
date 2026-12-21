import type { DecisionTree, RandomForest } from './random-forest';

/**
 * The portable classifier file, `*.forest.json`, that SIV and the jit-micro-sam
 * worker both read and write (format `jit-forest`, version 1).
 *
 * The trees use scikit-learn's `tree_` layout. The column order of each node's
 * `value` row is the order of `classes` (sklearn's sorted `classes_`), and a value
 * row holds class counts or probabilities: readers normalise it.
 */
export interface JitForestFile {
  format: 'jit-forest';
  version: 1;
  task: 'pixel' | 'object';
  /** micro-sam id of the encoder the features came from (e.g. `hvit_t_cells`). */
  model: string;
  features: JitForestFeatures;
  classes: JitForestClass[];
  trees: JitForestTree[];
}

export interface JitForestFeatures {
  /** e.g. `micro-sam-2.0.2/pixel`. */
  recipe: string;
  embedding: boolean;
  /** Names of the classical (non-embedding) features, in feature order. */
  classical: string[];
  /** Length of a feature vector as the trees see it (after PCA, if any). */
  dim: number;
  /** Optional PCA applied before the trees: `x' = (x - mean) · componentsᵀ`. */
  pca: { mean: number[]; components: number[][] } | null;
  /** Optional standardisation applied before `pca`: `x' = (x - mean) / scale` (the worker
   *  writes it when micro-sam standardised the features). */
  scaler?: { mean: number[]; scale: number[] } | null;
  /** How the embedding was brought to pixel resolution: `interpolation` (this viewer's
   *  only way) or `anyup`. Absent means interpolation. */
  upsampling?: 'interpolation' | 'anyup';
}

export interface JitForestClass {
  id: number;
  name: string;
  color: string;
}

export interface JitForestTree {
  feature: number[];
  threshold: number[];
  left: number[];
  right: number[];
  value: number[][];
}

/** A classifier as SIV uses it: the forest plus what its features and classes mean. */
export interface LoadedForest {
  task: 'pixel' | 'object';
  model: string;
  features: JitForestFeatures;
  classes: JitForestClass[];
  forest: RandomForest;
}

/** Serialise a trained forest to the `jit-forest` format. */
export function toJitForest(f: LoadedForest): JitForestFile {
  const k = f.forest.nClasses;
  if (f.classes.length !== k) {
    throw new Error(`forest has ${k} classes but ${f.classes.length} class definitions`);
  }
  return {
    format: 'jit-forest',
    version: 1,
    task: f.task,
    model: f.model,
    features: portableFeatures(f.features),
    classes: f.classes.map((c) => ({ id: c.id, name: c.name, color: c.color })),
    trees: f.forest.trees.map((t) => {
      const nodes = t.feature.length;
      const value: number[][] = [];
      for (let i = 0; i < nodes; i++) value.push(Array.from(t.value.subarray(i * k, (i + 1) * k), round6));
      return {
        feature: Array.from(t.feature),
        threshold: Array.from(t.threshold),
        left: Array.from(t.left),
        right: Array.from(t.right),
        value,
      };
    }),
  };
}

/**
 * Parse and check a `jit-forest` file. Throws a message a user can act on when the
 * file is not one, or is malformed.
 */
export function fromJitForest(json: unknown): LoadedForest {
  const f = json as Partial<JitForestFile>;
  if (!f || typeof f !== 'object' || f.format !== 'jit-forest') {
    throw new Error('Not a classifier file (expected "format": "jit-forest").');
  }
  if (f.version !== 1)
    throw new Error(`Unsupported classifier version ${String(f.version)} (this viewer reads version 1).`);
  if (f.task !== 'pixel' && f.task !== 'object') throw new Error('Classifier "task" must be "pixel" or "object".');
  if (typeof f.model !== 'string' || !f.model) throw new Error('Classifier has no "model".');
  const feats = f.features;
  if (!feats || typeof feats.recipe !== 'string' || typeof feats.dim !== 'number' || feats.dim <= 0) {
    throw new Error('Classifier "features" is missing its recipe or dim.');
  }
  if (!Array.isArray(f.classes) || f.classes.length < 2) throw new Error('Classifier needs at least two classes.');
  if (!Array.isArray(f.trees) || f.trees.length === 0) throw new Error('Classifier has no trees.');
  const k = f.classes.length;
  const pca = feats.pca ?? null;
  const scaler = feats.scaler ?? null;
  if (scaler && (!Array.isArray(scaler.mean) || scaler.scale?.length !== scaler.mean.length)) {
    throw new Error('Classifier "scaler" needs "mean" and "scale" of the same length.');
  }
  if (pca) {
    if (!Array.isArray(pca.components) || pca.components.length !== feats.dim) {
      throw new Error(`Classifier PCA has ${pca.components?.length} components, features say dim ${feats.dim}.`);
    }
  }
  const trees: DecisionTree[] = f.trees.map((t, ti) => {
    const n = t.feature?.length ?? 0;
    if (
      n === 0 ||
      t.threshold?.length !== n ||
      t.left?.length !== n ||
      t.right?.length !== n ||
      t.value?.length !== n
    ) {
      throw new Error(`Classifier tree ${ti} is malformed (arrays of different lengths).`);
    }
    const value = new Float32Array(n * k);
    for (let i = 0; i < n; i++) {
      const row = t.value[i];
      // sklearn stores value as (nodes, n_outputs, classes): accept the nested form too.
      const flat: number[] = Array.isArray(row[0]) ? (row[0] as unknown as number[]) : row;
      if (flat.length !== k)
        throw new Error(`Classifier tree ${ti} node ${i} has ${flat.length} class values, expected ${k}.`);
      let s = 0;
      for (let c = 0; c < k; c++) s += flat[c];
      for (let c = 0; c < k; c++) value[i * k + c] = s > 0 ? flat[c] / s : 0;
      const l = t.left[i];
      const r = t.right[i];
      if (l !== -1 && (l <= i || l >= n || r <= i || r >= n)) {
        throw new Error(`Classifier tree ${ti} node ${i} points outside the tree.`);
      }
      if (l !== -1 && (t.feature[i] < 0 || t.feature[i] >= feats.dim)) {
        throw new Error(`Classifier tree ${ti} node ${i} splits on feature ${t.feature[i]} (dim ${feats.dim}).`);
      }
    }
    return {
      feature: Int32Array.from(t.feature),
      threshold: Float64Array.from(t.threshold),
      left: Int32Array.from(t.left),
      right: Int32Array.from(t.right),
      value,
    };
  });
  return {
    task: f.task,
    model: f.model,
    features: { ...feats, classical: feats.classical ?? [], pca, scaler },
    classes: f.classes.map((c) => ({ id: Number(c.id), name: String(c.name), color: String(c.color) })),
    forest: { nFeatures: feats.dim, nClasses: k, trees },
  };
}

/**
 * Check that this viewer can compute the features a classifier was trained on: the
 * same task, encoder and recipe. Returns the problem, or null when it can.
 */
export function forestCompatibility(
  f: LoadedForest,
  expect: { task: 'pixel' | 'object'; model: string; recipes: string[] },
): string | null {
  if (f.task !== expect.task)
    return `This is a ${f.task} classifier; it cannot be used for ${expect.task} classification.`;
  if (f.model !== expect.model) {
    return `This classifier was trained on ${f.model} features; select that model (current: ${expect.model}).`;
  }
  if (!expect.recipes.some((r) => recipeFamily(r) === recipeFamily(f.features.recipe))) {
    return (
      `This classifier uses the feature recipe "${f.features.recipe}", which this viewer cannot ` +
      `compute (it computes ${expect.recipes.join(', ')}).`
    );
  }
  if (f.features.classical.length > 0) {
    return `This classifier also uses classical features (${f.features.classical.join(', ')}), which this viewer cannot compute.`;
  }
  if (f.features.upsampling === 'anyup') {
    return 'This classifier was trained on AnyUp-upsampled features, which this viewer cannot compute.';
  }
  return null;
}

/**
 * A recipe without its micro-sam patch version: `micro-sam-2.0.<n>/<task>` all compute
 * the same features (the worker accepts any of them too).
 */
export function recipeFamily(recipe: string): string {
  return recipe.replace(/^micro-sam-2\.0\.\d+\//, 'micro-sam-2.0/');
}

/** A raw feature vector as the trees see it: standardised (`scaler`), then projected (`pca`). */
export function transformFeatures(features: JitForestFeatures, x: ArrayLike<number>): Float32Array {
  const s = features.scaler;
  if (!s) return applyPca(features, x);
  const z = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) z[i] = (x[i] - (s.mean[i] ?? 0)) / (s.scale[i] || 1);
  return applyPca(features, z);
}

/** Apply a classifier's PCA (if any) to a raw feature vector. */
export function applyPca(features: JitForestFeatures, x: ArrayLike<number>, out?: Float32Array): Float32Array {
  const pca = features.pca;
  if (!pca) {
    const o = out ?? new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) o[i] = x[i];
    return o;
  }
  const o = out ?? new Float32Array(pca.components.length);
  for (let j = 0; j < pca.components.length; j++) {
    const comp = pca.components[j];
    let s = 0;
    for (let i = 0; i < comp.length; i++) s += (x[i] - pca.mean[i]) * comp[i];
    o[j] = s;
  }
  return o;
}

/** The features header as written: `scaler` only when the features are standardised. */
function portableFeatures(f: JitForestFeatures): JitForestFeatures {
  const { scaler, upsampling, ...rest } = f;
  return { ...rest, ...(scaler ? { scaler } : {}), ...(upsampling ? { upsampling } : {}) };
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
