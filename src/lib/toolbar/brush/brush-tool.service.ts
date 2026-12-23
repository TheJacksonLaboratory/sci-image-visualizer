import { MaskStrokeEditor } from '../tool-kit/mask-stroke-editor';
import { UndoGesture, UndoGestureTarget } from '../tool-kit/undo-gesture';
import { ToolOverlayCanvas } from '../tool-kit/tool-overlay';
import { drawRadiusCursor } from '../tool-kit/radius-cursor';
import { MatrixFrame } from '../tool-kit/matrix-frame';
import { CachedImageData, CanvasToolHost, ICanvasTool } from '../tool-kit/canvas-tool';
import { Region } from '../../models/region';
import type { BBoxMask } from '../../geometry/raster';

/** Brush parameters. `size` is the brush *diameter* in matrix (image) pixels. */
export interface BrushOptions {
  size?: number;
  /**
   * Paint as one class. With `label` set, new regions take this label, and the
   * stroke only adopts or merges regions that already have it, so painting one
   * class never grows another class's region. `color` colours the painted
   * regions instead of the toolbar's shape colour. Leave both unset for the
   * plain toolbar brush.
   */
  label?: string;
  color?: string;
}

/** Default brush diameter (matrix pixels) if none is supplied. */
const DEFAULT_BRUSH_SIZE = 40;

/** The pixels covered by discs of `radius` at `centers` (matrix px), with the pixel-centre rule
 *  {@link BrushTool} paints with. */
function discsMask(centers: ReadonlyArray<readonly [number, number]>, radius: number): BBoxMask {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [cx, cy] of centers) {
    x0 = Math.min(x0, Math.floor(cx - radius));
    y0 = Math.min(y0, Math.floor(cy - radius));
    x1 = Math.max(x1, Math.ceil(cx + radius) + 1);
    y1 = Math.max(y1, Math.ceil(cy + radius) + 1);
  }
  const bw = Math.max(0, x1 - x0),
    bh = Math.max(0, y1 - y0);
  const mask = new Uint8Array(bw * bh);
  const r2 = radius * radius;
  for (const [cx, cy] of centers) {
    for (let iy = Math.floor(cy - radius); iy < Math.ceil(cy + radius) + 1; iy++) {
      const dy = iy + 0.5 - cy;
      for (let ix = Math.floor(cx - radius); ix < Math.ceil(cx + radius) + 1; ix++) {
        const dx = ix + 0.5 - cx;
        if (dx * dx + dy * dy <= r2) mask[(iy - y0) * bw + (ix - x0)] = 1;
      }
    }
  }
  return { bx: x0, by: y0, bw, bh, mask };
}

/** @deprecated One host serves every canvas tool: use {@link CanvasToolHost}. The
 *  brush reads only the readback's coordinate frame, not its pixel values. */
export type BrushToolHost = CanvasToolHost;

/**
 * QuPath-style brush tool. Painting a stroke unions a disc of the configured
 * size into the active region as the cursor drags; holding <kbd>Shift</kbd>
 * subtracts instead (eraser brush), matching the wand's modifier. The stroke is
 * accumulated as a bbox-relative mask (exactly like {@link WandToolService}),
 * then the union boundary is traced back into a polygon Region.
 *
 * A stroke that starts inside a *selected* region extends it (adopt), and folds
 * in the regions it grows into (merge-on-touch). Any other stroke is a new region
 * of its own, even one started on an unselected region: it may overlap others
 * and crosses them without merging (sci-image-visualizer#148). The region being
 * painted stays active until the tool is switched, so the next stroke started
 * inside it continues it. Shift-erase works on any region under the pointer. A
 * class brush ({@link BrushOptions.label}, micro-sam's scribbles) keeps the earlier
 * rule: it extends a same-class region it starts on, selected or not, and merges
 * every same-class region it reaches.
 *
 * No pixel sampling. The overlay draws the brush's diameter around the pointer
 * (a red circle), and captures the pointer.
 *
 * Lifecycle mirrors the wand: a plain class, one instance per backend's
 * `CanvasToolManager`, armed with `activate(host, options)` / `deactivate()`.
 *
 * Holes / donuts (jit-ui#85): brushing a ring that encloses an unpainted area
 * keeps the enclosed hole — the contour tracer (`geometry/contour`) traces interior
 * rings into {@link Polygon.holes}, which adopt/merge preserve (the re-rasterize
 * punches the holes back out). The OpenSeadragon overlay renders them with
 * even-odd fill and GeoJSON round-trips them as extra Polygon rings. The Plotly
 * (Heatmap) backend currently renders the filled exterior only.
 */
