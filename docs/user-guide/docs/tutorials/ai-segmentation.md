# Segment cells with AI

SIV can segment objects with AI models that run in your browser: nothing is sent to a server. In this
tutorial you use **Segment Anything** (SAM) with rectangles and clicks to outline individual cells, then
**Cellpose-SAM** to outline every cell in an area at once.

**Time:** about 15 minutes, plus model downloads the first time. **You need:** the
[live demo](https://thejacksonlaboratory.github.io/sci-image-visualizer/) and a good connection. The first
run of each model downloads it (about 588 MB for Cellpose-SAM); after that it is cached by the browser.

## 1. Segment with a click

1. Open the sample **img04.png** (cells with blue nuclei and green cytoplasm).
2. Click ![](../assets/icons/cells.svg){ .siv-icon } **Cell Segmentation**, right of **Channels & Histogram**. A dialog opens on the left.
   Keep the model it proposes, **micro-sam2 Hiera-T (cells)**.
3. Under **Interactive segmentation**, click **Click objects**, then click in the middle of a cell.

**What you should see:** the first time, the foot of the dialog shows the model download. Then a new region
outlines the cell.

4. If the region includes too much, for example a neighbouring cell, hold ++shift++ and click on the part
   that should be excluded. The outline is recomputed.
5. Click another cell: each plain click starts a new object. ++ctrl+z++ undoes the last outline.
6. Press ++esc++ to stop clicking.

## 2. Segment with rectangles

1. Press ++r++ and draw a rectangle loosely around a cell that has no region yet. Draw two more around two
   other cells.
2. In the dialog, click **Segment rectangles**.

**What you should see:** each rectangle is replaced by the outline of the cell inside it, and the dialog says
"3 objects segmented." A rectangle in which nothing was found stays, so you can adjust it and try again.

!!! note "What SAM sees"
    SAM reads the area around each prompt at the scale it was trained for, when a tile server has the image.
    The sample images here have none, so SAM reads the pixels on screen: zoom so the objects are comfortably
    visible first. The contrast you set in Channels & Histogram affects the result.

## 3. Choose a model

Open the **Model** list at the top of the dialog and hover the <i class="pi pi-info-circle"></i> next to a model to
read its size, speed and the images it was trained on. [Pick the right
model](../how-to/segmentation.md#pick-the-right-model) says which suits your images.

## 4. Segment every cell with Cellpose-SAM

1. Open the sample **002_img.png**.
2. In the dialog, choose **Cellpose-SAM** and click **Segment slice**. There is nothing to draw: it segments
   the whole view.

**What you should see:** every cell in the view is now a region, and the dialog says how many. Your zoom does
not change.

To segment only part of an image, press ++r++ and draw rectangles over it first: each is replaced by the cells
inside it. Running it again over the same area replaces the outlines found there before.

## 5. Review the results

1. Open the Region Editor. Each object has a row of its own, named **Object 1**, **Object 2**…
2. Delete wrong detections: select them and press ++delete++ (or ++d++).
3. Fix outlines with the vertex tools or the brush, as in [Annotate your first image](first-annotation.md).
4. Give the good ones a meaningful class with <i class="pi pi-tags"></i> **Edit class on selected rows**.

Every segmentation run is a single step in the undo history, so ++ctrl+z++ removes everything it added.

## What you learned

- Clicks: **Click objects**, then click to add an object, ++shift++-click to exclude.
- Rectangles: draw one around each object, then **Segment rectangles**.
- How to pick a model for your kind of images.
- Cellpose-SAM: one click gives one region per cell in the view, or in each rectangle you draw.

## Next

- [AI segmentation how-tos](../how-to/segmentation.md): working with large images, slow connections and
  pre-caching models.
- [AI segmentation reference](../reference/segmentation.md) for every option and message.
