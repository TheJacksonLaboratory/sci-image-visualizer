# QA: AI segmentation

Test cases for the in-browser segmentation of the **Cell Segmentation** dialog: clicks, rectangles, automatic
segmentation, the model list, Cellpose-SAM and model caching. See [How to use the plan](index.md). Reference:
[AI segmentation](../reference/segmentation.md).

!!! note "Downloads"
    The first run of each model downloads it (micro-sam ViT-T about 14 MB, ViT-B about 172 MB, patho-sam about
    180 MB, Cellpose-SAM about 588 MB). Use a fast connection, and clear the site's data (or use a private
    window) for the cases that test the first download.

Unless a case says otherwise, use `img04.png` (fluorescent cells) in the **Image** view with the dialog open.

## Availability

| ID | Title | Pri | Preconditions / data | Steps | Expected result |
| --- | --- | --- | --- | --- | --- |
| SEG-001 | One segmentation button | P1 | `img04.png` | 1. Look at the toolbar. | **Cell Segmentation** is right of **Channels & Histogram**. There is no SAM or Cellpose-SAM button after the region tools. |
| SEG-002 | Button brings the dialog to the front | P2 | `img04.png` | 1. Click **Cell Segmentation**. 2. Open **Region Editor** and drag it over the dialog. 3. Click **Cell Segmentation** again. | Step 3 brings the Cell Segmentation dialog to the front; it does not close. Its ✕ closes it. |
| SEG-003 | Shown with the region tools | P2 | micro-ct z-stack | 1. Image view. 2. Volume view. 3. Open the slice editor. 4. Open the dialog, then close the slice editor. | Shown in Image; hidden in Volume with the slice editor closed; shown with it open. Step 4 closes the dialog. |
| SEG-004 | Heatmap and Contour | P2 | `img04.png`, Heatmap | 1. Open the dialog. 2. **Click objects**, click a cell. 3. Switch to Image. | The cell is outlined where it is drawn. The dialog stays open in the Image view. |
| SEG-005 | Contributed tools (JIT) | P2 | JIT with YOLO / retinal-layer tools | 1. Look at the toolbar. | Each contributed tool has a run button, a model chevron ("Pick the model") and a Parameters button (sliders icon). Not present in the demo. |

## Model list

| ID | Title | Pri | Preconditions / data | Steps | Expected result |
| --- | --- | --- | --- | --- | --- |
| SEG-020 | Models listed | P1 |  | 1. Open the model list. | micro-sam2, micro-sam, patho-sam and Cellpose-SAM, in groups, each with an info icon. **micro-sam2 Hiera-T (cells)** is chosen. |
| SEG-021 | Model info | P2 | List open | 1. Hover an info icon. | The model's size, speed and training domain. |
| SEG-023 | Model choice not persisted | P3 | Another model chosen | 1. Reload the page. | The default is chosen again. |

## Rectangles

| ID | Title | Pri | Preconditions / data | Steps | Expected result |
| --- | --- | --- | --- | --- | --- |
| SEG-040 | Segment three cells | P1 | `img04.png` | 1. Draw three rectangles (++r++) around three cells. 2. **Segment rectangles**. | "3 objects segmented." Each rectangle is replaced by an outline with its label and colour. |
| SEG-042 | No rectangles | P2 | No regions | 1. **Segment rectangles**. | A message asks to draw a rectangle around each object. |
| SEG-044 | Failed prompts stay | P3 | One good and one empty rectangle | 1. **Segment rectangles**. | The good rectangle is replaced; the empty one stays. |
| SEG-046 | Same result zoomed out | P1 | `microsam-wholeslide` on the example tile server | 1. Zoom in on a nucleus, draw a rectangle, segment. 2. Undo, zoom out to the whole slide. 3. Segment again. | The two outlines are close: the area is read at the models' scale, not the screen's. |
| SEG-049 | Undo | P2 | After SEG-040 | 1. Press ++ctrl+z++. | The rectangles are back. |
| SEG-050 | patho-sam on H&E | P2 | WSI `CMU-1`; patho-sam ViT-B | 1. Draw rectangles around nuclei. 2. **Segment rectangles**. | Outlines fit the nuclei. |

## Clicks

| ID | Title | Pri | Preconditions / data | Steps | Expected result |
| --- | --- | --- | --- | --- | --- |
| SEG-061 | Click objects | P1 | `img04.png` | 1. **Click objects**. 2. Click two cells. | Each is outlined at once, with no dot left on the image. |
| SEG-063 | Exclude point | P2 | After SEG-061 | 1. ++shift++-click part of the last outline. | The outline is recomputed without that part. |
| SEG-065 | Undo and stop | P2 | After SEG-061 | 1. ++ctrl+z++. 2. ++esc++. | The last outline goes. Esc turns **Click objects** off and the dialog stays open. |
| SEG-066 | A large object | P2 | `microsam-wholeslide`, zoomed out | 1. Click a structure larger than 768 px. | It is outlined whole, not cut along a square. |

## Cellpose-SAM

| ID | Title | Pri | Preconditions / data | Steps | Expected result |
| --- | --- | --- | --- | --- | --- |
| SEG-080 | Every cell in a rectangle | P1 | `002_img.png` | 1. Draw one large rectangle. 2. Cellpose-SAM, **Segment slice**. | One region per cell; the rectangle is removed. |
| SEG-082 | The whole view | P2 | `002_img.png`, no rectangles | 1. **Segment slice**. | Every cell in the view becomes a region. The zoom does not change. |
| SEG-083 | No cells | P3 | A rectangle on background | 1. **Segment slice**. | "0 objects segmented."; the rectangle stays. |
| SEG-086 | Run again | P2 | After SEG-082 | 1. **Segment slice** again. 2. Pan by half a view and run again. | Each run adds its outlines; the earlier ones stay. Undo removes the last run's. |
| SEG-087 | Large view | P3 | WSI `CMU-1`, fit to view | 1. **Segment slice**. | The progress shows "Tile i/n: …". The result ends with "The view was read below full resolution: zoom in for finer detail." |
| SEG-088 | Cell diameter | P2 | `002_img.png` (no pixel size), then a WSI | 1. Open **Parameters**. | **Cell diameter (px)** without a pixel size; **Cell diameter (µm)**, 10 by default, with one, with its value in pixels. 0 segments the pixels as displayed. |
| SEG-090 | The channels shown | P1 | `Cytos-3Prime_HeLa-Tunicamycin.zarr.zip` in **Spatial omics**, zoomed out a little | 1. Show only **Nucleus**. 2. Cellpose-SAM at 10 µm, **Segment slice**. | The nuclei are outlined, not the membranes. |
| SEG-091 | No rings on empty background | P2 | The same dataset, a sparse view | 1. Show only **Cell-Membrane**; run at 30 µm. | Only the cells: no grid of small rings in the empty corners. |

## Progress and caching

| ID | Title | Pri | Preconditions / data | Steps | Expected result |
| --- | --- | --- | --- | --- | --- |
| SEG-100 | Progress during download | P1 | Site data cleared | 1. Click an object. | The foot of the dialog shows the download, then the steps, with a ✕ that stops the run. |
| SEG-102 | Failure | P3 | Block the model URL | 1. Segment. | The error shows in red at the foot of the dialog. Unblock and run again: it works. |
| SEG-103 | Model cached | P2 | After SEG-100 | 1. Reload the page. 2. Segment again. | No download step. |
| SEG-105 | Works without WebGPU | P2 | WebGPU off | 1. With micro-sam ViT-T, click an object. | It is outlined (WebAssembly). |
