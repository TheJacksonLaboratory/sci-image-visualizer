import { IImageInfo } from '../contracts/image.contract';
import { Region } from '../models/region';
import { withRegionZ } from '../models/region-clone';

/** How a stack's regions round-trip to disk (jit-ui#93): `combined` writes one
 *  z-indexed geojson (single-file z-stack, QuPath schema); `per-slice-file`
 *  writes one geojson per slice-file (a folder of numbered images). */
export type StackSaveLayout = 'combined' | 'per-slice-file';

/** A z-stack's per-slice state, as {@link RegionScopeCache} holds the active image's. */
interface StackState {
  bySlice: Map<number, Region[]>;
  sliceZ: number;
  layout: StackSaveLayout;
  initialNonEmpty: Set<number>;
}

/** A resolution tier's image (see {@link RegionScopeCache.tierOf}). */
const tierImages = new WeakMap<IImageInfo, IImageInfo>();

/**
 * Where the region store's *live* set comes from and goes back to: a per-image
 * cache (keyed by the image's first URL, else its file name) and, while a
 * z-stack is loaded, a per-slice map for the current image (jit-ui#93).
 *
 * The owner holds the live array; every method that can change scope takes
 * the current live array (to capture its edits) and returns the incoming
 * live set, or null when nothing changes. It never changes a region: slice
 * tags are applied to copies ({@link withRegionZ}).
 */
export class RegionScopeCache {
  private byImage = new Map<string, Region[]>();
  /** A z-stack's every slice, per image, kept when another image comes up (see {@link switchImage}). */
  private stacks = new Map<string, StackState>();
  private imageKey: string | undefined;

  private bySlice = new Map<number, Region[]>();
  private stack = false;
  private sliceZ = 0;
  private layout: StackSaveLayout = 'combined';
  /** Slices loaded with regions: a per-slice-file save re-writes them even when
   *  now empty, so clearing a slice and saving removes its geojson. */
  private initialNonEmpty = new Set<number>();

  /**
   * Mark `tier` as `image` at another resolution (the quick low-resolution pass a render draws
   * first, whose URLs are not the image's): it then has the image's key, so drawing it is no
   * switch to another image, which would end the stack's per-slice regions. Returns `tier`.
   */
  static tierOf(tier: IImageInfo, image: IImageInfo): IImageInfo {
    tierImages.set(tier, image);
    return tier;
  }

  /**
   * The cache key for an image: its first URL, else its file name (a tier's: its image's). A stack
   * of slice URLs is keyed apart from its first slice opened alone (a folder's first file), which
   * has the same first URL.
   */
  static imageKey(imageInfo: IImageInfo | undefined): string | undefined {
    if (imageInfo) imageInfo = tierImages.get(imageInfo) ?? imageInfo;
    if (!imageInfo) return undefined;
    const urls = imageInfo.urls;
    if (urls && urls.length > 0 && urls[0]) {
      return imageInfo.isStack && urls.length > 1 ? `${urls[0]}\n(stack of ${urls.length})` : urls[0];
    }
    return imageInfo.fileName || undefined;
  }

  /** The active image's cache key (see {@link imageKey}). */
  get activeImage(): string | undefined {
    return this.imageKey;
  }

  /** True while a z-stack is loaded and regions are held per slice. */
  get stackMode(): boolean {
    return this.stack;
  }

  /** The current display slice (zero-based; 0 outside stack mode unless set). */
  get displaySlice(): number {
    return this.sliceZ;
  }

  /** How the current stack persists; meaningless outside stack mode. */
  get saveLayout(): StackSaveLayout {
    return this.layout;
  }

  /** Record `live` as the current image's regions. */
  sync(live: Region[]): void {
    if (this.imageKey) this.byImage.set(this.imageKey, live.slice());
  }

