import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { describeInvokeFailure } from './command-error.ts';
import { joinShowingFailure, type ConnectOptions } from './failure.ts';
import type { Applied, Host, HelloReply, RootWindow, Transport, WindowAtReply, WindowEvent } from './host.ts';

const EVENT_APPLIED = 'dock:applied';
const EVENT_RELAY = 'dock:relay';
const EVENT_SHUTDOWN = 'dock:shutdown';
const EVENT_SNAPSHOT_REQUEST = 'dock:snapshot-request';
const EVENT_WORKSPACE_CLOSED = 'dock:workspace-closed';
const EVENT_WINDOW_READY = 'dock:window-ready';
const EVENT_WINDOW_CLOSED = 'dock:window-closed';

export { DockCommandError } from './command-error.ts';
export type { ConnectOptions } from './failure.ts';

async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(`plugin:dock|${command}`, args);
  } catch (e) {
    throw describeInvokeFailure(e, getCurrentWindow().label);
  }
}

/** The connection of the current window to the plugin. */
export function tauriTransport(): Transport {
  // the plugin refuses a call that names a workspace the app has left; before joining there is none to name
  let workspace: number | null = null;
  return {
    label: getCurrentWindow().label,
    listen: (handler) => listen<Applied>(EVENT_APPLIED, (event) => handler(event.payload)),
    hello: async (lastSeq, root) => {
      const reply = await call<HelloReply>('hello', { lastSeq, root: root ?? null, workspace });
      workspace = reply.workspace;
      return reply;
    },
    submit: (clientSeq, op) => call<number>('submit', { workspace: workspace ?? 0, clientSeq, op }),
    snapshot: (seq, blob) => call<void>('snapshot', { workspace: workspace ?? 0, seq, blob }),
    switchWorkspace: openWorkspace,
    openRootWindow: (root, at) => call<string>('open_root_window', { workspace: workspace ?? 0, root, x: at?.x ?? null, y: at?.y ?? null }),
    destroyWindow: (root) => call<boolean>('destroy_window', { root }),
    rootWindows: () => call<RootWindow[]>('list_root_windows', {}),
    windowAt: () => call<WindowAtReply>('window_at', { x: null, y: null }),
    relay: (label, message) => call<void>('relay', { label, message }),
    onRelay: (handler) => listen<unknown>(EVENT_RELAY, (event) => handler(event.payload)),
    onCloseRequested: (handler) =>
      getCurrentWindow().onCloseRequested(async (event) => {
        // keep the window open until the handler has decided: it destroys the window itself when it should go
        event.preventDefault();
        // tell the plugin this page is alive and has the request; a page that never does is ended by the plugin
        await call<void>('close_ack', {}).catch(() => undefined);
        await handler();
      }),
    onShutdown: (handler) => listen(EVENT_SHUTDOWN, () => handler()),
    onSnapshotRequest: (handler) => listen(EVENT_SNAPSHOT_REQUEST, () => handler()),
    onWorkspaceClosed: (handler) => listen<number>(EVENT_WORKSPACE_CLOSED, (event) => handler(event.payload)),
    onWindowEvent: async (handler) => {
      const stops = await Promise.all([
        listen<{ root: string; label: string }>(EVENT_WINDOW_READY, (e) => handler({ kind: 'ready', ...e.payload } satisfies WindowEvent)),
        listen<{ root: string; label: string }>(EVENT_WINDOW_CLOSED, (e) => handler({ kind: 'closed', ...e.payload } satisfies WindowEvent)),
      ]);
      return () => stops.forEach((stop) => stop());
    },
  };
}

/**
 * Joins the shared workspace from the current window. If it cannot (most often because no capability grants the plugin's
 * permissions to this window), the reason is also written into the page, so a blank window explains itself; see
 * `ConnectOptions.showFailure`.
 */
export function connect(options?: ConnectOptions): Promise<Host> {
  return joinShowingFailure(tauriTransport, options);
}

/**
 * Primary window, before `connect`: chooses the workspace to join, the one kept under `name` or, with `null`, the one the
 * app started with. A window that has already joined uses `Host.switchWorkspace`, which saves the layout first.
 *
 * Needs `Builder::named_workspaces`. A name is 1 to 100 characters of `a-z`, `0-9`, `-` and `_` (anything else, capital
 * letters included, is refused with the code `bad-name`): use an identifier of the person, not a display name.
 */
export function openWorkspace(name: string | null): Promise<void> {
  return call<void>('switch_workspace', { name });
}

/**
 * Primary window: removes the layout kept under `name` from this machine. Resolves with whether there was one. The
 * workspace that is open is refused (`workspace-open`); switch to another first.
 */
export function forgetWorkspace(name: string): Promise<boolean> {
  return call<boolean>('forget_workspace', { name });
}
