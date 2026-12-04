import { Subscription, combineLatest } from 'rxjs';
import type * as OpenSeadragon from 'openseadragon';

import { quiet } from './osd-lib';
import { DisplayPipeline } from './display-pipeline';
import { VisualizerStore } from '../../store/visualizer-store.service';
import { buildColormapLut, Rgb } from '../../contracts/colormap-lut';
import { IChannelState } from '../../contracts/channel-histogram-api.contract';

/** The service state the recolorer reads — live, so it follows a viewer rebuild. */
export interface TileRecolorHost {
  viewer(): OpenSeadragon.Viewer | null;
  isGrayscale(): boolean;
  isMultiChannel(): boolean;
  /** Serverless multichannel: recolor by re-compositing the cached planes. */
  isSimpleMultichannel(): boolean;
  currentZ(): number;
  /** Re-apply the current slice's per-channel visibility (multichannel). */
  revealChannelSlice(z: number): void;
  /** Invalidate only the visible slice's channel images (multichannel): `channels` (null: all),
   *  `viewportOnly` the tiles drawn last frame. Returns the timestamp used (see SliceCache). */
  invalidateChannelDisplay(
    z: number,
    channels?: ReadonlySet<number> | null,
    opts?: { viewportOnly?: boolean; tStamp?: number },
  ): number | void;
  /** Re-composite the serverless-multichannel planes for display round `token`. */
  recomposite(token: number): void;
}

/** The tile-invalidated event's pixel accessors (OSD 5+/6), as used here. */
interface TileEvent {
  /** `loading` stays true until the tile's first load (this event included) has finished. */
  tile?: { getUrl?: () => string; url?: string; loading?: boolean };
  getData(type: string): Promise<unknown>;
  setData(data: unknown, type: string): Promise<unknown>;
}

/** The tile-loaded event, as used here: `promise` resolves once the tile is marked loaded. */
interface TileLoadedEvent {
  tile?: object;
  promise?: PromiseLike<unknown>;
}

type TilePixels = { ctx: CanvasRenderingContext2D; img: ImageData };

/**
 * Client-side display for OpenSeadragon tiles: window/gamma/colormap/invert and
 * per-channel tints, applied through OSD's `tile-invalidated` pixel pipeline.
 *
 * Owns the display state mirrored from the shared {@link VisualizerStore} (the
 * LUT, the channel states, invert) and the recolor invariant: invalidations are
 * coalesced to one per animation frame, and every round captures
 * {@link displayToken} — a round that a newer one has superseded must not write
 * its pixels back.
 */
