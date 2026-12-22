import { createStore, createWorkspace, parseWorkspace, serialize, type Op, type OpError, type Store, type Workspace } from '@iyulab/dock-core';
import { closeRoot, type CloseResult } from './close.ts';
import { reconcileRoots, type Reconciler } from './reconcile.ts';
import { unref } from './timers.ts';
import { isEmptyRoot, locateGroup, rootOfPanel } from './tree.ts';

/**
 * The window's side of a workspace shared by several windows.
 *
 * Every window keeps its own copy of the workspace and applies to it the same operations in the same order, so the
 * copies stay identical. A window therefore never applies an operation of its own directly: it submits it, waits for
 * it to come back in the global order, and applies it then, like everyone else.
 */

declare function setTimeout(handler: () => void, ms: number): unknown;
declare function clearTimeout(id: unknown): void;

/** A short, stable summary of a window's workspace. Windows at the same `seq` must have the same `hash`. */
export interface Fingerprint {
  /** The last operation applied here. */
  readonly seq: number;
  /** A 53-bit hash of the serialized workspace, in hex. Not a security measure: it only tells equal from different. */
  readonly hash: string;
}

function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/**
 * Compares what several windows hold. Windows at the same `seq` must hold the same workspace; a different `seq` means
 * one of them is simply behind, which is not a divergence. Returns what is wrong, or `null` if nothing is.
 */
export function findDivergence(windows: ReadonlyArray<{ readonly label: string } & Fingerprint>): string | null {
  const bySeq = new Map<number, { label: string; hash: string }>();
  for (const w of windows) {
    const first = bySeq.get(w.seq);
    if (first === undefined) bySeq.set(w.seq, { label: w.label, hash: w.hash });
    else if (first.hash !== w.hash) return `windows "${first.label}" and "${w.label}" are both at seq ${w.seq} but hold different workspaces (${first.hash} vs ${w.hash})`;
  }
  return null;
}
declare const crypto: { randomUUID(): string };

/** An operation that has been put in the global order. */
export interface Applied {
  /** The number of the workspace it belongs to (see `HelloReply.workspace`). */
  readonly workspace: number;
  readonly seq: number;
  /** Label of the window that submitted it. */
  readonly origin: string;
  /** The submitting window's own counter. */
  readonly clientSeq: number;
  readonly op: Op;
}

/** The workspace as it was after operation `seq`, in the form `parseWorkspace` reads. */
export interface Snapshot {
  readonly seq: number;
  readonly blob: unknown;
}

/** What a window needs to catch up: a snapshot to start from, if it cannot go on from its own state, then operations. */
export interface SyncReply {
  readonly seq: number;
  readonly snapshot: Snapshot | null;
  readonly tail: readonly Applied[];
}

