import { OSD, quiet } from './osd-lib';
import { OsdQueuedTileJob, OsdTiledImageLike, OsdViewerLike } from './osd-viewer-like';

/**
 * Stack-slice cache for the OpenSeadragon backend (refactoring plan, Step 3 —
 * a pure move of the cache cluster out of the visualizer service).
 *
 * Scrubbing the z-slider used to viewer.open() a fresh tile source per slice,
 * which destroys the current tiled image (and its decoded+recolored tiles), so
 * revisiting a slice re-fetched everything. Instead we keep each visited slice
 * as its own tiled image in the world and just toggle opacity — a revisited
 * slice is instant (no network, no re-decode, no re-recolor). Bounded by an
 * LRU so deep stacks don't grow without limit. Multichannel slices cache one
 * TiledImage per channel (additively composited); composite slices cache one.
 * A background loader pre-fills the rest of the stack, one slice at a time,
 * yielding to the visible slice so on-screen tiles always win the connection.
 */

/** What the cache needs from the visualizer service. All accessors are live
 *  (called at use time, never captured) so the cache always sees the current
 *  viewer/descriptor/z — matching the field reads it replaced. */
export interface SliceCacheHost {
  /** The mounted viewer, or null. */
  viewer(): OsdViewerLike | null;
  /** True when a viewer, descriptor and infoB64 are all present. */
  hasImage(): boolean;
  /** Stack depth (descriptor.z, 1 for single images). */
  sliceCount(): number;
  /** The currently displayed z-slice. */
  currentZ(): number;
  /** Per-channel rendering (multichannel fluorescence) vs composite. */
  isMultiChannel(): boolean;
  /** Channel count for a multichannel group add. */
  channelCount(): number;
  /** Channel visibility (drives group reveal opacity). */
  channelVisible(c: number): boolean;
  /** Tile source for slice z (optionally one channel). */
  buildTileSource(z: number, channel?: number): string | object;
  /** A composite slice landed in the world — the service samples its window. */
  onCompositeSliceAdded(z: number): void;
}

