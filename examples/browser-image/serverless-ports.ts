import { Inject, Injectable, OnDestroy, inject } from '@angular/core';
import { BehaviorSubject, EMPTY, from, Observable, of } from 'rxjs';
import {
  ImageStatePort,
  TileAccessPort,
  RegionIoPort,
  ServerRegionPick,
  IImageInfo,
  Rectangle,
  VIZ_CONFIG,
  importFile,
  openAnnotations,
} from '@jax-data-science/sci-image-visualizer';
import { decodeDicom } from './dicom';
import { decodeTiffStack, DecodedTiff } from './tiff';

/**
 * Serverless (Mode B) host ports for the browser example — modeled on jit-ui's
 * pipeline-preview adapters. No backend: every image becomes a self-contained
 * blob (`IImageInfo.tiled === false`) that OpenSeadragon opens directly, so the
 * tile-server path (`/tiles/info`, `/tile`, `/zoom/region`) is never hit.
 *
 * Three serverless shapes, all decoded in the browser:
 *  - single image — PNG/JPEG direct, TIFF via image-js, DICOM via dicom-parser;
 *  - a DICOM folder loaded as a z-STACK — one decoded PNG blob per slice emitted
 *    as `urls[]` with `isStack`, so the viewer's slice slider scrubs between them
 *    (the serverless mirror of jit-ui's `loadSeriesAsStack`).
 */
@Injectable()
export class ExampleImageStateAdapter implements ImageStatePort, OnDestroy {
  private readonly imageInfo$ = new BehaviorSubject<IImageInfo | null>(null);
  private readonly loading$ = new BehaviorSubject<boolean>(false);
  private readonly filename$ = new BehaviorSubject<string | undefined>(undefined);
  /** Object URLs WE created (decoded TIFF/DICOM blobs, or a picked File) — revoke
   *  these on the next load. Bundled asset URLs aren't ours, so they never go here. */
  private ownedUrls: string[] = [];
  /** Bundled DICOM slices decoded, by URL (see decodeBundledDicom). */
  private readonly bundledDicom = new Map<string, Promise<DecodedSlice>>();
  /** Bumped by every "Open annotations…" choice: an open that finds it changed was superseded. */
  private annotationOpens = 0;
  /** For a TILED (Mode A) image, the opaque base64 token the tile server decodes
   *  ({ image }); null in serverless mode. Read by ServerTileAccessAdapter so OSD
   *  polls /tiles/info instead of opening a blob. */
  private currentInfoB64: string | null = null;

  constructor(@Inject(VIZ_CONFIG) private readonly config: { slideCropServer: string }) {}

  /**
   * Open annotations by themselves (the "Open annotations…" inputs): a label volume with its
   * ontology, an OME-Zarr store's labels, GeoJSON files or a folder of them, or a zip of any —
   * shown on the image the library builds for them. Resolves what was opened, for the status line.
   */
  async setAnnotationsFromFiles(files: File[]): Promise<string> {
    // Two choices can overlap (the second finishing first): only the latest is published, and a
    // superseded one releases what it built rather than revoke the latest's slices.
    const generation = ++this.annotationOpens;
    const opened = await openAnnotations(files.map((f) => importFile(f, f.webkitRelativePath || f.name)));
    if (generation !== this.annotationOpens) {
      opened.dispose();
      throw new SupersededAnnotationsError();
    }
    this.revoke();
    this.ownedUrls = opened.info.urls;
    this.imageInfo$.next(opened.info);
    this.filename$.next(opened.info.fileName);
    return opened.summary;
  }

  /** Load a user-picked File (the "Load your own…" input). */
  async setImageFromFile(file: File | null): Promise<void> {
    if (!file) { this.clear(); return; }
    if (isTiff(file.name)) {
      await this.loadTiff(await file.arrayBuffer(), file.name);
    } else if (isDicom(file.name)) {
      await this.loadDicom(await file.arrayBuffer(), file.name);
    } else {
      const url = URL.createObjectURL(file);
      await this.loadDirect(url, file.name, [url]);
    }
  }

