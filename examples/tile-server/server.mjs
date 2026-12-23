// Lightweight tile server implementing the subset of the sci-image-visualizer
// "slide-crop server" contract that the tiled (Mode A) render path exercises:
//
//   GET  /tiles/info?info=<b64>[&tileSize=]   -> TileDescriptor JSON (200 ready)
//   GET  /tile?info=<b64>&res=&col=&row=&z=&tileSize=[&channel=] -> image/png
//   POST /zoom/region  { info, roi, screen, zIndex }             -> image/png
//
// …the SLIDE-CROP contract (the JIT slide-crop worker's, small; see lib/crop.mjs):
//
//   POST /crop { info, regions: [{x,y,width,height,name?}], zIndex?, scale?, carryGeoJson?: [{name, geojson}] }
//        -> { outputDir, results: [<cut-out>], origins: { <cut-out>: CropOrigin },
//             carried: null | { <cut-out>: [{ source, uri: <cutout-stem>.<source-suffix>, features }] } }
//   GET  /crop/:outputDir/:file               -> a cut-out (PNG) or a carried / placed GeoJSON
//   POST /crop/:outputDir/place { cutout, name?, geojson } -> { file: <stem>.full-image.geojson, geojson }
//
// …STACKS OF PLAIN IMAGE FILES ($STACK_DIR/<dir>/, one image per slice), served as image
// `stack-<dir>` through every tile route above, slice by slice (lib/stacks.mjs):
//
//   GET  /stacks                              -> { stacks: [{ id, name, slices, width, height, channels }] }
//
// …plus the SPATIAL-OMICS data plane the library's SpatialDataHttpService
// speaks (see src/lib/implementations/spatial-data-http/spatial-wire.ts):
//
//   GET  /spatial/datasets                    -> { datasets: [...] }
//   GET  /spatial/:id/manifest                -> manifest JSON
//   GET  /spatial/:id/{coords,radius,polygons}-> raw little-endian typed arrays
//   GET  /spatial/:id/ids                     -> { ids: [...] }
//   GET  /spatial/:id/column/:name            -> u16 codes | f32 values
//   GET  /spatial/:id/feature/:name           -> f32 vector (ranged read)
//   GET  /spatial/:id/embedding/:name         -> f32[N] per dim (bundle only)
//   GET  /spatial/:id/features?q=&limit=      -> { names: [...] }
//
// …and REGION SOURCES, large GeoJSON region sets served as level-of-detail tiles for the
// library's HTTP region source (see lib/regions.mjs):
//
//   GET  /regions                             -> { sets: [{ id, kind }] }
//   GET  /regions/:id/info                    -> RegionSourceInfo
//   GET  /regions/:id/tile/:z/:level/:gx/:gy  -> { features: [...] }
//   POST /regions/:id/features { ids }        -> { features: [{ id, feature }] }
//   POST /regions/:id/index { z, offset, limit, label?, exclude?, classes? } -> { total, rows }
//   POST /regions/:id/classes { z | all: true, exclude? }  -> { <class>: count } (all: every plane)
//   POST /regions/:id/outlines { classes, level, exclude? } -> { slices: [{ z, rings, lines?, … }] }
//        (each ring's feature in ringGroups; classes null: every class, each outline labelled
//        in ringLabels / lineLabels)
//   POST /regions/:id/export { exclude, extra } -> GeoJSON FeatureCollection
//
// The `info` param is an OPAQUE, URL-safe base64 token minted by the browser
// example's host adapter (ServerTileAccessAdapter). Here it decodes to
// `{ image: "<imageId>" }` naming a pyramid under $COG_DIR. The library never
// inspects it — the host and this server agree on its shape.
//
// Histogram / export/tiff are only needed for >8-bit images; these demo slides
// are 8-bit RGB brightfield, so they are intentionally omitted (the library only
// calls them when channelInfo reports bitDepth > 8).

import express from 'express';
import cors from 'cors';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';

const pathJoin = path.join;
const sharpFor = (raw, width, height) => sharp(raw, { raw: { width, height, channels: 3 } });
import { loadDescriptor, readTile, readRegion, readPreview, listImages, cogPath } from './lib/cog.mjs';
import {
  listSpatialDatasets,
  loadManifest,
  openWireFile,
  readIds,
  readColumn,
  readEmbedding,
  readFeatureVector,
  searchFeatures,
} from './lib/spatial.mjs';
import {
  listZarrDatasets,
  zarrManifest,
  zarrCoords,
  zarrRadius,
  zarrIds,
  zarrColumn,
  zarrEmbedding,
  zarrFeature,
  zarrFeatureSearch,
  zarrPolygons,
  zarrImageSource,
} from './lib/spatial-zarr.mjs';
import {
  listStDatasets,
  stManifest,
  stCoords,
  stIds,
  stColumn,
  stFeature,
  stFeatureSearch,
  stImage,
} from './lib/spatial-st.mjs';
import { writePyramid } from './lib/pyramid.mjs';
import { listStacks, buildStack } from './lib/stacks.mjs';
import {
  listNiftiStacks,
  niftiHistogram,
  openNiftiStack,
  readNiftiPreview,
  readNiftiRegion,
  readNiftiTile,
} from './lib/nifti-stack.mjs';
import { cropRegions, cutoutStem, placeCutoutGeoJson } from './lib/crop.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  listH5adDatasets,
  h5adManifest,
  h5adCoords,
  h5adIds,
  h5adColumn,
  h5adFeature,
  h5adFeatureSearch,
  h5adEmbedding,
  h5adImageSource,
  h5adHas,
} from './lib/spatial-h5ad.mjs';
import {
  listAbcDatasets,
  abcManifest,
  abcCoords,
  abcColumn,
  abcFeature,
  abcFeatureSearch,
  abcVolume,
} from './lib/spatial-abc.mjs';
import { readArray } from './lib/zarr3.mjs';
import { listRegionSets, openRegionSet } from './lib/regions.mjs';
import {
  listXeniumDatasets,
  xeniumManifest,
  xeniumCoords,
  xeniumRadius,
  xeniumColumn,
  xeniumFeature,
  xeniumFeatureSearch,
  xeniumPolygonTile,
  xeniumTranscriptTile,
  xeniumTranscriptBins,
  xeniumDensity,
  xeniumTranscriptSummary,
  xeniumImportGroups,
  xeniumTranscriptCounts,
  xeniumMarkerGenes,
  xeniumGeneBins,
} from './lib/spatial-xenium.mjs';

