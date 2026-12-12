// Cross3R project page: interactive point-cloud viewers.
//
// Explore viewer: one large canvas with the Cross3R reconstruction of the selected scene.
// Comparison viewer: ONE WebGLRenderer draws every method panel through scissor viewports,
// with ONE camera and ONE OrbitControls shared by all panels (dragging any panel moves all).
//
// Data of one sample, written by tools/npz_to_web.py into <dir>/:
//   scene.json      {sid, title, region, inputs, methods:[{key,label,file,n}], bbox:{min,max}, view_box:{min,max}, cams,
//                    view:{target, position, up, fov_deg}}   fov_deg: vertical field of view of the camera
//   <method>.bin    n*3 uint16 little-endian xyz quantised to bbox, then n*3 uint8 rgb
//   view_box: the box the scene is framed in and the points and cameras are sized by (the points inside the plain
//   crop box; ground-view points kept far off lie outside it); bbox when view_box is missing or unusable
//   thumb_<kind>.jpg
// The sample list comes from static/demo/manifest.json ({samples:[{sid,title,region,dir,inputs}]},
// dir relative to the manifest); index.html?dev=1 reads dev/manifest.json instead.
// Frame: metres, x = satellite image right, y = satellite image up, z = up.
// Cameras: c2w in the OpenCV convention (camera x right, y down, z forward).

const THREE_VERSION = '0.187.0';
const LOCAL_THREE = new URL('../vendor/three@' + THREE_VERSION + '/', import.meta.url).href;
const CDN_TIMEOUT_MS = 4000;
const METHOD_ORDER = ['cross3r', 'pi3', 'vggt', 'aerialmd', 'gt'];
const KIND_ORDER = ['satellite', 'ground', 'uav'];
const KIND_LABELS = { satellite: 'Satellite', ground: 'Ground', uav: 'UAV' };
const KIND_COLORS = { satellite: 0xf5a524, ground: 0x17c3e6, uav: 0xec4899 };
const BG_COLOR = 0x15171c;
const FOV_DEG = 50; // vertical field of view when scene.json has no view.fov_deg (tools/npz_to_web.py writes it)
const POINT_SPACING_FACTOR = 0.8; // point diameter as a fraction of the mean point spacing of the densest cloud
const MIN_POINT_M = 0.02; // smallest point diameter in metres
const MAX_PIXEL_RATIO = 2;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const SAFE_FILE = /^[A-Za-z0-9_.-]+$/;

const params = new URLSearchParams(window.location.search);
const MANIFEST_URL = new URL(params.get('dev') === '1' ? 'dev/manifest.json' : 'static/demo/manifest.json',
  document.baseURI).href;

// ---------------------------------------------------------------- helpers

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function loadThree() {
  try {
    const [T, C] = await withTimeout(Promise.all([
      import('three'),
      import('three/addons/controls/OrbitControls.js'),
    ]), CDN_TIMEOUT_MS);
    return { THREE: T, OrbitControls: C.OrbitControls, source: 'cdn' };
  } catch (err) {
    // CDN unreachable, slow or import maps unsupported: use the vendored copy (same version).
    const [T, C] = await Promise.all([
      import(LOCAL_THREE + 'build/three.module.js'),
      import(LOCAL_THREE + 'examples/jsm/controls/OrbitControls.js'),
    ]);
    return { THREE: T, OrbitControls: C.OrbitControls, source: 'local' };
  }
}

function hasWebGL2() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGL2RenderingContext && c.getContext('webgl2'));
  } catch (e) {
    return false;
  }
}

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
  return res.json();
}

async function fetchBinary(url, expected, onBytes, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    onBytes(buf.byteLength);
    if (buf.byteLength !== expected) throw new Error('unexpected size for ' + url);
    return buf;
  }
  const out = new Uint8Array(expected);
  const reader = res.body.getReader();
  let off = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (off + value.byteLength > expected) {
      reader.cancel();
      throw new Error('unexpected size for ' + url);
    }
    out.set(value, off);
    off += value.byteLength;
    onBytes(value.byteLength);
  }
  if (off !== expected) throw new Error('unexpected size for ' + url);
  return out.buffer;
}

