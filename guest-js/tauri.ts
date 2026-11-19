import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { joinDock, type Applied, type Host, type HelloReply, type JoinOptions, type RootWindow, type Transport, type WindowAtReply, type WindowEvent } from './host.ts';

const EVENT_APPLIED = 'dock:applied';
const EVENT_RELAY = 'dock:relay';
const EVENT_SHUTDOWN = 'dock:shutdown';
const EVENT_SNAPSHOT_REQUEST = 'dock:snapshot-request';
const EVENT_WINDOW_READY = 'dock:window-ready';
const EVENT_WINDOW_CLOSED = 'dock:window-closed';

/** A command of the plugin failed. `code` is the plugin's stable error code. */
export class DockCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'DockCommandError';
    this.code = code;
  }
}

async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(`plugin:dock|${command}`, args);
  } catch (e) {
    if (typeof e === 'object' && e !== null && 'code' in e && 'message' in e) {
      throw new DockCommandError(String((e as { code: unknown }).code), String((e as { message: unknown }).message));
    }
    throw e;
  }
}

/** The connection of the current window to the plugin. */
export function tauriTransport(): Transport {
  return {
    label: getCurrentWindow().label,
    listen: (handler) => listen<Applied>(EVENT_APPLIED, (event) => handler(event.payload)),
    hello: (lastSeq, root) => call<HelloReply>('hello', { lastSeq, root: root ?? null }),
    submit: (clientSeq, op) => call<number>('submit', { clientSeq, op }),
    snapshot: (seq, blob) => call<void>('snapshot', { seq, blob }),
    openRootWindow: (root, at) => call<string>('open_root_window', { root, x: at?.x ?? null, y: at?.y ?? null }),
    destroyWindow: (root) => call<boolean>('destroy_window', { root }),
    rootWindows: () => call<RootWindow[]>('list_root_windows', {}),
    windowAt: () => call<WindowAtReply>('window_at', { x: null, y: null }),
    relay: (label, message) => call<void>('relay', { label, message }),
    onRelay: (handler) => listen<unknown>(EVENT_RELAY, (event) => handler(event.payload)),
    onCloseRequested: (handler) =>
      getCurrentWindow().onCloseRequested(async (event) => {
        // keep the window open until the handler has decided: it destroys the window itself when it should go
        event.preventDefault();
        await handler();
      }),
    onShutdown: (handler) => listen(EVENT_SHUTDOWN, () => handler()),
    onSnapshotRequest: (handler) => listen(EVENT_SNAPSHOT_REQUEST, () => handler()),
    onWindowEvent: async (handler) => {
      const stops = await Promise.all([
        listen<{ root: string; label: string }>(EVENT_WINDOW_READY, (e) => handler({ kind: 'ready', ...e.payload } satisfies WindowEvent)),
        listen<{ root: string; label: string }>(EVENT_WINDOW_CLOSED, (e) => handler({ kind: 'closed', ...e.payload } satisfies WindowEvent)),
      ]);
      return () => stops.forEach((stop) => stop());
    },
  };
}

/** Joins the shared workspace from the current window. */
export function connect(options?: JoinOptions): Promise<Host> {
  return joinDock(tauriTransport(), options);
}