const PORT = Number(process.env.PORT || 8090);
const COG_DIR = process.env.COG_DIR ? process.env.COG_DIR : new URL('./cogs', import.meta.url).pathname;
const SPATIAL_DIR = process.env.SPATIAL_DIR
  ? process.env.SPATIAL_DIR
  : new URL('./spatial', import.meta.url).pathname;
// Directory of SpatialData *.zarr stores, served LIVE — no build step. Each
// (store, table, region) triple becomes a dataset.
// A plain `.h5ad` dropped in here is served with no conversion command: CSC directly,
// CSR through a bundle built on first open. See lib/spatial-h5ad.mjs.
const H5AD_DIR = process.env.H5AD_DIR ? process.env.H5AD_DIR : new URL('./h5ad', import.meta.url).pathname;
const ZARR_DIR = process.env.ZARR_DIR ? process.env.ZARR_DIR : new URL('./stores', import.meta.url).pathname;
// Directory of LEGACY Spatial Transcriptomics bundles (gzipped TSV counts +
// HE JPEGs + spot-selection tables), one sub-directory each. See lib/spatial-st.mjs.
const ST_DIR = process.env.ST_DIR ? process.env.ST_DIR : new URL('./st', import.meta.url).pathname;
// Allen Brain Cell Atlas CSVs — the only 3D source here (see lib/spatial-abc.mjs
// and scripts/fetch-abc.mjs). Absent unless someone has run the fetch script.
const ABC_DIR = process.env.ABC_DIR ? process.env.ABC_DIR : new URL('./abc', import.meta.url).pathname;
// 10x Xenium output bundles read IN PLACE — a local `*_xe_outs.zip`, an unzipped `outs/`,
// or a `<id>.json` pointing at an HTTP(S)/gs:// URL. See lib/spatial-xenium.mjs.
const XENIUM_DIR = process.env.XENIUM_DIR ? process.env.XENIUM_DIR : new URL('./xenium', import.meta.url).pathname;
// Large GeoJSON region sets served as level-of-detail tiles: `<id>.geojson`, or a folder of
// per-slice `*.geojson`. See lib/regions.mjs.
const REGION_DIR = process.env.REGION_DIR
  ? process.env.REGION_DIR
  : new URL('./regions', import.meta.url).pathname;

// Stacks of plain image files, one sub-directory per stack (see lib/stacks.mjs).
const STACK_DIR = process.env.STACK_DIR ? process.env.STACK_DIR : new URL('./stacks', import.meta.url).pathname;
// Where POST /crop writes its cut-outs, carried GeoJSON and placed results, one directory per crop.
const CROP_DIR = process.env.CROP_DIR ? process.env.CROP_DIR : new URL('./crops', import.meta.url).pathname;

const app = express();

// OpenSeadragon's tile loader sets ajaxWithCredentials:true, which forbids a
// wildcard ACAO — echo the request origin and allow credentials. For a public,
// unauthenticated demo this is harmless; a real deployment would restrict origin.
app.use(cors({ origin: true, credentials: true }));
// A region export carries the viewer's edited regions back: larger than the other bodies.
app.use('/regions/:id/export', express.json({ limit: '200mb' }));
// A crop carries the GeoJSON drawn on the whole image; a place brings a cut-out's results back.
app.use('/crop', express.json({ limit: '200mb' }));
app.use(express.json({ limit: '1mb' }));
// Cell-group tables imported from the viewer: about 30 MB for 700k cells with long labels.
app.use('/spatial/:id/groups', express.text({ type: '*/*', limit: '50mb' }));

/**
 * Who may import a cell grouping. An import is a persistent write every viewer of the
 * dataset sees, so a server reachable by others must not take one from anybody:
 * - `GROUP_IMPORT_TOKEN=<secret>` — callers send `Authorization: Bearer <secret>`.
 * - `GROUP_IMPORT=open` — anyone; only for a server on your own machine.
 * - neither (the default) — imports are refused.
 */
const GROUP_IMPORT_TOKEN = process.env.GROUP_IMPORT_TOKEN || '';
const GROUP_IMPORT_OPEN = process.env.GROUP_IMPORT === 'open';

