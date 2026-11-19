# tauri-dock example

A small Tauri app that shows one workspace in several windows: four panels in the first window, a button for a new window, tabs that can be dragged between windows or out of every window to open a new one. It is the surface the end-to-end tests drive, and a reference for what an app built on tauri-dock has to supply itself.

Build and run it as described in the [Develop section of the tauri-dock README](../../README.md#develop): `node examples/basic/scripts/vendor.mjs` from the repository root, then `cargo build` in `src-tauri`, then start the binary. The page is `ui/app.js`: plain JavaScript, no framework.

The example keeps its layout in `workspace.json` in the app's data directory, so closing it and starting it again brings back the panels and windows as they were (what is kept about the windows themselves is described in *What is kept* in the README). The `DOCK_EXAMPLE_*` environment variables listed at the top of `src-tauri/src/main.rs` exist for the tests; none of them has to be set.

## Who does what

What a user of an app built on tauri-dock expects, and which part of it the library provides and which part the app has to write. The right-hand column shows where the example does it.

| The user expects | The library | The app | In the example |
|---|---|---|---|
| Panels, splits and tabs that can be rearranged by dragging, with a visible target while dragging | the `<dock-root>` element and its drop overlay | nothing | `attachRoot(element, host)` |
| A panel dragged out of every window opens a window of its own | tears the panel off, opens the window, moves the panel | nothing | `attachRoot` |
| A hint that dragging out of the window does something | raises `dock-drag` with the pointer position in the window; does not say whether the pointer is over another window of the app | draws the hint | the line at the bottom of the window while the pointer is outside it; it names both outcomes because the library does not say which one will happen |
| A sign that the new window is on its way | marks the panel as loading and raises `dock-window-pending` (`start`, then `done` or `failed`) | optionally draws its own wait | a status line in the header; the *New window* button is disabled while its window opens |
| Going back to the default layout | nothing: the default layout is the app's own list of operations | provides the button and replays the list | *Reset layout* in the primary window (asks for a second click) |
| Being told that the layout of the last run could not be used | reports it through `onRestoreError`, sets the file aside as `<file>.rejected` and starts from `initial` | decides what the user sees and what to start from | a banner above the panels with the plugin's message (it names the file that was set aside when the file itself was unusable) and a dismiss button |
| The layout of the last run, restored | writes the workspace to a file (`Builder::persist`) and restores it | turns it on | on by default, in the app's data directory |
| A panel that the app no longer has is not left behind after an update | nothing: panel content belongs to the app | compares the restored workspace with its own panels | not needed here: the example's panels are fixed |
| Undoing a mistake | nothing: there is no undo | not provided here | not provided |

The first column is what an end user would say; the other three are what a developer has to build.
