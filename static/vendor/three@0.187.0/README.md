three.js 0.187.0 (MIT licence, see LICENSE), copied from the npm package "three@0.187.0".
The page loads the same version from cdn.jsdelivr.net through the import map in index.html and
falls back to these files when the CDN cannot be reached.
Changes to the copied files:
- examples/jsm/controls/OrbitControls.js imports '../../../build/three.module.js' instead of the bare
  specifier 'three', so it loads without the import map.
- build/three.core.js: one documentation-link line was removed from a comment; no code changed.