export class BrushTool implements ICanvasTool<BrushOptions> {
  readonly id = 'brush';
  private host!: CanvasToolHost;
  private readonly overlay = new ToolOverlayCanvas();

  /**
   * Accumulated brush region (bbox-relative mask), shared logic with the wand.
   * Persists across mouseup so a subsequent stroke extends the *same* region
   * until the user switches tool — matching QuPath, and the wand.
   */
  private readonly editor = new MaskStrokeEditor();
  /** Previous cursor position (matrix coords) within the current drag, so fast
   *  drags paint a continuous stroke rather than disconnected dabs. */
  private lastMatrix: { x: number; y: number } | null = null;
  private dragging = false;
  private size = DEFAULT_BRUSH_SIZE;
  /** Whether the stroke extends a selected region it started in (so it merges what it touches),
   *  rather than being a new region of its own. */
  private extendsRegion = false;
  /** The pointer on the overlay (local CSS px), for the size circle; null when it is off it. */
  private cursor: { x: number; y: number } | null = null;
  /** The class being painted ({@link BrushOptions.label} / `color`); null = plain brush. */
  private paintClass: { label?: string; color?: string } | null = null;

  /** Makes each drag one undo step, however long the user pauses (RT-12). */
  private readonly gesture: UndoGesture;

  /** @param gestureTarget the region store, so each drag is one undo step. */
  constructor(gestureTarget?: UndoGestureTarget | null) {
    this.gesture = new UndoGesture(gestureTarget);
  }

  // ── ICanvasTool ─────────────────────────────────────────────────────

  /** Arm the brush on `host`. Arming sets the class in full: no label/color
   *  means the plain brush; a missing size keeps the previous one. */
  activate(host: CanvasToolHost, options: BrushOptions = {}) {
    this.host = host;
    this.setOptions({ label: undefined, color: undefined, ...options });
    this.createOverlay();
  }

  /** Disarm: remove the overlay, drop the active region and the class. */
  deactivate() {
    this.overlay.detach();
    this.resetStroke();
    this.paintClass = null;
    this.cursor = null;
  }

  /** Drop the active brush region so the next stroke starts a new one. */
  reset() {
    this.resetStroke();
  }

  /**
   * Update size and/or class while armed. The class changes only when `label`
   * or `color` is passed (as a key, even `undefined`), so a size-only update
   * keeps it. Switching class drops the active region, so the next stroke
   * starts a region of the new class.
   */
  setOptions(options: BrushOptions = {}) {
    if (options.size != null) this.setSize(options.size);
    if (!('label' in options) && !('color' in options)) return;
    const next =
      options.label != null || options.color != null ? { label: options.label, color: options.color } : null;
    if (next?.label !== this.paintClass?.label || next?.color !== this.paintClass?.color) {
      this.resetStroke();
    }
    this.paintClass = next;
  }

  /** Live-update the brush size (matrix-pixel diameter). */
  setSize(size: number) {
    if (!Number.isFinite(size) || size <= 0) return;
    this.size = size;
    this.drawCursor();
  }

  // ── Overlay lifecycle ───────────────────────────────────────────────

  private createOverlay() {
    const container = this.host.getOverlayContainer();
    if (!container) return;
    this.overlay.attach(container, {
      down: (e) => this.onPointerDown(e),
      move: (e) => this.onPointerMove(e),
      up: () => this.onPointerUp(),
      leave: () => this.hideCursor(),
      resize: () => this.drawCursor(), // a resize clears the canvas
    });
  }