function decodeBin(buf, n) {
  let xyz = new Uint16Array(buf, 0, n * 3);
  if (!LITTLE_ENDIAN) {
    const dv = new DataView(buf, 0, n * 6);
    const swapped = new Uint16Array(n * 3);
    for (let i = 0; i < n * 3; i++) swapped[i] = dv.getUint16(i * 2, true);
    xyz = swapped;
  }
  const rgb = new Uint8Array(buf, n * 6, n * 3);
  return { xyz, rgb, n };
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(isNum);

function validSample(s) {
  return !!s && typeof s.sid === 'string' && typeof s.dir === 'string' &&
    !/^[a-z][a-z0-9+.-]*:/i.test(s.dir) && !s.dir.startsWith('/');
}

function rank(key) {
  const i = METHOD_ORDER.indexOf(key);
  return i < 0 ? METHOD_ORDER.length : i;
}

function checkScene(scene) {
  if (!scene || typeof scene !== 'object') throw new Error('scene.json is not an object');
  if (!scene.bbox || !isVec3(scene.bbox.min) || !isVec3(scene.bbox.max)) throw new Error('scene.json: bad bbox');
  if (!Array.isArray(scene.methods)) throw new Error('scene.json: no methods');
  scene.methods = scene.methods.filter((m) => m && typeof m.key === 'string' && typeof m.file === 'string' &&
    SAFE_FILE.test(m.file) && Number.isInteger(m.n) && m.n >= 0);
  scene.methods.sort((a, b) => rank(a.key) - rank(b.key));
  if (!scene.cams || typeof scene.cams !== 'object') scene.cams = {};
  return scene;
}

function validBox(b) {
  return !!b && isVec3(b.min) && isVec3(b.max) && b.min.every((v, i) => v <= b.max[i]);
}

function boxExtent(b) {
  return [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]].map((e) => Math.max(e, 1e-3));
}

function sceneGeometry(scene) {
  // the points are stored quantised to bbox (every point); framing and sizes follow view_box
  const frame = validBox(scene.view_box) ? scene.view_box : scene.bbox;
  const mn = frame.min;
  const mx = frame.max;
  const ext = boxExtent(frame);
  const diag = Math.hypot(ext[0], ext[1], ext[2]);
  const horiz = Math.max(ext[0], ext[1]);
  // one point size for every cloud of the scene, in both viewers: set by the densest cloud
  const maxN = scene.methods.reduce((m, x) => Math.max(m, x.n), 0);
  return {
    min: mn,
    max: mx,
    ext,
    qmin: scene.bbox.min,
    qext: boxExtent(scene.bbox),
    diag,
    camSize: Math.max(diag * 0.045, 1.0),
    satTop: mx[2] + 0.12 * horiz,
    satHalf: (0.5 * Math.min(ext[0], ext[1])) / 1.2,
    pointSize: baseSize(ext, maxN),
    fov: viewFov(scene.view),
  };
}

function defaultView(geo) {
  const c = [(geo.min[0] + geo.max[0]) / 2, (geo.min[1] + geo.max[1]) / 2, (geo.min[2] + geo.max[2]) / 2];
  const d = 1.4 * Math.max(geo.ext[0], geo.ext[1]);
  return { target: c, position: [c[0], c[1] - d * 0.82, c[2] + d * 0.57] };
}

function baseSize(ext, n) {
  // world-space point diameter near the mean spacing of n points over the bbox footprint
  const spacing = Math.sqrt((ext[0] * ext[1]) / Math.max(n, 1));
  return Math.max(POINT_SPACING_FACTOR * spacing, MIN_POINT_M);
}

