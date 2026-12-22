// Fetch micro-sam's own sample images (micro_sam/sample_data.py) and lay them out for this
// server, so the viewer's micro-sam ("Cell Segmentation") dialog can be tried on the data
// micro-sam's tutorials and GIFs use:
//
//   node scripts/fetch-microsam-samples.mjs [--cache samples-cache] [--stacks <dir>] [--cogs <dir>]
//                                           [--only a,b] [--with-gt] [--force]
//
// - Downloads into --cache (default ./samples-cache), checks each file's sha256 against the
//   `known_hash` micro-sam pins, and unzips the archives with the system `unzip`. A file whose
//   hash does not match is not used: the script stops with an error.
// - 3-D volumes and the tracking time series become STACK folders in --stacks (default
//   $STACK_DIR, else ./stacks), one 8-bit PNG per slice: served as `stack-microsam-…` and listed
//   by GET /stacks.
// - 2-D images become tile PYRAMIDS in --cogs (default $COG_DIR, else ./cogs), served as
//   `microsam-…` and listed by GET /images.
// - Everything is served as 8-bit: data deeper than that (the 16-bit nucleus volume and
//   whole-slide image) is windowed to the 0.1–99.9th percentile of each band, over the whole
//   volume for a stack. 8-bit data keeps its values.
//
// Re-runnable: a verified download is not fetched again and an entry that is already laid out
// is skipped, unless --force (which also drops the stack's built pyramid from --cogs, so the
// server rebuilds it from the new slices).

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';

import { writePyramid } from '../lib/pyramid.mjs';

