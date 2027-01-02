/** Grey levels around the background that still count as it (scanner noise, JPEG ringing). */
const BACKGROUND_SPREAD = 16;
/** Voxels read per face and over the whole volume: enough to judge by, at any volume size. */
const MAX_SAMPLES = 200_000;

/** Count up to {@link MAX_SAMPLES} of `count` voxels in `histogram`; `at(i)` is the index in `data` of the i-th. */
function sample(histogram: Uint32Array, data: Uint8Array, count: number, at: (i: number) => number): void {
  // An odd stride, so that a volume with even sides is not read along a few columns only.
  const stride = Math.max(1, Math.ceil(count / MAX_SAMPLES)) | 1;
  for (let i = 0; i < count; i += stride) histogram[data[at(i)]]++;
}

/** The sum of `histogram` from `lo` to `hi`, both included and held to 0..255. */
function between(histogram: Uint32Array, lo: number, hi: number): number {
  let n = 0;
  for (let v = Math.max(0, lo); v <= Math.min(255, hi); v++) n += histogram[v];
  return n;
}

/**
 * The darkest grey of a uint8 volume's background when it is a dark object on a bright one, as a
 * brightfield scan is: its outer faces are mostly one bright grey, and what differs from that grey
 * is mostly darker. Null for any other volume.
 *
 * A volume is drawn with its value as its opacity, so such a background is a solid box around the
 * object. A stack whose tissue fills the frame (faces of many greys) and a bright object on a
 * mid-grey background are not one.
 */
export function brightBackground(vol: {
  data: Uint8Array;
  width: number;
  height: number;
  depth: number;
}): number | null {
  const { data, width: w, height: h, depth: d } = vol;
  const plane = w * h;
  const faces = new Uint32Array(256);
  for (const z of [0, d - 1]) sample(faces, data, plane, (i) => z * plane + i);
  for (const y of [0, h - 1]) sample(faces, data, w * d, (i) => Math.floor(i / w) * plane + y * w + (i % w));
  for (const x of [0, w - 1]) sample(faces, data, h * d, (i) => i * w + x);

  const total = between(faces, 0, 255);
  let background = 0;
  for (let seen = faces[0]; seen * 2 < total; seen += faces[background]) background++;
  const lo = background - BACKGROUND_SPREAD;
  const hi = background + BACKGROUND_SPREAD;
  if (background < 128 || between(faces, lo, hi) * 2 < total) return null;

  const all = new Uint32Array(256);
  sample(all, data, plane * d, (i) => i);
  return between(all, 0, lo - 1) > 4 * between(all, hi + 1, 255) ? lo : null;
}

/**
 * The negative of a uint8 volume, as a copy, with its background (`background` and brighter, see
 * {@link brightBackground}) at 0. Subtracting alone would leave a light grey or noisy background
 * above 0, and a ray is only empty when every voxel on it is 0.
 */
export function negativeOf(data: Uint8Array, background: number): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] >= background ? 0 : 255 - data[i];
  return out;
}
