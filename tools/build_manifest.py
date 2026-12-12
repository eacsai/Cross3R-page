#!/usr/bin/env python3
"""Write the sample list the project page reads.

Usage:
    python tools/build_manifest.py DEMO_DIR [--order SID [SID ...]] [--out MANIFEST]

DEMO_DIR holds one folder per sample written by npz_to_web.py (each with scene.json); sample ids (sid) must be unique.
MANIFEST defaults to DEMO_DIR/manifest.json; each entry's "dir" is relative to the manifest:
    {"samples": [{"sid", "title", "region", "dir", "inputs"}]}
The page reads static/demo/manifest.json (index.html?dev=1 reads dev/manifest.json).
"""

import argparse
import json
import os
import sys


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("demo_dir")
    ap.add_argument("--order", nargs="+", help="sample ids in display order (default: sorted)")
    ap.add_argument("--out", help="manifest path (default: DEMO_DIR/manifest.json)")
    args = ap.parse_args(argv)

    out = args.out or os.path.join(args.demo_dir, "manifest.json")
    found = {}
    for name in sorted(os.listdir(args.demo_dir)):
        path = os.path.join(args.demo_dir, name, "scene.json")
        if os.path.isfile(path):
            with open(path, encoding="utf-8") as f:
                scene = json.load(f)
            sid = scene.get("sid", name)
            folder = os.path.join(args.demo_dir, name)
            if sid in found:
                sys.exit("build_manifest: sid %r is in both %s and %s" % (sid, found[sid][0], folder))
            found[sid] = (folder, scene)
    order = args.order or sorted(found)
    missing = [s for s in order if s not in found]
    if missing:
        sys.exit("build_manifest: no scene.json for %s" % missing)
    base = os.path.dirname(os.path.abspath(out))
    samples = []
    for sid in order:
        folder, scene = found[sid]
        rel = os.path.relpath(os.path.abspath(folder), base).replace(os.sep, "/") + "/"
        samples.append({"sid": sid, "title": scene.get("title", sid), "region": scene.get("region", ""),
                        "dir": rel, "inputs": scene.get("inputs", {})})
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"samples": samples}, f, ensure_ascii=False, indent=1)
    print("build_manifest: %d samples -> %s" % (len(samples), out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