function viewFov(view) {
  const f = view && typeof view === 'object' ? view.fov_deg : undefined;
  return isNum(f) && f >= 1 && f <= 179 ? f : FOV_DEG;
}

// ---------------------------------------------------------------- three.js objects

const POINT_VERTEX = [
  'attribute vec3 aColor;',
  'uniform float uSize;',
  'uniform float uScale;',
  'varying vec3 vColor;',
  'void main() {',
  '  vColor = aColor;',
  '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
  '  gl_Position = projectionMatrix * mv;',
  '  gl_PointSize = max(1.0, uSize * uScale / max(-mv.z, 1e-4));',
  '}',
].join('\n');

const POINT_FRAGMENT = [
  'varying vec3 vColor;',
  'void main() {',
  '  vec2 c = gl_PointCoord - vec2(0.5);',
  '  if (dot(c, c) > 0.25) discard;',
  '  gl_FragColor = vec4(vColor, 1.0);',
  '}',
].join('\n');

function makePoints(THREE, data, geo) {
  const g = new THREE.BufferGeometry();
  // normalised uint16 positions in [0, 1]; the object transform maps them onto the bbox (not the view box)
  g.setAttribute('position', new THREE.BufferAttribute(data.xyz, 3, true));
  g.setAttribute('aColor', new THREE.BufferAttribute(data.rgb, 3, true));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0.5, 0.5, 0.5), Math.sqrt(3) / 2);
  // the shader writes the stored sRGB bytes straight to the screen
  const mat = new THREE.ShaderMaterial({
    uniforms: { uSize: { value: 1 }, uScale: { value: 1 } },
    vertexShader: POINT_VERTEX,
    fragmentShader: POINT_FRAGMENT,
  });
  const pts = new THREE.Points(g, mat);
  pts.position.set(geo.qmin[0], geo.qmin[1], geo.qmin[2]);
  pts.scale.set(geo.qext[0], geo.qext[1], geo.qext[2]);
  pts.frustumCulled = false;
  return pts;
}

const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  mul: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  lerp: (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
  norm: (a) => Math.hypot(a[0], a[1], a[2]),
};

function validC2W(m) {
  return Array.isArray(m) && m.length >= 3 &&
    m.slice(0, 3).every((r) => Array.isArray(r) && r.length >= 4 && r.every(isNum));
}

