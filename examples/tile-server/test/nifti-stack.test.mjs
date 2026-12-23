// A 16-bit NIfTI stack through the tile routes, made like the mouse-atlas volumes: background 0 in
// every slice, and one slice with a few voxels far below it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

import { robustRange } from '../lib/nifti-stack.mjs';
import { infoToken, startServer } from './harness.mjs';

const [W, H, Z] = [600, 40, 4];
const BAD = 2;
let server;

function volume() {
  const b = Buffer.alloc(352 + W * H * Z * 2);
  b.writeInt32LE(348, 0);
  [3, W, H, Z, 1, 1, 1, 1].forEach((d, i) => b.writeInt16LE(d, 40 + 2 * i));
  b.writeInt16LE(4, 70);
  b.writeInt16LE(16, 72);
  for (let i = 0; i < 8; i++) b.writeFloatLE(1, 76 + 4 * i);
  b.writeFloatLE(352, 108);
  for (let z = 0; z < Z; z++) {
    for (let y = 10; y < 30; y++) {
      for (let x = 100; x < 500; x++) {
        const v = z === BAD && y === 20 && x < 105 ? -8000 : Math.round(((x - 100) * 3000) / 399);
        b.writeInt16LE(v, 352 + 2 * ((z * H + y) * W + x));
      }
    }
  }
  return b;
}

before(async () => {
  server = await startServer();
  await writeFile(path.join(server.dir, 'stacks', 'atlas.nii'), volume());
});
after(() => server.stop());

const url = (route, query) => `${server.url}/${route}?info=${infoToken('stack-atlas')}${query}`;
const get = async (route, query = '') => {
  const res = await fetch(url(route, query));
  assert.equal(res.status, 200, await (res.ok ? '' : res.text()));
  return res;
};
async function background(z, extra = '') {
  const res = await get('tile', `&res=0&col=0&row=0&z=${z}&tileSize=512${extra}`);
  const { data } = await sharp(Buffer.from(await res.arrayBuffer())).raw().toBuffer({ resolveWithObject: true });
  return data[0];
}

test('it is listed and described as a one-channel 16-bit stack', async () => {
  const { stacks } = await (await fetch(`${server.url}/stacks`)).json();
  assert.deepEqual(stacks, [{ id: 'stack-atlas', name: 'atlas', slices: Z, width: W, height: H, channels: 1 }]);
  const d = await (await get('tiles/info')).json();
  assert.equal(d.z, Z);
  assert.equal(d.channelInfo[0].bitDepth, 16);
  assert.deepEqual(d.levels.map((l) => l.width), [600, 300]);
  assert.equal(d.mppX, undefined); // the header names no unit
});

test('stackWindow draws the background the same in every slice; without it the slices differ', async () => {
  const own = await Promise.all([0, BAD].map((z) => background(z)));
  assert.ok(own[1] - own[0] > 100, String(own));
  const shared = await Promise.all([0, 1, 2, 3].map((z) => background(z, '&stackWindow=true')));
  assert.deepEqual(shared, [0, 0, 0, 0]);
});

test('edge tiles, the preview and a region are cut to size', async () => {
  const size = async (res) => {
    const m = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    return [m.width, m.height];
  };
  assert.deepEqual(await size(await get('tile', '&res=0&col=1&row=0&z=1&tileSize=512')), [600 - 512, H]);
  assert.deepEqual(await size(await get('preview', '&z=1&tier=small')), [128, 9]);
  const region = await fetch(`${server.url}/zoom/region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ info: infoToken('stack-atlas'), roi: { x: 590, y: 0, width: 50, height: 20 }, zIndex: 1 }),
  });
  assert.deepEqual(await size(region), [10, 20]);
  assert.equal((await fetch(url('tile', '&res=0&col=2&row=0&tileSize=512'))).status, 404);
});

test("the histogram has the slice's own values, and the stack's range when asked", async () => {
  const own = await (await get('histogram', `&channel=0&z=${BAD}&bins=256`)).json();
  assert.equal(own.observedMin, -8000);
  assert.equal(own.windowMin, null);
  assert.equal(own.counts.reduce((a, b) => a + b), W * H);
  const shared = await (await get('histogram', `&channel=0&z=${BAD}&bins=256&stackWindow=true`)).json();
  assert.deepEqual([shared.windowMin, shared.windowMax], [0, 3000]);
});

test('an end of the range moves in only for a far outlier', () => {
  const labels = Float64Array.from({ length: 100000 }, (_, i) => (i === 5 ? 100 : i % 90));
  assert.deepEqual(robustRange(labels, 0, 100), [0, 100]);
  assert.equal(robustRange(new Float64Array(4), 0, 0), null);
});
