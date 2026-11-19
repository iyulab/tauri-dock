import type { Host } from '@iyulab/tauri-dock';

// after an update removed panels: take the ones the app no longer has out of the restored layout (once, in the primary window)
export async function dropUnknownPanels(host: Host, known: ReadonlySet<string>): Promise<void> {
  if (!host.primary) return;
  for (const id of Object.keys(host.store.getState().panels)) {
    if (!known.has(id)) await host.submit({ type: 'remove-panel', panel: id });
  }
}
