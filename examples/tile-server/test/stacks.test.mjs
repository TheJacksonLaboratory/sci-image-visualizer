import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { listStacks } from '../lib/stacks.mjs';

const slice = (r, g, b) =>
  sharp({ create: { width: 12, height: 8, channels: 3, background: { r, g, b } } }).png();

test('a stack of grey slices has one channel, also when they are saved as RGB', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stacks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = async (name, slices) => {
    await mkdir(path.join(dir, name));
    for (const [i, s] of slices.entries()) await s.toFile(path.join(dir, name, `s${i}.png`));
  };
  await write('grey-as-rgb', [slice(9, 9, 9), slice(80, 80, 80), slice(0, 0, 0)]);
  await write('grey', [slice(9, 9, 9).toColourspace('b-w'), slice(50, 50, 50).toColourspace('b-w')]);
  await write('colour', [slice(9, 9, 9), slice(200, 40, 40), slice(0, 0, 0)]);
  const channels = Object.fromEntries((await listStacks(dir)).map((s) => [s.name, s.channels]));
  assert.deepEqual(channels, { 'grey-as-rgb': 1, grey: 1, colour: 3 });
});
