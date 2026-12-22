# tauri-dock

Multi-window layer for [dock-core](https://github.com/iyulab/dock-core): lets several Tauri windows show and edit one docking workspace.

> Work in progress. Nothing here is published yet. See [Stability](#stability) and [CHANGELOG.md](CHANGELOG.md).

## Install

Nothing is published yet, so both packages are used from checkouts. Put `dock-core` and `tauri-dock` next to each other, then:

```
cd tauri-dock
npm install
npm run link:dock-core   # builds the dock-core checkout (every time) and links it into node_modules
npm run build            # builds this package into dist-js
```

(`DOCK_CORE_PATH` names the dock-core checkout if it is not the sibling directory.) In your app, install both from their folders and add the crate:

```
npm install ../dock-core ../tauri-dock   # peer dependencies: @iyulab/dock-core (any version) and @tauri-apps/api 2
```

```toml
# src-tauri/Cargo.toml
tauri-plugin-dock = { path = "../../tauri-dock" }
```

Both paths assume the checkouts sit next to your app (`../dock-core` and `../tauri-dock` from the app, `../../tauri-dock` from `src-tauri`); use the real locations if they do not.

**Which versions go together.** None are paired yet: every package is `0.0.0`, and the peer dependency `@iyulab/dock-core: *` accepts any build, so nothing checks the pair. Use the two checkouts from the same moment (the current `main` of both) and update them together. [CHANGELOG.md](CHANGELOG.md) lists the changes by the day they were made, so the date of your checkout (`git log -1 --format=%cs`) says which entries apply to it.

Both packages build into a folder that is not in the repository: a bundler that says only that it cannot resolve `@iyulab/tauri-dock/tauri` means the package has not been built yet. Every package is `0.0.0`, so a version mismatch is never reported as one: `Cannot find module '@iyulab/dock-core/element'` means the dock-core build is older than the code that uses it, so run `npm run link:dock-core` again. After pulling either repository, rebuild both.

## A first window

Rust. The primary window starts the workspace; closing it ends the app. `persist` keeps the layout in a file in the app's data directory (on Windows `%APPDATA%\<identifier>\workspace.json`) and the next run starts from it; `persist_to(path)` takes a path of your own.

```rust
tauri::Builder::default()
    .plugin(
        tauri_plugin_dock::Builder::new()
            .primary("main")             // the window that starts the workspace
            .window_url("index.html")    // what the windows for extra roots load
            .persist("workspace.json")
            .build(),
    )
```

Capability: Tauri refuses the plugin's commands to a window that has no permission for them. Windows the plugin opens are labelled `dock-1`, `dock-2`, and so on.

```json
{
  "identifier": "default",
  "windows": ["main", "dock-*"],
  "permissions": ["core:default", "dock:default"]
}
```

Without `dock:default` the first call fails with a `DockCommandError` of code `not-allowed` whose message names this fix (Tauri's own text is `dock.hello not allowed. Permissions associated with this command: dock:allow-hello, dock:default`). `connect` writes that message into the window, so a window that cannot join does not just stay blank, and rejects with the same error; pass `showFailure: false` to render failures yourself.

Page. Every window runs this same page; the primary window uses `root`, `initial` and `onRestoreError`, the others learn their root from the plugin. The HTML has one `<dock-root>`; panel content is the application's, one node per panel slotted by panel id.

```ts
import { apply, createWorkspace, type Op } from '@iyulab/dock-core';
import { defineDockRoot, type DockRoot } from '@iyulab/dock-core/element';
import { attachRoot } from '@iyulab/tauri-dock/element';
import { connect } from '@iyulab/tauri-dock/tauri';

// the layout a fresh install starts with, as operations (a "reset layout" replays the same list)
export const defaultOps: Op[] = [
  { type: 'add-root', root: 'main' },
  { type: 'add-panel', panel: { id: 'files', title: 'Files' }, to: { kind: 'root', root: 'main', ids: { group: 'g-files' } } },
  { type: 'add-panel', panel: { id: 'editor', title: 'Editor' }, to: { kind: 'edge', group: 'g-files', side: 'right', ids: { group: 'g-editor', split: 's-main' } } },
];
const initial = defaultOps.reduce((workspace, op) => apply(workspace, op), createWorkspace());

defineDockRoot();
const element = document.querySelector<DockRoot>('dock-root');
if (!element) throw new Error('the page has no <dock-root>');

// every window runs this same page; `root`, `initial` and `onRestoreError` matter to the primary window only
const host = await connect({
  root: 'main',
  initial, // used when nothing is stored yet
  onRestoreError: (error) => {
    console.warn('the stored layout was not used:', error.message);
    return initial; // start over; an unusable file is kept next to the stored one as <file>.rejected
  },
  onPanelsReturned: (event) => console.info(`${event.panels.map((p) => p.title).join(', ')} moved back from another window`),
});

// panel content is yours: one node per panel, slotted by panel id, in every window that can show it
const syncContent = (): void => {
  const { panels } = host.store.getState();
  const present = new Set<string>();
  for (const child of [...element.children]) {
    const id = child.getAttribute('slot');
    if (id !== null && id in panels) present.add(id);
    else child.remove();
  }
  for (const [id, panel] of Object.entries(panels)) {
    if (present.has(id)) continue;
    const node = document.createElement('div');
    node.slot = id;
    node.textContent = `content of ${panel.title}`; // your component goes here
    element.append(node);
  }
};
syncContent();
host.store.subscribe(syncContent);

attachRoot(element, host); // the element shows host.store, and what the user does in it is submitted
```

What the user does in the element (dragging a tab or a splitter, the tab's ✕, which removes the panel from the workspace for good) leaves it as an operation; `attachRoot` submits it, and the element changes only when the operation comes back in the global order. `host.submit(op)` resolves once the operation has been applied, or with the reason the model refused it. `host.store` is a read-only view of the window's workspace (`getState`, `subscribe`).

Finding the window under the cursor needs the operating system (windows can overlap), so it is implemented per platform. It works on Windows; elsewhere it reports `unsupported` and a drag is handled inside its own window only.

### Running your app

`tauri dev` (for instance `npm run tauri dev` in a create-tauri-app project) starts your dev server and loads it. A plain `cargo build` makes a development build too, because only `tauri build` turns on Tauri's `custom-protocol` feature. If `tauri.conf.json` sets `build.devUrl` (the create-tauri-app templates do), such a binary loads that address and shows "connection refused" when no dev server is running; with no `devUrl` it loads `frontendDist` instead (the example in `examples/basic` is built that way). For a binary that carries its own pages use `tauri build`, or enable the `custom-protocol` feature of the `tauri` crate yourself.

## More windows

A workspace has one root per window. A tab dragged out of every window opens a new window where the pointer let go; to do the same from code, add a root, ask the plugin to open its window and move the panel in:

```ts
import type { Host } from '@iyulab/tauri-dock';

// a panel into a window of its own: the plugin opens the window, then one operation moves the panel there
export async function openInNewWindow(host: Host, panel: string): Promise<void> {
  const root = host.newId(); // a fresh root id
  if (!(await host.submit({ type: 'add-root', root })).ok) return;
  await host.openRootWindow(root);
  await host.submit({ type: 'move-panel', panel, to: { kind: 'root', root, ids: { group: host.newId() } } });
}
```

Opening a window takes a moment. From the release of a torn-off tab until the panel has arrived, `attachRoot` shows the panel as loading in the window it came from (the element's `setPanelState`) and raises `dock-window-pending` on the element, for an app that draws its own wait. `detail` is `{ phase, panel, root, message? }`: `phase` is `start`, then `done`, or `failed` when the window could not be opened or the panel was no longer there, in which case the panel simply stays where it was and `message` says why. Code that opens a window and moves a panel itself, like `openInNewWindow` above, can mark the panel the same way around the call with `element.setPanelState(panel, 'loading')` and `'ready'`.

Everything that moves between windows is data: the panel's id, title and `params`. **Panel content does not move.** The node you slotted for a panel belongs to the window that created it; the window the panel arrives in creates its own node (`syncContent` above does), and text typed or a scroll position set in the first window stays there. If state should follow a panel, keep it in your application, keyed by panel id.

## A layout for each person

An app that people sign in to on a shared machine keeps one layout per person. Name a directory for them in the builder:

```rust
tauri_plugin_dock::Builder::new().named_workspaces("workspaces") // <app data>/workspaces/<name>.json
```

The app starts with the workspace of `persist` (or, without it, with one that is not kept), and the primary window opens another when somebody signs in or out:

```ts
import type { Workspace } from '@iyulab/dock-core';
import type { DockRoot } from '@iyulab/dock-core/element';
import type { Host } from '@iyulab/tauri-dock';
import { attachRoot } from '@iyulab/tauri-dock/element';
import { connect, openWorkspace } from '@iyulab/tauri-dock/tauri';

export interface Shown {
  readonly host: Host;
  readonly detach: () => void;
}

// a layout for each person, in the primary window: `name` is who signed in, `shown` what this returned the last time
export async function showWorkspaceOf(name: string | null, element: DockRoot, initial: Workspace, shown: Shown | null): Promise<Shown> {
  if (shown === null) {
    await openWorkspace(name); // nothing is joined yet
  } else {
    const { saveError } = await shown.host.switchWorkspace(name); // saves, then ends the other windows and this host
    if (saveError !== null) console.warn('the layout was not saved:', saveError);
    shown.detach();
  }
  const host = await connect({ root: 'main', initial, onRestoreError: () => initial });
  return { host, detach: attachRoot(element, host) };
}
```

- `host.switchWorkspace(name)` saves the layout, destroys the windows of the extra roots **without asking** (`onBeforeRootClose` is not called: ask about unsaved work first) and closes the host. Panel content is yours: the nodes you slotted for the last person stay in the page until you remove them.
- `null` goes back to the workspace the app started with, which is what signing out usually means.
- Leaving always works. A layout that cannot be saved comes back as `saveError`; what a late window or a delayed message still says about the old workspace is refused or ignored, so it cannot reach the next person's.
- `forgetWorkspace(name)` removes a layout from the machine, with anything set aside beside it. The open one is refused (`workspace-open`): switch first.
- A name is 1 to 100 characters of `a-z`, `0-9`, `-` and `_`; anything else is refused (`bad-name`). Capital letters are refused because on a file system that ignores case two people would share a file. Use an identifier, not a display name. The files are not encrypted, and they hold panel titles and `params`.

## What is kept, and what is not

- The workspace (panels, splits, which root each is in) is written to the persisted file when a window hands in a snapshot: 2 seconds after the last operation, after 256 operations in an unbroken run, and when the primary window closes. A force-quit or crash loses at most the operations of the last pause (or the last 256).
- On the next run the primary window opens a window for every extra root again.
- **Window position and size are remembered** for the windows the plugin opens: each is written to the persisted file with the workspace (so a move reaches the file with the next snapshot, or when the primary window closes) and the window reopens there. A position on a monitor that is no longer connected is dropped: the window opens where the system puts it, at its stored size, and a window too big for its monitor is made smaller. The primary window is the app's own and is not included. Turn it off with `Builder::restore_window_geometry(false)`. Which window was in front, and maximized or full-screen state, are not remembered.
- Closing a secondary window moves its panels back to the primary window. There is no undo; `onPanelsReturned` lets the app tell the user which panels came back from which window. Closing the primary window ends the app and destroys the others.
- A file that cannot be used (cut off by a crash, not JSON, from a newer version) is kept next to the stored one as `<file>.rejected`; the app is told through `onRestoreError` and starts from `initial`. Without a callback the error goes to `onError`.
- **The saved format** is dock-core's workspace with its `version` (there is only version 1 so far) inside the plugin's file. A layout with a `version` the build does not know is refused rather than guessed at, as above; reading an older version is a question that only arises once a second one exists, and a change of version will be listed in [CHANGELOG.md](CHANGELOG.md) as **Breaking**.

## When something looks wrong

- **A panel is gone**: the tab's ✕ removed it from the workspace. Add it again with an `add-panel` operation.
- **A tab for a panel the app no longer has**: an update removed a panel, but the layout stored by the last run still lists it. Panel content is yours, so the library cannot know; compare the restored workspace with your own list of panels, once, in the primary window, and remove the others (dock-core's `docs/HOSTS.md` describes the stored-layout side of hosting):

```ts
import type { Host } from '@iyulab/tauri-dock';

// after an update removed panels: take the ones the app no longer has out of the restored layout (once, in the primary window)
export async function dropUnknownPanels(host: Host, known: ReadonlySet<string>): Promise<void> {
  if (!host.primary) return;
  for (const id of Object.keys(host.store.getState().panels)) {
    if (!known.has(id)) await host.submit({ type: 'remove-panel', panel: id });
  }
}
```

- **Two windows disagree**: every change must go through `host.submit`; there is no other way to write. Compare `host.fingerprint()` (`{ seq, hash }`) of the windows: the same `seq` must have the same `hash`, and `findDivergence` names the pair that does not. Reloading a window re-joins it and catches it up.
- **What happened, and who did it**: `onApplied(applied, outcome)` in the options of `connect` is called for every operation the window applies, in the global order; `applied.origin` is the window that submitted it. `host.seq` is the last operation applied.
- **Back to the default layout**: there is no reset call, because the default is your own list of operations. Remove everything and replay it:

```ts
import type { Op } from '@iyulab/dock-core';
import type { Host } from '@iyulab/tauri-dock';

// back to the default layout, with ordinary operations
export async function resetLayout(host: Host, defaults: readonly Op[]): Promise<void> {
  const { panels, roots } = host.store.getState();
  for (const id of Object.keys(panels)) await host.submit({ type: 'remove-panel', panel: id }); // panels first: a root must be empty to go
  for (const root of Object.keys(roots)) if (root !== host.root) await host.submit({ type: 'remove-root', root }); // their windows close themselves
  for (const op of defaults) if (!(op.type === 'add-root' && op.root === host.root)) await host.submit(op);
}
```

- **The page shows "could not join the shared workspace"**: read the message; the usual cause is the capability above. **The page is blank**: a `<dock-root>` whose root is not in the workspace (the element then says which root it asked for), or a page that failed before `connect` ran (see the console).
- **A secondary window will not close**: its page confirms a close request at once; if the page is dead (its renderer crashed) the plugin ends the window after `close_timeout` (5 s) and the primary window takes the panels back.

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

## Testing your windows

`@iyulab/tauri-dock/testing` exports `MemoryBroker`, an in-memory stand-in for the plugin: dense sequence numbers, a snapshot plus a tail, one workspace shared by every window that joins through it. It needs no display and no Tauri runtime, so layout behaviour of several windows can be tested in plain Node:

```ts
import { joinDock } from '@iyulab/tauri-dock';
import { MemoryBroker } from '@iyulab/tauri-dock/testing';

const broker = new MemoryBroker();
const main = await joinDock(broker.transport('main'), { root: 'main', initial, reopenWindows: false });
broker.roots.set('dock-1', 'r2'); // the plugin has opened a window for root r2
const second = await joinDock(broker.transport('dock-1'));
await main.submit(op); // both windows apply it, in order
main.close();
second.close();
```

Call `close()` when a test is done. The host's timers do not keep a Node process alive, so a test that fails before reaching `close()` ends promptly instead of stalling the runner. The broker can also hold, drop and interleave announcements (`hold`, `release`, `dropAnnouncement`, `inject`) to reproduce a slow window or a lost message.

## Stability

Every package is `0.0.0`. Anything may change without a deprecation period: the operations the plugin carries (they are dock-core's), the plugin's commands and events, the options of `connect` and `Builder`, the `Transport` interface that custom transports implement, and the exports of `@iyulab/tauri-dock/testing`. [CHANGELOG.md](CHANGELOG.md) lists each change a consumer has to follow, marked **Breaking**. What is meant to stay: the principle (one global order, every window applies the same operations), and the check on a stored layout: its `version` is checked, and a layout from a newer version is refused and kept aside as `<file>.rejected` rather than misread.

## Develop

```
cargo test                  # sequencer, window registry, persistence, and the Rust snippet above compiled as written
npm install
npm run link:dock-core      # until dock-core is published: build and link a local checkout
npm test                    # window side, against an in-memory sequencer
npm run typecheck
```

The example in `examples/basic` is a runnable app: `node examples/basic/scripts/vendor.mjs`, then `cargo build` in `examples/basic/src-tauri`. `npm run e2e` starts it and drives two real windows over the DevTools protocol (Windows/WebView2 only; the binary is looked for in `examples/basic/src-tauri/target` (or under `CARGO_TARGET_DIR`; `DOCK_EXAMPLE_EXE` names it directly), and a missing build fails the run instead of skipping it).

## License

MIT
