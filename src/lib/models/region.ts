import type { Datum, Font, Shape, ShapeLabel, ShapeLine, XAxisName, YAxisName } from 'plotly.js-dist-min';
import { parseSvgPath, verticesToSvgPath } from './geometry';

/**
 * One annotation region — the backend-neutral model every renderer (Plotly,
 * OpenSeadragon, napari-js), the RegionStore, the Region Editor and the
 * GeoJSON/QuPath import/export share.
 *
 * Geometry lives in {@link bounds}, in full-resolution image-pixel
 * coordinates (x right, y down) of slice {@link z}. A region with no bounds
 * (`null`/absent) is kept but draws nowhere. Regions that arrive as JSON are
 * rebuilt into class instances by {@link hydrateBounds} on their way into the
 * store, so `bounds instanceof Rectangle` etc. can be relied on downstream.
 */
export class Region {
  /** Stable, unique identity for selection and equality. Minted by the
   *  RegionStore when a region first enters it. Never derived from array
   *  index — name collisions across delete/add cycles must not break PrimeNG
   *  row selection. */
  id!: number;
  name!: string;
  bounds?: Rectangle | Polygon | MultiPolygon | null = null;
  /** profile = an intensity-profile line ROI; rendered/dragged like a region but
   *  excluded from the Regions tab and exports. Use `isProfile()` to test it —
   *  it's the canonical marker that separates intensity lines (owned by the
   *  intensity tool, sampled into the inset) from annotation regions (owned by
   *  the Region Editor). Both backends (Plotly, OSD) honour it. */
  kind?: 'profile';
  /**
   * Which automated tool produced this region, e.g. `'yolo'`. Absent on
   * anything the user drew.
   *
   * Lets a tool replace its *own* previous output on a re-run without touching
   * hand-drawn work or another tool's results — which matters while tuning
   * parameters, where every run would otherwise pile onto the last. Identity
   * comparison is not a substitute: regions may be re-minted as they pass
   * through the store, so the marker has to travel with the data.
   */
  source?: string;
  /**
   * The id of the GeoJSON feature this region was read from (the feature's `id`, else
   * `properties.id`; for a tiled region source, else its position in the file). Written back
   * as the feature's `id` on export, so a region keeps its identity through a save. A region
   * taken out of a region source for editing carries it, and the source stops drawing that
   * feature while it does.
   */
  sourceId?: string;
  /**
   * A region source feature's area (image px²) while it stands in for the feature in the Region
   * Editor's table: such a row has no geometry until the feature is taken.
   */
  sourceArea?: number;
  /**
   * The feature's other GeoJSON properties (everything but the ones SIV reads and writes:
   * `classification`, `id` and the bézier fields), carried through untouched so a save keeps
   * them, e.g. an atlas structure's acronym and id.
   */
  properties?: Readonly<Record<string, unknown>>;
  color?: string; // hex string, e.g. '#RRGGBB' (the historical "[r, g, b]" note is stale)
  // class label
  label?: string;
  /** True when the user set this region's colour explicitly (Region Editor Color
   *  column). Preset colour resolution (jit-ui#70) skips overridden regions so a
   *  manual colour is not clobbered when presets are (re)applied on load/import. */
  colorOverridden?: boolean;
  filename?: string;
  /** Zero-based z-slice this region belongs to within a stack — mirrors
   *  QuPath's `geometry.plane.z` (a missing plane / default plane reads back as
   *  0). Used to place/filter ROIs per slice; 0 for a plain single-plane image
   *  or a region drawn without a slice context (jit-ui#93). */
  z = 0;
  shapeColor? = '#00FFFF';
  /** @deprecated Unused by the library; will be removed in the next minor release. */
  bytesPerPixel = 8;
  /**
   * resolution is the resolution at which the region
   * was found. In order to get it in the full image
   * coordinates it will normally be 0. However if
   * there is a mistake with the resolution it may not
   * be. We return the resolution here in order to be
   * sure what it is. The server may need to be changed
   * to ensure that results regions are always returned
   * at resolution = 0
   */
  resolution = 0;
  /** @deprecated Unused by the library; will be removed in the next minor release. */
  cropped = false;
  /** @deprecated Unused by the library; will be removed in the next minor release. */
  tileNumber = 0;
  tileCoordinates: number[] | null = null;

