#!/usr/bin/env python3
"""Convert one comparison sample into the files the Cross3R project page loads.

Usage:
    python tools/npz_to_web.py SAMPLE_DIR OUT_DIR [--title TITLE] [--region REGION]

SAMPLE_DIR
    clouds/<method>.npz   method in cross3r, pi3, vggt, aerialmd, gt (cross3r is required)
                          xyz f32 [M,3]   points in metres, display frame
                          rgb u8 [M,3]
                          c2w f32 [V,4,4] camera-to-world, display frame, OpenCV axes
                                          (camera x right, y down, z forward)
                          fov_deg f32 [V,2] horizontal and vertical field of view
                          kinds [V] str   satellite, ground or uav
    inputs/<kind>.png     input images (satellite.png, ground.png, uav.png)
    meta.json             sid; optional title, region, scene
    clouds/report.json    optional; crop_half_width_m and z_range_m, the plain crop box of compare/align_filter.py

OUT_DIR (created if needed)
    scene.json            {sid, title, region, inputs, methods, bbox, view_box, cams, view}
    <method>.bin          n*3 uint16 little-endian xyz quantised to the scene bbox,
                          followed by n*3 uint8 rgb; n is methods[i].n in scene.json
    thumb_<kind>.jpg      256 px thumbnails without metadata

Display frame: metres, x = satellite image right, y = satellite image up, z = up, z = 0 on the ground.
Decoding: xyz = bbox.min + q / 65535 * (bbox.max - bbox.min); the bbox is shared by all methods.
view_box: {min, max} of the points of all clouds inside the plain crop box of clouds/report.json (the bbox when that
file is missing or no point is inside); the page frames the scene and sizes points and cameras by it, so ground-view
points that the wider ground-view crop keeps far off do not zoom the page out.
view: target and camera position of the initial view (oblique, looking at the centre of the ground truth, or of the
Cross3R cloud when the ground truth is missing or empty, from behind the ground camera when there is one; from that
cloud's points inside the plain crop box when there are any),
up = [0, 0, 1], and fov_deg, the vertical field of view (50 deg) that the page uses for its camera.
"""

import argparse
import json
import math
import os
import sys

import numpy as np
from PIL import Image, ImageOps

METHODS = (
    ("cross3r", "Cross3R (Ours)"),
    ("pi3", "π³ (Pi3)"),
    ("vggt", "VGGT"),
    ("aerialmd", "AerialMegaDepth"),
    ("gt", "Ground Truth"),
)
KINDS = ("satellite", "ground", "uav")
QMAX = 65535
GRID = 1e-4  # bbox rounded outwards to 0.1 mm so the JSON values are exactly the ones used here
MAX_POINTS = 600000
SEED = 1111
THUMB_PX = 256
VIEW_FOV_DEG = 50.0  # scene.json view.fov_deg; static/js/compare.js reads it (its FOV_DEG is only a fallback)
VIEW_ELEVATION_DEG = 35.0
BUDGET_BYTES = 26 * 1024 * 1024  # five clouds at the default 600k points, plus thumbnails


def fail(msg):
    sys.exit("npz_to_web: " + msg)


def load_cloud(path, max_points):
    with np.load(path, allow_pickle=False) as z:
        for key in ("xyz", "rgb", "c2w", "fov_deg", "kinds"):
            if key not in z.files:
                fail("%s has no '%s'" % (path, key))
        try:
            xyz = np.asarray(z["xyz"], dtype=np.float64)
            rgb = np.asarray(z["rgb"])
            c2w = np.asarray(z["c2w"], dtype=np.float64)
            fov = np.asarray(z["fov_deg"], dtype=np.float64)
            kinds = [str(k) for k in np.asarray(z["kinds"]).reshape(-1)]
        except ValueError as e:  # object arrays need pickle, which is not loaded here
            fail("%s: xyz, rgb, c2w, fov_deg and kinds must be plain arrays (kinds as str, not object): %s"
                 % (path, e))
    if xyz.ndim != 2 or xyz.shape[1] != 3:
        fail("%s: xyz must be [M,3], got %s" % (path, xyz.shape))
    if rgb.shape != xyz.shape:
        fail("%s: rgb must be [M,3] like xyz, got %s" % (path, rgb.shape))
    if rgb.dtype != np.uint8:
        if np.issubdtype(rgb.dtype, np.floating) and np.nanmax(rgb, initial=0.0) <= 1.0:
            rgb = rgb * 255.0
        print("npz_to_web: %s: rgb is %s, converted to uint8" % (path, rgb.dtype), file=sys.stderr)
        rgb = np.clip(np.rint(np.nan_to_num(rgb)), 0, 255).astype(np.uint8)
    if c2w.ndim != 3 or c2w.shape[1:] != (4, 4):
        fail("%s: c2w must be [V,4,4], got %s" % (path, c2w.shape))
    if fov.shape != (c2w.shape[0], 2):
        fail("%s: fov_deg must be [V,2], got %s" % (path, fov.shape))
    if len(kinds) != c2w.shape[0]:
        fail("%s: %d kinds for %d cameras" % (path, len(kinds), c2w.shape[0]))
    bad = [k for k in kinds if k not in KINDS]
    if bad:
        fail("%s: unknown camera kinds %s" % (path, bad))
    keep = np.isfinite(xyz).all(axis=1)
    if not keep.all():
        print("npz_to_web: %s: dropped %d non-finite points" % (path, int((~keep).sum())), file=sys.stderr)
        xyz, rgb = xyz[keep], rgb[keep]
    if len(xyz) > max_points:
        idx = np.sort(np.random.default_rng(SEED).choice(len(xyz), max_points, replace=False))
        print("npz_to_web: %s: %d points, kept %d at random (seed %d)" % (path, len(xyz), max_points, SEED),
              file=sys.stderr)
        xyz, rgb = xyz[idx], rgb[idx]
    return {"xyz": xyz, "rgb": np.ascontiguousarray(rgb, dtype=np.uint8), "c2w": c2w, "fov": fov, "kinds": kinds}


