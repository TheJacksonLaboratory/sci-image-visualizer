# Dockable panels

**Status:** library side and an example host implemented; jit-ui to follow.
[#112](https://github.com/TheJacksonLaboratory/sci-image-visualizer/issues/112), and the first step of
[#89](https://github.com/TheJacksonLaboratory/sci-image-visualizer/issues/89).

## Goal

The viewer's modeless panels open as tabs in the host's side pane, can be dragged out into floating windows, and
dragged back.

## Decision

The library does no docking. It hands each open panel to the host as a **live DOM element** through an optional
port, `PANEL_DOCK_PORT`, and the host's layout does the tabs, floating, re-docking and persistence. jit-ui uses
[dockview](https://dockview.dev/). Without the port, each panel is the floating dialog it always was.

The port has no Angular, PrimeNG or dockview type in it, so it carries over unchanged to a framework-free viewer
(#89), and a notebook or R host (#115) never loads a layout library.

| Goes through the port                                             | Stays a dialog                         |
| ----------------------------------------------------------------- | -------------------------------------- |
| Channels & Histogram, Region Editor, Spatial omics, chart windows | Simplify, tool parameters              |
| Contributed plot modes' panels, dialog tools (Cell Segmentation…) | Save / export, classes, region colours |

## Library side

`<viz-panel>` (`src/lib/panels/`) replaces `<p-dialog>` around each panel's content. With a port it renders the
content into one element and calls `dock()`; without one it renders the dialog.

- **State survives.** The content is projected, so it is created once. Docking, floating, closing and reopening
  move the same nodes; nothing is rebuilt.
- **`shown` waits for `setActive(true)`**, since a chart cannot be drawn before its element has a size.
- **`resizeEnd` comes from a `ResizeObserver`** on the element. A host's layout has no such event.
- **Styles.** A docked panel is outside its component's host element, so `:host ::ng-deep` rules no longer match.
  Panel styles hang from a class on the content instead (`.ch-body`, `.sc-body`).
- **Several viewers.** `id` is unique per open panel; `kind` is stable and is what a saved layout is keyed on. A
  viewer outside the docked layout (in a modal) gets `{ provide: PANEL_DOCK_PORT, useValue: null }`.

## Panels in a browser window of their own

dockview moves the panel's live element to the new window (`addPopoutGroup`); the code keeps running in the page. What
that breaks, and what the library does about it (`src/lib/panels/`):

- **Dropdowns, menus and dialogs** are appended to the injected `DOCUMENT`. `<viz-panel>` provides one that forwards
  to the document its body is in at the time (`documentOf`), so they need no change. Overlays go in an element the
  page made, since PrimeNG rejects another window's `<body>` (its `instanceof Element` fails across windows).
- **Tooltips** use the global `document`. Components shown in a panel import `PANEL_TOOLTIP`, not `TooltipModule`.
- **Charts** are looked up by id with `panelElementById`, not `document.getElementById`.
- **`connectPanelWindow`**, called by the host, mirrors styles and theme, keeps overlays inside the window, passes
  Escape to the viewer and relays chart drags, which Plotly follows on the page's document.

The viewer itself stays in the page: its GPU contexts belong to the main window.

## Host side: what the spike found

`examples/browser-image/dockview-panel-dock.ts` is a working host: run the example with `?dock=1`. Tested with
dockview 8.11.1 in headless Chromium.

- Use the **`dockview`** package. It is the plain-JavaScript entry point and carries the stylesheet;
  `dockview-core` 8 ships no CSS file, and without it every pane is 0 px high.
- **`defaultRenderer: 'always'`** keeps hidden and floating panels in the document. The histogram's SVG node was the
  same one after tab switches, floating and re-docking.
- **Set `--dv-overlay-z-index` on the elements that read it.** dockview declares it in terms of itself, which is
  invalid CSS. The floating windows' resize grips then lose their z-index and cannot be grabbed, and floats
  start at 999 and climb over PrimeNG's dropdowns (1000).
- **Clip floating content by 4 px**, or the always-rendered layer covers the grips.
- A tab floats at 300 × 300 unless the host sizes it.

Not covered by the spike: napari-js (WebGPU) views, the spatial-omics panels (they need a tile server), and
saved layouts.

## jit-ui

dockview owns the **left pane, the viewer and the right pane**, replacing `as-split` and both `p-tabs`.

- Files, Upload, Search and Results become non-closable tabs on the left; Process, Queue and Rules on the right.
  The library's panels open in the right group.
- The viewer is a fixed, header-less panel. The upload detail still replaces it while the Upload tab is selected.
- The active tab stays in `MainFacade` (`selectTabMenuItemL$` / `R$`), as other components switch tabs through it.
  The Upload tab's disabled state and tooltip need a custom tab renderer.
- `setPanelWidth` is fed from dockview's layout event instead of the splitter's.
- The library's panels have a tab button that opens them in a browser window. The app's own panes do not yet: their
  dropdowns would open in the main window.
- The layout is saved per user, keyed on `kind`, and ignored if it does not load.