  /** True for intensity-profile line ROIs (the intensity tool's lines). These are
   *  NOT annotation regions: they never appear in the Region Editor and editor
   *  operations (select/save/delete) must never touch them. */
  isProfile(): boolean {
    return this.kind === 'profile';
  }

  /**
   * A debug string: the rectangle's box, or the polygon's SVG path.
   * @deprecated Unused by the library; will be removed in the next minor release.
   */
  toString() {
    if (this.bounds instanceof Rectangle) {
      return `x: ${this.bounds.x}, y: ${this.bounds.y},
              width: ${this.bounds.width}, height: ${this.bounds.height}`;
    } else if (this.bounds instanceof Polygon) {
      return verticesToSvgPath(this.bounds.xpoints, this.bounds.ypoints, this.bounds.closed !== false);
    }
    return '';
  }

  /**
   * Returns a ShapeSelection object that can be used to
   * create a shape in Plotly.
   * @param showRegionLabel
   * @return ShapeSelection
   */
  getShape(showRegionLabel: boolean = true): ShapeSelection {
    const shape = new ShapeSelection();
    shape.id = this.id;
    shape.name = this.name;
    shape.editable = true;
    shape.line = {
      color: this.color ? this.color : this.shapeColor,
      width: 3,
    };
    shape.fileName = this.filename;
    if (this.kind === 'profile') shape.kind = 'profile';
    if (showRegionLabel) {
      shape.label = {
        text: `${this.label}`,
        texttemplate: `${this.label}`,
        font: { color: this.color ? this.color : this.shapeColor },
        textposition: 'top left',
      };
    } else {
      shape.label = {};
    }
    shape.legend = this.label;

    const bnds = this.bounds;
    if (bnds != undefined) {
      if (this.isRectangle(bnds)) {
        shape.type = 'rect';
        shape.x0 = bnds.x;
        shape.y0 = bnds.y;
        shape.x1 = bnds.x + bnds.width;
        shape.y1 = bnds.y + bnds.height;
      }
      if (this.isPolygon(bnds)) {
        shape.type = 'path';
        shape.path = verticesToSvgPath(bnds.xpoints, bnds.ypoints, bnds.closed !== false);
      }
    }
    return shape;
  }

  isRectangle(bnds: any): bnds is Rectangle {
    return 'x' in bnds && 'y' in bnds && 'width' in bnds && 'height' in bnds;
  }

  isPolygon(bnds: any): bnds is Polygon {
    return 'npoints' in bnds && 'xpoints' in bnds && 'ypoints' in bnds;
  }
}

/** An axis-aligned box in image-pixel coordinates: (`x`, `y`) is the top-left
 *  (minimum) corner, `width`/`height` extend right/down. */
export class Rectangle {
  x = 0;
  y = 0;
  width = 0;
  height = 0;
}

/**
 * A polygon or open polyline in image-pixel coordinates, optionally with holes
 * and smoothed into a bézier curve.
 *
 * The vertices are stored twice and must agree: as the parallel `xpoints` /
 * `ypoints` arrays (length `npoints`; the Java/JIT wire shape) and as
 * `coordinates` `[x, y]` pairs (what GeoJSON export reads). The ring is
 * implicitly closed — the first vertex is not repeated at the end.
 */
export class Polygon {
  npoints = 0;
  xpoints: number[] = [];
  ypoints: number[] = [];
  coordinates: number[][] = [];
  /** false for open polylines; true (default) for closed polygons */
  closed = true;
  /**
   * When true the vertices are treated as bezier-spline **anchors** and the
   * region is rendered/exported as a smooth curve through them. The vertices
   * stay the editable anchors — toggling this flag is the toBezier
   * (`true`) / toPolygon (`false`), which only add/remove the curve, never move
   * the anchors. GeoJSON keeps the flattened curve as the geometry (so QuPath
   * renders it) plus the anchors + handles + flag in properties (so JIT
   * round-trips the editable bezier).
   */
  bezier = false;
  /**
   * Per-anchor cubic-bezier control-point offsets, **relative** to their anchor
   * (so they translate with it). Present only for bezier regions; initialised
   * from the Catmull-Rom construction (a smooth curve) when bezier is turned on,
   * then individually editable by dragging the handles. `handlesIn[i]` /
   * `handlesOut[i]` are `[dx, dy]` for vertex `i`.
   */
  handlesIn?: number[][];
  handlesOut?: number[][];

