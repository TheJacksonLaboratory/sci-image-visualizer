/**
 * Publication-critical types that were `any` on the public contracts
 * (refactoring plan, Step 6). Deliberately permissive — every field optional —
 * so existing hosts (which pass PrimeNG `TreeNode`s and plain option objects)
 * keep compiling unchanged while consumers finally get named shapes.
 */

/** A colormap value as Plotly understands it: a built-in scale name (e.g.
 *  'Viridis') or an inline array of `[stop, color]` pairs. */
export type ColormapValue = string | Array<[number, string]>;

/** One node of the colormap selector tree (structurally compatible with the
 *  PrimeNG `TreeNode`s the host passes): group nodes carry `children`, leaf
 *  nodes carry the scale in `data.value` (+ a preview image in `data.src`). */
export interface ColormapNode {
  label?: string;
  data?: { value?: ColormapValue; src?: string };
  children?: ColormapNode[];
}

/** Magic-wand pixel-comparison space. */
export type WandType = 'GRAY' | 'RGB' | 'LAB_DISTANCE';

/** Options for the magic-wand tool (QuPath-style). */
export interface IWandOptions {
  type?: WandType;
  /** Gaussian sigma applied to the patch before thresholding. */
  sigma?: number;
  /** Higher = stricter (smaller selection) for GRAY/RGB; higher = looser for
   *  LAB_DISTANCE — matches QuPath. */
  sensitivity?: number;
  /** Square patch size in pixels (must be odd). */
  patchSize?: number;
  /** When true, skip blur/threshold and flood-fill at exact-match
   *  (Cmd/Ctrl-click in QuPath). */
  simpleMode?: boolean;
}

/** Options for the brush region tool (QuPath-style). */
export interface IBrushOptions {
  /** Brush diameter in matrix (image) pixels. */
  size?: number;
  /**
   * Paint as one class: new regions take this label, and a stroke only extends
   * or merges regions with the same label. Unset = the plain brush (label
   * `'Region'`, extends any region). `setBrushMode(true, …)` sets the class in
   * full; `setBrushOptions` changes it only when `label` or `color` is passed,
   * so a size-only update keeps it.
   */
  label?: string;
  /** Colour for the painted regions instead of the shape colour. Kept against preset re-apply. */
  color?: string;
}

/** Options for the vertex eraser. */
export interface IVertexEraserOptions {
  /** Eraser radius in matrix (image) pixels. */
  radius?: number;
}

/**
 * The on-canvas tools `IToolController.setActiveTool` arms: magic wand, brush,
 * vertex eraser, box zoom and SAM point prompts. Any other id (a region draw
 * mode such as `'drawrect'`, `'pan'`) arms none of them.
 */
export type CanvasToolId =
  | 'wand'
  | 'brush'
  | 'eraseVertex'
  | 'zoomToBox'
  | 'samPoint'
  /** The vertex tools: canvas tools on Plotly only (the OpenSeadragon and napari-js
   *  region overlays handle these modes themselves). */
  | 'drawpolygon'
  | 'addpoint'
  | 'deletepoint';

/** The canvas tools every backend has. */
export const CANVAS_TOOL_IDS: readonly CanvasToolId[] = ['wand', 'brush', 'eraseVertex', 'zoomToBox', 'samPoint'];

/** The vertex tools: canvas tools on Plotly only. */
export const VERTEX_CANVAS_TOOL_IDS: readonly CanvasToolId[] = ['drawpolygon', 'addpoint', 'deletepoint'];

/** Whether `id` names an on-canvas tool. */
export function isCanvasToolId(id: string | null | undefined): id is CanvasToolId {
  return (CANVAS_TOOL_IDS as readonly string[]).includes(id as string);
}

/** Options for {@link CanvasToolId} tools: the wand's, the brush's or the eraser's. */
export type CanvasToolOptions = IWandOptions | IBrushOptions | IVertexEraserOptions;

/** What drives point colour in the spatial-omics mode: an annotation column
 *  from the dataset, or one feature (gene) vector fetched on demand. */
export interface SpatialColorBy {
  kind: 'column' | 'feature';
  name: string;
}

/** Display state for the spatial-omics plot mode. Lives in `VisualizerStore`
 *  alongside the colormap/channel state so the renderer reacts to edits the
 *  same way it does for an image. */
