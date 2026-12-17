// GeoJSON across a crop, as the JIT slide-crop moves it (jit-api CropGeoJson + the carried
// files of jit-parent PR #177): a cut-out's pixel (u, v) is the source image's
// (x + u·scaleX, y + v·scaleY) — the CropOrigin.
//
//   toCutout(fc, origin, w, h)  whole image → one cut-out: u = (X − x)/scaleX, v = (Y − y)/scaleY,
//                               every feature clipped to the cut-out's bounds (points inside kept,
//                               lines and polygons clipped), properties kept as they are.
//   place(fc, origin)           one cut-out → the whole image (CropGeoJson.place): what a step found
//                               in the cut-out, in the source's coordinates.
//
// A third coordinate (z) is kept (a polygon's new corners take the z of its first position).
// `bbox` members are dropped by toCutout (the clip changes them) and placed by place.

import polygonClipping from 'polygon-clipping';

/** @typedef {{ x: number, y: number, scaleX: number, scaleY: number }} CropOrigin */

/** A GeoJSON FeatureCollection (or Feature, or bare geometry) in a cut-out's coordinates. */
export function toCutout(geojson, origin, width, height) {
  const fwd = ([X, Y, ...rest]) => [(X - origin.x) / origin.scaleX, (Y - origin.y) / origin.scaleY, ...rest];
  const box = { x0: 0, y0: 0, x1: width, y1: height };
  if (geojson?.type === 'FeatureCollection') {
    const features = [];
    for (const f of geojson.features ?? []) {
      const g = clipGeometry(mapGeometry(f?.geometry, fwd), box);
      if (g) features.push(withGeometry(f, g));
    }
    return { ...withoutBbox(geojson), features };
  }
  if (geojson?.type === 'Feature') {
    const g = clipGeometry(mapGeometry(geojson.geometry, fwd), box);
    return g ? withGeometry(geojson, g) : null;
  }
  return clipGeometry(mapGeometry(geojson, fwd), box);
}

/** A GeoJSON in a cut-out's coordinates, placed in the source image's (CropGeoJson.place). */
export function place(geojson, origin) {
  const back = ([u, v, ...rest]) => [origin.x + u * origin.scaleX, origin.y + v * origin.scaleY, ...rest];
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'properties') out[k] = v; // copied as is, like CropGeoJson
      else if (k === 'coordinates') out[k] = mapPositions(v, back);
      else if (k === 'bbox' && Array.isArray(v)) out[k] = placeBbox(v, back);
      else out[k] = walk(v);
    }
    return out;
  };
  return walk(geojson);
}

function placeBbox(b, back) {
  const half = b.length / 2;
  const lo = back(b.slice(0, half));
  const hi = back(b.slice(half));
  return [...lo, ...hi];
}

function withGeometry(feature, geometry) {
  const plane = feature.geometry?.plane;
  return { ...withoutBbox(feature), geometry: { ...geometry, ...(plane ? { plane } : {}) } };
}

/** A shallow copy without its `bbox` member (a clip changes the box). */
function withoutBbox(o) {
  const copy = { ...o };
  delete copy.bbox;
  return copy;
}

/** Positions at any depth (a Point's one, a Polygon's rings, …) through `fn`. */
function mapPositions(coords, fn) {
  if (!Array.isArray(coords)) return coords;
  if (typeof coords[0] === 'number') return fn(coords);
  return coords.map((c) => mapPositions(c, fn));
}

function mapGeometry(g, fn) {
  if (!g || typeof g !== 'object') return null;
  if (g.type === 'GeometryCollection') {
    return { ...g, geometries: (g.geometries ?? []).map((x) => mapGeometry(x, fn)).filter(Boolean) };
  }
  return { ...g, coordinates: mapPositions(g.coordinates, fn) };
}

const inside = (p, b) => p[0] >= b.x0 && p[0] <= b.x1 && p[1] >= b.y0 && p[1] <= b.y1;