  /**
   * Make `key` the active image: caches `live` under the outgoing image (a z-stack: every slice,
   * with the slice shown and how it saves) and returns the incoming image's regions (or []). An
   * image cached as a stack comes back in stack mode, on the slice it was left on; any other
   * ends stack mode (its loader enters it again for a new z-stack). Null when `key` already is
   * the active image (repeated replots keep their regions).
   */
  switchImage(key: string | undefined, live: Region[]): Region[] | null {
    if (this.imageKey === key) return null;
    if (this.imageKey) {
      this.byImage.set(this.imageKey, live.slice());
      if (this.stack) {
        this.bySlice.set(this.sliceZ, live.slice());
        this.stacks.set(this.imageKey, {
          bySlice: this.bySlice,
          sliceZ: this.sliceZ,
          layout: this.layout,
          initialNonEmpty: this.initialNonEmpty,
        });
      } else {
        this.stacks.delete(this.imageKey);
      }
    }
    this.exitStack();
    this.imageKey = key;
    const stack = key ? this.stacks.get(key) : undefined;
    if (stack) {
      this.stack = true;
      this.bySlice = stack.bySlice;
      this.sliceZ = stack.sliceZ;
      this.layout = stack.layout;
      this.initialNonEmpty = stack.initialNonEmpty;
      return (this.bySlice.get(this.sliceZ) ?? []).slice();
    }
    const cached = key ? this.byImage.get(key) : undefined;
    return cached ? cached.slice() : [];
  }

  /**
   * Enter per-slice mode with `slices` (already admitted by the store, each
   * region tagged with its slice) and return `initialZ`'s slice as the live set.
   */
  enterStack(slices: Map<number, Region[]>, initialZ: number, layout: StackSaveLayout): Region[] {
    this.stack = true;
    this.layout = layout;
    this.sliceZ = initialZ || 0;
    this.bySlice = new Map<number, Region[]>();
    this.initialNonEmpty = new Set<number>();
    for (const [z, regs] of slices) {
      this.bySlice.set(z, regs);
      if (regs.length) this.initialNonEmpty.add(z);
    }
    return (this.bySlice.get(this.sliceZ) ?? []).slice();
  }

  /** Leave stack mode; a no-op outside it. */
  exitStack(): void {
    if (!this.stack) return;
    this.stack = false;
    this.sliceZ = 0;
    this.bySlice = new Map<number, Region[]>();
    this.initialNonEmpty = new Set<number>();
  }

  /**
   * Show slice `z`: capture `live` into the current slice and return slice
   * `z`'s regions. Null when nothing swaps — the same slice, or outside stack
   * mode (where the index is only recorded).
   */
  showSlice(z: number, live: Region[]): Region[] | null {
    const next = z || 0;
    if (!this.stack) {
      this.sliceZ = next;
      return null;
    }
    if (this.sliceZ === next) return null;
    this.bySlice.set(this.sliceZ, live.slice());
    this.sliceZ = next;
    return (this.bySlice.get(next) ?? []).slice();
  }

  /** A copy of the per-slice map (the arrays are shared: nothing changes one in place). The
   *  current slice's entry can be stale: its regions are the owner's live set. */
  slices(): ReadonlyMap<number, Region[]> {
    return new Map(this.bySlice);
  }

  /** Replace every slice's regions, without changing the slice shown; a no-op outside stack mode. */
  replaceSlices(slices: ReadonlyMap<number, Region[]>): void {
    if (this.stack) this.bySlice = new Map(slices);
  }

  /** Every slice's regions (current one from `live`), each tagged with its z,
   *  in slice order; `live` itself outside stack mode. */
  sliceRegions(live: Region[]): Region[] {
    if (!this.stack) return live.slice();
    this.bySlice.set(this.sliceZ, live.slice());
    const out: Region[] = [];
    const zs = Array.from(this.bySlice.keys()).sort((a, b) => a - b);
    for (const z of zs) {
      for (const r of this.bySlice.get(z) as Region[]) out.push(withRegionZ(r, z));
    }
    return out;
  }

  /** Slices to write on a per-slice-file save: every slice with regions plus
   *  every slice loaded non-empty (re-written empty when cleared). Empty
   *  outside stack mode. */
  stackSaveSlices(live: Region[]): Map<number, Region[]> {
    const out = new Map<number, Region[]>();
    if (!this.stack) return out;
    this.bySlice.set(this.sliceZ, live.slice());
    const zs = new Set<number>(this.initialNonEmpty);
    for (const [z, regs] of this.bySlice) if (regs.length) zs.add(z);
    for (const z of Array.from(zs).sort((a, b) => a - b)) {
      out.set(
        z,
        (this.bySlice.get(z) ?? []).map((r) => withRegionZ(r, z)),
      );
    }
    return out;
  }
}
