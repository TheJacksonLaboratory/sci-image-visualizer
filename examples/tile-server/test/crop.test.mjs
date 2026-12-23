/**
 * The example's slide-crop and plain-image stacks, through the socket: a crop returns its
 * cut-outs with their CropOrigin and the carried GeoJSON in cut-out coordinates, a result
 * placed back lands in the whole image's, and a folder of image files is served slice by slice.
 */

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

import { startServer, infoToken } from './harness.mjs';
import { place, toCutout } from '../lib/crop-geojson.mjs';
import { carriedSuffix } from '../lib/crop.mjs';

let server;

/** A solid-colour PNG slice. */
const slice = (file, v, w = 64, h = 48) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: v, g: v, b: v } } }).png().toFile(file);

before(async () => {
  server = await startServer({});
  const stacks = path.join(server.dir, 'stacks');
  await mkdir(path.join(stacks, 'cells'), { recursive: true });
  // Named so a plain sort would put 10 before 2: slices are ordered numerically.
  await slice(path.join(stacks, 'cells', 'z2.png'), 100);
  await slice(path.join(stacks, 'cells', 'z10.png'), 200);
  await slice(path.join(stacks, 'cells', 'z1.png'), 50);
  // Larger than a tile, so it has a coarser pyramid level to crop from.
  await mkdir(path.join(stacks, 'big'), { recursive: true });
  await slice(path.join(stacks, 'big', 'a.png'), 30, 1100, 600);
  await slice(path.join(stacks, 'big', 'b.png'), 60, 1100, 600);
  await mkdir(path.join(stacks, 'single'), { recursive: true });
  await slice(path.join(stacks, 'single', 'only.png'), 10);
});

after(() => server.stop());

