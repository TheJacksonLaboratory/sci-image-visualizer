/**
 * A random-forest classifier for the micro-sam pixel and object classifiers, in
 * plain TypeScript (no DOM, no Angular), so it trains and predicts in the browser
 * and in a worker.
 *
 * It follows scikit-learn's `RandomForestClassifier` as micro-sam configures it
 * (`n_estimators=200`, `max_depth=10`, Gini impurity, bootstrap samples, √d features
 * per split), and its trees use sklearn's `tree_` layout (`feature`, `threshold`,
 * `children_left`/`right`, `value`, leaves marked -1), so a forest trained here and
 * one trained by the server worker (from sklearn) read and predict the same way
 * through `*.forest.json` (see forest-json.ts).
 *
 * One difference from sklearn, for speed: split thresholds are searched among each
 * feature's quantile bin edges (32 by default) instead of every sample value. With
 * embedding features (256 dimensions) and thousands of labelled pixels this is the
 * difference between a second and a minute, and a random forest loses nothing
 * measurable by it.
 */

/** One decision tree, sklearn `tree_` layout. A node with `left[i] === -1` is a leaf. */
export interface DecisionTree {
  feature: Int32Array;
  threshold: Float64Array;
  left: Int32Array;
  right: Int32Array;
  /** `nodes × nClasses`, row-major: each node's class probabilities (sums to 1). */
  value: Float32Array;
}

/** A trained forest over `nClasses` classes (indices 0..nClasses-1). */
export interface RandomForest {
  nFeatures: number;
  nClasses: number;
  trees: DecisionTree[];
}

/** Training options. Defaults are micro-sam's. */
export interface ForestOptions {
  nTrees?: number;
  maxDepth?: number;
  /** Fewer samples than this never split. */
  minSamplesSplit?: number;
  /** Features tried per split: 'sqrt' (sklearn's default for classifiers) or a count. */
  maxFeatures?: 'sqrt' | number;
  /** Candidate thresholds per feature. */
  bins?: number;
  /** Seed, so a training is reproducible. */
  seed?: number;
  /** Cap on training samples (above it, a random subset in which every class keeps samples). */
  maxSamples?: number;
  /** Called after each tree with the fraction done; may return a promise to yield. */
  onProgress?: (fraction: number) => void | Promise<void>;
  /** Stops training (rejects) when aborted. */
  signal?: AbortSignal;
}

/** Deterministic PRNG (mulberry32). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Train a forest on `n` samples of `d` features (`X`, row-major) with class indices
 * `y` (0..nClasses-1).
 */
export async function trainRandomForest(
  X: Float32Array,
  y: Int32Array,
  nFeatures: number,
  nClasses: number,
  opts: ForestOptions = {},
): Promise<RandomForest> {
  const nAll = y.length;
  if (X.length !== nAll * nFeatures) throw new Error('X does not hold n × d features');
  if (nAll === 0) throw new Error('No labelled samples to train on.');
  const nTrees = opts.nTrees ?? 200;
  const maxDepth = opts.maxDepth ?? 10;
  const minSplit = Math.max(2, opts.minSamplesSplit ?? 2);
  const mtry =
    opts.maxFeatures === undefined || opts.maxFeatures === 'sqrt'
      ? Math.max(1, Math.floor(Math.sqrt(nFeatures)))
      : Math.max(1, Math.min(nFeatures, Math.floor(opts.maxFeatures)));
  const rand = seededRandom(opts.seed ?? 0);

  const rows = capSamples(y, opts.maxSamples ?? 50000, rand);
  const n = rows.length;

  // Quantile bins per feature: codes[f*n + i] is sample i's bin on feature f.
  const nBins = Math.max(2, Math.min(255, opts.bins ?? 32));
  const edges: Float64Array[] = [];
  const codes = new Uint8Array(nFeatures * n);
  const col = new Float64Array(n);
  for (let f = 0; f < nFeatures; f++) {
    for (let i = 0; i < n; i++) col[i] = X[rows[i] * nFeatures + f];
    const sorted = Float64Array.from(col).sort();
    const e: number[] = [];
    for (let b = 1; b < nBins; b++) {
      const v = sorted[Math.min(n - 1, Math.floor((b * n) / nBins))];
      if (e.length === 0 || v > e[e.length - 1]) e.push(v);
    }
    const ef = Float64Array.from(e);
    edges.push(ef);
    for (let i = 0; i < n; i++) codes[f * n + i] = binOf(col[i], ef);
  }
  const labels = new Int32Array(n);
  for (let i = 0; i < n; i++) labels[i] = y[rows[i]];

  const trees: DecisionTree[] = [];
  for (let t = 0; t < nTrees; t++) {
    if (opts.signal?.aborted) throw new DOMException('Training cancelled', 'AbortError');
    // Bootstrap sample (with replacement) as sample weights.
    const weight = new Float64Array(n);
    for (let i = 0; i < n; i++) weight[Math.floor(rand() * n)] += 1;
    const idx: number[] = [];
    for (let i = 0; i < n; i++) if (weight[i] > 0) idx.push(i);
    trees.push(
      growTree(
        Int32Array.from(idx),
        weight,
        codes,
        edges,
        labels,
        n,
        nFeatures,
        nClasses,
        maxDepth,
        minSplit,
        mtry,
        rand,
      ),
    );
    await opts.onProgress?.((t + 1) / nTrees);
  }
  return { nFeatures, nClasses, trees };
}

