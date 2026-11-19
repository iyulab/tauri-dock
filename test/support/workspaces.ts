import assert from 'node:assert/strict';
import { createWorkspace, serialize, tryApply, type Op, type Workspace } from '@iyulab/dock-core';
import { afterEach } from 'node:test';
import { joinDock, type Host, type JoinOptions, type Transport } from '../../guest-js/host.ts';

export function build(ops: Op[]): Workspace {
  let w = createWorkspace();
  for (const op of ops) {
    const r = tryApply(w, op);
    assert.equal(r.ok, true, JSON.stringify(op));
    if (r.ok) w = r.workspace;
  }
  return w;
}

/** Root `main` holds `a`; root `r2` holds `x` and `y` in two groups. */
export const seed = (): Workspace =>
  build([
    { type: 'add-root', root: 'main' },
    { type: 'add-root', root: 'r2' },
    { type: 'add-panel', panel: { id: 'a', title: 'A' }, to: { kind: 'root', root: 'main', ids: { group: 'g1' } } },
    { type: 'add-panel', panel: { id: 'x', title: 'X' }, to: { kind: 'root', root: 'r2', ids: { group: 'gx' } } },
    { type: 'add-panel', panel: { id: 'y', title: 'Y' }, to: { kind: 'edge', group: 'gx', side: 'right', ids: { group: 'gy', split: 'sr' } } },
  ]);

export const counter = (): (() => string) => {
  let n = 0;
  return () => `id${++n}`;
};

export const state = (h: Host): string => serialize(h.store.getState());

export const panelsIn = (h: Host, root: string): string[] => {
  const out: string[] = [];
  const walk = (n: unknown): void => {
    const node = n as { kind: string; panels?: string[]; children?: unknown[] } | null;
    if (!node) return;
    if (node.kind === 'tabs') out.push(...(node.panels ?? []));
    else node.children?.forEach(walk);
  };
  walk(h.store.getState().roots[root]?.node);
  return out;
};

export const tick = (ms = 10): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const joined: Host[] = [];

/** `joinDock`, remembering the host so that it is closed (and its timers cleared) when the test ends. */
export async function join(transport: Transport, options?: JoinOptions): Promise<Host> {
  const host = await joinDock(transport, options);
  joined.push(host);
  return host;
}

afterEach(() => {
  for (const host of joined.splice(0)) host.close();
});
