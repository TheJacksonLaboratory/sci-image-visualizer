import type { Camera3D, CameraDragMode } from 'napari-js';

/**
 * Keep the whole scene within the 3D camera's depth range, however close the camera comes.
 *
 * napari-js (0.20) puts the far plane at `4 · distance + 1` from the eye, so the closer the camera
 * (the more one zooms in), the nearer the far plane: zoomed in on a long, flat specimen seen at an
 * angle (a MERFISH section, 9,000 px long), everything farther than four distances is cut away and
 * the canvas goes black past a straight edge — one cannot zoom close to a small part of it. Here the
 * far plane is pushed out to the far side of the scene (`distance + |target| + radius`, the scene
 * centred on the origin as the 3D views centre it), never nearer than napari-js's own. Everything else
 * is napari-js's: only the depth row of its matrix is rewritten, so whatever turns its camera (a roll,
 * a tilt over the poles) carries over. Its picking and projections read the same matrix, so they agree.
 *
 * TODO: napari-js should take the scene's extent itself (a far plane from the layers' bounds); this
 * override is removed once it does.
 *
 * Returns the function that restores napari-js's own projection.
 */
export function keepSceneInDepth(camera: Camera3D, radius: () => number | null): () => void {
  const original = camera.viewProjection;
  camera.viewProjection = function (this: Camera3D, vw: number, vh: number): Float32Array {
    const m = original.call(this, vw, vh);
    const d = this.distance;
    const r = radius();
    if (!r || r <= 0) return m;
    const t = this.target;
    const far = d + Math.hypot(t[0], t[1], t[2]) + r * 1.05;
    if (far <= d * 4 + 1) return m;
    const near = Math.max(1e-3, d * 0.05);
    // Clip z = far · (w − near) / (far − near), and row 3 holds w, the depth in front of the eye.
    const k = far / (far - near);
    const out = new Float32Array(m);
    for (let c = 0; c < 4; c++) out[c * 4 + 2] = k * m[c * 4 + 3];
    out[14] -= k * near;
    return out;
  } as typeof camera.viewProjection;
  return () => {
    camera.viewProjection = original;
  };
}

/** The radius of a centred box `[w, h, d]` (half its diagonal). */
export function boxRadius(w: number, h: number, d: number): number {
  return Math.hypot(w, h, d) / 2;
}

/**
 * Start the 3D camera on the image's own side of a stack: looking from slice 0, with the rows going
 * down the screen and the columns to the right, as the 2D view of a slice shows them.
 *
 * napari-js's camera has the world's +y up, while an image's first row is at the smallest y, so its
 * own starting pose shows a stack upside down, from behind the last slice. This is that pose turned
 * half a turn around x. Turned, not mirrored: left and right stay the specimen's.
 */
export function startUpright(camera: Camera3D): void {
  camera.elevation = Math.PI + 0.5; // from a little above, as napari-js's own 0.5
  imageUp.add(camera);
}

/** The cameras {@link startUpright} turned: what is up in their scene is the image's first row (-y). */
const imageUp = new WeakSet<Camera3D>();

/**
 * Set what a drag does. Going back to the turntable levels a camera that a free rotation rolled;
 * napari-js levels it with the world's +y up, which would put an image stack upside down. Such a
 * camera is first given the same eye from over the pole, where level means the first row on top.
 */
export function setCameraDrag(camera: Camera3D, mode: CameraDragMode): void {
  if (mode === 'rotate' && camera.roll !== 0 && imageUp.has(camera) && Math.cos(camera.elevation) > 0) {
    camera.azimuth += Math.PI;
    camera.elevation = Math.PI - camera.elevation;
  }
  camera.dragMode = mode; // clears the roll and redraws
}
