import type { CanvasToolId } from '../../contracts/display-types';
import { Polygon, Region } from '../../models/region';
import { makePolygon } from '../../models/polygon-factory';
import { hitHandle, nearestEdge, ringOf, ToScreen } from '../../region-overlay/region-geometry';
import { EDIT_TOL_PX } from '../../region-overlay/region-hit-test';
import { CanvasToolHost, ICanvasTool } from '../tool-kit/canvas-tool';
import { ToolOverlayCanvas } from '../tool-kit/tool-overlay';

/** The region-store calls the vertex tools make: the same ones the OpenSeadragon and
 *  napari-js overlays make for these modes, so every view edits regions alike (and
 *  each edit is one undo step). */
export interface VertexEditTarget {
  getRegions(): Region[];
  getSelectedShapeIndices(): number[];
  getShapeColor(): string;
  addRegion(region: Region): number;
  addVertex(id: number, segIndex: number, x: number, y: number): void;
  addHoleVertex(id: number, holeIndex: number, segIndex: number, x: number, y: number): void;
  deleteVertex(id: number, index: number): void;
  deleteHoleVertex(id: number, holeIndex: number, index: number): void;
}

/** The modes this tool serves. */
export type VertexEditMode = Extract<CanvasToolId, 'drawpolygon' | 'addpoint' | 'deletepoint'>;

/** Two presses this close in time (ms) and place are a double-click. */
const DOUBLE_CLICK_MS = 350;

/**
 * Polygon, Add a vertex and Delete a vertex as an on-canvas tool, for the backends whose
 * region overlay has no vertex editing of its own (Plotly: Heatmap, Contour). One
 * instance per mode:
 *
 * - `drawpolygon`: each click places a vertex; a click on the first vertex (with at
 *   least 3 placed) or a double-click closes and commits the polygon. The polygon in
 *   progress is drawn on the overlay, rubber-banded to the cursor.
 * - `addpoint`: a click near an edge of the selected polygon (exterior or a hole)
 *   inserts a vertex there.
 * - `deletepoint`: a click on a vertex of the selected polygon removes it.
 *
 * Hit tests run in screen pixels with the overlays' tolerance ({@link EDIT_TOL_PX}).
 */
export class VertexEditTool implements ICanvasTool {
  private host!: CanvasToolHost;
  private readonly overlay = new ToolOverlayCanvas();
  /** The polygon in progress, in data coordinates. */
  private points: Array<[number, number]> = [];
  /** The cursor, in overlay pixels, for the rubber band. */
  private cursor: { x: number; y: number } | null = null;
  private lastDown: { t: number; x: number; y: number } | null = null;

  constructor(
    readonly id: VertexEditMode,
    private readonly target: VertexEditTarget,
  ) {}

  activate(host: CanvasToolHost): void {
    this.host = host;
    const container = host.getOverlayContainer();
    if (!container) return;
    this.overlay.attach(
      container,
      {
        down: (e) => this.onDown(e),
        move: (e) => this.onMove(e),
        resize: () => this.draw(),
      },
      this.id === 'drawpolygon' ? 'crosshair' : 'pointer',
    );
  }

  deactivate(): void {
    this.overlay.detach();
    this.reset();
  }

  /** Drop the polygon in progress (undo/redo, image switch). */
  reset(): void {
    this.points = [];
    this.cursor = null;
    this.lastDown = null;
    this.draw();
  }

  // ── Coordinates ─────────────────────────────────────────────────────

  /** Data -> overlay pixels, or null while the viewport can't convert. */
  private toScreen(): ToScreen | null {
    const t = this.host.getCoordinateTransform();
    if (!t.isReady() || !t.dataToClient) return null;
    const toClient = t.dataToClient.bind(t);
    return (x, y) => {
      const c = toClient(x, y);
      const l = this.overlay.toLocal({ clientX: c.x, clientY: c.y });
      return [l.x, l.y];
    };
  }

  private toData(e: PointerEvent): { x: number; y: number } | null {
    const t = this.host.getCoordinateTransform();
    if (!t.isReady()) return null;
    const p = t.clientToData(e.clientX, e.clientY);
    return Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
  }

  /** The selected polygon (the last one selected), or null. */
  private selectedPolygon(): { region: Region; bounds: Polygon } | null {
    const regions = this.target.getRegions();
    const indices = this.target.getSelectedShapeIndices();
    const region = regions[indices[indices.length - 1]];
    if (!region || region.kind === 'profile' || !(region.bounds instanceof Polygon)) return null;
    return { region, bounds: region.bounds };
  }

  // ── Pointer ─────────────────────────────────────────────────────────

  private onDown(e: PointerEvent): void {
    const data = this.toData(e);
    const toScreen = this.toScreen();
    if (!data || !toScreen) return;
    const local = this.overlay.toLocal(e);
    if (this.id === 'drawpolygon') this.placeVertex(data, local, toScreen, e.timeStamp);
    else if (this.id === 'addpoint') this.addVertex(local, toScreen);
    else this.deleteVertex(local, toScreen);
  }

