import type { Op } from '@iyulab/dock-core';
import type { Applied, HelloReply, Transport, WindowAtReply, WindowEvent } from './host.ts';

/**
 * For tests of an application's windows without a display or a Tauri runtime: an in-memory stand-in for the plugin with
 * the same observable behaviour as the Rust sequencer — dense sequence numbers, a snapshot plus a tail, answers
 * computed at the moment of the call. Hand `broker.transport(label)` to `joinDock` once per window; every window then
 * shares one workspace exactly as in the app. Delivery can be held, dropped or interleaved (`hold`, `release`,
 * `dropAnnouncement`, `inject`, `beforeHelloReply`) and calls fail on demand, so a test can reproduce what a real
 * transport does under load: a slow window, a lost announcement, a submit that never answers.
 *
 * ```ts
 * const broker = new MemoryBroker();
 * const main = await joinDock(broker.transport('main'), { root: 'main', initial });
 * broker.roots.set('dock-1', 'r2'); // the plugin has opened a window for root r2
 * const second = await joinDock(broker.transport('dock-1'));
 * await main.submit(op); // both windows apply it, in order
 * main.close(); second.close(); // always: they hold timers
 * ```
 */
export class MemoryBroker {
  seq = 0;
  snapshot: { seq: number; blob: unknown } | null = null;
  tail: Applied[] = [];
  readonly windows = new Map<string, Listener>();
  readonly roots = new Map<string, string>();
  /** Calls the transports made, in order, for assertions. */
  readonly calls: string[] = [];
  readonly opened: Array<{ label: string; root: string; at: { x: number; y: number } | undefined }> = [];
  readonly destroyed: string[] = [];
  readonly relays: Array<{ from: string; to: string; message: unknown }> = [];
  readonly relayHandlers = new Map<string, (message: unknown) => void>();
  readonly closeHandlers = new Map<string, () => Promise<void>>();
  readonly shutdownHandlers = new Map<string, () => void>();
  readonly windowEventHandlers = new Map<string, (event: WindowEvent) => void>();
  readonly snapshotRequestHandlers = new Map<string, () => void>();
  /** What `windowAt` answers, in order; the last one repeats. An `Error` is thrown instead. */
  windowAtReplies: Array<WindowAtReply | Error> = [];
  windowAtDelayMs = 0;
  #windows = 0;

  #held: Array<() => void> | null = null;
  #drop = new Set<number>();
  /** Runs between computing the answer to `hello` and handing it to the window: events sequenced here race the answer. */
  beforeHelloReply: (() => void) | null = null;
  /** What the plugin reports to the primary window's first `hello` when the stored file was unusable. */
  restoreError: string | null = null;
  failNextSubmit: Error | null = null;
  /** The next submit is sequenced and announced, but its result never reaches the caller. */
  hangNextSubmit = false;

  readonly primary: string;

  constructor(primary = 'main') {
    this.primary = primary;
  }

