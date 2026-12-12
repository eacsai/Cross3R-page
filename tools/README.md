# Page tools

Python 3 with numpy and Pillow (tested with Python 3.12, numpy 2.5, Pillow 13).

1. Convert each comparison sample (clouds/*.npz, inputs/*.png, meta.json) into the page format:

       python tools/npz_to_web.py SAMPLE_DIR static/demo/<sid>

   This writes scene.json, one <method>.bin per method (uint16 xyz quantised to the scene
   bounding box, then uint8 rgb) and 256 px thumbnails. scene.json also holds the initial view
   (view.target, view.position, view.up and view.fov_deg, the vertical field of view the page
   uses for its camera). The view looks at the ground truth, or at the Cross3R cloud when the
   ground truth is missing or empty; the tool stops with a message when neither has a point.
   When SAMPLE_DIR/clouds/report.json gives the plain crop box (crop_half_width_m, z_range_m),
   scene.json also holds view_box, the box of the points inside it, and the initial view uses
   only those points: the page frames the scene and sizes points and cameras by view_box, so
   street-view points that the wider ground-view crop keeps far off do not zoom the page out.
   Without that file, view_box is the bounding box of all points.

2. List the samples the page shows, in order:

       python tools/build_manifest.py static/demo --order <sid> <sid> ...

   Sample ids must be unique: the tool stops with a message when two folders carry the same sid.

The page loads a sample's point clouds only when the sample is selected and the viewer is on screen.
It draws every cloud of a sample, in both viewers, with one point size set by the sample's densest cloud.
