# AI segmentation

SIV can draw regions for you with AI models that run **entirely in your browser**: no image leaves your
computer. The first run of a model downloads it, with a progress bar. It is then cached by the browser, so
later runs start quickly, even offline.

All of them are in the **Cell Segmentation** dialog: automatic segmentation of every object in the view,
prompts (a click or a rectangle per object), following objects through a stack, and classifiers. Your
application may add its own tools to the toolbar (for example a detection model in JAX Image Tools).

!!! info "What the models see"
    The models read the image at the scale they were trained for, whatever your zoom. A click or a rectangle
    is segmented from the 768 × 768 full-resolution pixels around it (more when the object is larger), and
    Cellpose-SAM reads the view at full resolution and brings the cells to 30 pixels. When you are zoomed
    out, the detail comes from the tile server.

    The colours and contrast are those **on screen**. The server cannot reproduce hidden, recoloured or
    windowed channels or an inverted image, so then the screen's own pixels are read, as for an image
    without a tile server: zoom in so the objects are clearly visible. Channels picked in the dialog's
    **Channels** list are read at the models' scale in every case. micro-sam2's and patho-sam's **Segment
    slice** and the stack runs with them read the view as displayed: zoom to the objects first.

## Cell Segmentation

![](../assets/icons/cells.svg){ .siv-icon } **Cell Segmentation** (right of **Channels & Histogram**) opens a dialog on the left with micro-sam2 (SAM
2.1 Hiera models fine-tuned by [micro-sam](https://github.com/computational-cell-analytics/micro-sam)),
micro-sam and patho-sam (SAM 1), and Cellpose-SAM. It is offered in every view with region tools: Image,
Heatmap, Contour, Spatial omics 2D, and a volume view while its slice editor is open. It works on the
**area on screen**, or on the drawn rectangles in it. For a stack, the same area of every
slice is read from the viewer when it holds every slice, else from the tile server; without either, only the
slice on screen can be used.
One run at a time; **Cancel** stops a long one, and opening another image stops it too (its result is not written). The stack's controls (**Segment stack (3-D)**, the
2-D / 3-D choice of the parameters, the **Interactive 3-D and tracking** section and both
**Apply to all slices**) show only when the image is a stack.

| Section | Control | What it does |
| --- | --- | --- |
| Model | model list | Hover a model's info icon for its description. The model for every section: micro-sam2 (automatic, clicks, memory propagation), micro-sam / patho-sam (drawn rectangles, clicks and classifiers; propagation carries each outline on, stopping when the object is gone or changes too much; patho-sam also automatic, with micro-sam's instance decoder, ~22 MB downloaded on first use), or Cellpose-SAM (automatic only: **Cell diameter**, in µm when the image reports its pixel size (default 10 µm), else in image pixels, 0 = as displayed; **Cell threshold**, −6 to 6, lower finds more cells). A change of features drops the trained classifiers. |
| Channels | channel list | For a multichannel (non-RGB) image: up to three channels the models read, in red, green and blue in the order chosen (one: gray). None: the image as displayed. Changing them drops the trained classifiers. |
| Automatic segmentation | **Segment slice** | Every object in the view, on this slice; with rectangles drawn, inside each rectangle, which its objects replace, with its label and colour. Each rectangle is read with a margin of half its size around it (at most a tenth of the view), and its objects are those centred in it, whole. The outlines already there stay, an earlier run's too. With micro-sam (no automatic segmentation): the object in each drawn rectangle, with the rectangle's label and colour; a rectangle that found nothing stays. |
| | **Segment stack (3-D)** | Every object through the stack, in 3-D: an object keeps its `objectId` on every slice. Rectangles work as for a slice; with micro-sam, each rectangle is segmented on every slice, one `objectId` per rectangle. With patho-sam or Cellpose-SAM, slice by slice, the slices' objects joined where they overlap. |
| | **Parameters** | Foreground threshold, seed density, smoothing, foreground weight, separately for 2-D and 3-D (on a stack). With patho-sam: **Foreground threshold**, **Centre distance** and **Boundary distance** (0–1; a seed is where both distances are below theirs), **Foreground smoothing** and **Distance smoothing** (pixels), micro-sam's defaults 0.5, 0.5, 0.5, 1 and 1.6. For every model, Cellpose-SAM included: **Minimum object size** and **Maximum object size** (areas, on each slice; 0: no maximum) and **Outline simplification** (how far a point may move; 0: a light default). They are in µm² and µm when the image reports its pixel size, with the size in image pixels shown under each, else in image pixels; they don't depend on the zoom. **Model defaults** resets them. |
| Interactive segmentation | **Click objects** | While on, a click on an object segments it at once; Shift- or Alt-click leaves a point out of the last object. Turn it off, or press Esc, to pan. |
| | **Segment rectangles** | The one object in each drawn rectangle, on this slice, with any SAM model: the rectangle is replaced by the outline, which takes its label and colour. A rectangle that found nothing stays. |
| Interactive 3-D and tracking (a stack) | **Propagate through z** | The objects clicked or boxed on this slice, on every slice of the volume (both directions). |
| | **Track forward** | The same objects followed from this slice to the last, each slice the next time frame; each object is one track (`trackId`, `t`). |
| Pixel classification | **Paint** | Arms the brush with that class: scribbles are regions with the class's name. A stroke started on a scribble of the class extends it, selected or not, and merges the scribbles of the class it reaches; other classes are never merged. |
| | **Train & classify** | Trains a random forest (200 trees, depth 10) on the scribbles, then splits the view into class regions. |
| | **Classify view** | Classifies the view with the current classifier. |
| | **Apply to all slices** | Classifies every slice of the stack (micro-sam's Apply to Volume). |
| | **Clear annotations** | Removes this slice's scribbles; the classifier stays. |
| | **Clear classification** | Removes this slice's class regions; the scribbles and the classifier stay, and the class map stops following the view until the next classification. |
| | **Filled classes**, **Opacity** | Show the regions filled in their class colours (the default after classifying, at 60%), or as outlines; **Opacity** sets the fill (5–100%, every region's) and fills outlines. Both are in the object classification section too. The class edges follow the classifier's probabilities interpolated between its feature cells, so they are smooth rather than the cells' steps. |
| | **Extend to the view** | On by default. Once the view is classified, panning or zooming out classifies the parts of the view not yet classified: in tiles the size of the view classified, read at its scale (from the tile server, or the chosen channels; an image without a tile server is read from the screen), nearest the centre first, up to 24 tiles each time the view settles. Every tile is normalised with the intensities of the view classified, and the tiles in view are drawn as one class map: a class across tiles is one region, with no tile edges. Moving again stops the run and goes on from the new view; the tiles done stay. |
| Object classification | **Label** | While pressed, a click on an object gives it that class, as a training label (`properties.microSam = "labelled"`), marked by a dot in the class colour; selected outlines are labelled at once. Esc or **Label** again stops. |
| | **Train & predict** | Trains on this slice's labelled outlines, on screen or not (and those of other slices and images trained on), then classifies the others in the view (`"predicted"`, with `confidence`). Outlines are described at full resolution whatever the zoom; without a tile server, or with adjusted display channels, as displayed. |
| | **Classify view** | Classifies the unlabelled outlines of the view without training. |
| | **Apply to all slices** | Classifies the unlabelled outlines of every slice. |
| | **Clear annotations** | Gives this slice's labelled outlines back what they were, and removes their dots; the classifier stays. |
| | **Clear classification** | Gives this slice's predicted outlines back the name and colour they had before their first prediction; the labels and the classifier stay. |
| Both classifiers | **Classify each new image or slice** | With a classifier kept, classifies each image or slice as it opens, once (objects: segmented first when there are none). |
| Both classifiers | **Export** / **Import** | Saves or loads a `.forest.json` classifier (shared with the JIT micro-sam worker). |

Regions it adds are in source `micro-sam` (class regions: `micro-sam-pixel`).

With Cellpose-SAM, a large view is processed in overlapping tiles, and a cell on a seam between tiles is kept
once. Views up to about 6000 × 6000 full-resolution pixels keep full detail; beyond that, or when very small
cells over a large view would need more than the model's budget, the result says to zoom in. A mask narrower
than a third of the cell diameter is dropped: Cellpose-SAM traces small rings on empty background.

### Models

| Model | Best for | Download | Runs on |
| --- | --- | --- | --- |
| **micro-sam2 Hiera-T** (default), **-S**, **-B+**, **-L** (cells) | Light microscopy; automatic, prompts and stacks; larger is more accurate and slower | see the info icon | GPU (WebGPU) |
| **micro-sam2 Hiera-S (EM mitochondria / nuclei)** | Electron microscopy | see the info icon | GPU (WebGPU) |
| **micro-sam ViT-T** | Light microscopy; small and fast | ~14 MB | CPU (WebAssembly) |
| **micro-sam ViT-B** | Light microscopy | ~172 MB | GPU (WebGPU) |
| **patho-sam ViT-B** | Histopathology (H&E, stained tissue) | ~180 MB (+22 MB for automatic segmentation) | GPU (WebGPU) |
| **patho-sam ViT-B (int8)** | Histopathology on slow connections | ~100 MB | CPU (WebAssembly) |
| **Cellpose-SAM** | Every cell, any microscopy | ~588 MB | GPU (WebGPU) |

The choice is not remembered after a reload.

| Message | Meaning |
| --- | --- |
| Draw a rectangle around each object to follow, on this slice. | Propagation needs rectangles on the slice on screen. |
| Propagation needs a stack: this image has one plane. | The image has one plane, or its other slices cannot be read. |
| Paint scribbles of at least two classes … | The pixel classifier needs examples of two classes or more. |
| Label objects of at least two classes … | The object classifier needs labelled outlines of two classes or more. |
| This classifier was trained on … features; select that model | The file belongs to another model: select it, then import. |
| … classical features … / … AnyUp … | The file was trained on features the browser cannot compute. |

## Progress and results

The foot of the dialog shows what is happening: the download progress, then steps such as "Encoding the
view…" or "Tile 2/6: …", with a ✕ that stops the run. When it finishes, it says how many objects were
segmented.

| Message | What to do |
| --- | --- |
| 0 objects segmented. | Zoom in, adjust contrast, or redraw the rectangles tighter. For Cellpose-SAM, check the cell diameter. |
| …The view was read below full resolution: zoom in for finer detail. | The view was too large to read at the cells' best scale, or only the screen's pixels could be read: zoom in, or draw rectangles, and run again. |

Segmentation results are ordinary regions: undo them with ++ctrl+z++, edit them, classify them, export them.

## Tools added by your application

Applications can add their own segmentation or detection tools to the toolbar, each with a model picker
<i class="pi pi-chevron-down"></i> and a **Parameters** button <i class="pi pi-sliders-h"></i>. The parameters
dialog has **Reset to model defaults**. Some tools open their own dialog instead (Image view only). Those
tools are documented by your application.