  private onMove(e: PointerEvent): void {
    if (this.id !== 'drawpolygon' || this.points.length === 0) return;
    this.cursor = this.overlay.toLocal(e);
    this.draw();
  }

  /** drawpolygon: place a vertex, or close the polygon on its first vertex / a double-click. */
  private placeVertex(
    data: { x: number; y: number },
    local: { x: number; y: number },
    toScreen: ToScreen,
    time: number,
  ): void {
    const last = this.lastDown;
    this.lastDown = { t: time, x: local.x, y: local.y };
    const double =
      !!last && time - last.t <= DOUBLE_CLICK_MS && Math.hypot(local.x - last.x, local.y - last.y) <= EDIT_TOL_PX;
    if (double && this.points.length >= 3) {
      // The double-click's first press already placed a vertex here: close on it.
      this.commit();
      return;
    }
    if (this.points.length >= 3) {
      const [fx, fy] = toScreen(this.points[0][0], this.points[0][1]);
      if (Math.hypot(local.x - fx, local.y - fy) <= EDIT_TOL_PX) {
        this.commit();
        return;
      }
    }
    this.points.push([data.x, data.y]);
    this.cursor = local;
    this.draw();
  }

  private commit(): void {
    const pts = this.points;
    this.reset();
    if (pts.length < 3) return;
    const region = new Region();
    region.bounds = makePolygon(
      pts.map((p) => p[0]),
      pts.map((p) => p[1]),
      { closed: true },
    );
    region.color = this.target.getShapeColor();
    region.label = 'Region';
    region.filename = this.host.getFileName();
    this.target.addRegion(region);
  }

  /** addpoint: insert a vertex on the selected polygon's edge nearest the click. */
  private addVertex(local: { x: number; y: number }, toScreen: ToScreen): void {
    const sel = this.selectedPolygon();
    if (!sel) return;
    const edge = nearestEdge(sel.region, local.x, local.y, toScreen);
    if (!edge || edge.dist > EDIT_TOL_PX) return;
    // Put the vertex on the edge itself: the click's projection onto the segment.
    const { xs, ys } = ringOf(sel.bounds, edge.ring);
    const j = (edge.segIndex + 1) % xs.length;
    const a = toScreen(xs[edge.segIndex], ys[edge.segIndex]);
    const b = toScreen(xs[j], ys[j]);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, ((local.x - a[0]) * dx + (local.y - a[1]) * dy) / len2)) : 0;
    const x = xs[edge.segIndex] + t * (xs[j] - xs[edge.segIndex]);
    const y = ys[edge.segIndex] + t * (ys[j] - ys[edge.segIndex]);
    if (edge.ring < 0) this.target.addVertex(sel.region.id, edge.segIndex, x, y);
    else this.target.addHoleVertex(sel.region.id, edge.ring, edge.segIndex, x, y);
  }

  /** deletepoint: remove the selected polygon's vertex under the click. */
  private deleteVertex(local: { x: number; y: number }, toScreen: ToScreen): void {
    const sel = this.selectedPolygon();
    if (!sel) return;
    const hit = hitHandle(sel.region, local.x, local.y, toScreen, EDIT_TOL_PX, { bezier: false });
    if (hit?.kind !== 'vertex') return;
    if (hit.ring < 0) this.target.deleteVertex(sel.region.id, hit.index);
    else this.target.deleteHoleVertex(sel.region.id, hit.ring, hit.index);
  }

  // ── Preview ─────────────────────────────────────────────────────────

  /** The polygon in progress: its edges, a dashed rubber band to the cursor, its vertices. */
  private draw(): void {
    const ctx = this.overlay.context();
    if (!ctx) return;
    ctx.clearRect(0, 0, this.overlay.cssWidth, this.overlay.cssHeight);
    if (this.points.length === 0) return;
    const toScreen = this.toScreen();
    if (!toScreen) return;
    const pts = this.points.map(([x, y]) => toScreen(x, y));
    ctx.save();
    ctx.strokeStyle = this.target.getShapeColor() || '#00ffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
    if (this.cursor) {
      const [lx, ly] = pts[pts.length - 1];
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      ctx.lineTo(this.cursor.x, this.cursor.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const onFirst =
      !!this.cursor &&
      pts.length >= 3 &&
      Math.hypot(this.cursor.x - pts[0][0], this.cursor.y - pts[0][1]) <= EDIT_TOL_PX;
    pts.forEach(([x, y], i) => {
      ctx.beginPath();
      ctx.arc(x, y, i === 0 && onFirst ? 6 : 3.5, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 && onFirst ? '#ffffff' : ctx.strokeStyle;
      ctx.fill();
      ctx.stroke();
    });
    ctx.restore();
  }
}