export class OsdTileRecolorer {
  /** Pixel display pipeline (window/gamma/invert/colormap + additive tint) —
   *  shared by tile recoloring, the serverless compositor and the composite
   *  export so they stay identical (see DisplayPipeline). */
  readonly display = new DisplayPipeline({
    isGrayscale: () => this.host.isGrayscale(),
    colorLut: () => this.colorLut,
    channelStates: () => this.channelStates,
    invertBg: () => this.invertBg,
  });
  /** 256-entry RGB LUT for the active colormap, applied to grayscale tiles
   *  (mirrors Plotly's heatmap colorscale). Null while options resolve;
   *  recoloring is skipped until it's built. */
  colorLut: Rgb[] | null = null;
  /** Latest per-channel display state (window/gamma/visibility) from the store,
   *  read synchronously by recolorTile. Channel 0 drives grayscale windowing;
   *  R/G/B (indices 0-2) drive RGB per-channel windowing. */
  channelStates: IChannelState[] = [];
  /** Inverted background (white = zero): inverts the windowed value before the
   *  gamma and the LUT (grayscale) / per channel before the additive merge (RGB
   *  and multichannel), as napari-js does. */
  invertBg = false;
  /** Bumped by every display invalidation. A recolor round captures it and, after
   *  each `await`, abandons the tile once a newer round has started. Writing a
   *  superseded context back is not merely wasted work: OSD's conversion sees a
   *  canvas the newer round already replaced, throws `DOMException`, and
   *  `_handleConversionError` DESTROYS the cache record and unloads the tile
   *  (unlike the drawer's rasterBlob path, it does not re-prepare). Enough of
   *  those and the viewer goes white mid-drag. */
  displayToken = 0;
  /** Pending coalesced invalidation (see {@link scheduleInvalidate}). */
  private invalidateHandle: number | null = null;
  /** Multichannel: the channels whose display changed since the last invalidation ('all': every
   *  one, e.g. invert). A visibility change alone re-tints nothing (it is the image's opacity). */
  private pendingChannels: Set<number> | 'all' | null = null;
  /** The channels a live (viewport-only) pass re-tinted, and its timestamp: their other cached
   *  tiles are re-tinted once the changes pause (see {@link armSettle}). */
  private settleChannels: Set<number> | 'all' | null = null;
  private settleStamp: number | undefined;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private sub: Subscription | null = null;
  /** Tiles whose first load is being processed (see {@link invalidateDisplay}). */
  private readonly firstLoads = new Set<object>();
  /** An invalidation held back until {@link firstLoads} is empty. */
  private deferred = false;
  /** Runs a held-back invalidation anyway after {@link MAX_DEFER_MS}. */
  private deferTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly host: TileRecolorHost,
    private readonly store: VisualizerStore,
  ) {}

  /** Whether display round `token` is still the current one. */
  isCurrent(token: number): boolean {
    return token === this.displayToken;
  }

  /**
   * Subscribe to the shared VisualizerStore colormap/reverse so OSD recolors in
   * lock-step with Plotly. Idempotent and self-healing: the service is a root
   * singleton, but `unsubscribe()` (called on VisualizerComponent destroy)
   * tears the subscription down — and the constructor never runs again. So
   * `plot()` calls this to re-establish it after a component teardown/recreate
   * (e.g. switching images), otherwise colormap changes would be silently
   * dropped on every image after the first switch.
   */
  ensureSubscription(): void {
    if (this.sub) return;
    // Colormap/reverse + per-channel window/gamma/visibility + invert all live in
    // the shared VisualizerStore. Rebuild the LUT and re-run the pixel pipeline
    // whenever any of them changes, so the Channels & Histogram pane updates the
    // image live and OSD stays in lock-step with Plotly.
    this.sub = combineLatest([
      this.store.getColormap(),
      this.store.getReverseScale(),
      this.store.getChannelStates(),
      this.store.getInvert(),
    ]).subscribe(([cm, rev, channels, invert]) => {
      const lut = buildColormapLut(cm?.data?.value, !!rev);
      const changed =
        !!invert !== this.invertBg || !sameLut(lut, this.colorLut)
          ? ('all' as const)
          : changedChannels(this.channelStates, channels);
      this.colorLut = lut;
      this.channelStates = channels;
      this.invertBg = !!invert;
      // Multichannel: each channel is its own TiledImage — visibility is the
      // image's opacity (window/gamma/colour are applied by recolorChannelTile
      // on the invalidate below). Re-applying the current slice's reveal picks up
      // the new per-channel visibility (cached slices stay hidden).
      if (this.host.isMultiChannel()) {
        this.host.revealChannelSlice(this.host.currentZ());
      }
      // requestInvalidate(true) restores each tile to its original data before
      // re-running recolorTile, so a change always maps afresh (no compounding).
      // RGB now recolors too (per-channel window/visibility), so don't gate on
      // grayscale. Coalesced: PrimeNG's slider fires (onChange) continuously, so
      // a single drag would otherwise queue dozens of overlapping restore +
      // re-process rounds over every channel image. (Serverless multichannel
      // re-composites from its cached planes instead — see invalidateDisplay.)
      this.scheduleInvalidate(changed);
    });
  }

  /** Tear the store subscription down and drop a queued invalidation, so it
   *  can't fire against a torn-down viewer. */
  unsubscribe(): void {
    this.sub?.unsubscribe();
    this.sub = null;
    this.deferred = false;
    this.pendingChannels = null;
    this.settleChannels = null;
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    this.firstLoads.clear();
    if (this.deferTimer !== null) {
      clearTimeout(this.deferTimer);
      this.deferTimer = null;
    }
    if (this.invalidateHandle !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.invalidateHandle);
      else clearTimeout(this.invalidateHandle as unknown as ReturnType<typeof setTimeout>);
      this.invalidateHandle = null;
    }
  }

  /** Seed the Intensity channel with a measured auto-window while it's still
   *  at full range (never clobber the user's manual window); if the user
   *  already windowed, just re-invalidate so painted tiles pick the LUT up. */
  seedGrayWindow(min: number, max: number): void {
    const ch0 = this.store.currentChannelStates()[0];
    if (ch0 && ch0.min === 0 && ch0.max === 255) {
      this.store.setChannelState(0, { min, max });
    } else if (this.host.viewer() && this.colorLut) {
      // Coalesced (and visible-slice-only for multichannel) — not a raw
      // whole-world restore + re-recolor per sampled slice.
      this.scheduleInvalidate();
    }
  }

  /**
   * Hook a newly created viewer (and its navigator, a separate mini-viewer with
   * its own tiles that doesn't receive the main viewer's events) into the pixel
   * pipeline. Call it before the viewer opens its source, so every tile is
   * recoloured by its own first load and none needs a second pass.
   *
   * It used to be called on `open`, by which time tiles were already loading, and
   * so invalidated the whole world to repaint them. That request outdated the
   * load runs still in flight, and OpenSeadragon (6.0–6.1) ends an outdated first
   * load without preparing the tile for the drawer: the next frame drew a raw
   * `rasterBlob` and logged "Attempt to draw tile cache … with unsupported type
   * 'rasterBlob' for the target drawer!" (then prepared it), on every image open.
   */
  attach(viewer: OpenSeadragon.Viewer): void {
    this.firstLoads.clear(); // a new viewer: the last one's tiles are gone
    const settled = (event: unknown) => this.firstLoadSettled((event as { tile?: object })?.tile);
    for (const v of [viewer, viewer.navigator].filter(Boolean) as OpenSeadragon.Viewer[]) {
      // The handler runs per tile on load (and on requestInvalidate); recoloring
      // is a no-op for RGB images at default display or before the LUT resolves.
      v.addHandler('tile-invalidated', (event) => this.recolorTile(event as unknown as TileEvent));
      // A first load ends in one of these. A failed or unloaded tile is done at once.
      v.addHandler('tile-load-failed', settled);
      v.addHandler('tile-unloaded', settled);
      // A loaded one is not yet, when `tile-loaded` is raised: OpenSeadragon awaits its
      // handlers BEFORE it marks the tile loaded (`loading` false, `loaded` true), and its
      // invalidation skips a tile that is neither loaded nor processing. A held repaint run
      // from here skipped the last tile, which then kept the display it loaded with (a
      // channel's old tint or window) until the next change. Settle on the event's
      // `promise`, resolved once the tile is marked loaded; never await it here, since
      // OpenSeadragon resolves it only after this handler returns.
      v.addHandler('tile-loaded', (event) => this.whenLoaded(event as unknown as TileLoadedEvent));
    }
  }

  /** Settle a `tile-loaded` tile once OpenSeadragon has marked it loaded (see attach). */
  private whenLoaded(event: TileLoadedEvent): void {
    const tile = event?.tile;
    const done = event?.promise;
    if (done && typeof done.then === 'function') {
      void done.then(
        () => this.firstLoadSettled(tile),
        () => this.firstLoadSettled(tile),
      );
    } else {
      this.firstLoadSettled(tile); // an OpenSeadragon without the promise: as before
    }
  }

  /** A tile's first load ended: run an invalidation held back for it, if it was the last. */
  private firstLoadSettled(tile: object | undefined): void {
    if (tile) this.firstLoads.delete(tile);
    if (this.deferred && this.firstLoads.size === 0) this.runDeferred();
  }

  private runDeferred(): void {
    this.deferred = false;
    if (this.deferTimer !== null) {
      clearTimeout(this.deferTimer);
      this.deferTimer = null;
    }
    this.invalidateDisplay();
  }

  /** Collapse a burst of display-state changes into ONE invalidation on the next
   *  frame. Dragging a window slider emits per pixel of travel, and each round
   *  restores and re-processes every tile of every channel — so the burst is both
   *  wasted work and the race that breaks cache records (see {@link displayToken}).
   *  The store write stays live, so the pane itself remains responsive. */
  scheduleInvalidate(channels: ReadonlySet<number> | 'all' = 'all'): void {
    this.pendingChannels = mergeChannels(this.pendingChannels, channels);
    if (this.invalidateHandle !== null) return; // already queued for this frame
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16) as unknown as number;
    this.invalidateHandle = raf(() => {
      this.invalidateHandle = null;
      this.invalidateDisplay();
    });
  }

  /** Re-apply the display pipeline (window/gamma/colour/invert) after a state change.
   *  Multichannel invalidates ONLY the visible slice's channel images — invalidating
   *  the whole world would re-process every hidden/preloaded slice's tiles (hundreds),
   *  flooding OSD with "[CacheRecord] … InvalidStateError" and wasting work on tiles
   *  that aren't on screen. The other cached slices are marked stale and re-tinted
   *  lazily when revealed. Composite/grayscale invalidate the world; serverless
   *  multichannel re-composites its cached planes. */
  invalidateDisplay(): void {
    const viewer = this.host.viewer();
    // Not while tiles are in their first load (opening an image publishes its channel
    // states, so this comes right as its first tiles arrive). OpenSeadragon 6.0–6.1 ends a
    // first load that an invalidation outdated without preparing the tile for the drawer, so
    // the next frame drew a raw blob: "Attempt to draw tile cache … with unsupported type
    // 'rasterBlob' for the target drawer!". Those loads are recoloured with the display state
    // as it is now anyway (recolorTile reads it when it runs, and the token is not bumped);
    // the held-back invalidation repaints the tiles that loaded before, once they have all
    // settled, or after MAX_DEFER_MS when loading never pauses (a long pan). Serverless
    // multichannel re-composites its own planes, no OpenSeadragon invalidation: not held.
    if (viewer && this.firstLoads.size > 0 && !this.host.isSimpleMultichannel()) {
      this.deferred = true;
      this.deferTimer ??= setTimeout(() => {
        this.deferTimer = null;
        if (this.deferred) {
          this.firstLoads.clear(); // whatever is still loading gets the next round
          this.runDeferred();
        }
      }, MAX_DEFER_MS);
      return;
    }
    this.deferred = false;
    const channels = this.pendingChannels ?? 'all';
    this.pendingChannels = null;
    const perChannel = !!viewer && this.host.isMultiChannel() && !this.host.isSimpleMultichannel();
    // Only the channels that changed: nothing at all for a visibility toggle (the image's
    // opacity) — not even a new round, which would drop a re-tint still writing its tiles.
    if (perChannel && channels !== 'all' && channels.size === 0) return;
    // Supersede any in-flight recolor round before restarting one (see displayToken).
    this.displayToken++;
    if (!viewer) return;
    if (this.host.isSimpleMultichannel()) {
      this.host.recomposite(this.displayToken);
      return;
    }
    if (perChannel) {
      // Live: just the tiles on screen, so a Min/Max drag repaints in a frame or two rather than
      // re-processing every cached tile of every channel (185 tiles, ~0.6 s, for one shown
      // channel on Cytos). The channel's other cached tiles follow once the drag pauses.
      const stamp = this.host.invalidateChannelDisplay(
        this.host.currentZ(),
        channels === 'all' ? null : channels,
        {
          viewportOnly: true,
        },
      );
      this.armSettle(channels, typeof stamp === 'number' ? stamp : undefined);
      return;
    }
    this.invalidateWorld();
  }

  /**
   * After a live pass, re-tint the rest of the changed channels' cached tiles (other zoom levels,
   * tiles just off screen) once the changes pause for {@link SETTLE_MS}, so zooming or panning
   * never shows a tile in the old display. Same timestamp as the live pass: OpenSeadragon skips the
   * tiles it already re-tinted. Same display round too (the state did not change), so the live
   * pass's writes stand.
   */
  private armSettle(channels: ReadonlySet<number> | 'all', stamp: number | undefined): void {
    this.settleChannels = mergeChannels(this.settleChannels, channels);
    this.settleStamp = stamp;
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      const pending = this.settleChannels;
      if (!pending || !this.host.viewer() || !this.host.isMultiChannel()) {
        this.settleChannels = null;
        return;
      }
      // Not over tiles in their first load (see invalidateDisplay): try again after a pause.
      if (this.firstLoads.size > 0) {
        this.armSettle(new Set(), this.settleStamp);
        return;
      }
      this.settleChannels = null;
      this.host.invalidateChannelDisplay(this.host.currentZ(), pending === 'all' ? null : pending, {
        tStamp: this.settleStamp,
      });
    }, SETTLE_MS);
  }

  /** Restore and re-recolor every tile of the main viewer and the navigator. */
  invalidateWorld(): void {
    const v = this.host.viewer();
    if (!v) return;
    quiet(() => v.world.requestInvalidate(true));
    quiet(() => v.navigator?.world?.requestInvalidate(true));
  }

  /**
   * Recolor a grayscale tile through the active colormap LUT, using OSD's
   * tile-invalidated pixel pipeline (OSD 5+/6). Maps each pixel's grayscale
   * value (r==g==b) to the LUT's RGB. No-op for RGB images or until the LUT is
   * built. Handler is async — OSD awaits it (raiseEventAwaiting).
   */
  async recolorTile(event: TileEvent): Promise<void> {
    // A first load (see invalidateDisplay); tile-loaded (attach) takes it off again.
    if (event?.tile?.loading) this.firstLoads.add(event.tile);
    if (this.host.isMultiChannel()) {
      await this.recolorChannelTile(event);
      return;
    }
    // A serverless multichannel composite is drawn in the display colours already
    // (recomposite): recolouring its tiles as RGB applied the window, gamma and
    // invert a second time.
    if (this.host.isSimpleMultichannel()) return;
    const token = this.displayToken;
    if (this.host.isGrayscale()) {
      if (!this.colorLut) return;
    } else if (!this.display.rgbNeedsRecolor()) {
      return; // RGB at default (all visible, full window, γ=1, no invert) → passthrough
    }

    const px = await this.readTilePixels(event);
    if (!px || !this.display.applyToRgba(px.img.data)) return; // nothing opaque
    await this.writeTilePixels(event, px, token);
  }

  /**
   * Tint a single channel's tile in place. Each channel is its own OpenSeadragon
   * TiledImage (a single-band grayscale tile); OSD composites the N images
   * additively ('lighter') in its drawer — so this just maps the tile's intensity
   * through the channel's window/gamma and its pseudo-colour. Synchronous (no
   * cross-tile fetch) → no race, no seams. Channel is parsed from the tile URL.
   */
  async recolorChannelTile(event: TileEvent): Promise<void> {
    const token = this.displayToken;
    const tile = event?.tile;
    const url: string = (tile && (typeof tile.getUrl === 'function' ? tile.getUrl() : tile.url)) || '';
    const m = /[?&]channel=(\d+)/.exec(url);
    const ch = m ? parseInt(m[1], 10) : 0;
    const st = this.channelStates[ch];

    const px = await this.readTilePixels(event);
    if (!px) return;

    // Precompute lum(0..255) → tinted RGB once, then map each pixel by lookup —
    // the channel tile is single-band, so this turns ~262k per-pixel
    // channelIntensity() (with Math.pow for gamma) calls into 256 — the difference
    // between a snappy and a sluggish slider on a 4-channel stack.
    const { r: rL, g: gL, b: bL } = this.display.channelRgbLut(st);
    const d = px.img.data;
    let changed = false;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      const r = d[i],
        g = d[i + 1],
        b = d[i + 2];
      const lum = r >= g ? (r >= b ? r : b) : g >= b ? g : b; // single-band → max
      d[i] = rL[lum];
      d[i + 1] = gL[lum];
      d[i + 2] = bL[lum];
      changed = true;
    }
    if (!changed) return;
    await this.writeTilePixels(event, px, token);
  }

  /**
   * Read a tile's pixels for recoloring. Prefers the tile's rendering context,
   * but some tile caches (ajax PNG blobs) convert to an *empty* context2d —
   * recoloring that would blank the tile (white canvas). So if the context has
   * no opaque pixels, the tile's own bitmap/image is drawn to a scratch canvas
   * and read instead. Null when no pixels can be read: leave the tile untouched.
   */
  private async readTilePixels(event: TileEvent): Promise<TilePixels | null> {
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = (await event.getData('context2d')) as CanvasRenderingContext2D;
    } catch {
      /* try the bitmap below */
    }
    if (ctx && ctx.canvas && ctx.canvas.width && ctx.canvas.height) {
      let img: ImageData | null = null;
      try {
        img = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
      } catch {
        /* tainted/gone */
      }
      if (img && hasOpaque(img.data)) return { ctx, img };
    }
    type Drawable = CanvasImageSource & { width: number; height: number };
    let src: Drawable | null = null;
    try {
      src = (await event.getData('imageBitmap')) as Drawable;
    } catch {
      /* try the image below */
    }
    if (!src || !src.width) {
      try {
        src = (await event.getData('image')) as Drawable;
      } catch {
        /* none */
      }
    }
    if (!src || !src.width) return null;
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    const scratch = c.getContext('2d', { willReadFrequently: true });
    if (!scratch) return null;
    scratch.drawImage(src, 0, 0);
    return { ctx: scratch, img: scratch.getImageData(0, 0, c.width, c.height) };
  }

  /** Write recolored pixels back to the tile — unless a newer display round
   *  (`token`, see {@link displayToken}) has already restored it: writing a
   *  superseded context back makes OSD's conversion throw DOMException, which
   *  destroys the cache record and unloads the tile. */
  private async writeTilePixels(event: TileEvent, px: TilePixels, token: number): Promise<void> {
    if (token !== this.displayToken) return;
    px.ctx.putImageData(px.img, 0, 0);
    // The tile's cache can still be evicted between the awaits and here (a
    // slice change), making setData throw a DOMException on a dead canvas.
    // Swallow it — the tile is gone, so there's nothing to recolor.
    try {
      await event.setData(px.ctx, 'context2d');
    } catch {
      /* tile evicted */
    }
  }
}