  /** The brush's diameter as a red circle around the pointer (#148). */
  private drawCursor() {
    if (!this.host || !this.overlay.attached) return;
    const transform = this.host.getCoordinateTransform();
    const ready = this.cursor && transform.isReady();
    // The size is in matrix (readback) pixels: to data, then to screen.
    const rx = ready ? MatrixFrame.from(this.host.getCachedImageData() ?? { ratios: [1] }).rx : 0;
    const screenRadius = ready ? transform.dataLengthToScreen((this.size / 2) * rx) : 0;
    drawRadiusCursor(this.overlay, this.cursor, screenRadius);
  }

  private moveCursor(e: PointerEvent) {
    this.cursor = this.overlay.attached ? this.overlay.toLocal(e) : null;
    this.drawCursor();
  }

  private hideCursor() {
    this.cursor = null;
    this.drawCursor();
  }

  private onPointerDown(e: PointerEvent) {
    this.moveCursor(e);
    this.dragging = true;
    this.gesture.begin();
    this.lastMatrix = null; // first stamp of this drag is a single dab
    this.applyAtClient(e, true);
  }

  private onPointerMove(e: PointerEvent) {
    this.moveCursor(e);
    if (!this.dragging) return;
    if ((e.buttons & 1) === 0) {
      this.dragging = false;
      this.gesture.end();
      return;
    }
    this.applyAtClient(e, false);
  }

  private onPointerUp() {
    // Stop accumulating from this drag, but keep the region alive so the next
    // mousedown extends it. Clear lastMatrix so the next drag starts a dab.
    this.dragging = false;
    this.gesture.end();
    this.lastMatrix = null;
  }

  private resetStroke() {
    this.editor.reset();
    this.lastMatrix = null;
    this.dragging = false;
    this.gesture.end();
  }

  // ── Per-tick stroke logic ───────────────────────────────────────────