  /**
   * Interior rings (holes) — jit-ui#85. Each ring is a list of `[x, y]`
   * image-pixel pairs in the SAME closed-polygon convention as the exterior
   * (`coordinates`): no repeated closing point. Present only on closed polygons.
   * A point inside the exterior **and** inside any hole is OUTSIDE the region
   * (even-odd rule). Absent/empty == a solid polygon (the prior behaviour), so
   * every existing region is unaffected.
   */
  holes?: number[][][];

  /**
   * Per-hole bézier control-point offsets, parallel to {@link holes} (one entry per ring, each a
   * list of `[dx, dy]` per ring vertex, **relative** to the vertex). Present only when `bezier` is
   * on for a donut — seeded from the Catmull-Rom default and individually editable, exactly like
   * the exterior {@link handlesIn}/{@link handlesOut}. So a donut smoothed to a bézier curves its
   * holes too (jit-ui#102).
   */
  holeHandlesIn?: number[][][];
  holeHandlesOut?: number[][][];
}

/**
 * A region whose geometry is several disjoint parts — e.g. the result of merging
 * two non-touching regions, or the inverse of a blob (jit-ui#85). Each part is a
 * closed {@link Polygon} that may carry its own holes, so a MultiPolygon
 * represents "sparse bits, some with donut holes" as a single region. Maps 1:1
 * onto a GeoJSON `MultiPolygon` (and QuPath's geometry).
 *
 * A single-part MultiPolygon is equivalent to that Polygon; callers should
 * prefer a plain {@link Polygon} for one connected part.
 */
export class MultiPolygon {
  /** One or more disjoint closed polygons (each may have holes). */
  polygons: Polygon[] = [];
}

/**
 * A region's geometry as a host may supply it: a {@link Rectangle} or
 * {@link Polygon} instance, or a plain object with the same fields (e.g. parsed
 * JSON, possibly with only some of them). Image-pixel coordinates. Plain objects
 * become class instances via {@link hydrateBounds} when they enter the store;
 * {@link Region.bounds} itself is always an instance (or a {@link MultiPolygon}).
 */
export type Bounds =
  | Rectangle
  | Polygon
  | {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      npoints?: number;
      xpoints?: number[];
      ypoints?: number[];
    };

/**
 * Rebuild a plain-object `bounds` as the class instance the renderers expect
 * (jit-ui#124).
 *
 * Regions that arrive as JSON — a host's server response, a `structuredClone`,
 * anything that has been through `JSON.parse` — carry a `bounds` that has the
 * right *fields* but not the right *prototype*. The renderers disagree about
 * whether that is acceptable: `Region.getShape()` (Plotly) and the napari
 * overlay duck-type the bounds, while the OpenSeadragon overlay discriminates
 * with `bounds instanceof Rectangle`. So a JSON region drew in Heatmap mode and
 * silently vanished in Image mode. `instanceof` also gates the store's own
 * geometry de-duplication, `moveRegion`, and the GeoJSON export — a JSON region
 * is undraggable and absent from a save in *every* mode.
 *
 * Rather than duck-type ~20 call sites, the store normalizes here on the way in,
 * so everything downstream can keep relying on `instanceof`. Values that are
 * already instances are returned **by reference**, untouched: overlays and tools
 * hold onto the bounds they created and mutate them in place during a drag.
 */
export function hydrateBounds(bounds: any): Rectangle | Polygon | MultiPolygon | null | undefined {
  if (!bounds || bounds instanceof Rectangle || bounds instanceof Polygon || bounds instanceof MultiPolygon) {
    return bounds;
  }
  if (Array.isArray(bounds.polygons)) {
    const multi = new MultiPolygon();
    multi.polygons = bounds.polygons.map((part: any) => hydratePolygon(part));
    return multi;
  }
  if ('npoints' in bounds || 'xpoints' in bounds) {
    return hydratePolygon(bounds);
  }
  if ('width' in bounds && 'height' in bounds) {
    return Object.assign(new Rectangle(), bounds);
  }
  // Nothing recognisable — hand it back rather than coerce it into the wrong
  // geometry. It renders nowhere either way, but a caller can still inspect it.
  return bounds;
}

/** {@link hydrateBounds} for one polygon, deriving the fields a lean serializer
 *  omits: JIT's Java `PolygonSerializer` writes only `npoints`/`xpoints`/
 *  `ypoints`, while the GeoJSON export reads `coordinates` and the overlays read
 *  `closed`. */
