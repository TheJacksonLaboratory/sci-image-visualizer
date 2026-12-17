import { capSamples, predictClasses, predictProba, seededRandom, trainRandomForest } from './random-forest';
import {
  applyPca,
  forestCompatibility,
  fromJitForest,
  recipeFamily,
  toJitForest,
  transformFeatures,
  type LoadedForest,
} from './forest-json';

/** Two Gaussian-ish blobs in `d` dims, separable on feature 0, noise elsewhere. */
function blobs(n: number, d: number, seed = 1): { X: Float32Array; y: Int32Array } {
  const r = seededRandom(seed);
  const X = new Float32Array(n * d);
  const y = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const c = i % 2;
    y[i] = c;
    for (let f = 0; f < d; f++) X[i * d + f] = r() * 2 - 1;
    X[i * d] = c === 0 ? -1 - r() : 1 + r();
  }
  return { X, y };
}

describe('random-forest', () => {
  it('seededRandom is deterministic and in [0, 1)', () => {
    const a = seededRandom(7);
    const b = seededRandom(7);
    for (let i = 0; i < 100; i++) {
      const v = a();
      expect(v).toBe(b());
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('the sample cap keeps a rare class (a random prefix could drop it)', async () => {
    // 1000 rows of class 0, 3 of class 1, capped at 50: class 1 keeps all three rows.
    const y = new Int32Array(1003);
    y.fill(1, 1000);
    const rows = capSamples(y, 50, seededRandom(3));
    expect(rows).toHaveLength(50);
    expect(new Set(rows).size).toBe(50);
    expect(rows.filter((i) => y[i] === 1)).toHaveLength(3);
    expect(capSamples(y.subarray(0, 10), 50, seededRandom(3))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Trained under the cap, the forest still predicts the rare class where it lies.
    const d = 2;
    const X = new Float32Array(1003 * d);
    for (let i = 0; i < 1003; i++) X[i * d] = y[i] === 1 ? 5 : -1;
    const forest = await trainRandomForest(X, y, d, 2, { maxSamples: 50, nTrees: 10 });
    expect(predictClasses(forest, Float32Array.from([5, 0]), 1).classes[0]).toBe(1);
  });

  it('learns a separable problem and predicts held-out samples', async () => {
    const train = blobs(200, 4);
    const test = blobs(100, 4, 99);
    const forest = await trainRandomForest(train.X, train.y, 4, 2, { nTrees: 20, maxFeatures: 4 });
    const { classes, confidence } = predictClasses(forest, test.X, 100);
    let right = 0;
    for (let i = 0; i < 100; i++) if (classes[i] === test.y[i]) right++;
    expect(right).toBeGreaterThanOrEqual(98);
    expect(Math.min(...confidence)).toBeGreaterThan(0.5);
  });

  it('respects maxDepth and produces sklearn-layout trees (children after parents, -1 leaves)', async () => {
    const { X, y } = blobs(100, 3);
    const forest = await trainRandomForest(X, y, 3, 2, { nTrees: 3, maxDepth: 1 });
    for (const t of forest.trees) {
      expect(t.feature.length).toBeLessThanOrEqual(3);
      for (let i = 0; i < t.left.length; i++) {
        if (t.left[i] === -1) expect(t.right[i]).toBe(-1);
        else expect(t.left[i]).toBeGreaterThan(i);
      }
    }
  });

  it('probabilities sum to one and training is reproducible with a seed', async () => {
    const { X, y } = blobs(60, 5);
    const a = await trainRandomForest(X, y, 5, 2, { nTrees: 5, seed: 3 });
    const b = await trainRandomForest(X, y, 5, 2, { nTrees: 5, seed: 3 });
    const pa = predictProba(a, X.subarray(0, 5));
    const pb = predictProba(b, X.subarray(0, 5));
    expect(Array.from(pa)).toEqual(Array.from(pb));
    expect(pa[0] + pa[1]).toBeCloseTo(1, 5);
  });

  it('reports progress and stops on abort', async () => {
    const { X, y } = blobs(40, 2);
    const seen: number[] = [];
    await trainRandomForest(X, y, 2, 2, { nTrees: 4, onProgress: (f) => void seen.push(f) });
    expect(seen).toEqual([0.25, 0.5, 0.75, 1]);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(trainRandomForest(X, y, 2, 2, { nTrees: 4, signal: ctrl.signal })).rejects.toThrow('cancelled');
  });

  it('refuses empty or mis-shaped input', async () => {
    await expect(trainRandomForest(new Float32Array(0), new Int32Array(0), 2, 2)).rejects.toThrow('No labelled');
    await expect(trainRandomForest(new Float32Array(3), new Int32Array(2), 2, 2)).rejects.toThrow('n × d');
  });

  it('a single class is a one-leaf tree that predicts it', async () => {
    const X = Float32Array.from([0, 1, 2, 3]);
    const y = Int32Array.from([1, 1, 1, 1]);
    const forest = await trainRandomForest(X, y, 1, 3, { nTrees: 2 });
    expect(forest.trees[0].feature.length).toBe(1);
    expect(predictClasses(forest, X, 4).classes[0]).toBe(1);
  });
});

describe('forest-json', () => {
  async function trained(): Promise<LoadedForest> {
    const { X, y } = blobs(80, 3);
    const forest = await trainRandomForest(X, y, 3, 2, { nTrees: 4 });
    return {
      task: 'object',
      model: 'hvit_t_cells',
      features: { recipe: 'siv-1/object', embedding: true, classical: [], dim: 3, pca: null },
      classes: [
        { id: 1, name: 'A', color: '#ff0000' },
        { id: 2, name: 'B', color: '#00ff00' },
      ],
      forest,
    };
  }

  it('round-trips through JSON and predicts the same', async () => {
    const f = await trained();
    const file = toJitForest(f);
    expect(file.format).toBe('jit-forest');
    expect(file.version).toBe(1);
    expect(file.trees[0].value[0]).toHaveLength(2);
    const back = fromJitForest(JSON.parse(JSON.stringify(file)));
    expect(back.classes.map((c) => c.name)).toEqual(['A', 'B']);
    const x = Float32Array.from([1.5, 0, 0]);
    expect(predictProba(back.forest, x)[1]).toBeCloseTo(predictProba(f.forest, x)[1], 4);
  });

  it('reads sklearn-style counts (and the nested n_outputs form) as probabilities', () => {
    const file = {
      format: 'jit-forest',
      version: 1,
      task: 'pixel',
      model: 'hvit_t_cells',
      features: { recipe: 'r', embedding: true, classical: [], dim: 1, pca: null },
      classes: [
        { id: 1, name: 'bg', color: '#000' },
        { id: 2, name: 'fg', color: '#fff' },
      ],
      trees: [
        {
          feature: [0, -2, -2],
          threshold: [0.5, -2, -2],
          left: [1, -1, -1],
          right: [2, -1, -1],
          value: [[[5, 5]], [[4, 0]], [[1, 5]]],
        },
      ],
    };
    const f = fromJitForest(file);
    expect(Array.from(predictProba(f.forest, [0]))).toEqual([1, 0]);
    expect(predictProba(f.forest, [1])[1]).toBeCloseTo(5 / 6, 5);
  });

  it('refuses files it cannot read, with a message', () => {
    expect(() => fromJitForest({ format: 'x' })).toThrow('jit-forest');
    expect(() => fromJitForest({ format: 'jit-forest', version: 2 })).toThrow('version 2');
    const bad = {
      format: 'jit-forest',
      version: 1,
      task: 'pixel',
      model: 'm',
      features: { recipe: 'r', dim: 1 },
      classes: [
        { id: 1, name: 'a', color: '' },
        { id: 2, name: 'b', color: '' },
      ],
      trees: [
        {
          feature: [3, -2, -2],
          threshold: [0, 0, 0],
          left: [1, -1, -1],
          right: [2, -1, -1],
          value: [
            [1, 1],
            [1, 0],
            [0, 1],
          ],
        },
      ],
    };
    expect(() => fromJitForest(bad)).toThrow('feature 3');
  });

  it('forestCompatibility names the mismatch', async () => {
    const f = await trained();
    expect(
      forestCompatibility(f, { task: 'object', model: 'hvit_t_cells', recipes: ['siv-1/object'] }),
    ).toBeNull();
    expect(forestCompatibility(f, { task: 'pixel', model: 'hvit_t_cells', recipes: ['siv-1/object'] })).toMatch(
      /object classifier/,
    );
    expect(forestCompatibility(f, { task: 'object', model: 'hvit_s_cells', recipes: ['siv-1/object'] })).toMatch(
      /hvit_t_cells/,
    );
    expect(forestCompatibility(f, { task: 'object', model: 'hvit_t_cells', recipes: ['other'] })).toMatch(
      /siv-1\/object/,
    );
  });

  it('applyPca centres and projects', () => {
    const feats = {
      recipe: 'r',
      embedding: false,
      classical: [],
      dim: 1,
      pca: { mean: [1, 1], components: [[1, 0]] },
    };
    expect(Array.from(applyPca(feats, [3, 5]))).toEqual([2]);
    expect(Array.from(applyPca({ ...feats, pca: null }, [3, 5]))).toEqual([3, 5]);
  });

  it('transformFeatures standardises (scaler) before the PCA', () => {
    const feats = {
      recipe: 'r',
      embedding: true,
      classical: [],
      dim: 1,
      pca: { mean: [0, 0], components: [[1, 1]] },
      scaler: { mean: [1, 2], scale: [2, 4] },
    };
    // (3-1)/2 + (10-2)/4 = 1 + 2
    expect(Array.from(transformFeatures(feats, [3, 10]))).toEqual([3]);
    expect(Array.from(transformFeatures({ ...feats, scaler: null, pca: null }, [3, 10]))).toEqual([3, 10]);
  });

  it('accepts any micro-sam 2.0.x recipe, and refuses classical or AnyUp features', () => {
    expect(recipeFamily('micro-sam-2.0.5/pixel')).toBe(recipeFamily('micro-sam-2.0.2/pixel'));
    expect(recipeFamily('micro-sam-2.1.0/pixel')).not.toBe(recipeFamily('micro-sam-2.0.2/pixel'));
    const base = {
      task: 'pixel' as const,
      model: 'm',
      classes: [],
      forest: { nFeatures: 1, nClasses: 2, trees: [] },
      features: { recipe: 'micro-sam-2.0.7/pixel', embedding: true, classical: [] as string[], dim: 1, pca: null },
    };
    const expectation = { task: 'pixel' as const, model: 'm', recipes: ['micro-sam-2.0.2/pixel'] };
    expect(forestCompatibility(base, expectation)).toBeNull();
    expect(
      forestCompatibility({ ...base, features: { ...base.features, classical: ['gaussian'] } }, expectation),
    ).toMatch(/classical/);
    expect(
      forestCompatibility({ ...base, features: { ...base.features, upsampling: 'anyup' as const } }, expectation),
    ).toMatch(/AnyUp/);
  });
});