function allowGroupImport(req, res) {
  if (GROUP_IMPORT_TOKEN) {
    const sent = String(req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(sent);
    const b = Buffer.from(GROUP_IMPORT_TOKEN);
    if (a.length === b.length && timingSafeEqual(a, b)) return true;
    res.status(401).json({ error: "group import needs the server's import token" });
    return false;
  }
  if (GROUP_IMPORT_OPEN) return true;
  res.status(403).json({
    error: 'group import is disabled on this server (set GROUP_IMPORT_TOKEN, or GROUP_IMPORT=open locally)',
  });
  return false;
}

function decodeInfo(raw) {
  const b64 = String(raw ?? '');
  const json = Buffer.from(b64, 'base64url').toString('utf8');
  const info = JSON.parse(json);
  if (!info || typeof info.image !== 'string') throw new Error('info missing "image"');
  return info;
}

/**
 * Materialise a Zarr-backed dataset's tissue image into $COG_DIR the first time
 * it is asked for, so OSD's tile path is unchanged and only the first request
 * pays. `<datasetId>-tissue` is the id `zarrManifest` advertises.
 */
const pyramidJobs = new Map();
async function ensureZarrImage(imageId) {
  if (!imageId.endsWith('-tissue')) return;
  const datasetId = imageId.slice(0, -'-tissue'.length);
  try {
    await loadDescriptor(COG_DIR, imageId);
    return; // already built
  } catch {
    /* fall through and build */
  }

  // One build per image, even under concurrent tile requests.
  if (!pyramidJobs.has(imageId)) {
    pyramidJobs.set(
      imageId,
      (async () => {
        // A Zarr store holds the image as a cyx array; a legacy ST bundle holds a
        // JPEG. Try each, and let the error surface if neither owns this id.
        let source;
        try {
          source = { kind: 'zarr', ...(await zarrImageSource(ZARR_DIR, datasetId)) };
        } catch {
          try {
            source = { kind: 'st', ...(await stImage(ST_DIR, datasetId)) };
          } catch {
            // A Visium `.h5ad` carries its tissue image in `uns/spatial/<lib>/images`.
            source = { kind: 'h5ad', ...(await h5adImageSource(H5AD_DIR, datasetId)) };
          }
        }
        console.log(`[tile-server] building pyramid for ${imageId} from ${source.kind}`);

        let input;
        let width;
        let height;
        if (source.kind === 'zarr') {
          const img = await readArray(source.root, `images/${source.imageName}/${source.levelPath}`);
          const [bands, h, w] = img.shape;
          width = w;
          height = h;
          const rgb = Buffer.allocUnsafe(width * height * 3);
          const plane = width * height;
          for (let p = 0; p < plane; p++) {
            rgb[p * 3] = img.data[p];
            rgb[p * 3 + 1] = bands > 1 ? img.data[plane + p] : img.data[p];
            rgb[p * 3 + 2] = bands > 2 ? img.data[2 * plane + p] : img.data[p];
          }
          input = sharpFor(rgb, width, height);
        } else if (source.kind === 'h5ad') {
          // Already RGB bytes from `uns/spatial/<lib>/images/hires`, not an encoded file, so
          // it goes to sharp as a raw buffer the way the zarr planes do.
          width = source.width;
          height = source.height;
          input = sharpFor(source.rgb, width, height);
        } else {
          input = sharp(source.bytes, { limitInputPixels: false });
          const meta = await input.metadata();
          width = meta.width;
          height = meta.height;
        }
        await writePyramid(pathJoin(COG_DIR, imageId), input, {
          width,
          height,
          mppX: source.mpp,
          mppY: source.mpp,
        });
        console.log(`[tile-server] pyramid ready: ${imageId} (${width}x${height})`);
      })().finally(() => pyramidJobs.delete(imageId)),
    );
  }
  await pyramidJobs.get(imageId);
}

/** Build a stack of plain image files into $COG_DIR the first time it is asked for. */
const stackJobs = new Map();
async function ensureStackImage(imageId) {
  if (!imageId.startsWith('stack-')) return;
  try {
    await loadDescriptor(COG_DIR, imageId);
    return;
  } catch {
    /* build it */
  }
  if (!stackJobs.has(imageId)) {
    stackJobs.set(
      imageId,
      buildStack(STACK_DIR, imageId, cogPath(COG_DIR, imageId)).finally(() => stackJobs.delete(imageId)),
    );
  }
  await stackJobs.get(imageId);
}

/** Whatever an image id needs built before the tile routes can read it. */
async function ensureImage(imageId) {
  await ensureZarrImage(imageId).catch(() => undefined);
  await ensureStackImage(imageId).catch((err) => console.warn(`[tile-server] stack ${imageId}: ${err?.message || err}`));
}

app.get('/tiles/info', async (req, res) => {
  try {
    const { image } = decodeInfo(req.query.info);
    const volume = await openNiftiStack(STACK_DIR, image);
    if (volume) return res.set('Cache-Control', 'no-cache').json(volume.descriptor);
    await ensureImage(image);
    const desc = await loadDescriptor(COG_DIR, image);
    // Pyramids are pre-generated, so the descriptor is always ready (200). A
    // server that lazily fetched the source from a bucket would return 202 here
    // while caching, and the library would poll until 200.
    res.set('Cache-Control', 'public, max-age=86400').json(desc);
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

app.get('/tile', async (req, res) => {
  try {
    const { image } = decodeInfo(req.query.info);
    const volume = await openNiftiStack(STACK_DIR, image);
    if (volume) {
      const tile = await readNiftiTile(volume, {
        res: intParam(req.query.res, 0),
        col: intParam(req.query.col, 0),
        row: intParam(req.query.row, 0),
        tileSize: intParam(req.query.tileSize, 512),
        z: intParam(req.query.z, 0),
        shared: req.query.stackWindow === 'true',
      });
      return res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=86400').send(tile);
    }
    // A client that jumps straight to /tile still gets a built pyramid.
    await ensureImage(image);
    const png = await readTile(
      COG_DIR,
      image,
      intParam(req.query.res, 0),
      intParam(req.query.col, 0),
      intParam(req.query.row, 0),
      intParam(req.query.tileSize, 512),
      // Absent for a flat composite; set per request by the library's
      // per-channel path so each band can be tinted/windowed client-side.
      req.query.channel === undefined ? undefined : intParam(req.query.channel, 0),
      // Slice index for a z-stack (ignored for a single-slice image).
      intParam(req.query.z, 0),
    );
    res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=86400').send(png);
  } catch (err) {
    if (err instanceof RangeError) return res.status(404).end();
    res.status(400).json({ error: String(err?.message || err) });
  }
});

// Flat downsampled preview — the Plotly heatmap's source (IImageInfo.urls[0]).
app.get('/preview', async (req, res) => {
  try {
    const { image } = decodeInfo(req.query.info);
    const volume = await openNiftiStack(STACK_DIR, image);
    if (volume) {
      const z = req.query.z === undefined ? undefined : intParam(req.query.z, 0);
      const preview = await readNiftiPreview(volume, String(req.query.tier || ''), z);
      return res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=86400').send(preview);
    }
    await ensureImage(image);
    const png = await readPreview(
      COG_DIR,
      image,
      String(req.query.tier || ''),
      req.query.z === undefined ? undefined : intParam(req.query.z, 0),
    );
    res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=86400').send(png);
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

app.post('/zoom/region', async (req, res) => {
  try {
    const { info, roi, screen, zIndex } = req.body ?? {};
    const { image } = decodeInfo(info);
    if (!roi || typeof roi.width !== 'number') throw new Error('roi required');
    const volume = await openNiftiStack(STACK_DIR, image);
    if (volume) {
      return res.set('Content-Type', 'image/png').send(await readNiftiRegion(volume, roi, screen, zIndex));
    }
    await ensureImage(image);
    const png = await readRegion(COG_DIR, image, roi, screen, zIndex);
    res.set('Content-Type', 'image/png').send(png);
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

app.get('/stacks', async (_req, res) => {
  const [folders, volumes] = await Promise.all([listStacks(STACK_DIR), listNiftiStacks(STACK_DIR)]);
  res.json({ stacks: [...folders, ...volumes].sort((a, b) => a.id.localeCompare(b.id)) });
});

// Native-bit-depth histogram, for the NIfTI stacks above 8 bits: everything else here is 8-bit,
// and the client bins those tiles itself.
app.get('/histogram', async (req, res) => {
  try {
    const { image } = decodeInfo(req.query.info);
    const volume = await openNiftiStack(STACK_DIR, image);
    if (!volume) return res.status(404).json({ error: 'only NIfTI stacks have a server histogram' });
    const shared = req.query.stackWindow === 'true';
    const z = intParam(req.query.z, 0);
    res.json(await niftiHistogram(volume, { z, bins: intParam(req.query.bins, 256), shared }));
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

// ── Slide crop ──────────────────────────────────────────────────────────────
// Names follow the JIT slide-crop status: `results`, `origins` (CropOrigin per cut-out) and
// `carried` (the carried GeoJSON files per cut-out, jit-parent PR #177).
const CROP_ID = /^[0-9a-f-]{36}$/;
const CROP_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function cropDir(id) {
  if (!CROP_ID.test(String(id))) throw new RangeError('unknown crop');
  return pathJoin(path.resolve(CROP_DIR), id);
}

app.post('/crop', async (req, res) => {
  try {
    const { info, regions, zIndex, scale, carryGeoJson } = req.body ?? {};
    const { image } = decodeInfo(info);
    await ensureImage(image);
    const carry = Array.isArray(carryGeoJson) ? carryGeoJson : [];
    const cutouts = await cropRegions(COG_DIR, image, { regions, zIndex, scale, carry });
    const id = randomUUID();
    const dir = cropDir(id);
    await mkdir(dir, { recursive: true });
    const results = [];
    const origins = {};
    // As jit-parent's SegmentationStatus.carried: null when nothing was asked for; per cut-out only
    // the files with at least one feature (no key when none), as { source, uri, features }.
    const carried = carry.length ? {} : null;
    for (const c of cutouts) {
      const name = `${c.stem}.png`;
      await writeFile(pathJoin(dir, name), c.png);
      results.push(name);
      origins[name] = c.origin;
      const used = new Set();
      c.carried.forEach((k, i) => {
        const features = k.geojson?.features?.length ?? 0;
        if (!features) return;
        let file = `${c.stem}.${k.suffix}`;
        for (let n = 2; used.has(file); n += 1) file = `${c.stem}.${n}.${k.suffix}`;
        used.add(file);
        (carried[name] ??= []).push({ source: String(carry[i]?.name ?? ''), uri: file, features, geojson: k.geojson });
      });
      for (const e of carried?.[name] ?? []) {
        await writeFile(pathJoin(dir, e.uri), JSON.stringify(e.geojson));
        delete e.geojson;
      }
    }
    await writeFile(pathJoin(dir, 'crop.json'), JSON.stringify({ image, zIndex: zIndex ?? 0, origins }));
    res.json({ outputDir: id, results, origins, carried });
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

app.get('/crop/:id/:file', async (req, res) => {
  try {
    const file = String(req.params.file);
    if (!CROP_FILE.test(file) || file.includes('..')) throw new RangeError('bad file');
    const body = await readFile(pathJoin(cropDir(req.params.id), file));
    res.type(file.endsWith('.png') ? 'image/png' : 'application/json').send(body);
  } catch (err) {
    res.status(err instanceof RangeError || err?.code === 'ENOENT' ? 404 : 400).json({ error: String(err?.message || err) });
  }
});

// What a step found in a cut-out (GeoJSON in the cut-out's pixels), placed back in the whole
// image as `<stem>.full-image.geojson` — CropGeoJson.place over the cut-out's CropOrigin.
app.post('/crop/:id/place', async (req, res) => {
  try {
    const dir = cropDir(req.params.id);
    const { cutout, name, geojson } = req.body ?? {};
    const meta = JSON.parse(await readFile(pathJoin(dir, 'crop.json'), 'utf8'));
    const key = String(cutout ?? '');
    const origin = meta.origins[key] ?? meta.origins[`${key}.png`];
    if (!origin) throw new RangeError(`unknown cut-out: ${key}`);
    if (!geojson || typeof geojson !== 'object') throw new Error('geojson required');
    const stem = cutoutStem(String(name ?? '').replace(/\.geo\.?json$|\.json$/i, ''), key.replace(/\.png$/i, ''));
    const placed = placeCutoutGeoJson(geojson, origin);
    const file = `${stem}.full-image.geojson`;
    await writeFile(pathJoin(dir, file), JSON.stringify(placed));
    res.json({ file, geojson: placed });
  } catch (err) {
    res.status(err instanceof RangeError || err?.code === 'ENOENT' ? 404 : 400).json({ error: String(err?.message || err) });
  }
});

// ── Spatial-omics data plane ────────────────────────────────────────────────
// Vectors are served as raw little-endian bytes: one Float32Array/Uint16Array
// per request, decoded by a typed-array view on the client with no copy. JSON
// would cost ~8-12x the bytes and a parse that allocates a JS number per value.
//
// TWO SOURCES, one wire format:
//   * $ZARR_DIR   — SpatialData *.zarr stores read LIVE (no build step). See
//                   lib/spatial-zarr.mjs for what that costs.
//   * $SPATIAL_DIR — pre-built bundles, for a synthetic demo or a dataset
//                   someone converted deliberately.
// A bundle wins when both offer the same id, so a pre-built one can override.

/** RangeError (bad id / unknown name) and ENOENT are 404s; anything else 400. */
function spatialError(res, err) {
  if (err instanceof RangeError || err?.code === 'ENOENT') {
    return res.status(404).json({ error: String(err?.message || err) });
  }
  return res.status(400).json({ error: String(err?.message || err) });
}

/**
 * Freshness policy for the SPATIAL routes.
 *
 * `no-cache` does not mean "do not cache" — it means "revalidate before reuse", so a
 * client keeps its copy and gets a cheap 304 while the data is unchanged. That is the
 * right answer for data that is REGENERATED: with the hour-long freshness window this
 * replaces, a rebuilt bundle stayed invisible to an already-open page, and the symptom is
 * an app showing embeddings that are no longer there — which reads as a bug in the app
 * rather than as a stale cache. It cost real debugging time more than once.
 *
 * Express attaches an ETag, so revalidation is one conditional request and no body.
 *
 * The TILE routes deliberately keep their long max-age: pixels for a given pyramid level
 * do not change, and those are the requests that actually benefit from not asking.
 */
const REVALIDATE = 'no-cache';

const octet = (res) => res.set('Content-Type', 'application/octet-stream').set('Cache-Control', REVALIDATE);

/**
 * Which source owns an id, resolved by asking each for a manifest in priority
 * order and cached. Priority is bundle > zarr > st, so a deliberately-converted
 * bundle can override a live source of the same name.
 *
 * The cache EXPIRES, and that is the point rather than a tuning detail. Ownership is not
 * fixed here: these sources are directories someone drops files into while the server is
 * running, and the priority order exists precisely so a bundle generated later can
 * override the live source it shadows. A permanent entry defeats that — convert a dataset
 * and the server keeps answering from the store until someone restarts it, which presents
 * as the app showing data that is no longer what is on disk. That is the same class of
 * confusion the `no-cache` policy above was introduced to stop, and it cost real debugging
 * time when it was an HTTP header rather than a Map.
 *
 * Seconds rather than minutes: one page load asks for a manifest and then a dozen vectors,
 * so the window still collapses that burst into a single round of probes, while a
 * regenerated dataset becomes visible in about the time it takes to reload the tab.
 */
const SOURCE_TTL_MS = Number(process.env.SOURCE_TTL_MS ?? 5_000);
const sourceOf = new Map();
async function resolveSource(id) {
  const cached = sourceOf.get(id);
  if (cached && cached.expires > Date.now()) return cached.name;
  for (const [name, probe] of [
    ['bundle', () => loadManifest(SPATIAL_DIR, id)],
    ['zarr', () => zarrManifest(ZARR_DIR, id)],
    ['st', () => stManifest(ST_DIR, id)],
    ['abc', () => abcManifest(ABC_DIR, id)],
    ['xenium', () => xeniumManifest(XENIUM_DIR, id)],
    // Probed by whether the file exists, NOT by building its manifest: for a CSR file
    // that would start the conversion just to answer "is this yours?".
    [
      'h5ad',
      async () => {
        if (!(await h5adHas(H5AD_DIR, id))) throw new RangeError(`not an h5ad: ${id}`);
      },
    ],
  ]) {
    try {
      await probe();
      sourceOf.set(id, { name, expires: Date.now() + SOURCE_TTL_MS });
      return name;
    } catch {
      // Not this one; try the next.
    }
  }
  // Nothing owns it now, so drop any expired entry rather than leaving a name that would
  // be re-probed on every request for an id that has gone away.
  sourceOf.delete(id);
  throw new RangeError(`unknown dataset: ${id}`);
}

/**
 * Dispatch one route to whichever source owns the id. Keeping the choice here
 * rather than in each route means the sources cannot drift in which paths they
 * answer.
 */
async function fromSource(res, id, handlers) {
  try {
    const source = await resolveSource(id);
    const handler = handlers[source];
    if (!handler) throw new RangeError(`${source} source cannot serve this path`);
    await handler();
  } catch (err) {
    spatialError(res, err);
  }
}

app.get('/spatial/datasets', async (_req, res) => {
  try {
    const [bundles, stores, st, abc, h5ads, xenium] = await Promise.all([
      listSpatialDatasets(SPATIAL_DIR),
      listZarrDatasets(ZARR_DIR).catch(() => []),
      listStDatasets(ST_DIR).catch(() => []),
      listAbcDatasets(ABC_DIR).catch(() => []),
      listH5adDatasets(H5AD_DIR).catch(() => []),
      listXeniumDatasets(XENIUM_DIR).catch(() => []),
    ]);
    const seen = new Set();
    const datasets = [];
    // Priority order, first id wins.
    for (const list of [bundles, stores, st, abc, h5ads, xenium]) {
      for (const d of list) {
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        datasets.push(d);
      }
    }
    res.json({ datasets });
  } catch (err) {
    spatialError(res, err);
  }
});

app.get('/spatial/:id/manifest', async (req, res) => {
  const { id } = req.params;
  await fromSource(res, id, {
    bundle: async () => res.set('Cache-Control', REVALIDATE).json(await loadManifest(SPATIAL_DIR, id)),
    zarr: async () => res.json(await zarrManifest(ZARR_DIR, id)),
    st: async () => res.json(await stManifest(ST_DIR, id)),
    abc: async () => res.json(await abcManifest(ABC_DIR, id)),
    h5ad: async () => res.json(await h5adManifest(H5AD_DIR, id)),
    xenium: async () => res.json(await xeniumManifest(XENIUM_DIR, id, { imageExists })),
  });
});

// coords.bin / radius.bin / polygons.bin are written by the converter in the
// exact byte layout the client decodes, so the bundle path is a file stream; the
// Zarr path assembles the same bytes on demand.
// A legacy ST dataset has uniform spot radii and no outlines, so it answers
// only `coords` — `radius` and `polygons` legitimately 404 there.
const WIRE_FILES = {
  coords: {
    file: 'coords.bin',
    zarr: zarrCoords,
    st: stCoords,
    abc: abcCoords,
    h5ad: h5adCoords,
    xenium: xeniumCoords,
  },
  // The anatomical volume a 3D cloud sits inside: uint8 scalar field, x-fastest.
  // Only the ABC source has one, so every other source legitimately 404s here.
  volume: { file: 'volume.bin', abc: abcVolume },
  radius: { file: 'radius.bin', zarr: zarrRadius, xenium: xeniumRadius },
  polygons: { file: 'polygons.bin', zarr: zarrPolygons },
};
for (const [route, { file, zarr, st, abc, h5ad, xenium }] of Object.entries(WIRE_FILES)) {
  app.get(`/spatial/:id/${route}`, async (req, res) => {
    const { id } = req.params;
    await fromSource(res, id, {
      bundle: async () => {
        const { stream, size } = await openWireFile(SPATIAL_DIR, id, file);
        octet(res).set('Content-Length', String(size));
        stream.pipe(res);
      },
      zarr: async () => octet(res).send(await zarr(ZARR_DIR, id)),
      ...(st ? { st: async () => octet(res).send(await st(ST_DIR, id)) } : {}),
      ...(abc ? { abc: async () => octet(res).send(await abc(ABC_DIR, id)) } : {}),
      ...(h5ad ? { h5ad: async () => octet(res).send(await h5ad(H5AD_DIR, id)) } : {}),
      ...(xenium ? { xenium: async () => octet(res).send(await xenium(XENIUM_DIR, id)) } : {}),
    });
  });
}

app.get('/spatial/:id/ids', async (req, res) => {
  const { id } = req.params;
  await fromSource(res, id, {
    bundle: async () => res.set('Cache-Control', REVALIDATE).json(await readIds(SPATIAL_DIR, id)),
    zarr: async () => res.json(await zarrIds(ZARR_DIR, id)),
    st: async () => res.json(await stIds(ST_DIR, id)),
    h5ad: async () => res.json(await h5adIds(H5AD_DIR, id)),
  });
});

app.get('/spatial/:id/column/:name', async (req, res) => {
  const { id, name } = req.params;
  await fromSource(res, id, {
    bundle: async () => octet(res).send(await readColumn(SPATIAL_DIR, id, name)),
    zarr: async () => octet(res).send(await zarrColumn(ZARR_DIR, id, name)),
    st: async () => octet(res).send(await stColumn(ST_DIR, id, name)),
    abc: async () => octet(res).send(await abcColumn(ABC_DIR, id, name)),
    h5ad: async () => octet(res).send(await h5adColumn(H5AD_DIR, id, name)),
    xenium: async () => octet(res).send(await xeniumColumn(XENIUM_DIR, id, name)),
  });
});

app.get('/spatial/:id/feature/:name', async (req, res) => {
  const { id, name } = req.params;
  await fromSource(res, id, {
    bundle: async () => octet(res).send(await readFeatureVector(SPATIAL_DIR, id, name)),
    zarr: async () => octet(res).send(await zarrFeature(ZARR_DIR, id, name)),
    st: async () => octet(res).send(await stFeature(ST_DIR, id, name)),
    abc: async () => octet(res).send(await abcFeature(ABC_DIR, id, name)),
    h5ad: async () => octet(res).send(await h5adFeature(H5AD_DIR, id, name)),
    xenium: async () => octet(res).send(await xeniumFeature(XENIUM_DIR, id, name)),
  });
});

// Three sources carry embeddings: a bundle has them written alongside it, and the zarr and
// h5ad sources read them straight out of `obsm`. The st and abc sources have none.
app.get('/spatial/:id/embedding/:name', async (req, res) => {
  const { id, name } = req.params;
  await fromSource(res, id, {
    bundle: async () => octet(res).send(await readEmbedding(SPATIAL_DIR, id, name)),
    zarr: async () => octet(res).send(await zarrEmbedding(ZARR_DIR, id, name)),
    h5ad: async () => octet(res).send(await h5adEmbedding(H5AD_DIR, id, name)),
  });
});

app.get('/spatial/:id/features', async (req, res) => {
  const { id } = req.params;
  const limit = intParam(req.query.limit, 50);
  await fromSource(res, id, {
    bundle: async () => res.json({ names: await searchFeatures(SPATIAL_DIR, id, req.query.q, limit) }),
    zarr: async () => res.json({ names: await zarrFeatureSearch(ZARR_DIR, id, req.query.q, limit) }),
    st: async () => res.json({ names: await stFeatureSearch(ST_DIR, id, req.query.q, limit) }),
    abc: async () => res.json({ names: await abcFeatureSearch(ABC_DIR, id, req.query.q, limit) }),
    h5ad: async () =>
      res.json({
        names: await h5adFeatureSearch(H5AD_DIR, id, req.query.q, limit),
      }),
    xenium: async () =>
      res.json({
        names: await xeniumFeatureSearch(XENIUM_DIR, id, req.query.q, limit),
      }),
  });
});

// Level-of-detail geometry: cell/nucleus outlines and transcripts, one grid tile at a time.
// Advertised in the manifest (`polygonTiles`, `transcriptTiles`, `density`) so a client
// only asks a dataset for what it has.
app.get('/spatial/:id/polygon-tile/:set/:level/:gx/:gy', async (req, res) => {
  const { id, set } = req.params;
  const [level, gx, gy] = ['level', 'gx', 'gy'].map((k) => intParam(req.params[k], NaN));
  await fromSource(res, id, {
    xenium: async () => octet(res).send(await xeniumPolygonTile(XENIUM_DIR, id, set, level, gx, gy)),
  });
});

/** `?genes=A,B,C` — capped, since each gene is a separate row range per tile. */
function genesParam(v) {
  // A set: a repeated gene would otherwise be counted or returned twice.
  const genes = [
    ...new Set(
      String(v ?? '')
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean),
    ),
  ];
  if (genes.length > 512) throw new RangeError('at most 512 genes per request');
  return genes;
}

app.get('/spatial/:id/transcript-tile/:level/:gx/:gy', async (req, res) => {
  const { id } = req.params;
  const [level, gx, gy] = ['level', 'gx', 'gy'].map((k) => intParam(req.params[k], NaN));
  await fromSource(res, id, {
    xenium: async () =>
      octet(res).send(
        await xeniumTranscriptTile(XENIUM_DIR, id, level, gx, gy, {
          genes: genesParam(req.query.genes),
          quality: req.query.quality === 'all' ? 'all' : 'high',
          box: boxParam(req.query.box),
        }),
      ),
  });
});

/** `?box=x0,y0,x1,y1` in observation units, or undefined. */
function boxParam(v) {
  if (v === undefined) return undefined;
  const b = String(v).split(',').map(Number);
  if (b.length !== 4 || b.some((n) => !Number.isFinite(n))) throw new RangeError('box must be x0,y0,x1,y1');
  return b;
}

// The all-gene grouping pyramid: one tile of bins (count, centroid, dominant cell),
// in the transcript-tile layout. Advertised as `transcriptBins` when it has been built.
app.get('/spatial/:id/transcript-bins/:level/:tx/:ty', async (req, res) => {
  const { id } = req.params;
  const [level, tx, ty] = ['level', 'tx', 'ty'].map((k) => intParam(req.params[k], NaN));
  await fromSource(res, id, {
    xenium: async () => octet(res).send(await xeniumTranscriptBins(XENIUM_DIR, id, level, tx, ty)),
  });
});

// What a transcript marker or grouped bin stands for — hover details. JSON, small.
app.get('/spatial/:id/transcript-summary', async (req, res) => {
  const { id } = req.params;
  const cells = String(req.query.cells ?? '')
    .split(',')
    .filter(Boolean)
    .map(Number)
    .filter(Number.isInteger)
    .slice(0, 32);
  await fromSource(res, id, {
    xenium: async () =>
      res.set('Cache-Control', REVALIDATE).json(
        await xeniumTranscriptSummary(XENIUM_DIR, id, {
          box: boxParam(req.query.box),
          genes: req.query.genes ? genesParam(req.query.genes) : undefined,
          cells,
        }),
      ),
  });
});

app.get('/spatial/:id/density', async (req, res) => {
  const { id } = req.params;
  await fromSource(res, id, {
    xenium: async () =>
      octet(res).send(
        await xeniumDensity(XENIUM_DIR, id, genesParam(req.query.genes), intParam(req.query.bin, 10)),
      ),
  });
});

// Import a cell grouping: body = CSV/TSV with cell_id and group columns; ?name=<label>.
app.post('/spatial/:id/groups', async (req, res) => {
  if (!allowGroupImport(req, res)) return;
  const { id } = req.params;
  await fromSource(res, id, {
    xenium: async () => res.json(await xeniumImportGroups(XENIUM_DIR, id, req.query.name, req.body)),
  });
});

// Transcript totals per gene (and overall) — for the viewer's points estimate.
app.get('/spatial/:id/transcript-counts', async (req, res) => {
  const { id } = req.params;
  await fromSource(res, id, {
    xenium: async () =>
      res
        .set('Cache-Control', REVALIDATE)
        .json(await xeniumTranscriptCounts(XENIUM_DIR, id, genesParam(req.query.genes))),
  });
});

// Per-gene transcript levels: genes' bins in one tile of `level` (?genes=a,b).
app.get('/spatial/:id/gene-bins/:level/:tx/:ty', async (req, res) => {
  const { id } = req.params;
  await fromSource(res, id, {
    xenium: async () =>
      octet(res).send(
        await xeniumGeneBins(
          XENIUM_DIR,
          id,
          intParam(req.params.level, 0),
          intParam(req.params.tx, 0),
          intParam(req.params.ty, 0),
          genesParam(req.query.genes),
        ),
      ),
  });
});

// Marker genes of each group of a categorical column; ?n= per group (default 5).
app.get('/spatial/:id/markers/:column', async (req, res) => {
  const { id, column } = req.params;
  await fromSource(res, id, {
    xenium: async () =>
      res
        .set('Cache-Control', REVALIDATE)
        .json(await xeniumMarkerGenes(XENIUM_DIR, id, column, intParam(req.query.n, 5))),
  });
});

// Health + discovery (handy for the example / smoke checks).
// ── Region sources ────────────────────────────────────────────────────────────────────
app.get('/regions', async (_req, res) => res.json({ sets: await listRegionSets(REGION_DIR) }));

/** Run `fn` on region set `req.params.id`: 404 for an unknown set, 500 when it cannot be read. */
async function withRegionSet(req, res, fn) {
  try {
    const set = await openRegionSet(REGION_DIR, req.params.id);
    if (!set) return res.status(404).json({ error: 'no such region set' });
    const out = await fn(set);
    if (typeof out === 'string') res.type('application/json').send(out);
    else res.json(out);
  } catch (err) {
    console.error('[regions]', req.params.id, err?.message ?? err);
    res.status(500).json({ error: String(err?.message ?? err) });
  }
}

app.get('/regions/:id/info', (req, res) => withRegionSet(req, res, (set) => set.info()));
app.get('/regions/:id/tile/:z/:level/:gx/:gy', (req, res) => {
  const [z, level, gx, gy] = ['z', 'level', 'gx', 'gy'].map((k) => intParam(req.params[k], NaN));
  if (![z, level, gx, gy].every(Number.isFinite) || z < 0 || level < 0) {
    return res.status(400).json({ error: 'bad tile address' });
  }
  return withRegionSet(req, res, (set) => set.tile(z, level, gx, gy));
});
app.post('/regions/:id/features', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  return withRegionSet(req, res, async (set) => ({ features: await set.features(ids) }));
});
app.post('/regions/:id/index', (req, res) => {
  const b = req.body ?? {};
  const query = {
    offset: Math.max(0, intParam(b.offset, 0)),
    limit: Math.max(0, intParam(b.limit, 50)),
    label: typeof b.label === 'string' ? b.label : undefined,
    exclude: Array.isArray(b.exclude) ? b.exclude.map(String) : [],
    ...(Array.isArray(b.classes) ? { classes: b.classes.map(String) } : {}),
  };
  return withRegionSet(req, res, (set) => set.index(intParam(b.z, 0), query));
});
app.post('/regions/:id/classes', (req, res) => {
  // `all`: every plane's (the whole stack's), else plane z's.
  const z = req.body?.all === true ? null : intParam(req.body?.z, NaN);
  if (z !== null && (!Number.isFinite(z) || z < 0)) return res.status(400).json({ error: 'bad plane' });
  const exclude = Array.isArray(req.body?.exclude) ? req.body.exclude.map(String) : [];
  return withRegionSet(req, res, (set) => set.classes(z, exclude));
});
app.post('/regions/:id/outlines', (req, res) => {
  // null: every class, each outline labelled.
  const classes =
    req.body?.classes === null ? null : Array.isArray(req.body?.classes) ? req.body.classes.map(String) : [];
  const level = Math.max(0, intParam(req.body?.level, 0));
  const exclude = Array.isArray(req.body?.exclude) ? req.body.exclude.map(String) : [];
  return withRegionSet(req, res, (set) => set.outlines(classes, level, exclude));
});
app.post('/regions/:id/export', (req, res) => {
  const exclude = Array.isArray(req.body?.exclude) ? req.body.exclude.map(String) : [];
  const extra = Array.isArray(req.body?.extra) ? req.body.extra : [];
  return withRegionSet(req, res, (set) => set.export(exclude, extra));
});

app.get('/', (_req, res) => res.json({ ok: true, service: 'tile-server' }));
app.get('/images', async (_req, res) => res.json({ images: await listImages(COG_DIR) }));

/** Whether a tile pyramid for `imageId` has been built into $COG_DIR. */
async function imageExists(imageId) {
  try {
    await loadDescriptor(COG_DIR, imageId);
    return true;
  } catch {
    return false;
  }
}

function intParam(v, dflt) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : dflt;
}

app.listen(PORT, () => {
  console.log(`[tile-server] listening on :${PORT}`);
  console.log(`  COG_DIR=${COG_DIR}`);
  console.log(`  SPATIAL_DIR=${SPATIAL_DIR}  (pre-built bundles)`);
  console.log(`  ZARR_DIR=${ZARR_DIR}  (SpatialData stores, read live)`);
  console.log(`  ST_DIR=${ST_DIR}  (legacy Spatial Transcriptomics bundles)`);
  console.log(`  XENIUM_DIR=${XENIUM_DIR}  (10x Xenium bundles, read in place)`);
  console.log(`  REGION_DIR=${REGION_DIR}  (GeoJSON region sets, tiled by level of detail)`);
});
