import { evacuateRoot } from './close.ts';
import type { Host } from './host.ts';
import { unref } from './timers.ts';

declare function setTimeout(handler: () => void, ms: number): unknown;
declare function clearTimeout(id: unknown): void;

/**
 * Keeps windows and roots matching. The plugin does not read the workspace, so it cannot do this; the windows do,
 * and each mismatch has exactly one window responsible for it:
 *
 * - a root with no window (a window that vanished without closing properly, a closing policy that stopped halfway, an
 *   open that failed) is the primary window's to deal with: its content goes back to the primary root;
 * - a window whose root is not in the workspace (a detach that was refused, a root removed meanwhile) closes itself.
 *
 * A root is given a grace period before it counts as windowless, because a root is added before its window is opened.
 */

export interface ReconcileOptions {
  /** How long a root may be without a window before the primary window takes its content back. */
  readonly graceMs: number;
  readonly onError: (error: unknown) => void;
}

export interface Reconciler {
  /** Looks now, for instance because the plugin reported that a window was opened. */
  check(): void;
  /** The window of `root` is gone: if the root is still in the workspace its content comes back now, without the grace period. */
  lost(root: string): void;
  stop(): void;
}

/** Primary window: finds roots without a window. */
export function reconcileRoots(host: Host, options: ReconcileOptions): Reconciler {
  const missingSince = new Map<string, number>();
  let running = false;
  let again = false;
  let timer: unknown;
  let stopped = false;
  let known = '';

  const check = async (): Promise<void> => {
    if (stopped || host.paused || host.primaryRoot === null) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const state = host.store.getState();
        const windows = await host.transport.rootWindows();
        const now = Date.now();
        let next: number | null = null;
        for (const root of Object.keys(state.roots)) {
          if (root === host.primaryRoot) continue;
          if (windows.some((w) => w.root === root)) {
            missingSince.delete(root);
            continue;
          }
          const since = missingSince.get(root) ?? now;
          missingSince.set(root, since);
          const wait = since + options.graceMs - now;
          if (wait > 0) {
            next = next === null ? wait : Math.min(next, wait);
            continue;
          }
          missingSince.delete(root);
          const result = await evacuateRoot(host, root);
          if (!result.ok) options.onError(new Error(`could not take back the content of root ${root}: ${result.reason}`));
        }
        for (const root of [...missingSince.keys()]) if (state.roots[root] === undefined) missingSince.delete(root);
        clearTimeout(timer);
        if (next !== null && !stopped) timer = unref(setTimeout(() => void check().catch(options.onError), next + 5));
      } while (again && !stopped && !host.paused);
    } finally {
      running = false;
    }
  };

  const off = host.store.subscribe((state) => {
    // only a change in which roots exist can create a root without a window
    const roots = JSON.stringify(Object.keys(state.roots).sort());
    if (roots === known) return;
    known = roots;
    void check().catch(options.onError);
  });
  known = JSON.stringify(Object.keys(host.store.getState().roots).sort());
  void check().catch(options.onError);

  return {
    check: () => void check().catch(options.onError),
    lost: (root) => {
      // the grace period exists because a root is added before its window opens; this window did exist
      missingSince.set(root, Date.now() - options.graceMs);
      void check().catch(options.onError);
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      off();
    },
  };
}
