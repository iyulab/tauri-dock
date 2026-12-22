# Changelog

Nothing has been released yet and every package is `0.0.0`. The list below is what the repository contains, newest first,
in sections by the day a change was committed. To see which entries apply to the checkout you have, take its date
(`git log -1 --format=%cs`): the sections dated on or before it are in it. For a checkout made on the day of a section,
compare `git log --oneline` with the commits named in that section's **Breaking** entries. Changes a consumer has to
follow are marked **Breaking**. See *Stability* in the README for what may change without notice.

## Unreleased

### 2026-12-22

#### Breaking

- `Transport` has two more members, `switchWorkspace` and `onWorkspaceClosed`; `HelloReply` and `Applied` carry the number of
  the `workspace` they belong to. Only a transport of your own has to follow (the compiler names what is missing); `connect`
  and `MemoryBroker` do already. The page and the plugin must be from the same checkout: calls now name that number, and the
  plugin refuses one without it.
- The `dock:default` permission set includes two more commands, `switch_workspace` and `forget_workspace`. Both are refused
  unless the app sets `Builder::named_workspaces`, except that the primary window may reopen the workspace the app started
  with. An app that lists the permissions one by one adds them only if it uses them.

#### Added

- A layout for each person: `Builder::named_workspaces` (or `named_workspaces_in`) keeps workspaces under names of their own,
  `Host.switchWorkspace(name)` changes to another while the app runs, `openWorkspace(name)` chooses one before `connect`, and
  `forgetWorkspace(name)` removes one from the machine. `onWorkspaceClosed` tells a window the app opened itself.

#### Fixed

- Closing the primary window before it has joined no longer waits three seconds for a snapshot nobody can give.

### 2026-11-20

#### Breaking

- `Host.store` is a read-only `WorkspaceView` (`getState`, `subscribe`) instead of dock-core's full store (commit
  `8cb194b`). Code that called `replace` or `dispatch` on it changed one window only and left every window reporting the
  same `seq`. The signal is the compiler: `Property 'replace' does not exist on type 'WorkspaceView'` (or `'dispatch'`).
  The replacement is `host.submit(op)`, which puts the operation in the global order and resolves once it has been applied
  or refused.
- A root whose window has gone (it vanished, or the plugin ended it) has its content taken back by the primary window at
  once, not after `reconcileGraceMs` (`06776f7`). The grace period now only covers a root whose window has not been opened
  yet.
- The commands the plugin exposes grew by `close_ack` (`06776f7`); the `dock:default` permission includes it, so apps that
  use the default permission set need no change.

#### Added

- `Builder::snapshot_idle` (default 2 s): a snapshot is requested once operations have stopped, so a force-quit or crash
  loses at most the operations of the last pause. `Builder::close_timeout` (default 5 s): a window whose page does not
  confirm a close request is ended by the plugin.
- `onRestoreError`, called also when the stored file could not be used at all; `onApplied(applied, outcome)`, the
  operation log of a window; `onPanelsReturned(event)` on the primary window; `host.fingerprint()` and
  `findDivergence()` to compare what windows hold.
- `@iyulab/tauri-dock/testing`: `MemoryBroker`, an in-memory stand-in for the plugin for tests in plain Node.
- `DockCommandError` with code `not-allowed` for a missing permission, naming the permission and where to add it.
- `Builder::restore_window_geometry` (default on, with `persist`): the position and size of the windows for extra roots are
  stored in the same file, by root, and each window reopens where its root was last seen. A position on a monitor that is gone
  is dropped and a window too big for its monitor is made smaller. The file only gained a field: an older build ignores it,
  and a file without it restores as before.
- While a torn-off panel's window opens, the panel is shown as loading in the window it came from, and the app is told:
  `DragOptions.onWindowPending(event)` (`WindowPending`: `phase` `start`, then `done` or `failed`, with the `panel`, the
  new `root` and, on failure, a `message`), raised on the element by `attachRoot` as a `dock-window-pending` event.
  `DragPort` gained the optional `setPanelState(panel, 'loading' | 'ready')`, which `<dock-root>` has. A failed tear-off
  gives the panel back, as before.
- `ConnectOptions` (`connect` takes it instead of `JoinOptions`, which it extends) with `showFailure`, default `true`.
- README: install from checkouts and what goes with what, a first window, running an app (`tauri dev`, and why a plain
  debug `cargo build` can show "connection refused"), more windows, what is kept and the saved format, troubleshooting
  including panels an update removed (a recipe that is type-checked and run in the tests), testing your windows.
- Example app: a *Reset layout* button, a banner when the saved layout could not be used, a hint while a dragged tab is
  outside the window, a status line while a window opens, and a README that says which of these the library provides and
  which the app has to write.

#### Changed

- `connect` now also writes the reason into the page when the window cannot join (most often because no capability grants
  the plugin's permissions), where the window used to stay blank with the explanation only in the console. It still
  rejects with the same error. `showFailure: false` turns the message off for apps that render the failure themselves.
- The example app keeps its layout in `workspace.json` in its data directory by default, as a real app would;
  `DOCK_EXAMPLE_NO_PERSIST` turns that off (the end-to-end tests set it).
- A window torn off near the edge of a screen opens inside the usable area of that monitor instead of partly outside it.
- The error for a restored workspace that is invalid no longer reports a sequence number that means nothing for a
  restored state.
- The host's timers no longer keep a Node process alive.

#### Fixed

- A window torn off onto a monitor whose scale differs from the one it was made on opened far from the drop point: its size
  was judged at the wrong scale and the system moved it again on arrival. It is now sized for the monitor it lands on and put
  back if the system moved it.
- A stored file that does not parse (for example cut off by a crash) was replaced by the next save without a trace. It is
  kept as `<file>.rejected`, reported through `onRestoreError` (or `onError`), and the workspace starts from `initial`.
- A secondary window whose renderer had died could not be closed and held its panels until the app quit.
- `npm run link:dock-core` kept linking an old build of dock-core after the checkout moved to another commit.

### 2026-11-19

The first commits.

#### Added

- **Plugin** (`tauri-plugin-dock`): puts operations in one global order and announces them to every window; opens a window
  for each extra root; finds the window under the cursor while a drag is held (Windows only; elsewhere it reports
  `unsupported`); keeps the workspace in a file (`persist`, `persist_to`) and starts the next run from it.
- **Window side** (`@iyulab/tauri-dock`): `joinDock` / `connect`, `attachRoot` for a `<dock-root>`, drag between windows
  and tear-off into a new window, closing a window without losing its panels, reconciliation of roots and windows.
- A stored layout that is not used is kept aside instead of being overwritten, and the windows for extra roots are titled
  like the app.

#### Changed

- `Transport` (the connection a window joins through; only custom transports implement it) gained the required members
  `onWindowEvent` and `onSnapshotRequest` (commit `67a1001`, within the first day, before anything was published). Nothing
  was added to it after that: `HelloReply.restoreError` is optional, and the close confirmation is sent by the Tauri
  transport, not through the interface.