// Line segments of one camera. Ground and UAV: a pyramid of fixed size with an "up" marker.
// Satellite looking down: its footprint on the ground plane z = 0 joined towards the camera
// (cut at a height above the scene when the camera is far away), with a marker on the image-top edge.
function cameraSegments(cam, geo) {
  if (!cam || !validC2W(cam.c2w)) return [];
  const m = cam.c2w;
  const C = [m[0][3], m[1][3], m[2][3]];
  const X = [m[0][0], m[1][0], m[2][0]];
  const Y = [m[0][1], m[1][1], m[2][1]];
  const Z = [m[0][2], m[1][2], m[2][2]];
  const fov = Array.isArray(cam.fov_deg) ? cam.fov_deg : [];
  const okFov = isNum(fov[0]) && isNum(fov[1]) && fov[0] > 0.5 && fov[1] > 0.5 && fov[0] < 179 && fov[1] < 179;
  const th = okFov ? Math.tan((fov[0] * Math.PI) / 360) : 0.6;
  const tv = okFov ? Math.tan((fov[1] * Math.PI) / 360) : 0.6;
  const ray = (u, v) => v3.add(v3.add(Z, v3.mul(X, u)), v3.mul(Y, v));
  // image corners: top-left, top-right, bottom-right, bottom-left (image y points down)
  const corners = [[-th, -tv], [th, -tv], [th, tv], [-th, tv]];
  const segs = [];
  const loop = (P) => { for (let i = 0; i < 4; i++) segs.push([P[i], P[(i + 1) % 4]]); };

  if (cam.kind === 'satellite' && Z[2] < -0.3) {
    const h = C[2];
    const rays = corners.map(([u, v]) => ray(u, v));
    let foot;
    if (okFov && h > 0 && rays.every((r) => r[2] < -1e-3)) {
      foot = rays.map((r) => v3.add(C, v3.mul(r, -h / r[2])));
    } else {
      const w = geo.satHalf;
      foot = [[C[0] - w, C[1] + w, 0], [C[0] + w, C[1] + w, 0], [C[0] + w, C[1] - w, 0], [C[0] - w, C[1] - w, 0]];
    }
    loop(foot);
    const mid = v3.mul(v3.add(foot[0], foot[1]), 0.5);
    const centre = v3.mul(v3.add(v3.add(foot[0], foot[1]), v3.add(foot[2], foot[3])), 0.25);
    const edge = v3.sub(foot[1], foot[0]);
    const out = v3.sub(mid, centre);
    const tip = v3.add(mid, v3.mul(out, (0.12 * v3.norm(edge)) / Math.max(v3.norm(out), 1e-6)));
    const a = v3.add(mid, v3.mul(edge, -0.08));
    const b = v3.add(mid, v3.mul(edge, 0.08));
    segs.push([a, tip], [tip, b]);
    if (h > 0) {
      const top = Math.min(h, geo.satTop);
      const up = foot.map((p) => v3.lerp(p, C, top / h));
      for (let i = 0; i < 4; i++) segs.push([foot[i], up[i]]);
    }
    return segs;
  }

  const d = geo.camSize;
  const P = corners.map(([u, v]) => v3.add(C, v3.mul(ray(u, v), d)));
  for (let i = 0; i < 4; i++) segs.push([C, P[i]]);
  loop(P);
  const tip = v3.add(C, v3.mul(ray(0, -tv * 1.55), d));
  const l = v3.add(C, v3.mul(ray(-th * 0.45, -tv * 1.1), d));
  const r = v3.add(C, v3.mul(ray(th * 0.45, -tv * 1.1), d));
  segs.push([l, tip], [tip, r], [r, l]);
  return segs;
}

function makeCameras(THREE, cams, geo) {
  const pos = [];
  const col = [];
  const color = new THREE.Color();
  for (const cam of Array.isArray(cams) ? cams : []) {
    const hex = cam && KIND_COLORS[cam.kind] !== undefined ? KIND_COLORS[cam.kind] : 0xffffff;
    color.setHex(hex);
    for (const [a, b] of cameraSegments(cam, geo)) {
      pos.push(a[0], a[1], a[2], b[0], b[1], b[2]);
      col.push(color.r, color.g, color.b, color.r, color.g, color.b);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true }));
  lines.frustumCulled = false;
  return lines;
}

function disposeObject(obj) {
  if (!obj) return;
  obj.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) o.material.dispose();
  });
}

// ---------------------------------------------------------------- data store

// Fetches each .bin once per sample and shares it between the two viewers.
class BinStore extends EventTarget {
  constructor() {
    super();
    this.base = null;
    this.entries = new Map();
  }

  reset(base) {
    if (base === this.base) return;
    for (const e of this.entries.values()) e.ctrl.abort();
    this.entries.clear();
    this.base = base;
  }

  get(url, n) {
    let e = this.entries.get(url);
    if (!e) {
      const ctrl = new AbortController();
      const entry = { url, n, bytes: n * 9, loaded: 0, ctrl, promise: null };
      entry.promise = fetchBinary(url, entry.bytes, (k) => {
        entry.loaded += k;
        this.dispatchEvent(new Event('progress'));
      }, ctrl.signal).then((buf) => decodeBin(buf, n));
      entry.promise.catch(() => {}); // the viewers report failures themselves
      this.entries.set(url, entry);
      e = entry;
    }
    return e;
  }
}

// ---------------------------------------------------------------- viewers

