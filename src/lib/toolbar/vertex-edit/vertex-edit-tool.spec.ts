import { VertexEditMode, VertexEditTarget, VertexEditTool } from './vertex-edit-tool';
import { Polygon, Rectangle, Region } from '../../models/region';
import { makePolygon } from '../../models/polygon-factory';
import { ICoordinateTransform } from '../../contracts/coordinate-transform.contract';
import { CanvasToolHost } from '../tool-kit/canvas-tool';

/** Client pixels are data coordinates (jsdom lays the overlay canvas at 0,0). */
const identity: ICoordinateTransform = {
  clientToData: (x, y) => ({ x, y }),
  dataToClient: (x, y) => ({ x, y }),
  dataLengthToScreen: (l) => l,
  isReady: () => true,
};

function square(id: number, holes?: number[][][]): Region {
  const r = new Region();
  r.id = id;
  r.label = 'Region';
  r.bounds = makePolygon([0, 100, 100, 0], [0, 0, 100, 100], { closed: true, holes });
  return r;
}

describe('VertexEditTool (Plotly polygon / add vertex / delete vertex)', () => {
  let container: HTMLDivElement;
  let regions: Region[];
  let selected: number[];
  let target: jest.Mocked<VertexEditTarget>;
  let tool: VertexEditTool;

  const arm = (mode: VertexEditMode) => {
    tool = new VertexEditTool(mode, target);
    tool.activate({
      getOverlayContainer: () => container,
      getCoordinateTransform: () => identity,
      getFileName: () => 'img01.png',
    } as unknown as CanvasToolHost);
  };
  let clock = 0;
  /** A press at (x, y); `gapMs` after the previous one (default: far apart in time). */
  const click = (x: number, y: number, gapMs = 1000) => {
    clock += gapMs;
    const canvas = container.querySelector('canvas') as HTMLCanvasElement;
    const e = new MouseEvent('pointerdown', { clientX: x, clientY: y, button: 0 });
    Object.defineProperty(e, 'timeStamp', { value: clock });
    canvas.dispatchEvent(e);
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    regions = [square(1)];
    selected = [0];
    target = {
      getRegions: jest.fn(() => regions),
      getSelectedShapeIndices: jest.fn(() => selected),
      getShapeColor: jest.fn(() => '#00ffff'),
      addDrawnRegion: jest.fn((_region: Region) => [2]),
      addVertex: jest.fn(),
      addHoleVertex: jest.fn(),
      deleteVertex: jest.fn(),
      deleteHoleVertex: jest.fn(),
    };
  });

  afterEach(() => {
    tool.deactivate();
    container.remove();
  });

  describe('drawpolygon', () => {
    beforeEach(() => arm('drawpolygon'));

    it('places a vertex per click and closes on the first vertex', () => {
      click(10, 10);
      click(60, 10);
      click(60, 60);
      expect(target.addDrawnRegion).not.toHaveBeenCalled();
      click(12, 11); // within the tolerance of the first vertex
      expect(target.addDrawnRegion).toHaveBeenCalledTimes(1);
      const region = target.addDrawnRegion.mock.calls[0][0];
      const b = region.bounds as Polygon;
      expect(b).toBeInstanceOf(Polygon);
      expect(b.closed).not.toBe(false);
      expect(b.xpoints).toEqual([10, 60, 60]);
      expect(b.ypoints).toEqual([10, 10, 60]);
      expect(region.label).toBe('Region');
      expect(region.color).toBe('#00ffff');
      expect(region.filename).toBe('img01.png');
    });

    it('closes on a double-click', () => {
      click(10, 10);
      click(60, 10);
      click(60, 60);
      click(30, 80);
      click(30, 80, 100);
      expect(target.addDrawnRegion).toHaveBeenCalledTimes(1);
      expect((target.addDrawnRegion.mock.calls[0][0].bounds as Polygon).xpoints).toEqual([10, 60, 60, 30]);
    });

    it('does not close with fewer than three vertices', () => {
      click(10, 10);
      click(60, 10);
      click(10, 10);
      expect(target.addDrawnRegion).not.toHaveBeenCalled();
    });

    it('drops the polygon in progress on reset (undo, image switch)', () => {
      click(10, 10);
      click(60, 10);
      click(60, 60);
      tool.reset();
      click(10, 10);
      expect(target.addDrawnRegion).not.toHaveBeenCalled();
    });
  });

  describe('addpoint', () => {
    beforeEach(() => arm('addpoint'));

    it("inserts a vertex on the selected polygon's edge, projected onto it", () => {
      click(50, 3); // near the top edge (0,0)-(100,0)
      expect(target.addVertex).toHaveBeenCalledWith(1, 0, 50, 0);
    });

    it('inserts on a hole ring', () => {
      regions = [
        square(1, [
          [
            [40, 40],
            [60, 40],
            [60, 60],
            [40, 60],
          ],
        ]),
      ];
      click(50, 41);
      expect(target.addHoleVertex).toHaveBeenCalledWith(1, 0, 0, 50, 40);
      expect(target.addVertex).not.toHaveBeenCalled();
    });

    it('ignores a click far from every edge, or with nothing selected', () => {
      click(50, 50);
      selected = [];
      click(50, 2);
      expect(target.addVertex).not.toHaveBeenCalled();
    });

    it('ignores a rectangle', () => {
      const r = new Region();
      r.id = 3;
      const rect = new Rectangle();
      Object.assign(rect, { x: 0, y: 0, width: 100, height: 100 });
      r.bounds = rect;
      regions = [r];
      click(50, 1);
      expect(target.addVertex).not.toHaveBeenCalled();
    });
  });

  describe('deletepoint', () => {
    beforeEach(() => arm('deletepoint'));

    it('removes the clicked vertex of the selected polygon', () => {
      click(99, 2);
      expect(target.deleteVertex).toHaveBeenCalledWith(1, 1);
    });

    it('ignores a click away from the vertices', () => {
      click(50, 50);
      expect(target.deleteVertex).not.toHaveBeenCalled();
    });
  });
});