def plain_box(sample_dir):
    """(half width, z_min, z_max) of the plain crop box in clouds/report.json, or None when missing or unusable."""
    try:
        with open(os.path.join(sample_dir, "clouds", "report.json"), encoding="utf-8") as f:
            rep = json.load(f)
        half = float(rep["crop_half_width_m"])
        z_min, z_max = (float(v) for v in rep["z_range_m"])
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return (half, z_min, z_max) if 0 < half < math.inf and -math.inf < z_min < z_max < math.inf else None


# plain_box, BOX_TOL_M and in_box have a twin in the video renderer (render/render_videos.py: plain_crop_box,
# BOX_TOL_M, in_box); keep the two the same
BOX_TOL_M = 1e-3   # report.json rounds the crop half width to 1 mm, and the clouds are float32


def in_box(xyz, box):
    """The points of xyz inside box = (half width, z_min, z_max), widened by BOX_TOL_M; all of them when box is None."""
    if box is None:
        return xyz
    half, z_min, z_max = box[0] + BOX_TOL_M, box[1] - BOX_TOL_M, box[2] + BOX_TOL_M
    m = (np.abs(xyz[:, 0]) <= half) & (np.abs(xyz[:, 1]) <= half) & (xyz[:, 2] >= z_min) & (xyz[:, 2] <= z_max)
    return xyz[m]


def bbox_of(point_sets):
    """(lo, hi) over the non-empty arrays of point_sets, rounded outwards to GRID; None when all are empty."""
    pts = [p for p in point_sets if len(p)]
    if not pts:
        return None
    lo = np.min([p.min(axis=0) for p in pts], axis=0)
    hi = np.max([p.max(axis=0) for p in pts], axis=0)
    lo = np.floor(lo / GRID) * GRID
    hi = np.ceil(hi / GRID) * GRID
    hi = np.maximum(hi, lo + 1e-3)
    lo = np.array([round(float(v), 4) for v in lo])
    hi = np.array([round(float(v), 4) for v in hi])
    return lo, hi


def scene_bbox(clouds):
    box = bbox_of([c["xyz"] for c in clouds.values()])
    if box is None:
        fail("no points in any cloud")
    return box


def quantise(xyz, lo, hi):
    ext = hi - lo
    q = np.rint((xyz - lo) / ext * QMAX)
    q = np.clip(q, 0, QMAX).astype("<u2")
    back = lo + q.astype(np.float64) / QMAX * ext
    err = np.abs(back - xyz).max() if len(xyz) else 0.0
    if err > (ext.max() / QMAX) * 0.5 + 1e-6:
        fail("quantisation error %.6f m is larger than expected" % err)
    return q


def cams_json(cloud):
    out = []
    for kind, m, f in zip(cloud["kinds"], cloud["c2w"], cloud["fov"]):
        if not (np.isfinite(m).all() and np.isfinite(f).all()):
            print("npz_to_web: skipped a %s camera with non-finite values" % kind, file=sys.stderr)
            continue
        out.append({
            "kind": kind,
            "c2w": [[round(float(v), 6) for v in row] for row in m],
            "fov_deg": [round(float(f[0]), 4), round(float(f[1]), 4)],
        })
    return out


def initial_view(ref, box=None):
    xyz = in_box(ref["xyz"], box)
    if not len(xyz):
        xyz = ref["xyz"]
    lo = np.percentile(xyz, 2, axis=0)
    hi = np.percentile(xyz, 98, axis=0)
    target = np.median(xyz, axis=0)
    radius = max(0.5 * max(hi[0] - lo[0], hi[1] - lo[1]), 1.0)
    dist = radius / math.tan(math.radians(VIEW_FOV_DEG) / 2.0) * 1.3
    heading = None
    for want in ("ground", "uav"):
        for kind, m in zip(ref["kinds"], ref["c2w"]):
            fwd = np.asarray(m[:3, 2], dtype=np.float64)
            h = fwd[:2]
            if kind == want and np.isfinite(h).all() and np.linalg.norm(h) > 0.2:
                heading = h / np.linalg.norm(h)
                break
        if heading is not None:
            break
    if heading is None:
        heading = np.array([0.0, 1.0])  # look towards satellite-image up
    el = math.radians(VIEW_ELEVATION_DEG)
    position = target + np.array([-heading[0] * dist * math.cos(el), -heading[1] * dist * math.cos(el),
                                  dist * math.sin(el)])
    return {
        "target": [round(float(v), 3) for v in target],
        "position": [round(float(v), 3) for v in position],
        "up": [0, 0, 1],
        "fov_deg": VIEW_FOV_DEG,
    }