/**
 * How the spatial 3D view's individual cells stand (a 3D segmentation's cells, each its own
 * surface): how many are shown, whether some are left out (the cap, or not built yet), whether
 * they are being built.
 */
export interface Cells3dStatus {
  shown: number;
  capped: boolean;
  building: boolean;
}

/**
 * The transcripts of what is selected, by gene (the spatial dialog's "Transcripts in selection"):
 * in spatial 3D those of the selected cells, or of the cells of the picked cell types, through the
 * whole volume; in the 2D view of a sliced dataset only those on the plane shown, of the selected
 * cells or inside the selected regions.
 */
export interface TranscriptsInSelection {
  /** `empty`: nothing selected (or nothing it applies to); `loading`; `ready`; `error`. */
  state: 'empty' | 'loading' | 'ready' | 'error';
  /** What the counts are of: selected cells, the cells of picked types, or drawn regions. */
  scope?: 'cells' | 'types' | 'regions';
  /** The selection, for the heading ("Cell 1234", "Cell type: Goblet", "2 regions"). */
  label?: string;
  /** The plane counted (2D, a sliced dataset): its index and how many there are. */
  plane?: { index: number; count: number } | null;
  total?: number;
  /** Distinct cells the counted transcripts lie in. */
  cells?: number;
  /** Genes by count, most first. */
  genes?: { name: string; count: number }[];
  /** The selection spans more of the section than is read: the counts are a lower bound. */
  partial?: boolean;
  /** Why the list is empty, or what failed. */
  message?: string;
}

/**
 * The observations of what is selected (the spatial dialog's "Observations in selection", in the
 * Observations section): how many, by the grouping they are coloured by (else the cell types), with
 * a few measurements' means — or, for one cell, its id, groupings and values. In spatial 3D every
 * observation of the selection; in the 2D view of a sliced dataset those on the plane shown. The
 * selection is the one {@link TranscriptsInSelection} follows.
 */
export interface ObservationsInSelection {
  /** `empty`: nothing selected (or nothing it applies to); `loading`; `ready`; `error`. */
  state: 'empty' | 'loading' | 'ready' | 'error';
  scope?: 'cells' | 'types' | 'regions';
  label?: string;
  plane?: { index: number; count: number } | null;
  total?: number;
  /** The grouping counted by, or null. */
  groupColumn?: string | null;
  /** Groups by count, most first, in their legend colours. */
  groups?: { name: string; count: number; color: string }[];
  /** Means over the selection (`mean`), or one cell's own values (text for a grouping). */
  measures?: { name: string; value: string | number; unit?: string; mean: boolean }[];
  /** The one cell's id, when one cell is selected. */
  cellId?: string;
  message?: string;
}

