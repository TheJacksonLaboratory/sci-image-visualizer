# AI segmentation

SIV's segmentation models run in your browser, on your graphics card when possible. Images never leave
your machine. See [AI segmentation](../reference/segmentation.md) for every option and message.

Every model is in one dialog: click ![](../assets/icons/cells.svg){ .siv-icon } **Cell Segmentation**, right of
**Channels & Histogram**. It opens in the Image, Heatmap and Contour views, in Spatial omics 2D, and in a
volume view with the slice editor open.

## Outline specific objects with rectangles

1. Choose a SAM model (micro-sam2, micro-sam or patho-sam).
2. Press ++r++ and draw a rectangle around each object, a little larger than the object.
3. Under **Interactive segmentation**, click **Segment rectangles**.

Each rectangle that produced a mask is replaced by the object's outline (the largest connected piece), with
the rectangle's label and colour. The others stay, so you can adjust them and run again.

## Outline an object with a click

1. Choose a SAM model.
2. Under **Interactive segmentation**, turn on **Click objects**, then click an object. It is outlined at once.
3. Refine it: ++shift++-click (or ++alt++-click) on parts that should be excluded.
4. Click the next object; every plain click starts a new object. ++ctrl+z++ undoes the last outline.

++esc++, or **Click objects** again, stops.

## Segment every cell with Cellpose-SAM

1. Pan and zoom so the view shows the area to segment.
2. Choose **Cellpose-SAM** and click **Segment slice**.

Every cell in the view becomes a region. Running it again adds the new outlines to those already there: undo
the earlier run, or delete its outlines in the Region Editor, if you do not want both.

To segment only some areas, draw rectangles (++r++) over them first: Cellpose-SAM then segments inside
each rectangle and replaces it with its cells. Rectangles with no cells found stay in place.

### Set the cell size

Cellpose-SAM works best when cells are about 30 pixels across, so it does not segment the pixels at your
zoom level. It reads the view at full resolution, fetching more detail when you are zoomed out, brings the
cells to that size for the model, and traces their outlines back. Your view does not change. Open
**Parameters** and set **Cell diameter** close to the real size: a diameter twice too large halves the
detail the model sees. It is in µm (10 by default) when the image reports its pixel size, else in
full-resolution pixels. 0 segments the pixels as displayed.

!!! tip
    A large view is segmented in tiles ("Tile 3/8: …" in the progress message), so it takes longer, but
    keeps full detail up to about 6000 × 6000 full-resolution pixels. If the result says to zoom in, the
    view was too large to read at the cells' best scale: zoom in, or draw rectangles.

## Segment, follow and classify with Cell Segmentation

The dialog stays open while you change slices. Choose a model at the top:

- a **micro-sam2** model segments automatically, takes clicks and follows objects through a stack with
  SAM2's memory;
- **micro-sam** (ViT-T, ViT-B) and **patho-sam** segment drawn rectangles, take clicks and feed the
  classifiers, and follow objects by carrying each object's outline on to the next slice. **patho-sam**
  also segments automatically, every nucleus of the view, with micro-sam's instance decoder (about 22 MB
  more, downloaded the first time); micro-sam has no automatic segmentation;
- **Cellpose-SAM** segments automatically, a slice or every slice of a stack (the slices' cells joined
  where they overlap), with two parameters: the cell diameter and the cell threshold. The diameter is in
  µm when the image has a pixel size (the dialog shows what it is in pixels), else in pixels.

Every model's automatic segmentation also has a **Minimum** and a **Maximum object size** and an **Outline
simplification**, in µm² and µm when the image has a pixel size (the dialog shows each in image pixels),
else in image pixels. They count in image pixels, not the screen's, so the same values keep the same
objects at any zoom.