class Viewer {
  constructor(root, lib, store, stage) {
    this.root = root;
    this.lib = lib;
    this.store = store;
    this.stage = stage;
    this.overlay = stage.querySelector('.viewer-overlay');
    this.bar = stage.querySelector('.progress-bar');
    this.text = stage.querySelector('.overlay-text');
    this.sizeFactor = 1;
    this.showCams = true;
    this.visible = false;
    this.pending = null;
    this.scene = null;
    this.geo = null;
    this.loadToken = 0;
    this.frameRequested = false;
    this.frames = 0;

    const { THREE, OrbitControls } = lib;
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('aria-label', 'Interactive 3D point cloud');
    stage.prepend(this.canvas);
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    this.renderer.autoClear = false;
    this.camera = new THREE.PerspectiveCamera(FOV_DEG, 1, 0.1, 1000);
    this.camera.up.set(0, 0, 1); // z up, set before the controls are built
    this.controls = new OrbitControls(this.camera, stage);
    this.controls.enableDamping = false;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('change', () => this.requestRender());

    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      showMessage('The 3D viewer lost its graphics context. Reload the page to restore it.');
    });

    const size = root.querySelector('.tb-size');
    if (size) {
      size.addEventListener('input', () => {
        this.sizeFactor = Math.pow(2, Number(size.value) || 0);
        this.requestRender();
      });
    }
    const cams = root.querySelector('.tb-cams');
    if (cams) {
      cams.addEventListener('change', () => {
        this.showCams = cams.checked;
        this.requestRender();
      });
    }
    const reset = root.querySelector('.tb-reset');
    if (reset) reset.addEventListener('click', () => this.resetView());

    if ('ResizeObserver' in window) new ResizeObserver(() => this.requestRender()).observe(stage);
    window.addEventListener('resize', () => this.requestRender());
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((entries) => {
        const vis = entries.some((en) => en.isIntersecting);
        if (vis === this.visible) return;
        this.visible = vis;
        if (vis) {
          if (this.pending) this.startLoad();
          this.requestRender();
        }
      }, { rootMargin: '300px 0px' }).observe(stage);
    } else {
      this.visible = true;
    }
  }

  // Remember the scene; its point clouds load once the viewer is near the screen.
  setScene(scene, base) {
    this.pending = { scene, base };
    this.loadToken++;
    this.root.dataset.state = 'waiting';
    delete this.root.dataset.sid;
    if (this.visible) this.startLoad();
  }

  resetView() {
    if (!this.scene) return;
    const view = this.scene.view;
    const v = view && isVec3(view.target) && isVec3(view.position) ? view : defaultView(this.geo);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(v.position[0], v.position[1], v.position[2]);
    this.controls.target.set(v.target[0], v.target[1], v.target[2]);
    this.controls.update();
    this.requestRender();
  }

  setProgress(frac, label) {
    if (this.overlay) this.overlay.hidden = false;
    if (this.bar) this.bar.style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%';
    if (this.text) this.text.textContent = label;
  }

  hideOverlay() {
    if (this.overlay) this.overlay.hidden = true;
  }

  failOverlay(label) {
    if (this.overlay) this.overlay.hidden = false;
    if (this.bar) this.bar.style.width = '0%';
    if (this.text) this.text.textContent = label;
  }

  // Hooks for subclasses: buildSlots(methods) runs before the clouds load, markMissing(i) when cloud i fails.
  buildSlots() {}

  markMissing() {}

  async startLoad() {
    const { scene, base } = this.pending;
    this.pending = null;
    const token = ++this.loadToken;
    this.clearContent();
    this.scene = scene;
    this.geo = sceneGeometry(scene);
    this.camera.fov = this.geo.fov;
    this.camera.near = Math.max(this.geo.diag / 2000, 0.05);
    this.camera.far = this.geo.diag * 30;
    this.camera.updateProjectionMatrix();
    this.controls.minDistance = this.geo.diag * 0.01;
    this.controls.maxDistance = this.geo.diag * 6;
    this.resetView();

    const methods = this.methodsFor(scene);
    this.buildSlots(methods);
    this.root.dataset.state = 'loading';
    if (!methods.length) {
      this.root.dataset.state = 'error';
      this.failOverlay('No point cloud for this scene.');
      return;
    }
    const entries = methods.map((m) => this.store.get(new URL(m.file, base).href, m.n));
    const total = entries.reduce((s, e) => s + e.bytes, 0) || 1;
    let done = 0;
    const update = () => {
      if (token !== this.loadToken) return;
      const loaded = entries.reduce((s, e) => s + e.loaded, 0);
      const mb = (x) => (x / 1048576).toFixed(1);
      this.setProgress(loaded / total, 'Loading point clouds ' + done + ' / ' + entries.length +
        ' · ' + mb(loaded) + ' / ' + mb(total) + ' MB');
    };
    this.store.addEventListener('progress', update);
    update();
    let ok = 0;
    await Promise.all(entries.map((e, i) => e.promise.then((data) => {
      if (token !== this.loadToken) return;
      this.attach(i, methods[i], data);
      ok++;
    }, (err) => {
      if (token !== this.loadToken || (err && err.name === 'AbortError')) return;
      console.warn('Cross3R viewer: could not load', e.url, err);
      this.markMissing(i);
    }).finally(() => {
      done++;
      update();
      this.requestRender();
    })));
    this.store.removeEventListener('progress', update);
    if (token !== this.loadToken) return;
    if (ok === 0) {
      this.root.dataset.state = 'error';
      this.failOverlay('Could not load this scene.');
    } else {
      this.hideOverlay();
      this.root.dataset.state = 'ready';
      this.root.dataset.sid = String(scene.sid || '');
    }
    this.requestRender();
  }

  makeGroup(method, data) {
    const { THREE } = this.lib;
    const group = new THREE.Scene();
    const points = makePoints(THREE, data, this.geo);
    const cams = makeCameras(THREE, this.scene.cams[method.key], this.geo);
    group.add(points);
    group.add(cams);
    return { group, points, cams };
  }

  setUniforms(obj, viewportHeightPx) {
    const u = obj.points.material.uniforms;
    u.uSize.value = this.geo.pointSize * this.sizeFactor;
    u.uScale.value = viewportHeightPx / (2 * Math.tan((this.camera.fov * Math.PI) / 360));
    obj.cams.visible = this.showCams;
  }

  syncSize() {
    const w = Math.max(1, this.stage.clientWidth);
    const h = Math.max(1, this.stage.clientHeight);
    const pr = this.renderer.getPixelRatio();
    if (this.canvas.width !== Math.floor(w * pr) || this.canvas.height !== Math.floor(h * pr)) {
      this.renderer.setSize(w, h, false);
    }
    return [w, h, pr];
  }

  requestRender() {
    if (this.frameRequested) return;
    this.frameRequested = true;
    requestAnimationFrame(() => {
      this.frameRequested = false;
      if (!this.visible) return;
      this.render();
      this.frames++;
      this.root.dataset.frames = String(this.frames);
    });
  }
}

