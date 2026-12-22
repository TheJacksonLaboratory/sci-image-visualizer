import { Injectable } from '@angular/core';

import type {
  ToolModelOption,
  ToolParamSpec,
  ToolbarToolContribution,
} from '../../contracts/toolbar-tool.contract';
import type { IVisualizer } from '../../contracts/visualizer.contract';
import { Rectangle } from '../../models/region';
import { CellSegmentToolService } from './cell-segment-tool.service';
import { currentMicronsPerPixel } from './view-at-scale';

/** The built-in Cellpose tool's id among the toolbar tools. */
export const CELLPOSE_TOOL_ID = 'cellpose';

/** The one checkpoint: the hosted cellpose-SAM. */
const CPSAM_MODEL: ToolModelOption = {
  id: 'cpsam',
  label: 'Cellpose-SAM',
  info:
    '<b>Cellpose-SAM</b> (CPSAM, fp16)<br>Generalist cell and nucleus segmentation, ~588&nbsp;MB, ' +
    'GPU-accelerated (WebGPU). Segments best with cells about 30&nbsp;px across: set the cell ' +
    'diameter with <b>Set cell diameter…</b>.',
};

const UM_PARAM = {
  id: 'cellDiameterUm',
  label: 'Cell diameter (µm)',
  type: 'number',
  min: 0,
  max: 1000,
  step: 1,
  fractionDigits: 1,
} as const;

const PX_PARAM = {
  id: 'cellDiameterPx',
  label: 'Cell diameter (px)',
  type: 'number',
  min: 0,
  max: 2000,
  step: 1,
} as const;

/** Help for the µm field; `mpp` is the image's pixel size when known. */
function umHelp(mpp: number | null): string {
  const example = mpp
    ? `This image has ${formatMpp(mpp)} µm per pixel, so 10 µm cells are ${Math.round(10 / mpp)} pixels across.`
    : '(10 µm cells at 0.25 µm per pixel are 40 pixels across.)';
  return (
    'The typical diameter of the cells or nuclei to segment, in micrometres. Cellpose-SAM ' +
    'finds cells best when they are about 30 pixels across, so it uses this diameter and the ' +
    "image's pixel size to choose the resolution it reads the image at, whatever your zoom. " +
    example +
    ' Too large a value merges small cells or misses them; too small a value splits cells. ' +
    '0 segments the pixels as displayed.'
  );
}

const PX_HELP =
  'This image reports no pixel size, so the cell diameter is in pixels: the typical diameter ' +
  'of the cells or nuclei, in full-resolution image pixels (measure one with a line at full ' +
  'zoom). Cellpose-SAM scales the image so cells are about 30 pixels across, whatever your ' +
  'zoom. Too large a value merges small cells or misses them; too small a value splits cells. ' +
  '0 segments the pixels as displayed.';

const SIZE_HELP =
  'Cells with a smaller area are dropped (debris, fragments). 0: no minimum beyond the default for the cell diameter.';
const MAX_SIZE_HELP = 'Cells with a larger area are dropped (merged clumps, background). 0: no maximum.';

/** The cell sizes (areas), in µm² with the image's pixel size, else in image pixels. */
const SIZE_PARAMS_UM: ToolParamSpec[] = [
  {
    id: 'minCellAreaUm',
    label: 'Minimum cell size (µm²)',
    type: 'number',
    min: 0,
    step: 10,
    fractionDigits: 1,
    tooltip: SIZE_HELP,
  },
  {
    id: 'maxCellAreaUm',
    label: 'Maximum cell size (µm²)',
    type: 'number',
    min: 0,
    step: 10,
    fractionDigits: 1,
    tooltip: MAX_SIZE_HELP,
  },
];
const SIZE_PARAMS_PX: ToolParamSpec[] = [
  { id: 'minCellAreaPx', label: 'Minimum cell size (px)', type: 'number', min: 0, step: 10, tooltip: SIZE_HELP },
  {
    id: 'maxCellAreaPx',
    label: 'Maximum cell size (px)',
    type: 'number',
    min: 0,
    step: 10,
    tooltip: MAX_SIZE_HELP,
  },
];

/** Every field, for the parameter defaults and reset; the dialog shows one unit's (see paramsFor). */
const PARAMS: ToolParamSpec[] = [
  { ...UM_PARAM, tooltip: umHelp(null) },
  { ...PX_PARAM, tooltip: PX_HELP },
  ...SIZE_PARAMS_UM,
  ...SIZE_PARAMS_PX,
];

