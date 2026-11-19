import type { Op, Placement } from '@iyulab/dock-core';
import type { Host, SubmitError } from './host.ts';
import { groupsOf, isEmptyRoot } from './tree.ts';

export type CloseResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /**
       * `vetoed`: the application said no. `refused`: an operation was refused (`error` says which). `transport`:
       * the plugin could not be reached. `not-secondary`: only a window with an extra root can be closed this way.
       * `shutdown`: the app is closing and nothing is reconciled any more.
       */
      readonly reason: 'vetoed' | 'refused' | 'transport' | 'not-secondary' | 'shutdown';
      readonly error?: SubmitError;
    };

/**
 * Closes the window of `host` without losing what it shows: every group moves to the primary window (as the only
 * content of its root if that is empty, otherwise beside its first group), then the root is removed and the window
 * destroyed. The operations go one at a time and each is awaited, so if one is refused the window stays open with
 * what is left; a partial move is a consistent state the user can retry.
 */
export async function closeRoot(host: Host, veto?: () => boolean | Promise<boolean>): Promise<CloseResult> {
  if (host.paused) return { ok: false, reason: 'shutdown' };
  const root = host.root;
  if (host.primary || root === null || host.primaryRoot === null) return { ok: false, reason: 'not-secondary' };
  if (veto && (await veto()) === false) return { ok: false, reason: 'vetoed' };

  const primaryRoot = host.primaryRoot;
  for (const group of groupsOf(host.store.getState(), root)) {
    const to = destinationIn(host, primaryRoot);
    const moved = await host.submit({ type: 'move-group', group, to });
    // a group that is already gone (moved by someone else meanwhile) needs nothing more
    if (!moved.ok && moved.error.code !== 'unknown-group') return { ok: false, reason: 'refused', error: moved.error };
  }
  const removed = await host.submit({ type: 'remove-root', root } satisfies Op);
  if (!removed.ok && removed.error.code !== 'unknown-root') return { ok: false, reason: 'refused', error: removed.error };
  try {
    await host.transport.destroyWindow(root);
  } catch (e) {
    return { ok: false, reason: 'transport', error: { code: 'transport', message: e instanceof Error ? e.message : String(e) } };
  }
  return { ok: true };
}

/** Where a group coming back lands in the primary root, judged from the workspace as it is now. */
function destinationIn(host: Host, primaryRoot: string): Placement {
  const workspace = host.store.getState();
  if (isEmptyRoot(workspace, primaryRoot)) return { kind: 'root', root: primaryRoot, ids: { group: host.newId() } };
  const first = groupsOf(workspace, primaryRoot)[0];
  if (first === undefined) return { kind: 'root', root: primaryRoot, ids: { group: host.newId() } };
  return { kind: 'edge', group: first, side: 'right', ids: { group: host.newId(), split: host.newId() } };
}