class ExploreViewer extends Viewer {
  constructor(root, lib, store) {
    super(root, lib, store, root.querySelector('.explore-stage'));
    this.obj = null;
  }

  methodsFor(scene) {
    const m = scene.methods.find((x) => x.key === 'cross3r') || scene.methods[0];
    return m ? [m] : [];
  }

  clearContent() {
    if (this.obj) disposeObject(this.obj.group);
    this.obj = null;
  }

  attach(i, method, data) {
    this.obj = this.makeGroup(method, data);
  }

  render() {
    const [w, h, pr] = this.syncSize();
    const r = this.renderer;
    r.setViewport(0, 0, w, h);
    r.setClearColor(BG_COLOR, 1);
    r.clear();
    if (!this.obj) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.setUniforms(this.obj, h * pr);
    r.render(this.obj.group, this.camera);
  }
}

class CompareViewer extends Viewer {
  constructor(root, lib, store) {
    super(root, lib, store, root.querySelector('.compare-stage'));
    this.grid = root.querySelector('.compare-grid');
    this.panels = [];
  }

  methodsFor(scene) {
    return scene.methods.slice();
  }

  clearContent() {
    for (const p of this.panels) if (p.obj) disposeObject(p.obj.group);
    this.panels = [];
    this.grid.replaceChildren();
  }

