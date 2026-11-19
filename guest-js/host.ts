import { createStore, createWorkspace, parseWorkspace, serialize, type Op, type OpError, type Store, type Workspace } from '@iyulab/dock-core';

/**
 * The window's side of a workspace shared by several windows.
 *
 * Every window keeps its own copy of the workspace and applies to it the same operations in the same order, so the
 * copies stay identical. A window therefore never applies an operation of its own directly: it submits it, waits for
 * it to come back in the global order, and applies it then, like everyone else.
 */

declare function setTimeout(handler: () => void, ms: number): unknown;
declare function clearTimeout(id: unknown): void;

/** An operation that has been put in the global order. */
export interface Applied {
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
  /** The window that starts the workspace and, later, restores and reconciles. */
  readonly primary: boolean;
  /** The root this window shows, if it is known. */
  readonly root: string | null;
  readonly sync: SyncReply;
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
  /** Opens a window for `root`; resolves with its label. `at` is its outer position in physical screen pixels. */
  openRootWindow(root: string, at?: { readonly x: number; readonly y: number }): Promise<string>;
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

export interface JoinOptions {
  /** Used only by the primary window, and only if the workspace has not started yet. Defaults to an empty workspace. */
  readonly initial?: Workspace;
  /** The root the primary window shows; the plugin remembers it for the window. */
  readonly root?: string;
  /** How long a submitted operation may stay unannounced before the window asks the sequencer again. Default 5000. */
  readonly submitTimeoutMs?: number;
  /** An operation this window submitted was refused by the model. */
  readonly onRejected?: (op: Op, error: OpError) => void;
  /** Something went wrong that no caller is waiting on (a listener threw, a catch-up failed). Default: an unhandled rejection. */
  readonly onError?: (error: unknown) => void;
}

export interface Host {
  /** The workspace as this window sees it. Change it only through `submit`. */
  readonly store: Store;
  readonly label: string;
  readonly primary: boolean;
  readonly root: string | null;
  /** The last operation applied here. */
  readonly seq: number;
  /** Submits an operation and resolves when it has come back in order and been applied (or refused). */
  submit(op: Op): Promise<SubmitResult>;
  /** Hands the current state to the sequencer, which can then forget the operations before it. */
  publishSnapshot(): Promise<void>;
  openRootWindow(root: string, at?: { readonly x: number; readonly y: number }): Promise<string>;
  /** Leaves the workspace: stops delivery and fails whatever is waiting. */
  close(): void;
}

interface Inflight {
  readonly clientSeq: number;
  readonly op: Op;
  readonly resolve: (result: SubmitResult) => void;
  timer: unknown;
}

export async function joinDock(transport: Transport, options: JoinOptions = {}): Promise<Host> {
  const timeoutMs = options.submitTimeoutMs ?? 5000;
  const reportError = options.onError ?? ((error: unknown) => void Promise.reject(error));
  const store = createStore(createWorkspace());

  /** `null` until the window has state. */
  let applied: number | null = null;
  const buffer = new Map<number, Applied>();
  let draining = false;
  let syncing: Promise<void> | null = null;
  let closed = false;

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
    current.timer = setTimeout(() => {
      if (inflight !== current) return;
      // the announcement may have been lost: ask for what we missed, which includes our own operation if it was sequenced
      void resync().then(() => settle(clientSeq, failure('timeout', 'the operation did not come back in the global order')));
    }, timeoutMs);
    transport.submit(clientSeq, job.op).catch((e: unknown) => settle(clientSeq, failure('transport', e instanceof Error ? e.message : String(e))));
  };

  const applyOne = (a: Applied): void => {
    applied = a.seq;
    let refused: OpError | null = null;
    try {
      const r = store.dispatch(a.op);
      if (!r.ok) refused = r.error;
    } catch (e) {
      reportError(e);
      // listeners failing leaves the operation applied; anything else means the operation could not be applied at all
      if (!(e instanceof AggregateError)) refused = { code: 'invalid-op', message: e instanceof Error ? e.message : String(e) };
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
      const parsed = parseWorkspace(snapshot.blob);
      if (!parsed.ok) throw new Error(`invalid snapshot at seq ${snapshot.seq}: ${parsed.error.message}`);
      const replaced = store.replace(parsed.workspace);
      if (!replaced.ok) throw new Error(`invalid snapshot at seq ${snapshot.seq}: ${replaced.errors[0]}`);
      applied = snapshot.seq;
    }
    for (const a of tail) buffer.set(a.seq, a);
  };

  const resync = (): Promise<void> => {
    syncing ??= (async () => {
      try {
        load(await transport.hello(applied));
      } catch (e) {
        reportError(e);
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
    if (closed) return;
    buffer.set(a.seq, a);
    if (!syncing) drain();
  });

  let hello: HelloReply;
  try {
    hello = await transport.hello(null, options.root);
    if (hello.sync.snapshot === null) {
      if (!hello.primary) throw new Error('the workspace has not started yet');
      const initial = options.initial ?? createWorkspace();
      const replaced = store.replace(initial);
      if (!replaced.ok) throw new Error(`invalid initial workspace: ${replaced.errors[0]}`);
      await transport.snapshot(0, JSON.parse(serialize(initial)) as unknown);
      applied = 0;
      for (const a of hello.sync.tail) buffer.set(a.seq, a);
    } else {
      load(hello);
    }
  } catch (e) {
    unlisten();
    throw e;
  }
  drain();
  schedulePump();

  return {
    store,
    label: hello.label,
    primary: hello.primary,
    root: hello.root,
    get seq() {
      return applied ?? 0;
    },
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
    close() {
      if (closed) return;
      closed = true;
      unlisten();
      const waiting = [...queue.splice(0)];
      for (const job of waiting) job.resolve(failure('closed', 'the window left the workspace'));
      if (inflight) settle(inflight.clientSeq, failure('closed', 'the window left the workspace'));
    },
  };
}