const HERE = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2);
const argOf = (flag, dflt) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const CACHE = path.resolve(argOf('--cache', path.join(HERE, 'samples-cache')));
const STACKS = path.resolve(argOf('--stacks', process.env.STACK_DIR || path.join(HERE, 'stacks')));
const COGS = path.resolve(argOf('--cogs', process.env.COG_DIR || path.join(HERE, 'cogs')));
const FORCE = args.includes('--force');
const WITH_GT = args.includes('--with-gt');
const ONLY = argOf('--only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/** micro_sam/sample_data.py's fetchers: URL and the sha256 it pins (`known_hash`). */
const FILES = {
  'image-series.zip': {
    url: 'https://owncloud.gwdg.de/index.php/s/M1zGnfkulWoAhUG/download',
    sha256: '92346ca9770bcaf55248efee590718d54c7135b6ebca15d669f3b77b6afc8706',
  },
  'whole-slide-example-image.tif': {
    url: 'https://owncloud.gwdg.de/index.php/s/6ozPtgBmAAJC1di/download',
    sha256: '3ddb9c9dcc844429932ab951eb0743d5a1af83ee9b0ab54f06ceb2090a606d36',
  },
  'livecell-2d-image.png': {
    url: 'https://owncloud.gwdg.de/index.php/s/fSaOJIOYjmFBjPM/download',
    sha256: '4f190983ea672fc333ac26d735d9625d5abb6e4a02bd4d32523127977a31e8fe',
  },
  'hela-2d-image.png': {
    url: 'https://owncloud.gwdg.de/index.php/s/2sr1DHQ34tV7WEb/download',
    sha256: '908fa00e4b273610aa4e0a9c0f22dfa64a524970852f387908f3fa65238259c7',
  },
  'lucchi-test-volume.tif': {
    url: 'https://documents.epfl.ch/groups/c/cv/cvlab-unit/www/data/%20ElectronMicroscopy_Hippocampus/testing.tif',
    sha256: '2450a904a804164f241144b7d7170eeb7e5299b0b56de1e24d5359a27d2aa35b',
  },
  'DIC-C2DH-HeLa.zip': {
    url: 'http://data.celltrackingchallenge.net/training-datasets/DIC-C2DH-HeLa.zip',
    sha256: '832fed2d05bb7488cf9c51a2994b75f8f3f53b3c3098856211f2d39023c34e1a',
  },
  'hela-ctc-01-gt.zip': {
    url: 'https://owncloud.gwdg.de/index.php/s/AWxQMblxwR99OjC/download',
    sha256: 'c0644d8ebe1390fb60125560ba15aa2342caf44f50ff0667a0318ea0ac6c958b',
  },
  '3d-nucleus-data.tif': {
    url: 'https://owncloud.gwdg.de/index.php/s/eW0uNCo8gedzWU4/download',
    sha256: '4946896f747dc1c3fc82fb2e1320226d92f99d22be88ea5f9c37e3ba4e281205',
  },
};

/** What each sample becomes. `key` is what --only takes. */
const SAMPLES = [
  {
    key: 'livecell',
    run: async () => image(await file('livecell-2d-image.png'), 'microsam-livecell-2d'),
  },
  {
    key: 'hela-2d',
    run: async () => image(await file('hela-2d-image.png'), 'microsam-hela-2d'),
  },
  {
    key: 'wholeslide',
    run: async () => image(await file('whole-slide-example-image.tif'), 'microsam-wholeslide'),
  },
  {
    // Three 2-D images, the third of another size and modality (micro-sam's image-series /
    // batch annotator data): each on its own, and all three as one stack, padded at the
    // bottom/right to the largest, so "Apply to all slices" works through the series.
    key: 'image-series',
    run: async () => {
      const dir = await unzip(await file('image-series.zip'), 'image-series');
      const series = await imagesIn(path.join(dir, 'series'));
      if (!series.length) throw new Error('image-series.zip: no series/*.tif');
      for (const [i, f] of series.entries()) await image(f, `microsam-image-series-${i}`);
      await stack(series, 'microsam-image-series', { pad: true });
    },
  },
  {
    key: 'lucchi',
    run: async () => stack(await file('lucchi-test-volume.tif'), 'microsam-lucchi-em-3d'),
  },
  {
    key: 'nucleus-3d',
    run: async () => stack(await file('3d-nucleus-data.tif'), 'microsam-nucleus-3d'),
  },
  {
    // The frames of sequence 01: the micro-sam dialog's "Track forward" reads slices as time.
    key: 'tracking',
    run: async () => {
      const dir = await unzip(await file('DIC-C2DH-HeLa.zip'), 'DIC-C2DH-HeLa');
      const frames = await imagesIn(path.join(dir, 'DIC-C2DH-HeLa', '01'));
      if (!frames.length) throw new Error('DIC-C2DH-HeLa.zip: no DIC-C2DH-HeLa/01/t*.tif');
      await stack(frames, 'microsam-hela-tracking');
    },
  },
  {
    // Ground-truth label masks for the tracking frames: reference only, unpacked into the
    // cache (samples-cache/hela-ctc-01-gt/masks/), not served.
    key: 'tracking-gt',
    optIn: true,
    run: async () => {
      const dir = await unzip(await file('hela-ctc-01-gt.zip'), 'hela-ctc-01-gt');
      console.log(`  masks: ${path.join(dir, 'masks')}`);
    },
  },
];

// ── Downloads ───────────────────────────────────────────────────────────────

async function sha256(f) {
  const h = createHash('sha256');
  await pipeline(createReadStream(f), h);
  return h.digest('hex');
}

/** The cached, verified copy of `name`, downloaded when missing or not matching its hash. */
async function file(name) {
  const { url, sha256: want } = FILES[name];
  const dest = path.join(CACHE, name);
  if (existsSync(dest) && (await sha256(dest)) === want) return dest;
  await mkdir(CACHE, { recursive: true });
  const tmp = `${dest}.part`;
  console.log(`  downloading ${name} <- ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`${name}: HTTP ${res.status} from ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  const got = await sha256(tmp);
  if (got !== want) {
    await rm(tmp, { force: true });
    throw new Error(`${name}: sha256 ${got} does not match micro-sam's ${want}; not using it`);
  }
  await rename(tmp, dest);
  return dest;
}

/** Unzip `zip` into the cache folder `name` (once), with the system `unzip`. */
async function unzip(zip, name) {
  const dir = path.join(CACHE, name);
  if (!existsSync(dir) || FORCE) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    execFileSync('unzip', ['-q', '-o', zip, '-d', dir], { stdio: 'inherit' });
  }
  return dir;
}

/** The image files in `dir`, in name order (numbers numerically). */
async function imagesIn(dir) {
  const names = await readdir(dir).catch(() => []);
  return names
    .filter((n) => /\.(png|jpe?g|tiff?)$/i.test(n) && !n.startsWith('.'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((n) => path.join(dir, n));
}

// ── Pixels ──────────────────────────────────────────────────────────────────

/**
 * The planes to lay out, as `{ file, page }`: every page of ONE multi-page TIFF (a volume), or
 * the first page of each of several files (an image's further pages are thumbnails or the like:
 * the series' im2.tif carries a 1×1 second page, which micro-sam's imageio.imread skips too).
 */
async function planesOf(inputs) {
  if (Array.isArray(inputs)) return inputs.map((file) => ({ file, page: 0 }));
  const { pages = 1 } = await sharp(inputs, { limitInputPixels: false }).metadata();
  return Array.from({ length: pages }, (_, page) => ({ file: inputs, page }));
}

/**
 * One plane as an 8-bit sharp image (grey stays grey, RGB stays RGB). A plane deeper than
 * 8 bits is mapped through `windows`, one [lo, hi] per band: its volume's.
 */
async function plane8({ file: f, page }, windows) {
  const src = () => sharp(f, { page, limitInputPixels: false });
  const meta = await src().metadata();
  if (!isDeep(meta)) return src();
  const { data, info } = await deepRaw(src(), meta);
  const bands = info.channels;
  const out = Buffer.alloc(info.width * info.height * bands);
  for (let b = 0; b < bands; b++) {
    const [lo, hi] = windows[b];
    const scale = hi > lo ? 255 / (hi - lo) : 0;
    for (let i = b; i < out.length; i += bands)
      out[i] = Math.max(0, Math.min(255, Math.round((data[i] - lo) * scale)));
  }
  return sharp(out, { raw: { width: info.width, height: info.height, channels: bands } });
}

const isDeep = (meta) => !['uchar', 'char'].includes(meta.depth);

/**
 * A deep plane's samples as 16-bit values, grey or RGB. The colourspace has to be named:
 * without it sharp hands the raw output over as 8-bit sRGB widened to 16 bits.
 */
async function deepRaw(img, meta) {
  const bands = meta.channels >= 3 ? 3 : 1;
  const { data, info } = await img
    .toColourspace(bands === 1 ? 'grey16' : 'rgb16')
    .raw({ depth: 'ushort' })
    .toBuffer({ resolveWithObject: true });
  const arr = new Uint16Array(data.buffer, data.byteOffset, data.length / 2);
  return { data: arr, info: { ...info, channels: bands } };
}

/** The 0.1–99.9th percentile window per band over every plane (null when they are 8-bit). */
async function volumeWindows(planes) {
  let values = null;
  for (const p of planes) {
    const img = sharp(p.file, { page: p.page, limitInputPixels: false });
    const meta = await img.metadata();
    if (!isDeep(meta)) return null;
    const { data, info } = await deepRaw(img, meta);
    const bands = info.channels;
    values ??= Array.from({ length: bands }, () => []);
    // A strided sample is plenty for a percentile and keeps memory flat for big volumes.
    const step = Math.max(1, Math.floor(data.length / bands / 200000));
    for (let px = 0; px < data.length / bands; px += step) {
      for (let b = 0; b < bands; b++) values[b].push(data[px * bands + b]);
    }
  }
  return values.map((v) => {
    v.sort((a, b) => a - b);
    const at = (q) => v[Math.min(v.length - 1, Math.floor(q * v.length))];
    return [at(0.001), at(0.999)];
  });
}

// ── Outputs ─────────────────────────────────────────────────────────────────

/** A 2-D image as tile pyramid `<COGS>/<id>`. */
async function image(input, id) {
  const outDir = path.join(COGS, id);
  if (existsSync(path.join(outDir, 'descriptor.json')) && !FORCE) return skip(id, outDir);
  await rm(outDir, { recursive: true, force: true });
  const planes = await planesOf(input);
  const windows = await volumeWindows(planes.slice(0, 1));
  const png = await (await plane8(planes[0], windows)).png().toBuffer();
  const source = sharp(png).toColourspace('srgb');
  const { width, height } = await sharp(png).metadata();
  const d = await writePyramid(outDir, source, { width, height });
  console.log(`  ${id}: ${width}x${height}, ${d.realLevels} levels -> ${outDir}`);
}

/**
 * The planes of `inputs` (files, or one multi-page TIFF) as stack folder `<STACKS>/<name>`,
 * one 8-bit PNG per slice. `pad`: bring every slice to the largest size by padding it at the
 * bottom/right with black (the stack builder would otherwise stretch it to the first's size).
 */
async function stack(inputs, name, { pad = false } = {}) {
  const dir = path.join(STACKS, name);
  const planes = await planesOf(inputs);
  const done = (await imagesIn(dir)).length === planes.length;
  if (done && !FORCE) return skip(`stack-${name}`, dir);
  await rm(dir, { recursive: true, force: true });
  // A pyramid built from the old slices would keep being served.
  await rm(path.join(COGS, `stack-${name}`), { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const windows = await volumeWindows(planes);
  let size = null;
  if (pad) {
    size = { width: 0, height: 0 };
    for (const p of planes) {
      const m = await sharp(p.file, { page: p.page }).metadata();
      size = { width: Math.max(size.width, m.width), height: Math.max(size.height, m.height) };
    }
  }
  const digits = String(planes.length - 1).length;
  for (const [z, p] of planes.entries()) {
    let img = await plane8(p, windows);
    if (size) {
      const m = await sharp(await img.png().toBuffer()).metadata();
      img = sharp(await img.png().toBuffer()).extend({
        right: size.width - m.width,
        bottom: size.height - m.height,
        background: '#000000',
      });
    }
    await img.png().toFile(path.join(dir, `slice-${String(z).padStart(digits, '0')}.png`));
  }
  const first = await sharp(path.join(dir, `slice-${'0'.padStart(digits, '0')}.png`)).metadata();
  console.log(
    `  stack-${name}: ${planes.length} slices, ${first.width}x${first.height}` +
      `${windows ? `, window ${windows.map((w) => w.join('..')).join(' / ')}` : ''} -> ${dir}`,
  );
}

function skip(id, where) {
  console.log(`  ${id}: already there (${where}); --force rebuilds it`);
}

// ── Main ────────────────────────────────────────────────────────────────────

console.log(`[microsam-samples] cache ${CACHE}\n  stacks -> ${STACKS}\n  images -> ${COGS}`);
const wanted = SAMPLES.filter((s) =>
  ONLY.length ? ONLY.includes(s.key) : !s.optIn || (s.key === 'tracking-gt' && WITH_GT),
);
const failed = [];
for (const s of wanted) {
  console.log(`[microsam-samples] ${s.key}`);
  try {
    await s.run();
  } catch (err) {
    console.error(`  FAILED: ${err?.message || err}`);
    failed.push(s.key);
  }
}
if (failed.length) {
  console.error(`[microsam-samples] failed: ${failed.join(', ')}`);
  process.exit(1);
}
console.log('[microsam-samples] done');