  buildSlots(methods) {
    this.panels = methods.map((m) => {
      const el = document.createElement('div');
      el.className = 'compare-panel' + (m.key === 'cross3r' ? ' is-ours' : '');
      el.dataset.method = m.key;
      const label = document.createElement('div');
      label.className = 'panel-label';
      label.textContent = typeof m.label === 'string' && m.label ? m.label : m.key;
      el.appendChild(label);
      this.grid.appendChild(el);
      return { key: m.key, el, obj: null };
    });
  }

  attach(i, method, data) {
    this.panels[i].obj = this.makeGroup(method, data);
  }

  markMissing(i) {
    const p = this.panels[i];
    if (!p) return;
    const note = document.createElement('div');
    note.className = 'panel-missing';
    note.textContent = 'Not available';
    p.el.appendChild(note);
  }

  render() {
    const [w, h, pr] = this.syncSize();
    const r = this.renderer;
    r.setScissorTest(false);
    r.setClearColor(0x000000, 0);
    r.clear();
    if (!this.panels.length) return;
    r.setScissorTest(true);
    const stageRect = this.stage.getBoundingClientRect();
    let panelH = 0;
    for (const p of this.panels) {
      const rect = p.el.getBoundingClientRect();
      const pw = p.el.clientWidth;
      const ph = p.el.clientHeight;
      if (pw < 2 || ph < 2) continue;
      panelH = ph;
      const left = rect.left - stageRect.left + p.el.clientLeft;
      const top = rect.top - stageRect.top + p.el.clientTop;
      const bottom = h - top - ph;
      r.setViewport(left, bottom, pw, ph);
      r.setScissor(left, bottom, pw, ph);
      r.setClearColor(BG_COLOR, 1);
      r.clear();
      if (!p.obj) continue;
      this.camera.aspect = pw / ph;
      this.camera.updateProjectionMatrix();
      this.setUniforms(p.obj, ph * pr);
      r.render(p.obj.group, this.camera);
    }
    r.setScissorTest(false);
    // the controls measure drags against the whole stage: scale them so a drag inside one panel
    // turns the view as much as it would in a canvas of that panel's size
    if (panelH > 0) {
      const k = Math.max(1, h / panelH);
      this.controls.rotateSpeed = k;
      this.controls.panSpeed = k;
    }
  }
}

// ---------------------------------------------------------------- page wiring

function showMessage(text) {
  const el = document.getElementById('demo-message');
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
}

function thumbURL(base, file) {
  return typeof file === 'string' && SAFE_FILE.test(file) ? new URL(file, base).href : null;
}

function makeThumbs(container, inputs, base, withCaptions) {
  container.replaceChildren();
  for (const kind of KIND_ORDER) {
    const url = inputs ? thumbURL(base, inputs[kind]) : null;
    if (!url) continue;
    const img = document.createElement('img');
    img.src = url;
    img.alt = KIND_LABELS[kind] + ' input';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.className = 'kind-' + kind;
    if (withCaptions) {
      const fig = document.createElement('figure');
      const cap = document.createElement('figcaption');
      cap.textContent = KIND_LABELS[kind];
      fig.append(img, cap);
      container.appendChild(fig);
    } else {
      container.appendChild(img);
    }
  }
}