async function post(route, body) {
  const res = await fetch(`${server.url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, res };
}

/** Mean grey of a PNG. */
async function grey(buf) {
  const { data } = await sharp(Buffer.from(buf)).raw().toBuffer({ resolveWithObject: true });
  let s = 0;
  for (let i = 0; i < data.length; i += 3) s += data[i];
  return Math.round(s / (data.length / 3));
}

test('a folder of image files is a stack served slice by slice', async () => {
  const list = await (await fetch(`${server.url}/stacks`)).json();
  assert.deepEqual(list.stacks, [
    { id: 'stack-big', name: 'big', slices: 2, width: 1100, height: 600, channels: 1 },
    { id: 'stack-cells', name: 'cells', slices: 3, width: 64, height: 48, channels: 1 },
  ]);

  const info = infoToken('stack-cells');
  const desc = await (await fetch(`${server.url}/tiles/info?info=${info}`)).json();
  assert.equal(desc.z, 3);
  // Per-slice region reads: each zIndex reads its own file, in numeric order.
  for (const [z, v] of [[0, 50], [1, 100], [2, 200]]) {
    const { status, res } = await post('/zoom/region', {
      info,
      roi: { x: 8, y: 8, width: 32, height: 16 },
      screen: { x: 0, y: 0, width: 16, height: 8 },
      zIndex: z,
    });
    assert.equal(status, 200);
    const png = await res.arrayBuffer();
    const meta = await sharp(Buffer.from(png)).metadata();
    assert.deepEqual([meta.width, meta.height], [16, 8]);
    assert.ok(Math.abs((await grey(png)) - v) <= 3, `slice ${z}`);
  }
});

test('crop: cut-outs with their CropOrigin, carried GeoJSON in cut-out coordinates, results placed back', async () => {
  const info = infoToken('stack-cells');
  const prompts = {
    type: 'FeatureCollection',
    features: [
      // Inside the cut-out: kept, moved.
      { type: 'Feature', properties: { objectId: 7, classification: { name: 'cell' } }, geometry: { type: 'Point', coordinates: [20, 15] } },
      // Outside: dropped.
      { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [60, 40] } },
      // Across the edge: clipped to the cut-out.
      {
        type: 'Feature',
        properties: { objectId: 8 },
        geometry: { type: 'Polygon', coordinates: [[[0, 0], [30, 0], [30, 20], [0, 20], [0, 0]]] },
      },
      // On another slice of the stack: not carried to slice 1's cut-out.
      { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [20, 15], plane: { z: 2 } } },
    ],
  };
  const { status, res } = await post('/crop', {
    info,
    zIndex: 1,
    regions: [{ x: 10, y: 10, width: 30, height: 20, name: 'roi A' }],
    carryGeoJson: [{ name: 'slide.microsam-prompts.geojson', geojson: prompts }],
  });
  assert.equal(status, 200, await res.clone().text());
  const body = await res.json();
  assert.deepEqual(body.results, ['roi_A.png']);
  assert.deepEqual(body.origins['roi_A.png'], { x: 10, y: 10, scaleX: 1, scaleY: 1 });
  assert.deepEqual(body.carried['roi_A.png'],
    [{ source: 'slide.microsam-prompts.geojson', uri: 'roi_A.microsam-prompts.geojson', features: 2 }]);

  const png = await (await fetch(`${server.url}/crop/${body.outputDir}/roi_A.png`)).arrayBuffer();
  const meta = await sharp(Buffer.from(png)).metadata();
  assert.deepEqual([meta.width, meta.height], [30, 20]);
  assert.ok(Math.abs((await grey(png)) - 100) <= 3, 'slice 1');

  const carried = await (await fetch(`${server.url}/crop/${body.outputDir}/roi_A.microsam-prompts.geojson`)).json();
  assert.equal(carried.features.length, 2);
  assert.deepEqual(carried.features[0].geometry.coordinates, [10, 5]);
  assert.deepEqual(carried.features[0].properties, { objectId: 7, classification: { name: 'cell' } });
  assert.deepEqual(carried.features[1].geometry.coordinates[0], [[0, 0], [20, 0], [20, 10], [0, 10], [0, 0]]);

  // A result found in the cut-out goes back as <stem>.full-image.geojson.
  const found = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { k: 1 }, geometry: { type: 'Point', coordinates: [5, 5] } }] };
  const placed = await post(`/crop/${body.outputDir}/place`, { cutout: 'roi_A.png', name: 'roi_A.geojson', geojson: found });
  assert.equal(placed.status, 200);
  const p = await placed.res.json();
  assert.equal(p.file, 'roi_A.full-image.geojson');
  assert.deepEqual(p.geojson.features[0].geometry.coordinates, [15, 15]);
  const stored = await (await fetch(`${server.url}/crop/${body.outputDir}/roi_A.full-image.geojson`)).json();
  assert.deepEqual(stored, p.geojson);
});

test('crop at a coarser level reports the scale in its origin', async () => {
  const { res } = await post('/crop', { info: infoToken('stack-big'), scale: 2, regions: [{ x: 9, y: 9, width: 20, height: 10 }] });
  const body = await res.json();
  assert.deepEqual(body.origins['region_1.png'], { x: 8, y: 8, scaleX: 2, scaleY: 2 });
  const meta = await sharp(Buffer.from(await (await fetch(`${server.url}/crop/${body.outputDir}/region_1.png`)).arrayBuffer())).metadata();
  assert.deepEqual([meta.width, meta.height], [11, 6]);
});

test('crop refuses what it cannot do, and its files stay inside the crop directory', async () => {
  assert.equal((await post('/crop', { info: infoToken('stack-cells'), regions: [] })).status, 400);
  assert.equal((await post('/crop', { info: infoToken('stack-cells'), regions: [{ x: 500, y: 500, width: 4, height: 4 }] })).status, 400);
  assert.equal((await post('/crop', { info: infoToken('..'), regions: [{ x: 0, y: 0, width: 4, height: 4 }] })).status, 400);
  assert.equal((await fetch(`${server.url}/crop/not-a-crop/x.png`)).status, 404);
  assert.equal((await fetch(`${server.url}/crop/00000000-0000-0000-0000-000000000000/..%2Fcrop.json`)).status, 404);
  assert.equal((await post('/crop/00000000-0000-0000-0000-000000000000/place', { cutout: 'a', geojson: {} })).status, 404);
});

test('a folder with one file is not a stack', async () => {
  const res = await fetch(`${server.url}/tiles/info?info=${infoToken('stack-single')}`);
  assert.equal(res.status, 400);
});

test('toCutout is the exact inverse of place, and clips lines into the cut-out', () => {
  const origin = { x: 100, y: 50, scaleX: 2, scaleY: 4 };
  const fc = {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { a: 1 }, geometry: { type: 'Point', coordinates: [110, 70, 3] } }],
  };
  const cut = toCutout(fc, origin, 100, 100);
  assert.deepEqual(cut.features[0].geometry.coordinates, [5, 5, 3]);
  assert.deepEqual(place(cut, origin), fc);

  const line = toCutout(
    { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[90, 60], [120, 60]] } },
    { x: 100, y: 50, scaleX: 1, scaleY: 1 },
    10,
    20,
  );
  assert.deepEqual(line.geometry.coordinates, [[0, 10], [10, 10]]);
  assert.equal(carriedSuffix('a/b/slide.microsam-prompts.geojson'), 'microsam-prompts.geojson');
});

test('toCutout clips a polygon as a whole: a cut-out in its hole carries nothing, a concave one splits', () => {
  const at = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
  const feature = (geometry) => ({ type: 'Feature', properties: { objectId: 1 }, geometry });
  // A 0–100 square with a 20–80 hole; the 40–60 cut-out lies inside the hole.
  const holed = feature({
    type: 'Polygon',
    coordinates: [
      [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]],
      [[20, 20], [20, 80], [80, 80], [80, 20], [20, 20]],
    ],
  });
  assert.equal(toCutout(holed, { x: 40, y: 40, scaleX: 1, scaleY: 1 }, 20, 20), null);
  const fc = toCutout({ type: 'FeatureCollection', features: [holed] }, { x: 40, y: 40, scaleX: 1, scaleY: 1 }, 20, 20);
  assert.equal(fc.features.length, 0);
  // A cut-out across the hole's edge keeps only the ring around the hole: 10–30 × 10–30 minus 20–30 × 20–30.
  const corner = toCutout(holed, { x: 10, y: 10, scaleX: 1, scaleY: 1 }, 20, 20);
  assert.equal(corner.geometry.type, 'Polygon');
  assert.equal(corner.geometry.coordinates.length, 1);
  assert.equal(area(corner.geometry.coordinates[0]), 300);

  // A U shape (0–30 wide, notch 10–20 from y 0 to 20) cut across its arms (y 0–10): two parts.
  const u = feature({ type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 20], [20, 20], [20, 0], [30, 0], [30, 30], [0, 30], [0, 0]]] });
  const arms = toCutout(u, at, 30, 10);
  assert.equal(arms.geometry.type, 'MultiPolygon');
  assert.equal(arms.geometry.coordinates.length, 2);
  assert.deepEqual(arms.geometry.coordinates.map((p) => area(p[0])), [100, 100]);
  // A third coordinate is kept, the new corners taking the polygon's.
  const z = toCutout(
    feature({ type: 'Polygon', coordinates: [[[0, 0, 4], [30, 0, 4], [30, 30, 4], [0, 30, 4], [0, 0, 4]]] }),
    at,
    10,
    10,
  );
  assert.ok(z.geometry.coordinates[0].every((p) => p.length === 3 && p[2] === 4));
});

/** Unsigned area of a closed ring. */
function area(ring) {
  let s = 0;
  for (let i = 0; i + 1 < ring.length; i++) s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  return Math.abs(s) / 2;
}