export interface SpatialViewState {
  /** Colour source; `null` renders every observation in one neutral colour
   *  (useful on its own — it shows where the tissue actually is). */
  colorBy: SpatialColorBy | null;
  /** Multiplier on the dataset's physical marker size. 1 = true size, which for
   *  a 55 µm Visium spot is correct but can be invisible when zoomed out. */
  pointScale: number;
  /** Alpha for points that are not muted. */
  opacity: number;
  /** Log-scale continuous values before mapping them onto the colormap. Seeded
   *  from the column's `logScaleHint` — count data needs it. */
  logScale: boolean;
  /** Percentile clip for the contrast window as `[lo, hi]` fractions, so a
   *  handful of saturated observations don't flatten the rest. */
  percentileClip: [number, number];
  /**
   * Colormap for CONTINUOUS spatial colouring — a gene, a numeric column — as a
   * {@link ColormapValue}, the same shape the display colormap carries: a scale
   * NAME for the built-ins, or an inline `[stop, colour]` array for the rest.
   * Null follows the display colormap.
   *
   * Its own setting because the display colormap belongs to the tissue image and
   * is usually a grey ramp, which is the wrong thing to read a measurement
   * through: grey over grey cannot be told apart from the anatomy. Following it
   * (with a Viridis fallback for exactly that case) is a reasonable default and a
   * poor ceiling, since which gradient reads best is a judgement about the data.
   *
   * One setting for the markers, the 2D gene map and the 3D gene map together, so
   * the field under the cells and the cells over it cannot disagree about what a
   * colour means — and the panel's own colour bar is built from it too.
   */
  continuousColormap: ColormapValue | null;
  /**
   * What the 3D scene draws. The three things in it — the reference volume, the
   * observation cloud and the cluster density volumes — occupy the same space, so
   * any two of them hide each other to some degree. These are independent because
   * the useful views are the combinations: the volumes alone to read an estimated
   * distribution, one section's cells over them to check that estimate against the
   * measurement, the anatomy alone to find a landmark.
   *
   * Visibility only — the layers stay built, so toggling one back on is immediate
   * and does not re-run a rasterisation. {@link densityVolume} is the exception and
   * genuinely gates construction, because building six volumes is not free.
   */
  showVolume: boolean;
  /**
   * The reference volume's opacity.
   *
   * Its own, not {@link opacity} (which belongs to the markers): the volume is a
   * BACKDROP, and reading the cloud or a density field through it means turning
   * the anatomy down without touching the data drawn over it. Ranges lower than
   * the markers' slider for the same reason — a faint anatomical hint is a useful
   * setting for a backdrop and a useless one for the measurement.
   */
  volumeOpacity: number;
  /** Draw the observation markers — the 3D cloud, or the 2D circles. In 2D they are drawn at
   *  every zoom, never under a couple of screen pixels, with any cell outlines over them. */
  showPoints: boolean;
  /**
   * Restrict the cloud to ONE imaged section, by index into the dataset's sampled
   * sections; null draws every section.
   *
   * The whole cloud is a stack of discs that hides whatever is drawn between them.
   * One section at a time is the view that answers "does the estimated field
   * actually follow the cells I measured" — and it is only offered for data that
   * really is sectioned (see `sampledSections`).
   */
  pointSection: number | null;
  /**
   * Draw each cluster as a translucent DENSITY volume alongside the 3D cloud.
   *
   * Serial sections hundreds of microns apart make a cloud hard to read as an
   * anatomical distribution — the eye cannot integrate discs into a shape. A
   * density field can be estimated between the imaged planes (a continuous
   * estimate, unlike individual cells, which have no correspondence to
   * interpolate along) and renders as a cloud that reads as an estimate.
   */
  densityVolume: boolean;
  /** Multiplier on the default kernel bandwidth. Above 1 is smoother and less
   *  committal; below 1 exposes the individual sections. */
  densitySmoothing: number;
  /**
   * Draw the active GENE as a continuous field under the observations (2D).
   *
   * Colouring the markers by a gene says which cells express it; it cannot say
   * where, because the eye will not integrate thousands of dots into a territory.
   * The field is an estimate — a kernel-weighted mean per cell, transparent where
   * no cell was measured — and it is drawn beneath the cells, not instead of them,
   * so the measurement stays on screen next to the interpolation.
   *
   * Ignored unless the colour source is a gene: there is nothing else to map.
   */
  geneMap: boolean;
  /**
   * Restrict the 3D gene map to ONE imaged section, by index into the dataset's
   * sampled sections; null draws every section's sheet.
   *
   * Separate from {@link pointSection} so the combinations stay open: all the
   * sheets with one section's cells over them is a useful view, and so is one
   * sheet inside the whole cloud. Ignored while {@link geneMapVolume} is set —
   * interpolating a single section along z would smear one slide through the
   * specimen's whole depth and call it an estimate.
   */
  geneMapSection: number | null;
  /**
   * Smooth the per-section gene maps along z into a continuous VOLUME (3D).
   *
   * The sheets are what was measured — one field per imaged slide, with the gaps
   * between them empty. This turns them into an estimate defined between the
   * slides, the same move the cluster density volumes make and with the same
   * caveat: a field may be interpolated between sections, individual cells may
   * not, and the result is drawn as a translucent cloud so it cannot be mistaken
   * for measurement.
   */
  geneMapVolume: boolean;
  /** Multiplier on the gene map's kernel bandwidth. */
  geneMapSmoothing: number;
  /** The gene map's own opacity. Separate from {@link opacity}, which belongs to
   *  the markers: turning the cells down to read the field underneath must not
   *  turn the field down with them. */
  geneMapOpacity: number;
  /**
   * Draw cell boundaries (for a dataset with `polygonTiles` or `polygons`).
   *
   * Outlines are level-of-detail: coarse rings when zoomed out, every vertex at the
   * finest zoom, and none at all once a cell is a few pixels wide — there the
   * observation markers already draw it as a dot.
   *
   * `null` (the default) means automatic: on for any dataset that has outlines, since a
   * segmented cell is better shown as its shape than as a circle. A boolean is the
   * user's explicit choice.
   */
  showCells: boolean | null;
  /**
   * How the spatial 3D view draws a 3D segmentation's cells (the dataset's region set): one
   * merged surface per cell type (`types`), or every cell its own surface in the Cell Color
   * (`cells`). A class can be set the other way in the Region Editor.
   */
  cells3d: 'types' | 'cells';
  /** Which boundary set (`cell`, `nucleus`, or `both` — cells as set by
   *  {@link cellDraw}, nuclei outlined over them); null takes the dataset's default. */
  cellSet: string | null;
  /**
   * What colours the cells — Xenium Explorer's "Cell Color": the active group
   * ({@link cellTypeColumn}), one gene's expression ({@link cellColorGene}), the numeric column
   * the observations are coloured by (`column`: {@link colorBy}, a measurement), the cell's
   * transcript density, one flat colour ({@link cellSingleColor}, the markers' too while
   * {@link colorBy} is null), or how the cell was segmented. The panel's "Colour by" sets it
   * with {@link colorBy}, so the markers and the cells are coloured alike.
   */
  cellColorMode: 'group' | 'gene' | 'column' | 'transcriptDensity' | 'single' | 'segmentation';
  cellColorGene: string | null;
  /** `#rrggbb` for {@link cellColorMode} `single`. */
  cellSingleColor: string;
  /**
   * Categories of {@link cellTypeColumn} switched off in the groups list: their cells are
   * not drawn, nor the transcripts inside them. Cleared when the group column changes.
   */
  hiddenGroups: string[];
  /**
   * Genes whose observations are drawn: with any set, only the observations that express
   * them (a value above 0) are drawn — the markers, the cell outlines and the transcripts
   * inside them, in 2D and in the 3D cloud — and the rest are hidden. Empty draws every
   * observation. Cleared when the dataset changes.
   */
  observationGenes: string[];
  /** Whether an observation must express any of {@link observationGenes}, or all of them. */
  observationGenesMatch: 'any' | 'all';
  /**
   * Colour (and mark) the filtered observations by their gene: each drawn observation in the
   * colour and icon of the picked gene it expresses most (relative to that gene's highest
   * value), in place of {@link colorBy}. Off, {@link colorBy} colours them as before.
   */
  observationGenesColorBy: boolean;
  /** `#rrggbb` per gene of {@link observationGenes}; a gene left out takes the palette's colour
   *  for its place in the list. */
  observationGeneColors: Record<string, string>;
  /** The icon per gene of {@link observationGenes} (2D); a gene left out is drawn as a circle. */
  observationGeneGlyphs: Record<string, TranscriptGlyphName>;
  /** Draw the tissue image (the Images section's switch). */
  showImage: boolean;
  /** Draw the regions (the Regions section's switch; off by default). Selecting from them
   *  still works while they are hidden. */
  showAnnotations: boolean;
  /** Fill the cells with their colour, outline them, or both. */
  cellDraw: 'fill' | 'outline' | 'both';
  /** Opacity of the cell fill (outlines draw opaque). */
  cellOpacity: number;
  /**
   * The categorical column that says what TYPE each cell is: it colours the cells
   * whenever nothing else is chosen, and it colours every transcript by the cell it
   * falls in. Null picks the dataset's first categorical column. Swapping between a
   * pipeline's clustering and a curated annotation is swapping this.
   */
  cellTypeColumn: string | null;
  /** Genes whose transcripts are drawn. */
  transcriptGenes: string[];
  /** Selected genes switched off with their eye toggle — kept in the list, not drawn. */
  transcriptHiddenGenes: string[];
  /** Per-gene marker colour (`#rrggbb`); genes not listed take the palette by position. */
  transcriptGeneColors: Record<string, string>;
  /**
   * Colours the user chose for groups of a categorical column (`#rrggbb`), by column name and
   * then category: they override the column's own and the palette's, wherever that grouping
   * colours anything (cells, markers, transcripts by cell type, legends, charts). Groups not
   * listed keep their colour. Cleared when the dataset changes.
   */
  groupColors: Record<string, Record<string, string>>;
  /** Named gene groups (e.g. marker genes per cell type) for the selected-genes tree. */
  transcriptGeneGroups: { name: string; genes: string[] }[];
  /**
   * Draw EVERY gene's transcripts instead of {@link transcriptGenes}: grouped into bins
   * sized by how many transcripts they hold, finer as the camera zooms in, down to one
   * marker per transcript once those fit {@link transcriptBudget}.
   */
  transcriptAllGenes: boolean;
  /**
   * Genes of "All genes" switched off with their eye toggle — its own list, so hiding a gene
   * there leaves the selection's {@link transcriptHiddenGenes} alone, and the other way round.
   * Led by `'*'` (`ALL_GENES`), it lists the genes still shown instead: `['*']` hides every
   * gene, `['*', 'KRT5']` shows KRT5 alone, without naming the thousands of others.
   */
  transcriptAllGenesHidden: string[];
  /**
   * Most transcript markers drawn at once. The level of detail is chosen to stay under it,
   * which is what keeps pan and zoom responsive however dense the data is.
   */
  transcriptBudget: number;
  /**
   * How transcripts are drawn: `circles` sized by how many transcripts each stands for,
   * `glyphs` (one icon shape per gene), or a `density` raster. Circles and glyphs are
   * level-of-detail — aggregated when zoomed out, one per transcript at the finest zoom.
   */
  transcriptMode: 'off' | 'circles' | 'glyphs' | 'density';
  /** Colour transcripts by the type of the cell they fall in, by gene, or by the gene-tree
   *  cluster their gene is in (in the colour that cluster's cells have, when a cell grouping
   *  names it). */
  transcriptColorBy: 'cellType' | 'gene' | 'cluster';
  /** Glyph per gene for `glyphs` mode; genes not listed take one by position. */
  transcriptGlyphs: Record<string, TranscriptGlyphName>;
  /** Multiplier on transcript marker size. */
  transcriptScale: number;
  transcriptOpacity: number;
  /** `high` keeps only confidently decoded transcripts. */
  transcriptQuality: 'high' | 'all';
  /** Opacity of the transcript density raster. */
  densityOpacity: number;
  /** Density bin edge in observation units (µm): 10, 20, 40 or 80. */
  densityBin: number;
  /** Colour window in transcripts per unit² (µm²); null derives it from the data. */
  densityRange: [number, number] | null;
  /** Colormap for the density bins; null uses Inferno. */
  densityColormap: ColormapValue | null;
}

