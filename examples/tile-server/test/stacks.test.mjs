import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { listStacks } from '../lib/stacks.mjs';

const slice = (r, g, b) => sharp({ create: { width: 12, height: 8, channels: 3, background: { r, g, b } } }).png();

/** A temporary stack directory and a writer of stacks into it. */
async function stackDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stacks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = async (name, slices) => {
    await mkdir(path.join(dir, name), { recursive: true });
    for (const [i, s] of slices.entries()) await s.toFile(path.join(dir, name, `s${i}.png`));
  };
  const channels = async () => Object.fromEntries((await listStacks(dir)).map((s) => [s.name, s.channels]));
  return { dir, write, channels };
}

test('a stack of grey slices has one channel, also when they are saved as RGB', async (t) => {
  const { write, channels } = await stackDir(t);
  await write('grey-as-rgb', [slice(9, 9, 9), slice(80, 80, 80), slice(0, 0, 0)]);
  await write('grey', [slice(9, 9, 9).toColourspace('b-w'), slice(50, 50, 50).toColourspace('b-w')]);
  await write('colour', [slice(9, 9, 9), slice(200, 40, 40), slice(0, 0, 0)]);
  assert.deepEqual(await channels(), { 'grey-as-rgb': 1, grey: 1, colour: 3 });
});

test('one colour slice anywhere makes a stack colour', async (t) => {
  const { write, channels } = await stackDir(t);
  const grey = () => slice(80, 80, 80);
  // Not the first, middle or last slice, and one past the first batch.
  await write('second', [grey(), slice(255, 0, 0), grey(), grey()]);
  await write('sixth', [grey(), grey(), grey(), grey(), grey(), slice(255, 0, 0), grey(), grey()]);
  assert.deepEqual(await channels(), { second: 3, sixth: 3 });
});

test('the channels are read again only when the slices change', async (t) => {
  const { dir, write, channels } = await stackDir(t);
  const file = path.join(dir, 'a', 's1.png');
  await write('a', [slice(9, 9, 9), slice(80, 80, 80), slice(0, 0, 0)]);
  await utimes(file, 1e9, 1e9); // a whole second, so it can be set again exactly
  assert.deepEqual(await channels(), { a: 1 });

  // Same size and time but no longer an image: only a cached answer still lists the stack.
  await writeFile(file, Buffer.alloc((await stat(file)).size));
  await utimes(file, 1e9, 1e9);
  assert.deepEqual(await channels(), { a: 1 });

  await slice(255, 0, 0).toFile(file);
  assert.deepEqual(await channels(), { a: 3 });
});