  transport(label: string): Transport {
    return {
      label,
      listen: (handler) => {
        this.windows.set(label, { handler, held: [] });
        return Promise.resolve(() => void this.windows.delete(label));
      },
      hello: async (lastSeq, root) => {
        this.calls.push(`${label}:hello:${lastSeq ?? 'none'}`);
        const primary = label === this.primary;
        if (primary && root !== undefined && !this.roots.has(label)) this.roots.set(label, root);
        const reply: HelloReply = {
          label,
          primary,
          root: this.roots.get(label) ?? null,
          primaryRoot: this.roots.get(this.primary) ?? null,
          sync: this.#sync(lastSeq),
          ...(primary && lastSeq === null && this.restoreError !== null ? { restoreError: this.restoreError } : {}),
        };
        this.beforeHelloReply?.();
        return structuredClone(reply);
      },
      submit: async (clientSeq, op) => {
        this.calls.push(`${label}:submit:${clientSeq}`);
        if (this.failNextSubmit) {
          const e = this.failNextSubmit;
          this.failNextSubmit = null;
          throw e;
        }
        if (!this.snapshot) throw new Error('not-initialized');
        const applied: Applied = { seq: ++this.seq, origin: label, clientSeq, op: structuredClone(op) };
        this.tail.push(applied);
        this.#announce(applied);
        if (this.hangNextSubmit) {
          this.hangNextSubmit = false;
          return new Promise<number>(() => {});
        }
        return applied.seq;
      },
      snapshot: async (seq, blob) => {
        this.calls.push(`${label}:snapshot:${seq}`);
        if (seq > this.seq) throw new Error('snapshot from the future');
        this.snapshot = { seq, blob: structuredClone(blob) };
        this.tail = this.tail.filter((a) => a.seq > seq);
      },
      openRootWindow: async (root, at) => {
        this.calls.push(`${label}:open:${root}`);
        const existing = [...this.roots].find(([, r]) => r === root)?.[0];
        if (existing) return existing;
        const opened = `dock-${++this.#windows}`;
        this.roots.set(opened, root);
        this.opened.push({ label: opened, root, at });
        return opened;
      },
      destroyWindow: async (root) => {
        this.calls.push(`${label}:destroy:${root}`);
        this.destroyed.push(root);
        const found = [...this.roots].find(([, r]) => r === root)?.[0];
        if (found) this.roots.delete(found);
        return found !== undefined;
      },
      rootWindows: async () => [...this.roots].map(([l, r]) => ({ label: l, root: r })),
      windowAt: async () => {
        this.calls.push(`${label}:windowAt`);
        if (this.windowAtDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.windowAtDelayMs));
        const next = this.windowAtReplies.length > 1 ? this.windowAtReplies.shift() : this.windowAtReplies[0];
        if (next === undefined) return { point: { x: 0, y: 0 }, hit: null };
        if (next instanceof Error) throw next;
        return structuredClone(next);
      },
      relay: async (to, message) => {
        this.relays.push({ from: label, to, message: structuredClone(message) });
        this.relayHandlers.get(to)?.(structuredClone(message));
      },
      onRelay: async (handler) => {
        this.relayHandlers.set(label, handler);
        return () => void this.relayHandlers.delete(label);
      },
      onCloseRequested: async (handler) => {
        this.closeHandlers.set(label, handler);
        return () => void this.closeHandlers.delete(label);
      },
      onShutdown: async (handler) => {
        this.shutdownHandlers.set(label, handler);
        return () => void this.shutdownHandlers.delete(label);
      },
      onWindowEvent: async (handler) => {
        this.windowEventHandlers.set(label, handler);
        return () => void this.windowEventHandlers.delete(label);
      },
      onSnapshotRequest: async (handler) => {
        this.snapshotRequestHandlers.set(label, handler);
        return () => void this.snapshotRequestHandlers.delete(label);
      },
    };
  }

  /** The user presses the close button of a window. */
  requestClose(label: string): Promise<void> {
    const handler = this.closeHandlers.get(label);
    if (!handler) throw new Error(`${label} does not intercept close requests`);
    return handler();
  }

  /** The plugin tells every window that a window appeared or went away. */
  emitWindowEvent(event: WindowEvent): void {
    for (const handler of this.windowEventHandlers.values()) handler(event);
  }

  /** The plugin asks a window for a snapshot. */
  requestSnapshot(label: string): void {
    this.snapshotRequestHandlers.get(label)?.();
  }

  shutdown(): void {
    for (const handler of this.shutdownHandlers.values()) handler();
  }

  /** Announcements are queued instead of delivered until `release()`. */
  hold(): void {
    this.#held = [];
  }

  release(): void {
    const queued = this.#held ?? [];
    this.#held = null;
    for (const deliver of queued) deliver();
  }

  /** The announcement with this sequence number never reaches any window (the tail still has it). */
  dropAnnouncement(seq: number): void {
    this.#drop.add(seq);
  }

  /** Sequences an operation as if some other window had submitted it. */
  inject(origin: string, op: Op, clientSeq = 0): Applied {
    const applied: Applied = { seq: ++this.seq, origin, clientSeq, op };
    this.tail.push(applied);
    this.#announce(applied);
    return applied;
  }

  #sync(lastSeq: number | null): HelloReply['sync'] {
    if (!this.snapshot) return { seq: this.seq, snapshot: null, tail: [] };
    const s = this.snapshot;
    if (lastSeq !== null && lastSeq >= s.seq && lastSeq <= this.seq) {
      return { seq: this.seq, snapshot: null, tail: this.tail.filter((a) => a.seq > lastSeq) };
    }
    return { seq: this.seq, snapshot: s, tail: [...this.tail] };
  }

  #announce(applied: Applied): void {
    if (this.#drop.delete(applied.seq)) return;
    for (const w of this.windows.values()) {
      const deliver = () => w.handler(structuredClone(applied));
      if (this.#held) this.#held.push(deliver);
      else deliver();
    }
  }
}

interface Listener {
  handler: (applied: Applied) => void;
  held: Applied[];
}
