import { BehaviorSubject } from 'rxjs';

import { Rectangle, Region } from '../../models/region';
import { cellposeDiameter } from './cellpose-segmenter.service';
import { CellposeToolContribution, cellAreasPx, cellDiameterPx } from './cellpose-tool.contribution';

function vizWith(regions: Region[], mppX?: number) {
  return {
    getRegions: () => regions,
    getImageMeta: () => new BehaviorSubject([{ mppX }]),
    segmentRectanglesCellpose: jest.fn().mockResolvedValue(3),
    segmentViewCellpose: jest.fn().mockResolvedValue(5),
  } as any;
}

describe('CellposeToolContribution', () => {
  const contribution = new CellposeToolContribution({} as any);

  it('segments the whole view when no rectangle is drawn, at the µm diameter', async () => {
    const viz = vizWith([], 0.25);
    expect(await contribution.run(viz, { cellDiameterUm: 10, cellDiameterPx: 30 })).toBe(5);
    expect(viz.segmentViewCellpose).toHaveBeenCalledWith({ diameterPx: 40, minAreaPx: 0, maxAreaPx: 0 });
    expect(viz.segmentRectanglesCellpose).not.toHaveBeenCalled();
  });

  it('segments the drawn rectangles when there are any, at the pixel diameter without an mpp', async () => {
    const box = new Region();
    box.bounds = Object.assign(new Rectangle(), { x: 0, y: 0, width: 10, height: 10 });
    const viz = vizWith([box]);
    expect(await contribution.run(viz, { cellDiameterUm: 10, cellDiameterPx: 25 })).toBe(3);
    expect(viz.segmentRectanglesCellpose).toHaveBeenCalledWith({ diameterPx: 25, minAreaPx: 0, maxAreaPx: 0 });
    expect(viz.segmentViewCellpose).not.toHaveBeenCalled();
  });

  it('shows with its one model, the diameter and the cell size parameters', () => {
    const ids = [
      'cellDiameterUm',
      'cellDiameterPx',
      'minCellAreaUm',
      'maxCellAreaUm',
      'minCellAreaPx',
      'maxCellAreaPx',
    ];
    expect(contribution.models().map((m) => m.id)).toEqual([contribution.defaultModelId()]);
    expect(contribution.params.map((p) => p.id)).toEqual(ids);
    expect(Object.keys(contribution.defaultParams())).toEqual(ids);
  });
});

describe('CellposeToolContribution.paramsFor', () => {
  const contribution = new CellposeToolContribution({} as any);

  it('shows the µm diameter and µm² sizes when the image has a pixel size, with its scale in the help', () => {
    const fields = contribution.paramsFor(vizWith([], 0.25));
    expect(fields.map((f) => f.id)).toEqual(['cellDiameterUm', 'minCellAreaUm', 'maxCellAreaUm']);
    expect(fields[0].tooltip).toContain('0.25 µm per pixel');
    expect(fields[0].tooltip).toContain('40 pixels');
  });

  it("shows the µm diameter from the scale bar's pixel size when the image metadata has none (#128)", async () => {
    // Spatial omics: the tissue image's /tiles/info reports 0.48 µm/px, its /metadata nothing.
    const viz = { ...vizWith([]), getMicronsPerPixel: () => 0.48 };
    const fields = contribution.paramsFor(viz);
    expect(fields.map((f) => f.id)).toEqual(['cellDiameterUm', 'minCellAreaUm', 'maxCellAreaUm']);
    expect(fields[0].tooltip).toContain('0.48 µm per pixel');
    await contribution.run(viz, { cellDiameterUm: 12, cellDiameterPx: 30 });
    expect(viz.segmentViewCellpose).toHaveBeenCalledWith({ diameterPx: 25, minAreaPx: 0, maxAreaPx: 0 });
  });

  it('shows the pixel diameter and pixel sizes when the image has none', () => {
    const fields = contribution.paramsFor(vizWith([]));
    expect(fields.map((f) => f.id)).toEqual(['cellDiameterPx', 'minCellAreaPx', 'maxCellAreaPx']);
    expect(fields[0].tooltip).toContain('reports no pixel size');
  });
});

describe('cellDiameterPx', () => {
  it('converts µm with an mpp, else uses px; 0 means as displayed', () => {
    expect(cellDiameterPx({ cellDiameterUm: 12, cellDiameterPx: 30 }, 0.5)).toBe(24);
    expect(cellDiameterPx({ cellDiameterUm: 12, cellDiameterPx: 30 }, null)).toBe(30);
    expect(cellDiameterPx({ cellDiameterUm: 0, cellDiameterPx: 30 }, 0.5)).toBeNull();
  });
});

describe('cellAreasPx', () => {
  const params = { minCellAreaUm: 20, maxCellAreaUm: 400, minCellAreaPx: 50, maxCellAreaPx: 0 };

  it('converts µm² to image pixels with an mpp', () => {
    expect(cellAreasPx(params, 0.5)).toEqual({ minAreaPx: 80, maxAreaPx: 1600 });
  });

  it('uses the pixel sizes without an mpp, and reads blank or negative values as none', () => {
    expect(cellAreasPx(params, null)).toEqual({ minAreaPx: 50, maxAreaPx: 0 });
    expect(cellAreasPx({ minCellAreaUm: -3 }, 0.5)).toEqual({ minAreaPx: 0, maxAreaPx: 0 });
  });
});

describe('cellposeDiameter', () => {
  it('omits a missing or ~30-px diameter', () => {
    expect(cellposeDiameter(undefined, 100, 100)).toBeUndefined();
    expect(cellposeDiameter(30.5, 100, 100)).toBeUndefined();
    expect(cellposeDiameter(15, 100, 100)).toBe(15);
  });

  it('raises a diameter that would upscale past 4096²', () => {
    // 2048² at a 10-px diameter would be 6144²: raised to 15 px (4096²).
    expect(cellposeDiameter(10, 2048, 2048)).toBeCloseTo(15);
  });
});