export interface HelloReply {
  readonly label: string;
  /**
   * The number of the workspace the window has joined: it changes when the app opens another one (`switchWorkspace`).
   * The transport names it in every later call, and an operation that carries another number is not this window's.
   */
  readonly workspace: number;
  /** The window that starts the workspace and, later, restores and reconciles. */
  readonly primary: boolean;
  /** The root this window shows, if it is known. */
  readonly root: string | null;
  /** The root of the primary window: where the content of a closing window goes back to. */
  readonly primaryRoot: string | null;
  readonly sync: SyncReply;
  /**
   * Primary window, first join only: the file the workspace was stored in could not be used (unreadable, cut off, not
   * written by the plugin). The plugin has kept it aside and the workspace starts from `initial`. Absent otherwise.
   */
  readonly restoreError?: string | null;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** A window of the app that is under a screen point. */
export interface WindowHit {
  readonly label: string;
  /** The root the window shows, or `null` for a window of the app that shows none. */
  readonly root: string | null;
  /** The point in that window's viewport, in CSS pixels. */
  readonly client: Point;
}

export interface WindowAtReply {
  /** The screen point that was asked about, in physical pixels. */
  readonly point: Point;
  readonly hit: WindowHit | null;
}

export interface RootWindow {
  readonly label: string;
  readonly root: string;
}

/** A window that shows a root has joined, or has gone. */
export interface WindowEvent {
  readonly kind: 'ready' | 'closed';
  readonly root: string;
  readonly label: string;
}

/** The connection to the sequencer. The Tauri implementation is in `./tauri`; tests use an in-memory one. */
export interface Transport {
  /** The label of this window. */
  readonly label: string;
  /**
   * Starts delivering ordered operations. Must be awaited before `hello` so nothing sequenced in between is lost.
   * Returns a function that stops the delivery.
   */
  listen(handler: (applied: Applied) => void): Promise<() => void>;
  /** Asks to join. `lastSeq` is the last operation applied, or `null` for a window without state. */
  hello(lastSeq: number | null, root?: string): Promise<HelloReply>;
  /** Submits an operation. Resolves with its sequence number once it is in the order, not once it has been applied. */
  submit(clientSeq: number, op: Op): Promise<number>;
  snapshot(seq: number, blob: unknown): Promise<void>;
  /** Opens the workspace kept under `name` instead (`null`: the one the app started with). See `Host.switchWorkspace`. */
  switchWorkspace(name: string | null): Promise<void>;
  /** Opens a window for `root`; resolves with its label. `at` is its outer position in physical screen pixels. */
  openRootWindow(root: string, at?: Point): Promise<string>;
  /** Destroys the window that shows `root`. Resolves with whether there was one. */
  destroyWindow(root: string): Promise<boolean>;
  rootWindows(): Promise<readonly RootWindow[]>;
  /**
   * Which window of the app is frontmost under the cursor. Rejects with `code: 'unsupported'` on a platform where the
   * system cannot be asked; dragging between windows is then not available.
   */
  windowAt(): Promise<WindowAtReply>;
  /** Sends a message to another window. Not ordered, may be dropped: for drag feedback only. */
  relay(label: string, message: unknown): Promise<void>;
  onRelay(handler: (message: unknown) => void): Promise<() => void>;
  /**
   * The user asked to close this window (the close button). The window stays open until the handler has run: closing is
   * the handler's decision, taken by destroying the window.
   */
  onCloseRequested(handler: () => Promise<void>): Promise<() => void>;
  /** The app is closing: windows stop reconciling and running closing policies. */
  onShutdown(handler: () => void): Promise<() => void>;
  /** A window that shows a root joined or went away, however it went. */
  onWindowEvent(handler: (event: WindowEvent) => void): Promise<() => void>;
  /** The plugin asks this window for a snapshot of its workspace. */
  onSnapshotRequest(handler: () => void): Promise<() => void>;
  /** The app has left the workspace with this number. */
  onWorkspaceClosed(handler: (workspace: number) => void): Promise<() => void>;
}

export type SubmitError =
  /** The model refused the operation, in every window alike. */
  | OpError
  | {
      /**
       * `transport`: the operation could not be sent. `timeout`: it was sent but did not come back in time (it may
       * still be applied later). `closed`: the window left the workspace.
       */
      readonly code: 'transport' | 'timeout' | 'closed';
      readonly message: string;
    };

export type SubmitResult = { readonly ok: true; readonly seq: number } | { readonly ok: false; readonly error: SubmitError };

/** What the model made of an operation that was applied in order. */
export type ApplyOutcome = { readonly ok: true } | { readonly ok: false; readonly error: OpError };

/** The content of a window that went away has come back to the primary window. */
export interface PanelsReturned {
  /** The root whose window went away (closed by the user, ended by the plugin, or vanished). */
  readonly fromRoot: string;
  /** The root of the primary window the panels went to. */
  readonly intoRoot: string;
  /** The groups that moved, in the order they moved. */
  readonly groups: readonly string[];
  /** The panels that came back, with their titles. */
  readonly panels: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

export interface JoinOptions {
  /** Used only by the primary window, and only if the workspace has not started yet. Defaults to an empty workspace. */
  readonly initial?: Workspace;
  /** The root the primary window shows; the plugin remembers it for the window. */
  readonly root?: string;
  /** How long a submitted operation may stay unannounced before the window asks the sequencer again. Default 5000. */
  readonly submitTimeoutMs?: number;
  /** Makes identifiers for the groups and roots a policy creates. Default: `crypto.randomUUID()`. */
  readonly newId?: () => string;
  /** A window whose last panel is moved away closes itself. Default `true`. Does not apply to the primary window. */
  readonly closeWhenEmptied?: boolean;
  /**
   * The stored workspace cannot be used (primary window only). Either the snapshot the plugin restored is invalid:
   * return a workspace to start from instead, for instance a default layout after telling the user, or return nothing
   * to fail the join with the original error. Or the stored file itself was unreadable or cut off: the plugin has kept
   * it aside, and the workspace starts from `initial`, or from the workspace returned here; the return value cannot
   * fail the join. Without this callback the second case is reported to `onError`.
   */
  readonly onRestoreError?: (error: Error) => Workspace | null | undefined;
  /**
   * Called for every operation this window applies, in the global order, whoever submitted it, after the workspace has
   * changed (or the model refused it: every window refuses the same operations alike). The operation log of the app:
   * `applied.origin` is the window that submitted it. A callback that throws is reported to `onError`.
   */
  readonly onApplied?: (applied: Applied, outcome: ApplyOutcome) => void;
  /**
   * Primary window only: called once the content of a window that went away has come back to the primary window, so the
   * app can tell the user (the layout there changed under them). There is no undo; the panels are simply back. A window
   * that was emptied by moving its last panel away returns nothing and causes no call.
   */
  readonly onPanelsReturned?: (event: PanelsReturned) => void;
  /** After restoring a workspace, the primary window opens a window for every extra root in it. Default `true`. */
  readonly reopenWindows?: boolean;
  /**
   * How long a root may be without a window, and a window without its root, before it is put right (see `reconcile`).
   * It must be longer than opening a window and moving the first panel into it. Default 10000.
   */
  readonly reconcileGraceMs?: number;
  /** Asked before a window is closed by the user or because it was emptied; `false` keeps the window open. */
  readonly onBeforeRootClose?: () => boolean | Promise<boolean>;
  /**
   * The app has opened another workspace (`Host.switchWorkspace` in the primary window), so this window, one the app
   * itself opened, no longer has one: its host is closed and shows what it last showed. Join again to show the new
   * workspace. Windows the plugin opened are destroyed instead, and the primary window is not told what it did itself.
   */
  readonly onWorkspaceClosed?: () => void;
  /** An operation this window submitted was refused by the model. */
  readonly onRejected?: (op: Op, error: OpError) => void;
  /** Something went wrong that no caller is waiting on (a listener threw, a catch-up failed). Default: an unhandled rejection. */
  readonly onError?: (error: unknown) => void;
}

/**
 * What a window may do with its workspace: read it and watch it. Every change goes through `Host.submit`, which puts
 * it in the global order; a change made any other way would touch this window only, and no window could tell.
 */
export type WorkspaceView = Pick<Store, 'getState' | 'subscribe'>;

export interface Host {
  /** The workspace as this window sees it. It changes only through `submit`, never by writing to it. */
  readonly store: WorkspaceView;
  readonly label: string;
  readonly primary: boolean;
  readonly root: string | null;
  /** The root of the primary window. */
  readonly primaryRoot: string | null;
  /** The connection this host was joined through. */
  readonly transport: Transport;
  /** The identifiers a policy would use; the drag coordinator uses the same source. */
  newId(): string;
  /** The app is closing: nothing is reconciled or closed any more. */
  readonly paused: boolean;
  /** The last operation applied here. */
  readonly seq: number;
  /** A summary of the workspace this window holds, to compare with other windows (see `findDivergence`). */
  fingerprint(): Fingerprint;
  /** Submits an operation and resolves when it has come back in order and been applied (or refused). */
  submit(op: Op): Promise<SubmitResult>;
  /** Hands the current state to the sequencer, which can then forget the operations before it. */
  publishSnapshot(): Promise<void>;
  openRootWindow(root: string, at?: Point): Promise<string>;
  /**
   * Primary window only: leaves this workspace and opens the one kept under `name`, for instance when another person
   * signs in, or, with `null`, the one the app started with (when they sign out). The layout is saved first, the
   * windows of the extra roots are destroyed without asking, and this host is closed; then undo `attachRoot` and `connect` again,
   * as at the start of a run. A layout that could not be saved does not stop the switch, because leaving must always
   * work: the reason comes back as `saveError`. Rejects, with this host still open, if `name` is refused.
   */
  switchWorkspace(name: string | null): Promise<{ readonly saveError: unknown }>;
  /**
   * Closes this window the way the user closing it would: its groups go back to the primary window, then its root is
   * removed and the window destroyed. Nothing is closed if an operation is refused or `onBeforeRootClose` says no.
   */
  closeRoot(): Promise<CloseResult>;
  /** Leaves the workspace: stops delivery and fails whatever is waiting. */
  close(): void;
}

interface Inflight {
  readonly clientSeq: number;
  readonly op: Op;
  readonly resolve: (result: SubmitResult) => void;
  timer: unknown;
}

const codeOf = (e: unknown): unknown => (typeof e === 'object' && e !== null && 'code' in e ? (e as { code: unknown }).code : undefined);

export async function joinDock(transport: Transport, options: JoinOptions = {}): Promise<Host> {
  const timeoutMs = options.submitTimeoutMs ?? 5000;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const reportError = options.onError ?? ((error: unknown) => void Promise.reject(error));
  const store = createStore(createWorkspace());

  /** `null` until the window has state. */
  let applied: number | null = null;
  /** The workspace this window has joined: `null` until it is told. */
  let workspace: number | null = null;
  const buffer = new Map<number, Applied>();
  let draining = false;
  let syncing: Promise<void> | null = null;
  let closed = false;
  let paused = false;
  /** This window is opening another workspace. */
  let switching = false;
  let closing: Promise<CloseResult> | null = null;
  /** The window has been asked to go away, by its closing policy or because it is orphaned. */
  let leaving = false;
  /** Primary window: its own root, once known (set after joining), and what has come back from each root so far. */
  let primaryRootId: string | null = null;
  const returned = new Map<string, { groups: string[]; panels: Array<{ id: string; title: string }> }>();

  let nextClientSeq = 0;
  const queue: Array<{ op: Op; resolve: (r: SubmitResult) => void }> = [];
  let inflight: Inflight | null = null;

  const failure = (code: 'transport' | 'timeout' | 'closed', message: string): SubmitResult => ({ ok: false, error: { code, message } });

  const settle = (clientSeq: number, result: SubmitResult): void => {
    if (!inflight || inflight.clientSeq !== clientSeq) return;
    const done = inflight;
    inflight = null;
    clearTimeout(done.timer);
    done.resolve(result);
    schedulePump();
  };

  // starting the next submission from a later turn keeps a transport that answers synchronously from re-entering the apply loop
  const schedulePump = (): void => void Promise.resolve().then(pump);

  const pump = (): void => {
    if (inflight || closed || applied === null) return;
    const job = queue.shift();
    if (!job) return;
    const clientSeq = ++nextClientSeq;
    const current: Inflight = { clientSeq, op: job.op, resolve: job.resolve, timer: undefined };
    inflight = current;
    current.timer = unref(setTimeout(() => {
      if (inflight !== current) return;
      // the announcement may have been lost: ask for what we missed, which includes our own operation if it was sequenced
      void resync().then(() => settle(clientSeq, failure('timeout', 'the operation did not come back in the global order')));
    }, timeoutMs));
    transport.submit(clientSeq, job.op).catch((e: unknown) => settle(clientSeq, failure('transport', e instanceof Error ? e.message : String(e))));
  };

  /** Primary window: notes content that moves back from another root, and tells the app when that root is removed. */
  const watchReturns = (op: Op, before: Workspace, after: Workspace): void => {
    if (primaryRootId === null || options.onPanelsReturned === undefined) return;
    if (op.type === 'move-group') {
      // moving a group empties it and puts its panels in a new group at the destination, so follow the panels
      const from = locateGroup(before, op.group);
      const first = from?.panels[0];
      if (!from || first === undefined || from.root === primaryRootId || rootOfPanel(after, first) !== primaryRootId) return;
      const entry = returned.get(from.root) ?? { groups: [], panels: [] };
      entry.groups.push(op.group);
      for (const id of from.panels) entry.panels.push({ id, title: after.panels[id]?.title ?? id });
      returned.set(from.root, entry);
    } else if (op.type === 'remove-root') {
      const entry = returned.get(op.root);
      returned.delete(op.root);
      if (entry === undefined) return;
      try {
        options.onPanelsReturned({ fromRoot: op.root, intoRoot: primaryRootId, groups: entry.groups, panels: entry.panels });
      } catch (e) {
        reportError(e);
      }
    }
  };

  const applyOne = (a: Applied): void => {
    applied = a.seq;
    let refused: OpError | null = null;
    try {
      const before = store.getState();
      const r = store.dispatch(a.op);
      if (!r.ok) refused = r.error;
      else watchReturns(a.op, before, store.getState());
    } catch (e) {
      reportError(e);
      // listeners failing leaves the operation applied; anything else means the operation could not be applied at all
      if (!(e instanceof AggregateError)) refused = { code: 'invalid-op', message: e instanceof Error ? e.message : String(e) };
    }
    if (options.onApplied) {
      try {
        options.onApplied(a, refused ? { ok: false, error: refused } : { ok: true });
      } catch (e) {
        reportError(e);
      }
    }
    if (a.origin !== transport.label) return;
    if (refused) {
      try {
        options.onRejected?.(a.op, refused);
      } catch (e) {
        reportError(e);
      }
    }
    if (inflight && inflight.clientSeq === a.clientSeq) settle(a.clientSeq, refused ? { ok: false, error: refused } : { ok: true, seq: a.seq });
  };

  /** Applies buffered operations in order. A hole that does not fill means an announcement was lost: ask again. */
  const drain = (): void => {
    if (applied === null || draining) return;
    draining = true;
    try {
      for (;;) {
        for (const seq of buffer.keys()) if (seq <= applied) buffer.delete(seq);
        const next = buffer.get(applied + 1);
        if (!next) break;
        buffer.delete(next.seq);
        applyOne(next);
      }
    } finally {
      draining = false;
    }
    if (buffer.size > 0 && !syncing) void resync();
  };

  const load = (reply: HelloReply): void => {
    const { snapshot, tail } = reply.sync;
    if (snapshot) {
      // a restored workspace is always the state before the first operation of this run: its number says nothing
      const where = snapshot.seq > 0 ? ` at seq ${snapshot.seq}` : ' (the workspace stored by the last run)';
      const parsed = parseWorkspace(snapshot.blob);
      if (!parsed.ok) throw new Error(`invalid snapshot${where}: ${parsed.error.message}`);
      const replaced = store.replace(parsed.workspace);
      if (!replaced.ok) throw new Error(`invalid snapshot${where}: ${replaced.errors[0]}`);
      applied = snapshot.seq;
    }
    for (const a of tail) buffer.set(a.seq, a);
  };

  const resync = (): Promise<void> => {
    syncing ??= (async () => {
      try {
        load(await transport.hello(applied));
      } catch (e) {
        // a window that has left (the app may have opened another workspace) has nothing to catch up with
        if (!closed) reportError(e);
      } finally {
        syncing = null;
        drain();
      }
    })();
    return syncing;
  };

  // 1. listen first and buffer, so that nothing sequenced while we ask to join is lost; 2. ask; 3. apply what we were
  // told, then what was buffered, skipping what is in both
  const unlisten = await transport.listen((a) => {
    // an operation of the workspace the app has just left may still be on its way here
    if (closed || (workspace !== null && a.workspace !== workspace)) return;
    buffer.set(a.seq, a);
    if (!syncing) drain();
  });

  /** Begins the workspace from `initial`, which the plugin keeps as the state before any operation. */
  const start = async (initial: Workspace): Promise<void> => {
    const replaced = store.replace(initial);
    if (!replaced.ok) throw new Error(`invalid initial workspace: ${replaced.errors[0]}`);
    await transport.snapshot(0, JSON.parse(serialize(initial)) as unknown);
    applied = 0;
    buffer.clear();
  };

  let hello: HelloReply;
  let restored = false;
  try {
    hello = await transport.hello(null, options.root);
    workspace = hello.workspace;
    for (const [seq, a] of buffer) if (a.workspace !== workspace) buffer.delete(seq);
    if (hello.sync.snapshot === null) {
      if (!hello.primary) throw new Error('the workspace has not started yet');
      let initial = options.initial ?? createWorkspace();
      if (hello.primary && typeof hello.restoreError === 'string') {
        // the stored file was unusable and the plugin has kept it aside: start over, and say so
        const error = new Error(hello.restoreError);
        if (options.onRestoreError) initial = options.onRestoreError(error) ?? initial;
        else reportError(error);
      }
      await start(initial);
      for (const a of hello.sync.tail) buffer.set(a.seq, a);
    } else {
      try {
        load(hello);
        restored = hello.primary;
      } catch (e) {
        // only the primary window restores; the application decides what a layout that cannot be restored becomes
        const fresh = hello.primary ? options.onRestoreError?.(e instanceof Error ? e : new Error(String(e))) : undefined;
        if (!fresh) throw e;
        await start(fresh);
      }
    }
  } catch (e) {
    unlisten();
    throw e;
  }
  primaryRootId = hello.primary ? hello.root : null;
  drain();
  schedulePump();

  const stops: Array<() => void> = [];
  const host: Host = {
    store: { getState: store.getState, subscribe: store.subscribe },
    label: hello.label,
    primary: hello.primary,
    root: hello.root,
    primaryRoot: hello.primaryRoot,
    transport,
    newId,
    get paused() {
      return paused;
    },
    get seq() {
      return applied ?? 0;
    },
    fingerprint: () => ({ seq: applied ?? 0, hash: hashText(serialize(store.getState())) }),
    submit(op) {
      if (closed) return Promise.resolve(failure('closed', 'the window left the workspace'));
      return new Promise<SubmitResult>((resolve) => {
        queue.push({ op, resolve });
        schedulePump();
      });
    },
    async publishSnapshot() {
      if (applied === null) throw new Error('no state to publish');
      // state and number are read together: the number says which operations the state already includes
      const seq = applied;
      await transport.snapshot(seq, JSON.parse(serialize(store.getState())) as unknown);
    },
    openRootWindow: (root, at) => transport.openRootWindow(root, at),
    async switchWorkspace(name) {
      if (!host.primary) throw new Error('only the primary window changes the workspace');
      if (closed) throw new Error('the window left the workspace');
      let saveError: unknown = null;
      try {
        await host.publishSnapshot();
      } catch (e) {
        if (codeOf(e) !== 'bad-snapshot') saveError = e; // that one: a window handed in a newer snapshot meanwhile
      }
      // the other windows are about to go: that is not content to take back
      const wasPaused = paused;
      paused = true;
      switching = true;
      try {
        await transport.switchWorkspace(name);
      } catch (e) {
        paused = wasPaused;
        throw e;
      } finally {
        switching = false;
      }
      host.close();
      return { saveError };
    },
    closeRoot() {
      closing ??= closeRoot(host, options.onBeforeRootClose)
        .then((result) => {
          if (result.ok) leaving = true;
          return result;
        })
        .finally(() => {
          closing = null;
        });
      return closing;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const stop of stops.splice(0)) stop();
      unlisten();
      const waiting = [...queue.splice(0)];
      for (const job of waiting) job.resolve(failure('closed', 'the window left the workspace'));
      if (inflight) settle(inflight.clientSeq, failure('closed', 'the window left the workspace'));
    },
  };