/** Class probabilities of one sample (`x`, length nFeatures), averaged over the trees. */
export function predictProba(forest: RandomForest, x: ArrayLike<number>, out?: Float32Array): Float32Array {
  const k = forest.nClasses;
  const p = out ?? new Float32Array(k);
  p.fill(0);
  for (const tree of forest.trees) {
    let node = 0;
    while (tree.left[node] !== -1) {
      node = x[tree.feature[node]] <= tree.threshold[node] ? tree.left[node] : tree.right[node];
    }
    const base = node * k;
    for (let c = 0; c < k; c++) p[c] += tree.value[base + c];
  }
  const inv = 1 / Math.max(1, forest.trees.length);
  for (let c = 0; c < k; c++) p[c] *= inv;
  return p;
}

/** The most probable class index of each of `n` samples (`X` row-major, nFeatures wide). */
export function predictClasses(
  forest: RandomForest,
  X: Float32Array,
  n: number,
): { classes: Int32Array; confidence: Float32Array } {
  const d = forest.nFeatures;
  const classes = new Int32Array(n);
  const confidence = new Float32Array(n);
  const p = new Float32Array(forest.nClasses);
  for (let i = 0; i < n; i++) {
    predictProba(forest, X.subarray(i * d, (i + 1) * d), p);
    let best = 0;
    for (let c = 1; c < p.length; c++) if (p[c] > p[best]) best = c;
    classes[i] = best;
    confidence[i] = p[best];
  }
  return { classes, confidence };
}

// ── tree growing ────────────────────────────────────────────────────────────

interface NodeBuf {
  feature: number[];
  threshold: number[];
  left: number[];
  right: number[];
  value: number[];
}