function hydratePolygon(raw: any): Polygon {
  if (raw instanceof Polygon) return raw;
  const polygon: Polygon = Object.assign(new Polygon(), raw);
  polygon.xpoints = [...(raw.xpoints ?? [])];
  polygon.ypoints = [...(raw.ypoints ?? [])];
  polygon.npoints = raw.npoints ?? polygon.xpoints.length;
  polygon.coordinates = raw.coordinates ?? polygon.xpoints.map((x, i) => [x, polygon.ypoints[i]]);
  polygon.closed = raw.closed ?? true;
  return polygon;
}

/**
 * A {@link Region} projected to a Plotly layout shape (`rect` or SVG `path`),
 * carrying the region's identity, class label and file name along so it
 * round-trips through Plotly's relayout. Coordinates are the plot's data
 * coordinates, which are the region's image pixels. Built by
 * {@link Region.getShape}; {@link getRegion} converts back (only `rect` and
 * `path` shapes — anything else throws).
 */
export class ShapeSelection implements Shape {
  /** Stable, unique identity carried alongside the shape so it round-trips
   *  through Plotly's relayout untouched. Plotly preserves unknown
   *  properties on shape objects, so this survives the same way `legend`
   *  and `fileName` already do. */
  id!: number;
  name!: string;
  fillcolor!: string;
  // label takes the form
  // { text: legend, texttemplate: legend, font: { color: '#FFF000' }, textposition: 'top left' }
  // or can be an empty object {} if no label is to be shown
  label!: Partial<ShapeLabel>;
  layer!: 'below' | 'above';
  legendgroup!: string;
  legendgrouptitle!: { text: string; font?: Partial<Font> };
  legendrank!: number;
  line!: Partial<ShapeLine>;
  opacity!: number;
  path!: string;
  showlegend!: boolean;
  templateitemname!: string;
  type!: 'rect' | 'circle' | 'line' | 'path';
  visible!: boolean | 'legendonly';
  x0!: Datum;
  x1!: Datum;
  xanchor!: number | string;
  xref!: 'paper' | XAxisName;
  xsizemode!: 'scaled' | 'pixel';
  y0!: Datum;
  y1!: Datum;
  yanchor!: number | string;
  yref!: 'paper' | YAxisName;
  ysizemode!: 'scaled' | 'pixel';
  editable = true;
  // legend text for the region (used for classes) - value used in label.text and label.texttemplate
  legend!: any;
  // file name of the file for which the region was created
  fileName!: string | undefined;
  // tags an intensity-profile line ROI so it round-trips through Plotly and the
  // region store as a profile (excluded from the Regions tab + exports).
  kind?: 'profile';

  /**
   * Returns a Region object based on the shape type.
   */
  public getRegion(): Region {
    const region = new Region();
    region.id = this.id;
    region.name = this.name;
    // The region's colour lives on line.color (see Region.getShape); fillcolor
    // is only set for the active-shape highlight. Restore the class label from
    // legend too. Without these, getRegions() — which the OSD region overlay
    // renders from — returned undefined colour AND label, so OSD drew every
    // region in the default colour with no label (unlike Plotly, which renders
    // its shape array directly).
    region.color = this.line?.color ?? this.fillcolor;
    region.label = this.legend;
    if (this.kind === 'profile') region.kind = 'profile';
    if (this.type === 'rect') {
      region.bounds = new Rectangle();
      region.bounds.x = this.x0 as number;
      region.bounds.y = this.y0 as number;
      region.bounds.width = (this.x1 as number) - (this.x0 as number);
      region.bounds.height = (this.y1 as number) - (this.y0 as number);
    } else if (this.type === 'path') {
      const { xpoints, ypoints, closed } = parseSvgPath(this.path);
      region.bounds = Object.assign(new Polygon(), {
        npoints: xpoints.length,
        xpoints,
        ypoints,
        coordinates: xpoints.map((x, i) => [x, ypoints[i]]),
        closed,
      });
    } else if (this.type === 'line') {
      // Plotly's `drawline`: a straight line, kept as a two-vertex open polyline.
      const xpoints = [this.x0 as number, this.x1 as number];
      const ypoints = [this.y0 as number, this.y1 as number];
      region.bounds = Object.assign(new Polygon(), {
        npoints: 2,
        xpoints,
        ypoints,
        coordinates: xpoints.map((x, i) => [x, ypoints[i]]),
        closed: false,
      });
    } else {
      throw new Error(`Unsupported shape type: ${this.type}`);
    }
    return region;
  }
}
