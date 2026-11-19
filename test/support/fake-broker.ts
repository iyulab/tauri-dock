import type { Applied, HelloReply, Transport } from '../../guest-js/host.ts';
import type { Op } from '@iyulab/dock-core';

/**
 * An in-memory stand-in for the Rust sequencer with the same observable behaviour: dense sequence numbers, a snapshot
 * plus a tail, answers computed at the moment of the call. Delivery to windows can be held, dropped or interleaved so
 * tests can reproduce the situations a real transport produces.
 */
export class FakeBroker {
  seq = 0;
  snapshot: { seq: number; blob: unknown } | null = null;
  tail: Applied[] = [];
  readonly windows = new Map<string, Listener>();
  readonly roots = new Map<string, string>();
  /** Calls the transports made, in order, for assertions. */
  readonly calls: string[] = [];

  #held: Array<() => void> | null = null;
  #drop = new Set<number>();
  /** Runs between computing the answer to `hello` and handing it to the window: events sequenced here race the answer. */
  beforeHelloReply: (() => void) | null = null;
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
          sync: this.#sync(lastSeq),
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
      openRootWindow: async (root) => {
        this.calls.push(`${label}:open:${root}`);
        return `dock-${root}`;
      },
    };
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