function growTree(
  rootIdx: Int32Array,
  weight: Float64Array,
  codes: Uint8Array,
  edges: Float64Array[],
  labels: Int32Array,
  n: number,
  nFeatures: number,
  nClasses: number,
  maxDepth: number,
  minSplit: number,
  mtry: number,
  rand: () => number,
): DecisionTree {
  const buf: NodeBuf = { feature: [], threshold: [], left: [], right: [], value: [] };
  const featureOrder = Array.from({ length: nFeatures }, (_, i) => i);
  const stack: { idx: Int32Array; depth: number; node: number }[] = [];
  const newNode = (): number => {
    buf.feature.push(-2);
    buf.threshold.push(-2);
    buf.left.push(-1);
    buf.right.push(-1);
    for (let c = 0; c < nClasses; c++) buf.value.push(0);
    return buf.feature.length - 1;
  };
  stack.push({ idx: rootIdx, depth: 0, node: newNode() });
  const hist = new Float64Array(256 * nClasses);
  const totals = new Float64Array(nClasses);
  const leftCounts = new Float64Array(nClasses);

  while (stack.length) {
    const { idx, depth, node } = stack.pop()!;
    totals.fill(0);
    let wSum = 0;
    for (let j = 0; j < idx.length; j++) {
      const i = idx[j];
      totals[labels[i]] += weight[i];
      wSum += weight[i];
    }
    for (let c = 0; c < nClasses; c++) buf.value[node * nClasses + c] = wSum > 0 ? totals[c] / wSum : 0;
    const parentGini = gini(totals, wSum);
    if (depth >= maxDepth || idx.length < minSplit || parentGini <= 1e-12) continue;

    // √d random features; keep trying further ones while none splits (as sklearn does).
    shuffle(featureOrder, rand);
    let bestGain = 1e-12;
    let bestF = -1;
    let bestBin = -1;
    let tried = 0;
    for (const f of featureOrder) {
      if (tried >= mtry && bestF >= 0) break;
      tried++;
      const e = edges[f];
      if (e.length === 0) continue;
      const nb = e.length + 1;
      hist.fill(0, 0, nb * nClasses);
      const off = f * n;
      for (let j = 0; j < idx.length; j++) {
        const i = idx[j];
        hist[codes[off + i] * nClasses + labels[i]] += weight[i];
      }
      leftCounts.fill(0);
      let wLeft = 0;
      for (let b = 0; b < nb - 1; b++) {
        for (let c = 0; c < nClasses; c++) {
          const v = hist[b * nClasses + c];
          leftCounts[c] += v;
          wLeft += v;
        }
        const wRight = wSum - wLeft;
        if (wLeft <= 0 || wRight <= 0) continue;
        let gl = 0;
        let gr = 0;
        for (let c = 0; c < nClasses; c++) {
          const l = leftCounts[c] / wLeft;
          const r = (totals[c] - leftCounts[c]) / wRight;
          gl += l * l;
          gr += r * r;
        }
        const child = (wLeft / wSum) * (1 - gl) + (wRight / wSum) * (1 - gr);
        const gain = parentGini - child;
        if (gain > bestGain) {
          bestGain = gain;
          bestF = f;
          bestBin = b;
        }
      }
    }
    if (bestF < 0) continue;
    const off = bestF * n;
    const li: number[] = [];
    const ri: number[] = [];
    for (let j = 0; j < idx.length; j++) {
      const i = idx[j];
      (codes[off + i] <= bestBin ? li : ri).push(i);
    }
    if (li.length === 0 || ri.length === 0) continue;
    buf.feature[node] = bestF;
    buf.threshold[node] = edges[bestF][bestBin];
    const l = newNode();
    const r = newNode();
    buf.left[node] = l;
    buf.right[node] = r;
    stack.push({ idx: Int32Array.from(li), depth: depth + 1, node: l });
    stack.push({ idx: Int32Array.from(ri), depth: depth + 1, node: r });
  }
  return {
    feature: Int32Array.from(buf.feature),
    threshold: Float64Array.from(buf.threshold),
    left: Int32Array.from(buf.left),
    right: Int32Array.from(buf.right),
    value: Float32Array.from(buf.value),
  };
}

/** The bin of `v` among sorted `edges`: the first edge ≥ v (values ≤ edge b go to bin b). */
function binOf(v: number, edges: Float64Array): number {
  let lo = 0;
  let hi = edges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (v <= edges[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function gini(counts: Float64Array, total: number): number {
  if (total <= 0) return 0;
  let s = 0;
  for (let c = 0; c < counts.length; c++) {
    const p = counts[c] / total;
    s += p * p;
  }
  return 1 - s;
}

/**
 * The rows to train on: all of them up to `cap`; above it a random subset of `cap`
 * rows in which every class present keeps its rows up to an equal share of half the
 * cap (all of a rare class's rows), the rest filled at random. A plain random prefix
 * could drop a rare class entirely, and the forest could then never predict it.
 */
export function capSamples(y: Int32Array, cap: number, rand: () => number): number[] {
  const rows = Array.from({ length: y.length }, (_, i) => i);
  if (y.length <= cap) return rows;
  shuffle(rows, rand);
  const byClass = new Map<number, number[]>();
  for (const i of rows) {
    const list = byClass.get(y[i]);
    if (list) list.push(i);
    else byClass.set(y[i], [i]);
  }
  const share = Math.max(1, Math.floor(cap / 2 / byClass.size));
  const picked = new Uint8Array(y.length);
  const out: number[] = [];
  for (const list of byClass.values()) {
    for (const i of list.slice(0, Math.min(share, cap - out.length))) {
      picked[i] = 1;
      out.push(i);
    }
  }
  for (const i of rows) {
    if (out.length >= cap) break;
    if (!picked[i]) out.push(i);
  }
  return out;
}

function shuffle<T>(a: T[], rand: () => number): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
}
