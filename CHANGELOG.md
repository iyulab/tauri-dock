# Changelog

Nothing has been released yet and every package is `0.0.0`: the list below is what the working tree contains, newest
changes first within each group. Changes a consumer has to follow are marked **Breaking**. See *Stability* in the README
for what may change without notice.

## Unreleased

### Breaking

- `Host.store` is a read-only `WorkspaceView` (`getState`, `subscribe`) instead of dock-core's full store. Code that called
  `replace` or `dispatch` on it changed one window only and left every window reporting the same `seq`; every change goes
  through `host.submit`.
- A root whose window has gone (it vanished, or the plugin ended it) has its content taken back by the primary window at
  once, not after `reconcileGraceMs`. The grace period now only covers a root whose window has not been opened yet.
- `Transport` (the connection a window joins through; only custom transports implement it) gained the required members
  `onWindowEvent` and `onSnapshotRequest`. Nothing was added to it after that: `HelloReply.restoreError` is optional, and
  the close confirmation is sent by the Tauri transport, not through the interface.
- The commands the plugin exposes grew by `close_ack`; the `dock:default` permission includes it, so apps that use the
  default permission set need no change.

### Added

- **Plugin** (`tauri-plugin-dock`): puts operations in one global order and announces them to every window; opens a window
  for each extra root; finds the window under the cursor while a drag is held (Windows only; elsewhere it reports
  `unsupported`); keeps the workspace in a file (`persist`, `persist_to`) and starts the next run from it.
- **Window side** (`@iyulab/tauri-dock`): `joinDock` / `connect`, `attachRoot` for a `<dock-root>`, drag between windows
  and tear-off into a new window, closing a window without losing its panels, reconciliation of roots and windows.
- `Builder::snapshot_idle` (default 2 s): a snapshot is requested once operations have stopped, so a force-quit or crash
  loses at most the operations of the last pause. `Builder::close_timeout` (default 5 s): a window whose page does not
  confirm a close request is ended by the plugin.
- `onRestoreError`, called also when the stored file could not be used at all; `onApplied(applied, outcome)`, the
  operation log of a window; `onPanelsReturned(event)` on the primary window; `host.fingerprint()` and
  `findDivergence()` to compare what windows hold.
- `@iyulab/tauri-dock/testing`: `MemoryBroker`, an in-memory stand-in for the plugin for tests in plain Node.
- `DockCommandError` with code `not-allowed` for a missing permission, naming the permission and where to add it.
- README: install from checkouts, a first window, more windows, what is kept, troubleshooting.
- `Builder::restore_window_geometry` (default on, with `persist`): the position and size of the windows for extra roots are
  stored in the same file, by root, and each window reopens where its root was last seen. A position on a monitor that is gone
  is dropped and a window too big for its monitor is made smaller. The file only gained a field: an older build ignores it,
  and a file without it restores as before.

### Changed

- A window torn off near the edge of a screen opens inside the usable area of that monitor instead of partly outside it.
- The error for a restored workspace that is invalid no longer reports a sequence number that means nothing for a
  restored state.
- The host's timers no longer keep a Node process alive.

### Fixed

- A window torn off onto a monitor whose scale differs from the one it was made on opened far from the drop point: its size
  was judged at the wrong scale and the system moved it again on arrival. It is now sized for the monitor it lands on and put
  back if the system moved it.
- A stored file that does not parse (for example cut off by a crash) was replaced by the next save without a trace. It is
  kept as `<file>.rejected`, reported through `onRestoreError` (or `onError`), and the workspace starts from `initial`.
- A secondary window whose renderer had died could not be closed and held its panels until the app quit.
- `npm run link:dock-core` kept linking an old build of dock-core after the checkout moved to another commit.
