# Changelog

All notable changes to `@jax-data-science/sci-image-visualizer`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Entries before 0.2.7 were reconstructed from the git history at the time this
file was added.

## [Unreleased]

## [0.27.0] — 2027-01-01

### Added

- **Dockable panels** (#112): a host can place the viewer's modeless panels in its own layout, as tabs, split panes or
  floating windows, by providing the new optional `PANEL_DOCK_PORT`. It covers Channels & Histogram, the Region
  Editor, Spatial omics and its chart windows, contributed plot modes' panels and dialog tools. The host gets a
  plain DOM element per panel (`DockablePanel`). A docked dialog tool's `mount` runs once its panel is first on
  screen, at its docked size. Without the port the panels are floating dialogs, as before.
- **Panels in their own browser windows:** a host whose layout can move a docked panel to another window (dockview's
  popout windows) calls the new `connectPanelWindow(window)`. It gives the window the page's styles and theme and
  keeps them in step. A panel's dropdowns, menus, dialogs, colour pickers, tooltips and charts work in the window it is in.
- Example: `?dock=1` docks the panels with dockview; a button on each tab opens it in a new window.

### Changed

- The toolbar buttons of Channels & Histogram, the Region Editor and Spatial omics bring their panel to the front
  when it is already open.
- So do **Cell Segmentation**'s button and those of contributed dialog tools. A second click used to close the
  dialog; close it with its ✕ instead. These buttons are no longer highlighted while their dialog is open.

### Fixed

- **A scan on a white background was a solid white box in the volume and isosurface views** (napari-js, #166), as the
  brightfield eMouse Atlas stacks are. A volume is as opaque as it is bright, so the background hid the object.
  A single-channel stack with a bright, even background is now drawn from its negative: the background is empty
  and the darkest tissue is the brightest. The histogram, the Min / Max window and the sections beside the
  volume keep the image's values, and **Invert** gives the tissue its own shades back.
- **Volumes, isosurfaces and 3D scatters opened upside down** (#168) compared with the 2D slices, seen from behind the last slice
  (napari-js). They now open from the first slice's side, with the image's top on top. The specimen is turned,
  not mirrored. Going back from Orbital to Turntable rotation levels them the same way up.
- **An isosurface was almost black from one side** (#168): it is now lit from the camera (napari-js 0.21.1), so its
  shading follows the view.
- **Volumes and isosurfaces changed look along the edges of their box**, as if the 3D axes altered them (napari-js
  0.21.2). They are now sampled evenly across the picture. Isosurfaces are also smoother, without the wood-grain
  pattern, and a little darker.
- **Spatial omics 3D** drew its volumes too dark (napari-js 0.21.2): the reference, density and gene volumes are brighter.

## [0.26.0] — 2026-12-24

### Added

- **Draw a line** region tool (#153), before **Draw a polyline**: press where the line starts, drag, and
  release where it ends, for a straight line with a vertex at each end. In every view that has the
  polyline tool, and in the canvas context menu; shortcut **L**. It is an open line like a polyline (a GeoJSON
  `LineString`). New `RegionToolMode` `'drawline'`; Plotly's `drawline` shapes are read as two-vertex lines.
- Region Editor table: a line or polyline shows its **length** (px, or µm / mm with a pixel size) instead of
  an area; the column is titled **Length**, or **Surface / Length** on a mixed page (#153).
- **Draw a polygon**, **Add a vertex** and **Delete a vertex** in every 2D view (#153): Heatmap and Contour
  (Plotly) get them as canvas tools, and the toolbar and canvas context menu now offer them in Spatial omics
  2D and the napari-js image too; they were only in the Image view and the slice editor. A double-click now
  also closes a polygon in the Image view, as it already did in napari-js. New
  `ICoordinateTransform.dataToClient` (optional) and `VERTEX_CANVAS_TOOL_IDS`.
- **Same scale for all slices**, a switch in **Channels & Histogram** for single-channel stacks above 8 bits in
  the napari-js views (#158). On by default in the volume views, off by default in 2D. It needs a tile server that
  knows `stackWindow=true` on `/tile` and `/histogram`; an older one ignores it. New optional members:
  `IChannelHistogramApi.getStackWindow$`, `setStackWindow` and `getHistogramChanges$`,
  `IViewerBackend.getStackWindow`, and `IHistogram.windowMin` / `windowMax` / `windowUnavailable` / `volume`.
- Example tile server: serves 16-bit NIfTI volumes (`$STACK_DIR/<name>.nii`) with a `/histogram` endpoint, and
  `npm run fetch-mouse-atlas` fetches the eMouseAtlas TS23 and TS25 embryos (#158).
- The **brush** shows its diameter as a red circle around the pointer, following the size and the zoom
  (#148).

### Changed

- **Segmentation reads the image at the scale its models were trained for, whatever the zoom.** In Cell
  Segmentation, a click or a rectangle is segmented from the 768 × 768 full-resolution pixels around it (micro-sam's
  own limit before it tiles an image), and from more when the object is larger; Cellpose-SAM reads the view at full
  resolution in overlapping tiles with its cells at 30 px, and drops masks narrower than a third of a cell. They read
  the screen's pixels before, so small objects were missed zoomed out. Without a tile server, or with adjusted
  channels, the screen's pixels are still used.
- **Cell Segmentation** is right of **Channels & Histogram** in the toolbar, and works in every view with region
  tools: Heatmap, Contour, Spatial omics 2D and the slice editor too, not only the Image view. A contributed dialog
  tool can do the same with `regionViews: true`. Its dialog opens on the left (a contributed tool's with
  `dialog.position: 'left'`), clear of the Region Editor on the right.
- Cell Segmentation has **Segment rectangles**, under Interactive segmentation: the one object in each drawn
  rectangle, with any SAM model, micro-sam2 included.
- Shortcuts: **P** is now **Draw a polyline** (was **L**), **L** **Draw a line**, and **H** **Pan** (was **P**)
  (#153).
- The **brush** extends and merges regions only from a selected region: a stroke that starts inside a
  selected region extends it and merges the regions it paints over (a region that only overlapped the
  selected one is kept). Any other stroke, including one started on a
  region that isn't selected, is a new region of its own that may overlap others, and the regions it crosses
  are left as they are. The region being painted stays active until another tool is picked, so the next
  stroke started inside it continues it. Shift-erasing works on any region under the pointer. Painting a
  pixel-classification class keeps the earlier behaviour: its strokes extend and merge the class's scribbles
  without a selection (#148).
- The browser segmentation tools (SAM, µSAM2, micro-sam, patho-sam) log only onnxruntime-web's errors to the
  browser console. Its warnings were notes, such as "Some nodes were not assigned to the preferred execution
  providers" for every model loaded on WebGPU, where it runs shape calculations on the CPU on purpose.
- **Click objects** (Cell Segmentation, Interactive segmentation) leaves no dots on the image, and the **Clear clicks** button is gone: it removed the outlines too. Undo or delete an outline to remove
  its object; one whose outline is gone is no longer followed by **Propagate through z** or **Track forward**. Esc
  turns **Click objects** off.
- **Segment slice** and **Segment stack (3-D)** add their outlines to those already there; they replaced an earlier
  automatic run's in the same area. Undo the earlier run, or delete its outlines in the Region Editor, to keep one.
- **Object classification describes each object at full resolution, whatever the zoom**: it read the view as displayed,
  so small objects were described with their neighbours, or not at all, zoomed out, and a classifier fitted only the
  zoom it was trained at. Areas are in image pixels, overlapping outlines are each described whole, and training uses every
  label of the slice. An object is read once, so correcting a label and training again is quick. Train again
  the classifiers exported before. Without a tile server, or with adjusted channels, the view is still read.

### Removed

- The toolbar's **Segment with SAM (box prompt)**, **SAM point prompts** with its model picker, and
  **Cellpose-SAM**: Cell Segmentation has all three, with every model. Like the toolbar's, its Cellpose-SAM adds
  to the outlines already there.
- Their API: `IVisualizer.segmentRectangles`, `segmentRectanglesCellpose`, `segmentViewCellpose`, `setSamModel`,
  `setSamPointMode`, `commitSamPoints` and `clearSamPoints`, `CellposeRunOptions`, the canvas tool id `'samPoint'`,
  and the exports `CellposeToolContribution`, `CELLPOSE_TOOL_ID` and `CELLPOSE_REGION_SOURCE`. Run tools a host
  contributes on `TOOLBAR_TOOLS` stay in the toolbar.

### Fixed

- **Deleting a region in a volume view left its volume in 3D.** A row of the Region Editor's table is then the
  volume of its class, but only its region on the slice shown was deleted, and the surface was rebuilt from the
  others. The row's bin, **Delete selected**, **Delete all regions**, the toolbar's bin and the Delete key now delete
  the volume. With the slice pane open, the toolbar's bin and the Delete key still delete from the slice alone.
  A region drawn while a large region set is still being read for the deletion is kept.
- **Undo and redo reach every region edit on a stack.** Showing another slice, or a segmentation or object
  classification through the stack, emptied the undo history. It now holds every slice, a run through the stack is
  one step, and undoing an edit made on another slice shows that slice. Deleting, recolouring or renaming a class,
  and labelling or classifying objects, are undone too: the class list, or the objects' classes, used to stay changed.
- **Labelling a nucleus inside its cell labelled the cell** in Object classification when the cell was segmented
  after the nucleus, and labelling a cell removed the dot of a nucleus inside it. A click now labels the smallest
  object under it.
- Esc while clicking objects or labelling them in Cell Segmentation closed the dialog; it now only stops the clicks.
- **micro-sam2 propagation** through z and t follows micro-sam's memory handling: the prompted slice's mask enters
  memory unbinarised, and the pass towards slice 0 forgets only the tracked slices within 7 of the prompt instead
  of all of them. Masks away from the prompted slice can change slightly.
- **White slabs in the volume of a 16-bit stack** (#158). The server converts each slice from its own darkest to
  its own brightest value, so one slice with extreme values had its background drawn nearly white. The volume
  views now ask for one scale over the whole stack, and Auto puts Min above a volume's background.
- **Channels & Histogram follows the slice** (#158). The histogram, the slider range and **Auto** kept working
  with the slice the dialog was opened on until it was closed and opened again.
- Browser example: the slices of a 16-bit TIFF stack share one scale too (#158).
- Example tile server: `GET /stacks` reports a grey stack's one channel, also when its slices are saved as RGB, so
  the browser example offers Volume, Isosurface and Contour for the micro-sam stacks.
- **Contour** no longer freezes the page on a noisy image, such as a micro-CT slice, when the contrast or the
  slice changes. The contours are of the lightly smoothed image, so noise no longer gets thousands of lines of
  its own, and dragging Min or Max redraws them at most once per frame.
- **A selected polyline is no longer filled** (#153). The Image view filled the area between a selected
  polyline's ends, in both region looks; an open line or polyline is now only outlined.
- Region Editor table: a polyline no longer shows an area (the shoelace of its open outline), and areas,
  lengths and volumes are in µm / mm units whenever the viewer's scale bar knows the pixel size, not
  only when the image metadata declares it (#153).
- Region Editor paginator: stays on one line, and its rows-per-page list opens over the editor instead of
  being cut off by it (#153).
- **Manage annotation classes** opens at once with thousands of classes: the class rows are paged (10, 20 or
  50 per page) instead of all being built when the dialog opens, which froze the page (#153).
- **Fit to view** in Heatmap shows the whole image again after a high-definition zoom; it used to stay on the
  zoomed area (#155). A zoom still loading when you click it is dropped rather than shown afterwards, and in
  the Image view it is no longer undone by the view kept from Heatmap while the viewer settles.
- A region drawn in Heatmap (or another Plotly 2D view) starts with the class **Region**, as in the Image view;
  it used to get the class "legend", which showed as an empty class in the Region Editor (#155).
- Switching plot type between Image and Heatmap on the same image keeps the part of the image on screen, so
  regions drawn in one view are where you left them in the other. Each view used to open on its own view (#155).
- Clicking an open dialog brings it in front of the others. Overlapping dialogs used to stay in the order they
  were opened, so one opened earlier could not be brought back to the front (#155).
- A dialog already in front of the others is no longer raised again when you click in it after a dropdown list
  or a tooltip has shown above it. Each such click pushed its z-index up by about 1,100, and the raise put the
  dialog over a tooltip still showing for the control you clicked (#155).
- Regions drawn or painted past the image's edge stop at it, in the Image, Heatmap and Contour views: a
  rectangle, line, polyline, freeform or polygon is cut at the edge (one region per part on the image), a
  brush or wand stroke is cleared off the image, and a shape wholly off the image draws nothing (#148). New
  `RegionStore.setDrawExtent` / `addDrawnRegion` and `CanvasToolHost.getDrawExtent`.

## [0.25.0] — 2026-12-22

### Added

- Cell Segmentation dialog: **Maximum object size** and **Outline simplification** for every model's
  automatic segmentation, next to the minimum size, and patho-sam's **Foreground smoothing** and
  **Distance smoothing**. The sizes are in µm² and µm when the image reports its pixel size (with the
  size in image pixels shown), else in image pixels, and no longer depend on the zoom.
- Cellpose-SAM toolbar tool: **Minimum** and **Maximum cell size** in **Set cell diameter…**, in µm²
  with a pixel size, else in pixels. `segmentViewCellpose` and `segmentRectanglesCellpose` take them as
  `minAreaPx` / `maxAreaPx` (`CellposeRunOptions`).

### Changed

- **The SAM segmentation dialog is now called Cell Segmentation** (Image view): its toolbar label,
  tooltip and dialog title, and the user guide's sections about it. Its toolbar button shows
  Cellpose-SAM's cells icon instead of the sparkles. Nothing else changes: the tool's id, its
  models and the API keep their names.

### Fixed

- **Channels & Histogram:** the colormap list no longer gets cut off at the bottom of the
  dialog. It now opens on top of the dialog, upward when there is no room below.
- **Orbital and Turntable rotation differ in the WebGPU 3D views, and neither has a vertical limit** (#150).
  Both were the same turntable, which stopped at straight above and straight below. **Turntable** now
  tilts all the way over; **Orbital** turns freely around the screen's axes, and choosing Turntable
  again sets the scene upright. Needs napari-js 0.21.
- Changing **Res** in a 3D view keeps the selected camera tool: dragging went back to the turntable
  while the toolbar still showed the other tool.

## [0.24.0] — 2026-12-21

### Added

- **micro-sam2 in the browser** (#137). Six micro-sam2 models (SAM 2.1 Hiera, fine-tuned by micro-sam:
  Hiera-T/S/B+/L for cells, Hiera-S for EM mitochondria and EM nuclei; fp16 weights) join the SAM model
  picker, so **Segment** and **SAM point prompts** work with them as with the micro-sam v1 models. The
  v1 models stay, and micro-sam ViT-T stays the default of the SAM tools.
- **The SAM segmentation tool** (<i class="pi pi-sparkles"></i>, Image view): a dialog with
  - **a choice of models**: the six micro-sam2 models, the Segment toolbar's micro-sam (ViT-T, ViT-B) and
    patho-sam (ViT-B, int8) models, and Cellpose-SAM, grouped by what they can do, each with an info icon
    whose tooltip describes it (as the toolbar's model menus). micro-sam has no
    automatic segmentation (its instance decoders are not exported): with it
    **Segment slice** and **Segment stack** segment each drawn rectangle as the toolbar's **Segment** does
    (one box prompt each, the same code), on the slice or on every slice of the stack; they also take
    clicks, follow objects and feed the classifiers. Cellpose-SAM segments automatically and takes no
    prompts; its parameters are the cell diameter and the cell-probability threshold, and the classifiers
    then use the default micro-sam2 model's features. The diameter is in µm when the image reports its
    pixel size (10 µm by default, shown with what it is in pixels of the image, as the Segment toolbar's
    Cellpose-SAM), else in image pixels; 0 segments the view as it is;
  - **a choice of channels** for a multichannel (non-RGB) image, such as fluorescence channels: up to
    three, read on their own (the tile server's per-channel tiles, or a serverless image's channel files)
    and laid in red, green and blue in the order chosen, as micro-sam maps an image's channels (one is
    read as gray). Every run reads them, whatever the display shows: segmentation, tracking and the
    classifiers. Hidden for an RGB image;
  - **automatic segmentation** of the view, or inside drawn rectangles as with Cellpose-SAM (a
    rectangle is read with a margin of context, so one drawn tight around a single cell finds it; its
    objects are those centred in it, whole, and take its label and colour), on the slice on screen or through the whole stack in 3-D (micro-sam2's UniSAM2 head, with micro-sam's
    post-processing ported to JavaScript and each model's default parameters). With Cellpose-SAM a stack
    is segmented slice by slice and the slices' objects joined where they overlap (Cellpose's
    `stitch_threshold`, 0.25), so an object keeps its id through the stack;
  - **patho-sam automatic segmentation**: every nucleus of the view, with micro-sam's instance (AIS)
    decoder exported to ONNX (fp16, ~22 MB, downloaded on first use) and micro-sam's seeded watershed from
    the centre and boundary distances ported to JavaScript; its parameters are micro-sam's (foreground,
    centre- and boundary-distance thresholds, minimum size). The decoder runs as micro-sam runs it (its
    BatchNorms on the image's own statistics), and on an H&E view it finds the nuclei micro-sam finds.
    Rectangles work as with micro-sam2, and a stack is segmented slice by slice and joined as with
    Cellpose-SAM. patho-sam ViT-B's encoder is now `encoder.fp16w.onnx`: fp16 weights computed in fp32,
    the same download, because the fully fp16 encoder drifts on WebGPU (embedding off by up to 0.6),
    which prompts tolerate but the decoder does not (305 nuclei instead of ~490);
  - **click prompts** (**Click objects**, under **Interactive segmentation**, as micro-sam's napari
    plugin): one click on an object puts a green dot where it landed and segments the object at once;
    Shift- or Alt-click leaves a point out of the last object (a red dot), and Esc clears the clicks.
    For a stack, rectangles drawn around objects can be followed too;
  - **a stack's controls only for a stack**: **Segment stack (3-D)**, the 2-D / 3-D choice of the
    parameters, the **Interactive 3-D and tracking** section and **Apply to all slices** show only when
    the image open is a stack;
  - **interactive 3-D**: the objects clicked or boxed on one slice are segmented on every slice,
    propagating both ways along z with SAM2's memory, with progress and **Cancel**. micro-sam and patho-sam,
    without that memory, carry each object's mask on to the next slice as its prompt (its box and an inner
    point), as micro-sam's 3-D annotator does, until it is gone or changes too much (IoU below 0.8 in z,
    0.5 in time);
  - **interactive tracking**: the clicked or boxed objects are followed forward through the frames, each
    object one track (`properties.trackId`);
  - **pixel classification**, as micro-sam's: paint a few strokes of each class with the brush, train a
    random forest on the model's features and get class regions, shown filled in their class colours (a
    class map; **Filled classes** switches back to outlines, **Opacity** sets the fill, in both
    classification sections). Class boundaries run where the class
    probabilities, interpolated between the feature grid's cells, cross: smooth edges, not the cells'
    squares (each cell keeps its class at its centre). Once classified, the class map follows the
    view (**Extend to the view**, on by default): panned or zoomed out, the parts of the view not yet
    classified are classified in tiles the size of the view classified, read at its scale (from the tile
    server or the chosen channels; else from the screen) and normalised with the intensities of the view
    classified (as micro-sam normalises the whole image before tiling), nearest the centre first, up to
    24 tiles a move. The classified tiles in view are then traced as one class map, so a class spread over
    several tiles is one region, without the tiles' edges.
    **Apply to all slices** classifies every slice of a stack (micro-sam's Apply to Volume), and
    **Clear annotations** removes the slice's scribbles, **Clear classification** its class regions;
  - **object classification**, as micro-sam's: press a class's **Label**, then click objects on the view:
    each click labels the object under it, marked by a dot in the class colour (selected outlines are
    labelled at once). Train, predict the others (`properties.confidence`), correct and retrain;
    **Classify view** predicts without training again, **Apply to all slices** classifies every slice and
    **Clear annotations** gives the slice's labelled objects back what they were, **Clear
    classification** its predicted objects (a prediction remembers what the object was);
  - **batch classification** (micro-sam's batch annotators): with **Classify each new image or slice**,
    each image or slice opened is classified with the classifier kept, once, its objects segmented first
    when it has none; what is labelled on each image trains the classifier together;
  - **import and export of classifiers** as `*.forest.json`, the format the JIT micro-sam worker reads and
    writes, so a classifier trained in the browser runs on the server and the other way round.
    The pixels come from the library's crop engines: the browser slide-crop Cellpose-SAM uses, and the
    tile server's crop for slices the viewer does not hold. A stack opened from a local folder of images
    is read from its slice files, every slice the same way, so 3-D runs and propagation work on it too.
    A host can hide the tool with `toolbarTools.microSam = false`. The models load through the shared
    SAM session, so the one-model-per-tab rule holds, without changing the model the Segment toolbar
    uses. Cancel stops a run without changing any region.
  - **Objects in 3D.** In the Volume view, the Region Editor's <i class="pi pi-box"></i> button shows every
    object (each class whose regions share one `properties.objectId`, as micro-sam's objects do) as its
    own surface in its colour, rebuilt from its outlines on every slice. Objects a later run adds join
    them. The class list shows few of them, because most objects aren't on the slice on screen.
  - **On the GPU, off the page's thread.** The memory attention, memory encoder, mask decoder and
    UniSAM2 head run on WebGPU where the browser has it (15–20× faster than WASM: a 3-object, 44-slice
    propagation takes seconds where it took minutes), with WASM when it does not; the single-mask
    decoder stays on WASM (its `GatherElements` shader fails on onnxruntime-web 1.26's WebGPU). The
    head is the re-exported one, fetched again once (`unisam2_decoder.fp16w.onnx?v=3`): its Conv3d
    rewritten as Conv2d over the slices, which WebGPU runs, and every tensor of an 8-slice block kept
    under 2 GiB, past which onnxruntime-web's WebGPU returns garbage without an error
    (browser-onnx-tools). A graph that fails on WebGPU is rebuilt on WASM, and a head run larger than
    the GPU's buffers (at most 2 GiB) runs on WASM instead. 3-D automatic segmentation runs on the GPU
    only (a block of 8 slices runs out of WASM memory) and says so when the GPU cannot run it. The outlines and the classifiers (features, training,
    prediction) run in a worker of their own, and the regions are built a few milliseconds at a time.
  - **Cancel stops the work, not just the wait**: the SAM worker stops a cancelled call at its next step
    (between graph runs, and between the post-processing phases) and keeps its model; the classifier
    worker is terminated. `ISamSession` calls take an optional `{ signal }` (`SamCallOptions`).
- **`ISamSession.embed(image, { bounds })`** (`SamEmbedOptions`): a percentile-normalising model
  (micro-sam2) normalises the image with these intensity bounds instead of its own, so the tiles of
  one image are normalised alike.
- **`IVisualizer.getReadableChannels()` and `.readChannelRegion()`** (optional): the channels of a
  multichannel image a tool can read on their own, and an area of chosen channels as gray planes, the
  channel's own values without the display's tints and windows. The OpenSeadragon backend reads them
  from the tile server's per-channel tiles (the coarsest real level that holds the detail) or a
  serverless image's channel files; the routing visualizer forwards them to the region backend.
- **`CellSegmentOptions.cellprobThreshold` and `.signal`**: the cell-probability threshold of a
  Cellpose-SAM run (its flow dynamics' `cellprobThreshold`), and an `AbortSignal` that stops it.
- **µSAM2 vision encoders load in onnxruntime-web**: the SAM2 engine creates the encoder session with
  graph optimizations disabled. onnxruntime-web 1.26 refuses every SAM 2.1 / µSAM2 vision encoder
  otherwise (`[ShapeInferenceError] Can't merge shape info`); with them off it matches Python
  (browser-onnx-tools #5). The other graphs keep the defaults.
- **`IVisualizer.cropImageRegion(box, z?)`**: the browser slide-crop (`cropImageRegion`, what Cellpose-SAM's
  rectangles are cut with) as an API. It returns the cut-out of a box (data coordinates) from the pixels
  the region tools work on, with its `CropOrigin` `{ x, y, scaleX, scaleY }` (the JIT slide-crop's), or
  null when the box misses the image or slice `z` is not loaded. Plotly, OpenSeadragon and napari-js
  implement it; the router forwards it to the backend regions are edited on.
- **`getRegionPolygons({ byRegion: true })`**: every region, in `getRegions()` order, with its own polygons
  (`RegionPolygons` `{ region, polygons }`; none for an open polyline), on `IRegionStore`, `IVisualizer`
  and the host handle. A host can tell the polygons apart by class (the areas to cut out from the
  prompts, say) without matching the flat list back to the regions by position. Without the option,
  `getRegionPolygons()` is unchanged.
- **Example tile server: micro-sam's sample images.** `scripts/fetch-microsam-samples.mjs` downloads the
  sample data micro-sam's `sample_data.py` names (sha256-checked): LIVECell and HeLa 2-D images, the
  whole-slide example, the image series of the batch annotators, the Lucchi EM volume, the 3-D nucleus
  volume and the DIC-C2DH-HeLa time series. It lays them out as pyramids and stacks, and the browser
  example lists them in its gallery.
- **Example tile server**: stacks of plain image files (`$STACK_DIR`, `GET /stacks`) served slice by
  slice like the slides, and a slide-crop endpoint (`POST /crop`) that returns cut-outs with their
  `CropOrigin`, carries GeoJSON to each cut-out in its coordinates and places results back as
  `<stem>.full-image.geojson`, as jit-service does. The example gallery lists the server's stacks.

### Fixed

- **A stack keeps its regions when you change the plot type.** Switching a z-stack from Image to
  Volume, or changing anything else that redraws the same image (the plot type, the 3D resolution),
  loaded the image's saved regions again on top of the current ones. A stack with no saved file came
  back with every slice empty, so regions drawn, segmented or imported since were lost, both in the
  Region Editor and in the view. The saved regions now load once per image, and what you have stays
  through a redraw. In the Volume view, those regions can be shown in 3D from the Region Editor, as
  regions loaded from a z-indexed GeoJSON can. A tiled stack's quick low-resolution first pass also
  no longer counts as another image, which emptied every slice except the one on screen.
- **Regions come back when you return to an image.** The regions of each image you open are kept
  for the tab, so opening another image and coming back shows them again. For a z-stack, only the
  slice on screen was kept, and coming back loaded the image's saved file over them: a stack came
  back empty, and an image with a saved file lost what was drawn since. Every slice now comes back,
  and the saved file loads once per image (again only if it changed). A stack and its first slice
  opened alone are kept apart. In the example app, the bundled DICOM slices are decoded once per tab,
  so they are recognised when opened again.

## [0.23.0] — 2026-12-04

### Added

- **Auto contrast on open.** A grayscale or multichannel image gets **Auto** on every channel once it is
  drawn, from the histograms it loads anyway: no request is added and the first draw is not delayed (22
  Cytos channels: 3 ms, applied about 0.2 s after the image is up). RGB images keep their colours, and a
  channel already adjusted keeps its window.

### Fixed

- **"Sharpening preview..." no longer stays over a sharp image.** After the full-resolution
  image landed, the badge stayed on screen until something unrelated (a click, a pan) redrew the
  viewer: the flag behind it was cleared, but nothing told the view to update. It now goes as soon as
  the image is sharp (Cytos in the Image view: 2.9 s after opening, where it had stayed up for 40 s and
  more).
- **Cellpose-SAM's cell diameter is in µm in Spatial omics.** The dialog offered only "Cell diameter
  (px)" for a dataset whose tissue image has a pixel size, such as `Cytos-3Prime_HeLa-Tunicamycin.zarr.zip`
  (0.48 µm per pixel, with the scale bar in µm). The tool read the pixel size from the image metadata
  only, which the server leaves empty for these files. It now uses the scale bar's pixel size (the
  tile server's), falling back to the metadata (#128). The visualizer has a new optional
  `getMicronsPerPixel()`. A parameters dialog opened while the image was still loading refreshes its
  fields once it has loaded, so it shows the µm diameter the run uses rather than the px one.
- **Whole-view Cellpose-SAM segments the channels on screen.** Zoomed out past the cells' best scale,
  it fetched the view from the server, whose crop ignores the display: with only **Nucleus** shown in a
  multichannel image it segmented the server's default render, not the nuclei. The server crop is now
  used only when it looks like the view (a grayscale or RGB image shown as it is); otherwise the screen
  pixels are segmented, with the "zoom in" hint when they are coarser than the cells' best scale.
- **Cellpose-SAM no longer removes regions.** A whole-view run replaced the cells of an earlier run in
  the view, so segmenting the nuclei deleted the membranes segmented before. Each run now only adds its
  cells.
- **Cellpose-SAM no longer adds rings on empty background.** It traced small rings in a grid on blank
  areas (about 95 of 106 "cells" in a sparse Cytos view). Masks narrower than a third of the cell
  diameter are now dropped.
- **Renaming a class keeps its regions.** In **Manage annotation classes**, renaming a class (say
  **cell** to **cell membrane**) and applying turned its regions into **Region**: Apply saw a removed
  class and a new one. The regions now take the new name and keep the class colour (an overridden
  colour stays).
- **Min, Max and Gamma respond live on a multichannel image in the Image view.** Each change
  re-tinted every cached tile of every channel loaded so far, hidden ones included: 185 tiles and
  about 0.6 s per change with only Cell-Membrane shown on Cytos. Now only the changed channels that
  are shown are re-tinted, the tiles on screen first (12 tiles, about 50 ms); their other cached
  tiles follow once the changes pause, and a hidden channel is re-tinted when shown. The spinner
  next to the control clears 200 ms after the last change instead of 500 ms.
- **Checkbox labels are back.** PrimeNG 18+ dropped `p-checkbox`'s `label` input, so since the
  PrimeNG 21 upgrade ten checkboxes showed no text: **Log** and **Invert** in Channels & Histogram,
  and in Spatial omics **Detected genes only**, **Colour by these genes**, **Gene map (expression
  field)**, **Volume rendering (interpolate along z)**, **One map section at a time**, **One section
  at a time**, **Cluster density volumes** and **Log scale**. Each is now wrapped in a `<label>`, so
  clicking the text toggles the box too.

### Removed

- **"Export 16-bit TIFF" is hidden in Channels & Histogram**, like "Export composite (PNG)" in
  0.22.5, so the dialog has no export buttons for now. The markup is kept in a comment.

### Changed

- **Invert sits on the Auto / Reset row** in Channels & Histogram, rather than on its own row
  under the histogram. That row now holds only the colormap, for grayscale images.

## [0.22.5] — 2026-12-02

### Removed

- **"Export composite (PNG)" is hidden in Channels & Histogram.** It saved a downscaled copy of large
  images (at most 32 megapixels) rather than the composite at full data resolution. It comes back once
  it exports at full resolution (jit-ui#210). "Export 16-bit TIFF" is unchanged.

## [0.22.4] — 2026-11-26

### Fixed

- **"Delete all regions" asks once.** In a host with two `<visualizer>`s, such as jit-ui's image view
  and pipeline preview, the confirmation opened twice, and the second one could only be closed with its
  X. Each region editor now has its own confirmation.

## [0.22.3] — 2026-11-25

### Changed

- **A dataset with a reference volume opens in Spatial omics.** A dataset registered to a volume and
  with no tissue image, such as the Allen Brain Cell Atlas MERFISH, opened its volume in the Image view,
  so its cells were one pick away. It now opens in Spatial omics over that volume: the slice slider moves
  through the volume and shows the cells in each slice. Image and Spatial omics 3D are still offered.
- **The Spatial omics panel opens with each dataset.** It no longer waits for the toolbar button. Closed,
  it stays closed while the same dataset is shown, and opens again with the next one.

### Added

- **`spatialControlsPosition`** on `<visualizer>`: the side the Spatial omics panel opens on, `'left'`
  (the default) or `'right'`, for a host whose left-hand side holds its own panel.

## [0.22.2] — 2026-11-23

### Fixed

- **Zooming the spatial-omics image keeps every channel, at the best resolution already loaded.**
  While the finer tiles loaded, the image dropped to its coarsest level and showed only its first
  channel, the others appearing as their own tiles arrived. napari-js 0.20.1 fills each loading tile
  from the levels already loaded, for every channel, and stops fetching the tiles the view has left,
  so the tiles on screen arrive sooner. `napari-js` `^0.20.1`.
- **The transcripts' "Colour by" toggle sits beside its label.** It started at the middle of the
  dialog, like the sliders, so "Cluster | Cell type | Gene" ran past the dialog's right edge and was
  cropped. It now follows the label, its buttons on one line, as "Show as" does.

## [0.22.1] — 2026-11-23

### Fixed

- **The heatmap's gene picker behaves as the panel's other gene pickers.** Ticking a gene in "Pick
  genes for the rows" no longer moves it to the top of the list: it stays in place, as in "Show
  observations expressing". Only picked genes a search hides are listed ahead of the matches, so
  their chips keep their labels. The picker also clears its filter when it closes, reopens on the
  head of the gene list, has a clear button, and says "No match" when a search finds nothing.
- **The heatmap's gene picker lists a whole-transcriptome dataset's genes.** A dataset that does not
  inline its gene names offered none to pick from. The picker now uses the same gene list and
  search as the panel's other gene pickers: it searches the data port as you type, and loads the
  whole list the first time it opens.
- **The heatmap's z-score checkbox shows its label again.** PrimeNG 18+ Checkbox has no `label`
  input, so the text was dropped.

### Added

- **The heatmap fits its panel, with every group as a column.** It no longer keeps only the 40
  groups with the strongest signal: every category is a column (`subclass`'s 338 included). It no
  longer grows 24 px per gene, so 500 genes no longer make it 12,000 px tall. In the panel it grows
  up to 560 px; in the detached window, past 12 genes, it fills the window and follows its size.
  Plotly thins the gene and group labels to what fits, and the hover names every cell.
- **Sort orders for the heatmap.**
  - Sort genes: as picked; by peak group, which puts each gene under the group where it is
    highest so the markers form a diagonal; clustered, with similar profiles side by side
    (average linkage); or A–Z.
  - Sort groups: dataset order; clustered; or most cells first.
  - Changing the order redraws the matrix without computing it again. Clustering stops at
    1,000 genes or groups (about 0.25 s); past that, the axis keeps its order and the note
    says so.
- **The heatmap fetches its genes 8 at a time**, instead of one after another. On the dev server,
  500 genes (select all on Visium H&E) now load in about 5 s instead of 40 s. The first failed
  request stops further ones; genes already fetched are kept, and the note says what failed.
- **Select all in the gene pickers.** "Pick genes for the rows", "Show observations expressing" and
  the transcript genes picker have PrimeNG's select-all checkbox in their header. It selects every
  gene in the list, or only the ones the search shows, keeping those already picked. The list holds
  the best 500 matches at most, so on a whole-transcriptome dataset it selects those 500, not every
  gene.

## [0.22.0] — 2026-11-21

### Changed

- **Breaking: Angular 21 and PrimeNG 21 (#90).** The peer dependencies are Angular `^21.0.0`,
  `primeng` `^21.1.0` and `@angular/cdk` `^21.0.0` (a PrimeNG 21 peer). `@angular/animations` is no
  longer a peer: the library does not use it, and PrimeNG 21 animates with CSS. Hosts provide
  PrimeNG's theme as a preset through `providePrimeNG()` (PrimeNG 18 and later ship no theme CSS),
  keep zone.js change detection (`provideZoneChangeDetection()`), and set a font, which PrimeNG 21's
  presets do not. The [host integration guide](docs/guides/host-integration.md) shows the setup.
  Node 20.19 or later.
- **Styles use PrimeNG 21's design tokens** (`--p-primary-color`, `--p-text-muted-color`,
  `--p-content-border-color`, ...) instead of PrimeNG 17's CSS variables, so they follow the host's
  preset and its dark mode. Overrides follow PrimeNG's renamed classes (Select, Popover,
  ToggleSwitch, menu items, paginator).
- Toasts are typed with PrimeNG's `ToastMessageOptions`, the new name of `Message` in
  `primeng/api` (same shape).
- The example app's theme is Lara with a blue primary, the closest preset to saga-blue.
- **The user guide documents only what production users see.** It no longer mentions test mode
  (`?test=1`) or the tools it adds: the intensity profile lines (the "Intensity profile lines" reference
  page, the how-to section, their QA cases and screenshot are removed) and the test-only plot types.
  The Cellpose-SAM diameter menu and floating toolbar screenshots show the current buttons.

## [0.21.0] — 2026-11-20

### Changed

- **One in-browser model per tab, whatever its size (`ModelResidency`).** Before a different
  model is used, every other loaded model is now released, not only those of 1 GB or more. A
  model still stays warm while it is the one in use, and a running use of the old model still
  finishes first. Releasing frees memory only: the download stays in the IndexedDB cache, so the
  next use rebuilds the model from disk without downloading it again.
- `ModelResidency.residentModels()` is replaced by `residentIds()`, which returns the ids.

### Removed

- **The 1 GB residency threshold and the loaded-size estimates:** `ResidentModel.loadedSizeMb`,
  `SamModelDef.loadedSizeMb`, `ModelResidency.setThresholdMb()` / `getThresholdMb()`,
  `setModelResidencyThresholdMb()`, `DEFAULT_MODEL_RESIDENCY_THRESHOLD_MB`,
  `estimateLoadedSizeMb()`, and the unused `ModelResidency.activate()`. Owners now register a
  model with its `id` and `release` only.

## [0.20.4] — 2026-11-20

### Added

- **Cellpose-SAM on the whole view (#97).** Run with no rectangle drawn, Cellpose-SAM segments
  every cell in the view, clipped to the image. With rectangles drawn it segments inside them, as
  before. A re-run replaces the cells it found earlier in the same area (`region.source` is now
  `'cellpose'`); cells elsewhere stay.
- **Cellpose-SAM picks its own resolution (#98).** A new **Cell diameter (µm)** parameter (default
  10 µm), turned into pixels with the image's pixel size, or **Cell diameter (px)** for an image
  without one, sets the resolution Cellpose-SAM works at: cells are brought to ~30 px, its training
  size. The view is read at full resolution (re-cropped on the server when zoomed out,
  `TILE_ACCESS_PORT`; averaged down when zoomed in), and cellpose-js brings cells to 30 px for the
  network and runs the flow dynamics back at full resolution (`resample`), so masks are full
  resolution. Large views are segmented in overlapping tiles (cells on seams kept once), up to
  ~36 MP of full-resolution area and ~40 MP for the network; past that the run reads coarser and
  says to zoom in. Traced outlines are smoothed off their pixel staircase (`smoothPixelRing`), for
  drawn rectangles too. The viewer's zoom does not change.
- **`sampleViewAtScale()`**, the view-sampling helper behind it, exported for run tools that want
  the view at a model's scale (with `currentMicronsPerPixel()`). `ICellSegmenter.segmentCells`
  takes an optional third `CellSegmentOptions` argument (`diameter`, in input pixels),
  `IVisualizer.segmentRectanglesCellpose` an optional `{ diameterPx }`, and the new
  `IVisualizer.segmentViewCellpose({ diameterPx })` runs the whole-view mode on the backend regions
  are edited on (the slice pane while the volume view is split), crop-fetching the slice on screen.

### Fixed

- **napari `getDisplayedSourceRect()` covered less than `getDisplayedPixelData()`.** It returned the
  camera rect clamped to the image while the readback is the whole canvas, so a consumer pairing
  the two (the pipeline's "use current view", the run tools) mapped canvas margins onto the image
  when zoomed out. It now returns the rect captured with the readback, unclamped, as the contract
  and OSD already do.
- **A Cellpose run no longer writes into another image or slice.** A run whose image or slice changed
  before it finished (rectangles or whole view) is discarded instead of committed into the regions
  now on screen.

### Changed

- **The Cellpose button is a split button like the contributed tools:** run ("Segment cells with
  Cellpose-SAM in the displayed view, or in drawn rectangles") and a menu holding **Set cell diameter…**, in place of a parameters button
  (`ToolbarToolContribution.paramsInModelMenu`, new and optional: with one checkpoint the menu is
  just that entry, with several each checkpoint gets it as a submenu; the run tools' model menus
  are now PrimeNG tiered menus).
- **Parameter help behind an info icon.** In the tool parameters dialog, a field's help
  (`ToolParamSpec.tooltip`) is now shown by an ⓘ button beside its label (hover or keyboard focus,
  and announced to screen readers) instead of a hidden hover on the label. Cellpose-SAM's cell
  diameter fields explain how the diameter sets the resolution.
- **The Set cell diameter dialog shows one field:** **Cell diameter (µm)** when the image reports its
  pixel size (its help quotes it), else **Cell diameter (px)**. A run tool picks the fields for the
  image on screen with the new optional `ToolbarToolContribution.paramsFor(viz)`.
- **The SAM point-prompt icon is larger:** its viewBox is cropped to the artwork, so it fills the
  toolbar button like the box-prompt icon. It is listed through the run-tool list
  (`CellposeToolContribution`, order 50), so the toolbar's `segmentCellpose` output is gone. The
  toast is titled "Cellpose-SAM", the tooltip describes the whole-view run, and the cells icon has
  lost its frame.
- **The demo shows "Add an intensity line" only in test mode, as JIT does.** Open it with `?test=1`
  to show the button; without the parameter, or with `?test=0`, it is hidden. The user guide's
  intensity-line pages, QA cases and capture steps say so. The library's default is unchanged
  (`ToolbarToolVisibility.intensityLines` is `true`).

## [0.20.3] — 2026-11-19

### Added

- **`ToolbarToolVisibility.intensityLines`.** Hides the toolbar's "Add an intensity line" button on
  its own, leaving the rest of `specialTools` (plot-type selector, Channels & Histogram, download,
  fit to view) shown. Defaults to `true`, so the toolbar is unchanged unless a host sets it; JIT
  shows the button only in its test mode.

## [0.20.2] — 2026-11-18

### Added

- **One large in-browser model per tab (`ModelResidency`, #101).** A page-wide registry
  (`modelResidency`, injectable as `MODEL_RESIDENCY`) that every browser model registers with:
  SIV's Cellpose and SAM here, and jit-extensions' and the host's models through the exported
  API. A model stays warm while it is the one being used. Before a **different** model is used
  (any other model id), every other loaded model whose loaded size (tab RAM + GPU) is at least
  **1 GB** is released, before the new one loads, and after any run of it in progress finishes.
  The next use rebuilds it from the IndexedDB download cache, so nothing is downloaded again.
  Owners wrap each use — loading as well as running — in `residency.use(id, fn)` (or hold a
  `residency.begin(id)` lease across several steps) and `register()` the model once it is built.
  A use of a model already in use joins it directly, so an owner's nested load never deadlocks
  behind a pending switch.
  The threshold is configurable with `setModelResidencyThresholdMb()`, and
  `estimateLoadedSizeMb()` estimates loaded size from download size for unmeasured models.
- `SamSessionService` is now exported, and `SamModelDef.loadedSizeMb` declares a SAM model's
  loaded size. `SamSessionService.withSession(fn)` holds SAM from acquiring the session through
  every encode and decode; the box and point tools use it.

### Changed

- **Cellpose and SAM release other large models before they load.** Cellpose (~2.4 GB loaded,
  estimated) is released in turn when another model is used. SAM models (estimated under 1 GB)
  stay warm.

## [0.20.1] — 2026-11-17

### Changed

- **Channels & Histogram opens on the left.** The dialog now docks to the left edge of the window
  instead of opening in the middle of the image (still draggable and resizable).

### Fixed

- **"Attempt to draw tile cache … with unsupported type 'rasterBlob'" on opening an image.** A
  recolour invalidation that arrived while tiles were in their first load (the viewer's own on
  `open`, or the channel states an image publishes as it opens) outdated those loads, and
  OpenSeadragon 6.0–6.1 ends an outdated first load without preparing the tile for the drawer.
  The recolour handlers are now attached before the viewer opens its source, and an invalidation
  waits (at most 750 ms) for first loads to settle; those loads already use the current display.
- **Plotly "No DOM element with id 'viz-plot-0' exists on the page".** The Plotly service, a root
  singleton, reset and purged the last plot div by id even when the visualizer that owned it had
  been destroyed or was not attached yet. It now leaves a div that is not on the page alone, and
  relayouts and downloads only a live Plotly graph.

## [0.20.0] — 2026-11-13

### Added

- **User guide (mkdocs).** `docs/user-guide` is a Material for MkDocs site for people using the
  viewer: tutorials, how-to recipes, a reference page per feature (every toolbar button, slider,
  menu entry, shortcut, default and limit), and a QA test plan with numbered cases for verifying a
  release (#91). It is published next to the demo at
  <https://thejacksonlaboratory.github.io/sci-image-visualizer/docs/>, built with `--strict` in CI, and
  ships in the package under `docs/user-guide`, so a host can merge the guide matching the SIV it runs
  into its own site (jit-ui#176). `npm run docs:serve` / `docs:build` preview and build it;
  `docs/user-guide/screenshots.json` lists every screenshot with the steps to reproduce it.
- **`VizConfig.docsUrl`**, `SIV_DOCS_URL` and `sivDocsUrl()`: where the Help buttons point. Default:
  the published guide.

### Changed

- **The Help buttons open the user guide** in a new tab instead of the in-app help dialogs: the
  toolbar's opens the Toolbar reference, the Region Editor's opens the Region Editor reference. The
  `toolbar-help-dialog` and `region-editor-help` components are removed (they were not exported).

### Deprecated

- `ToolbarToolContribution.help` and `ToolbarDialogToolContribution.help`: no longer rendered, since
  the help dialog that listed them is gone. Document a contributed tool in the host's own guide.

### Fixed

- **Lasso on the embedding chart.** Lassoing points in the UMAP, PCA or t-SNE now selects those
  observations on the map. The redraw that fades the rest dropped Plotly's lasso outline, Plotly
  reported that as an empty selection, and the selection was cleared about 50 ms after it was made.
  `PlotlyChartHost` now ignores an empty selection or a deselect while it is drawing; a selection
  with points is still applied, so a second lasso made mid-redraw is not lost. The chosen modebar tool
  (lasso, box, pan) is also kept across that redraw, instead of falling back to zoom.
- **Selection contrast in the embedding chart.** With a selection, each category is drawn as two
  traces: its unselected points faded (opacity 0.08, a per-trace value that `scatter3d` honours
  too), and its selected points at full strength, drawn after every faded trace. A lassoed cluster
  is no longer buried under the faded points of later categories. The faded points keep their
  category's colour.

## [0.19.0] — 2026-11-08

### Added

- **Spatial omics without WebGPU.** When the browser grants no WebGPU adapter, the 2D spatial view
  is drawn on OpenSeadragon with a WebGL2 layer for the observation markers and the gene map, with
  the same colours, gene filter, selection muting, hover tooltip and click-to-select as the napari-js
  view (`implementations/spatial-webgl/`; the marker colouring is now shared through
  `spatial-marker-style.ts`). The Images toggle hides the tissue tiles under it (the
  `WebGlSpatialHost.setImageVisible` hook), and leaving the spatial view gives OpenSeadragon back its
  click-to-zoom and its tiles. Not drawn by the fallback yet: the level-of-detail cell outlines,
  transcripts and density, per-gene marker icons, and datasets that register onto no image.
- **`WEBGPU_PROBE`** token (public API): whether napari-js can run, asked once per page. Override it
  to force the WebGL / OpenSeadragon fallback.
- **Heatmap of all genes.** The spatial charts' Heatmap tab has a "Picked genes / All genes" switch
  where the data source serves it (`SpatialDataPort.getGeneHeatmap` and its siblings, advertised by
  the manifest's `geneHeatmap`). All genes draws every gene of the dataset against every cell on a
  zoomable canvas (`<spatial-gene-heatmap>`): the cells sorted by the groups of the chosen column,
  with its colour bar on top, and the genes ordered by the group where they peak, so the matrix reads
  as a diagonal of marker blocks. The server sends it as tiles at levels of detail: zoomed out, a
  pixel is the mean of a block of cells and genes; zoomed in, a single cell and gene, with their
  names. Scroll zooms (Shift: genes only, Alt: cells only), dragging pans, a double-click resets, the
  tooltip names the gene, cell, group and value, "Find a gene" brings a gene into view, and clicking
  a gene colours the map by it. Its Groups view is each gene's mean per group (z-scored, as
  expression, or over each gene's largest), with the share of the group expressing it. Genes never
  detected are left out by default. Works in the detached chart window too. It loads afresh when the
  same column name means other data (`source`): another dataset with a column of that name, or a
  grouping imported again under its name, whose categories and colours the charts then read again.
- **Wireframe toggle in the Volume and Spatial omics 3D views.** The Surface view's "Toggle
  wireframe" button now shows in these views too. It switches the region classes' 3D surfaces and,
  in Spatial omics 3D, the 3D cells; surfaces added afterwards (a class shown, cells still loading)
  follow it. The button shows the view's own setting, and does nothing until the view is ready (a
  volume still loading), rather than claiming a wireframe over filled surfaces.

### Fixed

- **The napari-js plot types no longer fail outright without WebGPU.** napari-js only records the
  image in `load()`, so a missing WebGPU surfaced in `plot()`, where nothing falls back, and the
  render failed with "the renderer could not draw the image". The router now checks for an adapter
  before routing to napari-js: the 2D types fall back to OpenSeadragon, the 3D types to Plotly.
- **Region Editor class volumes in µm³ over a 3D segmentation.** In Spatial omics 3D, the volumes of
  the classes of a dataset's 3D segmentation were shown in voxels, because the image it is attached
  to has a pixel size but no slice spacing. The editor now takes the slice spacing from the
  segmentation's planes (`getSliceScale$`: their spacing from `sliceZ`, and `micronsPerUnit`), so the
  volumes are in µm³ (or mm³). Planes that are not evenly spaced each count for their share of the
  depth (`planeWeights`), each weight going to its plane by id (`planes[i]`), so a set whose plane
  ids are not 0, 1, 2… is weighted right.

## [0.18.1] — 2026-11-05

### Fixed

- **Observations "Show as" toggle stays on one line.** The Markers / Cell segmentations toggle now
  sits right after its "Show as" label instead of starting at the panel's centre, where it had too
  little room and "Cell segmentations" wrapped under "Markers".

## [0.18.0] — 2026-11-05

### Added

- **Transcripts follow a selection.** With a cell or a cell type selected, in 2D and in 3D, the
  transcripts of the selected cells keep their colour and every other transcript fades (alpha scaled
  to `DEFAULT_MUTED_OPACITY`), as the cells and markers do; zoomed-out density-grid markers, which
  carry no cells, all fade. In 3D only the layer's per-point alphas change, so a selection reads
  nothing again (`fadeOutsideSelection` in `spatial-encoding`).

- **A 3D segmentation's cells as 3D regions in the spatial 3D view.** A dataset whose boundary set
  names its outlines as a region set (`SpatialPolygonTilesMeta.sets[i].regionSource`: every cell
  outlined on every plane it spans, as the MERFISH ileum's) now has that set attached to its image in
  the region editor, over every plane, once the dataset and its image are both on screen
  (`SpatialDataPort.openRegionSet`; `SpatialDataHttpService` opens it at `{base}/regions/{id}/`). In
  spatial 3D the editor offers its classes in 3D, and each cell type is shown as a surface once by
  itself; hiding them, or the editor's own choice, then stands. The image is matched exactly by
  `IImageInfo.imageId` (new, optional: the host's id for it, as `imageRef.imageId` names it); without
  it, by file name, and then only an image that landed under that dataset (or none), so another
  bundle's `plate.ome.tif` still on screen is not taken for it. Back on an image, its set is restored
  with what was deleted from it, not attached again; an image with region sources of its own keeps
  them, and the set is not attached over them.
- **Region surfaces placed by their planes' z.** A region set that says where its planes are
  (`RegionSourceInfo.sliceZ`, in its coordinates' units, with `micronsPerUnit`) has its surfaces placed
  at those planes among the observations in spatial 3D, its pixels taken back through the dataset's
  `imageRef`, so they show over the dataset's own image of one plane, not only over the reference
  volume's stack (`VolumeFrame.planes`). They follow the Z handle as the cloud does.
- **One plane at a time in the 2D spatial view of a 3D assay imaged on one plane.** When that
  region set's planes slice the dataset's image (an image of one plane, as the ileum's projection),
  the slice slider runs over the planes (`IVisualizer.getDatasetPlanes$`, the toolbar's `planeSlices`)
  in the live 2D views, as over a stack: the region editor holds the regions per plane and shows the
  plane's outlines, and the 2D spatial view draws the observations and transcripts nearest that plane
  (each z on one plane, halfway between neighbours; zoomed-out aggregates stay whole). The image keeps
  its one slice. A region drawn there selects within the plane. The Cells panel's boundaries follow
  the plane too: a boundary set that names its region set (as the ileum's "3d boundaries") draws the
  plane's outline of each cell, read from the region set's tiles of that plane and joined to its cell
  by id, in the panel's colouring, groups, draw mode and selection; a set without one keeps one
  outline per cell. While the planes show, that set is the panel's boundaries unless another is
  chosen (a reset view gets it again), and in the 2D spatial view the overlays leave its outlines to
  the cells rather than drawing them a second time (`RegionStore.getDrawnRegionSourceView$`,
  `setRegionSourceDrawn`); the Region Editor still lists them, and the other views draw them.

- **A 3D segmentation's cells one by one in spatial 3D.** Where a class's cells used to be one merged
  surface (every "Macrophage + DC" cell fused into one region), the spatial panel's Cells section,
  now shown in 3D for such a dataset, draws them "By cell type" or as "Individual cells"; a class
  can be set the other way in the Region Editor (its cells toggle beside the 3D one). Each cell is
  its own surface in the panel's Cell Color, its groups and selection; hovering one names it,
  clicking selects it (again: clears). Built so the UI never waits: cells are meshed in a worker of
  their own (`reconstructCellsInWorker`, a few hundred per call, dropped when the view moves on),
  by chunks of the region set's area, coarse everywhere first and finer for the chunks on screen
  as the camera comes close, within a triangle budget; at most 20,000 cells, the nearest the centre
  of the view, the panel saying when some are left out; colour and visibility change no geometry.
  The canvas shows "Cells" loading while they build, the panel how many are shown.
- **3D cells and cell types tell what they are, and a selection fades what it leaves out.** Hovering a cell (drawn by itself,
  or its marker) names its type and id, the colouring's value and a few of its measurements;
  hovering a cell type's surface names the type and how many cells it has. With a selection (a
  cell clicked, a type picked), what it leaves out fades as a picked region fades the others: the
  cell types' surfaces none of it is in, and the individual cells it leaves out, each keeping its
  colour, while the rest come forward. A whole type is selected as before, with the selection tool.
- **Transcripts in selection.** In the spatial panel's Transcripts section, a foldable "Transcripts in
  selection" list (`spatial-selection-transcripts`) gives the transcripts of what is selected, by
  gene, most frequent first, with their total, the cells they lie in and a bar each (and a copy
  button, tab-separated). In spatial 3D they are those of the selected cell (or cells), or of every
  cell of the cell type picked on the canvas, through the whole volume; in the 2D view of a sliced
  dataset, only those on the plane shown, of the selected cells or inside the selected regions (or the
  regions of the picked class). The latest of those selections counts; clearing it goes back to the
  one before. Read from the finest transcript tiles, every gene, and only the tiles the selection
  touches (each molecule names its cell); about 20 M transcripts at most, the list saying when it is a
  lower bound. Counted only while it is unfolded and the Transcripts section open, again as the
  selection, the regions or the plane change (`ISpatialControls.getTranscriptsInSelection$`,
  `TranscriptsInSelection`).
- **Observations in selection.** In the Observations section, a foldable "Observations in selection"
  block (`spatial-selection-observations`) describes the observations of the same selection: how
  many, by the grouping they are coloured by (else the cell types) in the legend's colours, with the
  mean of a few measurements; for one cell, its id, its other groupings and its own values. Every
  observation of the selection in spatial 3D; in the 2D view of a sliced dataset, those on the plane
  shown (a region selects as "Select from ROIs" does there). From the columns alone, nothing more is
  read (`ISpatialControls.getObservationsInSelection$`, `ObservationsInSelection`).

### Fixed

- **3D cells and transcripts: review fixes.**
  - Turning the 3D transcripts off (or hiding every gene shown) no longer lets the next camera move
    draw them again: the last view that drew some is forgotten.
  - Other cell classes, or another dataset, asked for while a 3D cells build was still reading are
    built once that build stops; before, nothing was drawn until the camera or view changed again.
  - A cell chunk's placement that lands after the scene passed the same placement again (as each
    Z-stretch change does) is drawn; and one that lands after the placement it was for was replaced
    no longer drops the replacing one's result.
  - A recolour, opacity or selection change no longer uploads the cells' geometry again: a surface's
    vertices and triangles are set only when they changed.
  - The 3D cells keep to their limits: the first chunk, when over the cell cap or the triangle budget
    by itself, meshes only the cells that fit; chunks over the budget at their coarsest are left out;
    a chunk not yet built meshes at most the cells the cap leaves it; and the plan is made again as
    each chunk's real size is learnt. The status says when cells are left out.
  - The markers are no longer hidden for a dataset's 3D segmentation that is not attached and placed
    (it could not be opened, has no planes, or the image has region sources of its own): the 3D view
    hides them only once the set's planes are known, and the controls offer Cell segmentations in 3D
    only then (`ISpatialControls.getCells3dAvailable$`, new, optional).
  - The dataset cleared, or another selected that names another region set (or none), while its
    image is still plotted takes down what the attached set brought to the views: its planes, and its
    surfaces and cells in 3D (`IVisualizer.releaseDatasetRegionSet`, new, optional). Its regions stay
    the image's, so the same set asked for again is restored as it was.

- **A selected 3D cell or cell type is no longer hidden by the faded ones in front of it.** A
  translucent surface draws only its own nearest faces, so a faded cell in front of the selected one
  in the same chunk hid it. The selected cells are now drawn as an opaque surface of their own per
  chunk, and a selected cell type's surface opaque (`REGION_MESH_SELECTED_OPACITY`, 1) while the
  others are ghosted, so the faded surfaces are blended over the selection and it shows through.

- **Zooming in close in 3D no longer blacks out the far part of the scene.** napari-js puts the
  far plane at four times the camera's distance, so zoomed in on a long section seen at an angle,
  everything past it was cut away behind a straight edge, and one could not get close to a small
  part. The spatial 3D and Volume views keep the whole scene within the depth range
  (`keepSceneInDepth`, the far plane pushed out to the far side of the scene, never nearer than
  napari-js's), until napari-js takes the scene's extent itself.
- **3D transcripts by level of detail, with a loading message.** They were read whole at level 0
  for any view. They are now read at the pyramid level the camera's distance calls for (the
  markers per screen kept about constant: aggregates far out, every molecule close in on a cell),
  only the tiles of the part of the section in view, planned again when the camera rests, the tiles
  cached; "Loading transcripts…" shows on the canvas while they load and draw. "All genes" of a
  large dataset is drawn this way rather than refused.

- **Building the 3D regions no longer holds the UI.** Placing every class's surface in the world
  (hundreds of thousands of vertices each, a second and more for a 3D segmentation's 20 cell types)
  ran on the main thread, and every mesh came back from the worker copied. The vertices are now
  placed in the cells' worker (`placeInWorker`, op `place`), each surface coming up as its own
  placement lands; meshes and placements are handed over, not copied; the individual cells are
  placed there too, and redrawn a few chunks at a time.
- **Cell types picked on the canvas in spatial 3D.** With the selection tool, a click on a cell
  type's surface picks its class, as in the Volume view (the Region Editor highlights it, the
  others fading); spatial 3D had no such picking.

- **The reference volume's checkbox hides it however the 3D view was opened.** A view change while
  the reference volume was still downloading (as the dataset's region set attaching, or the default
  boundaries being chosen, makes one) started a second download and added a second volume layer,
  which the "Reference volume" checkbox never hid. Rebuilds meanwhile now wait for the one load.
- **The spatial panel's Annotations switch hides every class, its eyes showing it.** Switched off in
  the spatial views (2D and 3D, or on entering one switched off), every class is hidden as the Region
  Editor's eyes hide one: its regions in 2D and surfaces in 3D go, and the eyes show it hidden; on
  again, every class is shown. A class's own eye still works in between.

### Removed

- **The 3D "Show" section's Observations checkbox.** It repeated the Observations section's own
  checkbox (its header), which shows and hides the same observations.

### Changed

- **Annotations is now Regions, off by default.** The spatial-omics dialog's Annotations section is
  renamed Regions and moved under the Observations section. Its switch
  (`SpatialViewState.showAnnotations`, now `false` in `DEFAULT_SPATIAL_VIEW`) starts off. As before,
  off hides every class in the Region Editor's list (the drawn regions' and the dataset region set's
  cell types, their surfaces in 3D included), and on shows them all. So in the spatial views they now
  start hidden until it is switched on. Selecting from the regions still works while they are hidden.

- **Observations: shown as Markers or Cell segmentations, with one colouring for both.** In the
  spatial-omics dialog the Observations section's header switch shows or hides the observations
  again. For a dataset with a cell segmentation, a "Show as" toggle picks Markers OR Cell
  segmentations, and the switch shows the one toggled, or none. The renderers draw no markers while
  the cells are drawn (2D and 3D), so the two never show at once. Below the toggle, one "Colour by"
  colours the markers and the cells alike, so they cannot disagree: Group (the groups list that was
  the Cells section's: grouping picker, each group's colour and switch, and now a group's name
  selects its observations, as the key's rows did), Gene, Measurement (a numeric column) or Single
  colour. Each writes `colorBy` and the cells' `cellColorMode` together. `cellColorMode` gains
  `column` (the cells coloured by the numeric column `colorBy` names), and while `colorBy` is null
  with `cellColorMode` `single`, the markers take `cellSingleColor` too. A segmented dataset's
  markers now start coloured by its cells' grouping. The markers' size and opacity, or the cells'
  boundaries, drawing and opacity, follow for the one shown; the Cells section, its "Cell Color" and
  the separate colour-by-column and colour-by-gene pickers are gone.

- **The reference volume is a section of the spatial panel in 3D: Volume.** In the Images section's
  place (Images is 2D's), its header switch shows and hides the volume and its body holds the
  volume's opacity. The Observations section no longer has a "Reference volume" checkbox and
  opacity slider.

- **Up to 22 groups without colours of their own get a colour each.** `DEFAULT_CATEGORICAL_PALETTE`
  keeps its ten colours and gains twelve more after them, so a grouping of 11 to 22 groups (the
  MERFISH ileum's 20 cell types) no longer repeats colours by name hash; past 22 the hash still
  applies. Groupings of ten or fewer, and genes in the first ten slots, keep their colours.

## [0.17.0] — 2026-11-03

### Added

- **Each group's colour in the Cells panel can be changed.** Clicking a group's swatch in the Groups
  list opens the colour picker (hex, presets, reset), as a gene's swatch does. The choice is kept in
  `SpatialViewState.groupColors` (by column, then group) and applies wherever that grouping colours
  anything: cell fills and outlines, observation markers in 2D and 3D, the 3D density volumes,
  transcripts coloured by cell type or by cluster, the legend and the charts
  (`categoryColorsFor`). The colours are cleared when the dataset changes.
- **With "All genes" selected, each gene's colour can be changed.** Each row of the all-genes list
  now has a swatch button that opens the colour picker, showing the gene's colour among every gene
  (its chosen one, else the palette's by its code). Before, only selected genes and marker genes
  could be recoloured. Every gene shares one icon in this mode, so the picker offers colours only.

- **Transcripts in the 3D spatial view.** A dataset whose transcripts carry z (a MERFISH volume) now
  offers the Transcripts panel in 3D, and the cloud draws every molecule of the genes it selects
  (or of "All genes", hidden genes left out) at its own x, y and z, coloured as the panel's Colour by says (cell type, cluster or gene), as in 2D,
  sized and faded by the panel's Size and Opacity, and stretched with the Z handle
  (`Spatial3dTranscripts`). Level 0 is read once per gene selection (at most 4,096 tiles); past
  2,000,000 molecules every k-th is drawn, and "All genes" over that many is not drawn in 3D.

### Changed

- **Dragging the Z handle no longer re-uploads the region surfaces.** In the Volume view and the 3D
  spatial view, every Z-handle move rewrote and re-uploaded each shown region surface's vertices
  (review of #72). The surfaces now keep their geometry in the unstretched box and take the stretch
  as napari-js's `SurfaceLayer.scale3d` (a GPU uniform, picked where drawn); a new box still
  re-places them (`VolumeFrame.zScale`). Requires napari-js 0.20.0.

- **Observation markers are drawn at every zoom.** In 2D, a marker's size is the cell's, so zoomed
  out over a whole Cytos plate or Xenium section every marker fell below a pixel and the
  observations vanished. They are now never drawn smaller than 2 screen pixels
  (`SPATIAL_MARKER_MIN_SCREEN_PX`, applied by napari-js's `PointsLayer.minScreenSize` on the GPU,
  so zooming rebuilds nothing). Markers also stay drawn once cells are big enough to outline: the
  outlines, still at the level of detail the zoom calls for, are drawn over them. Before, the
  markers were hidden whenever outlines were shown. The Observations switch still hides them.
  Requires napari-js 0.20.0.

## [0.16.0] — 2026-11-02

### Added

- **The Transcripts panel's gene lists sort by name or by count.** A "Sort by Name | Count" switch
  over the gene tree orders the selected genes (within each gene group) and the "All genes" list
  by their transcripts in view, most first, ties by name; by name otherwise. The "All genes" list
  is sorted before it is cut to its first 200 rows, so by count those are the most abundant genes
  in view. The switch shows while the renderer reports counts (zoomed in to individual
  transcripts); the counts, and the order, follow the view. The selected genes now list by name
  rather than in the order they were picked; the selection itself keeps its order.

- **Axes and a Z stretch in the 3D spatial view.** The 3D cloud gets the Volume view's coordinate
  axes (X/Y/Z with their lengths, in µm when the dataset declares `micronsPerUnit`) and its in-view
  Z-height handle: drag it up to stretch Z, down to flatten, double-click for the true proportions.
  A tissue section microns thick and millimetres wide is a flat sheet at its true proportions; the
  handle can stand it up to twice its width (at least 10x, at most 1000x). The cloud, the reference
  volume, the density volumes, the gene map and the region surfaces stretch together and nothing is
  re-uploaded while dragging (the cloud through napari-js's `Points3DLayer.scale3d`). The Z label
  keeps the true depth and says how much it is stretched. The stretch is kept across re-plots
  (`NapariSettings.spatialZScale`). The toolbar's axes toggle, drag modes and Reset camera now work
  in this view too.

### Changed

- **The 3D cloud is centred in its box even without a reference volume.** Its box is then the
  density grid's (measured from the coordinate origin, as a volume's is), which the axes are drawn on
  and the Z stretch works about. It used to sit at its own coordinates until a density volume was
  shown. A reference volume that fails to load still gives the cloud its box.

- **napari-js `^0.19.0`** (from `^0.18.0`): `Points3DLayer.scale3d`, which the 3D Z stretch uses, and
  exact fills for shapes that are not star-convex (a Cytos well's cell and nucleus outlines no longer
  streak across their neighbours).

### Fixed

- **The 3D axes toggle shows only in the views that draw axes**: napari-js's volume, isosurface and
  surface, and the 3D spatial cloud. It also showed in napari-js's 2D image, 2D scatter and 3D
  scatter, which have no axes, and did nothing there.

## [0.15.0] — 2026-10-30

### Added

- **The Channels pane lists an image's channels as a tree of the groups its metadata puts them in.**
  A Cytos plate's 22 channels show under Cell Paint (with its backgrounds) and Protein IF, the
  proteins by panel (Expanded Morphology, Alternative Morphology, Cell Signaling), as CytoCanvas
  lists them. A group shows how many channels it holds, folds open or shut, and its checkbox shows
  or hides all of them; a channel is selected and edited as before. `IChannelInfo.group` (and
  `IChannelState.group`) is a channel's group path, outermost first, from the descriptor
  (jit-service's `/tiles/info` reads it from the OME-TIFF's channel annotations); an image whose
  channels have none is the flat list it was.

### Changed

- **Two boundary sets are two switches in the Cells section**, as CytoCanvas's "Cell Boundaries"
  and "Nuclear Boundaries": either, both or neither drawn (`cellSet` and `showCells`, as the
  one-of choice set them). A dataset of more than two sets keeps the one-of choice.

## [0.14.0] — 2026-10-30

### Added

- **"All genes" lists its genes in the Transcripts gene tree.** With "All genes" on, the "Genes"
  root expands (closed at first) to every gene of the dataset, filtered by name past 200 rows, with
  each gene's colour and transcripts in view. A gene's eye hides it once the markers are individual
  transcripts (grouped markers mix genes); in Density mode, whose one raster holds every gene, the
  eyes are disabled and the tree says why. This needs `SpatialTranscriptTilesMeta.genes`, the
  genes the all-gene tiles' codes index, in code order. Without it, the tree lists
  `features.names` with the eyes disabled. "All genes" keeps its hidden genes in a list of its
  own, `SpatialViewState.transcriptAllGenesHidden`, apart from the selection's
  `transcriptHiddenGenes`. Led by `'*'`, it lists the genes still shown, so showing one gene of
  thousands stores one name.
- **Observations can be shown by the genes they express, each gene in a colour and icon of its
  own.** "Show observations expressing" in the spatial-omics Observations section picks one gene or
  several, and only the observations with a value above 0 for them are drawn: for any of the genes,
  or with "All genes" for every one. The rest are hidden: their markers in 2D and in the 3D cloud,
  their cell outlines, and the transcripts assigned to them, as for a group switched off. Each
  picked gene has a colour (the palette's by default) and, on the 2D markers, an icon (a circle by
  default), edited from the gene's swatch in the dropdown or in the list of picked genes under it;
  "Colour by these genes" (on by default) draws each observation in the colour and icon of the picked
  gene it expresses most relative to that gene's highest value, and off, "Colour by column/gene"
  applies. A failed expression read never drops the filter: the observations stay as last drawn and
  the panel says so, with "Try again"; a failed colour falls back as any colour does. The transcript
  density map, and transcripts grouped by area when zoomed out, carry no cells to filter by, so they
  are hidden while the filter is on, and the Transcripts panel says why. `SpatialViewState` gains
  `observationGenes`, `observationGenesMatch`, `observationGenesColorBy`, `observationGeneColors` and
  `observationGeneGlyphs`; a new dataset clears the genes. `ISpatialControls.getGeneFilterFailed$`
  reports a filter that could not be applied.
- **One icon and colour picker for a gene, shared.** `spatial-gene-style` is the popover the
  transcripts gene tree and the picked observation genes both open; the gene tree's own copy is gone.

### Changed

- **An image with many channels starts with only its first four visible**
  (`DEFAULT_VISIBLE_CHANNELS`). Each visible channel is drawn from tiles of its own, so a 22-channel
  plate (Element's Cytos) showed every channel at once and asked the server for 22 tiles per position
  on every pan and zoom. The other channels start hidden, fetch no tiles, and show with their eye
  toggle. An image with four channels or fewer shows them all, as before. `IChannelInfo.visible`
  lets a descriptor say which channels start visible; `defaultChannelVisible` is the rule.

### Fixed

- **The Channels pane names each channel as the image does.** A host's image metadata (jit-ui's
  `/metadata`) carries no channel names, so a multichannel image's channels showed as "Channel 1",
  "Channel 2"… although its tile descriptor (`/tiles/info`) names them from the file, as an
  OME-TIFF's are (Cytos's "Mitochondria", "Cell-Membrane", "Actin"…). The store now takes the
  descriptor's names and tints for the channels the host left unnamed
  (`VisualizerStore.adoptChannelInfo`, from OSD and the napari-js 2D view); the host's own names, and
  a name or tint edited in the pane, are kept.
- **Spatial omics keeps a multichannel tissue's hidden channels hidden.** Showing the tissue of a
  dataset that brings one set every image layer visible, so a 22-channel plate opened with all 22
  drawn (and their tiles fetched) although only four were on, until a channel was clicked. The
  channel states now decide which layers draw (`Image2dScene.reapplyDisplayState`); an RGB image's
  composite layer likewise stays hidden under its band layers.
- **The gene tree's root eye hides "All genes" instead of leaving it.** It used to switch "All
  genes" off, which fell back to the chosen genes. On a dataset with no marker genes that list was
  empty, so the eye seemed to turn every transcript off for good. It now hides or shows every
  transcript (`transcriptAllGenesHidden: ['*']`), points and density map alike. The '±' button
  still leaves "All genes".
- **"Colour by" works on datasets without cell types.** `cellTypeColumnFor` no longer picks a
  categorical column of one category, such as the `region` column a SpatialData table links its
  cells to their shapes with. That column is still used when chosen explicitly. A Vizgen MERSCOPE
  dataset took `region` for its cell types, so every transcript was drawn in the palette's first
  colour (blue) whatever was chosen. With no cell types, the Transcripts panel no longer offers
  "Cell type" and colours by gene instead. All-gene bins, which mix genes, are drawn in one colour
  until you zoom in, and the panel says so.

## [0.13.0] — 2026-10-22

### Added

- **"Select from ROIs" selects inside region volumes in Spatial omics 3D.** With classes picked in
  the Region Editor (a class tree node with its subclasses, or a surface clicked in 3D), the
  button selects the cells inside those classes' volumes, through every section of the dataset's
  reference volume, as their reconstructions show them; the panel says which classes it will use.
  Drawing a region replaces the pick, and the button selects by the lassos again. Needs the regions
  on the reference volume's stack (as the 3D surfaces do); with classes picked that are not, the
  panel says it selects by the lassos instead. `ISpatialControls.roiSelectionMode()` is the one rule
  the selection runs by and the panel describes it by. `ISpatialControls.getPickedRegionClasses$`
  and `IRegionEditorApi.getPickedRegionClasses$` report the pick.

### Changed

- `ISpatialControls.selectFromRegions()` resolves its count (`Promise<number | null>`): the
  classes' outlines are read from their region sources. It resolves null, publishing nothing, when
  it was superseded while they were read (a newer selection or Clear, another dataset, view or
  pick), so a slow read never overwrites what the user did since. `SpatialSelectionStore.revision()`
  counts the writes it compares.

### Fixed

- **"Select from ROIs" in Spatial omics 3D selects by the lassos drawn over the cloud only.** It
  tested every region in the store in screen space, including the structures a tree click had
  taken from a region source, whose image coordinates mean nothing at canvas pixels.

## [0.12.1] — 2026-10-19

### Fixed

- **The 3D views no longer draw image-space regions flat over the scene.** The 3D cloud's region
  overlay works in screen space (its lassos), but it drew every region in the store at its image
  coordinates as if they were canvas pixels: an atlas imported onto a spatial dataset's volume,
  its structures taken into the store by a tree click, lay flat in a corner of Spatial omics 3D.
  It now draws, picks and edits only the shapes it drew itself; image-space regions show in 3D as
  their reconstructions ("Show in 3D").
- **An orbit in the 3D cloud no longer deletes regions it did not draw.** It cleared every region
  added after the view mounted - including structures a tree click had taken from an imported
  region source, which were then gone for good. It clears only its own lassos - and takes them
  down when the view is rebuilt (a replot, even in place), so none is left behind unowned.

## [0.12.0] — 2026-10-19

### Added

- **Open annotations by themselves**, with no image under them: `openAnnotations(files)` builds
  the image they are shown on and hands it to the host to publish like any other, so every view
  takes it (OpenSeadragon, napari, Plotly, a stack when there are several slices, the Volume and
  Isosurface views with their 3D region surfaces). It reads a label volume (`.nii`, `.nii.gz`,
  `.nrrd`, with its ontology JSON), an OME-Zarr store's label image, a folder of per-slice GeoJSON,
  one GeoJSON (split per slice when its features name `geometry.plane.z`), or a `.zip` of any of
  these. A label volume's slices are drawn in gray levels (each label at its class colour's
  luminance, so the 3D views take the stack) with its regions filled over them in the classes'
  colours and outlined; regions alone get a blank stack as large as they reach (at most 8192 px a
  side, OpenSeadragon's limit for an untiled image). The voxel size (NRRD `space directions` /
  `spacings`, NIfTI `pixdim`, OME-Zarr `scale`) sets the scale bar, areas, volumes and 3D
  proportions. The example app offers it as "Open annotations…" (files) and "…folder".
- **`IImageInfo.regionSlices`**: an image's own regions as one region source per slice, attached
  when it lands (what `openAnnotations` uses; takes precedence over the other region fields).
- **OME-Zarr label images** (NGFF 0.4 on zarr v2, 0.5 on zarr v3; `readOmeZarrLabels`): the
  full-resolution level of a store's first label image, sliced along z, decoded chunk by chunk as
  slices are read, its classes named and coloured by its `image-label` metadata. Chunks through
  Blosc (lz4, zstd, zlib inner codecs, with byte shuffle), zstd, gzip or zlib.
- **Zip archives** (`readZip`, `expandZips`): stored or deflated members, ZIP64, CRC-checked, read
  on demand. The Region Editor's import now takes a zip and an OME-Zarr store too, and splits a
  z-indexed GeoJSON across the slices instead of piling it onto the one shown.
- **Region surfaces in the 3D spatial view**: the region reconstructions the Volume view draws are
  drawn the same way (the same `VolumeRegionMeshes`, the same cached meshes) over the 3D spatial
  cloud, in its reference volume's box, when the image is that volume's stack — regions imported
  onto an atlas-registered dataset's volume show in 3D among its cells. The Region Editor's 3D
  toggles and "regions through the volume" are offered there too.
- `LabelVolume.spacing`: a label volume's voxel size in micrometres, when its header says.

### Dependencies

- `fzstd` (MIT, no dependencies) decodes zstd chunks.

## [0.11.0] — 2026-10-17

### Added

- **Import label volumes as regions**: the Region Editor's import takes a NIfTI (`.nii`,
  `.nii.gz`) or NRRD (`.nrrd`) label volume, chosen with its ontology JSON (an Allen
  `structure_graph`, or a `regionset.json` naming each label), as one region source per slice:
  each slice's labels traced into outlines the first time it is shown, classed and listed as the
  ontology's tree. Sliced as the server opens the image: a 3D NRRD along its first axis (jit-service's
  coronal sections of the Allen CCF), a NIfTI along its third. The CCF annotation imports identical
  to the brain-atlas example's per-slice GeoJSON.
- **Import a folder of per-slice GeoJSON files** (the new folder button): one region source per
  slice, in natural name order, with the folder's `regionset.json` class tree and style.
- **"Import regions from server"** beside "Save regions to server", when the host implements
  `RegionIoPort.pickServerRegions`: the host picks files (imported as chosen ones) or a region set
  its server serves (`{ kind: 'source', url }`, read through its `HttpClient`). The example app
  offers its tile server's region sets.
- **Imported region sources are saved, and land only on the image they were started for.** A save
  writes every slice an import brought, untouched ones included: a folder stack one file per slice
  (a z-indexed set's plane for each), a stack saved as one file every slice's features on their
  own plane. An import that finishes after another image was shown, or after a newer import began,
  changes nothing ("Import discarded"); the host's `RegionEditorApi.regionImportTicket` ties an
  import to the image it was started on.
- **A loading message in the OpenSeadragon image view**: "Image reloading…" while it fetches the
  tiles of what it shows (hidden channels and slices cached in the background do not count), as
  napari's views show it for their image, cells and transcripts.

### Fixed

- **OpenSeadragon: images with many channels load without errors.** An image drawn one tiled
  image per channel (a 22-channel plate) fetched every channel's tiles, hidden ones included,
  and sent all the requests at once: the browser held most of them back while OpenSeadragon's
  30 s timeout ran ("Image load exceeded timeout"), and its 150-tile cache evicted tiles still
  being converted ("The image could not be decoded"). A hidden channel now loads nothing (its
  queued requests are dropped when it is hidden), at most 12 tile requests are in flight, and
  the tile cache grows with the channel count (up to 1200 tiles).
- **A viewer created outside the document draws once it is attached.** A visualizer built while
  detached (jit-ui's pipeline preview, projected into a closed dialog) drew a published spatial
  dataset at once, found no plot element and alerted "Could not draw the dataset … the renderer
  could not start" over the main viewer. Its view now counts as ready only once its element is in
  the document, so an image-less draw waits until then.

## [0.10.0] — 2026-10-16

### Added

- **Large region sets drawn by level of detail.** An image's ROI GeoJSON of at least
  `VizConfig.regionSourceMinChars` characters (default 1 000 000) no longer loads as regions: it
  opens as a _region source_, parsed and tiled in a Web Worker, and OpenSeadragon and napari draw
  only the tiles in view — outlines simplified to under a screen pixel when zoomed out, exact at
  1:1 and closer (as the spatial views draw cell outlines). A feature joins the regions, as an
  ordinary editable region, when it is clicked, caught in a rubber band or picked in the Region
  Editor; until then it costs no region. A z-indexed stack file serves each slice its plane, and
  each large slice file of a folder stack opens the first time its slice is shown. Plotly shows
  the regions only, not the source.
- **Server-side region sources**: `IImageInfo.regionSourceUrl` names a server that serves the
  tiles itself (`openHttpRegionSource`), so the browser never downloads the set; the example tile
  server serves any GeoJSON file or folder of per-slice files under `REGION_DIR` this way. Its
  requests go through the host's `HttpClient`, so the host's interceptors (its auth) apply.
- **The Region Editor's table lists a region source's features** after the regions, paged by
  its paginator; selecting, reclassifying or recolouring a source row takes it into the regions,
  the bin deletes it. The classes panel counts the source's classes. A large import becomes the
  slice's source; save and export write its remaining features with the regions, and Delete all
  clears it.
- **Class hierarchies**: a region set may carry one (`classHierarchy`, e.g. an atlas ontology,
  as a FeatureCollection member or a served folder's `regionset.json`). The Region Editor then
  shows its classes as a tree, as the Allen atlas viewer does: search, colour swatches, counts,
  classes absent from the slice greyed; picking a class selects its regions and its subclasses'.
- **An atlas look**: regions filled in their colour with thin outlines, the selection in a
  highlight, class labels centred inside each part where they fit (only the deepest classes
  drawn). A region set can ask for it (`style`), and the Region Editor's fill button toggles it.
- **Regions in 3D**: in a napari volume or isosurface view, each class in the Region Editor (a
  tree node with its subclasses) can be shown as its 3D reconstruction from every slice's
  outlines — a translucent surface in its colour inside the volume, following its Z stretch.
  The Region Editor button is on the toolbar in those views.
- **A volume view's classes count the whole stack**: the Region Editor's class tree and panel count
  every slice's regions and region-source features (a source's `getClassCounts(null)`, an HTTP
  source's `classes { all: true }`, which the example tile server answers), not the last slice
  shown in 2D; with the volume view's slice pane open, the slice's. (#49)
- **"Regions through volume"**: in a volume view the Region Editor toggles whether the volume hides
  the parts of the 3D regions behind what it shows (the default) or none of them (napari-js's
  `'translucent_no_depth'`), for surfaces traced inside its bright structures, such as an OCT's
  layer boundaries. (#49)
- **Regions keep their GeoJSON feature id and other properties** (`Region.sourceId`,
  `Region.properties`) through an import and a save, e.g. QuPath's `id` and `objectType`, or an
  atlas structure's acronym and id.

### Changed

- **napari-js 0.18**: 3D regions are drawn by depth with the volume (a region behind what the
  volume shows is hidden by it), and a translucent region shows its near side over its far side
  from every angle. Requires `napari-js ^0.18.0`. (#49)
- **A volume takes its slice spacing from the tile server's descriptor** (`TileDescriptor.mppZ`)
  as it already took its pixel size, so a tiled stack whose server reports it (jit-service for a
  NRRD atlas volume) is drawn to scale without the host copying it into `imageMeta`.
- **The heatmap's single-image mode slices with the slice bar** of the Image views, in place of
  the slice-number field and its re-plot button: the slice the bar settles on (a drag let go, a
  click on its track, or a pause in ← / → steps) is plotted.
- **Imported GeoJSON keeps its class colours**: a class with no preset is drawn in the colour the
  file gives it (QuPath's `classification.color`), not a generated one. Preset classes keep their
  preset colour, and a class colour set later recolours the class as before. The imported colours
  last for the session and are never saved with the presets.

### Fixed

- **Orbiting a large spatial point cloud is smooth again**: the 3D hover no longer hit-tests
  while a button is held, which re-projected the whole cloud every frame (the 3.7M-cell MERFISH
  dataset orbited at about 6 fps). (#49)
- **A closed Region Editor asks the region source nothing**: in a volume view it read the
  source's features, class counts and class volumes while hidden, competing with the volume's
  slice loading (an atlas's Volume view opened in 23 s instead of 12 s against the example
  server). (#49)

## [0.9.0] — 2026-10-13

Implements the 0.8.3 code review ([#45](https://github.com/TheJacksonLaboratory/sci-image-visualizer/issues/45)):
its critical fixes and warnings, the shared cross-backend modules, and the god-class splits. Review IDs (e.g.
CORE-1) refer to the review document attached to #45.

### Fixed

- **Plotly views stopped recolouring** and the intensity inset stopped updating after the
  visualizer was destroyed and recreated (CORE-1).
- **Cmd/Ctrl+D deleted the selected region**, and Ctrl+S/F/P/L/W toggled tools; modified keys
  no longer trigger the bare-key shortcuts, and shortcuts act only on the viewer under focus or
  pointer (CORE-2).
- **A tiled OSD image showed the previous serverless multichannel image** on any channel change
  (OSD-PLOTLY-1).
- **Plotly wand, brush and SAM sampled the wrong pixels** after a high-def zoom (OSD-PLOTLY-2).
- **Merged MultiPolygon regions were invisible and unclickable** in the napari view
  (NAPARI-BOUNDARY-1).
- **Undo did nothing for Region Editor edits**, and a cancelled label edit was kept
  (RT-1, RT-18).
- **Wand/brush brought back an undone or deleted region** on the next click (RT-2).
- **Gamma brightened under OSD and darkened under napari-js**; one convention (ImageJ's
  `t^(1/γ)`) and one order (window → invert → gamma) on both backends (NAPARI-BOUNDARY-2).
- **napari re-plots dropped the gene maps and density volumes**; a previous image's tile
  descriptor leaked into the next (wrong scale bar, world box, histogram bit depth); `/tiles/info`
  polled for minutes on any non-202 (NAPARI-SVC-1/2/3).
- **napari**: surface height used the red channel of RGB images; 3D clicks selected the marker
  behind the one the tooltip named; the Images toggle hid the gene map; region-centroid points
  vanished after a slice change; a surface channel switch could cache the old channel; zoom
  buttons did nothing in 3D; the navigator ignored channel tints; an orbit wiped every region
  and recorded an undo step (NAPARI-SVC-4…13).
- **napari region overlay**: handle-less Bézier regions drew straight; clicks in a donut's hole or
  an open polyline's interior selected it; the click-sized marquee was measured in world units; a
  cancelled drag left the region store batched; the 3D lasso was offset off the page origin
  (NAPARI-BOUNDARY-3…7).
- **Spatial tiles**: a failed column/density request turned off retries; an overlapping plan
  could mark the current one incomplete; a superseded transcript plan could leave stale markers
  (NAPARI-BOUNDARY-8/9).
- **OSD/Plotly**: async histogram samples and Plotly loads landed on the next image; `load()`
  changed the mounted image before `plot()`; serverless-multichannel scrubs raced; Plotly relayout
  handlers piled up (two zoom fetches per drag); composite export ignored per-channel rendering;
  a torn-down overlay left the store batched (OSD-PLOTLY-4…10).
- **Visualizer**: four subscriptions leaked per recreate; Autoscale left the backend tool armed;
  `provideVisualization()` shared SAM and spatial-selection state between viewers; a destroyed
  visualizer left the WebGPU viewer running; same-channel-count images kept the old channel
  names/tints; fixed DOM ids collided between viewers; `plot() === false` rendered a blank canvas;
  host image-info objects were mutated (CORE-3…13).
- **Spatial**: charts showed the previous dataset's data; one token cancelled unrelated loads;
  recolouring forced the Counts tab; a t-SNE terminate during worker start-up was lost; gene-map
  windows counted unmeasured zeros; wire decoders now validate offsets, indices and sizes
  (SPATIAL-1…8).
- **Tools**: the wand filled donut holes and dropped the smaller half of a split; hole rings were
  clamped; tool commits lost `colorOverridden`/`kind` (the eraser turned profile lines into
  annotations); SAM/Cellpose committed stale region snapshots, leaked sessions, never settled
  disposed calls, reverted model switches, and cached a failed Cellpose load; six tools used the X
  ratio for Y; undo coalesced by a 250 ms timer instead of by gesture (RT-3…14).
- **Regions**: `getRegionPolygons()` dropped multi-part regions, holes and Bézier curves from
  server requests; extension-less files saved as `.geojson`; the editor painted fallback colours
  onto store regions (RT-15, RT-19, RT-1).
- **Heatmap shapes did not redraw after undo/redo** or Region Editor edits; Plotly now follows
  the region store like the OSD and napari overlays.
- **OSD multichannel images ignored invert**; invert is now applied per channel before the
  additive merge, as napari-js does.
- **napari 3D views inverted after gamma**: the volume, surface, 3D scatter and spatial density
  volumes faked invert by reversing the colormap, which applies it after gamma. They now use the
  layers' own `invert` (napari-js 0.15), in the 2D image's and OSD's order (window → invert →
  gamma); the ramp changes wherever gamma ≠ 1 (NAPARI-SVC-18).
- **napari 2D spatial: a stitched slice re-render dropped the gene map**, and the cell,
  transcript and density overlays until the camera next moved; they now come back with the
  markers.
- **napari 3D spatial: the density volumes ignored the invert setting**: they read it without
  following it, so they took whatever the previous scene left and a toggle never reached them.
- **napari 2D cells coloured by a grouping of more than ~127 groups** drew neighbouring groups in
  one colour (a band per group in a 256-entry colormap); each cell now carries its own colour,
  napari-js 0.15's per-shape `faceColor` (NAPARI-BOUNDARY-27).
- **Wand and brush regions lost a row each time they were picked up again**: the tracer outlined
  the boundary pixels' top-left corners and the rasterizer sampled rows at pixel centres, so after
  a zoom, pan, tool switch or undo the re-adopted region was one row shorter (a box's bottom went
  50 → 49 → 48). Merge, inverse and the mask export lost the same row. Tracing and rasterizing
  are now napari-js's `traceContours` and `rasterizePolygon` (pixel edges, pixel-centre rule), and
  a trace → rasterize round trip gives back exactly the same pixels.
- **The mask export wrapped a region overhanging the image's left or right edge** into the
  neighbouring row; only the part inside the image is painted now.
- **A hole could be given to a shape that does not enclose it**: a background area closed off
  only by two shapes together (touching at a corner) became a hole of one of them. Each shape's
  holes are now its own interior outlines.
- **The wand grew from the wrong pixel on OSD and napari**: it rounded the click to the nearest
  pixel corner, so a click on the right or bottom half of a pixel seeded its neighbour. Every
  backend now floors the click to the pixel under it, and the intensity profile samples the pixel
  a point falls in the same way.
- **Plotly drew the image half a pixel up and left of the other backends**: it centred cell i on
  i, so a region drawn on Plotly sat half a pixel off on OSD, napari and in GeoJSON. Cell i now
  covers `[i, i + 1)`, as on OSD and napari, and the wand, brush, SAM and Cellpose outlines run
  along its edges.
- **The vertex eraser cut a sparse outline's corner to the next corners**: erasing the corner of
  a four-vertex box left a triangle. The outline is now rejoined where it crosses the eraser's
  edge, so only the part under the eraser goes (as it did on densely sampled outlines); a Bézier
  region still loses the anchors outright.
- **Spatial tiles: a view ending exactly on a tile boundary fetched the tile beyond it**, which
  has no area on screen; the view's far edge is open. The dataset bounds' far edge stays closed
  (an observation sits on it).
- **napari drew a serverless multichannel stack grey and ignored the Channels & Histogram
  dialog**: with no tile descriptor it drew the host's composite as one RGB image. It now draws
  one tinted layer per channel from the slice's own `channelUrls` planes, with each channel's
  window, gamma, tint, visibility and invert, and each channel's own histogram; the navigator
  composites the channels too (#46 browser testing).
- **napari RGB images ignored the channel window, gamma, invert, tints and visibility**: while
  the channel states change the picture, the R, G and B bands draw as three additive layers, as
  OSD recolours an RGB tile; at the defaults the RGB layer draws as before. A tiled image's three
  bands share one `/tile` request per tile. Each channel's histogram is its raw band (it was the
  recoloured screen).
- **napari multichannel images had grey blacks**: the additive channel layers added onto the
  viewer's dark-grey background; they now merge onto black, as on OSD and Plotly.
- **A napari 2D plot replaced while its image was still loading kept running**: once the image
  arrived it installed its region overlay, subscriptions and spatial tiles over the plot that
  replaced it. The 2D image, region-centroid scatter and spatial scenes now stop there.
- **Switching from an image-less spatial dataset to one with an image could leave the viewer
  blank** ("the renderer could not draw the image"): clearing the old dataset changed the plot
  type while the new image loaded, and the image loaded for the old type's backend went to the
  new one's. The image is now loaded again for the new type.
- **Cancelling a multichannel napari volume kept loading the next channel**: Cancel aborted the
  channel in progress, but each channel took the loading signal afresh, so the next one was
  fetched in full and drawn nowhere (switching resolution mid-load did the same). A load now stops
  at the Cancel.
- **The Plotly heatmap of a multichannel or RGB image ignored the Channels & Histogram dialog**
  (it applied only the first channel's window, which an RGB `image` trace has no use for). It is
  now composited per channel by OSD's display pipeline from the raw pixels — a serverless stack
  from its `channelUrls` planes, with each channel's own histogram — and drawn as a PNG `source`
  (~60 ms per edit for a 1-megapixel slice; Plotly paints a `z` image pixel by pixel, ~0.7 s).
  The pixel tools, profiles and histograms keep reading the raw pixels. A tiled multichannel
  image's heatmap is still the server's flat composite preview.
- **The Plotly heatmap drew 16-bit RGB images as saturated colour blocks**; each sample now keeps
  its high byte, as the browser decodes the image for OSD and napari.
- **OSD applied a serverless multichannel stack's window, gamma and invert twice**: the composite
  was recoloured again as an RGB image, so an inverted stack drew black.
- **Clicking Save again while a folder stack's regions uploaded wrote every slice twice**, and
  closing the editor could no longer cancel the first save; that Save is now ignored.
- **A canvas tool armed when the visualizer was destroyed did nothing in the next one**: its
  overlay (and its ResizeObserver) stayed on the old view's plot div, so re-arming it in a
  recreated visualizer drew no overlay. Detaching a backend now disarms its armed tool.

### Changed

- **Performance**: global listeners and the napari render loop run outside the Angular zone;
  region overlays draw in world space and move only a transform on camera change; per-point
  `RGBA[]` tuples and nested per-pixel readback arrays are gone (packed RGBA frames); Cellpose
  tracing is bounding-box local; undo keeps shallow, structurally shared snapshots; spatial caches
  are bounded by bytes; spatial field/density/heatmap math runs in a worker; 2-D picking uses a
  grid index; contrast windows are cached and sampled.
- **OSD `/tiles/info`** now gives up on any status other than 202 (it used to retry 5xx for up to
  10 minutes), matching napari; loads accept an `AbortSignal`.
- **`IDataRenderer.load(info, z, signal?)`** takes an optional `AbortSignal`; superseded loads are
  aborted. `IViewerBackend` is the backend contract; `IVisualizer` stays the host-facing
  composite. `fitToView()` replaces `autoscale()`, `detach()` replaces `unsubscribe()` (the old
  names remain as deprecated aliases). `IToolController.setActiveTool(id, options)` replaces the
  per-tool mode setters (deprecated, still working).
- **Host handle**: the host now receives a typed `VisualizerHandle` (`visualizer`, `hasRegions`,
  `getRegionPolygons`, deprecated `plotService`) via `setDiagram()`, and `null` on destroy.
- **Canvas tools** are plain classes managed per backend by a `CanvasToolManager` instead of
  root singletons re-bound by every backend; one `CanvasToolHost`.
- **Standalone components**: every component and directive is `standalone: true` and
  `OnPush`, with `DestroyRef` teardown and signals for view state; template-only members are
  `protected`. Import the components directly and add `provideVisualization()`.
  `VisualizationModule` is kept as a re-export shim and is **deprecated** (removed in a future
  minor release).
- **Capability getters on `IViewerBackend`**: `getOsdViewOptions()`, `getVolumeResolution()` and
  `getIntensitySampling()` (null where unsupported) replace always-on backend extras, which stay
  as deprecated delegations. The router serves every region read and write from `RegionStore`
  and routes intensity profiles to `IntensityProfileService`; image smoothing now reaches napari,
  and napari viewport changes re-sample the intensity inset.
- **Region GeoJSON export** on OSD and napari is named after the image (it was `rois.geojson`).
- **Region store** is copy-on-write: mutators replace edited regions instead of mutating them.
- `@jax-js/jax` moved to devDependencies (it is bundled into the t-SNE worker);
  `@types/plotly.js-dist-min` replaced by local v3 typings; `primeicons`/`primeflex` are optional
  peers (`primeflex` 3.3 or 4: the templates use only classes both have); global icon styles ship
  as `styles/viz-icons.scss`.
- **napari-js 0.15.0** (was 0.14): a volume opens framed to fit the canvas (a little further
  out than before), and viridis and magma are matplotlib's exact tables.
- **The colormap tables ship in the bundle**: matplotlib's tables come from
  `napari-js/colormaps` (the same bytes), so the store no longer fetches the 633 KB
  `colormap-luts.json` and every colormap works from the first render. Hosts no longer need to
  serve it; it is gone from `src/lib/assets` (NAPARI-BOUNDARY-23).
- **napari markers take packed colours**: per-point colours go to napari-js as the flat
  `Float32Array` the encoders build, with no tuple per point. `toRgbaTuples` is removed from the
  public API (NAPARI-BOUNDARY-12, SPATIAL-11).
- **The 3D cloud colours any number of categories**: a categorical colouring is one RGBA per
  point (`Points3DLayer.colors`) instead of a stepped 256-entry LUT, which kept at most 95
  categories apart and drew a wider column (e.g. `subclass`, 338) flat. The panel's "too many
  categories" note is gone with the limit (NAPARI-SVC-18, SPATIAL-11).
- **Transcript icons are napari-js point symbols**: one points layer with a symbol per point and
  its border as the rim, instead of polygons triangulated on the CPU (up to 400k × 3–12
  vertices) plus a second outline layer. The same ten shapes; the circle is a true disc, the rim
  is drawn inside the icon, and an icon outside any cell type takes the circles' translucent grey
  (NAPARI-BOUNDARY-25).
- **A 2D marker is hoverable and clickable across its whole disc**: the hit area was 10 px around
  its centre whatever its size, so the rim of a large spot named nothing. It is now the drawn
  disc, or the 10 px slack for a marker smaller than that, as for the transcripts.
- **The 2D transcript density is windowed on the GPU**: the raster goes to napari-js as scalars
  with `transparentBelow`, so a threshold, colormap or opacity change updates the layer's
  uniforms or LUT instead of recolouring the raster on the CPU and uploading it again
  (NAPARI-BOUNDARY-28).
- **napari volumes, surfaces and overviews read whole slices with napari-js** (`readLevel`,
  `assembleVolume`, from the same `TiledSource` the 2D view draws): a slice is read at the
  coarsest pyramid level that covers the target size and area-averaged down, not at the finest
  level within the tile budget and scaled by the canvas (a ¼ volume of a 4096² slide reads one
  tile per slice, not four). A Cancel or a new plot now aborts the tile requests in flight
  (NAPARI-SVC-16).
- **The density map's default inferno is matplotlib's exact table** (napari-js/colormaps), on the
  canvas and the colour bar. It was a 9-stop approximation whose stops were inferno's ninths
  placed at eighths, so the ramp ran dark (the middle drew #a52c60 for #bb3754). `INFERNO_SCALE` is removed; `lutFor` also takes a 256-entry RGB table
  (NAPARI-BOUNDARY-23).
- **Traced outlines run along pixel edges** (wand, brush, SAM, Cellpose, merge/inverse): an
  outline now covers its pixels' full extent, one pixel further right and down than before, and a
  straight run is a single edge instead of a vertex per pixel. Region areas equal the pixel count.

### Refactored

- Shared modules: `implementations/tile-server/` (jit-service client),
  `region-overlay/` (region geometry, hit tests, `SvgRegionRenderer`), `geometry/` (raster,
  contour, rings), `models/{polygon-factory,polygon-edit,region-geojson,region-clone,svg-path}`,
  `store/{region-history,region-selection,region-scope-cache}`, `toolbar/tool-kit/`,
  `contracts/color.ts`, `spatial/stats.ts`, `util/supersede.ts`, `workers/spatial-math`.
- God classes split into collaborators: `NapariVisualizerService` 4,924 → ~660 lines (scenes,
  tile client, display state, tool bridge, hover), `VisualizerComponent` 2,639 → ~1,070,
  `OpenSeadragonVisualizerService` 2,010 → ~790, `PlotlyService` 2,090 → ~1,000,
  `NapariSpatialTileLayers` 1,706 → ~230, `SpatialControlsComponent` 1,605 → ~340,
  `SpatialChartsComponent` 1,362 → ~760, `RegionEditorComponent`/`ToolbarComponent` templates
  split into OnPush children, `RegionStore` → façade, `WandService` → pure modules.
- Removed dead code: the previous-shapes contract trio, spec-only exports, unread component state,
  20 unused assets, debug logging.
- napari-js 0.15 replaces SIV workarounds: layer restacks use `LayerList.move` (no GPU re-upload,
  NAPARI-BOUNDARY-11); the 3D scale bar reads `Camera3D.worldPerPixel` (NAPARI-BOUNDARY-26);
  `bt601Luminance` is napari-js's `luminance8` (NAPARI-BOUNDARY-30); `buildColormapLut` samples a
  napari-js `Colormap` (NAPARI-BOUNDARY-23); the transcript-summary and SAM caches are `LruCache`s
  and now evict by use (NAPARI-BOUNDARY-19); the volume scene's dead slice step is gone; the
  wand's flood fill is `floodFill`, and contour tracing and polygon rasterizing are
  `traceContours` and `rasterizePolygon` (`napari-js/geometry`, Appendix F); tile planes decode with `bitmapToScalar`; the spatial view
  rect is `worldViewport` (NAPARI-BOUNDARY-31).
- Spatial picking is napari-js's: the 2D hover and click and the transcript hover pick on the
  layer they name (`PointsLayer.pick`, a grid built once per layer), the 3D cloud through
  `PointPicker` (lazy re-projection, reused buffers, screen index). `nearestObservation`,
  `PointGridIndex`, the transcripts' `pickNearest` grid and the hover's six fields of projection
  bookkeeping are gone. The nearest centre still wins in 2D and the front-most in 3D; an exact tie
  between transcripts now goes to the one drawn on top (NAPARI-BOUNDARY-24, NAPARI-SVC-17,
  SPATIAL-14).
- The napari overlay chrome is napari-js's (`napari-js/overlays`): the 2D and 3D scale bars are
  `ScaleBarOverlay`, the minimap `NavigatorOverlay` and the 3D axis text `AxesLabelsOverlay`, with
  the same look, class names and gestures. The OSD scale bar takes its length and unit from the
  same `scaleBarFor`/`formatLength`, so both backends' bars agree. `napari-scale-bar`,
  `napari-navigator`, `napari-axes-labels` and `overlays/scale-bar-core` are gone. A 3D axis
  length that rounds to a whole number prints as the scale bar does, "4 mm" rather than "4.0 mm"
  (NAPARI-BOUNDARY-32).
- The napari region overlay takes its world → screen matrix from napari-js's
  `Viewer.canvasTransform()`: a camera frame and a region redraw read no layout (they read the
  canvas and svg rects three and one times); only a pointer event reads the svg's position. The
  3D lasso's screen-space viewer draws with the identity (NAPARI-BOUNDARY-10).

### Docs

- README host setup, `CONTRIBUTING.md`, `docs/ARCHITECTURE.md`, `docs/guides/`, `docs/design/`
  with accurate status lines, historical material in `docs/history/`, current architecture
  diagrams in `docs/diagrams/`; JSDoc on every public export.

### Tooling

- Jest coverage floor and ts-jest transform config; ESLint `no-console` and a contracts import
  boundary; Prettier enforced in CI; `noUnusedLocals`.
- Jest runs the real napari-js through its GPU-free `napari-js/testing` entry
  (`HeadlessViewer`); the hand-written stub, its conformance spec and the specs' fake viewers
  are gone (NAPARI-SVC-19, NAPARI-BOUNDARY-20, REPO-18).

## [0.8.3] — 2026-10-08

The napari canvas says when the tissue image is fetching new tiles.

### Added

- **"Image reloading…"** on the napari loading badge at the bottom of the canvas while the
  tissue image fetches new tiles (after a pan or zoom), next to the transcripts' and cells'
  loads already shown there, e.g. "Image and transcripts reloading…".

## [0.8.2] — 2026-10-08

An image-less spatial dataset is drawn when the host creates the visualizer after publishing
it, as jit-ui does when a dataset is opened from its file tree.

### Fixed

- **"Could not draw the dataset … the renderer could not start"** with
  `[napari-js] plot target #viz-plot-N not found`: the spatial port replays its dataset into
  `ngOnInit`, before the plot div exists, and the image-less draw ran then. It now waits for
  `ngAfterViewInit`, and runs only if that dataset is still the one on offer with no image.
- **A waiting draw survives the same dataset being re-emitted** as a new object (a colour-column
  change) before the view exists: it is kept by id and draws the latest object.

## [0.8.1] — 2026-10-06

An image-less spatial dataset opened as a host's first view is drawn, not left as a white
canvas.

### Fixed

- **An image-less spatial dataset opened first** (jit-ui opening a Xenium zip from the file
  tree, with no image loaded) is drawn in its spatial mode instead of throwing in Plotly's
  re-plot. Regions are kept per dataset under the placeholder file name `spatial:<id>`.
- **napari's Spatial omics mode** renders no image and adds no navigator when no image was
  loaded; the observations are framed on their own extent, as for seqFISH.
- **The plot-type dropdown** shows when a spatial dataset is on offer, not only with an image.
- **A following image-less dataset** in the same mode re-plots, so regions follow it, and no
  scale bar is drawn without an image.
- **An image-less draw is superseded** by a newer image or dataset like any render, and a
  renderer that fails shows an error toast instead of an empty canvas.

## [0.8.0] — 2026-10-02

The Transcripts gene tree works like Xenium Explorer's: genes grouped under the cell
cluster they mark, each with its icon, colour and count in view. A gene selection is drawn
from the transcript pyramid at every zoom, never more markers than the max.

### Added

- **A per-gene icon and colour picker** in the gene tree: every icon the renderer draws, a
  colour swatch and hex field, presets, and a reset. It writes the existing
  `transcriptGlyphs` and `transcriptGeneColors`.
- **Marker-gene groups:** optional `SpatialDataPort.getMarkerGenes(column, perGroup)` (on the
  controls as `markerGenes`). "Add marker genes of clusters…" adds each picked cluster's top
  genes as a gene group named after it, each gene once.
- **Per-gene counts in view** on each gene row, via `getGeneCountsInView$()` on the controls.
- **The pyramid's per-gene levels:**
  - optional `SpatialDataPort.getTranscriptGeneBins(level, tx, ty, genes)`, advertised as
    `SpatialDataset.transcriptGeneBins`;
  - a selection reads them at every zoom, so zooming out takes seconds, not minutes, and
    revisits come from cache.
- **`transcriptColorBy: 'cluster'`:** every gene of a gene-tree cluster takes the cluster's
  colour (its cells' colour when a cell grouping names it), in the tree and on the canvas.
- **An "x reloading…" badge** at the bottom of the napari canvas while transcripts, cells,
  nuclei or observations load.
- **`PlotModeViewport.fitBounds(rect, { immediately? })`** (optional) lets a plot mode or
  dialog tool take the user to a region. The OpenSeadragon backend implements it.
- **Example server:**
  - `GET /spatial/:id/markers/:column` and `GET /spatial/:id/gene-bins/:level/:tx/:ty`.
  - `prepare-xenium` builds one transcript level per image level, the per-gene levels in the
    same pass (`--no-gene-levels` skips them), and names the output `<bundle>.transcripts`
    beside the bundle.

### Changed

- **A gene selection is grouped by gene-tree cluster per bin** on the pyramid's ladder, in
  icons as in circles:
  - over the max, it steps to coarser bins rather than truncating;
  - a larger marker's tooltip gives the combined count, genes and cluster;
  - only the view (plus a margin) counts, so zooming out refreshes too.
- **`transcriptColorBy` gains `'cluster'`.** An exhaustive `switch` over it needs the new
  case; that is a type-level break, so this is a minor bump under 0.x.

### Fixed

- **"Include low-quality calls"** is honoured at every zoom of a gene selection.
- **Density grids** are cached per dataset.
- **A grouped marker's cell** is the one holding most of its transcripts in total.
- **Example server:**
  - GCS reads outlive the access token: it's refreshed before it expires, and a 401 is retried.
  - A failed marker pass no longer blocks later ones.
  - A re-imported grouping is rescored.
  - Marker scoring and gene-table caches are memory-bounded.

## [0.7.0] — 2026-10-01

10x Xenium in the Spatial omics mode: cells drawn as their segmentation outlines, every
transcript at any zoom, a transcript density map and an Explorer-style controls panel,
all read in place from the 10x bundle. The first host is Jax Image Tools, whose
jit-service serves the same wire format.

### Added

- **Tiled cells, transcripts and density on `SpatialDataPort`** — all optional, so an
  existing port is unaffected:
  - `getPolygonTile(set, level, gx, gy)`: cell and nucleus outlines at the four level-of-detail
    levels 10x ships.
  - `getTranscriptTile(level, gx, gy, query)`: per-gene transcripts, or every gene with
    `ALL_GENES`, each tagged with the cell it falls in.
  - `getTranscriptBins(level, tx, ty)`: an all-gene grouping pyramid, built ahead of time.
  - `getTranscriptSummary`, `getTranscriptCounts` and `getDensity(genes, binSize)` back the
    hover and the points estimate, and draw the density map.
  - `importGroups(label, table)` imports a `cell_id,group` table as a categorical column.
  - The matching contracts in `spatial-dataset.contract`, advertised on `SpatialDataset`
    as `polygonTiles`, `transcriptTiles`, `transcriptBins` and `density`.
- **napari · WebGPU rendering of those layers** (`NapariSpatialTileLayers`):
  - Cells are drawn as outlines and/or fills, at the polygon level that suits the zoom.
  - Transcripts are drawn as circles sized by how many each stands for, or as one icon
    per gene, within a marker budget.
  - "All genes" switches between grouped bins and individual transcripts.
  - The density map is drawn over the cells, with its own bin size, range and colormap.
  - Hovering a cell or transcript reports its genes, cell and counts.
  - A view with a tile that failed to load is retried.
- **Explorer-style controls**, in collapsible sections (Images, Cells, Transcripts,
  Annotations, Observations), each with an on/off switch:
  - Cells: colour by group, gene, transcript density, segmentation method or one colour,
    and hide groups.
  - Transcripts: a gene tree with per-gene colours and groups.
  - New `SpatialViewState` fields for all of this, defaulted in `DEFAULT_SPATIAL_VIEW`.
- **A navigator minimap for the napari image views**, like OpenSeadragon's: click or drag
  to pan at the same zoom.
- **`SpatialDataHttpService`** speaks the new routes. The group import goes through
  `HttpClient`, so host interceptors (auth) apply.
- **Example tile server**:
  - Reads Xenium bundles in place (`lib/spatial-xenium.mjs`), with `prepare-xenium` for the
    tissue image and the all-gene transcript pyramid.
  - Group import is off by default: `GROUP_IMPORT_TOKEN`, or `GROUP_IMPORT=open` locally.
  - See its README and `docs/design/omics-preprocessing-jit.md`.

### Changed

- `SpatialViewState` gains required fields (the cell, transcript, density and annotation
  settings above). A host that builds a view state from `DEFAULT_SPATIAL_VIEW` is unaffected;
  one that writes a full literal must add them. That is a type-level break, so this is a
  minor bump under 0.x.

## [0.6.0] — 2026-09-28

Interactive toolbar tools, and brush classes. The first user is dianne-js: its
DIANNE tool is a toolbar button next to the host's own actions, and it paints
positive and negative strokes with the brush in blue and red.

### Changed

- **`TOOLBAR_TOOLS` is typed `readonly ToolbarContribution[]`**, the union of the
  run tools (`ToolbarToolContribution`, unchanged) and the new dialog tools.
  Providing tools is unaffected. Code that _injects_ the token and reads run-tool
  members directly must narrow first, for example with `visibleToolContributions()`
  or `isDialogToolContribution()`. That is a type-level break, so this is a minor
  bump under 0.x.
- `visibleToolContributions` skips dialog tools (and anything without `models()`),
  and `sortToolContributions` is generic.

### Added

- **Dialog tools on `TOOLBAR_TOOLS` (`kind: 'dialog'`,
  `ToolbarDialogToolContribution`).**
  - **Button:** placed right after the host's projected toolbar buttons, and
    shown in the Image view only. It is highlighted while its dialog is open.
  - **Dialog:** clicking opens a floating, non-modal dialog. The tool fills it
    through `mount(host, ctx, session)`, with a `ToolDialogContext`: the plot-mode
    context, with `tools` always present. `mount` runs once the dialog has rendered
    and `host` is in the document, so the body can measure itself.
  - **Lifecycle:** the same as plot modes, sharing the same controller.
    - Closing the dialog, or clicking the button again, tears the body down and
      calls `deactivate()` once.
    - A re-render restarts the session with the dialog still open.
    - Leaving the Image view closes the dialog.
    - A failed start closes it with a warning.
  - **Helpers:** `dialogToolContributions()` validates and sorts them, and help
    entries are listed with the other tools.

- **Brush classes (`IBrushOptions.label` / `color`).** With a label set, the
  brush paints regions of that one class:
  - New regions take the label and colour. The colour is marked
    `colorOverridden`, so a preset re-apply keeps it.
  - A stroke only extends or merges regions with the same label, so painting
    one class never grows another.
  - `setBrushMode(true, …)` sets the class in full. `setBrushOptions` changes it
    only when `label` or `color` is passed, so the size slider keeps it.
  - Switching class drops the active region; the next stroke starts a new one.
  - With neither set, the brush behaves exactly as before.
- **Toolbar tools for plot modes (`PlotModeContext.tools`).** `armBrush(class)`,
  `disarm()` and `activeTool$` go through the same path as the toolbar, so the
  brush button shows as active and its size control appears. Picking any tool
  from the toolbar gives the plain tool again. `tools` is optional in the type,
  so a context built against 0.5.0 still type-checks.

## [0.5.0] — 2026-09-24

The contributed-plot-types release: another package can add a mode to the
plot-type selector at runtime. The first one is dianne-js's
**Digital Pathology - DIANNE** (freehand DIANNE labelling over the image view).
Backwards compatible: no public type changes shape, and a host that provides no
contributions sees no change.

### Added

- **Contributed plot types (`PLOT_TYPE_CONTRIBUTIONS`).** A multi-provider token
  with no factory: nothing registers at import time, and a contribution is a
  plain object, so the contributing package needs neither decorators nor the
  Angular compiler.
  - **Base type:** a contributed mode rides on a built-in `baseType` (in this
    version only `PlotType.IMAGE`, the OpenSeadragon view). It is plotted
    exactly as that type would be, with its toolbar, region tools and wheel
    handling.
  - **Activation:** once the viewport is ready, `activate(ctx)` receives the
    public `IVisualizer`, a `PlotModeViewport` and the image stream.
  - **Deactivation:** the session is deactivated exactly once, when the user
    leaves the mode, the image changes or the base view re-renders, or the
    visualizer is destroyed.
  - **Gates:** descriptors take the `requiresGrayscale` / `requiresStack` /
    `requiresSpatialData` / `requiresSpatial3d` gates, on top of their base
    type's own.
  - **Side panel (optional):** either an Angular component, which injects
    `PLOT_MODE_CONTEXT` / `PLOT_MODE_SESSION`, or a framework-agnostic
    `mount(host, ctx, session)` function. It sits in the right-hand panel area.
  - **Isolation:** nothing a contribution throws or rejects escapes. Failing to
    start (`activate`, `mount`, a panel component throwing as it is first
    rendered) falls back to the base type with a warning toast. So does failing
    to clean up (throw _or_ async rejection) while the same mode is being
    re-activated. An explicit re-selection in the dropdown retries it.
- **A viewport to draw over, on the OpenSeadragon backend.**
  - `dataToClient` (image px to client px) alongside `clientToData`.
  - A per-redraw `frame$`, coalesced to one emission per animation frame and
    idle while nothing listens, and `settled$` (the existing
    `getViewportChange$`). Each starts with the current visible rect, so an
    overlay draws without waiting for a pan.
  - `IVisualizer` gains an optional `getPlotModeViewport()`.
- **`VisualizerComponent` fields:** `plotTypeMenu` (the selector's full list:
  built-ins, then contributed modes) and `selectedPlotTypeId` (the selector's
  id, a built-in type or a contributed one).
- **New exports:** `PLOT_TYPE_CONTRIBUTIONS`, `PLOT_MODE_CONTEXT`,
  `PLOT_MODE_SESSION`, `PlotTypeContribution`, `ContributedPlotTypeDescriptor`,
  `PlotModeContext`, `PlotModeViewport`, `PlotModeSession`, `PlotModePanel`,
  `PlotModeRect`, `PlotTypeOption`, `PlotTypeId` and `isBuiltinPlotType`.

### Changed

- **Unchanged public types:** `VisualizerComponent.plotTypeOptions` remains
  `PlotTypeDescriptor[]` (the built-in types on offer) and `selectedPlotType`
  remains `PlotType`. The latter is the built-in type on screen: the selection
  itself, or a contributed mode's `baseType` while one is active. The selector
  now binds to `plotTypeMenu` / `selectedPlotTypeId`.
- **Internal:** the unexported toolbar's plot-type input and output now carry
  `PlotTypeId`, and it takes a `basePlotType` input. Every rendering and tool
  decision still takes a `PlotType`: a contributed id is resolved to its base
  type first.

### Fixed

These three are in the example app and tile server, which are not part of the
npm package.

- **Tile-server container:** runs on Node 22. `lib/zarr3.mjs` needs
  `zstdDecompressSync` from `node:zlib`, which does not exist before Node 22.15,
  so the `node:20-slim` image died on import. `engines.node` now says
  `>=22.15.0`.
- **Pages smoke test:** no longer fails the deploy against a tile server that
  predates the spatial routes. The app already handles that server by offering
  no spatial entries. A 4xx on that server's `spatial/` paths is tolerated and
  named in the build log; every other 4xx still fails the test.
- **Demo dataset label:** the synthetic demo dataset's gallery label now says
  the expression is fabricated ("SYNTHETIC · fabricated expression · Visium
  geometry (demo)"), so it is not taken for measurements next to the real
  datasets.

## [0.4.0] — 2026-09-11

The spatial-omics release. Two new plot modes:

- **`Spatial omics`** — one marker per observation over the tissue image, coloured
  by an annotation column or a gene, with ROI-linked distribution charts. For a
  dataset whose 3D data is a registered volume, it draws the displayed plane's
  anatomy with that plane's observations over it, and the toolbar's slice slider
  scrubs depth.
- **`Spatial omics 3D`** — the same observations as a point cloud under an orbit
  camera, inside the dataset's reference volume, with screen-space region
  selection and optional per-cluster **density volumes**.

Both sit on a new spatial data plane (`SPATIAL_DATA_PORT`, `SpatialDataset`) that
holds observations resident while column, feature and polygon values arrive one at
a time. Volume and Isosurface now read the image stack and nothing else, and
`IImageMetadata` gains **`mppZ`** so any stack that knows its slice spacing
renders with true physical anisotropy.

### Added

- **Dimensionality-reduction charts — UMAP, PCA and t-SNE, in 2D and 3D.** The
  Distribution section gains an **Embedding** chart kind: the same observations
  laid out by a reduction rather than by their position in the tissue. A map
  answers "where", an embedding answers "what is like what", and reading a marker
  panel needs both.

  Whatever the dataset publishes is offered, and each derived embedding records
  **how it was made** — the PCA it was computed from, the perplexity, the
  iteration count, the seed — because an embedding whose parameters are unknown
  cannot be compared with anything. PCA additionally reports the variance each
  axis explains.

  The scatter is **linked to the map both ways**: lasso the embedding to select
  those cells on the tissue, and a class selected anywhere is highlighted here
  too. A 3-D embedding keeps its camera across a redraw, so recolouring does not
  throw away an orientation the reader set.

- **Compute a missing t-SNE in the browser, on the GPU.** A dropped-in dataset
  usually carries one UMAP and nothing else. Where the dataset publishes a PCA
  but no t-SNE, the panel offers to compute one: in a Web Worker so the tab stays
  responsive, through WebGPU where available and WebAssembly SIMD otherwise, with
  a progress bar, a cancel button, and the backend named so a long wait has a
  visible reason.

  It runs on the PCA **scores**, not the expression matrix — 0.51 MB against
  185 MB for a whole-transcriptome dataset — so the server reduces and the
  browser embeds.

  **Gated by size, with the cost shown before you start.** t-SNE is quadratic;
  2,688 points measured 95 s on WebGPU, so the estimate is extrapolated from that
  anchor and the button reads `Compute (~95s)`. Past 5,000 observations the offer
  is withdrawn rather than left to be discovered — about 5–6 minutes is the most
  a reader can reasonably consent to from a button, and 19,416 points would be
  over an hour.

- **A `?` beside each chart kind, and a Plotting help dialog.** Counts, the
  heatmap and the three embeddings each answer a different question, and two of
  them are routinely over-read — a UMAP's distances and a heatmap's unscaled
  colours — so the caveat is part of the explanation rather than a footnote.

- **Detach the whole distribution area into its own window.** Charts are read
  beside the map, not instead of it. The detach state belongs to the area rather
  than to each chart, so switching from a heatmap to counts to an embedding keeps
  the window it is already in.

- **Example tile server: a plain `.h5ad` is now a source, with no conversion
  command.** CSC files are read directly; a CSR file is converted into the wire
  format on first open and the conversion is reused while it is newer than the
  file it came from. Dropping a file into `h5ad/` is the whole setup.

- **Example tile server: PCA and t-SNE for a dataset that publishes neither.**
  PCA is computed on first request (randomized SVD, Halko et al.); t-SNE is
  available offline for the datasets where the browser's size gate declines.

- **Example tile server: the Visium H&E brain**, an image and a published UMAP
  together — the case that exercises registration and embeddings at once. Its
  scale is **fitted from the 100 µm spot lattice** rather than taken from
  `spot_diameter_fullres`, which corresponds to 65 µm on this slide and would put
  every marker 18% out.

- **A gene × class expression heatmap in the Distribution section.** Colouring the
  map by one gene answers "where is this gene"; it cannot answer "which classes
  express which genes", which is what a marker panel is read for. A new
  **Heatmap** chart kind draws the mean expression of each picked gene within
  each category of a grouping column — the standard mean-expression matrix
  (scanpy's `matrixplot`), with its own gene multi-select for the rows since the
  other kinds chart whatever single source the map is coloured by.

  Offered whatever the map is coloured by, seeded with the gene already on
  screen, and it picks a grouping itself: a heatmap with no columns is not a
  chart, so "No grouping" is not a usable default here.

  Three things it does so the panel is readable rather than merely plotted:

  - **Z-scored per gene by default** (toggleable). Without it one
    highly-expressed gene saturates the scale and the rest reads as blank — the
    matrix would show which gene is loudest, not which class expresses what.
    Z-scored, the scale is diverging and centred on zero, because the sign is
    then the reading.
  - **A cell with no measurement is skipped, not counted as zero**, and a group
    with nothing measured is drawn as a **gap** rather than as a low mean.
  - **Inside a small selection the columns become the cells themselves.** A
    two-column class matrix is a poor answer for an ROI holding forty cells;
    "what is in front of me" is the question there. Groups with too few cells
    for a mean to mean anything are dropped.

  Its colour scale is deliberately its own, not the map's `continuousColormap`:
  a z-scored mean per group is a different quantity from a per-cell value, and
  sharing one scale would invite reading a heatmap cell as a marker colour.

- **Hover a marker to read its class; click to select that class.** A 34-entry
  legend cannot be read back from a dot — several classes get similar colours, and
  matching one to a swatch by eye is the task a tooltip removes. Hovering an
  observation in either spatial mode now names it, over the column the name came
  from; a click selects that whole class, exactly as clicking it in the legend
  does, and clicking it again clears, so a click is always reversible.

  It reports whatever the cloud is CURRENTLY coloured by, so it and the legend
  cannot say different things: a categorical column gives the class, a gene or
  numeric column gives the value with its unit. With no colour source it stays
  silent — nothing is being said about the cells, so there is no cluster to name —
  and a gene cannot be clicked to select, because no set of cells "is" a value.

  Hit-testing runs at most once per animation frame against positions cached until
  the scene or camera moves, so a pointermove does not cost a pass over 3.7M
  observations. A drag is told from a click by how far the pointer travelled, and a
  click is ignored while a region tool owns the pointer — placing a polygon vertex
  is also a click that does not move.

- **The continuous colour scale is pickable, from the library's own colormaps.**
  Gene expression (and any numeric column) followed the _image's_ colormap, which
  is usually a grey ramp — so the scale was chosen for the tissue and inherited by
  the measurement, with a Viridis fallback for the grey case. A `Colormap` picker
  now sits under the colour bar in the `Spatial omics` panel, offering the
  library's `COLORMAP_OPTIONS` with the same gradient swatches the image's picker
  uses; clearing it goes back to following the image.

  One setting drives the markers, the 2D gene map, the 3D gene map and the panel's
  own colour bar, so none of them can disagree about what a colour means.

- **The gene map works in 3D, as one field per imaged section.** Ticking `Gene map`
  in `Spatial omics 3D` estimates the selected gene's expression over the whole
  sectioned specimen and raymarches it: exactly the z planes that were imaged carry
  that slide's own 2D field, and the gaps between sections stay empty. A stack of
  measured fields at their true depth, rather than a smear.

  `One map section at a time` restricts it to a single sheet — its own control,
  separate from the cloud's, so all the sheets with one section's cells over them
  and one sheet inside the whole cloud are both reachable.

  `Volume rendering (interpolate along z)` smooths the sheets into a continuous
  volume. That is a different object and the panel says so: the planes between the
  sections then carry an ESTIMATE, smoothed from their neighbours' mean, and
  nothing is drawn beyond the outermost section. It is the move the cluster density
  volumes make, with the same caveat — a field may be interpolated between
  sections, individual cells may not. The section restriction is ignored while
  interpolating, because a volume built from one slide would smear it through the
  specimen's whole depth and present that as an estimate.

  Estimated on the reference volume's own lattice, coarsened in-plane but never
  along z, so there is one plane per section and the field lands on the anatomy
  with no offset to correct. The in-plane bandwidth is a physical length anchored
  to the template's voxel, so a sheet and the 2D view of the same section are the
  same field. Windowing, the log scale and the colormap are shared with the 2D map
  and the markers, so the three cannot disagree about what a colour means.

- **The 3D scene's three layers can be shown and hidden independently.** The
  reference volume, the observation cloud and the cluster density volumes occupy
  the same space, so any two of them hide each other — and 374k points drawn as a
  stack of discs hide the density volumes almost completely, which is the one thing
  the volumes exist to show. A **Show** group in the `Spatial omics 3D` panel now
  carries `Reference volume` and `Observations` alongside the existing
  `Cluster density volumes`, so every combination is reachable: the estimated
  fields alone, the fields with the anatomy behind them, the anatomy on its own.

  Visibility, not construction — the layers stay built, so a toggle is immediate
  and never re-fetches a 100 MB template or re-runs a rasterisation. (The density
  checkbox remains the exception: building six volumes is not free, so it still
  gates the work.) Neither toggle re-frames the orbit camera.

  **Volume opacity** is a slider of its own, separate from the markers' opacity:
  the volume is a backdrop, so reading the cloud or a density field _through_ the
  anatomy means turning the anatomy down without touching the data drawn over it.
  It reaches lower than the markers' slider (0.05) because a faint anatomical
  hint is a useful setting for a backdrop and a useless one for a measurement.

- **`One section at a time`** restricts the cloud to a single imaged section, with
  a slider over the sections the dataset actually has (53 for the ABC 1-in-10
  atlas). This is the view that answers whether the estimated field follows the
  cells that were measured: one measured plane, drawn over the estimate, with the
  volumes still readable between the sections. A selection highlight is restricted
  to the same section, so it cannot float where its own cells are not drawn.

  Sections come from the distinct z of the observations — every cell on a slide
  shares that slide's registered z exactly, so no section-label column and no
  binning is needed. A dataset whose z is continuous rather than sectioned is
  reported as having no sections and is offered no section control, rather than
  having one invented for it. `ISpatialControls.sampledSections()` exposes the
  list; the scan is memoized, so the renderer and the panel share one pass.

- **Gene map — a gene's expression drawn as a field under the cells.** A scatter
  coloured by a gene answers "which cells express it"; the eye cannot integrate
  thousands of small dots into a territory, so it does not answer "where is it
  expressed". Ticking **Gene map** in the `Spatial omics` panel estimates that
  gene's expression between the cells and draws it as an image layer beneath
  them, so the region reads at a glance while the individual cells stay visible
  on top.

  The quantity is the kernel-weighted **mean per cell, not a sum**:
  `mean(p) = Σᵢ w(p, xᵢ)·eᵢ / Σᵢ w(p, xᵢ)`. A sum conflates "many cells here"
  with "high expression here" — a dense region would glow whatever its cells were
  doing, which is the easiest way to misread a heat layer. Smoothing the numerator
  and the denominator together (Nadaraya–Watson) spreads _where_, not _how much_.

  The denominator is also what makes emptiness expressible. Where no cell was
  measured the mean is undefined rather than zero, so the layer is **fully
  transparent** there instead of painting the colormap's low end over unmeasured
  tissue; alpha then ramps with local support up to the field's own median, so a
  pixel backed by one distant cell reads as tentative and a properly sampled one
  reads as solid. A cell with no measurement for the gene (`NaN`) is skipped, not
  counted as absent.

  **Smoothing** sets the kernel σ and **Map opacity** the layer's own opacity,
  separate from the cells' — turn the cells down to read the field under them. The
  contrast window and the log scale are shared with the point colouring, so the
  field and the cells over it always agree. On a volume-backed dataset the field
  is re-estimated per plane from that plane's cells. When the display colormap is
  a grey ramp the field falls back to Viridis, because the tissue underneath it is
  already grey.

- **A categorical colour source now charts, as counts per category.** The
  distribution section charts whatever the map is coloured by, and a categorical
  column used to get a notice instead of a chart — which for the ABC atlas is
  every column anyone reaches for first (`class`, `subclass`, `neurotransmitter`,
  `parcellation_division`, `brain_section_label`; the dataset serves exactly one
  continuous column). A histogram of a category _code_ would be meaningless, since
  the codes are labels and not magnitudes — but "how many cells per class" is a
  real question, and the one the legend implies without answering.

  Horizontal bars, because taxonomy labels are long; sorted by count, because rank
  is what the chart is read for; in the map's own category colours, so the chart
  and the render cannot disagree. Ties keep category order, so bars do not
  reshuffle between two datasets that happen to tie. Past 25 categories the tail
  folds into one `other (N categories)` bar rather than being dropped — 338
  subclasses do not fit a readable axis, but showing 25 of them silently would
  misstate the whole. With a selection the bars show it against the total,
  overlaid. The kind selector follows the subject: Counts for a categorical one,
  Histogram / Violin / Box for a continuous one.

### Changed

- **napari-js 0.14.0**, which now owns the renderer concerns this adapter used to
  work around: 3-D projection and depth-aware picking, per-point alpha and size on
  the 3-D points layer, and an explicit camera-framing policy. Five workarounds
  went upstream and were deleted here — including a duplicated projection written
  twice in two files, and a second points layer that existed only because the
  layer had one opacity for every point.

- **The example tile server has no Python.** Embeddings are served from the Zarr
  store directly, and what has to be computed is computed in Node — the PCA port
  to jax-js is 8.5x faster than the hand-written implementation it replaces, and
  t-SNE on jax-js takes a Visium dataset from 39 minutes to 95 seconds. The five
  `.py` scripts are gone; the library is a browser environment and its example
  server should not need an interpreter to set up.

- **The gene pickers hand over 500 options, not all 18,078.** Opening a dropdown
  with the whole transcriptome in it stalled the UI for seconds. Matches are
  ranked prefix-first, mirroring the server's own ranking, and anything already
  selected is kept regardless of the current query.

- **The spatial routes revalidate instead of caching for an hour.** `no-cache`
  means "check before reuse", not "do not cache", so a client keeps its copy and
  gets a cheap 304 while the data is unchanged. With the previous hour-long
  window, a regenerated bundle stayed invisible to an already-open page — which
  reads as a bug in the app rather than as a stale cache. Tile routes keep their
  long `max-age`: pixels for a pyramid level do not change.

- `spatial-charts` now lives inside `spatial-controls`, which is the only thing
  that uses it.

- **napari-js 0.12.0.** Its `acquireDevice` now asks for the adapter's own buffer
  limits instead of accepting the WebGPU spec defaults, which lifts this viewer's
  ceiling from 256 MiB per buffer and 128 MiB per storage binding to whatever the
  hardware offers — 2 GB for both on the dev machine, verified from the live
  device rather than assumed. That matters because exceeding the old limits failed
  ASYNCHRONOUSLY: the allocation was dropped, the buffer read as zeros, and
  nothing threw, so it looked like a coordinate bug. The release also adds a
  `ShapesLayer` (polygon rings in 2D), which this viewer does not use yet — it is
  the layer a future cell-boundary overlay would draw through.

- **Spatial code moved out of `implementations/`.** That directory is for rendering
  BACKENDS — a visualization library behind `IVisualizer`, each serving several
  plot modes (OSD and Plotly both do Surface). Spatial omics is not a backend: it
  is two plot modes, both rendered by the napari-js backend. The eight pure
  domain modules now live in `src/lib/spatial/`, beside the `spatial-charts/` and
  `spatial-controls/` that use them, and the data-port adapter and the wire format
  it speaks moved to `src/lib/implementations/spatial-data-http/` — that one IS an
  implementation, of `SPATIAL_DATA_PORT` rather than of a renderer.

  Paths only: the package's exported symbols are unchanged, so nothing a host
  imports from the entry point moves.

- **Click-to-zoom is off in the spatial-omics modes.** napari's 2D controls zoom
  2× about the cursor on a plain click (OSD style), which now collides with the
  click that selects a class: one click would do two things, and the zoom would
  then halve the pixel radius the next click hit-tests with, so clicking cells got
  steadily harder. Zooming there is on the wheel, the zoom buttons and the zoom-box
  tool. Every other mode keeps click-to-zoom.

- **The gene picker is a searchable dropdown, not a free-text typeahead.** The old
  control was an empty box: you had to already know a gene name to type one, and
  nothing told you what the dataset carried. It is now a filterable `p-dropdown` —
  the names are listed before anything is typed, and each keystroke narrows the
  visible list (case-insensitive substring, so `17a7` finds `Slc17a7`).

  Both dataset shapes keep the same control. A targeted panel inlines its names, so
  the dropdown filters them locally with no round-trip; a whole-transcriptome
  dataset does not ship its ~31k names, so there the query goes to
  `searchFeatures` per keystroke and the answer becomes the option list. The empty
  message says which case you are in ("Type to search genes" vs "No genes"), and a
  remote lookup that fails says so without latching — the next keystroke clears it.

- **The example ABC source inlines its gene names.** It served `features.count`
  without `names`, alone among the sources (the ST source inlines below 2,000, the
  Zarr source always does), which made the new dropdown open empty for a dataset
  carrying all of 8 genes. Same 2,000-name limit as the ST source, so
  whole-transcriptome data still stays out of the manifest.

- **Every slider in the Spatial omics panel is the same size, in one column.** The
  track used to start wherever the label happened to end, so its width varied row
  to row and the controls read as a ragged edge. The label column is now exactly
  half the dialog, putting every slider's left edge on the dialog's horizontal
  centre, and the value readout has a fixed column so a long one ("27 of 53")
  cannot steal width from its own track. The in-row dropdown follows the same
  column, so the right edges line up too.

### Fixed

- **Regions are drawable on a dataset whose world is not pixels.** Three
  constants in the region overlay assumed one world unit was one screen pixel, so
  on a micrometre-scale section the minimum drag never registered and no ROI could
  be created at all. The snap quantum and the drag thresholds are now derived from
  the world-per-canvas-pixel scale.

- **The t-SNE worker ships as a self-contained bundle.** It was the only worker
  carrying a _dynamic_ import, which forces a second chunk — and a consuming Vite
  build defaults workers to IIFE, which cannot code-split. The staged package
  therefore failed every consumer production build. The bundler now inlines that
  dependency and asserts no dynamic import survives, and the example build is a
  CI gate so it cannot regress silently.

- **A vector fetched for one dataset can no longer land in the next one's cache.**
  Clearing a dataset cannot cancel an HTTP request, and the cache keys are
  logical, so a gene vector arriving after a switch was committed under a key the
  new dataset reads. Two datasets sharing a gene name is the ordinary case, so the
  result was one dataset's expression drawn over another's cells.

- **A t-SNE run is abandoned properly on cancel, dataset switch and teardown.**
  Terminating the worker used to leave the awaiting promise pending for ever; a
  dataset could change before the run existed to terminate; and closing the panel
  left a worker computing for nobody.

- **The charts re-fit when the panel is resized.** They are drawn into a dialog the
  reader can drag wider, and Plotly does not reflow on its own — so a resized panel
  left the plot at its old size, clipped or floating in white space. Driven by the
  dialog's resize-END event rather than a `ResizeObserver`: observing the host fired
  continuously through the drag, which re-laid out the plot on every frame of it.

- **The example server re-checks which source owns a dataset id.** It remembered
  the first answer for the life of the process, so a bundle generated later never
  took over from the live source it was meant to override.

- **A region drawn in the 3D cloud selected the wrong cells while a section was
  isolated.** The screen projection the ROI selection reads is indexed by
  observation, but it was walked in DRAW order — and once the section control
  shrank the drawn geometry the two stopped matching, so each projected point was
  attributed to a different cell than the one it belonged to. Introduced by the
  per-section drawing earlier in this branch; the projection now scatters each
  drawn point back to its own observation and leaves the rest NaN, which every
  consumer already skips.

- **The gene map now recolours when the colour scale changes.** Both gene maps
  cache their coloured output, and the cache key left out the colour scale — so a
  colormap change recoloured the markers and left the field beneath them in the
  previous colours. The spatial scene also never watched the display colormap at
  all, which is why "follow the image" only ever took effect at whatever colormap
  happened to be current when a layer was built.

- **Changing the data no longer moves the 3D camera.** napari frames the orbit
  camera on every 3D layer it is handed — `addVolume` calls `camera3d.frame()`,
  `addPoints3D` writes the pivot and the dolly from the point bounds — so
  recolouring by a class, picking a gene, drawing a gene map, isolating a section
  and selecting a region each threw away whatever view you had orbited to. Worse,
  where it landed depended on which layer was rebuilt, so stepping through
  sections lurched to each section's own bounds in turn.

  A scene's first layer still frames (the reference volume's box is the opening
  view worth having); every later add restores the pose it found, captured and
  restored synchronously around the add so a drag landing mid-rebuild cannot be
  undone. The camera now changes only through the toolbar's camera tools and by
  dragging or wheeling on the canvas. 2D was already correct — it fits once and
  never again.

- **Expanding `Distribution` scrolls the chart into view.** The panel is taller
  than the viewport once that section is open and the chart is its last row, so
  expanding it drew a chart a few hundred pixels below the fold — the section read
  as empty, on a panel that does scroll but says nothing about it.

- **`subclass` (338 categories) is served by the example ABC source**, for the
  density volumes. Cardinality decides which VIEWS a column can drive, not whether
  it is worth serving, and the two had been conflated: the ceiling is a property of
  the 3D points layer alone (a 256-entry LUT, measured to hold 96 categories
  exactly), while the 2D markers carry per-point RGBA and a density volume is a
  scalar field per cluster. Neither cares how many categories exist.

  Subclass is the level most analysis is read at, so serving it makes the density
  volumes answer a question worth asking. `supertype` (1,201) and `cluster` (5,274)
  stay out on a different ground: no legend a human reads keeps that many apart.

  The panel now says out loud when the active colouring is past what the cloud can
  colour — how many categories, what the limit is, that the points are drawing
  flat, and which views do render it. A console warning is not something anyone
  sees. `SPATIAL_3D_MAX_CATEGORIES` moved to `spatial-encoding.ts` so the renderer
  that enforces the limit and the panel that explains it cannot drift apart.

  With many clusters the additive opacity budget is split (`0.9 / n`, so n fully
  overlapping peaks stay inside the display range) rather than fixed per layer.
  That only mitigates: a translucent raymarch integrates along the ray, and the six
  LARGEST subclasses are non-neuronal types present throughout the brain, so they
  overlap almost everywhere. At subclass level the readable view is one cluster at a
  time — click a legend row, or select a region — which resolves individual nuclei
  and layers cleanly. The multi-cluster view separates best at `class`.

- **Cluster density volumes in the 3D spatial view** — a checkbox that raymarches
  each cluster as a smooth density field alongside the point cloud, tinted with
  its legend colour and blended additively, so overlapping territories both read
  instead of the nearer one hiding the other.

  This is what makes a serially sectioned dataset legible as an anatomical
  distribution. The cloud shows measured cells and nothing else, but at 200 µm
  section spacing the eye cannot integrate a stack of discs into a shape and every
  gap reads as absence. A density field is a different object from a cell: an
  estimate, defined between the imaged planes, drawn as a translucent cloud so it
  cannot be taken for measurement — and the panel says so in as many words, with
  the tip that lowering Opacity is what lets you see the fields under the cloud.

  Individual cells are **never** interpolated, and that is deliberate. Consecutive
  sections sample entirely different cells, so there is no correspondence to
  interpolate along; synthesising positions would fabricate observations
  indistinguishable from measured ones, which single-cell resolution asserts have a
  measured transcriptome.

  Two properties are what separate an honest estimate from a smear, and both are in
  `spatial-density.ts`:

  - the kernel is **anisotropic** — the default σ is 1.5 grid voxels per axis, and
    the grid's z voxel _is_ the section spacing, so σ along z clears one section gap
    while staying tight in plane. An isotropic kernel leaves one disc per section:
    a sampling artefact that looks like biology;
  - the field is **coverage-normalised** along z (Nadaraya–Watson over the sampled
    planes), or the 23 unimaged planes of the ABC atlas would read as genuinely
    empty tissue rather than tissue nobody looked at. Amplification is capped at
    2x, so the correction bridges interior gaps without inflating a trace of
    smoothing leakage past the edge of the sampled range into a signal. Coverage
    comes from the whole dataset, never the subset being drawn — a rare cluster is
    sparse because it is rare.

  Estimated on the reference volume's own grid, coarsened 2x (density is smooth by
  construction, and an eighth of the voxels is an eighth of the work) with the
  physical extent preserved exactly, so the fields sit inside the anatomy rather
  than overhanging it. Without a reference volume the grid comes from the
  observations, anchored at the coordinate origin so the same half-box offset
  centres it. Measured cost on the ABC 1-in-10 subsample (373,997 cells,
  138 x 138 x 38 grid): ~56 ms per field, ~290 ms for six — main-thread work, and no
  worker needed at this size.

  Follows the **selection** when there is one, so "draw a region, tick the box"
  answers which clusters live there. Capped at the 6 largest clusters by cell
  count: past a handful, additive translucent clouds stop being separable by eye.
  With no categorical colouring it draws one total-density field, which is a real
  question on its own. Because a field is scalar, this also sidesteps the
  96-category LUT ceiling that keeps `subclass` (338), `supertype` (1201) and
  `cluster` (5274) off the 3D points.

- **The 2D `Spatial omics` view slices a 3D dataset.** Over a dataset whose image
  is its registered volume, the view draws the displayed plane's anatomy with
  _that plane's_ observations over it, and the toolbar carries the Image view's
  live slice **slider** — scrub, and the cells move with the section. Previously
  the whole depth of the specimen piled onto whatever section was showing.

  A plane is one voxel-slab thick (`voxelSize[2]`), which is the sampling the
  volume itself has — for serial sections registered into a common frame, one
  slab is one section. Coordinates reach the slice's pixel grid through the
  affine the volume implies (`volumeImageRef`: divide out the voxel size, near
  corner at the origin), shaped as a `SpatialImageRef` so the markers and the ROI
  selection take the same transform they take for a dataset with a real
  `imageRef`. Marker diameters have a **floor of 1.5 slice pixels**: the ABC
  atlas serves 5 µm cell radii on a 40 µm/px template, so drawn strictly to scale
  every cell would be a fifth of a pixel and the section would come up empty. The
  point-size control scales up from there.

  A region drawn in this view selects **that plane's** observations, not the
  column of specimen behind them (`selectInRegions` takes the candidate indices).
  The 3D cloud's screen-space lasso still cuts through the full depth, which is
  the honest reading of a shape drawn against an orbit camera.

- **A 3D omics dataset opens as its own image, sliceable.** A dataset with a
  registered volume and no `imageRef` now publishes that volume AS the image —
  one PNG per z plane — and opens the 2D Image view on it, with the toolbar's
  slice bar scrubbing depth. The volume is a 3D image delivered in one file, so
  this is what such a dataset actually has to show, and everything image-shaped
  (contrast window, colormaps, region tools, the physical scale bar) works
  because the volume genuinely _is_ the image. The 3D cloud stays one menu pick
  away.

  Fixes a real symptom: with nothing published for such a dataset, the Image view
  kept whatever slide was loaded before — open the synthetic Visium demo, then
  the ABC atlas, and the Image mode showed the synthetic tissue under a
  whole-brain cloud's controls.

  It opens **mid-volume** (`depth >> 1`), not on slice 0: the end planes of an
  anatomical volume are outside the specimen, and an empty first frame reads as a
  failed load. `mppX`/`mppY` come from `voxelSize` x `micronsPerUnit`, and stay
  null when `micronsPerUnit` is absent — the unit is then unknown, and a scale
  bar drawn from a guess would read as a measurement. Keyed by dataset +
  geometry, so a re-emitted dataset (a colour-column change does that) neither
  refetches megabytes of voxels nor resets the user's scrub position. A volume
  whose byte count contradicts its declared geometry is refused rather than
  sliced into plausible-looking anatomy from the wrong depth.

- **`Spatial omics 3D` plot mode** — spatial-omics observations as a 3D point
  cloud under the orbit camera, alongside the existing 2D `Spatial omics` mode.
  For assays whose observations carry a z: serial sections registered into a
  common frame, or a genuinely volumetric assay. Gated by `requiresSpatial3d`, a
  strictly narrower gate than `requiresSpatialData` — most spatial assays are a
  single plane and have no z to render, so the mode stays hidden for them.

  A dataset with no `imageRef` and no volume selects this mode automatically:
  it has nothing to draw observations _over_ — a cloud registered into an
  anatomical frame has coordinates but no one section — so leaving the host on
  an Image view would show an empty canvas. One that _does_ carry a volume opens
  on the Image view over that volume's slices instead (below).

  Two constraints come from the 3D points layer having no per-point colour
  channel, only a per-point scalar mapped through a 256-entry LUT:

  - **Categorical colouring is exact up to 96 categories.** A palette is encoded
    as one contiguous block of LUT entries per category. Measured against
    napari-js, every K from 2..96 round-trips its colours exactly and K=97 is
    the first that does not. Above the ceiling the renderer draws flat and warns,
    rather than drawing colours that are subtly wrong next to a confident legend.
  - **A selection cannot be an alpha ramp.** The layer has one opacity for all
    points, so the selected subset becomes its own layer at full opacity while
    the parent cloud drops to the muted level — reading the way the 2D
    highlight-vs-mute does. Point size is in _screen_ pixels here, not data
    units, which is the layer's unit.

- **A reference volume under the 3D cloud.** `SpatialDataset.volume` +
  `SpatialDataPort.getVolume()` describe a 3D scalar field registered to the
  observation coordinates — an atlas template, or an image z-stack — which the
  3D mode draws as a translucent `VolumeLayer` beneath the points. Without it a
  cloud floats in empty space and "where in the brain is this cluster" has no
  answer.

  napari-js centres a volume's box on the world origin and `VolumeLayer` has no
  translate, so the contract puts the volume's near corner at the coordinate
  origin and the renderer offsets the _points_ by half the box. Both the cloud
  and the selected-subset layer take that offset; a volume that fails to load
  costs the backdrop, not the data.

- **Observations survived the image they were drawn over.** napari's image view
  CLEARS the whole layer list on every render, so each slice re-render took the
  marker layer with it — a scrubbed plane came up with no observations on it at
  all. The markers are now rebuilt _after_ the render rather than before it (drawn
  first, they were wiped by the very image meant to sit under them), and a cached
  layer handle that is no longer in the scene is treated as absent instead of
  mutated in place, which also covers a re-render from a contrast or colormap
  change. The unit stub now tracks its layer list for real, since whether a layer
  is still mounted is exactly what these tests have to see.

- **Volume and Isosurface read the image stack, and only the image stack.** They
  had grown a second voxel source — the spatial dataset's registered volume,
  fetched through `SPATIAL_DATA_PORT` and preferred over the loaded image. That is
  gone: a 3D omics dataset reaches these modes because its volume is _published as_
  a grayscale z-stack image, so there is one voxel path, and the plot-type gates go
  back to being about the loaded image and nothing else.

  What the removed path did carry was the volume's real voxel size, and losing that
  would render 40 x 40 x 200 µm anatomy as a cube-aspect brick. So `IImageMetadata`
  gains **`mppZ`** — the spacing between slices, the z counterpart of `mppX`/`mppY`
  — and a stack declaring all three gets its true physical extent as the world box.
  A stack without it (a WSI z-series, which has no slice spacing to report) keeps
  the resolution-invariant reference box, which is shape-only. Any z-stack that
  knows its spacing benefits, not just a spatial volume.

  The axis labels are measured from the image's own extent rather than from the
  world box, which is what they always meant: reading a pixel count off a box that
  is already in µm and multiplying by mpp scaled it twice, so 11 mm of mouse brain
  was labelled `44.0 cm`. Z is physical too when `mppZ` is known (`Z · 1.5 cm`
  instead of `Z · 76 px`), and still reads in slices when it is not — an unstated
  thickness must not become a measurement.

- **Region tools in the 3D cloud's toolbar.** They were hidden, because the
  toolbar gates them on `isHeatmap`, which means "2D view" and is false for any
  3D descriptor — so the screen-space overlay was installed with no way to arm
  it. Gated on a separate `is3dRegions` input instead, leaving `isHeatmap` to go
  on driving the zoom tools and the 3D camera controls. The brush and the open
  polyline stay hidden there: the brush paints in image pixels and there is no
  raster to sample, and an open polyline is a profile tool, not a closed region a
  selection can test against.

- **Scale bar in the 3D cloud**, measured at the orbit pivot — a perspective
  camera has no single scale, so a bar can only be true at one depth, and the
  pivot is what the camera is framing. Needs `SpatialDataset.micronsPerUnit`,
  new: the 2D path reads `imageRef.mppX` because its coordinates are image
  pixels, but a cloud has no image and must state its own unit. Absent means
  unknown, and then no bar is drawn — one labelled in microns over pixel-space
  coordinates would read as a measurement.

- **Region selection in 3D.** The existing ROI tools — rectangle, polygon,
  freehand — work on the cloud, by handing `NapariRegionOverlay` a screen-space
  viewer whose transforms are identity. The drawn shape is a lasso in canvas
  pixels, so every tool works with no 3D-specific drawing code. Selection then
  projects each observation through the camera's view-projection and tests it in
  that same screen space (`selectInRegionsProjected`).

  A screen-space lasso cuts through the cloud's **full depth**, not a slab at a
  chosen z — inherent to drawing on a flat screen, and what every orbit-camera
  point picker does. The panel says so. An orbit clears the drawn outline, since
  a screen-space shape stops meaning anything once the camera moves; the
  selection it produced is kept, and stays highlighted from every angle.

- **Allen Brain Cell Atlas source in the example server** (`lib/spatial-abc.mjs`,
  `lib/nifti.mjs`, `npm run fetch-abc`) — the whole-mouse-brain MERFISH map,
  3,739,961 cells from 53 coronal sections registered into a common frame, plus
  the CCF average template as the anatomical backdrop. Plain CSV and NIfTI from a
  public AWS Open Data bucket, transcoded once into a binary cache (~20 s).
  Served with Allen's own deposited category colours, so the render matches the
  atlas figures.

  Serves the **reconstructed** coordinate frame, not the CCF one, because that is
  the frame the reference volumes are on. Established by scoring candidate
  alignments against each cell's own `parcellation_index`: reconstructed with
  axes as-is agrees for 9000 of 9000 sampled cells, while the best of the CCF
  frame's 48 permutation/flip combinations manages 126. Bounding-box alignment
  would not have done — the cloud's extent and the template's differ by 5–14% per
  axis. See the example server's README for what it does not serve: categoricals
  above the LUT ceiling, and the 492 genes that ship only as h5ad.

- **Spatial-omics data plane** — contracts for spatial-omics datasets (Visium
  spots, segmented cells) so the library can hold N observations positioned in a
  tissue image's pixel space, each with categorical and continuous annotations
  and a lazily-fetched feature (gene) matrix. This is the data layer only; the
  plot mode that renders it is designed but not built
  ([docs/design/spatial-omics-plot-mode-design.md](docs/design/spatial-omics-plot-mode-design.md)).

  - `SpatialDataset` and friends (`contracts/spatial-dataset.contract.ts`):
    struct-of-arrays observations, `CategoricalColumnMeta` /
    `ContinuousColumnMeta` descriptors, `SpatialFeatureMeta`, flat-ring
    `SpatialPolygons`, and a `SpatialImageRef` affine. Typed arrays rather than
    object-per-cell because datasets run 10³ (Visium) to 10⁶ (Xenium/CosMx)
    observations.
  - `SPATIAL_DATA_PORT` / `SpatialDataPort` (`contracts/ports/spatial-data.port.ts`):
    the host-supplied accessor, mirroring `TILE_ACCESS_PORT`. Metadata is eager,
    vectors are lazy — a Visium table is ~31k genes wide (~800 MB dense), so
    loading a dataset can never mean loading its matrix.
  - `SpatialDataHttpService` — an **optional** reference adapter (`@Injectable()`
    with no `providedIn`, like `CellposeSegmenterService`) for the wire format
    the bundled example server speaks. Requests go through `HttpClient` so host
    interceptors apply; loaded vectors are cached with a bounded LRU and
    concurrent requests for the same vector are coalesced.
  - `spatial-wire.ts` — the wire format and its pure decoders, exported so a
    host can reuse them over its own transport.
  - `PlotDataSource` gains `'spatial'` alongside `'image'` and `'regions'`.
  - `PlotTypeDescriptor.requiresSpatialData` — a declarative selector gate, in the
    same shape as `requiresStack` and `requiresGrayscale`: a plot type that
    renders a `SpatialDataset` is offered **only while one is published** on
    `SPATIAL_DATA_PORT`, and is withdrawn (falling back to Image) when the
    dataset is cleared. `VisualizerComponent` injects the port `@Optional()`, so
    a host that never provides it simply never sees the spatial modes. No
    shipped plot type sets the flag yet — the rendering mode is the next phase.

- **Spatial-omics plot mode — renderer** (`PlotType.SPATIAL_OMICS`). Draws one
  marker per observation over the tissue image through napari-js, coloured by an
  annotation column or a gene. Gated by `requiresSpatialData`, so it appears in
  the selector only while a dataset is loaded.

  - `spatial-encoding.ts` — backend-neutral, pure encodings, exported for reuse:
    `encodeCategorical` / `encodeContinuous` (flat `Float32Array` RGBA),
    `resolveCategoryColors` (the column's authored palette first, then a
    colour-blind-safe default, then a deterministic name hash),
    `contrastWindow` (percentile clipping so outliers don't flatten the ramp),
    `markerDiameters` (radius → the diameter napari sizes markers by), and
    `lutFor`. Log scaling is applied for count-like columns, per the CosMx
    guidance; `NaN` and unassigned categories render as muted grey rather than
    as the ramp floor or a real category.
  - `SpatialViewState` on `VisualizerStore` (`colorBy`, `pointScale`, `opacity`,
    `logScale`, `percentileClip`) — editing it rebuilds the markers without
    remounting the scene, the same way colormap edits recolor an image.
  - The dataset's `imageRef` affine is applied as the layer's `scale`/`translate`,
    so spot coordinates recorded in one frame land correctly on an image served
    in another.
  - An out-of-order guard: a gene fetch is a round-trip, so a superseded colour
    change cannot attach its result to a newer scene, and a failed fetch falls
    back to a flat colour rather than blanking the view.

  Not yet built: legend and gene-picker UI, hover tooltips, selection, the linked
  1D charts, and background subsampling. When napari-js is unavailable the
  fallback renders the tissue image **without** the observation layer.

- The browser example groups its discovered spatial-omics datasets into a
  **`spatial-omics` folder**, alongside the bundled micro-CT series: with 41
  datasets the root gallery was unreadable flat. Folders **nest** one level, so a
  source with several sections gets its own — the HER2 deposition's 36 sections
  would otherwise bury the two Visium and two Visium HD datasets beside them.
  Grouping is by dataset-id prefix (`her2.A1` → `her2`), and a source with only a
  couple stays a direct tile rather than costing a click for nothing.

  `Folder` holds an image series, a set of spatial datasets, or sub-folders, and
  navigation became a breadcrumb path since "up one level" and "back to the root"
  are now different actions.

  `folders` is assigned once when discovery completes rather than derived in a
  getter: a getter returned a new `Folder` object every change-detection pass,
  and because `*ngFor` tracks by identity that folder's button was destroyed and
  recreated between mousedown and click — so clicking it did nothing, while the
  micro-CT tile kept working precisely because its object was stable.

- **Legacy Spatial Transcriptomics datasets are served live too**
  (`lib/spatial-st.mjs`), from `$ST_DIR` (default `./st`). Pre-Visium ST is a
  different shape from a SpatialData store — gzipped TSV count matrices, separate
  HE JPEGs, and spot-selection tables joining array coordinates to image pixels,
  with no Zarr, no AnnData and no coordinate transformations — so it is a third
  source alongside Zarr stores and pre-built bundles rather than a branch inside
  one.

  Verified against the Andersson et al. HER2+ breast cancer deposition
  ([Zenodo 4751624](https://zenodo.org/records/4751624)): **36 sections**, 8 of
  them carrying the **pathologist's annotation** (`invasive cancer`,
  `cancer in situ`, `connective tissue`, `adipose tissue`, `immune infiltrate`,
  `undetermined`) — the richest categorical any of the demo datasets has, and a
  real one rather than derived. Rendering section A1's spots over its HE image
  shows the annotation tracking the histology and `ERBB2` high across the tumour,
  low in the fat.

  Two supporting pieces:
  - `lib/zip-aes.mjs` — a dependency-free ZIP reader **including WinZip-AES**
    (method 99). These archives are AES-encrypted with the password published in
    the authors' README; macOS's `unzip` refuses them ("need PK compat. v5.1")
    and 7-Zip is not always installed, but Node already has PBKDF2-HMAC-SHA1,
    AES and HMAC. It reads by byte range, so pulling one JPEG out of the 592 MB
    `images.zip` does not load the archive.
  - Passwords live in a per-bundle `config.json` sidecar, not in source: they are
    the depositor's to publish, not ours to embed.

  A section's cheap index (spot keys, pixel positions, gene names) is read per
  request in ~25 ms; the count matrix is parsed on the first gene or derived
  column and kept **gene-major** (~21 MB per section), which is affordable here
  in a way it is not for 84k cells.

- **The example server now reads SpatialData Zarr stores LIVE** (`lib/spatial-zarr.mjs`).
  Drop or symlink a `*.zarr` store into `$ZARR_DIR` (default `./stores`) and every
  `(store, table, region)` triple appears on `/spatial/datasets` — no build step,
  no intermediate bundle. The offline converter script is removed; `$SPATIAL_DIR`
  bundles still work and win on an id clash, so a deliberately-converted dataset
  can override a live one.

  Zero-config discovery surfaces more than a converter run did: the Visium store
  yields **both** of its sections, and the Visium HD store both its cell and
  nucleus segmentations (84,031 and 83,153 observations).

  The tissue image is materialised into `$COG_DIR` on first request (0.1–0.8 s),
  so OSD's tile path is unchanged and only the dataset you open pays. Derived
  columns are advertised in the manifest and computed on first request, so
  opening a dataset does not pay to cluster it. An optional
  `stores/<name>.json` sidecar carries only what the store cannot state —
  `gridUm`, the assay's bin pitch in µm, without which a segmentation has no
  µm/px and no scale bar.

  **What it costs, measured:** the matrix is CSR over observations, so a gene's
  column is scattered across every row. The first gene request reads X (0.4–0.5 s)
  and keeps it resident (227 MB Visium / 331 MB HD); later genes are 13–40 ms.
  It is deliberately not transposed to gene-major in memory — that would double
  residency for tens of milliseconds saved. A production server should serve a
  pre-transposed file, which is the same argument for keeping ingest out of the
  browser.

  `SpatialDataHttpService` gains `readManifest(id)`, so a host can inspect what a
  server offers while building a picker instead of loading each dataset to find
  out. The browser example now discovers its spatial gallery entries this way
  rather than hardcoding them.

- **Fixed: the example gallery skipped datasets with no tissue image.** It
  required an `imageRef` to list a dataset at all, which excluded every dataset
  that has no single reference plane.

- **Fixed: the point-size and opacity sliders rendered as bare handles** — small
  circles that read as radio buttons. PrimeNG puts `styleClass` on its _inner_
  `.p-slider` div, so styling that left the `<p-slider>` HOST element at its
  default `display: inline`, where it ignores flex sizing and collapses; only the
  round handle was left to see. The hosts are now sized by element selector and
  the track stretched to fill them, which is what `channel-histogram.component.scss`
  already does — and says so in a comment I should have followed. Same fix for the
  distribution panel's group dropdown.

- **Fixed: the Opacity control did nothing in the spatial mode's default state.**
  With no colour source and no selection the flat marker colour was a constant
  RGBA tuple, so `view.opacity` was dropped — and that is the state the mode
  opens in, before a column or gene is picked. It now falls back to a broadcast
  tuple only when the colour genuinely is uniform (opacity 1, no selection) and
  goes per-point otherwise, so a flat 84k-observation view still does not
  allocate 84k tuples.

- **Display-only changes now update the marker layer in place.** Point size,
  colour, opacity and selection previously dropped and re-added the layer, which
  rebuilt every position to change one number — 84k of them on the Visium HD
  dataset. They now assign `size`/`faceColor` on the existing layer, whose
  setters bump napari-js's `dataVersion` and trigger the redraw; the layer is
  only rebuilt when the dataset itself changes.

- **Linked distribution charts** — `<spatial-charts>` (`SpatialChartsComponent`):
  **histogram**, **violin** and **box** over the values the map is coloured by,
  embedded in the `<spatial-controls>` panel below the colour controls rather
  than owning a dialog of its own, in a **collapsible** section (collapsed by
  default — the panel's primary job is the colour controls, and the chart roughly
  doubles its height; the collapsed header names what it would chart). The two are one workflow — change the colour
  source, watch the distribution move — and splitting them across two floating
  windows made that link harder to see, not easier. It remains a separate
  component, so the pure trace builders and its own tests keep their boundary,
  and takes an `active` input because the enclosing dialog creates and destroys
  its content.

  The chart's subject is the map's colour source rather than an independent
  picker, so the two cannot disagree about what is being shown. It follows the
  selection: the histogram overlays _Selected_ on the full distribution (that
  comparison is the point of linking them), while violin and box narrow to it —
  a violin per category per selection state is unreadable. Violin and box split
  by any categorical column, in the same colours the map uses.

  `implementations/plotly/omics-trace-builders.ts` holds the trace building as
  pure functions, deliberately separate from `plotly-trace-builders.ts`: that
  module's `TraceBuildInput` is image-matrix shaped (`frames`, `ratios`,
  `trueImageSize`) and cannot express "one value per observation". It drops
  non-finite values, clamps negatives before `log1p`, skips `NO_CATEGORY` rather
  than misbucketing it, omits empty categories (an empty violin reads as data),
  and thins samples past 20k points — Plotly renders every point of a violin, and
  84k cells per category is seconds of layout.

  **Violin needed no bundling work**: `plotly.js-dist-min` is the full
  distribution and already carries `violin` and `box`. `ISpatialControls` gains
  `continuousValues`, `categoricalView` and `categoricalColumns`.

- **Spatial-omics selection.** `SpatialSelectionStore` holds the selected
  observations; `spatial-selection.ts` computes them. Selecting is driven from
  the **existing ROI tools** — rectangle, polygon, freehand, magic wand, brush —
  so no new canvas interaction was added: the controls panel's _Select from ROIs_
  button tests every observation against the union of the drawn regions. Legend
  rows are also clickable (click again to clear).

  Unselected observations render muted while a selection is active, and nothing
  is muted when it is empty — the CosMx highlight-vs-mute rule, applied to a flat
  colouring as well, so selecting is visible before a colour source is chosen.

  The geometry is a ray cast with a bounding-box pre-reject, honours polygon
  holes (a point inside the exterior and inside a hole is outside), ignores
  shapes that enclose no area (open polylines, profile-line ROIs, degenerate
  rectangles), and applies the dataset's `imageRef` affine so the test happens in
  the same world space the regions were drawn in. Changing dataset drops the
  selection, since the masks are index-based.

- **`<spatial-controls>` panel** (`SpatialControlsComponent`) — a non-modal,
  resizable, draggable dialog for the spatial mode, opened from a toolbar button
  that appears only while that mode is active. Offers a colour-by-column
  dropdown, a gene typeahead over the feature panel, a clickable legend for
  categorical colourings, a colour bar for continuous ones, selection from the
  drawn ROIs, and point-size / opacity / log-scale / outlier-clip controls. Column and gene selection are mutually
  exclusive, so what drives the colours is never ambiguous.

  Depends only on `ISpatialControls`, reached through the `VISUALIZER` contract
  token — never a concrete backend — mirroring `ChannelHistogramComponent`. With
  no `SPATIAL_DATA_PORT` bound it renders an explanatory empty state rather than
  dead controls. Legend swatches and the colour bar are built with the same
  functions the renderer uses (`resolveCategoryColors`, `lutFor`), so the key
  cannot drift from what is on screen.

- **`ISpatialControls` via `IVisualizer.getSpatialControls()`** — the host-facing
  surface for the spatial mode: colour by a column or a gene, read/patch the view
  state, search features, and resolve legend swatches. Returns null unless a
  `SPATIAL_DATA_PORT` is bound. Implemented on `RoutingVisualizerService` rather
  than a backend, because the state is backend-neutral (it lives in the shared
  store, like the colormap) — so it works before any backend has mounted and
  survives a plot-type switch. Legend colours resolve through the same function
  the renderer uses, so a swatch cannot disagree with the screen.

- **Example server: spatial-omics endpoints** (`examples/tile-server`) —
  `/spatial/datasets`, `/spatial/:id/{manifest,coords,radius,ids,polygons}`,
  `/spatial/:id/column/:name`, `/spatial/:id/feature/:name` and
  `/spatial/:id/features`. Vectors are served as raw little-endian bytes. The
  feature matrix is stored **gene-major**, so serving one gene is a contiguous
  ranged read rather than a scan of an observation-major (CSR) matrix.
  - `npm run make-spatial-demo` generates a synthetic Visium-geometry dataset
    (~2k spots on the real 100 µm hex grid, 12 mouse-brain marker genes) **and a
    matching tissue-image pyramid**, so the endpoints and the viewer work with no
    download and no Python. The image and the `region` column come from the same
    region function, so they agree by construction; spot coordinates stay in the
    full-resolution frame while the image is a ~0.31 downscale, giving the demo a
    real `imageRef` affine rather than a trivial 1:1.
  - `npm run smoke-spatial` boots the server and decodes every route end to end,
    including a numeric check that every spot lands inside the image under that
    affine.
  - The browser example gains a **Spatial omics demo** gallery entry that loads
    the image and the dataset together; selecting any other image clears the
    dataset, which withdraws the plot type.
  - `npm run make-spatial` converts a real **SpatialData Zarr store** into the
    same bundle plus a tissue pyramid — in plain Node, with no Python and no
    Zarr/Parquet libraries. These stores use Zarr v3 with `bytes` + `zstd`
    codecs and `vlen-utf8` strings, and Node 24 ships zstd in `node:zlib`, so
    `lib/zarr3.mjs` (a small read-only reader that throws by name on an
    unsupported codec) is enough.

    Verified against the scverse `visium_spatialdata_0.7.1` mouse brain: 2,987
    spots for section ST8059048, the 2,000 most-expressed of 31,053 genes
    written gene-major, and the H&E hires image at 3.96 µm/px. It filters the
    **multi-sample** table by region before index-aligning anything, takes the
    full-res → hires affine from the **spot shapes** transform (skipping it puts
    every spot ~8.7× too far out), derives µm/px by using Visium's 100 µm pitch
    as a ruler, and derives `total_counts` / `n_genes_by_counts` — a raw table
    has only `array_row`/`array_col`/`in_tissue`/`spot_id`, nothing worth
    colouring by.

  - **Segmentation stores** (Visium HD, and by extension Xenium) are supported
    alongside spot stores. These keep one table per segmentation and have an
    **empty `obsm`**, so centroids, per-cell radii and the outlines all come from
    the shapes **GeoParquet** — read via `hyparquet` (example-server dependency
    only; the library gains nothing) and decoded from GeoJSON in
    `lib/geoparquet.mjs`. Rows are joined to the table by id, not by position.

    Verified against the Visium HD 4.0.1 mouse brain: 84,031 cells, all joined,
    1.8M outline vertices served on `/polygons`, per-cell equivalent-circle radii
    from the outline areas, and a derived `area` column. `--grid-um 2` turns the
    outlines into a ruler — a segmentation traced on a binned assay steps one bin
    at a time, so the modal vertex step (7.3 px here) is one 2 µm bin, giving
    0.973 µm/px for the image and a correct scale bar.

    Two spec details this shook out: Zarr v3 **omits a chunk that is entirely
    `fill_value`** (a single-region table has no `region/codes` chunk, which the
    reader previously treated as an error), and the pyramid level is **named by
    the multiscales metadata** — `0` for Visium, `s0` for HD.

  - **Derived `cluster` column** (`--cluster K`, default 8) — k-means on
    log1p-normalised expression, because the sandbox stores are raw: their only
    categorical is `in_tissue`, which is constant once out-of-tissue rows are
    filtered, so there was nothing to put in a legend, split a violin by, or
    select a category of.

    Normalising each observation to a common total before `log1p` is what makes
    this anatomy rather than an artefact — without it the clusters follow
    sequencing depth and come out as concentric count bands. Verified on both
    datasets: the Visium HD run resolves cortex, a layer tracing the cortical
    surface and hippocampal pyramidal layer, a white-matter band and the
    thalamus. Fits centroids on an even subsample (84k cells x k x dims is
    minutes in plain JS otherwise), uses the 50 most variable genes, seeds with
    k-means++ from a fixed seed so rebuilds are identical, and relabels
    largest-first for stable legends. 84k cells cluster in 0.6 s.

    It is a **demo-data convenience, not an analysis tool**: the column carries a
    `description` saying so, and `<spatial-controls>` now surfaces column
    descriptions so a derived column cannot read as measured data.

  - Columns that carry no encoding are dropped: identifiers (a distinct integer
    per observation, e.g. `spot_id`) and columns constant after filtering
    (`in_tissue`).
  - `--max-matrix-mb` (default 64) caps the gene-major matrix, which is
    `genes x observations x 4` bytes — 84k cells at 2,000 genes would be 672 MB,
    so it is reduced to 190 genes and says so.
  - The server's manifest cache is now **mtime-aware**: re-running the converter
    while the server is up used to serve the previous manifest until a restart.
  - `scripts/make-pyramid.mjs` + `lib/pyramid.mjs` turn any sharp-readable image
    into the tiled pyramid the server serves — the no-`vips` counterpart to
    `make-cog.mjs`.

### Security

- **Example tile server: closed a path traversal on the tile routes.** The image
  id arrives inside a client-supplied token, and its validation pattern accepted
  the id `..` — which `path.join` resolved to the parent of the configured COG
  directory. Ids now require a leading alphanumeric, and the resolved path is
  additionally confirmed to be inside the resolved root. Route-level tests plant a
  file outside the root and prove it cannot be read.

## [0.3.3] — 2026-08-31

Backfilled: 0.3.3 was published without an entry.

### Changed

- **`cellpose-js` bumped to `^0.6.0`** (from `^0.5.0`) and **`napari-js` to
  `^0.11.1`** (from `^0.11.0`), in both `dependencies` and `devDependencies`.
  No source change was needed. The bump is covered by the ng-packagr build
  type-checking against both packages' published `.d.ts`: the unit tests map
  `napari-js` to the WebGPU-free stub in `src/lib/testing`, and reach
  `cellpose-js` only through a type-only import plus the lazy
  `await import('cellpose-js')` in `CellposeSegmenterService`.

- **Hosted model weights now live under the `jax-image-tools` Hugging Face
  organization** rather than a personal account: the default cellpose-SAM
  checkpoint (`cpsam_fp16.onnx`) and all four `SAM_MODELS` entries — micro-sam
  ViT-T and ViT-B, patho-sam ViT-B and its int8 variant. Hosts that override
  those URLs through `setModelUrl` or their own `SamModelDef` are unaffected.

## [0.3.2] — 2026-08-13

### Fixed

- **Regions handed to the store as JSON now render on every backend**
  (jit-ui#124). A `bounds` that came through `JSON.parse` — a host's server
  response, a `structuredClone` — has the right fields but not the right
  prototype, and the renderers disagreed about whether that is acceptable:
  `Region.getShape()` (Plotly) and the napari overlay duck-type the bounds,
  while the OpenSeadragon overlay discriminates with `bounds instanceof
Rectangle`. So a JSON region drew in Heatmap mode and silently vanished in
  Image mode.

  `instanceof` also gates the store's geometry de-duplication, `moveRegion`,
  and the GeoJSON export, so the same regions were undraggable, re-appended on
  every repeat, and missing from a save — in _every_ mode, unreported because
  they were at least visible.

  `RegionStore` now normalizes on the way in (`setRegions`, `addRegion`,
  `enterStackMode`) via the exported `hydrateBounds`, so the ~20 `instanceof`
  call sites downstream stay valid rather than each having to duck-type.
  Instances are passed through by reference — overlays and tools mutate the
  bounds they created during a drag. `hydrateBounds` also fills in what a lean
  serializer omits (JIT's Java `PolygonSerializer` writes only `npoints` /
  `xpoints` / `ypoints`, while the GeoJSON export reads `coordinates` and the
  overlays read `closed`).

## [0.3.1] — 2026-08-12

Backfilled: 0.3.1 was published without an entry.

### Changed

- **`cellpose-js` bumped to `^0.5.0`** (from `^0.4.1`), in both `dependencies`
  and `peerDependencies`.

### Fixed

- **The `examples/tile-server` deployment pulls its image without a
  service-account key**, and its docs/manifests carry placeholders rather than
  real identities — this repo is public. No effect on the published package;
  `examples/` is not part of it.

## [0.3.0] — 2026-08-11

### Removed

- **The YOLO and retinal-layer tools, their model registries, and the
  `yolo-segdetect-js` / `jax-ai-js` dependencies.** Their checkpoints are not
  open, so a library that named them could not be published. The built package
  now has no import edge to either — the remaining mentions are the doc comments
  explaining this.

  This includes the ResUNet-a 20x/40x checkpoints, which were briefly enabled
  here during this cycle and never released: they still run in a browser, just
  not from this package.

  What made the coupling small was that the contracts were already clean. The
  only thing pulling either package in was the _default factory_ on
  `INSTANCE_SEGMENTER` / `SEMANTIC_SEGMENTER`, which fell back to an in-library
  service. Both tokens now have **no default**: unprovided means the capability
  is absent.

  The tools themselves are unchanged and move to
  `@jax-data-science/sci-image-visualizer-jax-tools`, which a JAX host registers.

### Added

- **A toolbar tool-contribution mechanism** (`TOOLBAR_TOOLS`,
  `ToolbarToolContribution`), so tools can be added from outside this library
  rather than hardcoded into the toolbar template.

  A contribution describes itself — icon, tooltips, checkpoints, parameters,
  help text — and supplies a `run`. The toolbar renders the split button and
  model menu from that, and the help dialog builds its tool list from the same
  descriptors, so an open build's help no longer promises buttons that are not
  there.

  Parameters are **declared** (`ToolParamSpec`) rather than drawn: one generic
  dialog renders every tool's fields. A plugin shipping its own dialog component
  would have to match this library's exact PrimeNG version and styling to look
  right, and the two dialogs this replaces were entirely numbers plus one
  checkbox. It is the same vocabulary jit-ui already uses for pipeline step
  parameters.

  Returning an empty model list hides a tool, which is the switch for "the
  weights are not configured in this deployment" — it keeps the tool's help and
  parameters registered without showing a button that cannot run.

### Added

- **Per-model info in all three model pickers.** Every item in the SAM, YOLO and
  retinal-layer dropdowns now carries an info icon whose hover tooltip describes
  that checkpoint: download size, speed, training domain, measured accuracy, and
  — for the tiled detectors — why its overlap and merge defaults are what they
  are.

  This replaces the single "About the SAM models" panel (removed below). That
  panel sat behind an extra click, had to restate every model's name in order to
  say anything about it, and covered only SAM — YOLO and retinal shipped with no
  explanation at all. Attaching each description to the row it describes settles
  all three at once, and puts the text where the choice is actually made.

  Copy lives in `toolbar/model-info.ts`, keyed by registry model id, and rides on
  the menu item's `tooltip` field (which `p-menu`'s own rendering ignores — it
  reads `title`). A model with no entry renders no icon, so a host that registers
  its own checkpoint degrades quietly instead of showing an empty tooltip. The
  numbers quoted there come from the registries (`sizeMb`, `miou`, `patchSize`,
  per-model tiling `defaults`) and need updating alongside them.

- **A dedicated toolbar icon for the retinal-layer tool**, replacing the
  `pi pi-align-left` placeholder: corner brackets — the framing the YOLO detector
  already uses, marking the no-prompt tools that sweep the whole view — around an
  eyeball whose posterior wall carries the segmented layers.

- **Purpose-built icons for the two SAM prompt tools**, `sam-box-prompt.svg` and
  `sam-point-prompt.svg`. The box tool wore a generic "crop a photo" glyph (a
  house behind a dashed marquee) and the point tool a stock cursor-with-sparkles;
  neither said _segmentation_, and nothing tied the two tools together.

  Both show the same subject — an outlined blob holding three cells, which is
  `cells.svg`'s vocabulary — so the only difference between the icons is the
  difference between the tools: a rectangle drawn around the object, versus a
  cursor clicking on it (with tail and click rays, as in `click.svg`). Corner
  brackets are deliberately not reused here; they mark the no-prompt tools.

  The point icon's interior is laid out around the cursor rather than the reverse:
  the cursor sits wholly inside the blob, because where it straddled the outline
  the outline's black band filled its concave notch and flattened it into a plain
  triangle; and the three cells are placed off the diagonal the cursor and its
  rays occupy, because a ray crossing a cell fuses into a lollipop. Both
  constraints are geometric rather than enforced anywhere, so moving a cell or
  resizing the cursor needs a look at the result, not just at the numbers.

  Each icon ships as one object per component (blob, each cell, cursor, each
  click ray), labelled for Inkscape's Objects panel, so a piece can be moved or
  turned without unpicking a merged path. Every object carries an identity
  `rotate(0, cx, cy)` about its own centre, so setting an angle spins it in place
  rather than swinging it around the canvas origin. Stacking is document order —
  the cursor paints over the blob — rather than the winding interactions a single
  path would need. One thing stays merged: a ring (frame, blob) keeps its outer
  and inner contour in one path, because the inner contour _is_ its hole and
  separating them turns the ring into a slab.

  A thin gap separates the cursor and rays from what they overlap. It is a hole
  cut into those shapes, not white paint — the toolbar recolours icons with
  `filter: brightness(0) invert(...)`, which blackens every painted pixel before
  tinting, so white would tint to the icon colour and disappear. That makes the
  gap a property of the shapes underneath rather than of the cursor: **move or
  rotate the cursor and the notch stays where it was**, and the cut has to be
  redone against the new positions. Which objects need cutting depends on the
  layout — currently the blob and two of the three cells.

  The paths use **nonzero** winding with inner contours reversed, rather than the
  `evenodd` the other icons use. That is load-bearing:
  the arrow overlaps the blob outline, and under evenodd an overlap _cancels_ —
  an earlier attempt rendered a checkerboard where the two crossed. Under nonzero
  the overlap fuses while the holes still read (hole = +1−1 = 0; a cell inside it
  = +1; arrow over the ring = +2). Rings are explicit outer+inner contours, so
  there is no stroke-to-path step to redo when the geometry changes.

  Caveat: at `width: 1rem` on a 1× display these resolve less crisply than the
  solid-blob draft they replaced — an outline plus three small circles is more
  detail than 16 device pixels can hold. They are clear from roughly 24px up.

  `picture-segmentation.svg` and `click.svg` are left in the published asset set —
  a host may reference them directly — but nothing in this library uses them now.

### Changed

- **`cells.svg` (the cellpose tool) is now framed by a rounded square** rather
  than a circle, reusing `sam-box-prompt.svg`'s frame proportions exactly — same
  inset, corner radius and weight, scaled into this file's canvas. Cellpose is a
  prompted tool that runs inside the rectangles you draw, so it belongs with the
  box-prompt framing rather than looking like a petri dish.

  It reads better small as well: at 16px a straight axis-aligned edge rasterises
  crisply where the circle went soft and wobbly. The six cells are untouched, so
  their own small-size mushiness is unchanged.

- **The help dialog documents the no-prompt tools.** Its segmentation section
  described only SAM and cellpose, so YOLO detection and retinal-layer
  segmentation were absent from the one place a user goes to find out what a
  button does. It now splits the tools by shape — prompted ones act on rectangles
  you draw, no-prompt ones sweep the current view — which is the distinction that
  explains why two of the buttons want nothing selected first.

  It also no longer points at the removed info button, and the general SAM
  material from that panel (encoders differ, prompting does not; each tool loads
  its own encoder, so the first click after switching re-encodes once) moved here
  rather than being dropped.

### Removed

- **The "About the SAM models" info button** and its overlay panel, superseded by
  the per-model tooltips above.

## [0.2.19] — 2026-08-09

### Changed

- **`jax-ai-js` ^0.1.1 → ^0.2.0.** Its stain-normalization moved out to
  `stain-normalization-js`; this library only ever used the inference API, so
  nothing here changes behaviourally.

  The reason to bump rather than leave it: a consumer on `jax-ai-js` 0.2.x
  ended up carrying **two copies** — 0.2.x hoisted, plus a nested 0.1.x for this
  library — which a bundler then emitted as two lazy chunks of the same code.

## [0.2.18] — 2026-08-09

### Fixed

- **YOLO detections keep their interior voids.** `YoloDetectToolService` built
  each `Region` from `poly.exterior` alone, so a mask with a hole through it was
  committed solid. This does not look like _lost_ geometry, it looks like a
  detection that **over-covers** — which is the harder failure to notice.

  Holes now travel through the same view→image transform as the exterior; a ring
  left in view-local pixels lands elsewhere on the slide, frequently outside its
  own exterior. Each polygon already owned its own rings (the tracer emits them
  that way, and the segmenter service mapped them through), so a mask that splits
  into several polygons under thresholding needs no disambiguation — the rings
  were simply being dropped at the last step.

  Rings that simplification reduces below three points are dropped rather than
  emitted as geometry that bounds nothing, and `holes` is left unset rather than
  set to `[]`, so a solid region does not round-trip through export as a donut
  with no rings.

### Added

- **`RetinalSegmenterService.getModel` accepts an `AbortSignal`.** The retinal
  checkpoint is ~590 MB; previously a cancel reached the inference but not the
  download, so the transfer kept running and the UI sat in "Cancelling" until it
  finished. `segmentSemantic` passes the run's own signal through.

  Cancellation lands within one graph compile rather than instantly: ORT session
  creation cannot be interrupted once started, so the signal is rechecked after
  the download and before the session is built.

  A cancel deliberately does **not** abort a load already in flight. That promise
  is shared — the toolbar tool and a host's pipeline both use this service — so
  one caller's cancel must not tear the model out from under another. A second
  caller joining an in-flight load simply waits.

### Changed

- **`jax-ai-js` ^0.1.0 → ^0.1.1**, which is where the signal plumbing lives:
  `fetchModel` already honoured a signal, but `fromPretrained` never passed one.
  No API breaks; the option is additive.

## [0.2.17] — 2026-08-09

### Added

- **Retinal-layer segmentation** — a toolbar tool, a parameter dialog, and
  `ISemanticSegmenter` / `SEMANTIC_SEGMENTER`, backed by `jax-ai-js`.

  A third segmentation port rather than a reuse of the other two, because the
  output is a genuinely different shape: cellpose separates touching instances
  of one class, YOLO returns overlapping classified objects with a confidence
  each, and this returns layers that tile the image, never overlap, and where
  two disconnected patches of a class are one finding rather than two objects.
  There is no per-object confidence and no NMS because there are no objects.

  **Only the VNet checkpoint is enabled.** Against the ground-truth masks
  shipped with them, VNet scores mIoU 0.9061 and the three ResUNet-a variants
  0.27–0.31. That is not quantization damage — each ONNX export reproduces its
  own Keras original exactly. They disagree with the _masks_, folding
  ground-truth class 1 into their class 2 and class 3 into background, and no
  relabelling rescues them (the best of all 24 permutations reaches 0.36). Their
  weights are unpublished pending that question, so their registry entries carry
  an empty `modelUrl` and a specific reason. They are listed rather than deleted
  so a host can show them as unavailable instead of pretending the server's
  choice does not exist.

  **WebGPU only, with no fallback**: ORT-Web's WASM EP dies with
  `std::bad_alloc` on these graphs at 512², at every precision.
  `WebGpuRequiredError` is re-thrown unchanged so a host can show a real
  unsupported-browser message.

  An empty result distinguishes "found nothing" from "was unsure everywhere" —
  the second is the signature of the wrong magnification or wrong preprocessing,
  and reported as a plain empty result a misconfiguration is indistinguishable
  from an empty field.

## [0.2.16] — 2026-08-08

### Added

- **`Region.source`** — which automated tool produced a region, absent on
  anything the user drew. A tool can then replace its _own_ previous output on
  a re-run without touching hand-drawn work or another tool's results.

  The YOLO tool now does exactly that. Appending unconditionally meant every
  tuning run stacked onto the last, so the viewer accumulated overlapping
  results from parameters no longer in effect — after four runs it read as
  full coverage when a single run had a quarter of the band missing.

  A marker on the data rather than object identity, because regions may be
  re-minted as they pass through the store.

## [0.2.15] — 2026-08-08

### Changed

- **Retina defaults: 60% tile overlap and a 0.8 cross-tile merge threshold.**
  Cross-tile merging uses intersection-over-_smaller_, so at 0.3 a fragment is
  discarded once 30% of its own area is covered by a larger box — even when most
  of it lies outside. On a structure detected as a chain of overlapping
  fragments that deletes the middle ones.

  Measured on one slide: at 0.3, two boxes covering 75% of the band with a
  3150px hole straight through it; at 0.8, four boxes covering 100% with no
  hole, costing two overlapping pairs. The merge value now matches what jit-ui
  already sends the server for this checkpoint.

  This diverges from the server's own table, which uses 0 overlap and 0.3 here
  and has the same blind spot.

## [0.2.14] — 2026-08-08

### Fixed

- **The scale re-crop produced a 0x0 image.** `ImageBitmap.close()` zeroes the
  bitmap's width and height, and those were read _after_ closing it — so the
  crop came back as a 0x0 image carrying a full pixel buffer. Inference then ran
  on nothing and reported no detections, with no error raised anywhere.
- **`downsamplingFactor` is now seeded in the toolbar tool's defaults.** The
  dialog exposed the control but nothing initialised it, so it read as 0 and the
  re-crop never ran — which is the only reason the bug above stayed hidden here.

## [0.2.13] — 2026-08-08

### Added

- **YOLO detection toolbar tool.** A split button next to the cellpose tool:
  run, pick the checkpoint, open parameters. Unlike the SAM and cellpose tools
  it takes no prompt — a detector finds objects across a field rather than being
  pointed at one — so it runs on the current view with nothing to draw first.

  The parameter dialog carries the same vocabulary as the pipeline step and the
  server tool (confidence, per-tile IoU, cross-tile merge, tile overlap,
  downsampling factor, segmentation mode, min area, outline simplification), so
  a result obtained here is reproducible in either. Switching checkpoint
  re-seeds the parameters from that model's own registry defaults, which encode
  the scale and crowding it was trained for.

- **`InstanceSegmentOptions.downsamplingFactor`** — the scale to run at, as a
  divisor of full resolution, matching the server's meaning. It matters more
  than any threshold: run a detector at the wrong object scale and it finds
  nothing. The toolbar tool honours it by re-cropping the region through
  `TileAccessPort`, since a tile-backed image still holds detail the displayed
  pixels have discarded.

## [0.2.12] — 2026-08-08

### Fixed

- **Detections without an outline are no longer discarded.** A detection with no
  mask was dropped, which silently emptied the entire result in detection mode:
  no masks means no polygons, so every object vanished and the caller saw
  nothing at all despite the model having found them. The server does not behave
  that way either — it always writes a box feature and only _adds_ segmentation
  outlines when asked. Callers now receive the box and decide what to do with it.

## [0.2.11] — 2026-08-08

### Changed

- **YOLO runs now relay the worker's own phase narration** instead of deriving a
  status from tile counts. Tile counts say nothing until the first tile
  completes, which is exactly the stretch where a first run is compiling WebGPU
  shaders — so the UI sat on one unchanging message through the longest pause of
  the run. Requires `yolo-segdetect-js@^0.1.2`, which reports the phases.

## [0.2.10] — 2026-08-08

### Added

- **`InstanceSegmentOptions.signal`** — cancellation for a YOLO run. Previously
  the contract had no way to express it, so a host holding an `AbortController`
  could not stop a run at all; the only escape was reloading the page.
  Cancellation is cooperative and lands at a tile boundary.
- **`InstanceSegmentOptions.withMasks`** — run detection without mask assembly.
  Mask assembly dominates a run's cost, so a host in detection mode should not
  pay for it. Outline tracing follows the same flag; there is nothing to trace
  without masks.
- **`InstanceSegmentProgress.onBytes`** — raw download byte counts alongside the
  0..1 fraction. A fraction cannot be converted back into bytes, so a host that
  renders a size had to invent the numbers, which showed up as "0 MB / 0 MB".

### Changed

- Requires `yolo-segdetect-js@^0.1.1`, which bounds mask assembly. Under 0.1.0 a
  detection with an out-of-range box could make a run appear to hang.

## [0.2.9] — 2026-08-08

### Added

- **Browser YOLOv8-seg instance segmentation**, backed by the new
  [`yolo-segdetect-js`](https://www.npmjs.com/package/yolo-segdetect-js) package
  (lazy-imported, so apps that never run it pay nothing in their initial bundle).

  A new port rather than an extension of `ICellSegmenter`: that contract returns
  a per-pixel label map, which suits densely packed cells but cannot represent
  what a detector produces — overlapping instances, each with its own class and
  confidence. `IInstanceSegmenter` / `INSTANCE_SEGMENTER` returns polygon rings
  in image pixels instead, ready to become `Region`s without a second conversion.

- **`YOLO_MODELS` registry**, mirroring `SAM_MODELS`: the four published
  checkpoints on public HF URLs by default, repointable at private hosting via
  `setYoloModelUrls`. Each entry carries the defaults its checkpoint was trained
  for — the embryo models want heavy tile overlap and loose merge thresholds
  because their objects are large and touch — so a host that just picks a model
  gets sane behaviour without knowing any of that.

- **`YoloSegmenterService`**, the default `IInstanceSegmenter`. Unlike
  `CellposeSegmenterService` it caches **per model id**, since there are four
  checkpoints rather than one; a failed load is evicted so the next caller
  retries instead of inheriting a rejected promise.

### Fixed

- **`YoloSegmenterService.dispose()` no longer leaks a model that is still
  loading.** It enumerated only loaded instances, so an in-flight load was
  skipped, then finished, re-populated the cache and left a live worker and ORT
  session behind — after disposal had reported success. Disposal now awaits an
  in-flight load and releases what it built, while leaving alone any newer load
  that started in the meantime.

## [0.2.8] — 2026-08-07

### Fixed

- **`minPixelRatio` is back to OpenSeadragon's default `0.5`.** The value of `1`
  introduced in 0.2.7 was based on a misreading of the option and made zoom
  **worse than stock**. From `TiledImage._getLevelsInterval` in OpenSeadragon
  6.0.2:

  ```
  highestLevel = floor( log2( currentZeroRatio / minPixelRatio ) )
  ```

  `minPixelRatio` is a floor on how small a tile pixel may shrink, and it
  _divides_ into the ratio — so **raising it selects a coarser level**, not a
  finer one. OSD's own comment on the default says as much: _"closer to 0 draws
  tiles meant for a higher zoom at this zoom"_.

  Measured live on a flat 22304×24528 image whose pyramid levels are
  697/1394/2788/5576/11152/22304, with OSD's formula predicting the selected
  level correctly in all nine trials:

  | `minPixelRatio`          | zoom 2               | zoom 8               | ≈1:1                    |
  | ------------------------ | -------------------- | -------------------- | ----------------------- |
  | `1.0` (0.2.7)            | 1.34× upscaled       | 1.34× upscaled       | 1.86× upscaled          |
  | **`0.5` (this release)** | 0.67× — no upscaling | 0.67× — no upscaling | 0.93× → full resolution |
  | `0.25`                   | 0.33×                | 0.33×                | 0.93×                   |

  `0.5` is therefore what actually delivers "never upscaled below native, full
  resolution at 1:1". `0.25` is not an improvement: it jumps two rungs finer and
  fetches roughly 4× the tiles for no visible gain, and the ingress does not
  cache tiles (verified: 815 of 815 requests reached the service), so every
  viewer pays that cost.

  The value is set explicitly rather than deleted so the intent stays greppable
  and the test can pin it. `openseadragon-viewer-options.spec.ts` now asserts
  `0.5` and was mutation-checked — raising it back to `1` fails the suite.

  What actually fixed soft zoom on flat images was **server-side**: gap-filling
  pyramid levels, which removed a 24× hole between the preview size and full
  resolution. This library setting was never the lever.

## [0.2.7] — 2026-08-07

> **Superseded by 0.2.8.** The `minPixelRatio: 1` change below is based on a
> misreading of the option — it selects _coarser_ levels, not finer — and was
> reverted. See 0.2.8.

### Changed

- **OpenSeadragon switches to a finer pyramid level as soon as the current one
  would be upscaled at all** (`minPixelRatio: 1`). OSD's default of `0.5`
  tolerates displaying a level at up to 2× magnification before fetching the
  next one, which reads as a soft image that abruptly sharpens once the
  threshold is crossed. At `1` the displayed level always has at least one tile
  pixel per screen pixel, so the only visible pixellation is past 1:1 — where
  the blocks are genuine source pixels (`imageSmoothingEnabled: false` already
  renders those crisply).

  This trades tile volume for sharpness: finer levels are requested at lower
  zooms than before. On **flat (non-pyramidal) images it is not a fix on its
  own** — their descriptors have no rungs between the preview size and full
  resolution (measured on dev, `NZ.tif` steps 931×1024 → 22304×24528, a 24×
  jump), so there is no finer level to switch to and the setting only moves the
  jump to full-resolution tiles to a lower zoom. Pair it with gap-filling
  pyramid levels server-side.

### Added

- `openseadragon-viewer-options.spec.ts` — captures the options object actually
  handed to the OSD factory and asserts the values the viewer depends on
  (`minPixelRatio: 1`, `maxZoomPixelRatio: 20`, `minZoomImageRatio: 0.01`).
  These are OpenSeadragon config keys rather than library code: OSD silently
  falls back to its own defaults if one is misspelled or renamed upstream, so
  they were previously invisible to both the test suite and grep.
- This `CHANGELOG.md`.

### Fixed

- Example (dev server only): the library's web workers load again, so SAM
  segmentation and the region editor's mask export no longer fail with "SAM
  worker crashed". The library starts its workers with
  `new Worker(new URL('./x.worker', import.meta.url))`; Vite's dependency
  pre-bundling copies that URL into the optimized chunk **without** emitting the
  worker body, so the request resolved to `node_modules/.vite/deps/x.worker`
  where nothing exists, the dev server answered with `index.html`, and the
  browser rejected the script for its `text/html` MIME type. A small
  `apply: 'serve'` plugin now rewrites those requests to the real worker bundles
  `npm run bundle-workers` emits beside the FESM. The library itself is
  unchanged and production builds never needed this — rollup resolves
  `./x.worker` and emits proper worker chunks.

## [0.2.6] — 2026-08-05

### Fixed

- A newly selected image is no longer silently discarded while another is still
  rendering — a newer image now **preempts** the in-flight render instead of
  being dropped ([#5](https://github.com/TheJacksonLaboratory/sci-image-visualizer/issues/5)).
- Added `renderToken`, a monotonic render generation. All `RenderOrchestrator`
  callbacks bail when their token is stale, so a superseded render can no longer
  paint, clear `running`, release the newer render's overlay (the indefinite
  loading-overlay hang), or apply its ROIs.
- `renderPhase` bails before loading starts, and the render being replaced calls
  `plotService.cancelLoading?.()` so the napari backend stops streaming frames.

## [0.2.5] — 2026-07-30

### Fixed

- Display changes (channels, colormaps, window/level) no longer destroy
  OpenSeadragon tile caches mid-drag.
- The library renders its own toast outlets instead of depending on the host
  providing them.

### Added

- Example: multichannel and z-stack images served from the tile server.

### Changed

- CI moved to Node 24 and current GitHub Action majors.

## [0.2.4] — 2026-07-27

### Changed

- `cellpose-js` is a regular dependency rather than a peer dependency.

## [0.2.3] — 2026-07-27

### Changed

- Widened the `cellpose-js` peer range to `^0.4.1`.

### Added

- Example: server-side tile + region-zoom path for gigapixel images, the Sirius
  Red gigapixel slide in the tiled gallery, and a dev GKE deployment wired to
  the live demo.

### Fixed

- Example: heatmap preview for tiled images; cellpose worker loading under Vite
  dev.

## [0.2.2] — 2026-07-25

### Added

- 3D: multichannel **Surface** follows the pane-selected channel.

## [0.2.1] — 2026-07-24

### Added

- 3D: serverless multichannel **Volume** / **Isosurface**, and **Surface** for
  any image.

### Fixed

- Example: multichannel images stay scalar-gradable so 3D modes remain
  available.

## [0.2.0] — 2026-07-23

### Added

- Serverless multichannel compositing in the OpenSeadragon view, with
  per-channel intensity histograms.
- Client-side intensity histogram for the simple (`tiled: false`) path.
- npm publish provenance.

## [0.1.0] — 2026-07-23

### Added

- Initial public release: OpenSeadragon tiled image view, Plotly plots and 3D,
  napari-js WebGPU renderings, regions & annotation, channels/colormaps, and
  browser-side SAM and cellpose segmentation.

[Unreleased]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.27.0...HEAD
[0.27.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.22.5...v0.23.0
[0.22.5]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.22.4...v0.22.5
[0.22.4]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.22.3...v0.22.4
[0.22.3]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.22.2...v0.22.3
[0.22.2]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.22.1...v0.22.2
[0.22.1]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.20.4...v0.21.0
[0.20.4]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.20.3...v0.20.4
[0.20.3]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.20.2...v0.20.3
[0.20.2]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.20.1...v0.20.2
[0.20.1]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.20.0...v0.20.1
[0.20.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.8.3...v0.9.0
[0.8.3]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.19...v0.3.0
[0.2.19]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.18...v0.2.19
[0.2.18]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.17...v0.2.18
[0.2.17]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.16...v0.2.17
[0.2.16]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.15...v0.2.16
[0.2.15]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.14...v0.2.15
[0.2.14]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.13...v0.2.14
[0.2.13]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.12...v0.2.13
[0.2.12]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.11...v0.2.12
[0.2.11]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.10...v0.2.11
[0.2.10]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.9...v0.2.10
[0.2.9]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.8...v0.2.9
[0.2.8]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/TheJacksonLaboratory/sci-image-visualizer/releases/tag/v0.1.0