  // what a window does about its own end, and the app's: only windows with an extra root close themselves
  stops.push(await transport.onShutdown(() => {
    paused = true;
  }));
  stops.push(await transport.onSnapshotRequest(() => {
    host.publishSnapshot().catch((e: unknown) => {
      // another window handed in a newer one first, or the app has left this workspace
      if (codeOf(e) !== 'bad-snapshot' && codeOf(e) !== 'workspace-changed') reportError(e);
    });
  }));
  stops.push(await transport.onWorkspaceClosed((ended) => {
    if (ended !== workspace) return;
    host.close();
    if (switching) return; // this window did it
    try {
      options.onWorkspaceClosed?.();
    } catch (e) {
      reportError(e);
    }
  }));
  const graceMs = options.reconcileGraceMs ?? 10000;
  if (host.primary) {
    const reconciler: Reconciler = reconcileRoots(host, { graceMs, onError: reportError });
    stops.push(reconciler.stop);
    stops.push(await transport.onWindowEvent((event) => (event.kind === 'closed' ? reconciler.lost(event.root) : reconciler.check())));
    // a restored workspace has roots whose windows are gone: open them again
    if (restored && options.reopenWindows !== false) {
      void (async () => {
        for (const root of Object.keys(store.getState().roots)) {
          if (root === host.root) continue;
          if (closed) return; // the app has moved on to another workspace meanwhile
          try {
            await transport.openRootWindow(root);
          } catch (e) {
            if (!closed) reportError(e);
          }
        }
      })();
    }
  }
  if (!host.primary && host.root !== null) {
    stops.push(await transport.onCloseRequested(async () => {
      const result = await host.closeRoot();
      if (!result.ok && result.reason !== 'shutdown') reportError(new Error(`the window was not closed: ${result.reason}`));
    }));
    // a window whose root is not in the workspace (never arrived, or removed) has nothing to show
    {
      const root = host.root;
      let seen = store.getState().roots[root] !== undefined;
      let timer: unknown;
      const evaluate = (): void => {
        if (paused || closed) return;
        if (store.getState().roots[root] !== undefined) {
          seen = true;
          clearTimeout(timer);
          timer = undefined;
          return;
        }
        if (timer !== undefined) return;
        timer = unref(
          setTimeout(
            () => {
              timer = undefined;
              // a window that is closing destroys itself when it is done
              if (store.getState().roots[root] !== undefined || paused || closed || closing || leaving) return;
              leaving = true;
              transport.destroyWindow(root).catch(reportError);
            },
            seen ? 0 : graceMs,
          ),
        );
      };
      stops.push(() => clearTimeout(timer));
      stops.push(store.subscribe(evaluate));
      evaluate();
    }
    if (options.closeWhenEmptied !== false) {
      const root = host.root;
      let hadContent = !isEmptyRoot(store.getState(), root) && store.getState().roots[root] !== undefined;
      stops.push(store.subscribe((state) => {
        const empty = isEmptyRoot(state, root);
        if (!empty) hadContent = state.roots[root] !== undefined;
        else if (hadContent) {
          hadContent = false;
          void host.closeRoot().catch(reportError);
        }
      }));
    }
  }
  return host;
}
