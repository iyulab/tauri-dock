import type { Host } from '@iyulab/tauri-dock';

// a panel into a window of its own: the plugin opens the window, then one operation moves the panel there
export async function openInNewWindow(host: Host, panel: string): Promise<void> {
  const root = host.newId(); // a fresh root id
  if (!(await host.submit({ type: 'add-root', root })).ok) return;
  await host.openRootWindow(root);
  await host.submit({ type: 'move-panel', panel, to: { kind: 'root', root, ids: { group: host.newId() } } });
}