/** Longest an invalidation waits for first loads to settle (see invalidateDisplay). */
export const MAX_DEFER_MS = 750;

/** Pause after the last display change before the off-screen tiles are re-tinted (see armSettle). */
export const SETTLE_MS = 250;

/** The channels whose display (window, gamma, tint) differs between two states; a visibility
 *  change alone is not one. A different channel count: 'all'. */
export function changedChannels(
  before: readonly IChannelState[],
  after: readonly IChannelState[],
): Set<number> | 'all' {
  if (before.length !== after.length) return 'all';
  const out = new Set<number>();
  after.forEach((a, i) => {
    const b = before[i];
    if (!b || b.min !== a.min || b.max !== a.max || b.gamma !== a.gamma || b.color !== a.color) {
      out.add(a.index ?? i);
    }
  });
  return out;
}

function mergeChannels(into: Set<number> | 'all' | null, add: ReadonlySet<number> | 'all'): Set<number> | 'all' {
  if (into === 'all' || add === 'all') return 'all';
  const out = new Set(into ?? []);
  for (const c of add) out.add(c);
  return out;
}

function sameLut(a: Rgb[] | null, b: Rgb[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((c, i) => c[0] === b[i][0] && c[1] === b[i][1] && c[2] === b[i][2]);
}

/** True if any pixel in the RGBA buffer is non-transparent. */
function hasOpaque(d: Uint8ClampedArray): boolean {
  for (let i = 3; i < d.length; i += 4) {
    if (d[i] !== 0) return true;
  }
  return false;
}