  /** Load a bundled sample by URL. PNG/JPEG open directly; TIFF is decoded
   *  client-side with image-js (browsers can't render TIFF) and handed to OSD as
   *  a PNG blob. */
  async setImageFromUrl(url: string, fileName: string): Promise<void> {
    if (isTiff(fileName)) {
      await this.loadTiff(await fetch(url).then((r) => r.arrayBuffer()), fileName);
    } else {
      await this.loadDirect(url, fileName, []);
    }
  }

  /** Load a single DICOM slice by URL (decoded to a grayscale PNG blob). */
  async setImageFromDicomUrl(url: string, fileName: string): Promise<void> {
    this.loading$.next(true);
    try {
      const { width, height, blobUrl } = await this.decodeBundledDicom(url);
      this.emit([blobUrl], fileName, width, height, /*isGrayscale*/ true, []);
    } catch (e) {
      console.error('[example] DICOM decode failed', e);
      this.clear();
    } finally {
      this.loading$.next(false);
    }
  }

  /**
   * A bundled DICOM slice decoded once per tab: opening it again gives the same blob URL, so the
   * viewer knows it for the same image and brings back the regions drawn on it (the region store
   * keeps them per image URL). Never revoked: the bundled set is small.
   */
  private decodeBundledDicom(url: string): Promise<DecodedSlice> {
    let decoded = this.bundledDicom.get(url);
    if (!decoded) {
      decoded = fetch(url)
        .then((r) => r.arrayBuffer())
        .then((buf) => decodeDicom(buf));
      this.bundledDicom.set(url, decoded);
      decoded.catch(() => this.bundledDicom.delete(url));
    }
    return decoded;
  }

  /** Load a folder of DICOM slices as a z-stack: decode each to a PNG blob and
   *  emit them as `urls[]` with `isStack`, so the viewer's slice slider scrubs
   *  between them. Opens on `initialIndex` (the slice the user right-clicked). */
  async setStackFromDicomUrls(urls: string[], stackName: string, initialIndex: number): Promise<void> {
    this.loading$.next(true);
    try {
      const decoded: DecodedSlice[] = [];
      for (const url of urls) decoded.push(await this.decodeBundledDicom(url));
      if (!decoded.length) { this.clear(); return; }
      const blobs = decoded.map((d) => d.blobUrl);
      // Kept for the tab (see decodeBundledDicom): none is ours to revoke.
      this.emit(blobs, stackName, decoded[0].width, decoded[0].height, /*grayscale*/ true, [], {
        isStack: true,
        initialZIndex: Math.min(Math.max(0, initialIndex), blobs.length - 1),
      });
    } catch (e) {
      console.error('[example] DICOM stack decode failed', e);
      this.clear();
    } finally {
      this.loading$.next(false);
    }
  }

  private async loadDirect(url: string, fileName: string, owned: string[]): Promise<void> {
    this.loading$.next(true);
    try {
      const { width, height } = await readImageSize(url);
      this.emit([url], fileName, width, height, /*isGrayscale*/ false, owned);
    } catch (e) {
      console.error('[example] image load failed', e);
      this.clear();
    } finally {
      this.loading$.next(false);
    }
  }

  private async loadTiff(buf: ArrayBuffer, fileName: string): Promise<void> {
    this.loading$.next(true);
    try {
      // Decode: an ImageJ hyperstack (channels > 1) loads as a client-composited
      // MULTICHANNEL stack; a plain multi-page TIFF as a scrubbable z-stack; a
      // flat TIFF as a single image.
      const dec = await decodeTiffStack(buf);
      if (dec.channelCount > 1 && dec.channelUrls) {
        this.emitMultichannel(dec, fileName);
      } else {
        this.emit(
          dec.slices, fileName, dec.width, dec.height, dec.isGrayscale, dec.slices,
          dec.slices.length > 1 ? { isStack: true, initialZIndex: 0 } : {},
        );
      }
    } catch (e) {
      // Fall back to image-js's first frame for any TIFF the lightweight decoder
      // can't handle (exotic compression / tiling) — better than failing outright.
      console.warn('[example] multi-page TIFF decode failed; using image-js first frame', e);
      try {
        const { Image: IJImage } = await import('image-js');
        const decoded = await IJImage.load(buf);
        const blobUrl = URL.createObjectURL(await decoded.toBlob('image/png'));
        this.emit([blobUrl], fileName, decoded.width, decoded.height, decoded.channels === 1, [blobUrl]);
      } catch (e2) {
        console.error('[example] TIFF decode failed', e2);
        this.clear();
      }
    } finally {
      this.loading$.next(false);
    }
  }

