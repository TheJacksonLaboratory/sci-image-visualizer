// Fetch 3D mouse embryo reference volumes of the eMouseAtlas project (Edinburgh DataShare) into the
// server's stacks:
//
//   node scripts/fetch-mouse-atlas.mjs [--stacks <dir>] [--only ts23,ts25]
//
// Each is a 16-bit NIfTI of about 400 MB, saved as `mouse-atlas-….nii` in --stacks (default $STACK_DIR,
// else ./stacks) and served as `stack-mouse-atlas-…`. By default only TS23 is fetched. Both have a
// few very negative artefact voxels in some slices, which is what the viewer's "Same scale for all
// slices" switch is for.
//
// Licence: Creative Commons Attribution 4.0 (CC BY 4.0). Cite the DOI printed for each.
//
// Re-runnable: a volume whose checksum matches is not fetched again.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BITSTREAMS = 'https://datashare.ed.ac.uk/server/api/core/bitstreams';
const VOLUMES = {
  ts23: {
    file: 'mouse-atlas-TS23-EMA82.nii',
    id: 'fa471680-26db-4b06-a9d7-0aaaa65f8381',
    sha256: '9d0af51e446e8911119a140c1319c0286b53002960aefb2c9d3c8b2e16e4e335',
    title: 'EMA82, Theiler stage 23',
    doi: 'https://doi.org/10.7488/ds/2173',
  },
  ts25: {
    file: 'mouse-atlas-TS25-EMA117.nii',
    id: 'af46a616-c858-466c-98d1-aff1812755c6',
    sha256: 'e60d69cb3f2af43fa2a78b5ca2da28c708e7b01638cc8bf3bdaa63614b259a00',
    title: 'EMA117, Theiler stage 25',
    doi: 'https://doi.org/10.7488/ds/2166',
  },
};

const args = process.argv.slice(2);
const argOf = (flag, dflt) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined) ?? dflt;
const STACKS = path.resolve(
  argOf('--stacks', process.env.STACK_DIR || new URL('../stacks', import.meta.url).pathname),
);

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

await mkdir(STACKS, { recursive: true });
for (const key of argOf('--only', 'ts23').split(',')) {
  const v = VOLUMES[key.trim().toLowerCase()];
  if (!v) throw new Error(`unknown volume "${key}": use ${Object.keys(VOLUMES).join(', ')}`);
  const target = path.join(STACKS, v.file);
  if ((await sha256(target).catch(() => null)) === v.sha256) {
    console.log(`${v.file}: already there`);
  } else {
    console.log(`${v.file}: downloading ${v.title} (about 400 MB)…`);
    const res = await fetch(`${BITSTREAMS}/${v.id}/content`);
    if (!res.ok) throw new Error(`${v.file}: HTTP ${res.status}`);
    // Not `.nii` until it is whole and checked, so a running server never lists half a volume.
    const part = `${target}.part`;
    await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
    const got = await sha256(part);
    if (got !== v.sha256) {
      await rm(part);
      throw new Error(`${v.file}: checksum mismatch (${got})`);
    }
    await rename(part, target);
  }
  console.log(`  served as stack-${v.file.slice(0, -4)} · CC BY 4.0 · Graham et al. (2017), ${v.doi}`);
}
