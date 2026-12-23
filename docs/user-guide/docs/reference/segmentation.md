# AI segmentation

SIV can draw regions for you with AI models that run **entirely in your browser**: no image leaves your
computer. The first run of a model downloads it, with a progress bar. It is then cached by the browser, so
later runs start quickly, even offline.

![Segmentation tools and the SAM model picker](../assets/screenshots/seg-tools-group.png)

There are two kinds of tool:

- **Prompted** tools act on what you show them: **Segment** uses the rectangles you draw; **SAM point
  prompts** uses your clicks.
- **No-prompt** tools sweep the whole current view, so there is nothing to draw first: **Cellpose-SAM**
  (which segments inside your rectangles instead if you draw some), and the tools your application may add
  (for example a detection model in JAX Image Tools).

!!! info "What the models see"
    In the Image view, the models read the pixels **as displayed**: the visible part of the image, with
    your brightness, contrast and colours. Only the on-screen part of a rectangle is segmented. Zoom so
    the objects are clearly visible and fill a good part of the view, and set the contrast first.
    Cellpose-SAM with no rectangles is the exception: it reads the view at the resolution its cell
    diameter sets (see [Cellpose-SAM](#cellpose-sam)).

## Segment (SAM box prompt)

![SAM box prompt: rectangles replaced by masks](../assets/screenshots/seg-sam-box.png)

![](../assets/icons/sam-box-prompt.svg){ .siv-icon } **Segment with SAM (box prompt)**:

1. Draw one or more **rectangles** (++r++) around objects.
2. Click **Segment**.
3. Each rectangle that produced a mask is replaced by the outline of the object inside it. Rectangles that
   found nothing stay, so you can adjust them and retry.

New regions get the class **sam**. The image is encoded once; each box is then quick.

## SAM point prompts

![SAM point prompt with an exclude point](../assets/screenshots/seg-sam-points.png)

![](../assets/icons/sam-point-prompt.svg){ .siv-icon } **SAM point prompts** is a tool you switch on:

| Action | Effect |
| --- | --- |
| Click an object | Segments it as a **new** region. Each plain click starts a new object. |
| ++shift++ or ++alt++ + click | Adds an **exclude** point that refines the current object. |
| ++enter++ | Commits the current object. |
| ++esc++ | Removes the current object. |

The model loads when you switch the tool on. Clicks made while it is busy are ignored.

## Choosing the SAM model

Click <i class="pi pi-chevron-down"></i> **Pick the SAM model** next to Segment. The choice applies to both
SAM tools, which share one loaded model. Hover <i class="pi pi-info-circle"></i> beside a model for its size,
speed and domain.

| Model | Best for | Download | Runs on |
| --- | --- | --- | --- |
| **micro-sam ViT-T** (default) | Light microscopy; small and fast | ~14 MB | CPU (WebAssembly) |
| **micro-sam ViT-B** | Light microscopy; highest accuracy | ~172 MB | GPU (WebGPU) |
| **patho-sam ViT-B** | Histopathology (H&E, stained tissue) | ~180 MB (+22 MB for automatic segmentation) | GPU (WebGPU) |
| **patho-sam ViT-B (int8)** | Histopathology on slow connections | ~100 MB | CPU (WebAssembly) |

All are Segment Anything models fine-tuned for biomedical images. They differ in the image encoder (the
heavy step, done once per image) and the training domain; prompting works the same. The first run after
switching model or image downloads and encodes once. The choice is not remembered after a reload.

## Cellpose-SAM

![Cellpose-SAM result: one region per cell](../assets/screenshots/seg-cellpose.png)

![](../assets/icons/cells.svg){ .siv-icon } **Cellpose-SAM** finds every cell in the view:

1. Pan and zoom so the view shows the area to segment.
2. Click **Cellpose-SAM**.
3. Each cell becomes a region with the class **cell**. A mask narrower than a third of the cell diameter
   is dropped: Cellpose-SAM traces small rings on empty background. A run only adds regions: the cells of an earlier
   run and every other region stay, so you can segment one channel, then another, and keep both.

With rectangles drawn, it segments inside each rectangle instead. Rectangles that produced cells are
removed; the others stay.

The model works best when cells are about 30 pixels across. Cellpose-SAM reads the view at full
resolution (fetching more detail from the server when you are zoomed out, averaging the screen pixels down
when you are zoomed in), brings the cells to that size for the model, and traces the masks back at full
resolution with smoothed outlines. Your zoom does not change. A large view is processed in overlapping
tiles; a cell on a seam between tiles is kept once. Views up to about 6000 × 6000 full-resolution pixels
keep full detail; beyond that, or when very small cells over a large view would need more than the model's
budget, the view is segmented below the cells' best scale and the result says so.

Cellpose-SAM segments what the view shows: the channels you show, with their colours and contrast. The
server's detail can't reproduce that for a multichannel image, for a hidden or windowed channel, or for an
inverted image, so then the screen pixels are segmented as they are. If they are coarser than the cells'
best scale, the result says to zoom in.

<i class="pi pi-chevron-down"></i> → **Set cell diameter…** next to it sets the cell size and the range of cell
sizes kept. The dialog shows its fields in the unit the image supports:

| Field | Default | Shown |
| --- | --- | --- |
| **Cell diameter (µm)** | 10 | When the image reports its pixel size. |
| **Minimum / Maximum cell size (µm²)** | 0 | The same; cells with a smaller or larger area are dropped. 0: no limit. |
| **Cell diameter (px)** | 30 | Otherwise; in full-resolution pixels. |
| **Minimum / Maximum cell size (px)** | 0 | Otherwise; areas in full-resolution pixels. |

![The cell diameter dialog in µm, with its help showing the image's pixel size](../assets/screenshots/seg-cellpose-diameter-dialog.png){ width="480" }

A diameter of 0 segments the pixels as displayed. The Cellpose-SAM model is large (about 588 MB) and
downloads on first use.

## Cell Segmentation

![](../assets/icons/cells.svg){ .siv-icon } **Cell Segmentation** opens a dialog over the Image view with micro-sam2 (SAM
2.1 Hiera models fine-tuned by [micro-sam](https://github.com/computational-cell-analytics/micro-sam)),
micro-sam and patho-sam (SAM 1), and Cellpose-SAM. It works on the **view on screen**: the area you see, as
displayed or in the channels chosen (or the drawn rectangles in it, for automatic segmentation), cut out the
same way as Cellpose-SAM's rectangles. For a stack, the same area of every
slice is read from the viewer when it holds every slice, else from the tile server; without either, only the
slice on screen can be used.
One run at a time; **Cancel** stops a long one, and opening another image stops it too (its result is not written). The stack's controls (**Segment stack (3-D)**, the
2-D / 3-D choice of the parameters, the **Interactive 3-D and tracking** section and both
**Apply to all slices**) show only when the image is a stack.

| Section | Control | What it does |
| --- | --- | --- |
| Model | model list | Hover a model's info icon for its description. The model for every section: micro-sam2 (automatic, clicks, memory propagation), micro-sam / patho-sam (drawn rectangles, clicks and classifiers; propagation carries each outline on, stopping when the object is gone or changes too much; patho-sam also automatic, with micro-sam's instance decoder, ~22 MB downloaded on first use), or Cellpose-SAM (automatic only: **Cell diameter**, in µm when the image reports its pixel size (default 10 µm), else in image pixels, 0 = as it is; **Cell threshold**, −6 to 6, lower finds more cells). A change of features drops the trained classifiers. |
| Channels | channel list | For a multichannel (non-RGB) image: up to three channels the models read, in red, green and blue in the order chosen (one: gray). None: the image as displayed. Changing them drops the trained classifiers. |
| Automatic segmentation | **Segment slice** | Every object in the view, on this slice; with rectangles drawn, inside each rectangle, which its objects replace (as Cellpose-SAM does), with its label and colour. Each rectangle is read with a margin of half its size around it (at most a tenth of the view), and its objects are those centred in it, whole. Replaces earlier automatic outlines in the same area, even when it finds nothing there. With micro-sam (no automatic segmentation): the object in each drawn rectangle, as the toolbar's **Segment** finds it, with the rectangle's label and colour; a rectangle that found nothing stays. |
| | **Segment stack (3-D)** | Every object through the stack, in 3-D: an object keeps its `objectId` on every slice. Rectangles work as for a slice; with micro-sam, each rectangle is segmented on every slice, one `objectId` per rectangle. With patho-sam or Cellpose-SAM, slice by slice, the slices' objects joined where they overlap. |
| | **Parameters** | Foreground threshold, seed density, smoothing, foreground weight, separately for 2-D and 3-D (on a stack). With patho-sam: **Foreground threshold**, **Centre distance** and **Boundary distance** (0–1; a seed is where both distances are below theirs), **Foreground smoothing** and **Distance smoothing** (pixels), micro-sam's defaults 0.5, 0.5, 0.5, 1 and 1.6. For every model, Cellpose-SAM included: **Minimum object size** and **Maximum object size** (areas, on each slice; 0: no maximum) and **Outline simplification** (how far a point may move; 0: a light default). They are in µm² and µm when the image reports its pixel size, with the size in image pixels shown under each, else in image pixels; they don't depend on the zoom. **Model defaults** resets them. |
| Interactive segmentation | **Click objects** | While on, a click on an object segments it at once (a green dot marks the click); Shift- or Alt-click leaves a point out of the last object (a red dot); Esc clears the clicks. Turn it off to pan. |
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
| | **Train & predict** | Trains on the labelled outlines, then classifies the others in the view (`"predicted"`, with `confidence`). |
| | **Classify view** | Classifies the unlabelled outlines of the view without training. |
| | **Apply to all slices** | Classifies the unlabelled outlines of every slice. |
| | **Clear annotations** | Gives this slice's labelled outlines back what they were, and removes their dots; the classifier stays. |
| | **Clear classification** | Gives this slice's predicted outlines back the name and colour they had before their first prediction; the labels and the classifier stay. |
| Both classifiers | **Classify each new image or slice** | With a classifier kept, classifies each image or slice as it opens, once (objects: segmented first when there are none). |
| Both classifiers | **Export** / **Import** | Saves or loads a `.forest.json` classifier (shared with the JIT micro-sam worker). |

Regions it adds are in source `micro-sam` (class regions: `micro-sam-pixel`). The micro-sam2 models are
also in the SAM model picker, for **Segment** and **SAM point prompts**.

| Message | Meaning |
| --- | --- |
| Draw a rectangle around each object to follow, on this slice. | Propagation needs rectangles on the slice on screen. |
| Propagation needs a stack: this image has one plane. | The image has one plane, or its other slices cannot be read. |
| Paint scribbles of at least two classes … | The pixel classifier needs examples of two classes or more. |
| Label objects of at least two classes … | The object classifier needs labelled outlines of two classes or more. |
| This classifier was trained on … features; select that model | The file belongs to another model: select it, then import. |
| … classical features … / … AnyUp … | The file was trained on features the browser cannot compute. |

## Progress and results

![Segmentation progress toast](../assets/screenshots/seg-progress-toast.png){ width="360" }

A toast at the bottom right (titled **SAM**, **Cellpose-SAM**, **SAM point segmentation** or the tool's name)
shows what is happening: the download progress, then steps such as "Encoding image…", "Segmenting 2/3…",
"Reading the view…", "Running inference (tile 1/4)…", "Tracing cells…". When it finishes, a result toast says how many regions
were added ("Added 3 region(s).", "Added 42 cell region(s).") or that nothing was found ("No masks found.",
"No cells found.").

| Message | What to do |
| --- | --- |
| Draw one or more rectangles, then press Segment. | Draw rectangles first. |
| No masks found. / No mask for these points. / No cells found. | Zoom in, adjust contrast, or redraw the boxes tighter. For Cellpose-SAM, check the cell diameter. |
| The view does not overlap the image. | Pan or zoom so the image is in view. |
| …Zoom in for finer detail: the view was segmented below the cells' best scale. | The view was too large to read at the cells' best scale: zoom in, or draw rectangles, and run again. |
| SAM model unavailable. | The model could not be loaded (network, or the application has not configured it). |
| Segmentation failed. / Cellpose segmentation failed. | Retry; see [Troubleshooting](../troubleshooting.md). |

Segmentation results are ordinary regions: undo them with ++ctrl+z++, edit them, classify them, export them.

## Tools added by your application

Applications can add their own segmentation or detection tools next to these, each with a model picker
<i class="pi pi-chevron-down"></i> and a **Parameters** button <i class="pi pi-sliders-h"></i>. The parameters
dialog has **Reset to model defaults**. Some tools open their own dialog instead (Image view only). Those
tools are documented by your application.