  private async loadDicom(buf: ArrayBuffer, fileName: string): Promise<void> {
    this.loading$.next(true);
    try {
      const { width, height, blobUrl } = await decodeDicom(buf);
      this.emit([blobUrl], fileName, width, height, /*isGrayscale*/ true, [blobUrl]);
    } catch (e) {
      console.error('[example] DICOM decode failed', e);
      this.clear();
    } finally {
      this.loading$.next(false);
    }
  }

  /** Push an IImageInfo to the viewer. `owned` are the blob URLs to revoke on the
   *  next load (empty for bundled asset URLs). A stack passes every slice blob as
   *  `urls`/`owned` and `opts.isStack`; `imageMeta.z` carries the slice count. */
  private emit(
    urls: string[],
    fileName: string,
    width: number,
    height: number,
    isGrayscale: boolean,
    owned: string[],
    opts: { isStack?: boolean; initialZIndex?: number } = {},
  ): void {
    this.revoke();
    this.ownedUrls = owned;
    const isStack = !!opts.isStack;
    const rgbChannels = isGrayscale ? 1 : 3;
    this.imageInfo$.next({
      isGrayscale,
      trueImageSize: [width, height],
      urls,
      isStack,
      showStack: false,
      scaleRatio: true,
      fileName,
      // One metadata entry; `z` carries the slice count for a stack (matching
      // jit-ui's loadSeriesAsStack), or 1 for a single image.
      imageMeta: [
        { channelCount: rgbChannels, rgbChannels, x: width, y: height, z: isStack ? urls.length : 1, mppX: null, mppY: null },
      ],
      initialZIndex: isStack ? opts.initialZIndex ?? 0 : undefined,
      tiled: false, // ← the switch that keeps everything serverless
    });
    this.filename$.next(fileName);
  }

  /** Emit a SERVERLESS multichannel hyperstack: per-channel plane URLs
   *  (`channelUrls[z][c]`) so the viewer composites the channels client-side
   *  (per-channel colour/window/gamma) with per-channel histograms.
   *  `rgbChannels:1` + `channelCount > 1` makes the library derive one tinted
   *  channel per band; `z` is the slice count for the scrubber. */
  private emitMultichannel(dec: DecodedTiff, fileName: string): void {
    this.revoke();
    this.ownedUrls = dec.channelUrls!.flat(); // every plane blob is ours to revoke
    const z = dec.slices.length;
    this.imageInfo$.next({
      isGrayscale: false, // colored composite; 3D-mode availability is handled by the library filter (channelCount>1)
      trueImageSize: [dec.width, dec.height],
      urls: dec.slices,
      channelUrls: dec.channelUrls,
      isStack: z > 1,
      showStack: false,
      scaleRatio: true,
      fileName,
      imageMeta: [
        { channelCount: dec.channelCount, rgbChannels: 1, x: dec.width, y: dec.height, z, mppX: null, mppY: null },
      ],
      initialZIndex: z > 1 ? 0 : undefined,
      tiled: false,
    });
    this.filename$.next(fileName);
  }