/** The geometry clipped to the box, or null when nothing of it is inside. */
export function clipGeometry(g, b) {
  if (!g) return null;
  const rest = withoutBbox(g);
  switch (g.type) {
    case 'Point':
      return inside(g.coordinates, b) ? rest : null;
    case 'MultiPoint': {
      const pts = g.coordinates.filter((p) => inside(p, b));
      return pts.length ? { ...rest, coordinates: pts } : null;
    }
    case 'LineString': {
      const parts = clipLine(g.coordinates, b);
      if (!parts.length) return null;
      return parts.length === 1
        ? { ...rest, coordinates: parts[0] }
        : { ...rest, type: 'MultiLineString', coordinates: parts };
    }
    case 'MultiLineString': {
      const parts = g.coordinates.flatMap((l) => clipLine(l, b));
      return parts.length ? { ...rest, coordinates: parts } : null;
    }
    case 'Polygon': {
      const polys = clipPolygons([g.coordinates], b);
      if (!polys.length) return null;
      return polys.length === 1
        ? { ...rest, coordinates: polys[0] }
        : { ...rest, type: 'MultiPolygon', coordinates: polys };
    }
    case 'MultiPolygon': {
      const polys = clipPolygons(g.coordinates, b);
      return polys.length ? { ...rest, coordinates: polys } : null;
    }
    case 'GeometryCollection': {
      const geoms = (g.geometries ?? []).map((x) => clipGeometry(x, b)).filter(Boolean);
      return geoms.length ? { ...rest, geometries: geoms } : null;
    }
    default:
      return null;
  }
}

/**
 * Polygons (each its outer ring and holes) intersected with the box as whole polygons, as
 * the parts of them inside it: a concave polygon can split into several, a hole stays a
 * hole (or cuts the part's edge), and a box inside a hole gives nothing. Clipping each ring
 * on its own would keep the outer ring across a hole and advertise an area the polygon
 * excludes.
 */
function clipPolygons(polys, b) {
  const box = [
    [
      [b.x0, b.y0],
      [b.x1, b.y0],
      [b.x1, b.y1],
      [b.x0, b.y1],
      [b.x0, b.y0],
    ],
  ];
  const flat = polys
    .map((rings) => rings.filter((r) => r.length >= 3).map((r) => r.map((p) => [p[0], p[1]])))
    .filter((rings) => rings.length > 0);
  if (!flat.length) return [];
  let out;
  try {
    out = polygonClipping.intersection(flat, box);
  } catch {
    return []; // a polygon too degenerate to intersect: nothing of it is carried
  }
  // Keep a third coordinate: the polygon's own corners keep theirs, the new ones (on the
  // box's edges) take the z of the polygon's first position.
  const extra = new Map();
  for (const rings of polys) for (const r of rings) for (const p of r) if (p.length > 2) extra.set(`${p[0]},${p[1]}`, p.slice(2));
  if (!extra.size) return out;
  const first = polys.flat(2).find((p) => p.length > 2)?.slice(2) ?? [];
  return out.map((rings) => rings.map((r) => r.map((p) => [p[0], p[1], ...(extra.get(`${p[0]},${p[1]}`) ?? first)])));
}

/** A line clipped to the box (Liang–Barsky per segment), as the runs of it that are inside. */
function clipLine(line, b) {
  const parts = [];
  let run = null;
  for (let i = 0; i + 1 < line.length; i++) {
    const seg = clipSegment(line[i], line[i + 1], b);
    if (!seg) {
      run = null;
      continue;
    }
    const [p, q] = seg;
    if (run && samePoint(run[run.length - 1], p)) run.push(q);
    else parts.push((run = [p, q]));
  }
  if (line.length === 1 && inside(line[0], b)) parts.push([line[0]]);
  return parts;
}

function clipSegment(p, q, b) {
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  let t0 = 0;
  let t1 = 1;
  const checks = [
    [-dx, p[0] - b.x0],
    [dx, b.x1 - p[0]],
    [-dy, p[1] - b.y0],
    [dy, b.y1 - p[1]],
  ];
  for (const [pk, qk] of checks) {
    if (pk === 0) {
      if (qk < 0) return null;
    } else {
      const t = qk / pk;
      if (pk < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
    }
  }
  if (t0 > t1) return null;
  const at = (t) => (t === 0 ? p : t === 1 ? q : [p[0] + t * dx, p[1] + t * dy, ...p.slice(2)]);
  return [at(t0), at(t1)];
}

function samePoint(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}