def write_thumb(src, dst):
    with Image.open(src) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        im.thumbnail((THUMB_PX, THUMB_PX), Image.LANCZOS)
        clean = Image.frombytes("RGB", im.size, im.tobytes())  # pixels only, no metadata
    clean.save(dst, "JPEG", quality=85, optimize=True, progressive=True)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("sample_dir")
    ap.add_argument("out_dir")
    ap.add_argument("--title", help="scene title shown on the page (default: meta.json title or scene)")
    ap.add_argument("--region", help="region shown under the title (default: meta.json region)")
    ap.add_argument("--max-points", type=int, default=MAX_POINTS)
    args = ap.parse_args(argv)

    meta_path = os.path.join(args.sample_dir, "meta.json")
    meta = {}
    if os.path.exists(meta_path):
        with open(meta_path, encoding="utf-8") as f:
            meta = json.load(f)
    sid = str(meta.get("sid") or os.path.basename(os.path.normpath(args.sample_dir)))
    title = args.title or meta.get("title") or ("Scene " + str(meta.get("scene") or sid))
    region = args.region if args.region is not None else str(meta.get("region") or "")

    clouds = {}
    for key, _ in METHODS:
        path = os.path.join(args.sample_dir, "clouds", key + ".npz")
        if os.path.exists(path):
            clouds[key] = load_cloud(path, args.max_points)
    if "cross3r" not in clouds:
        fail("missing clouds/cross3r.npz in %s" % args.sample_dir)

    lo, hi = scene_bbox(clouds)
    # framing box: the points inside the plain crop box (ground-view points kept far off by the wider ground crop
    # stay in the clouds but do not set the view, the point size or the camera size)
    box = plain_box(args.sample_dir)
    vbox = bbox_of([in_box(c["xyz"], box) for c in clouds.values()]) if box is not None else None
    vlo, vhi = vbox if vbox is not None else (lo, hi)
    # the initial view looks at the ground truth, or at the Cross3R cloud when the ground truth is missing or empty
    ref = next((clouds[k] for k in ("gt", "cross3r") if k in clouds and len(clouds[k]["xyz"])), None)
    if ref is None:
        fail("neither gt.npz nor cross3r.npz in %s has a finite point to place the initial view on" % args.sample_dir)
    os.makedirs(args.out_dir, exist_ok=True)

    methods, cams, total = [], {}, 0
    for key, label in METHODS:
        if key not in clouds:
            continue
        c = clouds[key]
        q = quantise(c["xyz"], lo, hi)
        n = len(q)
        fname = key + ".bin"
        with open(os.path.join(args.out_dir, fname), "wb") as f:
            f.write(q.tobytes())
            f.write(c["rgb"].tobytes())
        size = os.path.getsize(os.path.join(args.out_dir, fname))
        if size != 9 * n:
            fail("%s has %d bytes, expected %d" % (fname, size, 9 * n))
        total += size
        methods.append({"key": key, "label": label, "file": fname, "n": int(n)})
        cams[key] = cams_json(c)

    inputs = {}
    for kind in KINDS:
        src = os.path.join(args.sample_dir, "inputs", kind + ".png")
        if os.path.exists(src):
            name = "thumb_%s.jpg" % kind
            write_thumb(src, os.path.join(args.out_dir, name))
            inputs[kind] = name
            total += os.path.getsize(os.path.join(args.out_dir, name))

    scene = {
        "sid": sid,
        "title": str(title),
        "region": region,
        "inputs": inputs,
        "methods": methods,
        "bbox": {"min": [float(v) for v in lo], "max": [float(v) for v in hi]},
        "view_box": {"min": [float(v) for v in vlo], "max": [float(v) for v in vhi]},
        "cams": cams,
        "view": initial_view(ref, box),
    }
    with open(os.path.join(args.out_dir, "scene.json"), "w", encoding="utf-8") as f:
        json.dump(scene, f, ensure_ascii=False, indent=1)
    total += os.path.getsize(os.path.join(args.out_dir, "scene.json"))

    print("npz_to_web: %s -> %s: %s, %.2f MB" % (
        sid, args.out_dir, ", ".join("%s %d" % (m["key"], m["n"]) for m in methods), total / 1048576.0))
    if total > BUDGET_BYTES:
        print("npz_to_web: warning: %.1f MB is over the 26 MB page budget per sample" % (total / 1048576.0),
              file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