async function main() {
  const picker = document.getElementById('scene-picker');
  const exploreRoot = document.getElementById('explore-viewer');
  const compareRoot = document.getElementById('compare-viewer');
  const inputsBox = document.getElementById('explore-inputs');
  if (!picker || !exploreRoot || !compareRoot) return;

  let manifest = null;
  try {
    manifest = await fetchJSON(MANIFEST_URL);
  } catch (e) {
    manifest = null;
  }
  const samples = manifest && Array.isArray(manifest.samples) ? manifest.samples.filter(validSample) : [];
  if (!samples.length) {
    showMessage('The interactive results will appear here soon.');
    exploreRoot.closest('.explore').hidden = true;
    compareRoot.hidden = true;
    document.querySelectorAll('#interactive .demo-subtitle, #interactive .compare-note')
      .forEach((el) => { el.hidden = true; });
    return;
  }

  let explore = null;
  let compare = null;
  let store = null;
  const webgl = hasWebGL2();
  if (!webgl) {
    showMessage('This browser cannot show the interactive 3D viewer (WebGL 2 is not available). ' +
      'The videos on this page show the same results.');
    for (const root of [exploreRoot, compareRoot]) {
      root.classList.add('no-webgl');
      root.dataset.state = 'no-webgl';
    }
  } else {
    for (const root of [exploreRoot, compareRoot]) {
      root.dataset.state = 'starting';
      const overlay = root.querySelector('.viewer-overlay');
      const text = root.querySelector('.overlay-text');
      if (overlay) overlay.hidden = false;
      if (text) text.textContent = 'Loading the 3D viewer…';
    }
  }

  const cards = samples.map((s, i) => {
    const base = new URL(s.dir, MANIFEST_URL).href;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'scene-card';
    card.dataset.sid = s.sid;
    card.setAttribute('aria-pressed', 'false');
    const thumbs = document.createElement('div');
    thumbs.className = 'thumbs';
    makeThumbs(thumbs, s.inputs, base, false);
    const title = document.createElement('span');
    title.className = 'card-title';
    title.textContent = typeof s.title === 'string' && s.title ? s.title : s.sid;
    card.append(thumbs, title);
    if (typeof s.region === 'string' && s.region) {
      const region = document.createElement('span');
      region.className = 'card-region';
      region.textContent = s.region;
      card.appendChild(region);
    }
    card.addEventListener('click', () => select(i));
    picker.appendChild(card);
    return card;
  });

  let current = -1;
  let token = 0;

  // Picker and thumbnails work at once; the point clouds load once three.js is ready.
  function select(i) {
    if (i === current) return;
    current = i;
    cards.forEach((c, j) => c.setAttribute('aria-pressed', j === i ? 'true' : 'false'));
    const s = samples[i];
    if (inputsBox) makeThumbs(inputsBox, s.inputs, new URL(s.dir, MANIFEST_URL).href, true);
    loadCurrent();
  }

  async function loadCurrent() {
    if (!store || current < 0) return;
    const s = samples[current];
    const base = new URL(s.dir, MANIFEST_URL).href;
    const my = ++token;
    let scene;
    try {
      scene = checkScene(await fetchJSON(new URL('scene.json', base).href));
    } catch (err) {
      if (my !== token) return;
      console.warn('Cross3R viewer: could not read scene', s.sid, err);
      for (const v of [explore, compare]) {
        v.loadToken++;
        v.root.dataset.state = 'error';
        v.failOverlay('Could not load this scene.');
      }
      return;
    }
    if (my !== token) return;
    store.reset(base);
    explore.setScene(scene, base);
    compare.setScene(scene, base);
  }

  select(0);
  if (webgl) {
    const lib = await loadThree();
    document.documentElement.dataset.three = lib.source;
    store = new BinStore();
    explore = new ExploreViewer(exploreRoot, lib, store);
    compare = new CompareViewer(compareRoot, lib, store);
    loadCurrent();
  }
}

main().catch((err) => {
  console.error('Cross3R viewer:', err);
  showMessage('The interactive viewer could not start.');
});