function formatMpp(mpp: number): string {
  return mpp >= 1 ? mpp.toFixed(2) : mpp.toPrecision(2);
}

/**
 * The library's own Cellpose tool, shown like a contributed tool: run, checkpoint
 * and parameters (sci-image-visualizer#97, #98).
 *
 * Run it with rectangles drawn and it segments inside each one, as before; with none
 * it segments the whole view. The cell diameter, in µm (with the image's pixel size)
 * or in pixels, sets the resolution it works at — the visualizer's zoom stays as the
 * user left it.
 */
/** Cellpose-SAM's toolbar icon, which the Cell Segmentation dialog's button shares. */
export const CELLPOSE_ICON_SRC = 'assets/plotting/cells.svg';

@Injectable({ providedIn: 'root' })
export class CellposeToolContribution implements ToolbarToolContribution {
  readonly id = CELLPOSE_TOOL_ID;
  readonly label = 'Cellpose-SAM';
  readonly icon = { src: CELLPOSE_ICON_SRC };
  readonly runTooltip = 'Segment cells with Cellpose-SAM in the displayed view, or in drawn rectangles';
  readonly modelTooltip = 'Set cell diameter';
  readonly paramsTooltip = 'Cellpose-SAM parameters (cell diameter)';
  /** The model menu is just this entry (one checkpoint): ▾ → Set cell diameter… */
  readonly paramsInModelMenu = 'Set cell diameter…';
  /** After the SAM tools, before the contributed ones (100+). */
  readonly order = 50;
  readonly params = PARAMS;

  constructor(private readonly tool: CellSegmentToolService) {}

  get progress() {
    return this.tool;
  }

  models(): ToolModelOption[] {
    return [CPSAM_MODEL];
  }

  /** The diameter and the cell sizes: µm when the image reports its pixel size (the run uses it
   *  then), else px. */
  paramsFor(viz: IVisualizer): ToolParamSpec[] {
    const mpp = currentMicronsPerPixel(viz);
    return mpp
      ? [{ ...UM_PARAM, tooltip: umHelp(mpp) }, ...SIZE_PARAMS_UM]
      : [{ ...PX_PARAM, tooltip: PX_HELP }, ...SIZE_PARAMS_PX];
  }

  defaultModelId(): string {
    return CPSAM_MODEL.id;
  }

  defaultParams(): Record<string, unknown> {
    // 10 µm: a typical nucleus. 30 px: cellpose-SAM's own scale, i.e. full resolution.
    return {
      cellDiameterUm: 10,
      cellDiameterPx: 30,
      minCellAreaUm: 0,
      maxCellAreaUm: 0,
      minCellAreaPx: 0,
      maxCellAreaPx: 0,
    };
  }

  run(viz: IVisualizer, params: Record<string, unknown>): Promise<number> {
    const mpp = currentMicronsPerPixel(viz);
    const opts = { diameterPx: cellDiameterPx(params, mpp), ...cellAreasPx(params, mpp) };
    const hasBoxes = (viz.getRegions() ?? []).some((r) => r.bounds instanceof Rectangle);
    // Both go through the visualizer, which picks the backend regions are edited on — the
    // slice pane while the volume view is split — with its own pixels, slice and tiles.
    return hasBoxes ? viz.segmentRectanglesCellpose(opts) : viz.segmentViewCellpose(opts);
  }
}

/**
 * The cell diameter in full-resolution image pixels: from µm when the image has a
 * pixel size (`mpp`, µm per pixel), else the pixel setting. Null means "as displayed".
 */
export function cellDiameterPx(params: Record<string, unknown>, mpp: number | null): number | null {
  const um = Number(params['cellDiameterUm'] ?? 0);
  const px = Number(params['cellDiameterPx'] ?? 0);
  const d = mpp && mpp > 0 ? um / mpp : px;
  return Number.isFinite(d) && d > 0 ? d : null;
}

/**
 * The minimum and maximum cell sizes (areas) in full-resolution image pixels: from µm² when the
 * image has a pixel size (`mpp`, µm per pixel), else the pixel settings. 0: none.
 */
export function cellAreasPx(
  params: Record<string, unknown>,
  mpp: number | null,
): { minAreaPx: number; maxAreaPx: number } {
  const value = (id: string) => {
    const v = Number(params[id] ?? 0);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  if (mpp && mpp > 0) {
    return { minAreaPx: value('minCellAreaUm') / (mpp * mpp), maxAreaPx: value('maxCellAreaUm') / (mpp * mpp) };
  }
  return { minAreaPx: value('minCellAreaPx'), maxAreaPx: value('maxCellAreaPx') };
}
