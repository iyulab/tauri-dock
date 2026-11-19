import type { Op } from '@iyulab/dock-core';
import type { Host } from '@iyulab/tauri-dock';

// back to the default layout, with ordinary operations
export async function resetLayout(host: Host, defaults: readonly Op[]): Promise<void> {
  const { panels, roots } = host.store.getState();
  for (const id of Object.keys(panels)) await host.submit({ type: 'remove-panel', panel: id }); // panels first: a root must be empty to go
  for (const root of Object.keys(roots)) if (root !== host.root) await host.submit({ type: 'remove-root', root }); // their windows close themselves
  for (const op of defaults) if (!(op.type === 'add-root' && op.root === host.root)) await host.submit(op);
}