export class SliceCache {
  /** z-slice → its TiledImage in the viewer world (composite path). */
  private sliceItems = new Map<number, OsdTiledImageLike>();
  /** Multichannel per-slice cache: z → the N channel TiledImages for that slice
   *  (additively composited by OSD; index = channel). Only the active slice's
   *  visible channels have opacity > 0. */
  private channelSliceItems = new Map<number, Array<OsdTiledImageLike | undefined>>();
  /** Cached multichannel slices whose tiles were tinted before the latest
   *  display change; re-tinted lazily when next revealed by z-scrub. */
  private staleSlices = new Set<number>();
  /** Channels of a cached slice whose display changed while they were hidden: re-tinted when
   *  shown (see revealChannelSlice), not on every change to a channel no one sees. */
  private staleChannels = new Map<number, Set<number>>();
  /** Most-recently-shown z last; drives LRU eviction. */
  private sliceLru: number[] = [];
  /** z-slices whose tiled image is being added (dedupe rapid scrubbing). */
  private slicesLoading = new Set<number>();
  /** Bumped whenever the loaded image changes; in-flight background slice adds
   *  captured under an older token are dropped (cancelled image switch). */
  private sliceLoadToken = 0;
  /** The slice the background loader is currently waiting on (its tiles are
   *  still streaming): addTiledImage 'success' fires on add, not on tile load,
   *  so we gate the next slice on getFullyLoaded(). */
  private bgLoadingZ: number | null = null;
  /** When bgLoadingZ started loading — a fallback so a slow/stuck slice can't
   *  stall the whole background pass forever. */
  private bgLoadingSince = 0;
  /** Slices the background loader has already attempted (no tight retry loop). */
  private bgAttempted = new Set<number>();
  /** Max cached slice tiled images kept resident before LRU eviction. */
  private maxCachedSlices = 8;
  /** Upper bound on resident slices, regardless of stack depth (memory guard). */
  private readonly MAX_CACHED_SLICES_CAP = 64;
  /** Fit-view tile budget above which background preloading is skipped: a huge
   *  no-pyramid stack would preload every slice at full resolution and
   *  flood/timeout. Normal stacks stay below it and KEEP the flicker-free
   *  pre-cache. */
  private readonly MAX_PREFETCH_FIT_TILES = 256;
  /** True only for stacks too large to background-preload. */
  private skipSlicePrefetch = false;
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private host: SliceCacheHost) {}

  // ── configuration (per image, from plot()) ────────────────────────────

  /** Size the cache for the loaded image: keep the whole stack resident
   *  (capped) so the background loader fills every slice without evicting
   *  itself; skip preloading entirely when even the coarsest level's tile
   *  grid is too large (its slices only exist at full resolution). */
  configure(stackDepth: number, coarseFitTiles: number): void {
    this.skipSlicePrefetch = coarseFitTiles > this.MAX_PREFETCH_FIT_TILES;
    this.maxCachedSlices = stackDepth > 1 ? Math.min(this.MAX_CACHED_SLICES_CAP, stackDepth) : 1;
  }

  /** Current LRU cap (the viewer sizes its tile cache from it). */
  maxSlices(): number {
    return this.maxCachedSlices;
  }

  /** Drop the per-channel groups (on a fresh plot). */
  clearChannelGroups(): void {
    this.channelSliceItems.clear();
  }

  /**
   * Take over the slice the viewer just opened (world item 0). Composite: seed
   * the cache with it, so scrubbing back to it later is an instant opacity
   * toggle, not a re-open. Multichannel: drop that single (channel-0) image and
   * add the slice's channel group instead; the background loader / LRU then
   * pre-fills the other slices' groups so z-scrub is flicker-free.
   */
  adoptOpenedSlice(z: number): void {
    const viewer = this.host.viewer();
    if (this.host.isMultiChannel()) {
      quiet(() => {
        const it0 = viewer?.world?.getItemAt?.(0);
        if (viewer && it0) viewer.world.removeItem(it0);
      });
      this.addChannelSlice(z);
      return;
    }
    const firstItem = viewer?.world?.getItemAt?.(0);
    if (firstItem) this.seedComposite(z, firstItem);
  }

  /** Seed the cache with the just-opened composite slice (world item 0), so
   *  scrubbing back to it later is an instant opacity toggle, not a re-open. */
  seedComposite(z: number, item: OsdTiledImageLike): void {
    this.sliceItems.set(z, item);
    this.touchSliceLru(z);
  }

  // ── slice display (setZIndex's cache work) ────────────────────────────

  /** Show slice z: reveal it instantly when cached (re-tinting a stale
   *  multichannel group), otherwise add it once. The current slice stays
   *  visible until the new one is in — no white-flicker. */
  showSlice(z: number): void {
    if (this.host.isMultiChannel()) {
      const group = this.channelSliceItems.get(z);
      if (group && group.length && group.some((it) => it && this.sliceInWorld(it))) {
        this.revealChannelSlice(z);
        // If a display change happened while this slice was cached, its tiles
        // hold a stale tint — re-apply now (it's the visible slice, so the
        // brief restore flash is acceptable, like a fresh load).
        if (this.staleSlices.delete(z)) {
          this.staleChannels.delete(z);
          this.invalidateSlice(z);
        }
        this.touchSliceLru(z);
        this.schedulePrefetch();
      } else if (!this.slicesLoading.has(z)) {
        this.addChannelSlice(z);
      }
      return;
    }
    const cached = this.sliceItems.get(z);
    if (cached && this.sliceInWorld(cached)) {
      // Instant: reveal the cached slice, hide the others — no fetch/decode.
      this.showOnlySlice(z);
      this.touchSliceLru(z);
      this.schedulePrefetch();
      return;
    }
    if (this.slicesLoading.has(z)) return; // already being added; success reveals it
    this.addSlice(z);
  }

  /** Add a never-seen slice as a hidden tiled image, then reveal it once loaded
   *  (composite path; multichannel routes to addChannelSlice). */
  private addSlice(z: number): void {
    if (!this.host.hasImage()) return;
    if (this.host.isMultiChannel()) {
      this.addChannelSlice(z);
      return;
    }
    const viewer = this.host.viewer();
    if (!viewer) return;
    this.slicesLoading.add(z);
    // Tag this add to the current image; if the user switches images before it
    // resolves, the stale callback is dropped (the add belongs to the old stack).
    const token = this.sliceLoadToken;
    const ts = this.host.buildTileSource(z);
    try {
      // addTiledImage lives on the Viewer (it queues the add into the world).
      viewer.addTiledImage({
        tileSource: ts,
        x: 0,
        y: 0,
        width: 1, // match the primary image's normalized placement
        opacity: 0,
        // Load tiles even though it's hidden — this is what lets the background
        // loader fill every slice's cache so scrubbing gets progressively smoother.
        preload: true,
        success: (e) => {
          const item = e?.item;
          if (token !== this.sliceLoadToken) {
            // Image switched while this was adding — drop the orphan so it stops
            // loading instead of streaming tiles for the abandoned stack.
            if (item) {
              quiet(() => this.host.viewer()?.world?.removeItem(item));
            }
            return;
          }
          this.slicesLoading.delete(z);
          if (!item) return;
          this.sliceItems.set(z, item);
          this.touchSliceLru(z);
          this.host.onCompositeSliceAdded(z);
          // Only reveal if the user is still on this slice (fast scrubbing may
          // have moved on — leave it cached/hidden for a later revisit).
          if (z === this.host.currentZ()) {
            this.showOnlySlice(z);
            this.schedulePrefetch();
          }
          this.evictSliceLru();
        },
        error: () => {
          if (token === this.sliceLoadToken) this.slicesLoading.delete(z);
        },
      });
    } catch (err) {
      this.slicesLoading.delete(z);
      console.warn('[OSD] failed to add z-slice', err);
    }
  }

  /**
   * Add slice z's channel group: one additively-composited ('lighter' = Fiji
   * "Composite") TiledImage per channel, hidden (opacity 0) until revealed.
   * The visible channels' are preloaded, so the background loader can pre-fill
   * every slice; a hidden channel's loads nothing until it is shown (a 22-channel
   * plate fetched and decoded every channel's tiles, overflowing the tile cache:
   * tiles evicted mid-conversion failed to decode).
   * Cached so a revisit is an instant opacity toggle — no re-fetch, no
   * white-flicker. Mirrors addSlice for the composite path.
   */
  addChannelSlice(z: number): void {
    if (!this.host.hasImage()) return;
    if (this.channelSliceItems.has(z) || this.slicesLoading.has(z)) return;
    const viewer = this.host.viewer();
    if (!viewer) return;
    this.slicesLoading.add(z);
    const token = this.sliceLoadToken;
    const n = this.host.channelCount();
    const group: Array<OsdTiledImageLike | undefined> = new Array(n);
    let settled = 0;
    const onSettled = () => {
      if (++settled < n) return;
      if (token !== this.sliceLoadToken) return; // image switched mid-add
      this.slicesLoading.delete(z);
      this.channelSliceItems.set(z, group);
      this.staleSlices.delete(z); // freshly tinted at the current display state
      this.staleChannels.delete(z);
      this.touchSliceLru(z);
      if (z === this.host.currentZ()) {
        this.revealChannelSlice(z); // tiles may still be decoding; opacity is set now
        this.schedulePrefetch();
      }
      this.evictSliceLru();
    };
    for (let c = 0; c < n; c++) {
      try {
        viewer.addTiledImage({
          tileSource: this.host.buildTileSource(z, c),
          x: 0,
          y: 0,
          width: 1,
          opacity: 0, // revealed by revealChannelSlice once the group is in
          compositeOperation: 'lighter',
          preload: this.host.channelVisible(c),
          success: (e) => {
            const item = e?.item;
            if (token !== this.sliceLoadToken) {
              if (item) {
                quiet(() => this.host.viewer()?.world?.removeItem(item));
              }
              return;
            }
            if (item) group[c] = item;
            onSettled();
          },
          error: () => onSettled(),
        });
      } catch (err) {
        console.warn('[OSD] failed to add channel slice image', z, c, err);
        onSettled();
      }
    }
  }

  /** Reveal slice z's channel group (each visible channel → opacity 1) and
   *  hide every other cached slice's group. Instant; no fetch/decode. Only the
   *  visible channels keep loading (preload): a hidden channel's tiles are not
   *  fetched or decoded until it is shown. */
  revealChannelSlice(z: number): void {
    const hidden = new Set<OsdTiledImageLike>();
    for (const [zz, group] of this.channelSliceItems) {
      const active = zz === z;
      group.forEach((it, c) => {
        if (!it) return;
        const visible = this.host.channelVisible(c);
        if (!visible) hidden.add(it);
        quiet(() => it.setPreload?.(visible));
        quiet(() => it.setOpacity(active && visible ? 1 : 0));
      });
    }
    this.dropQueuedTiles(hidden);
    // Channels shown again after their display changed while hidden: re-tint them now.
    const stale = this.staleChannels.get(z);
    const shown = stale ? [...stale].filter((c) => this.host.channelVisible(c)) : [];
    if (shown.length) {
      for (const c of shown) stale!.delete(c);
      this.invalidateSlice(z, shown);
    }
  }

  /** Drop the tile requests still waiting in OSD's queue for `items` (channels just hidden), so
   *  the visible channels' tiles are not stuck behind them. A request already sent completes. */
  private dropQueuedTiles(items: Set<OsdTiledImageLike>): void {
    const loader = this.host.viewer()?.imageLoader;
    if (!items.size || !Array.isArray(loader?.jobQueue)) return;
    loader.jobQueue = (loader.jobQueue as OsdQueuedTileJob[]).filter((job) => {
      if (!items.has(job?.tile?.tiledImage as OsdTiledImageLike)) return true;
      quiet(() => job.abort?.());
      return false;
    });
  }

  /** Show the given composite slice (opacity 1) and hide all other cached slices. */
  private showOnlySlice(z: number): void {
    for (const [zz, item] of this.sliceItems) {
      quiet(() => item.setOpacity(zz === z ? 1 : 0));
    }
  }

  // ── display invalidation (multichannel) ───────────────────────────────

  /**
   * Re-tint after a display change: invalidate ONLY the visible slice's
   * channel images — invalidating the whole world would re-process every
   * hidden/preloaded slice's tiles (hundreds), flooding OSD and wasting work
   * on tiles that aren't on screen. The other cached slices are marked stale
   * and re-tinted lazily when revealed.
   *
   * `channels`: the channels whose display changed (null: all). Of those, a hidden one is only
   * marked stale (re-tinted when shown), so a Min drag on the one channel shown re-tints that
   * channel alone — not the channels shown earlier, still cached at opacity 0. `viewportOnly`:
   * only the tiles drawn last frame (the live pass of a drag); the rest of the channel's cached
   * tiles follow in a pass with the same `tStamp`, which skips the tiles already done.
   * Returns the timestamp used.
   */
  invalidateChannelDisplay(
    z: number,
    channels: ReadonlySet<number> | null = null,
    opts: { viewportOnly?: boolean; tStamp?: number } = {},
  ): number {
    const group = this.channelSliceItems.get(z) ?? [];
    const shown: number[] = [];
    group.forEach((it, c) => {
      if (!it || (channels && !channels.has(c))) return;
      if (this.host.channelVisible(c)) shown.push(c);
      else this.staleChannelsOf(z).add(c);
    });
    const tStamp = this.invalidateSlice(z, shown, opts);
    this.staleSlices.clear();
    for (const zz of this.channelSliceItems.keys()) {
      if (zz !== z) this.staleSlices.add(zz);
    }
    return tStamp;
  }

  private staleChannelsOf(z: number): Set<number> {
    let set = this.staleChannels.get(z);
    if (!set) this.staleChannels.set(z, (set = new Set()));
    return set;
  }

  /** Invalidate (restore + re-recolor) the channel images of one cached slice
   *  (`channels`, else all). A shared timestamp batches the per-image invalidations
   *  into one processing pass (OSD dedupes tiles already stamped at >= tStamp). */
  private invalidateSlice(
    z: number,
    channels?: readonly number[],
    opts: { viewportOnly?: boolean; tStamp?: number } = {},
  ): number {
    // Feature-tested: a mocked OSD module (specs) may not provide it.
    const tStamp = opts.tStamp ?? (typeof OSD.now === 'function' ? OSD.now() : Date.now());
    const group = this.channelSliceItems.get(z) ?? [];
    const only = channels ? new Set(channels) : null;
    group.forEach((it, c) => {
      if (!it || (only && !only.has(c)) || typeof it.requestInvalidate !== 'function') return;
      quiet(() => it.requestInvalidate?.(true, !!opts.viewportOnly, tStamp));
    });
    return tStamp;
  }

  // ── background stack preloading ───────────────────────────────────────

  /** Debounce so a burst of viewport/slice events coalesces, then advance the
   *  background stack loader by one slice. */
  schedulePrefetch(): void {
    if (this.skipSlicePrefetch) return;
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.prefetchTimer = setTimeout(() => this.loadNextBackgroundSlice(), 200);
  }

  /**
   * Background-load the whole stack: add each not-yet-cached slice as a
   * hidden, preloaded tiled image, one at a time, working outward from the
   * current slice — and never blocking the visible slice (it yields while the
   * current view is still streaming tiles; only one slice is in flight at a
   * time so the on-screen tiles always win the connection).
   */
  private loadNextBackgroundSlice(): void {
    this.prefetchTimer = null;
    if (!this.host.hasImage()) return;
    const sliceCount = this.host.sliceCount();
    if (sliceCount <= 1) return; // not a stack — nothing to preload
    // Yield to the visible slice while it's still streaming tiles.
    if (this.sliceTilesLoading(this.host.currentZ())) {
      this.schedulePrefetch();
      return;
    }
    // Gate on the in-flight slice's TILES finishing — addTiledImage's success
    // fires on add, not on tile load, so without this we'd add the whole stack
    // at once and flood the connection. A time fallback prevents a stuck slice
    // from stalling the pass.
    if (this.bgLoadingZ != null) {
      const adding = this.slicesLoading.has(this.bgLoadingZ);
      const tilesLoading = this.sliceTilesLoading(this.bgLoadingZ);
      const timedOut = Date.now() - this.bgLoadingSince > 8000;
      if ((adding || tilesLoading) && !timedOut) {
        this.schedulePrefetch();
        return;
      }
      this.bgLoadingZ = null; // that slice's tiles are in (or gave up) — advance
    }
    const next = this.nearestUncachedSlice(sliceCount);
    if (next == null) return; // whole stack cached — done
    this.bgLoadingZ = next;
    this.bgLoadingSince = Date.now();
    this.bgAttempted.add(next);
    this.addSlice(next); // hidden + preload (added with opacity 0; not revealed)
    this.schedulePrefetch(); // poll until its tiles load, then advance
  }

  /** The not-yet-cached slice closest to the current one (load nearest first),
   *  skipping any already attempted so a failed/slow one isn't retried in a loop. */
  private nearestUncachedSlice(sliceCount: number): number | null {
    const cur = this.host.currentZ();
    for (let d = 0; d < sliceCount; d++) {
      const candidates = d === 0 ? [cur] : [cur - d, cur + d];
      for (const z of candidates) {
        if (
          z >= 0 &&
          z < sliceCount &&
          !this.sliceCacheHas(z) &&
          !this.slicesLoading.has(z) &&
          !this.bgAttempted.has(z)
        ) {
          return z;
        }
      }
    }
    return null;
  }

  /**
   * Stop background stack preloading and invalidate any in-flight slice add.
   * Called when a different image is selected so the previous stack stops
   * loading immediately instead of finishing in the background.
   */
  cancelBackgroundLoad(): void {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    this.slicesLoading.clear();
    this.bgLoadingZ = null;
    this.bgAttempted.clear();
    this.sliceLoadToken++; // drop pending addTiledImage callbacks from the old image
    // Abort in-flight background tiles immediately by dropping the hidden
    // preloaded slices (removeItem cancels their pending tile loads). Keep the
    // visible slice so the current view doesn't blank before the next plot.
    this.dropHiddenSlices();
  }

  /** Remove every cached slice except the currently displayed one, aborting
   *  their in-flight tile requests. */
  private dropHiddenSlices(): void {
    const v = this.host.viewer();
    if (!v) return;
    const cur = this.host.currentZ();
    for (const [z, item] of [...this.sliceItems]) {
      if (z === cur) continue;
      this.sliceItems.delete(z);
      quiet(() => v.world.removeItem(item));
    }
    for (const [z, group] of [...this.channelSliceItems]) {
      if (z === cur) continue;
      this.channelSliceItems.delete(z);
      for (const it of group) {
        if (it) {
          quiet(() => v.world.removeItem(it));
        }
      }
    }
    this.sliceLru = this.sliceCacheHas(cur) ? [cur] : [];
  }

  // ── cache bookkeeping ─────────────────────────────────────────────────

  /** Whether slice z is in the active cache (composite single image, or the
   *  multichannel per-channel group). */
  private sliceCacheHas(z: number): boolean {
    return this.host.isMultiChannel() ? this.channelSliceItems.has(z) : this.sliceItems.has(z);
  }

  /** The cached TiledImage(s) for slice z (0–1 for composite, N for multichannel). */
  private sliceGroup(z: number): Array<OsdTiledImageLike | undefined> {
    if (this.host.isMultiChannel()) return this.channelSliceItems.get(z) ?? [];
    const it = this.sliceItems.get(z);
    return it ? [it] : [];
  }

  /** Whether slice z's tiles are still streaming (any cached image not fully loaded). A hidden
   *  channel loads nothing, so it never becomes fully loaded: only the visible channels count, or
   *  the background loader would wait on it forever. */
  private sliceTilesLoading(z: number): boolean {
    const g = this.sliceGroup(z);
    if (!g.length) return false;
    const multi = this.host.isMultiChannel();
    return g.some(
      (it, c) =>
        it &&
        (!multi || this.host.channelVisible(c)) &&
        typeof it.getFullyLoaded === 'function' &&
        !it.getFullyLoaded(),
    );
  }

  /** Remove slice z's cached image(s) from the world and the active cache. */
  private removeCachedSlice(z: number): void {
    const v = this.host.viewer();
    if (this.host.isMultiChannel()) {
      const group = this.channelSliceItems.get(z);
      this.channelSliceItems.delete(z);
      this.staleChannels.delete(z);
      if (group && v)
        for (const it of group) {
          if (it) {
            quiet(() => v.world.removeItem(it));
          }
        }
    } else {
      const item = this.sliceItems.get(z);
      this.sliceItems.delete(z);
      if (item && v) {
        quiet(() => v.world.removeItem(item));
      }
    }
  }

  /** Is the tiled image still in the world (not evicted)? */
  private sliceInWorld(item: OsdTiledImageLike): boolean {
    try {
      return (this.host.viewer()?.world.getIndexOfItem(item) ?? -1) >= 0;
    } catch {
      return false;
    }
  }

  /** Mark z as most-recently-used. */
  private touchSliceLru(z: number): void {
    const i = this.sliceLru.indexOf(z);
    if (i >= 0) this.sliceLru.splice(i, 1);
    this.sliceLru.push(z);
  }

  /** Drop the least-recently-used cached slices beyond the cap (never the
   *  current one), removing their tiled images so memory stays bounded. */
  private evictSliceLru(): void {
    while (this.sliceLru.length > this.maxCachedSlices) {
      const cur = this.host.currentZ();
      const idx = this.sliceLru.findIndex((z) => z !== cur);
      if (idx < 0) break;
      const z = this.sliceLru.splice(idx, 1)[0];
      this.removeCachedSlice(z);
    }
  }

  /** Clear the cache (on teardown / image switch). */
  reset(): void {
    this.sliceItems.clear();
    this.channelSliceItems.clear();
    this.staleSlices.clear();
    this.staleChannels.clear();
    this.sliceLru = [];
    this.slicesLoading.clear();
    this.bgLoadingZ = null;
    this.bgAttempted.clear();
  }
}