  /** Load a gigapixel image through the TILED (Mode A) server path: emit an
   *  IImageInfo with `tiled: true` and NO urls, and mint the token the tile
   *  server decodes. OSD then polls `${slideCropServer}tiles/info?info=…` and
   *  fetches only the tiles it needs — the large-image showcase. */
  setTiledImage(
    image: string,
    fileName: string,
    width: number,
    height: number,
    mppX: number | null = null,
    mppY: number | null = null,
    channels = 3,
    slices = 1,
  ): void {
    this.revoke(); // clears currentInfoB64 + owned urls
    this.currentInfoB64 = toBase64Url(JSON.stringify({ image }));
    // Brightfield slides are RGB (channelCount === rgbChannels === 3). A
    // fluorescence stack is `rgbChannels: 1` with channelCount = the band count,
    // which is what makes the library derive one tinted channel per band for the
    // Channels pane (see deriveChannels / visualizer.component isMultichannel).
    const fluorescence = channels !== 3;
    const preview = `${this.config.slideCropServer}preview?info=${this.currentInfoB64}`;
    const previewUrls =
      slices > 1 ? Array.from({ length: slices }, (_, z) => `${preview}&z=${z}`) : [preview];
    this.imageInfo$.next({
      isGrayscale: channels === 1, // the volume types are offered for a grayscale stack
      trueImageSize: [width, height],
      // ONE URL PER SLICE, even though OSD renders a tiled image from the tile
      // grid and ignores `urls`: the component takes the stack depth from
      // `urls.length` (visualizer.component maxIndex), and the Plotly heatmap
      // reads urls[z]. A single preview URL here makes the slice bar read
      // "0 of 0". Mirrors jit-ui's own server path (files.service
      // buildSingleFileImageInfo).
      urls: previewUrls,
      smallUrls: slices > 1 ? previewUrls.map((u) => `${u}&tier=small`) : undefined,
      isStack: slices > 1,
      showStack: false,
      scaleRatio: true,
      fileName,
      imageMeta: [
        {
          channelCount: channels,
          rgbChannels: fluorescence ? 1 : 3,
          x: width, y: height, z: slices, mppX, mppY,
        },
      ],
      // Open a stack in the middle — the preview renders the middle slice too, so
      // the first paint matches the thumbnail instead of jumping to a blurry end.
      initialZIndex: slices > 1 ? Math.floor(slices / 2) : undefined,
      tiled: true, // ← Mode A: OSD fetches tiles from the server (no blob urls)
    });
    this.filename$.next(fileName);
  }

  /**
   * Drop whatever image is open, leaving no image at all.
   *
   * For a spatial-omics dataset that brings no tissue image of its own: without this the
   * observations are drawn over whichever slide happened to be loaded before, which looks like
   * they are registered onto it.
   */
  clearImage(): void { this.clear(); }

  private clear(): void { this.revoke(); this.imageInfo$.next(null); this.filename$.next(undefined); }
  private revoke(): void { for (const u of this.ownedUrls) URL.revokeObjectURL(u); this.ownedUrls = []; this.currentInfoB64 = null; }
  ngOnDestroy(): void { this.revoke(); }

  // ── ImageStatePort: reads ────────────────────────────────────────────────
  getImageInfo$(): Observable<IImageInfo | null> { return this.imageInfo$.asObservable(); }
  isImageLoading$(): Observable<boolean> { return this.loading$.asObservable(); }
  getFilename$(): Observable<string | undefined> { return this.filename$.asObservable(); }
  isImageCached$(): Observable<boolean> { return of(true); }
  getImageLoadingMessage$(): Observable<string> { return of(''); }
  getCacheProgress$(): Observable<number | null> { return of(null); }
  getPanelWidth$(): Observable<number> { return of(0); }
  isZoom$(): Observable<boolean> { return of(false); }
  /** The current tiled image's info token (null in serverless mode) — the
   *  ServerTileAccessAdapter delegates here so both ports share one instance. */
  getSelectedInfoB64(): string | null { return this.currentInfoB64; }

  // ── ImageStatePort: writes (no-ops for this self-contained viewer) ───────
  setImageInfo(info: Partial<IImageInfo>): void { this.imageInfo$.next(info as IImageInfo); }
  setImageLoading(loading: boolean): void { this.loading$.next(loading); }
  setImageLoadingMessage(_m: string): void {}
  setZoom(_z: boolean): void {}
  setImageCached(_c: boolean): void {}
  setLoadingError(_e: boolean): void {}
  setDiagram(_d: unknown): void {}
}