The model's features are what the classifiers learn from, so a classifier belongs to the model it was
trained with (with Cellpose-SAM chosen, the classifiers use micro-sam2 Hiera-T's).

**Choose channels.** For an image with several channels of different data (a multi-fluorescence image),
the **Channels** list picks up to three for the models, in red, green and blue in the order chosen (one
alone is read as gray), whatever the display shows. With none chosen, the models read the image as it is
displayed. Changing the channels drops the trained classifiers. An RGB image has no list.

**Segment every object automatically.** Zoom to the objects, then click **Segment slice**, or **Segment
stack (3-D)** for every slice of a stack (one object keeps its number from slice to slice). To segment
only some areas, draw rectangles (++r++) around them first: as with Cellpose-SAM, each rectangle is
segmented and replaced by its objects, which take the rectangle's label and colour. A rectangle is read
with a margin of context around it, so one drawn tight around a single cell finds it; its objects are those
centred in it, whole, even where they cross its edge (a rectangle with none stays; objects found without rectangles are each named and coloured on their own). Running again adds to the outlines
already there. Open **Parameters** to change the thresholds; **Model
defaults** puts back the model's own values.

With patho-sam, automatic segmentation is micro-sam's: the instance decoder predicts each pixel's
foreground and its distances to the object's centre and boundary, and a watershed from the centres
separates touching nuclei. Its **Parameters** are the foreground threshold, the centre- and
boundary-distance thresholds (lower: fewer, surer seeds) and how much the foreground and the distances
are smoothed first. Rectangles work as
with micro-sam2. A stack is segmented slice by slice and the slices' objects joined where they overlap, as
with Cellpose-SAM.

With micro-sam, which has no automatic segmentation, draw a rectangle around each object
first: **Segment slice** then segments the object in each rectangle, and
**Segment stack (3-D)** does so on every slice of the stack (each rectangle one object through the stack).

**Segment objects by clicking them.** Under **Interactive segmentation**, turn on **Click objects** and
click each object: it is outlined at once. Shift-click leaves a point out of the last object, ++ctrl+z++
undoes the last outline, and ++esc++ stops.

**Follow objects through a stack.** The **Interactive 3-D and tracking** section, **Segment stack (3-D)**,
the 2-D / 3-D choice of the parameters and **Apply to all slices** show only when a stack is open. Click
the objects on one slice as above, or draw rectangles (++r++) around them, then click **Propagate through
z** (a volume: every slice, both directions) or **Track forward** (a time series: from this slice to the
last, each slice the next time frame, each object one track). Outlines you deleted are not followed. The
clicked outlines and the rectangles are replaced by the new outlines. A long run shows its progress at the foot of the dialog; the ✕ beside it stops the run.

**Classify pixels.** Name the classes (two to start, **+ Class** for more), click **Paint** beside a class
and paint a few strokes of it on the image with the brush; do the same for each class. Click **Train &
classify**: the view is split into class regions, filled in their colours (**Filled classes** switches to
outlines, **Opacity** sets how much of the image shows through). Pan or zoom out and the class map follows: the new parts of the view are classified tile by
tile, at the scale you trained at (**Extend to the view** turns this off). Paint more where it is wrong and
train again; strokes on other slices or images add to the
training. **Classify view** applies the classifier to a new view without training, **Apply to all slices**
to every slice of a stack, **Clear annotations** removes this slice's strokes, and **Clear
classification** its class regions.

**Classify objects.** Segment objects first (automatically, with Cellpose-SAM, or by hand). Click **Label**
beside a class, then click a few objects of that class on the view: each one clicked is labelled, and a dot
in the class colour marks it. Do the same for each class (Esc, or **Label** again, stops). Click **Train &
predict**: the other objects in the view get a class and a confidence. To correct one, label it with the
right class and train again. **Classify view** classifies a new view without training, **Apply to all
slices** every slice's objects, **Clear annotations** removes this slice's labels, and **Clear
classification** its predicted classes.

The outlines stay as they are, whichever model made them: the model chosen only describes what is inside each, so you can
segment with Cellpose-SAM and classify with any SAM model's features. Objects are read at full resolution whatever the
zoom, a large area piece by piece, and only once. This needs a tile server and the display's channels unadjusted (or
chosen **Channels**); otherwise the view is read as displayed: keep the same zoom from training to classifying then.

**Classify image after image.** Train on a first image, then turn on **Classify each new image or slice**:
each image or slice you open is classified at once with the classifier kept (its objects segmented first,
when it has none). Correct it, train again, and go on: the labels of every image train the classifier.

**Keep a classifier.** **Export** saves it as a `.forest.json` file; **Import** loads one, trained here or
by the micro-sam step of a JAX Image Tools pipeline. Select the model it was trained with first.

## Pick the right model

Open the **Model** list at the top of the dialog, and hover each <i class="pi pi-info-circle"></i> to read the
model's size, speed and training domain.

| Your images | Choose |
| --- | --- |
| Cells or nuclei in light microscopy | micro-sam2 Hiera-T (cells), the default; Hiera-B+ or Hiera-L for accuracy |
| Every cell in the view, of one known size | Cellpose-SAM |
| Light microscopy without WebGPU | micro-sam ViT-T |
| H&E or other stained histology | patho-sam ViT-B |
| Histology on a slow connection | patho-sam ViT-B (int8) |
| Electron microscopy: mitochondria or nuclei | micro-sam2 Hiera-S (EM mitochondria / EM nuclei) |

The choice applies to every section of the dialog. It is not remembered after a reload.

## Speed up repeated segmentation

- SAM encodes the area around a prompt once and then answers each prompt in it quickly. Work through objects
  near each other before moving on.
- The first use of a model downloads it, with its progress at the foot of the dialog. It is then kept in the
  browser's cache, so later sessions start quickly.
- The larger models (ViT-B) use WebGPU when available; without it they are much slower.

## Prepare for working offline or on a slow network

Run each model you need once while you have a good connection: open any image, draw a rectangle and
click **Segment slice** with each model. The models stay in the browser cache. Clearing the
browser's site data removes them.

## Get better results

- **Adjust the display first.** The tools read the image as displayed, so improve contrast in Channels &
  Histogram before segmenting faint objects.
- **Zoom in** on small objects when the image has no tile server, or its channels are adjusted: only the
  screen's pixels can be read then.
- **Keep rectangles on screen.** Only the visible part of a rectangle is segmented.
- **Clean up** with the vertex eraser or the brush, and remove false detections with ++delete++.
- **Simplify** dense outlines: right-click → **Simplify** → **Light (1 px)**.

## Give segmented regions a meaningful class

Results are labelled **Object 1**, **Object 2**…, or like the rectangle they came from. Select them (++ctrl++-click or ++shift++-click their rows
in the Region Editor, or <i class="pi pi-check-square"></i> **Select all regions** if the image has no other
regions) and follow [Relabel many regions at once](classes.md#relabel-many-regions-at-once).

## Run a contributed tool

Applications can add their own tools (for example detection models in JAX Image Tools). They appear at the
end of the toolbar, with a run button, a model picker
<i class="pi pi-chevron-down"></i> and, for most, <i class="pi pi-sliders-h"></i> **Parameters**.
Many of them process the whole current view, so there is nothing to draw first. Their documentation is part of the host application's
guide.