  /**
   * Paint (or erase) a disc — or a swept line of discs since the previous
   * tick — into the active region's accumulator mask, re-trace the boundary,
   * and commit the updated Region. Shift = erase.
   */
  private applyAtClient(e: PointerEvent, isStart: boolean) {
    if (!this.overlay.attached) return;
    const editor = this.editor;
    const tick = editor.beginTick(this.host, e);
    if (!tick) return;
    const { cached, regions, frame, mx: matrixX, my: matrixY } = tick;

    const erase = e.shiftKey;
    const radius = Math.max(0.5, this.size / 2);

    // Start of a fresh drag that isn't inside the current accumulator: drop the
    // old stroke so a brand-new region starts here (mirrors the wand).
    if (isStart && !erase && editor.stroke && !editor.contains(matrixX, matrixY)) {
      editor.reset();
    }

    // With no active region, a paint stroke extends the region under the cursor only when
    // that region is selected; on any other region it starts a new one that may overlap it
    // (#148). Erasing (Shift) works on whichever region is under the cursor. Painting a class
    // (micro-sam scribbles) treats a class's strokes as one, like micro-sam's labels layer: it
    // extends a scribble of its class it starts on, selected or not.
    const accept = (r: Region) => this.paintsInto(r);
    const classBrush = this.paintClass?.label != null;
    if (!editor.stroke) {
      const selected = new Set(this.host.getSelectedRegionIds?.() ?? []);
      const adopt = erase || classBrush ? accept : (r: Region) => accept(r) && r.id != null && selected.has(r.id);
      this.extendsRegion = editor.adoptAt(regions, matrixX, matrixY, frame, cached, adopt);
    }

    // Erasing requires an existing region — shift on empty space is a no-op.
    if (erase && !editor.stroke) {
      this.lastMatrix = { x: matrixX, y: matrixY };
      return;
    }

    // Stamp the disc, sweeping from the previous point for a continuous stroke.
    const centers: Array<[number, number]> = [];
    if (isStart || !this.lastMatrix) {
      centers.push([matrixX, matrixY]);
    } else {
      const dx = matrixX - this.lastMatrix.x;
      const dy = matrixY - this.lastMatrix.y;
      const dist = Math.hypot(dx, dy);
      const step = Math.max(1, radius / 2);
      const n = Math.max(1, Math.ceil(dist / step));
      for (let i = 1; i <= n; i++) {
        const t = i / n;
        centers.push([this.lastMatrix.x + dx * t, this.lastMatrix.y + dy * t]);
      }
    }
    for (const [cx, cy] of centers) this.stampDisc(cx, cy, radius, erase, cached);
    this.lastMatrix = { x: matrixX, y: matrixY };

    if (!editor.stroke) return;

    // Extending a region: growing into another shape folds it in (merge-on-touch). A new
    // region (no region was active) is its own: it crosses others untouched (#148).
    // Only what this tick painted is tested, so a region that already overlapped the extended
    // one, but that the stroke doesn't paint over, is kept as it is. A class brush folds in every
    // scribble of its class the stroke reaches, as before #148.
    if (!erase && classBrush) editor.mergeTouching(regions, frame, cached, accept);
    else if (!erase && this.extendsRegion)
      editor.mergeTouching(regions, frame, cached, accept, discsMask(centers, radius));

    // Every connected piece is committed: an erase that cuts through the region
    // splits it in two and both survive (the larger keeps the region identity),
    // and enclosed unpainted areas stay holes (jit-ui#85).
    const paint = this.paintClass;
    editor.commit(regions, frame, this.host, {
      extent: this.host.getDrawExtent?.() ?? null,
      erase,
      defaultLabel: paint?.label ?? 'Region',
      // An explicit class colour must survive a preset (re)apply, like a colour
      // picked in the region editor (jit-ui#70).
      editPatch: paint?.color != null ? { color: paint.color, colorOverridden: true } : undefined,
      newRegion: (bounds) => {
        const region = new Region();
        region.bounds = bounds;
        region.color = paint?.color ?? this.host.getShapeColor();
        if (paint?.color != null) region.colorOverridden = true;
        // Default class/annotation name, matching the overlay-drawn regions and the
        // wand so a brush region isn't left unlabeled.
        region.label = paint?.label ?? 'Region';
        return region;
      },
    });
  }

  /**
   * OR (add) or AND-NOT (erase) a filled disc of `radius` matrix-pixels centred
   * at (cx, cy) into the accumulator, growing its bbox (clipped to the
   * readback) to fit when adding.
   */
  private stampDisc(cx: number, cy: number, radius: number, erase: boolean, cached: CachedImageData) {
    const px0 = Math.floor(cx - radius);
    const py0 = Math.floor(cy - radius);
    const px1 = Math.ceil(cx + radius) + 1;
    const py1 = Math.ceil(cy + radius) + 1;

    if (!erase) {
      const ok = this.editor.ensureCovers(
        Math.max(0, px0),
        Math.max(0, py0),
        Math.min(cached.width, px1),
        Math.min(cached.height, py1),
      );
      if (!ok) return;
    }
    const s = this.editor.stroke;
    if (!s) return; // erasing with no active region

    const r2 = radius * radius;
    const iy0 = Math.max(s.by, py0);
    const iy1 = Math.min(s.by + s.bh, py1);
    const ix0 = Math.max(s.bx, px0);
    const ix1 = Math.min(s.bx + s.bw, px1);
    for (let iy = iy0; iy < iy1; iy++) {
      const dy = iy + 0.5 - cy;
      const row = (iy - s.by) * s.bw;
      for (let ix = ix0; ix < ix1; ix++) {
        const dx = ix + 0.5 - cx;
        if (dx * dx + dy * dy > r2) continue;
        s.mask[row + (ix - s.bx)] = erase ? 0 : 1;
      }
    }
  }

  /** Whether the stroke may adopt or merge `region`: always for the plain brush,
   *  otherwise only a region of the class being painted. */
  private paintsInto(region: Region): boolean {
    const label = this.paintClass?.label;
    return label == null || region?.label === label;
  }
}