/**
 * Tile-access adapter for the TILED (Mode A) server path. Hands OpenSeadragon the
 * current tiled image's info token (so OSD polls the tile server for
 * /tiles/info + /tile) and re-renders heatmap box-zoom regions via
 * POST /zoom/region. In serverless mode getSelectedInfoB64() returns null, so the
 * tile server is never touched and OSD stays on the simple blob path.
 */
@Injectable()
export class ServerTileAccessAdapter implements TileAccessPort {
  constructor(
    private readonly imageState: ExampleImageStateAdapter,
    @Inject(VIZ_CONFIG) private readonly config: { slideCropServer: string },
  ) {}

  getSelectedInfoB64(): string | null {
    return this.imageState.getSelectedInfoB64();
  }

  /** Plotly heatmap box-zoom -> POST {slideCropServer}zoom/region -> region PNG bytes. */
  zoomOnRegion(roi: Rectangle, screen: Rectangle, zIndex: number): Observable<ArrayBuffer> {
    const info = this.imageState.getSelectedInfoB64();
    if (!info) return EMPTY;
    return from(
      fetch(this.config.slideCropServer + 'zoom/region', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ info, roi, screen, zIndex }),
      }).then((r) => {
        if (!r.ok) throw new Error('zoom/region ' + r.status);
        return r.arrayBuffer();
      }),
    );
  }

  selectDiagramDisplay(): void {}
  getAuthHeaders(): Promise<Record<string, string>> { return Promise.resolve({}); }
}

/** URL-safe base64 of a UTF-8 string. The library inserts the info token raw into
 *  the query string, so it must be URL-safe (base64url, no padding). */
function toBase64Url(s: string): string {
  return btoa(unescape(encodeURIComponent(s)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Region-I/O stub: no GeoJSON persistence here (regions live in memory). With a tile server
 * (VITE_TILE_SERVER), "Import regions from server" offers its region sets (`GET /regions`, the
 * files and folders under its REGION_DIR), served by level of detail.
 */
@Injectable()
export class StubRegionIoAdapter implements RegionIoPort {
  private readonly server = inject(VIZ_CONFIG, { optional: true })?.slideCropServer ?? '';

  getSelectedFileName(): string | undefined { return undefined; }
  roiFileExists(_name: string): Observable<boolean> { return of(false); }
  saveGeoJson(_g: string, _f: string): Observable<void> { return of(undefined); }
  saveSliceGeoJsons(_s: { z: number; geoJsonStr: string }[]): Observable<void> { return of(undefined); }

  pickServerRegions(): Observable<ServerRegionPick | null> {
    if (!this.server) return of(null);
    return from(
      fetch(`${this.server}regions`)
        .then((r) => (r.ok ? r.json() : { sets: [] }))
        .then(({ sets }: { sets: Array<{ id: string; kind: string }> }) => {
          if (!sets.length) {
            window.alert('The tile server has no region sets (see its REGION_DIR).');
            return null;
          }
          const list = sets.map((s, i) => `${i + 1}. ${s.id} (${s.kind})`).join('\n');
          const choice = Number(window.prompt(`Import which region set?\n${list}`, '1'));
          const set = sets[choice - 1];
          return set ? ({ kind: 'source', url: `${this.server}regions/${set.id}/`, name: set.id } as ServerRegionPick) : null;
        }),
    );
  }
}

interface DecodedSlice { width: number; height: number; blobUrl: string; }

const isTiff = (name: string): boolean => /\.tiff?$/i.test(name);
const isDicom = (name: string): boolean => /\.dcm$/i.test(name);

/** Decode just enough of an image URL to read its natural pixel dimensions. */
function readImageSize(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('could not decode image'));
    img.src = url;
  });
}

/** An "Open annotations…" choice that a later one replaced before it finished. */
export class SupersededAnnotationsError extends Error {
  constructor() {
    super('superseded by a later choice');
    this.name = 'SupersededAnnotationsError';
  }
}