/** Transcript glyph names — see `TRANSCRIPT_GLYPHS` in `spatial/spatial-tiles.ts`. */
export type TranscriptGlyphName =
  'circle' | 'star' | 'triangle' | 'square' | 'diamond' | 'cross' | 'hexagon' | 'triangle-down' | 'pentagon' | 'x';

/**
 * The spatial view a dataset opens with: no colour source, points and volume shown, the
 * optional layers off. A complete state to spread partial view-state patches over.
 */
export const DEFAULT_SPATIAL_VIEW: SpatialViewState = {
  colorBy: null,
  pointScale: 1,
  opacity: 1,
  logScale: false,
  percentileClip: [0.01, 0.99],
  continuousColormap: null,
  showVolume: true,
  volumeOpacity: 0.5,
  showPoints: true,
  pointSection: null,
  densityVolume: false,
  densitySmoothing: 1,
  geneMap: false,
  geneMapSection: null,
  geneMapVolume: false,
  geneMapSmoothing: 1,
  geneMapOpacity: 0.85,
  showCells: null,
  cells3d: 'types',
  cellSet: null,
  cellDraw: 'fill',
  cellOpacity: 0.55,
  cellTypeColumn: null,
  transcriptGenes: [],
  transcriptHiddenGenes: [],
  transcriptGeneColors: {},
  groupColors: {},
  transcriptGeneGroups: [],
  transcriptAllGenes: false,
  transcriptAllGenesHidden: [],
  transcriptBudget: 100_000,
  transcriptMode: 'off',
  transcriptColorBy: 'cellType',
  transcriptGlyphs: {},
  transcriptScale: 1,
  transcriptOpacity: 0.9,
  transcriptQuality: 'high',
  densityOpacity: 0.8,
  densityBin: 10,
  densityRange: null,
  densityColormap: null,
  cellColorMode: 'group',
  cellColorGene: null,
  cellSingleColor: '#4fc3f7',
  hiddenGroups: [],
  observationGenes: [],
  observationGenesMatch: 'any',
  observationGenesColorBy: true,
  observationGeneColors: {},
  observationGeneGlyphs: {},
  showImage: true,
  showAnnotations: false,
};
