/**
 * Factory for the micro-sam compute Web Worker, in its own module so the
 * `import.meta.url` reference the bundler needs never reaches the ts-jest CommonJS
 * compile of anything that uses it (as `workers/spatial-math-worker.ts`).
 */
export function createMicroSamComputeWorker(): Worker {
  return new Worker(new URL('./micro-sam-compute.worker', import.meta.url), { type: 'module' });
}
