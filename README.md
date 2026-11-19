# tauri-dock

Multi-window layer for [dock-core](https://github.com/iyulab/dock-core): lets several Tauri windows show and edit one docking workspace.

> Work in progress. Nothing here is published yet, and the API will change.

## How it works

Every window keeps its own copy of the workspace and applies to it the same operations in the same order, so the copies stay identical. A window never applies an operation of its own directly:

1. it **submits** the operation to the plugin;
2. the plugin puts it in one global order and **announces** it to every window, the submitter included;
3. each window **applies** it when it arrives, with dock-core's deterministic `apply`.

The plugin never looks inside an operation or a snapshot. What an operation means, and whether it is refused, is decided by dock-core in every window alike.

- **Joining**: a window listens first, then asks to join and receives a snapshot (if it has no state) plus the operations after it.
- **One at a time**: a window submits one operation and waits for it to come back before the next.
- **Lost announcements**: a window that sees a gap in the order, or never sees its own operation, asks again and catches up.
- **Windows**: a workspace has one root per window. The plugin opens the window for an extra root and tells everyone when it is ready or gone.
- **Dragging between windows**: while a button is held only the window that started the drag sees the pointer, so that window asks the plugin which window is under the cursor and tells it what to show (an overlay, then the drop). A drop is committed by the window that receives it, as an ordinary operation. Released over no window of the app, the panel is torn off into a new window: the window is opened first, then one `detach` operation moves the panel, so the workspace never has to be undone if opening fails. The new window opens with its corner where the pointer let go, moved in only as far as needed to lie inside the usable area (monitor without taskbar) of the monitor that point is on.
- **Keeping the workspace**: a window hands in a snapshot when the plugin asks — after 256 operations have piled up (`snapshot_every`), 2 seconds after the last operation when the workspace is persisted (`snapshot_idle`), and when the primary window closes — which lets the plugin forget the operations before it. With `persist` the latest snapshot is also written to a file and the next run starts from it; the primary window then opens a window for every extra root again. A force-quit or crash loses at most the operations of the last pause (or the last 256 during an unbroken run). A stored layout that cannot be loaded goes to the application (`onRestoreError`), which decides what to start from; a file that is not usable at all (cut off, not JSON) is kept as `<file>.rejected`, reported the same way, and the workspace starts from `initial`.
- **Windows and roots stay matched**: the plugin does not read the workspace, so the windows keep the two in step. A root whose window has gone (it vanished, or the plugin ended it) has its content taken back by the primary window at once; a root that never got a window (a closing that stopped halfway, an open that failed) is given a grace period first, because a root is added before its window opens; a window whose root is not in the workspace closes itself.
- **Closing**: closing a secondary window moves its groups back to the primary window (as one operation at a time, so a refusal leaves a consistent state and the window open), removes its root and destroys it. The window's page confirms the request the moment it receives it; a page that does not (its renderer died) is given `close_timeout` (5 seconds by default, `Builder::close_timeout`), after which the plugin destroys the window itself and its panels come back to the primary window. The primary window can tell the user what happened with `onPanelsReturned` (which panels came back from which window; there is no undo). A window whose last panel is moved away closes itself. Closing the primary window ends the app: the other windows are destroyed and the app exits.

## Use

Rust:

```rust
tauri::Builder::default()
    .plugin(tauri_plugin_dock::Builder::new().primary("main").window_url("index.html").build())
```

Allow the plugin in the capability of every window it can open, for example `"windows": ["main", "dock-*"]` with the permission `dock:default`. Without it the plugin's commands are refused by Tauri; the first call then fails with a `DockCommandError` (code `not-allowed`) that names this fix.

Page (the primary window starts the workspace, any window can join):

```ts
import { defineDockRoot } from '@iyulab/dock-core/element';
import { connect } from '@iyulab/tauri-dock/tauri';
import { attachRoot } from '@iyulab/tauri-dock/element';

defineDockRoot();
const host = await connect({ initial, root: 'main' });
attachRoot(document.querySelector('dock-root'), host); // the element shows host.store and its intents are submitted
```

Finding the window under the cursor needs the operating system (windows can overlap), so it is implemented per platform. It works on Windows; elsewhere it reports `unsupported` and a drag is handled inside its own window only.

`host.submit(op)` resolves once the operation has come back in order and been applied, or with the reason the model refused it. `host.store` is a read-only view of the window's workspace (`getState`, `subscribe`); every change goes through `submit`, which puts it in the global order.

## Develop

```
cargo test                  # sequencer, window registry, persistence
npm install
npm run link:dock-core      # until dock-core is published: build and link a local checkout
npm test                    # window side, against an in-memory sequencer
npm run typecheck
```

The example in `examples/basic` is a runnable app: `node examples/basic/scripts/vendor.mjs`, then `cargo build` in `examples/basic/src-tauri`. `npm run e2e` starts it and drives two real windows over the DevTools protocol (Windows/WebView2 only; set `DOCK_EXAMPLE_EXE` if the binary is not under `CARGO_TARGET_DIR` or `target`).

## License

MIT
